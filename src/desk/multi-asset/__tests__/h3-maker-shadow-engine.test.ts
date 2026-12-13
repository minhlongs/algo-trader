/**
 * h3-maker-shadow-engine.test.ts — Deterministic regression tests for H3-MAKER-SHADOW-02.
 *
 * Locks the Hyperliquid-vs-Binance maker cash-and-carry shadow economics against the
 * frozen OOS contract (`scripts/multi-asset-oos-benchmark.mjs`, h3-maker-oos-v1). The
 * frozen scenarios AND the baseline evaluator are IMPORTED from the benchmark script
 * (not hand-copied), so drift is impossible and parity is asserted directly:
 *  - `enter` must equal `baselineEvaluateH3Maker(sc).enter` for every frozen scenario;
 *  - `netBps` must equal the frozen `computeFrozenEconomics` net (subtract unrounded,
 *    round once — bit-parity, H1 regression lock);
 *  - hard gates (self-hedge, toxicity >= 0.7, spread < 800 bps floor) fail closed;
 *  - `liveOrderAuthority === false` on EVERY result (shadow-only invariant);
 *  - `simulateH3MakerCarry` EV = pFill*net + (1-pFill)*(-legMissPenalty).
 * 100% pure/deterministic (no clock, no I/O).
 */

import { describe, expect, it } from 'vitest';
import {
  FROZEN_H3_MAKER_SCENARIOS,
  baselineEvaluateH3Maker,
} from '../../../../scripts/multi-asset-oos-benchmark.mjs';
import {
  DEFAULT_P_FILL,
  H3_ENTRY_FLOOR_BPS,
  TOXICITY_MAX,
  evaluateH3MakerOpportunity,
  simulateH3MakerCarry,
  type H3MakerScenario,
} from '../h3-maker-shadow-engine';

const FROZEN = FROZEN_H3_MAKER_SCENARIOS as ReadonlyArray<H3MakerScenario & { id: string; expectTrade: boolean }>;

function scenario(overrides: Partial<H3MakerScenario> = {}): H3MakerScenario {
  return {
    symbol: 'BTC-PERP',
    venueLong: 'binance',
    venueShort: 'hyperliquid',
    annualizedSpreadBps: 1450,
    holdDays: 14,
    pFill: 0.55,
    makerFeeRoundTripBps: 2.0,
    legMissPenaltyBps: 6.0,
    adverseSelectionBps: 3.5,
    toxicityScore: 0.15,
    ...overrides,
  };
}

describe('evaluateH3MakerOpportunity — frozen OOS parity (H3-MAKER-SHADOW-02)', () => {
  it('matches the imported frozen baseline enter/expectTrade for every scenario at 1.0x', () => {
    for (const sc of FROZEN) {
      const r = evaluateH3MakerOpportunity({ ...sc }, 1.0);
      const base = baselineEvaluateH3Maker({ ...sc }, 1.0);
      expect(r.enter, sc.id).toBe(base.enter);
      expect(r.enter, sc.id).toBe(sc.expectTrade);
      expect(r.liveOrderAuthority, sc.id).toBe(false);
    }
  });

  it('matches the frozen computeFrozenEconomics netBps bit-for-bit (subtract unrounded, round once)', () => {
    for (const sc of FROZEN) {
      for (const mult of [1.0, 2.0]) {
        const r = evaluateH3MakerOpportunity({ ...sc }, mult);
        const base = baselineEvaluateH3Maker({ ...sc }, mult);
        expect(r.grossCarryBps, `${sc.id}@${mult}x`).toBe(base.grossCarryBps);
        expect(r.expectedCostBps, `${sc.id}@${mult}x`).toBe(base.expectedCostBps);
        expect(r.netBps, `${sc.id}@${mult}x`).toBe(base.netBps);
        if (base.enter) expect(r.netBps).toBeGreaterThan(0); // entered trades stay net-positive under 2x shock
        else expect(r.netBps).toBe(0); // fail-closed: no phantom edge on rejected trades
      }
    }
  });

  it('regression-locks the H1 rounding-order bug (SOL scenario: 30.03, not 30.02)', () => {
    // round2(round2(39.452054) - round2(9.425)) = 30.02 (WRONG); round2(39.452054 - 9.425) = 30.03 (frozen)
    const sol = FROZEN.find((s) => s.id === 'hl-sol-carry-moderate')!;
    expect(evaluateH3MakerOpportunity({ ...sol }, 1.0).netBps).toBe(30.03);
  });

  it('rejects the self-hedge scenario with SAME_VENUE even when spread is huge', () => {
    const r = evaluateH3MakerOpportunity({ ...FROZEN[4] });
    expect(r.enter).toBe(false);
    expect(r.rejectionReason).toBe('SAME_VENUE');
  });

  it('rejects the toxic delist-shock scenario with TOXIC', () => {
    const r = evaluateH3MakerOpportunity({ ...FROZEN[5] });
    expect(r.enter).toBe(false);
    expect(r.rejectionReason).toBe('TOXIC');
  });

  it('rejects sub-floor spread with BELOW_ENTRY_FLOOR at the 800 bps boundary', () => {
    const below = evaluateH3MakerOpportunity(scenario({ annualizedSpreadBps: H3_ENTRY_FLOOR_BPS - 1 }));
    expect(below.enter).toBe(false);
    expect(below.rejectionReason).toBe('BELOW_ENTRY_FLOOR');
    const atFloor = evaluateH3MakerOpportunity(scenario({ annualizedSpreadBps: H3_ENTRY_FLOOR_BPS }));
    expect(atFloor.enter).toBe(true); // floor is inclusive: >= 800 passes the gate
  });

  it('normalizes venue case/whitespace before the self-hedge check', () => {
    const r = evaluateH3MakerOpportunity(scenario({ venueLong: ' Hyperliquid ', venueShort: 'HYPERLIQUID' }));
    expect(r.enter).toBe(false);
    expect(r.rejectionReason).toBe('SAME_VENUE');
  });

  it('fails closed on malformed scenarios (null, NaN rates, missing venues)', () => {
    expect(evaluateH3MakerOpportunity(null).enter).toBe(false);
    expect(evaluateH3MakerOpportunity(null).rejectionReason).toBe('SAME_VENUE');
    const nan = evaluateH3MakerOpportunity(scenario({ annualizedSpreadBps: Number.NaN, pFill: Number.NaN }));
    expect(nan.enter).toBe(false);
    expect(nan.netBps).toBe(0);
    expect(nan.effectivePFill).toBe(DEFAULT_P_FILL); // NaN pFill falls back to 0.55, never 0
    const noVenue = evaluateH3MakerOpportunity(scenario({ venueShort: '  ' }));
    expect(noVenue.rejectionReason).toBe('SAME_VENUE');
  });

  it('rejects a positive-spread trade whose net is non-positive (NON_POSITIVE_NET)', () => {
    // spread above floor but costs dominate: 900 bps * 1 day ≈ 2.47 bps gross vs ~5.2 bps cost
    const r = evaluateH3MakerOpportunity(scenario({ annualizedSpreadBps: 900, holdDays: 1 }));
    expect(r.enter).toBe(false);
    expect(r.rejectionReason).toBe('NON_POSITIVE_NET');
    expect(r.netBps).toBe(0);
  });

  it('clamps pFill outside [0,1] and treats negative cost multipliers as 1.0', () => {
    const over = evaluateH3MakerOpportunity(scenario({ pFill: 1.7 }));
    expect(over.effectivePFill).toBe(1);
    const negMult = evaluateH3MakerOpportunity(scenario(), -3);
    const oneMult = evaluateH3MakerOpportunity(scenario(), 1.0);
    expect(negMult.expectedCostBps).toBe(oneMult.expectedCostBps);
  });

  it('is deterministic: identical inputs yield identical verdicts', () => {
    expect(evaluateH3MakerOpportunity(scenario())).toEqual(evaluateH3MakerOpportunity(scenario()));
  });
});

