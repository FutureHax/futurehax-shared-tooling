#!/usr/bin/env bash
# Moves a consumer repo's .shared-tooling submodule to one commit of
# futurehax-shared-tooling and pushes the change to the consumer's branch.
#
#   bump-consumer.sh <tooling-checkout> [sha]
#
# Run from the root of the consumer repo. <tooling-checkout> is a full clone of
# futurehax-shared-tooling with origin/main fetched. [sha] is the commit to pin;
# without it the newest release on main is used (the tip of main when there is
# no release tag). BRANCH names the consumer branch to update (default:
# GITHUB_REF_NAME).
#
# - The commit must be on shared-tooling's main, so a dispatch cannot pin
#   anything else.
# - A commit older than the current pin is skipped: dispatches can arrive late.
# - Generated Claude rules are refreshed in the same commit, because some
#   Cursor rules are links into the submodule.
# - A repo that has Husky hooks but no .husky/pre-push gets the shared one, which
#   does nothing unless a push asks for it (LOCAL_CI). An existing file is kept.
# - When the branch moved meanwhile, the bump is redone on the new tip.
set -euo pipefail

TOOLING="${1:?usage: bump-consumer.sh <tooling-checkout> [sha]}"
SHA="${2:-}"
BRANCH="${BRANCH:-${GITHUB_REF_NAME:-}}"
SUBMODULE=.shared-tooling
ATTEMPTS="${BUMP_ATTEMPTS:-5}"

fail() {
  echo "bump-consumer: $*" >&2
  exit 1
}

[ -n "$BRANCH" ] || fail "no branch given (set BRANCH or GITHUB_REF_NAME)"
TOOLING="$(cd "$TOOLING" && pwd -P)" || fail "tooling checkout not found"
# The consumer checkout is reset below, so tooling kept inside it could be
# replaced by files the consumer tracks.
case "$TOOLING/" in
  "$(pwd -P)"/*) fail "the tooling checkout must be outside the consumer repo" ;;
esac

if [ -z "$SHA" ]; then
  newest="$(git -C "$TOOLING" tag --list 'v[0-9]*' --merged origin/main | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)"
  SHA="$(git -C "$TOOLING" rev-parse "${newest:-origin/main}^{commit}")"
fi
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail "not a full commit id: $SHA"
git -C "$TOOLING" cat-file -e "$SHA^{commit}" 2> /dev/null || fail "$SHA is not a commit in shared-tooling"
git -C "$TOOLING" merge-base --is-ancestor "$SHA" origin/main || fail "$SHA is not on shared-tooling's main"
SHORT="${SHA:0:7}"

HOOK_TEMPLATE="$TOOLING/templates/pre-push"

export HUSKY=0
git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"

# Puts the submodule's files at the target commit, so links into it resolve to
# the content being pinned. Only the rule generator reads them.
materialize() {
  if [ -e "$SUBMODULE/.git" ]; then
    # Every allowed commit is on main, so fetching main brings it along. A
    # commit id alone cannot be fetched from a local clone.
    if ! git -C "$SUBMODULE" cat-file -e "$SHA^{commit}" 2> /dev/null; then
      git -C "$SUBMODULE" -c protocol.file.allow=always fetch -q "$TOOLING" refs/remotes/origin/main
    fi
    git -C "$SUBMODULE" checkout -q --detach "$SHA"
  else
    rm -rf "$SUBMODULE"
    git -C "$TOOLING" worktree prune
    git -C "$TOOLING" worktree add -q --detach "$PWD/$SUBMODULE" "$SHA"
  fi
}

# A rule source may be a link. It is copied into .claude/rules and pushed, so
# it must point at a rule file or into the submodule, never at .git or outside.
check_rule_sources() {
  local root rules tooling source real folder
  # The folders themselves must be real: a linked folder would be read, or
  # written, somewhere this check does not look.
  for folder in .cursor .cursor/rules .claude .claude/rules; do
    [ ! -L "$folder" ] || fail "$folder is a link; rules are not regenerated through linked folders"
  done
  root="$(pwd -P)"
  rules="$root/.cursor/rules"
  tooling="$(cd "$SUBMODULE" && pwd -P)"
  # find, not a glob: a glob skips names that start with a dot.
  while IFS= read -r -d "" source; do
    # A link whose target is missing is skipped by the generator too.
    real="$(realpath -e "$source" 2> /dev/null)" || continue
    [ -f "$real" ] || fail "rule source $source is not a file"
    case "$real" in
      "$rules"/* | "$tooling"/*) ;;
      *) fail "rule source $source points outside the rules folder and the submodule" ;;
    esac
    case "$real" in
      */.git | */.git/*) fail "rule source $source points into git's own files" ;;
    esac
  done < <(find .cursor/rules -name "*.mdc" -print0)
}

# Adds the pre-push hook that offers local CI. The pinned commit must have the
# script it calls. It tolerates a submodule that is not checked out, because a
# missing file would block every push.
add_pre_push_hook() {
  local blob
  [ -n "$(git ls-tree HEAD .husky/pre-commit)" ] || return 0
  [ -z "$(git ls-tree HEAD .husky/pre-push)" ] || return 0
  git -C "$TOOLING" cat-file -e "$1:husky/local-ci.sh" 2> /dev/null || return 0
  blob="$(git hash-object -w --stdin < "$HOOK_TEMPLATE")"
  git update-index --add --cacheinfo "100755,$blob,.husky/pre-push"
}

attempt=1
while [ "$attempt" -le "$ATTEMPTS" ]; do
  git fetch -q origin "$BRANCH"
  git reset -q --hard FETCH_HEAD

  entry="$(git ls-tree HEAD "$SUBMODULE")"
  [ "$(echo "$entry" | awk '{print $1}')" = 160000 ] || fail "$SUBMODULE is not a submodule in this repo"
  current="$(echo "$entry" | awk '{print $3}')"

  # A newer run may have pinned a commit this checkout of shared-tooling has
  # not seen yet. Fetch before comparing, or the pin could move backwards.
  if ! git -C "$TOOLING" cat-file -e "$current^{commit}" 2> /dev/null; then
    git -C "$TOOLING" fetch -q origin main
  fi

  target="$SHA"
  if [ "$current" != "$SHA" ] && git -C "$TOOLING" merge-base --is-ancestor "$SHA" "$current" 2> /dev/null; then
    echo "The pin (${current:0:7}) is already newer than $SHORT; keeping it."
    target="$current"
  fi

  git update-index --cacheinfo "160000,$target,$SUBMODULE"
  add_pre_push_hook "$target"

  if [ -d .claude/rules ] && [ -d .cursor/rules ]; then
    SHA="$target" materialize
    check_rule_sources
    node "$TOOLING/scripts/sync-agent-rules.mjs" . --quiet
    git add -A .claude/rules
  fi

  if git diff --cached --quiet; then
    echo "Already up to date at ${target:0:7}."
    exit 0
  fi

  if [ "$current" != "$target" ]; then
    git commit -q -m "chore(deps): update shared-tooling to ${target:0:7}"
  elif git diff --cached --quiet -- .husky; then
    git commit -q -m "chore: regenerate Claude rules"
  else
    git commit -q -m "chore: add the shared pre-push hook"
  fi

  if git push -q origin "HEAD:$BRANCH"; then
    echo "Pushed to $BRANCH: $(git log -1 --format=%s)"
    exit 0
  fi
  echo "Push rejected (attempt $attempt of $ATTEMPTS); redoing the bump on the new tip."
  attempt=$((attempt + 1))
done

fail "could not push after $ATTEMPTS attempts"
