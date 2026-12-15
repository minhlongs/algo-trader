#!/bin/sh
# QuantKit ($0 Apple Dev) Installer for macOS & Linux — Pure Node.js ESM + Mandatory SHA-256 Verification.
set -eu

QUANTKIT_REPO="${QUANTKIT_REPO:-minhlongs/algo-trader}"
QUANTKIT_VERSION="${QUANTKIT_VERSION:-1.2.0}"
QUANTKIT_STATE_DIR="${QUANTKIT_STATE_DIR:-$HOME/.local/share/quantkit}"
QUANTKIT_STATE_DIR="${QUANTKIT_STATE_DIR%/}"
QUANTKIT_BIN_DIR="${QUANTKIT_BIN_DIR:-$HOME/.local/bin}"

fail() {
  printf '[quantkit-install] ERROR: %s\n' "$1" >&2
  exit 1
}

# 1. Verify Node.js >= 22.5 and built-in node:sqlite (required by standalone PolyKit daemon)
if ! command -v node >/dev/null 2>&1; then
  fail "Node.js >= 22.5 is required. On macOS run: brew install node"
fi
NODE_OK=$(node -e "const [maj,min]=process.versions.node.split('.').map(Number); process.stdout.write(maj>22||(maj===22&&min>=5)?'1':'0')" 2>/dev/null || echo 0)
if [ "$NODE_OK" != "1" ]; then
  fail "Node.js >= 22.5 is required for built-in node:sqlite (found $(node -v)). Run: brew upgrade node"
fi
if ! node --no-warnings -e "import('node:sqlite').then(()=>process.exit(0)).catch(()=>process.exit(1))" 2>/dev/null; then
  fail "Node.js built-in node:sqlite module unavailable ($(node -v)). Upgrade to Node.js >= 22.5."
fi

# 2. Pick SHA-256 checker
compute_sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    fail "Neither shasum nor sha256sum found"
  fi
}

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/quantkit-install.XXXXXX")
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

TARBALL_NAME="quantkit-v${QUANTKIT_VERSION}.tar.gz"
TARBALL_PATH="${TMP_DIR}/${TARBALL_NAME}"
SHA_PATH="${TMP_DIR}/SHA256SUMS"

# 3. Acquire tarball + SHA256SUMS (supports local files for air-gapped/CI verification or HTTPS GitHub Releases)
if [ -n "${QUANTKIT_LOCAL_TARBALL:-}" ]; then
  [ -f "$QUANTKIT_LOCAL_TARBALL" ] || fail "Local tarball not found: $QUANTKIT_LOCAL_TARBALL"
  [ -n "${QUANTKIT_LOCAL_SHA256:-}" ] && [ -f "$QUANTKIT_LOCAL_SHA256" ] || fail "QUANTKIT_LOCAL_SHA256 is required with QUANTKIT_LOCAL_TARBALL"
  TARBALL_NAME=$(basename "$QUANTKIT_LOCAL_TARBALL")
  TARBALL_PATH="${TMP_DIR}/${TARBALL_NAME}"
  cp "$QUANTKIT_LOCAL_TARBALL" "$TARBALL_PATH"
  cp "$QUANTKIT_LOCAL_SHA256" "$SHA_PATH"
else
  command -v curl >/dev/null 2>&1 || fail "curl is required for remote installation"
  BASE_URL="https://github.com/${QUANTKIT_REPO}/releases/download/qk-v${QUANTKIT_VERSION}"
  TARBALL_URL="${QUANTKIT_TARBALL_URL:-${BASE_URL}/${TARBALL_NAME}}"
  SHA_URL="${QUANTKIT_SHA256_URL:-${BASE_URL}/SHA256SUMS}"
  printf '[quantkit-install] Downloading %s...\n' "$TARBALL_URL"
  curl -fsSL "$TARBALL_URL" -o "$TARBALL_PATH" || fail "Failed to download tarball"
  curl -fsSL "$SHA_URL" -o "$SHA_PATH" || fail "Failed to download SHA256SUMS"
fi

