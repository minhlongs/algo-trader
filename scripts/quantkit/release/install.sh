#!/bin/sh
# QuantKit v1.4 ($0 Apple Dev) 1-Command Installer for macOS M1 Max & Linux.
# Zero Homebrew / Zero sudo on macOS arm64: auto-provisions Node 22 LTS + llama-server + QuantKit.app + 3 Kits.
set -eu

QUANTKIT_REPO="${QUANTKIT_REPO:-minhlongs/algo-trader}"
QUANTKIT_VERSION="${QUANTKIT_VERSION:-1.4.0}"
QUANTKIT_NODE_VERSION="${QUANTKIT_NODE_VERSION:-22.14.0}"
QUANTKIT_PORTAL_URL="${QUANTKIT_PORTAL_URL:-https://quantkit-fleet.minhlong-rice.workers.dev}"
QUANTKIT_STATE_DIR="${QUANTKIT_STATE_DIR:-$HOME/.local/share/quantkit}"
QUANTKIT_STATE_DIR="${QUANTKIT_STATE_DIR%/}"
QUANTKIT_BIN_DIR="${QUANTKIT_BIN_DIR:-$HOME/.local/bin}"
QUANTKIT_RUNTIME_DIR="${QUANTKIT_STATE_DIR}/runtime"

CLAIM_CODE=""
NODE_LABEL=""
BYOK_MODE="0"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --claim)
      [ "$#" -ge 2 ] || { printf '[quantkit-install] ERROR: --claim requires a code\n' >&2; exit 1; }
      CLAIM_CODE="$2"
      shift 2
      ;;
    --portal)
      [ "$#" -ge 2 ] || { printf '[quantkit-install] ERROR: --portal requires a URL\n' >&2; exit 1; }
      QUANTKIT_PORTAL_URL="$2"
      shift 2
      ;;
    --node-id)
      [ "$#" -ge 2 ] || { printf '[quantkit-install] ERROR: --node-id requires a value\n' >&2; exit 1; }
      NODE_LABEL="$2"
      shift 2
      ;;
    --byok)
      BYOK_MODE="1"
      shift 1
      ;;
    *)
      shift 1
      ;;
  esac
done

fail() {
  printf '[quantkit-install] ERROR: %s\n' "$1" >&2
  exit 1
}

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

# 1. Resolve or auto-install Node.js >= 22.5 + node:sqlite (zero Homebrew / zero sudo on macOS)
NODE_BIN=""
check_node_bin() {
  CAND="$1"
  [ -x "$CAND" ] || return 1
  OK=$("$CAND" -e "const [maj,min]=process.versions.node.split('.').map(Number); process.stdout.write(maj>22||(maj===22&&min>=5)?'1':'0')" 2>/dev/null || echo 0)
  [ "$OK" = "1" ] || return 1
  "$CAND" --no-warnings -e "import('node:sqlite').then(()=>process.exit(0)).catch(()=>process.exit(1))" 2>/dev/null || return 1
  return 0
}

if check_node_bin "${QUANTKIT_RUNTIME_DIR}/node/bin/node"; then
  NODE_BIN="${QUANTKIT_RUNTIME_DIR}/node/bin/node"
elif command -v node >/dev/null 2>&1 && check_node_bin "$(command -v node)"; then
  NODE_BIN="$(command -v node)"
