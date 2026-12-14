/**
 * Invariant / property suite for the deterministic sizing + edge-floor helpers
 * (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-SIZIN).
 *
 * Units under test (src/desk/paper-recorder/poly-realtime-streamer-sizing.ts):
 *   AF1-AF6   armMinEdgeFloor: per-arm floors, base-dominance, unknown-arm passthrough
 *   CP1-CP9   computeConfidenceEdgePremium: fail-closed non-finite armFloor/confidence,
 *             linear ramp bounds, monotone tightening, degenerate span, lo default
 *   AS1-AS13  computeActiveSizingUsd: non-positive/NaN Kelly rejection, fail-closed
 *             non-finite bankroll AND NaN clamp bounds (reviewer M-1), horizon-guard
 *             haircut (R9N34 any-flag), stake caps, 0.25-quadrant scaling, round2
 *             quantisation, clamp ordering
 *
 * Assumptions locked by this suite (documented, not enforced by the module):
 *   - The live entry gate rejects prelim ask >= 0.96 BEFORE calling computeActiveSizingUsd,
 *     so entryPrice < 1 in production; entryPrice === 1 still fails closed (NaN Kelly -> null).
 *   - minTradeUsd <= maxTradeUsd in production; when violated, clamp() is max-dominant
 *     (result <= maxTradeUsd), never exceeding the cap (AS9).
 */
import { describe, it, expect } from 'vitest';
import {
  CONFIDENCE_EDGE_PREMIUM_AT_MIN,
  armMinEdgeFloor,
  computeActiveSizingUsd,
  computeConfidenceEdgePremium,
} from '../poly-realtime-streamer-sizing';
import type { ShortHorizonBarrierGuard } from '../poly-realtime-streamer-types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a ShortHorizonBarrierGuard with inert defaults; override per test. */
function guard(
  overrides: Partial<ShortHorizonBarrierGuard> = {},
): ShortHorizonBarrierGuard {
  return {
    isShortHorizon: false,
    isLongHorizon: false,
    isMidHorizon: false,
    hoursLeft: null,
    edgeMultiplier: 1,
    maxStakeUsd: Infinity,
    ...overrides,
  };
}

/** Deterministic sizing args with inert defaults; override per test. */
function sizingArgs(
  overrides: Partial<Parameters<typeof computeActiveSizingUsd>[0]> = {},
) {
  return {
    pWin: 0.7,
    entryPrice: 0.5,
    bankrollUsd: 1000,
    banditMult: 1,
    minTradeUsd: 10,
    maxTradeUsd: 1000,
    shGuard: guard(),
    ...overrides,
  };
}

// ===========================================================================
// AF1-AF6: armMinEdgeFloor
// ===========================================================================

describe('armMinEdgeFloor (AF1-AF6)', () => {
  it('AF1: macro-consensus-arb floor is exactly 7% when base is below', () => {
    expect(armMinEdgeFloor('macro-consensus-arb', 0.04)).toBe(0.07);
  });

  it('AF2: catalyst-news-lag floor is exactly 6% when base is below', () => {
    expect(armMinEdgeFloor('catalyst-news-lag', 0.04)).toBe(0.06);
  });

  it('AF3: barrier-vol-quant floor is exactly 6.5% (PM-LIVE-WKSF6 tick-gate alignment)', () => {
    expect(armMinEdgeFloor('barrier-vol-quant', 0.04)).toBe(0.065);
  });

  it('AF4: smart-money-flow floor is exactly 5.5% when base is below', () => {
    expect(armMinEdgeFloor('smart-money-flow', 0.04)).toBe(0.055);
  });

  it('AF5: base dominates — floor never drops below baseMinEdge for any arm', () => {
    const arms = [
      'macro-consensus-arb',
      'catalyst-news-lag',
      'barrier-vol-quant',
      'smart-money-flow',
      'calibration-hold',
      'unknown-arm',
    ];
    for (const arm of arms) {
      expect(armMinEdgeFloor(arm, 0.09)).toBe(0.09);
    }
  });

  it('AF6: unknown arms pass baseMinEdge through unchanged (incl. empty string)', () => {
    expect(armMinEdgeFloor('calibration-hold', 0.05)).toBe(0.05);
    expect(armMinEdgeFloor('', 0.05)).toBe(0.05);
    // Case sensitivity: the four calibrated arms are exact-match only.
    expect(armMinEdgeFloor('Macro-Consensus-Arb', 0.04)).toBe(0.04);
  });
});

