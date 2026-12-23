#!/usr/bin/env bash
# Runs scan.sh for a GitHub Actions event and applies the report/block mode.
# A scanner failure always fails the job, whatever the mode.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="${MODE:-report}"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"

case "$MODE" in
  report | block) ;;
  *)
    echo "::error::Unknown secret scan mode '$MODE'. Use report or block."
    exit 2
    ;;
esac

case "${EVENT:-}" in
  pull_request | pull_request_target) SCAN=(range "$PR_BASE" "$PR_HEAD") ;;
  push)
    # New branches have an all-zero "before", and a force-push can name a commit
    # that no longer exists. Scan everything in both cases.
    if git rev-parse --verify --quiet "${PUSH_BEFORE:-none}^{commit}" >/dev/null; then
      SCAN=(range "$PUSH_BEFORE" "$HEAD_SHA")
    else
      SCAN=(history)
    fi
    ;;
  *) SCAN=(history) ;;
esac

"$HERE/scan.sh" "${SCAN[@]}"
STATUS=$?

case "$STATUS" in
  0)
    echo "No secrets found (${SCAN[0]} scan)." | tee -a "$SUMMARY"
    exit 0
    ;;
  3) ;;
  *)
    echo "::error::Secret scan could not run (exit $STATUS)."
    exit "$STATUS"
    ;;
esac

{
  echo "### Possible secrets found"
  echo
  echo "| Rule | File | Line | Fingerprint |"
  echo "|---|---|---|---|"
  jq -r '.[:50][] | "| \(.RuleID) | `\(.File)` | \(.StartLine) | `\(.Fingerprint)` |"' "$FH_SCAN_REPORT"
  echo
  echo "Real secret: rotate it first, then remove it. Deleting the line does not remove it from history."
  echo
  echo "False alarm: add the fingerprint to \`.gitleaksignore\` with a comment saying why."
} >>"$SUMMARY"

COUNT="$(jq length "$FH_SCAN_REPORT")"
if [ "$MODE" = block ]; then
  echo "::error::$COUNT possible secret(s) found. See the job summary."
  exit 1
fi
echo "::warning::$COUNT possible secret(s) found. Report mode, so this does not fail the build."
