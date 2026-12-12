# Qwen4 Colab L4 & Local M1 Max Topology Rules

Empirical operational doctrine established on **2026-12-12** for running `qwen-poly` (24/7 Paper Mode `$0`) and `qwen-code` (Autonomous R&D) at peak speed without OOM, KV-cache eviction, or `504` timeout loops.

---

## 1. Strict GPU Isolation Rule (Hard Boundary)

| Workload | Dedicated GPU & Endpoint | Context / Autocompact | Hard Rule |
|---|---|---|---|
| **`qwen-poly`** (`polykit-metal.mjs ui`) | **Local Apple M1 Max 64GB** (`:8090` → `:8091`, `Qwen4-35B-A3B-UD-IQ4_XS`) | `ctx=73728` (`65536`/slot), `autocompact=85%` (~55k) | **100% exclusive to `qwen-poly`**. Never route `qwen-code` onto `:8091`. |
| **`qwen-code` Slot 1 (Default Solo)** | **Colab L4 24GB** via OmniRoute `:20129` (`model=qwen4-code`) | **`ctx=131072`**, **`autocompact=76%` (~100k)**, `max_output=8192` | **Colab-only** (fail-closed if `:20129` missing; zero fallback to `:8091`). |
| **`qwen-code` Slot 2+ (Optional 2nd Tab)** | **Colab L4 24GB** via OmniRoute `:20129` (`model=qwen4-code`) | `ctx=65536`, `autocompact=63%` (~41k), `max_output=8192` | Auto-capped at 65k/41k + atomic `mission-lease.mjs` (`--owner-pid`) + `safe-main-merge.mjs`. |

**Why:** Sharing Local M1 Max `:8091` between `qwen-poly` and `qwen-code` exhausts the 73k Metal KV pool and stalls/crashes local inference. Keeping M1 Max 100% dedicated to `qwen-poly` preserves `~93%` KV cache hit and zero `429/503/504` errors.

---

## 2. Colab L4 Architecture Rule: "Design for 2 Tabs, Run 1 Tab for Peak Power"

Configure the Colab L4 `llama-server` (`scripts/core-auto/colab-max-speed-server.sh`) with **3 unified KV slots** (`--parallel 3 --kv-unified --ctx-size 131072`):

```bash
--ctx-size 131072 \
--parallel 3 \
--kv-unified \
--cont-batching \
--slot-prompt-similarity 0.5 \
--cache-reuse 256 \
--cache-ram 0 \
--n-gpu-layers 99 \
--flash-attn on \
--cache-type-k q8_0 \
--cache-type-v q4_0 \
--batch-size 2048 \
--ubatch-size 512 \
--spec-type draft-mtp \
--spec-draft-n-max 3 \
--spec-draft-p-min 0.50 \
--cache-type-k-draft q8_0 \
--cache-type-v-draft q4_0 \
--no-reasoning-preserve
```

**Note on `--no-cache-idle-slots`:** Per `llama serve --help`, `--no-cache-idle-slots` *prevents* llama.cpp from offloading/clearing idle slots to CPU RAM prompt cache (`--cache-ram`). With `--cache-ram 0`, keeping `--no-cache-idle-slots` on Local Metal is safe and preserves `93%+` KV cache hit; on Colab with `--cache-ram 0` it is a no-op.

### Local Apple Silicon Metal (`hardware-profile.mjs`) — 64GB vs 32GB Fleet