// ===========================================================================
// CP1-CP9: computeConfidenceEdgePremium
// ===========================================================================

describe('computeConfidenceEdgePremium (CP1-CP9)', () => {
  const MAX_PREMIUM = (floor: number) => floor * CONFIDENCE_EDGE_PREMIUM_AT_MIN;

  it('CP1: constant CONFIDENCE_EDGE_PREMIUM_AT_MIN is exactly 0.5', () => {
    expect(CONFIDENCE_EDGE_PREMIUM_AT_MIN).toBe(0.5);
  });

  it('CP2: non-positive armFloor yields 0 (no premium on a zero/negative bar)', () => {
    expect(computeConfidenceEdgePremium(0, 0.6, 0.6)).toBe(0);
    expect(computeConfidenceEdgePremium(-0.01, 0.6, 0.6)).toBe(0);
  });

  it('CP3: non-finite armFloor (NaN/Infinity) yields 0 — never a phantom premium', () => {
    expect(computeConfidenceEdgePremium(NaN, 0.6, 0.6)).toBe(0);
    expect(computeConfidenceEdgePremium(Infinity, 0.6, 0.6)).toBe(0);
  });

  it('CP4: FAIL-CLOSED — non-finite confidence yields the MAXIMUM premium, not 0', () => {
    // A corrupted signal must never buy its way past a raised bar.
    expect(computeConfidenceEdgePremium(0.06, NaN, 0.6)).toBe(MAX_PREMIUM(0.06));
    expect(computeConfidenceEdgePremium(0.06, Infinity, 0.6)).toBe(MAX_PREMIUM(0.06));
    expect(computeConfidenceEdgePremium(0.06, -Infinity, 0.6)).toBe(MAX_PREMIUM(0.06));
  });

  it('CP5: confidence at the bare bar (lo) yields the maximum premium', () => {
    expect(computeConfidenceEdgePremium(0.06, 0.6, 0.6)).toBe(MAX_PREMIUM(0.06));
  });

  it('CP6: confidence below lo is clamped — still the maximum premium (never loosens)', () => {
    expect(computeConfidenceEdgePremium(0.06, 0.3, 0.6)).toBe(MAX_PREMIUM(0.06));
    expect(computeConfidenceEdgePremium(0.06, -5, 0.6)).toBe(MAX_PREMIUM(0.06));
  });

  it('CP7: confidence = 1 yields exactly 0 (ramp endpoint is a no-op)', () => {
    expect(computeConfidenceEdgePremium(0.06, 1, 0.6)).toBe(0);
    expect(computeConfidenceEdgePremium(0.07, 1, 0.6)).toBe(0);
  });

  it('CP8: monotone tightening — premium strictly decreases as confidence ramps lo -> 1', () => {
    const floor = 0.06;
    const lo = 0.6;
    let prev = MAX_PREMIUM(floor);
    for (let conf = lo + 0.05; conf <= 1.0001; conf += 0.05) {
      const premium = computeConfidenceEdgePremium(floor, conf, lo);
      expect(premium).toBeLessThanOrEqual(prev);
      expect(premium).toBeGreaterThanOrEqual(0);
      expect(premium).toBeLessThanOrEqual(MAX_PREMIUM(floor));
      prev = premium;
    }
    // Linear ramp spot-check: midpoint confidence -> half the maximum premium.
    expect(computeConfidenceEdgePremium(floor, 0.8, lo)).toBeCloseTo(MAX_PREMIUM(floor) / 2, 12);
  });

  it('CP9: degenerate span (minConfidence >= 1) and non-finite minConfidence (-> 0.6 default)', () => {
    // span <= 0: every confidence is "at the bar" -> maximum premium (fail-closed).
    expect(computeConfidenceEdgePremium(0.06, 0.8, 1)).toBe(MAX_PREMIUM(0.06));
    expect(computeConfidenceEdgePremium(0.06, 0.8, 1.5)).toBe(MAX_PREMIUM(0.06));
    // Non-finite minConfidence falls back to lo = 0.6.
    expect(computeConfidenceEdgePremium(0.06, 0.8, NaN)).toBeCloseTo(0.015, 12);
    expect(computeConfidenceEdgePremium(0.06, 0.8, Infinity)).toBeCloseTo(0.015, 12);
  });
});

