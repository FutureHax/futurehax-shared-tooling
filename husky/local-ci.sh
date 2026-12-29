#!/usr/bin/env bash
# Pre-push hook: runs the pull request checks on this machine with act, from the
# unmodified workflow files. Off unless asked for:
#
#   LOCAL_CI=1 git push       run the checks, then let GitHub skip the ones that passed
#   LOCAL_CI=check git push   run the checks only; GitHub runs them again
#
# A failed check stops the push. See "Local CI" in the README.
#
# Git calls it as `pre-push <remote> <url>`, with one line per ref on stdin.
[ -n "${CI:-}" ] && exit 0
[ "${HUSKY:-}" = "0" ] && exit 0
case "${LOCAL_CI:-0}" in
  0 | "" | false) exit 0 ;;
  1 | true) RECORD=1 ;;
  check) RECORD=0 ;;
  *)
    echo "local-ci: LOCAL_CI must be 1 or check, not '$LOCAL_CI'." >&2
    exit 1
    ;;
esac
set -uo pipefail

say() { echo "local-ci: $*"; }
fail() {
  echo "local-ci: $*" >&2
  exit 1
}

TOOLING="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
REPO="$(git rev-parse --show-toplevel)" || exit 1
URL="${2:-$(git remote get-url origin)}"
SLUG="$(sed -nE 's#^.*github\.com[:/]+([^/]+/[^/]+)$#\1#p' <<< "$URL" | sed 's#\.git$##')"
[ -n "$SLUG" ] || fail "the push target is not a GitHub repo: $URL"

# Branches being pushed. Tags and deletions have nothing to check.
SHAS="$(awk '$3 ~ /^refs\/heads\// && $2 !~ /^0+$/ { print $2 }' | sort -u)"
[ -n "$SHAS" ] || exit 0

# Git sets GIT_DIR and friends for hooks. They would redirect the clone below.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)

for tool in docker jq gh; do
  command -v "$tool" > /dev/null 2>&1 || fail "$tool is not installed."
done
docker info > /dev/null 2>&1 || fail "Docker is not running. Start it (see Local CI in the shared-tooling README), or push without LOCAL_CI."
ACT="${LOCAL_CI_ACT:-$("$TOOLING/local-ci/install-act.sh")}" || fail "could not install act."
GITHUB_TOKEN="${LOCAL_CI_TOKEN:-$(gh auth token)}" || fail "no GitHub token. Run: gh auth login"
export GITHUB_TOKEN

CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/futurehax/local-ci"
IMAGE="${LOCAL_CI_IMAGE:-catthehacker/ubuntu:act-latest}"
LOGS="$CACHE/logs/${SLUG##*/}"
mkdir -p "$LOGS"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
docker image inspect "$IMAGE" > /dev/null 2>&1 || docker pull -q "$IMAGE" || fail "could not pull $IMAGE."

# The checks that shared workflows know how to skip, by workflow file.
WORKFLOWS="${LOCAL_CI_WORKFLOWS:-ci.yml doctor.yml}"
STAND_IN=()
for ref in v2 v3 fee1f7d63c2ff003460e3d139729b119787bc349; do
  STAND_IN+=(--local-repository "actions/create-github-app-token@$ref=$TOOLING/local-ci/app-token")
done
# Older gh versions, such as Ubuntu's 2.45, have no `gh variable get`. On an
# error `gh api` prints the response body, so only a success is used.
repo_variable() {
  local value
  value="$(gh api "repos/$SLUG/actions/variables/$1" --jq .value 2> /dev/null)" && printf '%s\n' "$value"
}
VARS=()
MODE="$(repo_variable SECRET_SCAN_MODE)" && [ -n "$MODE" ] && VARS=(--var "SECRET_SCAN_MODE=$MODE")

# Remembers the passed checks in a repo variable. The shared workflows read it in
# a job-level `if`, which GitHub evaluates without a runner.
record() {
  local kept
  kept="$(repo_variable LOCAL_CI_PASSED | grep -E '^[a-z-]+@[0-9a-f]{40}$' | head -n 38)"
  printf '%s\n%s\n' "$1" "$kept" | awk 'NF && !seen[$0]++' | gh variable set LOCAL_CI_PASSED -R "$SLUG" > /dev/null
}

