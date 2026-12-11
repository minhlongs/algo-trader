---
description: "Run a deep sequential 2-specialist audit (UMA Resolution Lawyer -> Adversarial Devil's Advocate) on a specific Polymarket conditionId or topic before deciding on a trade."
argument-hint: "<conditionId-or-market-query>"
---

Run a deep single-market war-room evaluation on `$ARGUMENTS` following `.claude/skills/poly-desk/SKILL.md`:

1. If `$ARGUMENTS` is not yet a `0x...` `conditionId`, run `poly-ledger alpha --deep --top 8` and `poly-ledger radar --top 10` to locate the matching `conditionId`.
2. Run `poly-ledger inspect <conditionId> --size 50 --deep` and `poly-ledger news "<core keywords>" --limit 8` (verify `OBI4c`, `microLeadBps`, `executionRegime`, and `TapeFlow`).
3. Because Colab L4 runs `--parallel 1`, invoke specialists **sequentially (one at a time, never in parallel)** only when needed:
   - First spawn `poly-resolution-lawyer` with the exact `inspect` output to audit resolution traps and oracle edge cases.
   - Next spawn `poly-devil-advocate` with your preliminary probability + news digest to attack the thesis and establish a counter-probability bound.
4. Synthesize both reports, compute final `pYes`, `effPrice`, `netEdge`, and Quarter-Kelly stake. Execute `poly-ledger add` only if all `poly-risk-guard` gates clear (`SAVE` -> `SKIP` if `UMA Risk` is `AVOID` or `netEdge < 0.05`), then run `poly-ledger scorecard`.
