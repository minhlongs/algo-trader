# PolyKit Metal — Turnkey Apple Silicon (`M1/M2/M3/M4 Max & Ultra`) Polymarket Quant Desk

Run the autonomous PolyKit v3 Polymarket Quant Desk **100% locally on physical Apple Silicon (`0` cloud GPU bills, `0` Colab CU)** with sub-2-second warm KV responses and `45–55 tok/s` local Metal generation.

## Why Standard Claude Code Local Setups Feel Slow on Apple Silicon (and How `polykit-metal` Fixes It)

| Bottleneck on Default Setup | Impact on M1 Max (`10.4 TFLOPS` FP16) | `polykit-metal` Fix |
| :--- | :--- | :--- |
| **Repo & Global Prompt Bloat (`21,527` tokens)** | `53.9s` Turn-1 cold prefill | Isolated `CLAUDE_CONFIG_DIR` + `desk-workspace` + `--system-prompt` + `--tools "Bash"` cuts prompt tokens by **65%–90%** |
| **3x Subagent Cold Prefills (`+54,000` tokens)** | `+130s` whenever a candidate triggers War-Room | **1-Slot In-Context War-Room** (`[LAWYER] -> [DEVIL] -> [EXECUTOR]`) + `512`-token thinking cap keeps prefix KV cache hot (`< 1s` prefill) |
| **`mmap` + `--lazy-mode` Page Eviction** | macOS evicts weights to `3.5 GB` RSS -> `140 tok/s` SSD page-fault stalls | Auto-tiers `>= 60 GB` Macs to **`--load-mode none` (`~20.5 GB` resident RAM)** + `ubatch=2048` + `q8_0` KV + `--no-reasoning-preserve` |
| **macOS Spotlight (`mds_stores`)** | `27%` background CPU & SSD contention | Auto-places `.metadata_never_index` across repo, model cache, and runtime workspace |
| **Transient `ECONNREFUSED` / Shell Proxy Hijack** | Direct `:8090` drops during model reloads or `HTTP_PROXY` hijacks loopback | **Always-On Keep-Alive Gateway (`metal-gateway.mjs`, `127.0.0.1:8091 -> :8090`)** holds/retries up to `45s`, auto-wakes `:8090`, and enforces `NO_PROXY` loopback shield |
| **Custom API Key / `/login` Rejection** | Claude Code rejects `ANTHROPIC_API_KEY` or prompts `/login` | Generates `0600` cryptographic token (`api-key.secret`), authenticates `:8091 -> :8090`, and injects Bearer `ANTHROPIC_AUTH_TOKEN` |

## Hardware Tiers (Auto-Detected)

- **`>= 60 GB` Unified Memory (`M1/M2/M3/M4 Max 64GB+`, `Ultra`, or `48 GB` with `iogpu.wired_limit_mb >= 43008`)**: `max-resident-64gb+` (`--load-mode none`, `65,536` 2-slot unified KV, `q8_0` KV cache, `2048` batch/ubatch, MTP draft speculative decoding).
- **`36 – 59 GB` Unified Memory (`M3/M4 Max 36GB/48GB` default wired limit)**: `pro-max-mmap-36-48gb` (`--load-mode mmap` without lazy eviction, `32,768` 2-slot unified KV, `q4_0` KV cache, `1024` batch/ubatch).
- **`< 36 GB` Unified Memory**: Local `35B-A3B` (`30 GB`) is refused safely to prevent swap thrashing; set `POLYKIT_REMOTE_URL` to point `polykit-metal ui` / `bench` / `status` at an M-Max host on LAN or remote GPU.

## 1-Command Install (Any Apple Silicon Mac)

```bash
git clone https://github.com/minhlongs/algo-trader.git
cd algo-trader
./scripts/polykit-metal/install.sh --launch
```

## Day-2 Operator Commands (`~/.local/bin/polykit-metal`)

```bash
polykit-metal doctor                 # Hardware, binary, model, Gateway & Spotlight preflight
polykit-metal start                  # Start Always-On Gateway (:8091) + Full-Resident Metal (:8090)
polykit-metal restart                # Zero-drop hot-reload Metal (:8090) while Gateway (:8091) holds requests
polykit-metal bench                  # Run Cold + Warm Sticky-KV + scout-packet benchmark
polykit-metal ui --open-terminal     # Open macOS Terminal tab with /fast ON automatically
polykit-metal status                 # Live Gateway/Metal health, RSS GB, swap, thermals & scorecard
polykit-metal stop                   # Instant 0W GPU thermal kill-switch (stops :8091 + :8090 + UI)
```

## Security & Risk Guardrails

- **Loopback-Only + Cryptographic Bearer Auth**: `llama serve` binds strictly to `127.0.0.1` (`0.0.0.0` is hard-rejected) and requires the local `0600` key in `~/.local/share/polykit-metal/api-key.secret`.
- **Hard Quantitative PreToolUse Gate (`hooks/poly-risk-guard.cjs`)**: Paper Mode only (`$1,000` virtual bankroll in `data/paper-trades.db`, zero private keys); blocks repo file edits, blocks trades below `5.0%` net edge or `0.60` confidence, enforces Quarter-Kelly sizing (`[$10, $50]`), `2` active positions per correlation theme, and `-$50.00` UTC daily drawdown circuit breaker.

## Harness (Zero-License Clean-Room Architecture)

- **On-Demand Micro-Skills (`harness/skills/`, installed to `desk-workspace/.claude/skills/`)**: `poly-binh-phap`, `poly-uma-lawyer`, `poly-microstructure`, `poly-autoresearch`, and `poly-postmortem` load via `--tools Bash,Skill` only when relevant (keeping Turn-1 KV prefill lean).
- **3 Harness Hooks (`hooks/`)**:
  - `poly-session-brief.cjs` (`SessionStart`): injects a `<=1,200`-char live `Chiến Thế`, top/pruned Bandit arms, resting ambush count, and compact handoff.
  - `poly-context-firewall.cjs` (`PreToolUse`): blocks `>16KB` file dumps, unbounded `--json`/`--limit >25` ledger floods, unbounded `curl`/`wget`, recursive scans, and blocking streams.
  - `poly-quant-linter.cjs` (inside `poly-metal-relay.cjs` `Stop` path): blocks trailing open questions (`L1`, `<=1` retry), warns on missing summary / ignored `Thu Quân` / high zero-trade streak, and logs to `<stateDir>/quant-linter.jsonl`.
- **Integrity Manifest**: `node scripts/polykit-metal/polykit-metal.mjs harness-manifest --write` stamps SHA-256 checksums into `harness/manifest.json`; `polykit-metal doctor` reports `Harness : READY (5 skills, 3 hooks, manifest OK)`. Parent `CLAUDE.md` auto-discovery (`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `claudeMdExcludes`) is disabled inside `desk-workspace` so unrelated parent instructions cannot bloat Turn-1 KV prefill.
