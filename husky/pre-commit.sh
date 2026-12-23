#!/bin/bash
[ -n "$CI" ] && exit 0
[ "$HUSKY" = "0" ] && exit 0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ensure-node-path.sh
. "$SCRIPT_DIR/ensure-node-path.sh"

cd "$(git rev-parse --show-toplevel)" || exit 1

# Secrets first: it is the fastest check and the only one that cannot be undone
# after a push. Exit 3 means secrets were found; anything else is a scanner fault.
"$SCRIPT_DIR/../secrets/scan.sh" staged
SECRET_STATUS=$?
if [ "$SECRET_STATUS" -eq 3 ]; then
  echo ""
  echo "Commit blocked: possible secret in the staged changes (details above)."
  echo "Real secret: remove it from the change. If it was ever pushed, rotate it."
  echo "False alarm: add its Fingerprint to .gitleaksignore with a comment saying why."
  exit 1
elif [ "$SECRET_STATUS" -ne 0 ]; then
  echo "Commit blocked: the secret scan could not run. Fix it with:"
  echo "  $SCRIPT_DIR/../secrets/install.sh"
  exit 1
fi

npx lint-staged

# Verify the project builds whenever source files are staged.
if git diff --cached --name-only | grep -qE '\.(ts|tsx|js|jsx|mjs|cjs|svelte|vue)$'; then
  npm run build --if-present
fi

# Run module-doctor and block the commit on any error-severity findings.
# Requires @futurehax/module-doctor in devDependencies (file:../futurehax-module-doctor).
if npx --no -- module-doctor --version >/dev/null 2>&1; then
  npx module-doctor audit . --fail-on errors --output -
fi
