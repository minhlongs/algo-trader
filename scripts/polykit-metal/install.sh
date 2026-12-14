#!/usr/bin/env bash
# install.sh — 1-Command Apple Silicon (M1/M2/M3/M4 Pro/Max/Ultra) PolyKit Metal Installer.
#
# Usage:
#   ./scripts/polykit-metal/install.sh --check             # Preflight-only check (RAM/disk/Node/uv/curl/pnpm/claude)
#   ./scripts/polykit-metal/install.sh                     # Full setup (llama + Qwen4 + shims + workspace)
#   ./scripts/polykit-metal/install.sh --install-service   # Also install reboot-proof macOS LaunchAgent (24/7 fleet)
#   ./scripts/polykit-metal/install.sh --skip-model        # Setup shims & lean workspace only (skip GGUF)
#   ./scripts/polykit-metal/install.sh --skip-build        # Skip compiling dist/ CLI bundle (use tsx fallback)
#   ./scripts/polykit-metal/install.sh --no-install-llama  # Skip llama installer (use existing binary or remote)
#   ./scripts/polykit-metal/install.sh --launch            # Setup + start Metal server + open Terminal UI

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
ORIG_PATH="${PATH:-}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

CHECK_ONLY=0
SKIP_MODEL=0
SKIP_BUILD=0
INSTALL_LLAMA=1
LAUNCH_AFTER=0
INSTALL_SERVICE=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --skip-model) SKIP_MODEL=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --no-install-llama) INSTALL_LLAMA=0 ;;
    --launch) LAUNCH_AFTER=1 ;;
    --install-service) INSTALL_SERVICE=1 ;;
    -h|--help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "[polykit-metal] ERROR: Unknown flag '$arg' (try --help)" >&2
      exit 2
      ;;
  esac
done

FAILURES=0
fail() { echo "[polykit-metal] ERROR: $1" >&2; FAILURES=$((FAILURES + 1)); }
warn() { echo "[polykit-metal] WARN:  $1" >&2; }
ok()   { echo "[polykit-metal] OK:    $1"; }

echo "[polykit-metal] Running Apple Silicon preflight (100% Paper Mode / \$0 real capital)..."

if [[ "$(uname -s)" != "Darwin" ]] || [[ "$(uname -m)" != "arm64" ]]; then
  fail "Requires macOS on Apple Silicon (Darwin/arm64)."
else
  CHIP="$(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo 'Apple Silicon')"
  ok "Platform: macOS arm64 ($CHIP)"
fi

RAM_BYTES="$(sysctl -n hw.memsize 2>/dev/null || echo 0)"
[[ "$RAM_BYTES" =~ ^[0-9]+$ ]] || RAM_BYTES=0
RAM_GB=$(( RAM_BYTES / 1073741824 ))
MIN_DISK_GB=35
if [[ "$RAM_GB" -lt 24 ]]; then
  if [[ -n "${POLYKIT_REMOTE_URL:-}" ]] || [[ "$SKIP_MODEL" -eq 1 ]]; then
    warn "Unified memory is ${RAM_GB} GB (< 24 GB required for local Qwen4-35B); remote/skip-model mode permitted."
    MIN_DISK_GB=5
  else
    fail "Unified memory is ${RAM_GB} GB (< 24 GB required for local Qwen4-35B). Pass --skip-model or set POLYKIT_REMOTE_URL."
  fi
elif [[ "$RAM_GB" -lt 48 ]]; then
  MIN_DISK_GB=22
  ok "Unified Memory: ${RAM_GB} GB (auto-tier: UD-IQ3_XXS ~18 GB + cool-fast, zero Metal-OOM)"
else
  MIN_DISK_GB=35
  ok "Unified Memory: ${RAM_GB} GB (auto-tier: UD-IQ4_XS ~30 GB + 73k/65k + cool-fast)"
fi

FREE_KB="$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
[[ "$FREE_KB" =~ ^[0-9]+$ ]] || FREE_KB=0
FREE_GB=$(( FREE_KB / 1048576 ))
if [[ "$SKIP_MODEL" -eq 1 ]]; then MIN_DISK_GB=5; fi
if [[ "$FREE_GB" -lt "$MIN_DISK_GB" ]]; then
  fail "Free disk space is ${FREE_GB} GB (need >= ${MIN_DISK_GB} GB for Qwen4 GGUF + workspace)."
else
  ok "Free Disk: ${FREE_GB} GB (need >= ${MIN_DISK_GB} GB)"
fi

if ! command -v node >/dev/null 2>&1; then
  fail "Node.js (>= 22.5) not found. Install via: brew install node"
