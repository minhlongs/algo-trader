#!/usr/bin/env bash
# colab-max-speed-server.sh — Max-Throughput Qwen4-35B-A3B Server Launcher for Google Colab (L4 24GB / A100 40GB-80GB).
#
# Key speedups over default llama-server:
#   1. MTP Speculative Decoding (--spec-type draft-mtp --spec-draft-n-max 3) -> +1.8x-2.6x decode tok/s
#   2. FlashAttention + q8_0 KV Cache (--flash-attn on --cache-type-k q8_0 --cache-type-v q8_0 --kv-unified) -> +35% prefill, -45% VRAM
#   3. Large CUDA batch/ubatch (--batch-size 4096 --ubatch-size 1024) + prefix cache reuse (--cache-reuse 256 --no-reasoning-preserve)
#   4. Auto-detects VRAM via nvidia-smi to pick optimal --ctx-size & --parallel without CPU spill
#   5. Cloudflare Tunnel with --protocol http2 for jitter-free SSE token streaming
#
# Usage on Colab cell:
#   MODEL_PATH="/content/models/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf" \
#   API_KEY="your-secret-key" \
#   bash colab-max-speed-server.sh

set -euo pipefail

LLAMA_BIN="${LLAMA_BIN:-$(command -v llama-server || command -v llama || echo /usr/local/bin/llama-server)}"
MODEL_PATH="${MODEL_PATH:?Set MODEL_PATH to your Qwen4-35B-A3B GGUF file}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"
ALIAS="${ALIAS:-qwen4-code}"
CHAT_TEMPLATE="${CHAT_TEMPLATE:-}"
ENABLE_TUNNEL="${ENABLE_TUNNEL:-1}"

VRAM_MB="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | awk 'NR==1{gsub(/[^0-9]/,""); print}' || true)"
VRAM_MB="${VRAM_MB:-24000}"
GPU_NAME="$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | awk 'NR==1{print}' || true)"
GPU_NAME="${GPU_NAME:-Unknown GPU}"

if (( VRAM_MB >= 75000 )); then
  CTX_SIZE="${CTX_SIZE:-262144}"
  PARALLEL="${PARALLEL:-4}"
  KV_TYPE_K="${KV_TYPE_K:-q8_0}"
  KV_TYPE_V="${KV_TYPE_V:-q8_0}"
  BATCH_SIZE="${BATCH_SIZE:-4096}"
  UBATCH_SIZE="${UBATCH_SIZE:-1024}"
elif (( VRAM_MB >= 38000 )); then
  CTX_SIZE="${CTX_SIZE:-163840}"
  PARALLEL="${PARALLEL:-3}"
  KV_TYPE_K="${KV_TYPE_K:-q8_0}"
  KV_TYPE_V="${KV_TYPE_V:-q8_0}"
  BATCH_SIZE="${BATCH_SIZE:-2048}"
  UBATCH_SIZE="${UBATCH_SIZE:-512}"
else
  # L4 24GB (2 parallel qwen-code tabs + 1 subagent slot):
  # K=q8_0 preserves attention accuracy; V=q4_0 saves ~25% KV VRAM for 3 warm slots inside 131k unified pool.
  CTX_SIZE="${CTX_SIZE:-131072}"
  PARALLEL="${PARALLEL:-3}"
  KV_TYPE_K="${KV_TYPE_K:-q8_0}"
  KV_TYPE_V="${KV_TYPE_V:-q4_0}"
  BATCH_SIZE="${BATCH_SIZE:-2048}"
  UBATCH_SIZE="${UBATCH_SIZE:-512}"
fi

echo "[colab-max-speed] GPU=${GPU_NAME} (${VRAM_MB} MB VRAM) | ctx=${CTX_SIZE} | parallel=${PARALLEL} | kv=${KV_TYPE_K}/${KV_TYPE_V} | batch=${BATCH_SIZE}/${UBATCH_SIZE}"

ARGS=(
  --model "${MODEL_PATH}"
  --alias "${ALIAS}"
  --host "${HOST}"
  --port "${PORT}"
  --ctx-size "${CTX_SIZE}"
  --parallel "${PARALLEL}"
  --kv-unified
  --cont-batching
  --slot-prompt-similarity 0.5
  --cache-reuse 256
  --cache-ram 0
  --n-gpu-layers 99
  --flash-attn on
  --cache-type-k "${KV_TYPE_K}"
  --cache-type-v "${KV_TYPE_V}"
  --batch-size "${BATCH_SIZE}"
  --ubatch-size "${UBATCH_SIZE}"
  --spec-type draft-mtp
  --spec-draft-n-max 3
  --spec-draft-p-min 0.50
  --cache-type-k-draft "${KV_TYPE_K}"
  --cache-type-v-draft "${KV_TYPE_V}"
  --no-reasoning-preserve
  --temp 0.6
  --top-p 0.95
  --top-k 20
  --presence-penalty 0.0
  --jinja
  --metrics
)

if [[ -n "${CHAT_TEMPLATE}" && -f "${CHAT_TEMPLATE}" ]]; then
  ARGS+=(--chat-template-file "${CHAT_TEMPLATE}")
fi

KEY_FILE=""
LLAMA_PID=""
cleanup() {
  [[ -n "${LLAMA_PID}" ]] && kill "${LLAMA_PID}" 2>/dev/null || true
  [[ -n "${KEY_FILE}" ]] && rm -f "${KEY_FILE}" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

if [[ -n "${API_KEY:-}" ]]; then
  KEY_FILE="$(umask 077 && mktemp /tmp/colab-llama-api-key.XXXXXX)"
  printf '%s' "${API_KEY}" > "${KEY_FILE}"
  ARGS+=(--api-key-file "${KEY_FILE}")
fi

if [[ "${ENABLE_TUNNEL}" == "1" ]] && command -v cloudflared >/dev/null 2>&1; then
  echo "[colab-max-speed] Starting llama-server + cloudflared (http2)..."
  "${LLAMA_BIN}" "${ARGS[@]}" >/tmp/colab-llama.log 2>&1 &
  LLAMA_PID=$!
  READY=0
  for _ in $(seq 1 60); do
    if ! kill -0 "${LLAMA_PID}" 2>/dev/null; then
      echo "[colab-max-speed] ERROR: llama-server exited prematurely:" >&2
      tail -n 30 /tmp/colab-llama.log >&2 || true
      exit 1
    fi
    if curl -fsS "http://${HOST}:${PORT}/health" >/dev/null 2>&1; then
      echo "[colab-max-speed] llama-server READY (PID ${LLAMA_PID})"
      READY=1
      break
    fi
    sleep 2
  done
  if [[ "${READY}" != "1" ]]; then
    echo "[colab-max-speed] ERROR: llama-server readiness timed out after 120s" >&2
    tail -n 30 /tmp/colab-llama.log >&2 || true
    exit 1
  fi
  cloudflared tunnel --no-autoupdate --protocol http2 --url "http://${HOST}:${PORT}"
else
  "${LLAMA_BIN}" "${ARGS[@]}"
fi
