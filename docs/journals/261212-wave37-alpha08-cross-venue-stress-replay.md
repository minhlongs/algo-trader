# Wave 37 — ALPHA-08: Deterministic 2.0x Cost-Shock Cross-Venue Stress Replay

**Date**: 2026-12-12
**Severity**: Low
**Component**: PolyKit /core-auto — src/desk/paper-recorder
**Status**: COMPLETE

## What Happened

Wave 37 (Tier 0B, ALPHA-08) shipped on branch `qwen4/core-auto`, commit `7a558ece` (ff-merged to main, `build:fast` green). Mission: a deterministic 2.0x cost-shock cross-venue stress replay harness.

## Technical Details

- **New module**: `src/desk/paper-recorder/poly-cross-venue-stress-replay.ts` — 199 LOC, pure/deterministic, no I/O, non-candle L2 fixtures only. Exports `runCrossVenueStressReplay` + `evaluateStressShockScenario`.
- **Shock model**: scales fee/slippage linearly by multiplier m ∈ {1, 1.5, 2}, plus latency adverse-selection drag (2 bps per 100ms per (m-1)). Invalid/candle rows are counted in `skipped`, never coerced.
- **Tests**: 9 unit tests in `src/desk/paper-recorder/__tests__/poly-cross-venue-stress-replay.test.ts`.
- **Review**: isolated code-reviewer subagent returned Status: DONE (no CRITICAL/HIGH). Applied MEDIUM-1 recommendation — gate `survives` on the r6-rounded stressed PnL so the verdict can never contradict the published field. MEDIUM-2 (filtered-vs-skipped conflation) and MEDIUM-3 (grossEdge spec economics) noted as spec-level, deferred.
- **Verification**: typecheck clean; 225/225 vitest tests pass (30 files); eslintErrors=0; postmortemScore=0; alphaScore 20→15; frozen OOS benchmark gates=PASS (alphaFitness=839/1000, stress15x pass, safety invariants pass).

## Key Decision Logged

The `qwen-code-agentkit-hooks.test.ts` merge-gate failure seen mid-wave was root-caused to the guard's clean-worktree OOS check reacting to untracked files — environmental, not a defect. It cleared after commit. No code change needed; the guard's behavior is expected when the tree is dirty mid-wave.

## Lessons Learned

- Rounding must happen before verdict computation: gating `survives` on the raw (unrounded) PnL let the verdict contradict the published r6 field. Round-then-decide is the invariant.
- Mid-wave merge-gate failures should be triaged for environment first (untracked files, dirty worktree) before assuming a code defect.

## Next Steps

- **ALPHA-09**: deterministic unit test coverage for `src/desk/paper-recorder/poly-cross-venue-parity-and-maintenance.ts` (EVERGREEN-TEST finding, weight 15).