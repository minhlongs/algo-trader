#!/usr/bin/env bash
# install.sh — 1-Command Apple Silicon (M1/M2/M3/M4 Max & Ultra) PolyKit Metal Installer.
#
# Usage:
#   ./scripts/polykit-metal/install.sh                 # Full setup (llama + model + shims + lean workspace)
#   ./scripts/polykit-metal/install.sh --skip-model    # Setup shims & lean workspace only
#   ./scripts/polykit-metal/install.sh --launch        # Setup + start Metal server + open Terminal UI

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

if [[ "$(uname -s)" != "Darwin" ]] || [[ "$(uname -m)" != "arm64" ]]; then
  echo "[polykit-metal] ERROR: Requires macOS on Apple Silicon (Darwin/arm64)." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[polykit-metal] ERROR: Node.js (>= 22) is required. Install via 'brew install node'." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "[polykit-metal] ERROR: Node.js >= 22 required for built-in node:sqlite (found $(node -v))." >&2
  exit 1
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

SETUP_ARGS=("setup" "--install-llama")
LAUNCH_AFTER=0
for arg in "$@"; do
  case "$arg" in
    --skip-model) SETUP_ARGS+=("--skip-model") ;;
    --no-install-llama) SETUP_ARGS=("${SETUP_ARGS[@]/--install-llama/}") ;;
    --launch) LAUNCH_AFTER=1 ;;
  esac
done

node --no-warnings "$SCRIPT_DIR/polykit-metal.mjs" "${SETUP_ARGS[@]}"

cat <<EOF

====================================================================
  PolyKit Metal Installed Successfully!
  Add ~/.local/bin to PATH if not already present, then run:
    polykit-metal start                 # Boot Always-On Gateway (:8091) + Metal (:8090)
    polykit-metal restart               # Zero-drop hot-reload Metal (:8090)
    polykit-metal bench                 # Verify cold/warm TTFT & decode tok/s
    polykit-metal ui --open-terminal    # Launch autonomous /poly-live TUI (/fast)
    polykit-metal stop                  # Instant 0W GPU thermal kill-switch
====================================================================
EOF

if [[ "$LAUNCH_AFTER" -eq 1 ]]; then
  node --no-warnings "$SCRIPT_DIR/polykit-metal.mjs" ui --open-terminal
fi
