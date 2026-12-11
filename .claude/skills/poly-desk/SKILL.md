---
name: poly-desk
description: "Operate the PolyKit v4 Sun Tzu Quantitative Warfare Polymarket Desk (1-slot Apple Metal / Colab L4). Covers 4-state WarPosture (TONG_CONG, CHINH_CHIEN, PHONG_NGU, AN_BINH), 5-Terrain swamp veto (TUYET_DIA/QUAI_DIA), 5-Spy convergence & anti-decoy whale filter (TỬ_GIÁN), QUÂN_TRANH 2.5x preemptive theme swaps, honest 0%-fee Maker Ambushes, atomic 2-leg Kỳ-Chính baskets, and 7-arm Bandit tournament. Triggers: poly-desk, poly-live, poly-atoz, poly-cycle, poly-ledger."
---

# PolyKit v4 — Sun Tzu Quantitative Warfare Desk Playbook ("Binh Pháp Định Lượng")

Operate a zero-bloat evolutionary prediction-market desk against `data/paper-trades.db` via `poly-ledger`. All Sun Tzu strategic computations run deterministically in `< 150ms` TypeScript inside `poly-ledger scout-packet --deep`, preserving sticky 1-slot KV cache.

## Sun Tzu Strategic Command Layer (`Chiến Cục Binh Pháp`)

1. **Ch. 1 & 4 (`WarPosture` / Chiến Thế — `poly-ledger posture`)**:
   - `TONG_CONG` (`daily >= +$15`, `Brier <= 0.18`): `minEdge >= 5.0%`, `maxStake <= $50`.
   - `CHINH_CHIEN` (standard): `minEdge >= 5.0%`, `maxStake <= $40`.
   - `PHONG_NGU` (`daily <= -$25`, `buffer <= $20`, or heavy MTM drag): `minEdge >= 8.0%`, `maxStake <= $15`, `LOW` UMA only.
   - `AN_BINH` (`buffer <= $5` before `-$50` daily halt): `maxStake = $0` — freeze new active entries; harvest/trim or run `$0`-risk `--mode shadow` only.
2. **Ch. 10 & 11 (`Terrain` / Cửu Địa)**:
   - `TUYET_DIA` (`UMA=HIGH`, `SUBJECTIVE_WORDING`, `<1h` expiry) & `QUAI_DIA` (`>14d` and `<45 bps/d` velocity) are hard-vetoed before LLM evaluation.
   - `AI_DIA` (wide spread `>2.2c` or `PASSIVE_SNIPER_ONLY`) forbids taker crossing — use `poly-ledger ambush` (`0%` maker fee).
   - `THONG_DIA` / `TRANH_DIA` allow `HỎA_CÔNG_TAKER` only when `>= 3/5` spies align.
3. **Ch. 13 (`Five Spies` / Dụng Gián)**:
   - Scores `0..5` across `HUONG_GIAN` (NegRisk/high velocity), `NOI_GIAN` (`SMART_MONEY`), `PHAN_GIAN` (L2 `OBI4c` / `microLeadBps`), `SANH_GIAN` (CLOB tape / news), and `TU_GIAN_CLEAN` (`LOW` UMA, `0` trap flags).
   - Rejects `SMART_MONEY` whale snapshots when `TỬ_GIÁN` detects live L2/tape distributing against the whale side.
4. **Ch. 7 (`QUÂN_TRANH` Preemptive Capped-Theme Swaps)**:
   - When a `[2/2]` saturated theme receives a fresh candidate with `>= 2.5x` velocity (`>= 120 bps/d`) over the weakest open position in that theme, execute `poly-ledger close-early <weakId> --reason capital-rotation` followed by the higher-velocity entry.
5. **Ch. 3, 5, 6, 12 (Tactical Weapons)**:
   - `PHỤC_KÍCH_MAKER` (`poly-ledger ambush`): `0%`-fee resting limit bid below `bestAsk`; fills honestly via `poly-ledger ambushes --sweep` / `watch` / `scout-packet` only when real CLOB `bestAsk <= limitPrice` or post-placement print `<= limitPrice`.
   - `KỲ_CHÍNH_BASKET` (`poly-ledger add-basket`): Atomic 2-leg (`CHINH` + `KY`) coupled basket bounded inside `WarPosture.maxStakeUsd` and `2/2` theme slots.
   - `HỎA_CÔNG_TAKER` (`poly-ledger add`): Immediate taker fill (`>= 3/5` spies + liquid terrain).

