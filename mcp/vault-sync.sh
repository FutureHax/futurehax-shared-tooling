#!/usr/bin/env bash
# Fast-forward one Obsidian vault from GitHub. Local edits are left in place.
#
# Usage: vault-sync <vault>
#
# Vaults are listed in vaults.conf as "<name> <checkout>". Exits 1 if the vault
# could not be updated; Git never merges, resets or cleans here.
set -uo pipefail

CONF="${VAULT_SYNC_CONF:-/etc/mcp-deploy/vaults.conf}"
STATE_DIR="${VAULT_SYNC_STATE:-${HOME}/.local/state/vault-sync}"
read -r -a RETRY_DELAYS <<<"${VAULT_SYNC_RETRY_DELAYS:-5 15 45}"
NETWORK_ERROR='unable to access|Could not resolve|Failed to connect|timed out|timeout|early EOF|unexpected disconnect|Connection reset|HTTP 5[0-9][0-9]|RPC failed'

fail() {
  printf 'FAILED: %s\n' "$*" >&2
  exit 1
}

VAULT="${1:-}"
[[ "${VAULT}" =~ ^[a-z0-9][a-z0-9-]*$ ]] || fail "invalid vault name"
[[ -r "${CONF}" ]] || fail "cannot read ${CONF}"
DIR="$(awk -v name="${VAULT}" '$1 == name { print $2; exit }' "${CONF}")"
[[ -n "${DIR}" ]] || fail "${VAULT} is not listed in ${CONF}"
[[ -d "${DIR}/.git" ]] || fail "${DIR} is not a git checkout"
# sudo resets PATH, and git-lfs may be installed only for this user.
export PATH="${HOME}/.local/bin:${PATH}" GIT_TERMINAL_PROMPT=0 LC_ALL=C

mkdir -p "${STATE_DIR}"
exec 9>"${STATE_DIR}/${VAULT}.lock"
flock -w 300 9 || fail "another sync of ${VAULT} is still running"

BEFORE="$(git -C "${DIR}" rev-parse HEAD)" || fail "cannot read ${DIR}"
attempt=0
while true; do
  # Fetch and merge apart: only merge can refuse to overwrite ignored files.
  if OUTPUT="$(git -C "${DIR}" fetch origin main 2>&1)"; then
    OUTPUT="$(git -C "${DIR}" merge --ff-only --no-overwrite-ignore FETCH_HEAD 2>&1)" && break
    printf '%s\n' "${OUTPUT}" >&2
    fail "${VAULT} could not fast-forward; local edits were left in place"
  fi
  printf '%s\n' "${OUTPUT}" >&2
  grep -qiE "${NETWORK_ERROR}" <<<"${OUTPUT}" || fail "${VAULT}: could not fetch from GitHub"
  ((attempt < ${#RETRY_DELAYS[@]})) || fail "${VAULT}: GitHub was unreachable after $((attempt + 1)) attempts"
  printf 'Network error. Retrying in %ss.\n' "${RETRY_DELAYS[attempt]}" >&2
  sleep "${RETRY_DELAYS[attempt]}"
  attempt=$((attempt + 1))
done

AFTER="$(git -C "${DIR}" rev-parse HEAD)"
if [[ "${BEFORE}" == "${AFTER}" ]]; then
  printf '%s is already at %s\n' "${VAULT}" "${AFTER:0:7}"
else
  printf '%s updated: %s -> %s\n' "${VAULT}" "${BEFORE:0:7}" "${AFTER:0:7}"
fi