else
  OS_NAME=$(uname -s)
  ARCH_NAME=$(uname -m)
  if [ "$OS_NAME" = "Darwin" ] && { [ "$ARCH_NAME" = "arm64" ] || [ "$ARCH_NAME" = "x86_64" ]; }; then
    NODE_ARCH=$([ "$ARCH_NAME" = "arm64" ] && echo "arm64" || echo "x64")
    NODE_TAR="node-v${QUANTKIT_NODE_VERSION}-darwin-${NODE_ARCH}.tar.gz"
    NODE_BASE="https://nodejs.org/dist/v${QUANTKIT_NODE_VERSION}"
    printf '[quantkit-install] Auto-installing Node.js v%s (zero Homebrew/sudo)...\n' "$QUANTKIT_NODE_VERSION"
    curl -fsSL "${NODE_BASE}/${NODE_TAR}" -o "${TMP_DIR}/${NODE_TAR}" || fail "Failed to download Node.js v${QUANTKIT_NODE_VERSION}"
    curl -fsSL "${NODE_BASE}/SHASUMS256.txt" -o "${TMP_DIR}/NODE_SHASUMS256.txt" || fail "Failed to download Node.js SHASUMS256.txt"
    EXP_NODE_SHA=$(awk -v f="$NODE_TAR" '$2 == f { print $1; exit }' "${TMP_DIR}/NODE_SHASUMS256.txt")
    [ -n "$EXP_NODE_SHA" ] || fail "Node.js checksum entry not found for ${NODE_TAR}"
    ACT_NODE_SHA=$(compute_sha256 "${TMP_DIR}/${NODE_TAR}")
    [ "$EXP_NODE_SHA" = "$ACT_NODE_SHA" ] || fail "Node.js SHA-256 mismatch"
    mkdir -p "${QUANTKIT_RUNTIME_DIR}/node"
    tar -xzf "${TMP_DIR}/${NODE_TAR}" -C "${QUANTKIT_RUNTIME_DIR}/node" --strip-components=1
    NODE_BIN="${QUANTKIT_RUNTIME_DIR}/node/bin/node"
    check_node_bin "$NODE_BIN" || fail "Auto-installed Node.js failed node:sqlite verification"
    printf '[quantkit-install] Node.js v%s verified & ready.\n' "$QUANTKIT_NODE_VERSION"
  else
    fail "Node.js >= 22.5 with node:sqlite is required. Install Node 22 LTS and re-run."
  fi
fi

TARBALL_NAME="quantkit-v${QUANTKIT_VERSION}.tar.gz"
TARBALL_PATH="${TMP_DIR}/${TARBALL_NAME}"
SHA_PATH="${TMP_DIR}/SHA256SUMS"

# 2. Acquire tarball + SHA256SUMS
if [ -n "${QUANTKIT_LOCAL_TARBALL:-}" ]; then
  [ -f "$QUANTKIT_LOCAL_TARBALL" ] || fail "Local tarball not found: $QUANTKIT_LOCAL_TARBALL"
  [ -n "${QUANTKIT_LOCAL_SHA256:-}" ] && [ -f "$QUANTKIT_LOCAL_SHA256" ] || fail "QUANTKIT_LOCAL_SHA256 is required with QUANTKIT_LOCAL_TARBALL"
  TARBALL_NAME=$(basename "$QUANTKIT_LOCAL_TARBALL")
  TARBALL_PATH="${TMP_DIR}/${TARBALL_NAME}"
  cp "$QUANTKIT_LOCAL_TARBALL" "$TARBALL_PATH"
  cp "$QUANTKIT_LOCAL_SHA256" "$SHA_PATH"
else
  command -v curl >/dev/null 2>&1 || fail "curl is required for remote installation"
  R2_BASE_URL="${QUANTKIT_PORTAL_URL%/}/releases/v${QUANTKIT_VERSION}"
  GH_BASE_URL="https://github.com/${QUANTKIT_REPO}/releases/download/qk-v${QUANTKIT_VERSION}"
  if [ -n "${QUANTKIT_TARBALL_URL:-}" ]; then
    TARBALL_URL="$QUANTKIT_TARBALL_URL"
    SHA_URL="${QUANTKIT_SHA256_URL:-${GH_BASE_URL}/SHA256SUMS}"
    printf '[quantkit-install] Downloading %s...\n' "$TARBALL_URL"
    curl -fsSL "$TARBALL_URL" -o "$TARBALL_PATH" || fail "Failed to download tarball"
    curl -fsSL "$SHA_URL" -o "$SHA_PATH" || fail "Failed to download SHA256SUMS"
  else
    printf '[quantkit-install] Downloading %s (R2 primary -> GitHub fallback)...\n' "$TARBALL_NAME"
    if ! (curl -fsSL "${R2_BASE_URL}/${TARBALL_NAME}" -o "$TARBALL_PATH" && curl -fsSL "${R2_BASE_URL}/SHA256SUMS" -o "$SHA_PATH"); then
      curl -fsSL "${GH_BASE_URL}/${TARBALL_NAME}" -o "$TARBALL_PATH" || fail "Failed to download tarball"
      curl -fsSL "${GH_BASE_URL}/SHA256SUMS" -o "$SHA_PATH" || fail "Failed to download SHA256SUMS"
    fi
  fi
