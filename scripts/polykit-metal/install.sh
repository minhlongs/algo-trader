#!/usr/bin/env bash
# install.sh — 1-Command Apple Silicon (M1/M2/M3/M4 Pro/Max/Ultra) PolyKit Metal Installer.
#
# Usage:
#   ./scripts/polykit-metal/install.sh --check         # Preflight-only check (RAM/disk/Node/brew/claude)
#   ./scripts/polykit-metal/install.sh                 # Full setup (llama + model + shims + lean workspace)
#   ./scripts/polykit-metal/install.sh --skip-model    # Setup shims & lean workspace only
#   ./scripts/polykit-metal/install.sh --launch        # Setup + start Metal server + open Terminal UI

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

CHECK_ONLY=0
SKIP_MODEL=0
INSTALL_LLAMA=1
LAUNCH_AFTER=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --skip-model) SKIP_MODEL=1 ;;
    --no-install-llama) INSTALL_LLAMA=0 ;;
    --launch) LAUNCH_AFTER=1 ;;
    -h|--help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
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
RAM_GB=$(( RAM_BYTES / 1073741824 ))
if [[ "$RAM_GB" -lt 16 ]]; then
  fail "Insufficient unified memory (${RAM_GB} GB). Minimum 16 GB; 32+ GB (Pro/Max/Ultra) recommended for Qwen4."
elif [[ "$RAM_GB" -lt 32 ]]; then
  warn "Unified memory is ${RAM_GB} GB (< 32 GB recommended). Expect slower swap; keep POLYKIT_THERMAL_PROFILE=cool-fast."
else
  ok "Unified Memory: ${RAM_GB} GB (cool-fast thermal profile supported)"
fi

FREE_KB="$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $4}')"
FREE_GB=$(( ${FREE_KB:-0} / 1048576 ))
MIN_DISK_GB=25
if [[ "$SKIP_MODEL" -eq 1 ]]; then MIN_DISK_GB=5; fi
if [[ "$FREE_GB" -lt "$MIN_DISK_GB" ]]; then
  fail "Free disk space is ${FREE_GB} GB (need >= ${MIN_DISK_GB} GB for model + workspace)."
else
  ok "Free Disk: ${FREE_GB} GB (need >= ${MIN_DISK_GB} GB)"
fi

if ! command -v node >/dev/null 2>&1; then
  fail "Node.js (>= 22) not found. Install via: brew install node"
else
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [[ "$NODE_MAJOR" -lt 22 ]]; then
    fail "Node.js >= 22 required for built-in node:sqlite (found $(node -v))."
  else
    ok "Node.js: $(node -v)"
  fi
fi

if [[ "$INSTALL_LLAMA" -eq 1 ]] && ! command -v brew >/dev/null 2>&1; then
  fail "Homebrew not found (needed for llama.cpp). Install from https://brew.sh or pass --no-install-llama."
elif command -v brew >/dev/null 2>&1; then
  ok "Homebrew: $(brew --prefix)"
fi

if ! command -v claude >/dev/null 2>&1; then
  warn "Claude Code CLI ('claude') not found yet. Install via: npm install -g @anthropic-ai/claude-code"
else
  ok "Claude Code CLI: $(command -v claude)"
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

node --no-warnings "$SCRIPT_DIR/polykit-metal.mjs" "${SETUP_ARGS[@]}"

cat <<'EOF'

====================================================================
  PolyKit Metal Installed Successfully (100% Paper Mode / $0)
  Add ~/.local/bin to PATH if not already present, then run:
    polykit-metal start                             # Boot Metal (:8090) + Gateway (:8091) [cool-fast]
    node scripts/polykit-metal/desk-watchdog.mjs start  # Self-healing watchdog + 30m multi-asset scan
    pnpm exec tsx src/desk/cli/cashclaw-cli.ts paper-ledger desk-ui --port 4190  # Cockpit UI
    polykit-metal ui --open-terminal                # Launch autonomous /poly-live TUI
    polykit-metal stop                              # Instant 0W GPU thermal kill-switch
====================================================================
EOF

if [[ "$LAUNCH_AFTER" -eq 1 ]]; then
  node --no-warnings "$SCRIPT_DIR/polykit-metal.mjs" ui --open-terminal
fi
