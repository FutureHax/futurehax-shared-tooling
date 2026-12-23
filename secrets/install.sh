#!/usr/bin/env bash
# Installs the pinned gitleaks into the user cache and prints its path.
set -euo pipefail

VERSION="8.30.1"
DIR="${FH_GITLEAKS_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/futurehax/gitleaks}/$VERSION"
BIN="$DIR/gitleaks"

if [ -x "$BIN" ]; then
  echo "$BIN"
  exit 0
fi

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ASSET=linux_x64 SHA=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Linux-aarch64 | Linux-arm64) ASSET=linux_arm64 SHA=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  Darwin-arm64) ASSET=darwin_arm64 SHA=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  Darwin-x86_64) ASSET=darwin_x64 SHA=dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709 ;;
  *)
    echo "Unsupported platform: $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL --retry 3 -o "$TMP/gitleaks.tar.gz" \
  "https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/gitleaks_${VERSION}_${ASSET}.tar.gz"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP/gitleaks.tar.gz" | cut -d' ' -f1)"
else
  ACTUAL="$(shasum -a 256 "$TMP/gitleaks.tar.gz" | cut -d' ' -f1)"
fi
if [ "$ACTUAL" != "$SHA" ]; then
  echo "gitleaks checksum mismatch; refusing to install" >&2
  exit 1
fi

tar -xzf "$TMP/gitleaks.tar.gz" -C "$TMP" gitleaks
chmod +x "$TMP/gitleaks"
mkdir -p "$DIR"
mv "$TMP/gitleaks" "$BIN"
echo "$BIN"
