/**
 * h3-maker-tca-toxicity.test.ts — Deterministic regression tests for H3-MAKER-SHADOW-03.
 *
 * Locks the 1.0x/1.5x/2.0x cost-shock TCA ladder and the VPIN/OBI toxicity haircut
 * against the frozen OOS contract (`scripts/multi-asset-oos-benchmark.mjs`,
 * h3-maker-oos-v1). Frozen scenarios AND the baseline evaluator are IMPORTED from
 * the benchmark script (not hand-copied), so drift is impossible:
 *  - per-rung netBps must equal `baselineEvaluateH3Maker(sc, mult).netBps` bit-for-bit
 *    (the TCA module delegates to `evaluateH3MakerOpportunity`, so parity is direct);
 *  - entered scenarios must keep net > 0 at the 2.0x tail shock (frozen G6 invariant);
 *  - rejected scenarios contribute 0 net at every rung (fail-closed, no phantom edge);
 *  - toxicity haircut: fail-closed on non-finite input, saturates at TOXICITY_MAX,
 *    clamped to [0, MAX_TOXICITY_HAIRCUT_BPS], monotone in toxicity;
 *  - `liveOrderAuthority === false` on EVERY result (shadow-only invariant).
 * 100% pure/deterministic (no clock, no I/O, no RNG).
 */

import { describe, expect, it } from 'vitest';
import {
  FROZEN_H3_MAKER_SCENARIOS,
  baselineEvaluateH3Maker,
} from '../../../../scripts/multi-asset-oos-benchmark.mjs';
import {
  H3_COST_SHOCK_MULTIPLIERS,
  MAX_TOXICITY_HAIRCUT_BPS,
  MIN_VPIN_BUCKETS,
  computeMakerToxicityHaircut,
  evaluateH3MakerCostShock,
  type MakerToxicityInput,
} from '../h3-maker-tca-toxicity';
import {
  TOXICITY_MAX,
  evaluateH3MakerOpportunity,
  type H3MakerScenario,
} from '../h3-maker-shadow-engine';

const FROZEN = FROZEN_H3_MAKER_SCENARIOS as ReadonlyArray<
  H3MakerScenario & { id: string; expectTrade: boolean }
>;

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