fi

# 3. Mandatory fail-closed SHA-256 verification
EXPECTED_SHA=$(awk -v f="$TARBALL_NAME" '$2 == f { print $1; exit }' "$SHA_PATH")
[ -n "$EXPECTED_SHA" ] || fail "Checksum entry for ${TARBALL_NAME} not found in SHA256SUMS"
ACTUAL_SHA=$(compute_sha256 "$TARBALL_PATH")
if [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
  fail "SHA-256 mismatch for ${TARBALL_NAME} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})"
fi
printf '[quantkit-install] SHA-256 verified: %s\n' "$ACTUAL_SHA"

# 4. Extract into OTA-aligned releases/<version> and swap `current` symlink atomically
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
"$NODE_BIN" -e "require('node:fs').renameSync(process.argv[1], process.argv[2]);" "$TMP_LINK" "$CURRENT_LINK"

# 5. Install wrapper executable at ~/.local/bin/qk bound to verified NODE_BIN & OTA `current` symlink
cat > "${QUANTKIT_BIN_DIR}/qk" <<EOF
#!/bin/sh
exec "${NODE_BIN}" --no-warnings "${CURRENT_LINK}/scripts/quantkit/qk.mjs" "\$@"
EOF
chmod 755 "${QUANTKIT_BIN_DIR}/qk"

# Idempotently add ~/.local/bin to ~/.zshrc on macOS/zsh so `qk` works in new terminals
if [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ -z "${QUANTKIT_NO_RC:-}" ]; then
  ZSHRC="${HOME}/.zshrc"
  if [ ! -f "$ZSHRC" ] || ! grep -Fq "${QUANTKIT_BIN_DIR}" "$ZSHRC" 2>/dev/null; then
    printf '\nexport PATH="%s:$PATH"\n' "$QUANTKIT_BIN_DIR" >> "$ZSHRC"
  fi
fi

printf '[quantkit-install] Installed QuantKit v%s -> %s (current -> %s)\n' "$QUANTKIT_VERSION" "${QUANTKIT_BIN_DIR}/qk" "$RELEASE_TARGET"

for SHADOW_QK in /opt/homebrew/bin/qk /usr/local/bin/qk; do
  if [ -e "$SHADOW_QK" ] && [ "$SHADOW_QK" != "${QUANTKIT_BIN_DIR}/qk" ]; then
    printf '[quantkit-install] WARNING: %s may shadow %s in PATH. Run `brew uninstall qk` or prepend %s to PATH.\n' "$SHADOW_QK" "${QUANTKIT_BIN_DIR}/qk" "$QUANTKIT_BIN_DIR" >&2
  fi
done

# 6. Auto-activate Claim Code (Flow A: 1-command Web Portal -> License + Fleet Join)
if [ -n "$CLAIM_CODE" ]; then
  printf '[quantkit-install] Activating license & joining Fleet...\n'
  if [ -n "$NODE_LABEL" ]; then
    "${QUANTKIT_BIN_DIR}/qk" claim "$CLAIM_CODE" --url "$QUANTKIT_PORTAL_URL" --node-id "$NODE_LABEL" || fail "Claim activation failed"
  else
    "${QUANTKIT_BIN_DIR}/qk" claim "$CLAIM_CODE" --url "$QUANTKIT_PORTAL_URL" || fail "Claim activation failed"
  fi
  "${QUANTKIT_BIN_DIR}/qk" kit install cashclaw --json >/dev/null 2>&1 || true
fi

# 7. Auto-configure M1 Max Local Metal :8090 (unless --byok or CI/test mode)
if [ "$BYOK_MODE" = "0" ] && [ -z "${CI:-}" ] && [ -z "${QUANTKIT_NO_LAUNCH:-}" ] && [ -z "${QUANTKIT_LOCAL_TARBALL:-}" ]; then
  OS_NAME=$(uname -s)
  ARCH_NAME=$(uname -m)
  if [ "$OS_NAME" = "Darwin" ] && [ "$ARCH_NAME" = "arm64" ]; then
    RAM_BYTES=$(sysctl -n hw.memsize 2>/dev/null || echo 0)
    RAM_GB=$((RAM_BYTES / 1073741824))
    if [ "$RAM_GB" -ge 32 ]; then
      if ! curl -fsS -m 2 http://127.0.0.1:8090/health >/dev/null 2>&1; then
        LLAMA_DIR="${QUANTKIT_RUNTIME_DIR}/llama"
        if ! command -v llama-server >/dev/null 2>&1 && [ ! -x "${LLAMA_DIR}/llama-server" ]; then
          printf '[quantkit-install] Installing prebuilt llama-server arm64 (zero Homebrew)...\n'
          LLAMA_META=$(curl -fsSL https://api.github.com/repos/ggml-org/llama.cpp/releases/latest 2>/dev/null | "$NODE_BIN" -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const a=(d.assets||[]).find(x=>/macos-arm64\.(zip|tar\.gz)$/i.test(x.name)); if(a && typeof a.browser_download_url==='string' && a.browser_download_url.startsWith('https://github.com/ggml-org/llama.cpp/releases/download/')) { const dig=typeof a.digest==='string'&&a.digest.startsWith('sha256:')?a.digest.slice(7):''; console.log(a.browser_download_url+'|'+dig); }" 2>/dev/null || true)
          LLAMA_URL=$(printf '%s' "$LLAMA_META" | cut -d'|' -f1)
          LLAMA_SHA=$(printf '%s' "$LLAMA_META" | cut -d'|' -f2)
          if [ -n "$LLAMA_URL" ]; then
            mkdir -p "$LLAMA_DIR"
            LLAMA_ARC="${TMP_DIR}/llama-arm64"
            if curl -fsSL "$LLAMA_URL" -o "$LLAMA_ARC"; then
              LLAMA_OK="0"
              if [ -n "$LLAMA_SHA" ]; then
                ACT_LLAMA_SHA=$(compute_sha256 "$LLAMA_ARC")
                if [ "$ACT_LLAMA_SHA" = "$LLAMA_SHA" ]; then
                  LLAMA_OK="1"
                else
                  printf '[quantkit-install] WARNING: llama-server SHA-256 mismatch, skipping auto-extract.\n' >&2
                fi
              else
                printf '[quantkit-install] WARNING: llama-server SHA-256 digest missing from release metadata, skipping auto-extract.\n' >&2
              fi
              if [ "$LLAMA_OK" = "1" ]; then
                case "$LLAMA_URL" in
                  *.zip) unzip -q -o "$LLAMA_ARC" -d "${TMP_DIR}/llama-ext" 2>/dev/null || true ;;
                  *.tar.gz) mkdir -p "${TMP_DIR}/llama-ext" && tar -xzf "$LLAMA_ARC" -C "${TMP_DIR}/llama-ext" 2>/dev/null || true ;;
                esac
                FOUND_LLAMA=$(find "${TMP_DIR}/llama-ext" -type f -name 'llama-server' 2>/dev/null | head -n 1 || true)
                if [ -n "$FOUND_LLAMA" ]; then
                  cp "$FOUND_LLAMA" "${LLAMA_DIR}/llama-server"
                  find "$(dirname "$FOUND_LLAMA")" -maxdepth 1 -name '*.dylib' -exec cp {} "$LLAMA_DIR/" \; 2>/dev/null || true
                  find "$(dirname "$FOUND_LLAMA")" -maxdepth 1 -name '*.metal' -exec cp {} "$LLAMA_DIR/" \; 2>/dev/null || true
                  chmod 755 "${LLAMA_DIR}/llama-server"
                  xattr -dr com.apple.quarantine "$LLAMA_DIR" 2>/dev/null || true
                  for BIN_F in "${LLAMA_DIR}/llama-server" "${LLAMA_DIR}"/*.dylib; do
                    [ -f "$BIN_F" ] || continue
                    codesign --verify "$BIN_F" >/dev/null 2>&1 || codesign --force --sign - "$BIN_F" >/dev/null 2>&1 || true
                  done
                fi
              fi
            fi
          fi
        fi
        "${QUANTKIT_BIN_DIR}/qk" metal setup-m1max --ram "$RAM_GB" || true
      fi
      "${QUANTKIT_BIN_DIR}/qk" poly daemon start || true
    fi
  fi
fi

# 8. Local-Synthesized /Applications/QuantKit.app ($0 Apple Dev — zero quarantine, zero Gatekeeper popup)
if [ "$(uname -s)" = "Darwin" ] && [ -z "${CI:-}" ] && [ -z "${QUANTKIT_NO_APP:-}" ] && [ -z "${QUANTKIT_LOCAL_TARBALL:-}" ]; then
  APP_DIR="/Applications/QuantKit.app"
  if [ ! -w "/Applications" ]; then
    mkdir -p "${HOME}/Applications"
    APP_DIR="${HOME}/Applications/QuantKit.app"
  fi
  mkdir -p "${APP_DIR}/Contents/MacOS" "${APP_DIR}/Contents/Resources"
  cat > "${APP_DIR}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>QuantKit</string>
  <key>CFBundleIdentifier</key><string>us.quantkit.warroom</string>
  <key>CFBundleName</key><string>QuantKit</string>
  <key>CFBundleDisplayName</key><string>QuantKit</string>
  <key>CFBundleVersion</key><string>${QUANTKIT_VERSION}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
</dict></plist>
PLIST
  cat > "${APP_DIR}/Contents/Resources/launch-warroom.command" <<CMD
#!/bin/sh
export PATH="${QUANTKIT_BIN_DIR}:/usr/local/bin:/usr/bin:/bin"
exec "${QUANTKIT_BIN_DIR}/qk"
CMD
  chmod 755 "${APP_DIR}/Contents/Resources/launch-warroom.command"
  cat > "${APP_DIR}/Contents/MacOS/QuantKit" <<LAUNCHER
#!/bin/sh
exec /usr/bin/open -a Terminal "${APP_DIR}/Contents/Resources/launch-warroom.command"
LAUNCHER
  chmod 755 "${APP_DIR}/Contents/MacOS/QuantKit"
  mdimport "$APP_DIR" >/dev/null 2>&1 || true
  printf '[quantkit-install] App ready: %s (Spotlight -> "QuantKit")\n' "$APP_DIR"
fi

if [ -z "${CI:-}" ] && [ -z "${QUANTKIT_NO_LAUNCH:-}" ] && [ -z "${QUANTKIT_LOCAL_TARBALL:-}" ] && (true </dev/tty >/dev/tty) 2>/dev/null; then
  printf '[quantkit-install] Launching QuantKit War Room...\n'
  cleanup
  trap - EXIT INT TERM
  if [ "$BYOK_MODE" = "1" ]; then
    exec "${QUANTKIT_BIN_DIR}/qk" setup </dev/tty >/dev/tty 2>&1
  else
    exec "${QUANTKIT_BIN_DIR}/qk" </dev/tty >/dev/tty 2>&1
  fi
fi

printf '[quantkit-install] Run: %s\n' "${QUANTKIT_BIN_DIR}/qk"