else
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]' 2>/dev/null || echo 0)"
  [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || NODE_MAJOR=0
  [[ "$NODE_MINOR" =~ ^[0-9]+$ ]] || NODE_MINOR=0
  if [[ "$NODE_MAJOR" -lt 22 ]] || { [[ "$NODE_MAJOR" -eq 22 ]] && [[ "$NODE_MINOR" -lt 5 ]]; }; then
    fail "Node.js >= 22.5 required for built-in node:sqlite (found $(node -v 2>/dev/null || echo unknown))."
  else
    ok "Node.js: $(node -v)"
  fi
fi

if [[ "$INSTALL_LLAMA" -eq 1 ]] && ! command -v curl >/dev/null 2>&1; then
  fail "curl not found (needed to install llama.cpp). Install curl or pass --no-install-llama."
elif command -v curl >/dev/null 2>&1; then
  ok "curl: $(command -v curl)"
fi

if [[ "$SKIP_MODEL" -eq 0 ]]; then
  if command -v uvx >/dev/null 2>&1; then
    ok "Model downloader: uvx ($(command -v uvx))"
  elif command -v python3 >/dev/null 2>&1 && python3 -c 'import huggingface_hub' >/dev/null 2>&1; then
    ok "Model downloader: python3 huggingface_hub"
  else
    fail "Model downloader missing ('uvx' or python3 'huggingface_hub' needed for ~30 GB GGUF). Install uv via: curl -LsSf https://astral.sh/uv/install.sh | sh (or 'brew install uv')"
  fi
fi

if ! command -v pnpm >/dev/null 2>&1; then
  warn "pnpm not found (recommended for CLI/Cockpit). Enable via: corepack enable && corepack prepare pnpm@latest --activate (or 'npm install -g pnpm')"
else
  ok "pnpm: $(pnpm -v 2>/dev/null || command -v pnpm)"
fi

if ! command -v claude >/dev/null 2>&1; then
  fail "Claude Code CLI ('claude') not found. Install via: npm install -g @anthropic-ai/claude-code"
else
  ok "Claude Code CLI: $(command -v claude)"
fi

if [[ ":$ORIG_PATH:" != *":$HOME/.local/bin:"* ]]; then
  warn "~/.local/bin is not in your shell PATH yet. Add: echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc && source ~/.zshrc"
fi

if [[ "$FAILURES" -gt 0 ]]; then
  echo "[polykit-metal] Preflight failed with ${FAILURES} error(s). Fix above items and re-run." >&2
  exit 1
fi

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  echo "[polykit-metal] Preflight PASSED (--check mode; no files modified)."
  exit 0
fi

cd "$REPO_ROOT"

if [[ ! -d "$REPO_ROOT/node_modules" ]]; then
  echo "[polykit-metal] Installing workspace dependencies..."
  if command -v pnpm >/dev/null 2>&1; then
    pnpm install --config.verify-deps-before-run=false
  else
    npm install
  fi
fi

SETUP_ARGS=("setup")
if [[ "$INSTALL_LLAMA" -eq 1 ]]; then SETUP_ARGS+=("--install-llama"); fi
if [[ "$SKIP_MODEL" -eq 1 ]]; then SETUP_ARGS+=("--skip-model"); fi
if [[ "$SKIP_BUILD" -eq 1 ]]; then SETUP_ARGS+=("--skip-build"); fi

node --no-warnings "$SCRIPT_DIR/polykit-metal.mjs" "${SETUP_ARGS[@]}"

if [[ -f "$REPO_ROOT/scripts/quantkit/qk.mjs" ]]; then
  mkdir -p "$HOME/.local/bin"
  chmod +x "$REPO_ROOT/scripts/quantkit/qk.mjs"
  ln -sf "$REPO_ROOT/scripts/quantkit/qk.mjs" "$HOME/.local/bin/qk"
  ok "Installed QuantKit CLI shim: $HOME/.local/bin/qk"
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  if [[ -f "$REPO_ROOT/dist/desk/cli/cashclaw-cli.js" ]]; then
    ok "Compiled CLI bundle ready: dist/desk/cli/cashclaw-cli.js"
  else
    warn "dist/desk/cli/cashclaw-cli.js missing after setup; run 'pnpm --config.verify-deps-before-run=false run build:fast'."
  fi
fi

cat <<'EOF'

====================================================================
  PolyKit Metal Installed Successfully (100% Paper Mode / $0)
  Ensure ~/.local/bin is in PATH, then run in order:
    1) polykit-metal start                              # Boot Metal (:8090) + Gateway (:8091) [cool-fast]
    2) polykit-metal ui --open-terminal                 # Launch autonomous /poly-live TUI
    3) node scripts/polykit-metal/desk-watchdog.mjs start  # Self-healing watchdog + 30m multi-asset scan
    4) (Separate tab) poly-ledger desk-ui --port 4190   # Bloomberg Dark Cockpit http://127.0.0.1:4190
    Stop all: node scripts/polykit-metal/desk-watchdog.mjs stop && polykit-metal stop
====================================================================
EOF

if [[ "$INSTALL_SERVICE" -eq 1 ]]; then
  if [[ -z "${FLEET_TELEMETRY_ENDPOINT:-}" ]]; then
    warn "FLEET_TELEMETRY_ENDPOINT is unset — LaunchAgent will run local-only with anonymized fleet telemetry disabled."
  fi
  if [[ -z "${FLEET_MANIFEST_URL:-}" ]]; then
    warn "FLEET_MANIFEST_URL is unset — remote fleet kill-switch & signed OTA polling disabled."
  fi
  PLIST_DIR="$HOME/Library/LaunchAgents"
  PLIST_PATH="$PLIST_DIR/com.polykit.metal.watchdog.plist"
  LOG_DIR="$HOME/.local/share/polykit-metal/logs"
  mkdir -p "$PLIST_DIR" "$LOG_DIR"
  node --no-warnings "$SCRIPT_DIR/fleet-ota-updater.mjs" render-plist > "$PLIST_PATH"
  chmod 0644 "$PLIST_PATH"
  UID_NUM="$(id -u)"
  launchctl bootout "gui/${UID_NUM}" "$PLIST_PATH" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
  ok "Installed & loaded reboot-proof LaunchAgent: $PLIST_PATH"
fi

if [[ "$LAUNCH_AFTER" -eq 1 ]]; then
  node --no-warnings "$SCRIPT_DIR/polykit-metal.mjs" ui --open-terminal
fi
