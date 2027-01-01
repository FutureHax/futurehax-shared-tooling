#!/usr/bin/env bash
# Decides whether a push to main may skip tests its pull request already passed.
#
# Skips only when all of this is true. Anything else, a failed lookup included,
# runs the tests:
#   - the push is the merge of one pull request and nothing else
#   - that branch already held everything on main, so the merged code is the
#     exact code the pull request run checked out
#   - the same workflow's newest pull request run for that commit passed
#   - the pull request never changed its base branch
#
# Needs: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, BEFORE, WORKFLOW_REF, GITHUB_OUTPUT
set -uo pipefail

decide() {
  echo "$2"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$2" >> "$GITHUB_STEP_SUMMARY"
  echo "skip=$1" >> "$GITHUB_OUTPUT"
  exit 0
}
run() { decide false "Running the tests: $1."; }
get() { gh api "repos/$GITHUB_REPOSITORY/$1" --jq "$2" 2> /dev/null; }

# owner/repo/.github/workflows/ci.yml@refs/heads/main
file="${WORKFLOW_REF%@*}"
file="${file#"$GITHUB_REPOSITORY"/}"
case "$file" in .github/workflows/*) ;; *) run "the workflow file is unknown" ;; esac

commit="$(get "commits/$GITHUB_SHA" '[.parents[0].sha, .commit.tree.sha] | join(" ")')" || run "could not read the commit"
read -r parent tree <<< "$commit"
if [ -z "${parent:-}" ] || [ "$parent" != "${BEFORE:-}" ]; then run "the push is more than one merge"; fi

pr="$(get "commits/$GITHUB_SHA/pulls" "[.[] | select(.merged_at != null and .merge_commit_sha == \"$GITHUB_SHA\")] | if length == 1 then .[0] | \"\(.number) \(.head.sha)\" else \"\" end")" || run "could not look up the pull request"
read -r number head <<< "$pr"
if [ -z "${head:-}" ]; then run "no single pull request was merged here"; fi

behind="$(get "compare/$parent...$head" '.behind_by')" || run "could not compare the branch with main"
if [ "$behind" != 0 ]; then run "main had changes that pull request #$number was not tested with"; fi
head_tree="$(get "commits/$head" '.commit.tree.sha')" || run "could not read the branch"
if [ -z "$head_tree" ] || [ "$head_tree" != "$tree" ]; then run "the merged code differs from pull request #$number"; fi

moved="$(get "issues/$number/events?per_page=100" '[.[] | select(.event | test("base"))] | length')" || run "could not read the history of pull request #$number"
if [ "$moved" != 0 ]; then run "pull request #$number changed its base branch"; fi

result="$(get "actions/runs?head_sha=$head&event=pull_request&per_page=100" "[.workflow_runs[] | select(.path == \"$file\")] | sort_by(.created_at) | last | \"\(.status) \(.conclusion)\"")" || run "could not read the pull request checks"
if [ "$result" != "completed success" ]; then run "$file did not pass on pull request #$number"; fi

decide true "Skipping the tests: pull request #$number already passed them on this exact code."