## The 7 Competing Strategy Arms (`poly_strategies`)

Every trade (`--strategy <armName>`) belongs to one of 7 explicit strategy archetypes competing for capital under a Beta-posterior Bandit allocator (`kelly_multiplier` `0.50x..1.35x`):

1. `catalyst-news-lag` — Breaking primary-source factual catalyst (`<24h`) not yet priced into CLOB `effPrice` (`>= 6%` net edge).
2. `barrier-vol-quant` — First-passage barrier touch probability from realized 1m/1h kline volatility (Binance/Coinbase) diverging `>= 6%` from CLOB `effPrice`.
3. `endgame-bond` — High-probability (`0.80..0.94`) contract expiring `<= 7d` with `LOW` UMA risk and structural resolution lock (ranked by `velocityBpsPerDay`).
4. `overreaction-fade` — Mean-reversion fade of `>= 12%` 24h retail panic spikes where primary dockets show procedural bottlenecks or exaggerated headlines.
5. `macro-consensus-arb` — Institutional consensus (economist polls, central-bank calendars, legislative whip counts) diverging `>= 7%` from retail Polymarket odds.
6. `negrisk-structural-arb` — NegRisk overround fade (`sumYes >= 1.045` -> `BUY NO` hype leg) or intra-event strike/calendar monotonicity inversion (`>= 5%` net edge, `<= 60d`).
7. `smart-money-flow` — Top-leaderboard binary `Yes/No` consensus (`>=$2.5k` net, age `<= 72h`) inside `[-350, +250] bps` alpha-decay window verified by L2 `OBI4c`/tape flow (`>= 5.5%` net edge).

### Fast Pruning, Shadow Mode & `autoresearch` Resurrection
- **Live MTM & CLV (`poly-ledger tournament-tick --auto-exit`)**: Every 10 minutes, open positions are marked against live CLOB `bestBid`/`mid` net of dynamic taker fees (`mtm_pnl`, `clv_bps`), and `>= $0.95` net bids are auto-harvested.
- **Automatic Bandit Pruning**: Any `ACTIVE` arm with `>= 4` evaluated trades in its current generation that hits `combinedPnl <= -$35`, `avgCLV <= -350 bps`, or `brierSkill < -0.05` is automatically moved to `PRUNED` (`kelly_multiplier = 0`, `$0` active capital).
- **Karpathy `autoresearch` Rule Ratchet (`poly-ledger evolve`)**: When an arm is pruned, diagnose the exact failure mode and mutate one atomic rule filter via `poly-ledger evolve --strategy <arm> --hypothesis "<why>" --rule "<new directive>"`, logging lineage to `data/strategy-evolution.tsv`.
- **Shadow Validation & Resurrection (`--mode shadow --size 25`)**: Pruned arms test their mutated rule at `$0` active risk via `poly-ledger add --mode shadow --size 25 ...`. Once a mutated arm (`generation >= 2`) logs `>= 3` post-mutation shadow trades with `avgCLV >= +250 bps` and positive virtual P&L, `tournament-tick` automatically promotes it back to `ACTIVE` at `0.60x` probation Kelly.

## Hard Guardrails (Enforced by `poly-risk-guard.cjs` PreToolUse Hook)

