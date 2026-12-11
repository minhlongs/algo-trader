---
description: "Settle open Polymarket paper trades against live CLOB outcomes and display the PolyKit Brier Calibration & Theme Risk Scorecard."
---

1. Run `poly-ledger resolve` to settle any resolved open trades in `data/paper-trades.db` against live Polymarket CLOB `tokens[].winner`.
2. Run `poly-ledger scorecard` and `poly-ledger list --limit 15`.
3. Summarize in concise Vietnamese:
   - Newly settled trades & realized P&L (daily vs total).
   - Brier Score & any over/under-confidence bucket drift.
   - Current open exposure across correlation `--theme` buckets (`count/2` cap status) and remaining portfolio capacity (`open/20`).