describe('simulateH3MakerCarry — maker fill lottery (H3-MAKER-SHADOW-02)', () => {
  it('computes expected value = pFill*net + (1-pFill)*(-legMissPenalty) on notional', () => {
    const ev = evaluateH3MakerOpportunity(scenario());
    expect(ev.enter).toBe(true);
    const sim = simulateH3MakerCarry(ev, 10_000, 1.0, 6.0);
    const expectedBps = 0.55 * ev.netBps + 0.45 * -6.0;
    expect(sim.enter).toBe(true);
    expect(sim.liveOrderAuthority).toBe(false);
    expect(sim.expectedValueBps).toBe(Number(expectedBps.toFixed(2)));
    expect(sim.filledPnlUsd).toBe(Number(((10_000 * ev.netBps) / 10_000).toFixed(2)));
    expect(sim.missedPnlUsd).toBe(Number(((10_000 * -6.0) / 10_000).toFixed(2)));
    expect(sim.expectedPnlUsd).toBe(Number(((10_000 * expectedBps) / 10_000).toFixed(2)));
  });

  it('scales the leg-miss penalty by the cost multiplier (2x shock)', () => {
    const ev = evaluateH3MakerOpportunity(scenario());
    const sim = simulateH3MakerCarry(ev, 5_000, 2.0, 6.0);
    expect(sim.missedPnlUsd).toBe(Number(((5_000 * -12.0) / 10_000).toFixed(2)));
  });

  it('clamps a negative leg-miss penalty to zero (never a profit leg)', () => {
    const ev = evaluateH3MakerOpportunity(scenario());
    const sim = simulateH3MakerCarry(ev, 1_000, 1.0, -8.0);
    expect(sim.missedPnlUsd).toBe(0);
    expect(sim.expectedValueBps).toBe(Number((0.55 * ev.netBps).toFixed(2)));
  });

  it('fails closed: rejects non-entered evaluations and invalid notionals', () => {
    const rejected = evaluateH3MakerOpportunity({ ...FROZEN[5] }); // toxic
    const sim = simulateH3MakerCarry(rejected, 10_000, 1.0, 14.0);
    expect(sim.enter).toBe(false);
    expect(sim.expectedPnlUsd).toBe(0);
    expect(sim.liveOrderAuthority).toBe(false);

    const ev = evaluateH3MakerOpportunity(scenario());
    expect(simulateH3MakerCarry(ev, 0).expectedPnlUsd).toBe(0);
    expect(simulateH3MakerCarry(ev, -100).expectedPnlUsd).toBe(0);
    expect(simulateH3MakerCarry(ev, Number.NaN).notionalUsd).toBe(0);
  });

  it('never grants live order authority in any simulation path', () => {
    const ev = evaluateH3MakerOpportunity(scenario());
    expect(simulateH3MakerCarry(ev, 1_000).liveOrderAuthority).toBe(false);
    expect(simulateH3MakerCarry(ev, 1_000, 1.0, 0).liveOrderAuthority).toBe(false);
    expect(TOXICITY_MAX).toBe(0.7);
  });
});