# 4. Mandatory fail-closed SHA-256 verification
EXPECTED_SHA=$(awk -v f="$TARBALL_NAME" '$2 == f { print $1; exit }' "$SHA_PATH")
[ -n "$EXPECTED_SHA" ] || fail "Checksum entry for ${TARBALL_NAME} not found in SHA256SUMS"
ACTUAL_SHA=$(compute_sha256 "$TARBALL_PATH")
if [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
  fail "SHA-256 mismatch for ${TARBALL_NAME} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})"
fi
printf '[quantkit-install] SHA-256 verified: %s\n' "$ACTUAL_SHA"

# 5. Extract into OTA-aligned releases/<version> and swap `current` symlink atomically
EXTRACT_DIR="${TMP_DIR}/extract"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$TARBALL_PATH" -C "$EXTRACT_DIR"
PKG_DIR="${EXTRACT_DIR}/${TARBALL_NAME%.tar.gz}"
[ -f "${PKG_DIR}/scripts/quantkit/qk.mjs" ] || fail "Invalid tarball layout: scripts/quantkit/qk.mjs missing"

RELEASES_DIR="${QUANTKIT_STATE_DIR}/releases"
RELEASE_TARGET="${RELEASES_DIR}/${QUANTKIT_VERSION}"
CURRENT_LINK="${QUANTKIT_STATE_DIR}/current"
mkdir -p "$RELEASES_DIR" "$QUANTKIT_BIN_DIR"
STAGE_TARGET="${RELEASE_TARGET}.new.$$"
rm -rf "$STAGE_TARGET"
cp -R "$PKG_DIR" "$STAGE_TARGET"
rm -rf "$RELEASE_TARGET"
mv "$STAGE_TARGET" "$RELEASE_TARGET"

TMP_LINK="${CURRENT_LINK}.tmp.$$"
ln -sfn "$RELEASE_TARGET" "$TMP_LINK"
node -e "require('node:fs').renameSync(process.argv[1], process.argv[2]);" "$TMP_LINK" "$CURRENT_LINK"

# 6. Install wrapper executable at ~/.local/bin/qk pointing to OTA `current` symlink
cat > "${QUANTKIT_BIN_DIR}/qk" <<EOF
#!/bin/sh
exec node --no-warnings "${CURRENT_LINK}/scripts/quantkit/qk.mjs" "\$@"
EOF
chmod 755 "${QUANTKIT_BIN_DIR}/qk"

printf '[quantkit-install] Installed QuantKit v%s -> %s (current -> %s)\n' "$QUANTKIT_VERSION" "${QUANTKIT_BIN_DIR}/qk" "$RELEASE_TARGET"

case ":${PATH:-}:" in
  *":${QUANTKIT_BIN_DIR}:"*) ;;
  *)
    printf '[quantkit-install] Add to PATH for future shells: export PATH="%s:$PATH"\n' "$QUANTKIT_BIN_DIR"
    ;;
esac

for SHADOW_QK in /opt/homebrew/bin/qk /usr/local/bin/qk; do
  if [ -e "$SHADOW_QK" ] && [ "$SHADOW_QK" != "${QUANTKIT_BIN_DIR}/qk" ]; then
    printf '[quantkit-install] WARNING: %s may shadow %s in PATH. Run `brew uninstall qk` or prepend %s to PATH.\n' "$SHADOW_QK" "${QUANTKIT_BIN_DIR}/qk" "$QUANTKIT_BIN_DIR" >&2
  fi
done

if [ -z "${CI:-}" ] && [ -z "${QUANTKIT_NO_LAUNCH:-}" ] && [ -z "${QUANTKIT_LOCAL_TARBALL:-}" ] && (true </dev/tty >/dev/tty) 2>/dev/null; then
  printf '[quantkit-install] Launching QuantKit Smart Setup & War Room...\n'
  cleanup
  trap - EXIT INT TERM
  exec "${QUANTKIT_BIN_DIR}/qk" </dev/tty >/dev/tty 2>&1
fi

printf '[quantkit-install] Run: %s\n' "${QUANTKIT_BIN_DIR}/qk"
