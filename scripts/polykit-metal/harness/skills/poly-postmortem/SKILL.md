---
name: poly-postmortem
description: "Load before executing Thu Quân close-early, reviewing STOP_LOSS_WARNING alerts, or auditing why recent trades lost money."
---

# PolyKit v4 — Loss Post-Mortem & `Thu Quân` Exit Discipline

Sun Tzu forbids reinforcing losing ground. Whenever `scout-packet` or `tournament-tick` emits `Thu Quân` or `! [STOP_LOSS_WARNING]`, diagnose and trim before scouting fresh bets.

## 1. Live Ledger Failure Patterns (Verify Before Holding)
1. **Probability/Side Inversion**: buying cheap `YES` while quoting `P(NO)` as `--prob` (`rawEdge > 35%` -> immediately cut broken thesis).
2. **Low-Price Contract Relative Drawdown (`<= -25%`)**: cheap entries (`<= $0.12`) never reach `-1200 bps` absolute CLV stop-loss before losing `-50%` to `-100%` of stake; treat `mtmPnl / sizeUsd <= -0.25` as an active exit trigger.
3. **Untagged Stale Capital Traps**: legacy open positions missing `--theme` or `--prob` (`untagged`) held `>= 12h` tie up `maxOpen = 20` slots silently; rotate/close on negative MTM or stagnation.
4. **Short-Horizon (`<24h`) Barrier Fat Tails**: 1m Gaussian sigma underprices jump risk on `<24h` crypto barrier touches; cap short-horizon barrier sizing at `$20` max after 50% edge haircut.
5. **Ignored `Thu Quân` in `PHONG_NGU`**: holding bleeding positions while buffer `<= $20` burns the remaining runway toward `AN_BINH` halt.

## 2. Explicit Exit & Hold Protocol
- Before closing, check live bid liquidity (`poly-ledger list --status open --mode active` / `tournament-tick --auto-exit`) and classify the exact exit reason:
  - `--reason take-profit`: net bid `>= $0.95` or thesis target realized ahead of expiry.
  - `--reason stop-loss`: relative drawdown `<= -25%`, `clvBps <= -1200`, or `Thu Quân` negative-MTM untagged bleed.
  - `--reason thesis-broken`: primary catalyst disconfirmed or `UMA` dispute/wording flaw uncovered post-entry.
  - `--reason capital-rotation`: freeing a `[2/2]` theme slot for a `QUÂN_TRANH` candidate (`>= 2.5x` velocity, `>= 120 bps/d`).
```bash
poly-ledger close-early <tradeId> --reason <take-profit|stop-loss|thesis-broken|capital-rotation>
```
- If keeping a flagged `Thu Quân` trade intentionally (e.g. illiquid temporary mark), write an explicit `[HOLD <tradeId>: catalyst + stop-level]` note in your turn summary.
