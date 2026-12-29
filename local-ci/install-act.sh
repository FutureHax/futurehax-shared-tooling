#!/usr/bin/env bash
# Installs the pinned act (https://github.com/nektos/act) into the user cache
# and prints its path.
set -euo pipefail

VERSION="0.2.99"
DIR="${FH_ACT_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/futurehax/act}/$VERSION"
BIN="$DIR/act"

if [ -x "$BIN" ]; then
  echo "$BIN"
  exit 0
fi

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ASSET=Linux_x86_64 SHA=244abf6b011257ae959be907d618a8243863991020190c9107e151b545e32cdd ;;
  Linux-aarch64 | Linux-arm64) ASSET=Linux_arm64 SHA=e7544abd0d74a06fd63a158a45c0f935c54a3f8759bf4c615034b1eb66d3a950 ;;
  Darwin-arm64) ASSET=Darwin_arm64 SHA=53e650238211e6af86458c252e896dac30497eb16fecf08dd7fef4d9ce6eec5b ;;
  Darwin-x86_64) ASSET=Darwin_x86_64 SHA=67129cc527906cad2cbfe90fbae73d0fc9c077d481c8fea2da874c94e0500203 ;;
  *)
    echo "Unsupported platform: $(uname -s) $(uname -m)" >&2
    exit 1
    ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL --retry 3 -o "$TMP/act.tar.gz" \
  "https://github.com/nektos/act/releases/download/v${VERSION}/act_${ASSET}.tar.gz"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP/act.tar.gz" | cut -d' ' -f1)"
else
  ACTUAL="$(shasum -a 256 "$TMP/act.tar.gz" | cut -d' ' -f1)"
fi
if [ "$ACTUAL" != "$SHA" ]; then
  echo "act checksum mismatch; refusing to install" >&2
  exit 1
fi

tar -xzf "$TMP/act.tar.gz" -C "$TMP" act
chmod +x "$TMP/act"
mkdir -p "$DIR"
mv "$TMP/act" "$BIN"
echo "$BIN"
