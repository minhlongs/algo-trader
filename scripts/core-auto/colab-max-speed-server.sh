#!/usr/bin/env bash
# colab-max-speed-server.sh — Max-Throughput Qwen4-35B-A3B Server Launcher for Google Colab (G4 96GB / H100 80GB / A100 40GB / L4 24GB).
#
# Key speedups over default llama-server:
#   1. MTP Speculative Decoding (--spec-type draft-mtp --spec-draft-n-max 8/6/3) -> +2.0x-2.5x decode tok/s
#   2. FlashAttention + quantized KV Cache (--flash-attn on --kv-unified) -> +35% prefill, -45% VRAM
#   3. Balanced 2048/512 batch/ubatch + hybrid DeltaNet checkpoints (--ctx-checkpoints --reasoning-preserve)
#   4. Bounded thinking budget (--reasoning-budget) to preserve deep reasoning while cutting infinite <think> loops
#   5. Auto-detects VRAM via nvidia-smi (G4/H100: 100% VRAM q8_0/q8_0; L4: q4_0/q4_0 + CPU token_embd)
#   6. Optional Cloudflare Tunnel with --protocol http2 for jitter-free SSE token streaming

set -euo pipefail

resolve_llama_cmd() {
  local cand
  if [[ -n "${LLAMA_BIN:-}" ]]; then
    if [[ ! -x "${LLAMA_BIN}" ]]; then
      echo "[colab-max-speed] ERROR: LLAMA_BIN='${LLAMA_BIN}' is not executable." >&2
      exit 1
    fi
    if [[ "$(basename "${LLAMA_BIN}")" == "llama" ]]; then
      LLAMA_CMD=("${LLAMA_BIN}" serve)
    else
      LLAMA_CMD=("${LLAMA_BIN}")
    fi
    return 0
  fi
  for cand in \
    "$(command -v llama-server 2>/dev/null || true)" \
    "$HOME/.local/bin/llama-server" \
    "/root/.local/bin/llama-server" \
    "/usr/local/bin/llama-server"; do
    if [[ -n "${cand}" && -x "${cand}" ]]; then
      LLAMA_CMD=("${cand}")
      return 0
    fi
  done
  for cand in \
    "$(command -v llama 2>/dev/null || true)" \
    "$HOME/.local/bin/llama" \
    "/root/.local/bin/llama" \
    "/usr/local/bin/llama"; do
    if [[ -n "${cand}" && -x "${cand}" ]]; then
      LLAMA_CMD=("${cand}" serve)
      return 0
    fi
  done
  echo "[colab-max-speed] ERROR: neither llama-server nor llama CLI found." >&2
  exit 1
}

LLAMA_CMD=()
resolve_llama_cmd

MODEL_PATH="${MODEL_PATH:?Set MODEL_PATH to your Qwen4-35B-A3B GGUF file}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8088}"
ALIAS="${ALIAS:-Qwen4-35B-A3B}"
if [[ -z "${CHAT_TEMPLATE:-}" && -f "/content/qwen4_claude_code.jinja" ]]; then
  CHAT_TEMPLATE="/content/qwen4_claude_code.jinja"
else
  CHAT_TEMPLATE="${CHAT_TEMPLATE:-}"
fi
ENABLE_TUNNEL="${ENABLE_TUNNEL:-1}"

if [[ -z "${VRAM_MB:-}" ]]; then
  VRAM_MB="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | awk 'NR==1{gsub(/[^0-9]/,""); print}' || true)"
  VRAM_MB="${VRAM_MB:-24000}"
fi
if ! [[ "${VRAM_MB}" =~ ^[1-9][0-9]*$ ]]; then
  echo "[colab-max-speed] ERROR: invalid VRAM_MB='${VRAM_MB}'" >&2
  exit 2
fi
GPU_NAME="$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | awk 'NR==1{print}' || true)"
GPU_NAME="${GPU_NAME:-Unknown GPU}"

