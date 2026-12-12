#!/usr/bin/env bash
# install.sh — 1-Command Apple Silicon (M1/M2/M3/M4 Pro/Max/Ultra) PolyKit Metal Installer.
#
# Usage:
#   ./scripts/polykit-metal/install.sh --check             # Preflight-only check (RAM/disk/Node/curl/claude)
#   ./scripts/polykit-metal/install.sh                     # Full setup (llama + Qwen4 ~30 GB + shims + workspace)
#   ./scripts/polykit-metal/install.sh --skip-model        # Setup shims & lean workspace only (skip ~30 GB GGUF)
#   ./scripts/polykit-metal/install.sh --no-install-llama  # Skip llama installer (use existing binary or remote)
#   ./scripts/polykit-metal/install.sh --launch            # Setup + start Metal server + open Terminal UI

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
      sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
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
if [[ "$RAM_GB" -lt 16 ]]; then
  fail "Insufficient unified memory (${RAM_GB} GB). Minimum 36 GB for local Qwen4-35B (or 16+ GB with POLYKIT_REMOTE_URL)."
elif [[ "$RAM_GB" -lt 36 ]]; then
  if [[ -n "${POLYKIT_REMOTE_URL:-}" ]] || [[ "$SKIP_MODEL" -eq 1 ]]; then
    warn "Unified memory is ${RAM_GB} GB (< 36 GB required for local Qwen4-35B); remote/skip-model mode permitted."
  else
    fail "Unified memory is ${RAM_GB} GB (< 36 GB required for local Qwen4-35B). Pass --skip-model or set POLYKIT_REMOTE_URL."
  fi
else
  ok "Unified Memory: ${RAM_GB} GB (>= 36 GB local Qwen4-35B + cool-fast supported)"
fi

FREE_KB="$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
[[ "$FREE_KB" =~ ^[0-9]+$ ]] || FREE_KB=0
FREE_GB=$(( FREE_KB / 1048576 ))
MIN_DISK_GB=35
if [[ "$SKIP_MODEL" -eq 1 ]]; then MIN_DISK_GB=5; fi
if [[ "$FREE_GB" -lt "$MIN_DISK_GB" ]]; then
  fail "Free disk space is ${FREE_GB} GB (need >= ${MIN_DISK_GB} GB for ~30 GB Qwen4 GGUF + workspace)."
else
  ok "Free Disk: ${FREE_GB} GB (need >= ${MIN_DISK_GB} GB)"
fi

if ! command -v node >/dev/null 2>&1; then
  fail "Node.js (>= 22) not found. Install via: brew install node"
else
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || NODE_MAJOR=0
  if [[ "$NODE_MAJOR" -lt 22 ]]; then
    fail "Node.js >= 22 required for built-in node:sqlite (found $(node -v 2>/dev/null || echo unknown))."
  else
    ok "Node.js: $(node -v)"
  fi
fi

if [[ "$INSTALL_LLAMA" -eq 1 ]] && ! command -v curl >/dev/null 2>&1; then
  fail "curl not found (needed to install llama.cpp). Install curl or pass --no-install-llama."
elif command -v curl >/dev/null 2>&1; then
  ok "curl: $(command -v curl)"
fi

if ! command -v brew >/dev/null 2>&1; then
  warn "Homebrew not found (optional; useful for installing node/pnpm)."
else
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
