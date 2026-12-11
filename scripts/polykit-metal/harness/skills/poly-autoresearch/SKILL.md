---
name: poly-autoresearch
description: "Load when a strategy arm is PRUNED, avgCLV drops, or zeroTradeStreak >= 20 requires mutated --mode shadow probes."
---

# PolyKit v4 — Bandit Autoresearch & Shadow Resurrection

Use the Karpathy autoresearch ratchet to retire failing heuristics fast, test single atomic mutations at `$0` active risk, and promote proven winners.

## 1. Bandit Prune Thresholds (`poly-ledger strategies`)
An `ACTIVE` arm with `>= 4` evaluated trades in its current generation is automatically moved to `PRUNED` (`kelly_multiplier = 0`, active entries blocked by `P3_STRATEGY_PRUNED`) if any trigger hits:
- `combinedPnl <= -$35.00`
- `avgCLV <= -350 bps`
- `brierSkill < -0.05`

## 2. Atomic Mutation Rule (`poly-ledger evolve`)
When an arm is `PRUNED` (or losing edge in live MTM), inspect recent closed/open losers, identify **one** structural failure mode, and mutate a single concrete rule filter:
```bash
poly-ledger evolve \
  --strategy <armName> \
  --hypothesis "<ledger failure evidence + expected improvement>" \
  --rule "<one atomic executable filter rule>"
```
Each `evolve` increments `generation` and appends lineage to `data/strategy-evolution.tsv`. Never stack multiple unisolated changes in one evolution step.

## 3. `$0`-Risk Shadow Testing & Resurrection (`--mode shadow --size 25`)
- `poly-risk-guard.cjs` allows `--mode shadow --size 25` on **PRUNED** arms (isolated from the `20` active open / `2/2` theme caps and `$0` active drawdown impact).
- Use `shadow` probes when `consecutiveZeroTradeTurns >= 20` or validating a `gen >= 2` mutated arm:
```bash
poly-ledger add --mode shadow --strategy <prunedArm> --market <id> --side <YES|NO> --size 25 --price <effPrice> --prob <pYes> --confidence <0.6..1> --theme <slug> --source qwen --thesis "<gen-N mutation test + counter-risk>"
```
- **Automatic Resurrection (`tournament-tick`)**: once a `gen >= 2` mutated arm logs `>= 3` post-mutation shadow trades with `avgCLV >= +250 bps` and positive virtual P&L, `poly-ledger tournament-tick` automatically promotes it back to `ACTIVE` at `0.60x` probation Kelly.