describe('evaluateH3MakerCostShock — frozen 1.0x/1.5x/2.0x TCA ladder (H3-MAKER-SHADOW-03)', () => {
  it('matches the imported frozen baseline netBps bit-for-bit at every rung', () => {
    const report = evaluateH3MakerCostShock(FROZEN.map((s) => ({ ...s })));
    expect(report.liveOrderAuthority).toBe(false);
    expect(report.scenarioCount).toBe(FROZEN.length);
    FROZEN.forEach((sc, idx) => {
      const row = report.scenarios[idx]; // index pairing: robust to duplicate ids
      expect(row.id, sc.id).toBe(sc.id);
      const base1 = baselineEvaluateH3Maker({ ...sc }, 1.0);
      for (const [i, mult] of H3_COST_SHOCK_MULTIPLIERS.entries()) {
        const rung = [row.net1xBps, row.net1_5xBps, row.net2xBps][i];
        // Frozen benchmark convention: entry decided at 1.0x; entered scenarios
        // report raw economics at EVERY rung (negative stress nets visible),
        // rejected scenarios contribute 0 everywhere (no phantom edge).
        const expected = base1.enter ? baselineEvaluateH3Maker({ ...sc }, mult).netBps : 0;
        expect(rung, `${sc.id}@${mult}x`).toBe(expected);
      }
      expect(row.enter, sc.id).toBe(sc.expectTrade);
    });
  });

  it('shows true negative economics for a scenario that enters at 1.0x but dies at 2.0x', () => {
    // Thin carry: gross = 3650*1/365 = 10 bps; cost1x = 2 + 0.45*6 + 3.5 = 8.2;
    // cost2x = 16.4 -> true 2.0x net = -6.4 bps (must NOT be masked to 0).
    const thin = { ...scenario({ id: 'thin-carry' }), annualizedSpreadBps: 3650, holdDays: 1 };
    const report = evaluateH3MakerCostShock([thin]);
    const row = report.scenarios[0];
    expect(row.enter).toBe(true);
    expect(row.net1xBps).toBe(1.8);
    expect(row.net2xBps).toBe(-6.4);
    expect(row.shockDecayBps).toBe(8.2);
    expect(row.survivesShock2x).toBe(false);
    expect(report.allSurviveShock2x).toBe(false);
    expect(report.totalNet2xBps).toBe(-6.4);
  });

  it('keeps every entered scenario net-positive at the 2.0x tail shock (frozen G6)', () => {
    const report = evaluateH3MakerCostShock(FROZEN.map((s) => ({ ...s })));
    expect(report.allSurviveShock2x).toBe(true);
    for (const row of report.scenarios) {
      if (row.enter) {
        expect(row.net2xBps, row.id).toBeGreaterThan(0);
        expect(row.survivesShock2x, row.id).toBe(true);
      } else {
        expect(row.survivesShock2x, row.id).toBe(false);
        expect(row.shockDecayBps, row.id).toBe(0);
      }
    }
  });

  it('reports monotone non-increasing nets down the shock ladder for entered scenarios', () => {
    const report = evaluateH3MakerCostShock(FROZEN.map((s) => ({ ...s })));
    for (const row of report.scenarios.filter((r) => r.enter)) {
      expect(row.net1xBps, row.id).toBeGreaterThanOrEqual(row.net1_5xBps);
      expect(row.net1_5xBps, row.id).toBeGreaterThanOrEqual(row.net2xBps);
      expect(row.shockDecayBps, row.id).toBeGreaterThanOrEqual(0);
    }
  });

  it('aggregates totals over entered scenarios only and computes survivalRate', () => {
    const report = evaluateH3MakerCostShock(FROZEN.map((s) => ({ ...s })));
    const entered = FROZEN.filter((s) => s.expectTrade);
    // Benchmark convention: sum raw rung economics over 1.0x-entered scenarios.
    const sum = (mult: 1 | 1.5 | 2) =>
      Number(
        entered
          .reduce((a, sc) => a + baselineEvaluateH3Maker({ ...sc }, mult).netBps, 0)
          .toFixed(2),
      );
    expect(report.enteredCount).toBe(entered.length);
    expect(report.totalNet1xBps).toBe(sum(1));
    expect(report.totalNet1_5xBps).toBe(sum(1.5));
    expect(report.totalNet2xBps).toBe(sum(2));
    expect(report.survivalRate).toBe(Number((entered.length / FROZEN.length).toFixed(4)));
  });

  it('never reports allSurviveShock2x vacuously true on an empty/zero-entered set', () => {
    for (const input of [null, undefined, []]) {
      expect(evaluateH3MakerCostShock(input).allSurviveShock2x).toBe(false);
    }
    // Set with scenarios but none entering: still false (zero evidence).
    const allRejected = evaluateH3MakerCostShock([
      { ...scenario(), venueLong: 'hyperliquid', venueShort: 'hyperliquid' },
      { ...scenario(), annualizedSpreadBps: 100 },
    ]);
    expect(allRejected.enteredCount).toBe(0);
    expect(allRejected.allSurviveShock2x).toBe(false);
  });

  it('is fail-closed on null/empty/garbage input (no throw, no phantom edge)', () => {
    for (const input of [null, undefined, []]) {
      const report = evaluateH3MakerCostShock(input);
      expect(report.scenarioCount).toBe(0);
      expect(report.enteredCount).toBe(0);
      expect(report.totalNet1xBps).toBe(0);
      expect(report.totalNet2xBps).toBe(0);
      expect(report.survivalRate).toBeNull();
      expect(report.liveOrderAuthority).toBe(false);
    }
    // Garbage rows coerce to rejected (non-finite spread -> below floor), never thrown.
    const report = evaluateH3MakerCostShock([
      { ...scenario(), annualizedSpreadBps: Number.NaN },
      null as unknown as H3MakerScenario,
    ]);
    expect(report.scenarioCount).toBe(2);
    expect(report.enteredCount).toBe(0);
    expect(report.totalNet2xBps).toBe(0);
  });

  it('is deterministic: identical inputs yield identical reports', () => {
    const a = evaluateH3MakerCostShock(FROZEN.map((s) => ({ ...s })));
    const b = evaluateH3MakerCostShock(FROZEN.map((s) => ({ ...s })));
    expect(a).toEqual(b);
  });

  it('delegates to evaluateH3MakerOpportunity (single source of frozen economics)', () => {
    const sc = scenario();
    const report = evaluateH3MakerCostShock([sc]);
    const direct1 = evaluateH3MakerOpportunity(sc, 1.0);
    expect(report.scenarios[0].enter).toBe(direct1.enter);
    if (direct1.enter) {
      // Entered: 1.0x rung is bit-identical to the engine's netBps.
      expect(report.scenarios[0].net1xBps).toBe(direct1.netBps);
    } else {
      expect(report.scenarios[0].net1xBps).toBe(0);
    }
  });
});

