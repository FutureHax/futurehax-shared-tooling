#!/usr/bin/env bash
# Deploy one MCP server to an exact commit, check it, and roll back if it is unhealthy.
#
# Usage: mcp-deploy <server> <40-char commit> [--rollback]
#        mcp-deploy <server> --status
#
# Runs as the account that owns the checkouts. Servers are listed in servers.conf
# (see servers.conf.example). Exit codes:
#   0 deployed   1 refused, nothing changed   2 failed, previous commit restored
#   3 failed and the rollback failed too      4 deployed, but MCPProxy was not refreshed
set -uo pipefail

LIB_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
CONF="${MCP_DEPLOY_CONF:-/etc/mcp-deploy/servers.conf}"
ENV_FILE="${MCP_DEPLOY_ENV:-/etc/mcp-deploy/env}"
SMOKE="${MCP_DEPLOY_SMOKE:-${LIB_DIR}/mcp-smoke.mjs}"
STATE_DIR="${MCP_DEPLOY_STATE:-${HOME}/.local/state/mcp-deploy}"
BUSY_WAIT_SECONDS="${MCP_DEPLOY_BUSY_WAIT:-600}"
LOCK_WAIT_SECONDS="${MCP_DEPLOY_LOCK_WAIT:-900}"

# Set by the env file: ssh destination and key for refreshing MCPProxy.
REFRESH_SSH_TARGET=""
REFRESH_SSH_KEY=""
# shellcheck disable=SC1090
[[ -f "${ENV_FILE}" ]] && . "${ENV_FILE}"

log() { printf '==> %s\n' "$*"; }
refuse() {
  printf 'REFUSED: %s\n' "$*" >&2
  exit 1
}

SERVER="${1:-}"
TARGET="${2:-}"
MODE="${3:-}"
[[ "${SERVER}" =~ ^[a-z0-9][a-z0-9-]*$ ]] || refuse "invalid server name"
[[ -r "${CONF}" ]] || refuse "cannot read ${CONF}"

ROW="$(awk -v name="${SERVER}" '$1 == name { print; exit }' "${CONF}")"
[[ -n "${ROW}" ]] || refuse "${SERVER} is not listed in ${CONF}"
read -r _ DIR SERVICE PORT UPSTREAM NODE_DIR TOKEN_FILE WAIT_UNIT EXTRA <<<"${ROW}"
[[ -n "${WAIT_UNIT:-}" && -z "${EXTRA:-}" ]] || refuse "${SERVER} needs exactly 8 columns in ${CONF}"
[[ -d "${DIR}/.git" ]] || refuse "${DIR} is not a git checkout"
[[ -x "${NODE_DIR}/node" ]] || refuse "no node in ${NODE_DIR}"
export PATH="${NODE_DIR}:${PATH}" GIT_TERMINAL_PROMPT=0 HUSKY=0

repo() { git -C "${DIR}" "$@"; }

if [[ "${TARGET}" == "--status" ]]; then
  printf '%s %s %s\n' "${SERVER}" "$(repo rev-parse HEAD)" "$(systemctl is-active "${SERVICE}")"
  exit 0
fi

[[ "${TARGET}" =~ ^[0-9a-f]{40}$ ]] || refuse "commit must be a full 40-character hash"
[[ -z "${MODE}" || "${MODE}" == "--rollback" ]] || refuse "unknown option ${MODE}"

mkdir -p "${STATE_DIR}"
exec 9>"${STATE_DIR}/${SERVER}.lock"
flock -w "${LOCK_WAIT_SECONDS}" 9 || refuse "another deploy of ${SERVER} is still running"

fetched=""
for delay in 0 5 15; do
  sleep "${delay}"
  if repo fetch --quiet origin main; then
    fetched=yes
    break
  fi
done
[[ -n "${fetched}" ]] || refuse "could not fetch from GitHub"

repo merge-base --is-ancestor "${TARGET}" FETCH_HEAD 2>/dev/null ||
  refuse "${TARGET} is not on origin/main"
PREVIOUS="$(repo rev-parse HEAD)"
if [[ "${MODE}" != "--rollback" ]] && ! repo merge-base --is-ancestor "${PREVIOUS}" "${TARGET}"; then
  refuse "${TARGET:0:7} is not newer than the live ${PREVIOUS:0:7}; use --rollback to go back"
fi

DIRTY="$(repo status --porcelain --untracked-files=no --ignore-submodules=all)" ||
  refuse "could not read the state of ${DIR}"
