#!/usr/bin/env bash
# Reconnect one MCPProxy upstream and approve its held tools.
#
# Installed on the MCPProxy host as the forced command of a deploy-only SSH key, so
# the caller can send an upstream name and nothing else. Only upstreams in the allow
# file are accepted: approving tools is safe for servers we deploy ourselves, not for
# third-party ones.
set -uo pipefail

ALLOW_FILE="${MCP_REFRESH_ALLOW:-${HOME}/.config/mcp-refresh/allow}"
WAIT_SECONDS="${MCP_REFRESH_WAIT:-60}"
export PATH="${HOME}/.local/bin:${PATH}"

fail() {
  printf 'mcp-refresh: %s\n' "$*" >&2
  exit 1
}

UPSTREAM="${SSH_ORIGINAL_COMMAND:-${1:-}}"
[[ "${UPSTREAM}" =~ ^[a-z0-9][a-z0-9-]*$ ]] || fail "invalid upstream name"
grep -qxF -- "${UPSTREAM}" "${ALLOW_FILE}" 2>/dev/null || fail "${UPSTREAM} is not in ${ALLOW_FILE}"

# Prints "<ready|waiting> <held tool count> <tool count>".
state() {
  mcpproxy upstream list -o json 2>/dev/null | python3 -c '
import json, sys
name = sys.argv[1]
row = next((s for s in json.load(sys.stdin) if s.get("name") == name), None)
if row is None:
    sys.exit(1)
held = sum((row.get("quarantine") or {}).get(k) or 0 for k in ("pending_count", "changed_count"))
ready = row.get("connected") and (row.get("tool_count") or 0) > 0
print("ready" if ready else "waiting", held, row.get("tool_count") or 0)
' "${UPSTREAM}"
}

wait_ready() {
  local deadline=$((SECONDS + WAIT_SECONDS)) status
  while ((SECONDS < deadline)); do
    status="$(state)" && [[ "${status}" == ready* ]] && return 0
    sleep 2
  done
  return 1
}

mcpproxy upstream restart "${UPSTREAM}" || fail "could not restart ${UPSTREAM}"
# The restart returns before the old connection drops.
sleep "${MCP_REFRESH_SETTLE:-3}"
wait_ready || fail "${UPSTREAM} did not reconnect within ${WAIT_SECONDS}s"

read -r _ held _ <<<"$(state)"
if ((held > 0)); then
  printf 'Approving %s held tool(s) on %s\n' "${held}" "${UPSTREAM}"
  mcpproxy tools approve --server "${UPSTREAM}" --all || fail "could not approve tools on ${UPSTREAM}"
fi

read -r status held tools <<<"$(state)"
[[ "${status}" == ready && "${held}" == 0 ]] || fail "${UPSTREAM} is ${status} with ${held} held tool(s)"
printf '%s is connected with %s tools and none held\n' "${UPSTREAM}" "${tools}"