// ===========================================================================
// AS1-AS12: computeActiveSizingUsd
// ===========================================================================

describe('computeActiveSizingUsd (AS1-AS12)', () => {
  it('AS1: pWin below entryPrice (negative Kelly) -> null', () => {
    expect(computeActiveSizingUsd(sizingArgs({ pWin: 0.4, entryPrice: 0.5 }))).toBeNull();
  });

  it('AS2: pWin equal to entryPrice (zero Kelly) -> null', () => {
    expect(computeActiveSizingUsd(sizingArgs({ pWin: 0.5, entryPrice: 0.5 }))).toBeNull();
  });

  it('AS3: NaN pWin or NaN entryPrice -> null (fail-closed, never NaN stake)', () => {
    expect(computeActiveSizingUsd(sizingArgs({ pWin: NaN }))).toBeNull();
    expect(computeActiveSizingUsd(sizingArgs({ entryPrice: NaN }))).toBeNull();
  });

  it('AS4: FAIL-CLOSED — non-finite bankroll/banditMult -> null, never NaN stake', () => {
    // Regression: pre-fix, NaN bankroll propagated through clamp() -> targetUsd=NaN.
    expect(computeActiveSizingUsd(sizingArgs({ bankrollUsd: NaN }))).toBeNull();
    expect(computeActiveSizingUsd(sizingArgs({ bankrollUsd: Infinity }))).toBeNull();
    expect(computeActiveSizingUsd(sizingArgs({ banditMult: NaN }))).toBeNull();
  });

  it('AS5: entryPrice = 1 fails closed for pWin < 1 (negative-infinite Kelly -> null)', () => {
    expect(computeActiveSizingUsd(sizingArgs({ pWin: 0.9, entryPrice: 1 }))).toBeNull();
  });

  it('AS6: entryPrice = 1 with pWin = 1 (NaN Kelly) -> null', () => {
    expect(computeActiveSizingUsd(sizingArgs({ pWin: 1, entryPrice: 1 }))).toBeNull();
  });

  it('AS7: PM-LIVE-R9N34 — haircut applies when ANY of short/mid/long horizon fired', () => {
    const base = computeActiveSizingUsd(sizingArgs()) as number;
    // fullKelly = (0.7-0.5)/(1-0.5) = 0.4; rawTarget = 1000*0.25*1*0.4 = 100
    expect(base).toBe(100);
    const haircut = computeActiveSizingUsd(
      sizingArgs({ shGuard: guard({ isMidHorizon: true, edgeMultiplier: 0.5 }) }),
    ) as number;
    expect(haircut).toBe(50);
    // Each individual flag must trigger the haircut (the old two-flag check skipped mid).
    for (const flags of [
      { isShortHorizon: true },
      { isMidHorizon: true },
      { isLongHorizon: true },
    ]) {
      const sized = computeActiveSizingUsd(
        sizingArgs({ shGuard: guard({ ...flags, edgeMultiplier: 0.5 }) }),
      ) as number;
      expect(sized).toBe(50);
    }
    // No flag fired + multiplier != 1 must be a no-op (multiplier is 1 when inert).
    expect(
      computeActiveSizingUsd(sizingArgs({ shGuard: guard({ edgeMultiplier: 0.5 }) })),
    ).toBe(100);
  });

  it('AS8: shGuard.maxStakeUsd hard-caps the stake (PM-03 short-horizon cap)', () => {
    const sized = computeActiveSizingUsd(
      sizingArgs({
        shGuard: guard({ isShortHorizon: true, edgeMultiplier: 0.5, maxStakeUsd: 25 }),
      }),
    ) as number;
    expect(sized).toBe(25);
  });

  it('AS9: stake is always clamped into [minTradeUsd, min(maxTradeUsd, maxStakeUsd)]', () => {
    // Tiny edge -> rawTarget below minTradeUsd -> floored at min.
    const floored = computeActiveSizingUsd(
      sizingArgs({ pWin: 0.51, entryPrice: 0.5, bankrollUsd: 10 }),
    ) as number;
    expect(floored).toBe(10);
    // Huge edge -> rawTarget above maxTradeUsd -> capped at max.
    const capped = computeActiveSizingUsd(
      sizingArgs({ pWin: 0.99, entryPrice: 0.5, bankrollUsd: 1_000_000 }),
    ) as number;
    expect(capped).toBe(1000);
    // clamp() is max-dominant when min > max (documented production assumption violated):
    // the result must never exceed the cap.
    const inverted = computeActiveSizingUsd(
      sizingArgs({ minTradeUsd: 100, maxTradeUsd: 50 }),
    ) as number;
    expect(inverted).toBe(50);
  });

  it('AS10: 0.25-quadrant bankroll scaling — rawTarget = bankroll * 0.25 * banditMult * kelly', () => {
    // kelly = 0.4; bankroll 2000, mult 2 -> 2000*0.25*2*0.4 = 400
    expect(
      computeActiveSizingUsd(sizingArgs({ bankrollUsd: 2000, banditMult: 2 })),
    ).toBe(400);
    // banditMult 0.5 -> 1000*0.25*0.5*0.4 = 50
    expect(computeActiveSizingUsd(sizingArgs({ banditMult: 0.5 }))).toBe(50);
  });

  it('AS11: output is always round2-quantised (2-decimal cents granularity)', () => {
    // kelly = (0.63-0.5)/0.5 = 0.26; rawTarget = 1000*0.25*1*0.26 = 65 exactly.
    // Use an awkward bankroll so rawTarget has sub-cent digits: 333.33*0.25*0.26 = 21.666...
    const sized = computeActiveSizingUsd(
      sizingArgs({ pWin: 0.63, bankrollUsd: 333.33 }),
    ) as number;
    expect(sized).toBe(21.67);
    expect(Number.isInteger(sized * 100)).toBe(true);
  });

  it('AS12: any positive finite Kelly yields a finite, non-null stake (no silent null)', () => {
    const sized = computeActiveSizingUsd(sizingArgs({ pWin: 0.55, entryPrice: 0.54 }));
    expect(sized).not.toBeNull();
    expect(Number.isFinite(sized as number)).toBe(true);
    expect(sized as number).toBeGreaterThanOrEqual(10); // minTradeUsd floor
  });

  it('AS13: FAIL-CLOSED — NaN clamp bounds (min/max/maxStakeUsd) -> null, never NaN stake', () => {
    // Reviewer M-1: a finite rawTarget must not leak NaN through the clamp bounds.
    expect(computeActiveSizingUsd(sizingArgs({ minTradeUsd: NaN }))).toBeNull();
    expect(computeActiveSizingUsd(sizingArgs({ maxTradeUsd: NaN }))).toBeNull();
    expect(
      computeActiveSizingUsd(sizingArgs({ shGuard: guard({ maxStakeUsd: NaN }) })),
    ).toBeNull();
    // maxStakeUsd = Infinity is the legitimate "no cap" default and must still size.
    expect(computeActiveSizingUsd(sizingArgs({ bankrollUsd: 1000 }))).toBe(100);
  });
});