describe('computeMakerToxicityHaircut — VPIN/OBI toxicity filter (H3-MAKER-SHADOW-03)', () => {
  const calmBuckets = [0.1, 0.12, 0.11, 0.09, 0.1, 0.11, 0.1];
  const toxicBuckets = [0.1, 0.12, 0.11, 0.3, 0.95, 0.98, 0.99];

  it('returns zero haircut and z=0 for calm, balanced book (fail-closed baseline)', () => {
    const r = computeMakerToxicityHaircut({ vpinBuckets: calmBuckets, orderBookImbalance: 0 });
    expect(r.liveOrderAuthority).toBe(false);
    expect(r.isToxic).toBe(false);
    expect(r.vpin).toBeGreaterThan(0);
    // Latest bucket sits below the rolling mean (calm drift), so z is slightly
    // negative; the haircut only charges max(z, 0), hence exactly 0 bps.
    expect(r.toxicityZ).toBeLessThan(0);
    expect(r.haircutBps).toBe(0);
  });

  it('charges a positive haircut when VPIN spikes above its rolling baseline', () => {
    const r = computeMakerToxicityHaircut({ vpinBuckets: toxicBuckets, orderBookImbalance: 0 });
    expect(r.isToxic).toBe(false);
    expect(r.toxicityZ).toBeGreaterThan(1);
    expect(r.haircutBps).toBeGreaterThan(0);
    expect(r.haircutBps).toBeLessThanOrEqual(MAX_TOXICITY_HAIRCUT_BPS);
  });

  it('saturates to the hard cap and flags isToxic at toxicityScore >= TOXICITY_MAX', () => {
    const r = computeMakerToxicityHaircut({
      vpinBuckets: calmBuckets,
      orderBookImbalance: 0,
      toxicityScore: TOXICITY_MAX,
    });
    expect(r.isToxic).toBe(true);
    expect(r.haircutBps).toBe(MAX_TOXICITY_HAIRCUT_BPS);
    // Strictly below the threshold never saturates via score alone.
    const below = computeMakerToxicityHaircut({
      vpinBuckets: calmBuckets,
      orderBookImbalance: 0,
      toxicityScore: TOXICITY_MAX - 0.01,
    });
    expect(below.isToxic).toBe(false);
    expect(below.haircutBps).toBe(0);
  });

  it('OBI-only imbalance charges a haircut proportional to |OBI|', () => {
    const half = computeMakerToxicityHaircut({ vpinBuckets: calmBuckets, orderBookImbalance: 0.5 });
    const full = computeMakerToxicityHaircut({ vpinBuckets: calmBuckets, orderBookImbalance: 1 });
    expect(half.haircutBps).toBeCloseTo(MAX_TOXICITY_HAIRCUT_BPS * 0.25, 2);
    expect(full.haircutBps).toBeCloseTo(MAX_TOXICITY_HAIRCUT_BPS * 0.5, 2);
    // Sign of OBI is irrelevant: adverse selection is two-sided.
    const neg = computeMakerToxicityHaircut({ vpinBuckets: calmBuckets, orderBookImbalance: -1 });
    expect(neg.haircutBps).toBe(full.haircutBps);
  });

  it('is fail-closed on null/garbage/non-finite input (never fabricated)', () => {
    for (const input of [null, undefined, {} as MakerToxicityInput]) {
      const r = computeMakerToxicityHaircut(input);
      expect(r.haircutBps).toBe(0);
      expect(r.vpin).toBe(0);
      expect(r.toxicityZ).toBe(0);
      expect(r.isToxic).toBe(false);
      expect(r.liveOrderAuthority).toBe(false);
    }
    const nan = computeMakerToxicityHaircut({
      vpinBuckets: [Number.NaN, 0.1, Number.POSITIVE_INFINITY, 0.2],
      orderBookImbalance: Number.NaN,
    });
    // Non-finite buckets dropped; 2 finite < MIN_VPIN_BUCKETS -> z=0, OBI NaN -> 0.
    expect(nan.vpin).toBeCloseTo(0.15, 4);
    expect(nan.toxicityZ).toBe(0);
    expect(nan.haircutBps).toBe(0);
  });

  it('needs MIN_VPIN_BUCKETS history before claiming any z-score', () => {
    const few = computeMakerToxicityHaircut({
      vpinBuckets: [0.9, 0.95, 0.99],
      orderBookImbalance: 0,
    });
    expect(few.toxicityZ).toBe(0);
    expect(few.haircutBps).toBe(0);
    const enough = computeMakerToxicityHaircut({
      vpinBuckets: [0.1, 0.1, 0.1, 0.1, 0.95],
      orderBookImbalance: 0,
    });
    expect(enough.toxicityZ).toBeGreaterThan(0);
    expect(enough.haircutBps).toBeGreaterThan(0);
  });

  it('clamps OBI outside [-1, 1] and never returns a negative haircut', () => {
    const over = computeMakerToxicityHaircut({ vpinBuckets: calmBuckets, orderBookImbalance: 42 });
    expect(over.haircutBps).toBeCloseTo(MAX_TOXICITY_HAIRCUT_BPS * 0.5, 2);
    const zeroVol = computeMakerToxicityHaircut({ vpinBuckets: [0, 0, 0, 0, 0], orderBookImbalance: 0 });
    expect(zeroVol.haircutBps).toBe(0);
    expect(zeroVol.vpin).toBe(0);
  });

  it('is monotone: more toxic input never yields a smaller haircut', () => {
    const low = computeMakerToxicityHaircut({ vpinBuckets: calmBuckets, orderBookImbalance: 0.2 });
    const mid = computeMakerToxicityHaircut({ vpinBuckets: toxicBuckets, orderBookImbalance: 0.2 });
    const high = computeMakerToxicityHaircut({
      vpinBuckets: toxicBuckets,
      orderBookImbalance: 0.8,
      toxicityScore: 0.69,
    });
    expect(low.haircutBps).toBeLessThanOrEqual(mid.haircutBps);
    expect(mid.haircutBps).toBeLessThanOrEqual(high.haircutBps);
    expect(high.haircutBps).toBeLessThanOrEqual(MAX_TOXICITY_HAIRCUT_BPS);
  });

  it('is deterministic: identical inputs yield identical verdicts', () => {
    const input: MakerToxicityInput = { vpinBuckets: toxicBuckets, orderBookImbalance: 0.3 };
    expect(computeMakerToxicityHaircut(input)).toEqual(computeMakerToxicityHaircut({ ...input }));
  });
});