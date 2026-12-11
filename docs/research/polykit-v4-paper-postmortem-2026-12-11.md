# PolyKit v4 Paper Mode Post-Mortem & Generation-2 Directives (2026-12-11)

- **Snapshot Source**: `/Users/macbook/algo-trader/data/paper-trades.db` (read-only forensic audit at `seq=#349`, `2026-12-11T13:12:19Z`)
- **Mode**: `$1,000` Paper Mode (`$0` real money)
- **Headline Result**: `8` closed trades (`1` win / `7` losses, `12.5%` win rate), **`-$67.94` realized PnL (`-6.79%`)**, `8` open positions (`$210.00` exposure), **`AN_BINH` deadlock for 62 consecutive cycles**, `0` resting Maker Ambushes (`poly_maker_ambushes = 0`), all `7` strategy arms still at `generation = 1`.

---

## 1. Closed Trades Attribution (Legacy vs. PolyKit v4 Arms)

| Trade ID | Strategy Arm | Side | Entry | Exit | Size ($) | Realized PnL ($) | Return % | Failure Pattern |
|---|---|---|---:|---:|---:|---:|---:|---|
| `lfby3` | `qwen4-cli-desk` *(legacy)* | NO | 0.2000 | 0.1986 | 50.00 | -0.35 | -0.7% | Legacy oversized long-shot (`<0.25`) |
| `tnoto` | `qwen4-cli-desk` *(legacy)* | NO | 0.6560 | 0.5870 | 50.00 | -5.26 | -10.5% | Legacy uncalibrated taker `$50` |
| `pgekv` | `qwen4-cli-desk` *(legacy)* | YES | 0.6500 | 0.5880 | 50.00 | -4.77 | -9.5% | Legacy uncalibrated taker `$50` |
| `9nih5` | `qwen4-cli-desk` *(legacy)* | NO | 0.1100 | 0.0793 | 50.00 | -13.95 | -27.9% | Legacy long-shot (`0.11`) `$50` taker |
| `f9eyf` | `polykit-v1` *(legacy)* | YES | 0.5864 | 0.6352 | 30.00 | +2.50 | +8.3% | Mid-range price (`0.586`) controlled size |
| `60bhl` | `overreaction-fade` | NO | 0.3779 | 0.3194 | 25.00 | -3.87 | -15.5% | Taker fade without Maker ambush |
| `2l96a` | `barrier-vol-quant` | YES | 0.2426 | 0.0985 | 41.41 | **-24.60** | **-59.4%** | **Long-shot (`0.2426 < 0.25`) `$41.41` taker** |
| `44hzt` | `macro-consensus-arb` | YES | 0.1916 | 0.1240 | 50.00 | **-17.64** | **-35.3%** | **Long-shot (`0.1916 < 0.25`) `$50.00` taker** |

### Attribution Breakdown

- **Legacy `qwen4-cli-desk` (4 trades)**: `-$24.33` (35.8% of total realized loss).
- **PolyKit v4 long-shot tail blowups (`2l96a` + `44hzt`, 2 trades)**: **`-$42.24` (62.2% of total realized loss)** — both entered below `0.25` at `$41.41–$50.00` taker size.
- **Counterfactual with `P3_TAIL_RISK_STAKE_CAP` (`<= $17.50` for `price < 0.25`)**:
  - `2l96a` loss would drop from `-$24.60` → **`-$10.40`** (saving `$14.20`).
  - `44hzt` loss would drop from `-$17.64` → **`-$6.17`** (saving `$11.47`).
  - `9nih5` loss would drop from `-$13.95` → **`-$4.88`** (saving `$9.07`).
  - Total realized drawdown across the 8 trades would drop from **`-$67.94`** (triggering `AN_BINH` freeze) to **`-$33.20`** (`PHONG_NGU` instead of hard `AN_BINH` deadlock).

---

## 2. Root Causes of the 62-Turn Learning Deadlock

1. **Active `minEdge = 5%` applied to `$0`-risk `shadow` probes**: In `poly-risk-guard.cjs`, `P3_INSUFFICIENT_EDGE` enforced `5%` even for `--mode shadow`, blocking shadow probes during `AN_BINH` (`seq=#349`: `shadow probe BLOCKED by risk-guard P3_INSUFFICIENT_EDGE`).
2. **No automated evolution trigger during `AN_BINH` / `zeroTradeStreak >= 10`**: `buildLeanPolyLiveCommandMd` routed empty-candidate `AN_BINH` turns straight into `FAST-GATE` → `watch` for 62 consecutive cycles without invoking `poly-postmortem` or `poly-autoresearch`.
3. **Zero Maker Ambush utilization (`poly_maker_ambushes = 0`)**: All trades crossed the spread as taker despite `PHỤC_KÍCH_MAKER` (`poly-ledger ambush`) offering 0% maker fee.

---

## 3. Mechanical Fixes Shipped (Branch `feat/polykit-v4-unblock-learning-loop`)

1. **`P3_TAIL_RISK_STAKE_CAP` in `scripts/polykit-metal/hooks/poly-risk-guard.cjs`**: Caps active stake at `35%` of `maxTradeUsd` (`$17.50`, floor `$10`) whenever `entry_price < 0.25` (long-shot) or `entry_price > 0.85` (extreme favorite), and directs executor to `poly-ledger ambush`.
2. **Separate `shadowMinEdge = 2%` for `--mode shadow`**: Unblocks `$0`-risk learning probes during `AN_BINH` while keeping active trades strictly blocked (`P3_DAILY_DRAWDOWN_HALT` / `P3_WAR_POSTURE_AN_BINH`, `$0` active risk).
3. **Evolution prompt directive in `scripts/polykit-metal/polykit-metal.mjs`**: Instructs `/poly-live` to run `poly-postmortem` / `poly-autoresearch` when `AN_BINH` or `zeroTradeStreak >= 10` rather than spinning idle.
4. **Harness SHA-256 manifest synced (`scripts/polykit-metal/harness/manifest.json`)**: Zero drift verified by automated tests.

---

## 4. Generation-2 Strategy Arm Directives (Next `poly-autoresearch` Cycle)

- **`barrier-vol-quant` & `macro-consensus-arb`**: Keep active at reduced Kelly multiplier (`<= 0.55`) until `>= 10` shadow/maker samples clear positive Brier skill; ban taker entries below `0.25` (Maker Ambush only).
- **`overreaction-fade`**: Require `poly-ledger ambush` (0% maker fee) on thin books (`<3/5` spies).
- **`endgame-bond`, `negrisk-structural-arb`, `smart-money-flow`**: Prioritize `SHADOW_PROBE` (`>= 2%` edge) during `AN_BINH` to populate Thompson-sampling posteriors (`alpha`, `beta`) before allocating active capital.