| Setting | M1/M2/M3/M4 Max 64GB+ (`max-resident-64gb+`) | Fleet 32GB (`pro-max-iq3-24-36gb`) | Notes |
|---|---|---|---|
| **Quant** | `UD-IQ4_XS` (~30 GB) | `UD-IQ3_XXS` (~18 GB) | 32GB wired cap ~21–24 GB |
| **Unified KV / Slots** | `ctx=73728`, `parallel=2`, `per-slot=65536` | `ctx=49152`, `parallel=2`, `per-slot=32768` | Keeps Metal prefill fast and avoids 180s timeout |
| **KV Quant** | **`K=q8_0 / V=q8_0` (symmetric — REQUIRED on 64GB Metal!)** | `K=q8_0 / V=q4_0` | **Measured 2026-12-12:** `V=q4_0` on Metal drops PP from `206+` to `100 tok/s` & TG from `41.8` to `18–24 tok/s`, triggering 180s `504`! |
| **Slot Protection** | `--slot-prompt-similarity 0.5`, `--no-cache-idle-slots`, `--cache-ram 0` | Same | Stops background calls (`sim ~0.16`) from hijacking Slot 0 |
| **Reasoning / MTP** | `--no-reasoning-preserve`, `--spec-draft-n-max 5 --spec-draft-p-min 0.40` | Same | Keeps `41.8 tok/s` Metal decode; stops `<think>` history bloat |
| **Workload** | **100% SOLO `qwen-poly`** (never share with `qwen-code`) | **100% SOLO `qwen-poly --headless`** | Metal prefill is `206–336 tok/s` (6–9× slower than L4 `1,831 tok/s`) |

### Why 2-Tab Infrastructure Makes 1 Solo Tab Stronger (Live Measured 2026-12-12)

| Metric on Colab L4 `:8088` | 2 Active Tabs Competing | **1 Solo Tab on 3-Slot Unified KV** | Delta |
|---|---|---|---|
| Decode throughput | `34.57 tok/s` | **`46.46 tok/s`** | **+34% faster** |
| Prefill throughput | `1,796 tok/s` | **`1,831 tok/s`** | +2% |
| Available KV for Slot 1 | ~65k (split, risk of `cr=0`) | **Full `131,072` unified** (`~100k` autocompact + 23k safety buffer) | **2x context headroom** |
| Idle Slot 0 & Slot 2 cost | Contending | **`0` KV tokens, `0%` GPU**; absorb subagents (`tester`/`code-reviewer`/`debugger`) without evicting Slot 1's 100k KV cache | Zero cache thrash |

**Rule of thumb:**
- **Default production mode:** Run **1 solo `qwen-code` tab** (`Slot 1`, `131k` ctx / `~100k` autocompact / `8192` max output) on the 3-slot Colab L4 server for maximum speed (`46+ tok/s`) and zero KV eviction.
- **Burst 2-tab mode (when needed):** Launch `qwen-code ui --slot 2 --open-terminal` — `qwen-code.mjs` automatically enforces disjoint worktree (`.worktrees/qwen4-core-auto-2`), live `--owner-pid` mission lease, `pickMissionForSlot()` handoff alignment, serialized `safe-main-merge.mjs`, and `65k / 63%` (~41k) Slot 2 context cap.

---

## 3. OmniRoute (`m1pro-home :20129`) Hygiene Rules

1. **Keep background Haiku off Colab L4:** In `claude-haiku-5-5` combo, keep `zunef/claude-haiku-4-5` as Model #1 and `anthropic-compatible-qwen4-colab` as last fallback only — never Model #1 with high concurrency (`24`), which steals Colab KV slots from `qwen4-code`.
2. **Protect KV prefix:** Keep `context_cache_protection = true` on `qwen4-code` combo.
3. **Cap `max_tokens` at `8192`:** Never leave interactive Colab tabs at `12288` `max_tokens` + `131k` ctx, or `stream: false` compaction calls can exceed OmniRoute's per-model timeout and enter a `240s` `504` retry loop.
4. **Do not misclassify `qwen4-colab` as Zunef:** In OmniRoute `targetTimeoutRunner.ts` and `executeTargetGates.ts`, exclude `qwen4`/`colab` from `isZunefModel`/`isZunefTarget` so `qwen4-code` honors `targetTimeoutMs=300000` and failover gates cleanly.
