---
name: poly-microstructure
description: "Load when spread > 2.2c, regime is PASSIVE_SNIPER_ONLY, depth is partial, or choosing limitPrice for poly-ledger ambush."
---

# PolyKit v4 — L2 Orderbook & Passive Execution Playbook

Run `poly-ledger inspect <conditionId> --size <usd> --deep` on every shortlisted candidate before sizing or executing. Never use mid-price for `--price`.

## 1. Reading `inspect --deep` Signals
- **`effPrice` vs `VWAP`**: `--price` on `poly-ledger add` MUST be `effPrice` (VWAP slippage + dynamic category taker fee). Check `minRequiredWinProb` — your `pWin` must clear `effPrice + Chiến Thế minNetEdge`.
- **Target-Side Frame (`sideObi4c` / `sideMicroLeadBps`)**: always inspect the **bought side's** own token book (`inspect.yes` for `YES`, `inspect.no` for `NO`). Positive `OBI4c` (`>= +0.12`) and positive `microLeadBps` (`>= +12`) confirm bid pressure on your side.
- **CLOB Tape (`TapeFlow`)**: `dominantSide` matching your trade (`|imb| >= 0.15`) confirms organic flow; if `SMART_MONEY` disagrees with strong opposing tape (`>= 0.35`) or `sideObi4c <= -0.45`, suspect `TỬ_GIÁN` distribution and walk away.
- **Thin Depth Handling**: if `sufficientDepth === false` or `slippageBps > 150` at `--size 40..50`, re-run `poly-ledger inspect <conditionId> --size 15 --deep` before committing size.

## 2. Routing `PHỤC_KÍCH_MAKER` vs `HỎA_CÔNG_TAKER`
- **`PASSIVE_SNIPER_ONLY` or spread `> 0.022` (`AI_DIA`)**: NEVER cross the ask with `poly-ledger add`. Place a `0%`-fee resting limit bid via `poly-ledger ambush` (or `poly-ledger set-fair-value` for WS sniper).
- **Exact Maker Bid Formula**:
  - `maxBidForEdge = round4(pWin - posture.minNetEdge)`
  - `ceiling = min(maxBidForEdge, round4(bestAsk - 0.002))` (must sit strictly below `bestAsk`)
  - `limitPrice = min(ceiling, max(round4(bestBid + 0.002), round4((bestBid + ceiling) / 2)))`
- Sweep resting orders cleanly with `poly-ledger ambushes --sweep` (`watch` and `scout-packet` also auto-sweep; fills occur honestly only on real `bestAsk <= limitPrice` or `/v2/trades` print `<= limitPrice`).
- **Taker Gate (`HỎA_CÔNG_TAKER`)**: cross via `poly-ledger add` only when `executionRegime === 'TAKER_OK'`, `spread <= 0.022`, and `>= 3/5` Ngũ Gián align.