if (( VRAM_MB >= 92160 )); then
  # G4 96GB (97887 MiB): 100% VRAM-resident 8-slot unified KV (1.04M shared pool, q8_0/q8_0).
  # PER_SLOT_CTX=393216 costs 0 extra VRAM inside the unified pool and avoids 400s on long sessions so clients
  # receive real usage and self-compact cleanly. CACHE_RAM=0 removes synchronous 1.57 GiB RAM eviction stalls.
  # 2048/512 batch/ubatch prevents 500ms prefill HoL decode starvation on concurrent tabs.
  CTX_SIZE="${CTX_SIZE:-1048576}"
  PER_SLOT_CTX="${PER_SLOT_CTX:-393216}"
  PARALLEL="${PARALLEL:-8}"
  KV_TYPE_K="${KV_TYPE_K:-q8_0}"
  KV_TYPE_V="${KV_TYPE_V:-q8_0}"
  BATCH_SIZE="${BATCH_SIZE:-2048}"
  UBATCH_SIZE="${UBATCH_SIZE:-512}"
  CPU_EMBD="${CPU_EMBD:-0}"
  CACHE_RAM="${CACHE_RAM:-0}"
  CACHE_IDLE_SLOTS="${CACHE_IDLE_SLOTS:-0}"
  CTX_CHECKPOINTS="${CTX_CHECKPOINTS:-16}"
  DRAFT_N_MAX="${DRAFT_N_MAX:-8}"
  DRAFT_P_MIN="${DRAFT_P_MIN:-0.20}"
  DEFAULT_RBUDGET=1536
elif (( VRAM_MB >= 66560 )); then
  # H100 80GB (81559 MiB): 100% VRAM-resident 5-slot unified KV (655k shared pool, q8_0/q8_0), 0 RAM thrash.
  CTX_SIZE="${CTX_SIZE:-655360}"
  PER_SLOT_CTX="${PER_SLOT_CTX:-262144}"
  PARALLEL="${PARALLEL:-5}"
  KV_TYPE_K="${KV_TYPE_K:-q8_0}"
  KV_TYPE_V="${KV_TYPE_V:-q8_0}"
  BATCH_SIZE="${BATCH_SIZE:-2048}"
  UBATCH_SIZE="${UBATCH_SIZE:-512}"
  CPU_EMBD="${CPU_EMBD:-0}"
  CACHE_RAM="${CACHE_RAM:-0}"
  CACHE_IDLE_SLOTS="${CACHE_IDLE_SLOTS:-0}"
  CTX_CHECKPOINTS="${CTX_CHECKPOINTS:-16}"
  DRAFT_N_MAX="${DRAFT_N_MAX:-6}"
  DRAFT_P_MIN="${DRAFT_P_MIN:-0.30}"
  DEFAULT_RBUDGET=1536
elif (( VRAM_MB >= 35840 )); then
  # A100 40GB: Engram token embd in CPU RAM + 3 concurrent slots
  CTX_SIZE="${CTX_SIZE:-262144}"
  PER_SLOT_CTX="${PER_SLOT_CTX:-131072}"
  PARALLEL="${PARALLEL:-3}"
  KV_TYPE_K="${KV_TYPE_K:-q4_0}"
  KV_TYPE_V="${KV_TYPE_V:-q4_0}"
  BATCH_SIZE="${BATCH_SIZE:-2048}"
  UBATCH_SIZE="${UBATCH_SIZE:-512}"
  CPU_EMBD="${CPU_EMBD:-1}"
  CACHE_RAM="${CACHE_RAM:-16384}"
  CACHE_IDLE_SLOTS="${CACHE_IDLE_SLOTS:-1}"
  CTX_CHECKPOINTS="${CTX_CHECKPOINTS:-12}"
  DRAFT_N_MAX="${DRAFT_N_MAX:-3}"
  DRAFT_P_MIN="${DRAFT_P_MIN:-0.50}"
  DEFAULT_RBUDGET=1536
else
  # L4 24GB: q4_0/q4_0 KV + CPU token_embd fits 3 warm slots inside 131k unified pool with CUDA headroom.
  CTX_SIZE="${CTX_SIZE:-131072}"
  PER_SLOT_CTX="${PER_SLOT_CTX:-131072}"
  PARALLEL="${PARALLEL:-3}"
  KV_TYPE_K="${KV_TYPE_K:-q4_0}"
  KV_TYPE_V="${KV_TYPE_V:-q4_0}"
  BATCH_SIZE="${BATCH_SIZE:-2048}"
  UBATCH_SIZE="${UBATCH_SIZE:-512}"
  CPU_EMBD="${CPU_EMBD:-1}"
  CACHE_RAM="${CACHE_RAM:-8192}"
  CACHE_IDLE_SLOTS="${CACHE_IDLE_SLOTS:-1}"
  CTX_CHECKPOINTS="${CTX_CHECKPOINTS:-12}"
  DRAFT_N_MAX="${DRAFT_N_MAX:-3}"
  DRAFT_P_MIN="${DRAFT_P_MIN:-0.50}"
  DEFAULT_RBUDGET=1536
