# PolyKit NegRisk Arbitrage & L2 WAL Replay Empirical Audit

- **Verdict:** `NO_EDGE_AFTER_COSTS` — Scanned 50 active events (6 NegRisk-eligible); 0 bundles remained net-positive after CLOB V2 dynamic fees, VWAP slippage, and Polygon settlement gas.
- **Mode:** Read-only (`$0` live capital, zero order placement)
- **Run window:** 2026-12-16T10:27:39.670Z → 2026-12-16T10:28:12.225Z (32.6s)

## 1. Summary Scorecard

| Check | Metric | Result |
|---|---|---|
| Gamma Active Events | Fetched / NegRisk Eligible | 50 / 6 |
| Exclusions | 5-min Crypto / Outcome-Count Out-of-Range | 0 / 11 |
| NegRisk Bundles | Priced / Net-Positive After Gas | 0 / 0 |
| Best Net Bundle Profit | After Fee + VWAP + Polygon Gas | $0.0000 |
| L2 Public Capture Drill | Status / Backend / Frames / Corrupt | CAPTURE_READY / ws-fallback / 322 / 0 |
| L2 WAL Replay (Stage 3) | Steps / Qualifying Maker Fills / NegRisk Rebalances | 8 / 0 / 0 |
| Stage 3 Stress | Base Net PnL / 1.5x Cost Stress / DSR | 0 / 0 / 0 |

## 2. NegRisk Bundle Opportunities (After Fees, VWAP & Polygon Gas)

No NegRisk bundles passed `priceEvent` (VWAP ask book + CLOB V2 dynamic fees + Frank-Wolfe simplex projection) during this live read-only snapshot.

## 3. Empirical Interpretation & Bottlenecks

- **Pipeline integrity verified:** Public L2 capture (`ws-fallback`) wrote **322 valid CRC32C WAL frames** with **0 corrupt frames** and verified SHA-256 restore parity (`CAPTURE_READY`).
- **Why 0 bundles cleared costs in this snapshot:** Top-volume NegRisk events (top 50 by 24h volume) are continuously arbed, so single-shot ask-book sums stayed at or above `$1.00 - CLOB V2 fees - Polygon gas`. In addition, 11 NegRisk events were excluded by the default `4..12` outcome-count band (`DEFAULT_CONFIG`).
- **Why Stage 3 replay showed 0 qualifying fills:** A 30-second public capture produced 8 replayed steps (`testCount = 2`), which is sufficient for capture/replay integrity verification (`EMPIRICAL_VERIFIED`, 0 corrupt frames) but too short for statistically meaningful walk-forward maker PnL.
- **Recommended next step:** Do **not** deploy live capital on single-shot NegRisk snapshots (`NO_EDGE_AFTER_COSTS`). Use `npm run poly:arb-audit` as a repeatable gate, and if pursuing NegRisk alpha further, run multi-hour continuous L2 WAL capture (`scripts/poly-l2-collector.ts`) across mid-tier events before re-evaluating Stage 3 DSR.
- **Unresolved questions:** Does relaxing `maxEventOutcomeCount` beyond 12 or scanning lower-volume events (ranks 51–200) surface net-positive NegRisk bundles after VWAP slippage?