if [[ -n "${DIRTY}" ]]; then
  printf '%s\n' "${DIRTY}" >&2
  refuse "tracked files in ${DIR} were edited on the server; commit or discard them first"
fi

# Native modules are built with this node, so a service on another version would crash.
[[ "$(systemctl show -p ExecStart --value "${SERVICE}")" == *"${NODE_DIR}/node "* ]] ||
  refuse "${SERVICE} does not run ${NODE_DIR}/node; update its unit file first"

if [[ "${WAIT_UNIT}" != "-" ]]; then
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  waited=0
  while true; do
    unit_state="$(systemctl --user show -p ActiveState --value "${WAIT_UNIT}")" ||
      refuse "could not check whether ${WAIT_UNIT} is running"
    [[ "${unit_state}" == active || "${unit_state}" == activating ]] || break
    ((waited < BUSY_WAIT_SECONDS)) || refuse "${WAIT_UNIT} is still running"
    ((waited > 0)) || log "Waiting for ${WAIT_UNIT} to finish"
    sleep 5
    waited=$((waited + 5))
  done
fi

# From here the checkout changes, so a cancelled job must not stop us halfway.
trap '' INT TERM HUP

service() { sudo -n /usr/bin/systemctl "$1" "${SERVICE}"; }

dependency_stamp() {
  { cat "${DIR}/package-lock.json" && node --version; } | sha256sum | cut -d' ' -f1
}

install_dependencies() {
  local stamp_file="${DIR}/node_modules/.mcp-deploy-stamp" stamp
  stamp="$(dependency_stamp)" || return 1
  [[ "$(cat "${stamp_file}" 2>/dev/null)" == "${stamp}" ]] && return 0
  log "Installing dependencies with node $(node --version)"
  service stop || return 1
  (cd "${DIR}" && npm ci --no-audit --no-fund) || return 1
  printf '%s\n' "${stamp}" >"${stamp_file}"
}

healthy() {
  local args=(--url "http://127.0.0.1:${PORT}/mcp" --timeout 60)
  [[ "${TOKEN_FILE}" == "-" ]] || args+=(--token-file "${TOKEN_FILE}")
  node "${SMOKE}" "${args[@]}"
}

# Called in conditions, where "set -e" has no effect, so each step returns on failure.
activate() {
  repo checkout --quiet --detach "$2" "$1" || return 1
  install_dependencies || return 1
  service restart || return 1
  healthy || return 1
}

# Descriptor 9 is closed so that a background ssh process cannot keep the deploy lock.
refresh_proxy() {
  if [[ "${UPSTREAM}" == "-" || -z "${REFRESH_SSH_TARGET}" ]]; then
    log "MCPProxy refresh is not configured; skipped"
    return 0
  fi
  ssh -n -i "${REFRESH_SSH_KEY}" -o IdentitiesOnly=yes -o ControlPath=none -o BatchMode=yes -o ConnectTimeout=10 \
    "${REFRESH_SSH_TARGET}" "${UPSTREAM}" 9>&-
}

log "Deploying ${SERVER}: ${PREVIOUS:0:7} -> ${TARGET:0:7}"
if ! repo diff --quiet "${PREVIOUS}" "${TARGET}" -- 'deploy/*.service'; then
  printf '::warning::%s\n' "A systemd unit changed. Install it by hand; mcp-deploy does not touch unit files."
fi

# A new commit must not replace an ignored file such as .env. Going back may: the previous
# commit's own files can have been recreated as ignored ones since.
if ! activate "${TARGET}" --no-overwrite-ignore || [[ -n "${MCP_DEPLOY_FORCE_FAIL:-}" ]]; then
  log "Deploy failed. Restoring ${PREVIOUS:0:7}"
  if activate "${PREVIOUS}" --overwrite-ignore; then
    # MCPProxy may have connected to the failed version.
    refresh_proxy || log "MCPProxy did not refresh after the rollback"
    printf 'FAILED: %s was unhealthy at %s. %s is live again.\n' "${SERVER}" "${TARGET:0:7}" "${PREVIOUS:0:7}" >&2
    exit 2
  fi
  printf 'FAILED: %s is down. The rollback to %s failed too.\n' "${SERVER}" "${PREVIOUS:0:7}" >&2
  exit 3
fi
log "${SERVER} is healthy at ${TARGET:0:7}"

if ! refresh_proxy; then
  printf 'FAILED: %s is live at %s, but MCPProxy did not refresh "%s".\n' "${SERVER}" "${TARGET:0:7}" "${UPSTREAM}" >&2
  exit 4
fi