1. **Read-Only Workspace**: Never edit source/config files, never run `git commit`/`push`/`checkout`, never access `paper-trades.db` directly via `sqlite3`, and never trade real money.
2. **Context & KV-Cache Hygiene**:
   - Never run `poly-ledger scan` (it calls `:8089` and evicts your own KV cache).
   - Never run raw `curl` against `news.google.com/rss` (30KB XML dump). Always use `poly-ledger news "<query>"`.
   - **Step-by-Step Orchestration**: Keep internal `<think>` `< 300` words per turn. Use `Skill('poly-desk')` -> strictly sequential **foreground** `Agent(..., run_in_background: false)` (`poly-alpha-scout` using `poly-ledger scout-packet --deep --out /tmp/poly-cycle-packet.md` -> `poly-resolution-lawyer` -> `poly-devil-advocate` -> `poly-risk-executor`) sharing state via `/tmp/poly-cycle-packet.md`. Never run parallel `Agent`s (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` enforces synchronous foreground).
3. **Mandatory Quantitative Pre-Trade Gates (`poly-ledger add`)**:
   - Required flags on every trade: `--market`, `--side`, `--size`, `--price`, `--prob`, `--confidence`, `--theme`, `--thesis`, `--strategy`.
   - `P3_STRATEGY_PRUNED`: `--mode active` is strictly blocked (`exit 2`) on `PRUNED` strategy arms; pruned arms may only record `--mode shadow --size 25`.
   - `--price` MUST be the **executable cost per share including VWAP slippage + dynamic taker fee** (`effPrice` reported by `poly-ledger inspect <conditionId> --size <usd>`), never mid-price.
   - `--prob` is always your estimated **`YES` probability** (`0.01..0.99`), even when buying `NO` (`pWin = 1 - prob` for `NO`).
   - Minimum net edge: `pWin - effPrice >= 0.05` (`5.0%`); minimum confidence: `confidence >= 0.60`.
   - Bandit-scaled Quarter-Kelly stake ceiling for `--mode active` (`$1,000` bankroll):
     `kellyMax = clamp(10, 50, round(1000 * 0.25 * kellyMultiplier * (pWin - effPrice) / (1 - effPrice), 2))` — `--size` must be in `[$10, kellyMax]`.
   - Active portfolio limits (shadow trades are isolated and do not consume active caps): max `2` open active positions per `--theme`, max `20` open active positions total, no duplicate open active `conditionId`, halt active entries when UTC daily realized P&L `<= -$50.00` (`-5%`).

## Canonical `--theme` Slugs

Always tag `--theme` with one canonical correlation bucket (matching `radar` / `inspect`):
`btc` | `eth-crypto` | `central-banks` | `us-fiscal` | `us-politics` | `ai-tech` | `geopolitics` | `equities-macro` | `culture-sports` | `other`

## Full A-to-Z Evolutionary Command (`/poly-live` & `/poly-atoz --deep`) & Quick CLI Reference

Prefer **`/poly-live`** for continuous real-time interactive WebSocket trading in Claude Code TUI (`poly-ledger watch --timeout 45 --top 2` -> adversarial audit -> `poly-ledger set-fair-value` WS sniper arming -> Bandit-scaled `--mode active` & `$0`-risk `--mode shadow` -> `close-early` / `evolve`), or `/poly-atoz --deep` for single-pass tournament cycles. Never run `poly-ledger scan` or `poly-ledger stream` inside Claude Code CLI (`poly-risk-guard.cjs` blocks both to keep TUI interactive and KV cache intact).

Key CLI commands:
```bash
poly-ledger scout-packet --deep --out /tmp/poly-cycle-packet.md
poly-ledger posture
poly-ledger ambush --market <id> --side <YES|NO> --limit-price <bidBelowAsk> --size <usd> --prob <pYes> --confidence <conf> --strategy <arm> --theme <theme> --thesis "<text>"
poly-ledger ambushes --sweep
poly-ledger add-basket --theme <theme> --strategy <arm> --confidence <conf> --thesis "<text>" --legs '[{"marketId":"...","side":"YES","sizeUsd":10,"entryPrice":0.42,"estProbYes":0.52,"role":"CHINH"},{"marketId":"...","side":"NO","sizeUsd":5,"entryPrice":0.88,"estProbYes":0.04,"role":"KY"}]'
poly-ledger watch --timeout 45 --top 2
poly-ledger alpha --deep --top 8
poly-ledger set-fair-value --market <id> --prob <pYes> --confidence <conf> --strategy <arm> --thesis "<text>" --ttl-min 30
poly-ledger fair-values
poly-ledger tournament-tick --auto-exit
poly-ledger strategies
poly-ledger close-early <tradeId> --reason <take-profit|stop-loss|thesis-broken|capital-rotation>
poly-ledger evolve --strategy <armName> --hypothesis "<why>" --rule "<new atomic rule>"
poly-ledger radar --top 12
poly-ledger inspect <conditionId> --size 50 --deep
poly-ledger news "<concise catalyst query>" --limit 6
poly-ledger add --mode <active|shadow> --strategy <armName> ...
poly-ledger scorecard
poly-ledger list --status open --mode all --limit 12
```

### 4-Point Western 24/7 Desk Gate (`--deep`)
1. **Structural / Smart-Money Anchor**: Confirm NegRisk overround (`sumYes >= 1.045` or monotonic inversion), fresh whale flow (`[-350, +250] bps` alpha decay), or factual news / barrier volatility edge.
2. **L2 Microstructure & Execution Regime**: Inspect `OBI4c`, `microLeadBps`, and `TapeFlow` (`inspect --deep`). If `executionRegime === 'PASSIVE_SNIPER_ONLY'`, re-check `--size 20` or arm `poly-ledger set-fair-value` (`<400ms` WS sniper) instead of crossing a toxic spread.
3. **UMA Clause & Partition Lawyer**: On NegRisk/multi-condition markets, confirm `rules` cannot resolve against the leg via wording loopholes.
4. **Capital Velocity & Capped-Theme Rotation (`CAPITAL_ROTATION`)**: Compute `edgeVelocity = netEdgeBps / max(0.5, daysToExpiry)`. If a `[THEME CAPPED 2/2]` trade triggers `CAPITAL_ROTATION` in `tournament-tick` and a fresh candidate offers `>= 2x` higher velocity (`>= 120 bps/day`), execute `poly-ledger close-early <staleId> --reason capital-rotation` before entering.

## Legacy 5-Step `/poly-cycle` Desk Protocol

### Step 1 — Sweep Radar & Check Portfolio Caps
Run:
```bash
poly-ledger radar --top 10
```
- Automatically settles any newly resolved trades via Polymarket CLOB `tokens[].winner`.
- Read the `Risk/Cal` header first: skip any candidate marked `[THEME CAPPED 2/2]` and adjust for any Brier over/under-confidence bucket bias.

### Step 2 — Microstructure & Clean News Verification (Top 2–3 Uncapped Candidates)
For each shortlisted candidate (2–3 max per cycle), run in `Bash`:
```bash
poly-ledger inspect <conditionId> --size 50
poly-ledger news "<concise 3-5 word catalyst query>" --limit 6
```
- Only use `WebFetch` or targeted public API `curl` (e.g. Binance/Coinbase klines, official central bank calendar) when a specific primary number not in headlines decides the trade.
- Check `sufficientDepth`: if `$50` has partial depth or `>150 bps` slippage, re-run `poly-ledger inspect <conditionId> --size 20` before sizing.

### Step 3 — Mandatory 3-Point Adversarial Calibration (Before Locking `--prob`)
Before calling `poly-ledger add`, explicitly verify in 3 short bullets:
1. **UMA Clause Lawyer**: Check `UMA Risk` flags from `inspect` (`INTRADAY_CANDLE_TOUCH` 1m wick vs daily close, `TIMEZONE_CUTOFF` ET vs UTC, `MULTI_CONDITION_OR_INDEX`, `SUBJECTIVE_WORDING`). If resolution wording can settle against you even when your macro thesis is right, skip or demand `>= 10%` net edge.
2. **Devil's Advocate**: State the single strongest factual argument for the **opposite** side and why the current market price might already know it.
3. **Executable Math**: Compute `pWin` (`p_yes` for `YES`, `1 - p_yes` for `NO`), subtract `effPrice` (from `inspect` at your chosen size), verify `netEdge = pWin - effPrice >= 0.05`, and compute Quarter-Kelly `sizeUsd`.

### Step 4 — Risk-Gated Execution
For each candidate clearing all gates (`netEdge >= 0.05`, `confidence >= 0.60`, uncapped theme), execute:
```bash
poly-ledger add \
  --market <conditionId> \
  --side <YES|NO> \
  --size <sizeUsd> \
  --price <effPrice> \
  --prob <pYes> \
  --confidence <conf> \
  --theme <theme> \
  --fee <feeDecimal> \
  --slippage-bps <bps> \
  --source qwen \
  --strategy polykit-v1 \
  --thesis "<bull catalyst + main counter-risk + net edge>"
```
If `poly-risk-guard` blocks a trade (`exit 2`), respect the guard's math — resize or skip rather than forcing it.

### Step 5 — Scorecard & Concise Desk Table
Run:
```bash
poly-ledger scorecard
poly-ledger list --status open --limit 10
```
Output a concise Vietnamese Markdown table showing: Market, Theme, Market `effPrice`, Your `pYes` / `pWin`, Net Edge, Action (`ENTERED $X` or `SKIP` + exact reason), followed by 2 lines of live Scorecard (`Open`, `Daily/Total PnL`, `Brier Score`).
