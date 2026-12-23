#!/usr/bin/env bash
# One entry point for secret scanning. The hook, CI and fleet sweep all use it.
#
#   scan.sh staged                 staged changes
#   scan.sh range <base> <head>    commits in base..head
#   scan.sh history                every commit on every ref
#
# Runs against the git repo in the current directory. Output is always redacted.
# Set FH_SCAN_REPORT to also write a JSON report.
# Exit codes: 0 clean, 3 secrets found, anything else is a scanner failure.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="${1:-}"
CONFIG="${FH_GITLEAKS_CONFIG:-$HERE/gitleaks.toml}"

usage() {
  echo "usage: scan.sh staged | range <base> <head> | history" >&2
  exit 2
}

if ! grep -Eq '^[[:space:]]*(useDefault[[:space:]]*=[[:space:]]*true|\[\[rules\]\])' "$CONFIG"; then
  echo "secret scan: $CONFIG has no rules, so it would pass everything" >&2
  exit 2
fi

GITLEAKS="$("$HERE/install.sh")" || {
  echo "secret scan: could not install gitleaks. Run $HERE/install.sh to see why." >&2
  exit 2
}

ARGS=(git . --config "$CONFIG" --redact=100 --no-banner --log-level warn --exit-code 3 --ignore-gitleaks-allow)
if [ -n "${FH_SCAN_REPORT:-}" ]; then
  ARGS+=(--report-format json --report-path "$FH_SCAN_REPORT")
fi

# gitleaks can report "no leaks" when git itself fails, so check the refs first.
need_commit() {
  git rev-parse --verify --quiet "$1^{commit}" >/dev/null || {
    echo "secret scan: cannot read commit $1" >&2
    exit 2
  }
}

case "$MODE" in
  staged) ARGS+=(--staged --verbose) ;;
  range)
    [ $# -eq 3 ] || usage
    need_commit "$2"
    need_commit "$3"
    ARGS+=(--log-opts "$2..$3" --verbose)
    ;;
  history)
    need_commit HEAD
    ARGS+=(--log-opts "--all")
    ;;
  *) usage ;;
esac

# gitleaks logs an error and still exits 0 when git aborts part-way (a missing
# object, unexpected stderr). A scan that did not finish must not count as clean.
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT
STATUS=0
"$GITLEAKS" "${ARGS[@]}" 2>"$LOG" || STATUS=$?
cat "$LOG" >&2
# The log is coloured, so strip the colour codes before looking for error lines.
# printf supplies the escape character: BSD sed on macOS does not know \x1b.
ESC="$(printf '\033')"
if [ "$STATUS" -eq 0 ] && sed "s/${ESC}\[[0-9;]*m//g" "$LOG" | grep -Eq '(^|[^[:alpha:]])ERR([^[:alpha:]]|$)'; then
  echo "secret scan: the scan did not finish (errors above), so the result is not trusted" >&2
  exit 2
fi
exit "$STATUS"