for sha in $SHAS; do
  # A clean copy of the commit. Uncommitted changes must not affect the result.
  SRC="$TMP/$sha"
  git clone -q --no-checkout "$REPO" "$SRC" || fail "could not copy the repo."
  git -C "$SRC" remote set-url origin "https://github.com/$SLUG.git"
  git -C "$SRC" checkout -q --detach "$sha" || fail "could not check out ${sha:0:7}."
  git -C "$SRC" submodule --quiet update --init --recursive || fail "could not fetch the submodules."

  base="${LOCAL_CI_BASE:-$(gh repo view "$SLUG" --json defaultBranchRef --jq .defaultBranchRef.name)}"
  git -C "$SRC" fetch -q origin "$base" || fail "could not fetch $base."
  tip="$(git -C "$SRC" rev-parse FETCH_HEAD)"
  fork="$(git -C "$SRC" merge-base "$tip" "$sha")" || fail "${sha:0:7} shares no history with $base."
  current=1
  [ "$fork" = "$tip" ] || current=0

  jq -n --arg base "$base" --arg fork "$fork" --arg sha "$sha" --arg repo "$SLUG" '{
    action: "synchronize",
    pull_request: {
      number: 0, draft: false,
      head: { ref: "local-ci", sha: $sha, repo: { full_name: $repo } },
      base: { ref: $base, sha: $fork }
    }
  }' > "$TMP/event.json"

  # GitHub does not have this commit yet, so checkouts of the repo are sent to
  # the clean copy.
  printf '[safe]\n\tdirectory = *\n[url "file:///fh-src"]\n\tinsteadOf = https://github.com/%s\n' "$SLUG" > "$TMP/gitconfig"

  passed=()
  for file in $WORKFLOWS; do
    path=".github/workflows/$file"
    grep -qs 'pull_request' "$SRC/$path" || continue
    log="$LOGS/${file%.*}.log"
    say "running $file for ${sha:0:7} (log: $log)"
    start=$SECONDS
    (
      cd "$SRC" && XDG_CACHE_HOME="$CACHE" "$ACT" pull_request -W "$path" -e "$TMP/event.json" \
        -s GITHUB_TOKEN ${VARS[@]+"${VARS[@]}"} "${STAND_IN[@]}" \
        -P "ubuntu-latest=$IMAGE" --pull=false --rm --container-daemon-socket - \
        --container-options "-v $SRC:/fh-src:ro -v $TMP/gitconfig:/etc/gitconfig:ro" \
        --artifact-server-path "$TMP/artifacts" --artifact-server-port "$((20000 + $$ % 20000))" \
        --concurrent-jobs "${LOCAL_CI_JOBS:-2}"
    ) > "$log" 2>&1
    status=$?
    if [ "$status" -ne 0 ]; then
      grep -E '❌|^Error' "$log" | head -n 10
      fail "$file failed after $((SECONDS - start)) s, so nothing was pushed. Full log: $log"
    fi
    # act exits 0 when it ran nothing, and when it left out jobs for an operating
    # system it cannot provide. Neither is a pass.
    if ! grep -q 'Job succeeded' "$log"; then
      say "$file ran no jobs here, so GitHub will run it."
    elif grep -q 'Skipping unsupported platform' "$log"; then
      say "$file passed in $((SECONDS - start)) s, but has jobs that cannot run here, so GitHub will run it."
    else
      say "$file passed in $((SECONDS - start)) s."
      passed+=("${file%.*}@$sha")
    fi
  done

  if [ "$RECORD" = 0 ] || [ "${#passed[@]}" -eq 0 ]; then continue; fi
  if [ "$current" = 0 ]; then
    say "this branch is behind $base, so GitHub will run the checks on the merged result."
  elif record "$(printf '%s\n' "${passed[@]}")"; then
    say "GitHub can skip: ${passed[*]%@*}"
  else
    say "could not save the result, so GitHub will run the checks as usual."
  fi
done