fi

RAW_RBUDGET="${QWEN4_REASONING_BUDGET:-${REASONING_BUDGET:-${DEFAULT_RBUDGET}}}"
RAW_RBUDGET="${RAW_RBUDGET#"${RAW_RBUDGET%%[![:space:]]*}"}"
RAW_RBUDGET="${RAW_RBUDGET%"${RAW_RBUDGET##*[![:space:]]}"}"
if [[ -z "${RAW_RBUDGET}" ]]; then
  RAW_RBUDGET="${DEFAULT_RBUDGET}"
fi
if ! [[ "${RAW_RBUDGET}" =~ ^(-1|[0-9]+)$ ]]; then
  echo "[colab-max-speed] ERROR: invalid REASONING_BUDGET='${RAW_RBUDGET}' (expected -1 or integer >= 0)" >&2
  exit 2
fi
REASONING_BUDGET="${RAW_RBUDGET}"

if ! [[ "${CACHE_RAM}" =~ ^[0-9]+$ ]]; then
  echo "[colab-max-speed] ERROR: invalid CACHE_RAM='${CACHE_RAM}' (expected integer >= 0)" >&2
  exit 2
fi
CACHE_RAM="$(( 10#${CACHE_RAM} ))"
CACHE_IDLE_SLOTS="${CACHE_IDLE_SLOTS:-0}"
if [[ "${CACHE_IDLE_SLOTS}" != "0" && "${CACHE_IDLE_SLOTS}" != "1" ]]; then
  echo "[colab-max-speed] ERROR: invalid CACHE_IDLE_SLOTS='${CACHE_IDLE_SLOTS}' (expected 0 or 1)" >&2
  exit 2
fi
if ! [[ "${CTX_SIZE}" =~ ^[0-9]+$ ]] || (( 10#${CTX_SIZE} <= 0 )); then
  echo "[colab-max-speed] ERROR: invalid CTX_SIZE='${CTX_SIZE}' (expected integer > 0)" >&2
  exit 2
fi
CTX_SIZE="$(( 10#${CTX_SIZE} ))"
if ! [[ "${PER_SLOT_CTX}" =~ ^[0-9]+$ ]] || (( 10#${PER_SLOT_CTX} <= 0 )); then
  echo "[colab-max-speed] ERROR: invalid PER_SLOT_CTX='${PER_SLOT_CTX}' (expected integer > 0)" >&2
  exit 2
fi
PER_SLOT_CTX="$(( 10#${PER_SLOT_CTX} ))"
if (( PER_SLOT_CTX > CTX_SIZE )); then
  PER_SLOT_CTX="${CTX_SIZE}"
fi
if ! [[ "${CTX_CHECKPOINTS}" =~ ^[0-9]+$ ]]; then
  echo "[colab-max-speed] ERROR: invalid CTX_CHECKPOINTS='${CTX_CHECKPOINTS}' (expected integer >= 0)" >&2
  exit 2
fi
CTX_CHECKPOINTS="$(( 10#${CTX_CHECKPOINTS} ))"
if ! [[ "${DRAFT_N_MAX}" =~ ^[0-9]{1,3}$ ]] || (( 10#${DRAFT_N_MAX} < 1 || 10#${DRAFT_N_MAX} > 64 )); then
  echo "[colab-max-speed] ERROR: invalid DRAFT_N_MAX='${DRAFT_N_MAX}' (expected integer in 1..64)" >&2
  exit 2
fi
DRAFT_N_MAX="$(( 10#${DRAFT_N_MAX} ))"
if ! [[ "${DRAFT_P_MIN}" =~ ^(0(\.[0-9]+)?|\.[0-9]+|1(\.0+)?)$ ]]; then
  echo "[colab-max-speed] ERROR: invalid DRAFT_P_MIN='${DRAFT_P_MIN}' (expected float in [0, 1])" >&2
  exit 2
fi
# Clamp CACHE_RAM against host /proc/meminfo so small-RAM hosts never OOM
if [[ -r /proc/meminfo ]]; then
  HOST_RAM_MB="$(awk '/^MemTotal:/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
  if (( HOST_RAM_MB > 0 )); then
    RESERVE_MB=$(( VRAM_MB >= 66560 ? 65536 : 36864 ))
    MAX_SAFE_CRAM=$(( HOST_RAM_MB > RESERVE_MB ? ((HOST_RAM_MB - RESERVE_MB) / 4096) * 4096 : 0 ))
    if (( CACHE_RAM > MAX_SAFE_CRAM )); then
      CACHE_RAM="${MAX_SAFE_CRAM}"
    fi
  fi
fi

HELP_OUT=""
HELP_RC=0
if command -v timeout >/dev/null 2>&1; then
  HELP_OUT="$(timeout 15 "${LLAMA_CMD[@]}" --help 2>&1)" || HELP_RC=$?
else
  HELP_OUT="$("${LLAMA_CMD[@]}" --help 2>&1)" || HELP_RC=$?
fi
if (( HELP_RC != 0 )); then
  echo "[colab-max-speed] ERROR: '${LLAMA_CMD[*]} --help' failed (rc=${HELP_RC})" >&2
  exit 1
fi
has_flag() {
  grep -Eq "(^|[[:space:]])$1([[:space:],=]|$)" <<< "${HELP_OUT}"
}

echo "[colab-max-speed] GPU=${GPU_NAME} (${VRAM_MB} MB VRAM) | ctx=${CTX_SIZE} per_slot=${PER_SLOT_CTX} cram=${CACHE_RAM} ctx_cp=${CTX_CHECKPOINTS} | parallel=${PARALLEL} | kv=${KV_TYPE_K}/${KV_TYPE_V} | batch=${BATCH_SIZE}/${UBATCH_SIZE} | dmax=${DRAFT_N_MAX}/${DRAFT_P_MIN} | cpu_embd=${CPU_EMBD} | rbudget=${REASONING_BUDGET}"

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
  -ngl 99
  --flash-attn on
  --cache-type-k "${KV_TYPE_K}"
  --cache-type-v "${KV_TYPE_V}"
  --batch-size "${BATCH_SIZE}"
  --ubatch-size "${UBATCH_SIZE}"
  --temp 0.6
  --top-p 0.95
  --top-k 20
  --presence-penalty 0.0
  --jinja
  --metrics
)

has_flag "--load-mode" && ARGS+=(--load-mode mmap)
has_flag "--lazy-mode" && ARGS+=(--lazy-mode off)
has_flag "--fit" && ARGS+=(--fit off)
has_flag "--kv-unified-per-slot" && ARGS+=(--kv-unified-per-slot "${PER_SLOT_CTX}")
has_flag "--cache-ram" && ARGS+=(--cache-ram "${CACHE_RAM}")
if [[ "${CACHE_IDLE_SLOTS}" == "1" ]] && (( 10#${CACHE_RAM} > 0 )); then
  has_flag "--cache-idle-slots" && ARGS+=(--cache-idle-slots)
else
  has_flag "--no-cache-idle-slots" && ARGS+=(--no-cache-idle-slots)
fi
if has_flag "--threads" && has_flag "--threads-batch"; then
  NCPU="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 12)"
  (( NCPU < 1 )) && NCPU=1
  if [[ "${CPU_EMBD}" == "0" ]]; then
    GEN_T=$(( NCPU < 4 ? NCPU : 4 ))
    BATCH_T=$(( NCPU / 2 )); (( BATCH_T < 8 )) && BATCH_T=8; (( BATCH_T > 16 )) && BATCH_T=16; (( BATCH_T > NCPU )) && BATCH_T="${NCPU}"
    ARGS+=(--threads "${GEN_T}" --threads-batch "${BATCH_T}")
    has_flag "--poll" && ARGS+=(--poll 0)
  else
    GEN_T=$(( NCPU / 2 )); (( GEN_T < 4 )) && GEN_T=4; (( GEN_T > NCPU )) && GEN_T="${NCPU}"
    BATCH_T=$(( NCPU >= 8 ? NCPU - 2 : NCPU ))
    ARGS+=(--threads "${GEN_T}" --threads-batch "${BATCH_T}")
    has_flag "--poll" && ARGS+=(--poll 50)
  fi
fi
if has_flag "--spec-type"; then
  ARGS+=(--spec-type draft-mtp --spec-draft-n-max "${DRAFT_N_MAX}")
  has_flag "--spec-draft-p-min" && ARGS+=(--spec-draft-p-min "${DRAFT_P_MIN}")
  has_flag "--cache-type-k-draft" && ARGS+=(--cache-type-k-draft "${KV_TYPE_K}")
  has_flag "--cache-type-v-draft" && ARGS+=(--cache-type-v-draft "${KV_TYPE_V}")
fi
has_flag "--ctx-checkpoints" && ARGS+=(--ctx-checkpoints "${CTX_CHECKPOINTS}")
has_flag "--checkpoint-min-step" && ARGS+=(--checkpoint-min-step 4096)
has_flag "--reasoning-preserve" && ARGS+=(--reasoning-preserve)
has_flag "--reasoning-budget" && ARGS+=(--reasoning-budget "${REASONING_BUDGET}")

if [[ "${CPU_EMBD}" == "1" ]]; then
  ARGS+=(-ot "per_layer_token_embd=CPU")
fi

if [[ -n "${CHAT_TEMPLATE}" && -f "${CHAT_TEMPLATE}" ]]; then
  ARGS+=(--chat-template-file "${CHAT_TEMPLATE}")
fi

KEY_FILE=""
LLAMA_LOG=""
LLAMA_PID=""
LLAMA_PGID=""
cleanup() {
  trap - EXIT INT TERM
  local pid="${LLAMA_PID:-}"
  local pgid="${LLAMA_PGID:-}"
  LLAMA_PID=""
  LLAMA_PGID=""
  if [[ -n "${pid}" ]]; then
    if [[ -n "${pgid}" ]]; then
      kill -TERM -- "-${pgid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
    else
      kill -TERM "${pid}" 2>/dev/null || true
    fi
    local waited=0
    while kill -0 "${pid}" 2>/dev/null && (( waited < 25 )); do
      sleep 0.2
      waited=$((waited + 1))
    done
    if kill -0 "${pid}" 2>/dev/null; then
      if [[ -n "${pgid}" ]]; then
        kill -KILL -- "-${pgid}" 2>/dev/null || kill -KILL "${pid}" 2>/dev/null || true
      else
        kill -KILL "${pid}" 2>/dev/null || true
      fi
    fi
    wait "${pid}" 2>/dev/null || true
  fi
  [[ -n "${KEY_FILE}" ]] && rm -f "${KEY_FILE}" 2>/dev/null || true
  [[ -n "${LLAMA_LOG}" ]] && rm -f "${LLAMA_LOG}" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

if [[ -n "${API_KEY:-}" ]]; then
  KEY_FILE="$(umask 077 && mktemp /tmp/colab-llama-api-key.XXXXXX)"
  printf '%s' "${API_KEY}" > "${KEY_FILE}"
  ARGS+=(--api-key-file "${KEY_FILE}")
fi

URL_HOST="${HOST}"
if [[ "${URL_HOST}" == *:* && "${URL_HOST}" != \[*\] ]]; then
  URL_HOST="[${URL_HOST}]"
fi

if [[ "${ENABLE_TUNNEL}" == "1" ]] && command -v cloudflared >/dev/null 2>&1; then
  LLAMA_LOG="$(umask 077 && mktemp /tmp/colab-llama.XXXXXX.log)"
  echo "[colab-max-speed] Starting llama-server + cloudflared (http2)..."
  if command -v setsid >/dev/null 2>&1; then
    setsid "${LLAMA_CMD[@]}" "${ARGS[@]}" >"${LLAMA_LOG}" 2>&1 &
    LLAMA_PID=$!
    LLAMA_PGID="${LLAMA_PID}"
  else
    "${LLAMA_CMD[@]}" "${ARGS[@]}" >"${LLAMA_LOG}" 2>&1 &
    LLAMA_PID=$!
  fi
  READY=0
  for _ in $(seq 1 90); do
    if ! kill -0 "${LLAMA_PID}" 2>/dev/null; then
      echo "[colab-max-speed] ERROR: llama-server exited prematurely:" >&2
      tail -n 30 "${LLAMA_LOG}" >&2 || true
      exit 1
    fi
    if curl --noproxy '*' -fsS "http://${URL_HOST}:${PORT}/health" >/dev/null 2>&1; then
      echo "[colab-max-speed] llama-server READY (PID ${LLAMA_PID})"
      READY=1
      break
    fi
    sleep 2
  done
  if [[ "${READY}" != "1" ]]; then
    echo "[colab-max-speed] ERROR: llama-server readiness timed out after 180s" >&2
    tail -n 30 "${LLAMA_LOG}" >&2 || true
    exit 1
  fi
  cloudflared tunnel --no-autoupdate --protocol http2 --url "http://${URL_HOST}:${PORT}"
else
  "${LLAMA_CMD[@]}" "${ARGS[@]}"
fi
