---
description: "Execute one complete 5-step PolyKit Polymarket Quant Desk cycle (radar -> CLOB inspect & clean news -> UMA + Devil's Advocate check -> Quarter-Kelly risk-gated trade -> Brier scorecard)."
---

Activate and follow `.claude/skills/poly-desk/SKILL.md` strictly to execute one complete 5-step Polymarket Quant Desk cycle right now:

1. Run `poly-ledger radar --top 10` to settle closed positions, check `BTC`/`ETH`/`SOL` spots, Brier calibration bias, and saturated `2/2` themes.
2. Pick the 2–3 sharpest uncapped candidates and run `poly-ledger inspect <conditionId> --size 50` plus `poly-ledger news "<query>" --limit 6` (add targeted primary-source check only if needed).
3. Perform the 3-point Adversarial Calibration (UMA Clause Lawyer + Devil's Advocate counter-case + `effPrice` VWAP/fee Quarter-Kelly math).
4. Record every signal passing `netEdge >= 0.05` and `confidence >= 0.60` via `poly-ledger add` (including `--prob`, `--theme`, `--thesis`, `--fee`, `--slippage-bps`).
5. Run `poly-ledger scorecard` and `poly-ledger list --status open --limit 10`, then report the Vietnamese desk summary table.
