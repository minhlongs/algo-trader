/**
 * poly-brier-calibration.test.ts — ALPHA-07 Brier Calibration Curve & Murphy Decomposer tests.
 * Verifies: perfect-forecast identity, EXACT Murphy identity under varying
 * within-bin predictions, decimal bin-edge placement, identical-subset skill
 * scoring, zero-fabrication skip accounting, determinism, fail-fast guards.
 */
import { describe, expect, it } from 'vitest';
import {
  POLYKIT_BRIER_GATE,
  computeBrierCalibration,
  decomposeBrierScore,
  type BrierObservation,
} from '../poly-brier-calibration';

/** Build a deterministic observation set by repeating (prob, outcome) pairs. */
function obs(spec: ReadonlyArray<readonly [number, 0 | 1]>, repeat = 1): BrierObservation[] {
  const out: BrierObservation[] = [];
  for (let i = 0; i < repeat; i++) {
    for (const [prob, outcome] of spec) out.push({ prob, outcome });
  }
  return out;
}

describe('ALPHA-07 Brier calibration curve', () => {
  it('scores a perfect forecaster at Brier 0 and passes the quant gate', () => {
    // Exact 0/1 predictions are unscorable by contract (prob is exclusive),
    // so a "perfect" forecaster is tested at the extreme-but-legal edges.
    const r = computeBrierCalibration([
      { prob: 0.999999, outcome: 1 },
      { prob: 0.000001, outcome: 0 },
    ]);
    expect(r.scored).toBe(2);
    expect(r.skipped).toBe(0);
    expect(r.brier).toBeCloseTo(0, 6);
    expect(r.passesQuantGate).toBe(true);
    // Perfect separation: each bin's observed rate matches its prediction to
    // within the residual of the 1e-6 edge probes (r6 rounding floor).
    for (const b of r.bins) expect(Math.abs(b.gap)).toBeLessThanOrEqual(1e-6);
  });

  it('returns nulls and an empty curve for an empty or fully-unscorable input', () => {
    const empty = computeBrierCalibration([]);
    expect(empty).toMatchObject({
      scored: 0, skipped: 0, brier: null, baseRate: null,
      climatologyBrier: null, marketBrier: null, marketScored: 0,
      marketSkipped: 0, decomposition: null, bins: [],
    });
    expect(empty.passesQuantGate).toBe(false);

    const junk = computeBrierCalibration([
      { prob: 0, outcome: 1 }, { prob: 1, outcome: 0 },
      { prob: Number.NaN, outcome: 1 }, { prob: 0.5, outcome: 2 as 0 | 1 },
    ]);
    expect(junk.scored).toBe(0);
    // Zero-fabrication: rejected rows are counted, never silently dropped.
    expect(junk.skipped).toBe(4);
    expect(junk.bins).toEqual([]);
  });

  it('counts skipped rows separately from scored rows', () => {
    const r = computeBrierCalibration([
      { prob: 0.7, outcome: 1 },
      { prob: 1.5, outcome: 1 },
      { prob: -0.2, outcome: 0 },
    ]);
    expect(r.scored).toBe(1);
    expect(r.skipped).toBe(2);
    expect(r.brier).toBeCloseTo(0.09, 6);
  });

  it('bins observations into deciles with correct edges and observed rates', () => {
    // 30 obs: 10 in each of three deciles, all resolving YES.
    const r = computeBrierCalibration(obs([[0.05, 1], [0.15, 1], [0.25, 1]], 10));
    expect(r.bins).toHaveLength(3);
    expect(r.bins[0]).toMatchObject({ lo: 0, hi: 0.1, count: 10, avgPredicted: 0.05, observedRate: 1 });
    expect(r.bins[1]).toMatchObject({ lo: 0.1, hi: 0.2, count: 10, avgPredicted: 0.15, observedRate: 1 });
    expect(r.bins[2]).toMatchObject({ lo: 0.2, hi: 0.3, count: 10, avgPredicted: 0.25, observedRate: 1 });
    // Under-confidence (predicting 0.05 where YES always happens) is a NEGATIVE gap.
    expect(r.bins[0]!.gap).toBeCloseTo(-0.95, 6);
    // Empty deciles are omitted rather than padded with fake zeros.
    expect(r.bins.some((b) => b.count === 0)).toBe(false);
  });

  it('places prob exactly on a decimal bin edge in the upper bin (no float off-by-one)', () => {
    // 0.3 / 0.1 === 2.9999999999999996 in IEEE-754, so a divide-and-floor
    // implementation misfiles tick-exact Polymarket prices into the wrong bin.
    const r = computeBrierCalibration([
      { prob: 0.3, outcome: 1 }, { prob: 0.6, outcome: 1 }, { prob: 0.7, outcome: 1 },
    ]);
    expect(r.bins).toHaveLength(3);
    expect(r.bins[0]).toMatchObject({ lo: 0.3, hi: 0.4, count: 1 });
    expect(r.bins[1]).toMatchObject({ lo: 0.6, hi: 0.7, count: 1 });
    expect(r.bins[2]).toMatchObject({ lo: 0.7, hi: 0.8, count: 1 });
  });

  it('places prob just below 1.0 in the top decile (no off-by-one drop)', () => {
    const r = computeBrierCalibration([{ prob: 0.999999, outcome: 1 }]);
    expect(r.bins).toHaveLength(1);
    expect(r.bins[0]!.lo).toBeCloseTo(0.9, 6);
    expect(r.bins[0]!.hi).toBe(1);
  });

  it('honours a custom binCount and rejects invalid ones', () => {
    const r = computeBrierCalibration(obs([[0.45, 1], [0.55, 0]], 20), 2);
    expect(r.bins).toHaveLength(2);
    expect(r.bins[0]).toMatchObject({ lo: 0, hi: 0.5, count: 20 });
    expect(r.bins[1]).toMatchObject({ lo: 0.5, hi: 1, count: 20 });
    expect(() => computeBrierCalibration([], 0)).toThrow(/binCount/);
    expect(() => computeBrierCalibration([], 2.5)).toThrow(/binCount/);
    expect(() => computeBrierCalibration(null as unknown as BrierObservation[])).toThrow(/array/);
  });
});

describe('ALPHA-07 Murphy reliability/resolution/uncertainty decomposition', () => {
  it('satisfies BS = RELIABILITY - RESOLUTION + UNCERTAINTY', () => {
    const rows = obs([[0.1, 0], [0.3, 0], [0.6, 1], [0.85, 1], [0.95, 1]], 12);
    const r = computeBrierCalibration(rows);
    const d = r.decomposition!;
    expect(d.reliability - d.resolution + d.uncertainty).toBeCloseTo(d.brier, 6);
    expect(d.brier).toBeCloseTo(r.brier!, 6);
  });

  it('keeps the Murphy identity exact when predictions VARY inside a decile', () => {
    // The bug this guards: decile-binned decomposition leaks a within-bin
    // variance term into RELIABILITY, so a high-conviction forecaster gets
    // charged phantom miscalibration. Value-binning must keep the identity exact.
    const rows: BrierObservation[] = [];
    for (const base of [0.25, 0.35, 0.45, 0.55, 0.65, 0.75]) {
      // 40 distinct predictions spread across ONE decile [0.2, 0.3) .. etc.
      for (let k = 0; k < 40; k++) {
        const prob = base + k * 0.001;
        rows.push({ prob, outcome: prob < base + 0.02 ? 1 : 0 });
      }
    }
    const r = computeBrierCalibration(rows);
    const d = r.decomposition!;
    // Multiple distinct values share deciles here — the identity must still hold.
    expect(r.bins.length).toBeLessThan(r.scored);
    expect(d.reliability - d.resolution + d.uncertainty).toBeCloseTo(d.brier, 6);
    expect(d.brier).toBeCloseTo(r.brier!, 6);
  });

  it('gives near-zero reliability for a well-calibrated forecaster', () => {
    // Each decile's mean prediction equals its observed rate exactly.
    const rows: BrierObservation[] = [];
    for (let d = 0; d < 10; d++) {
      const mid = d / 10 + 0.05;
      const wins = d; // d of 10 resolve YES -> observed rate == mid
      for (let i = 0; i < 10; i++) rows.push({ prob: mid, outcome: i < wins ? 1 : 0 });
    }
    const d = computeBrierCalibration(rows).decomposition!;
    // Reliability is exactly 0 only in the limit; a calibrated curve is ~2.5e-3.
    expect(d.reliability).toBeLessThan(0.005);
    expect(d.resolution).toBeGreaterThan(0);
  });

  it('charges maximum reliability when predictions are inverted', () => {
    // Always says 0.9 but always resolves NO -> pure miscalibration, zero resolution.
    const d = decomposeBrierScore(obs([[0.9, 0]], 20))!;
    expect(d.reliability).toBeCloseTo(0.81, 6);
    expect(d.resolution).toBeCloseTo(0, 6);
    expect(d.uncertainty).toBeCloseTo(0, 6);
    expect(d.brier).toBeCloseTo(0.81, 6);
  });

  it('reports climatology uncertainty as baseRate * (1 - baseRate)', () => {
    // 30% YES base rate -> uncertainty 0.21.
    const rows = obs([[0.5, 1]], 3).concat(obs([[0.5, 0]], 7));
    const r = computeBrierCalibration(rows);
    expect(r.baseRate).toBeCloseTo(0.3, 6);
    expect(r.climatologyBrier).toBeCloseTo(0.21, 6);
    expect(r.decomposition!.uncertainty).toBeCloseTo(0.21, 6);
  });

  it('returns null from decomposeBrierScore when nothing is scorable', () => {
    expect(decomposeBrierScore([])).toBeNull();
    expect(decomposeBrierScore([{ prob: 0, outcome: 1 }, { prob: 1, outcome: 0 }])).toBeNull();
    expect(decomposeBrierScore(null as unknown as BrierObservation[])).toBeNull();
  });

  it('computes skill score against the market reference and nulls it when absent', () => {
    const withMarket = computeBrierCalibration([
      { prob: 0.7, outcome: 1, marketProb: 0.5 },
      { prob: 0.7, outcome: 1, marketProb: 0.5 },
    ]);
    expect(withMarket.marketBrier).toBeCloseTo(0.25, 6);
    // Agent Brier 0.09 vs market 0.25 -> skill 0.64.
    expect(withMarket.decomposition!.skillScore).toBeCloseTo(1 - 0.09 / 0.25, 6);

    const noMarket = computeBrierCalibration([{ prob: 0.7, outcome: 1 }]);
    expect(noMarket.marketBrier).toBeNull();
    expect(noMarket.decomposition!.skillScore).toBeNull();

    // Invalid market probs are ignored, never coerced into the reference.
    const badMarket = computeBrierCalibration([
      { prob: 0.7, outcome: 1, marketProb: 0 },
      { prob: 0.7, outcome: 1, marketProb: Number.NaN },
    ]);
    expect(badMarket.marketBrier).toBeNull();
  });

  it('compares agent and market on the identical subset under partial coverage', () => {
    // Only 1 of 3 rows carries a market reference. Scoring agent-Brier over all
    // 3 rows against market-Brier over 1 would fabricate a mismatched skill.
    const r = computeBrierCalibration([
      { prob: 0.9, outcome: 1, marketProb: 0.5 }, // covered: agent 0.01, mkt 0.25
      { prob: 0.9, outcome: 0 },                  // uncovered
      { prob: 0.9, outcome: 0 },                  // uncovered
    ]);
    expect(r.scored).toBe(3);
    expect(r.marketScored).toBe(1);
    expect(r.marketSkipped).toBe(2);
    expect(r.marketBrier).toBeCloseTo(0.25, 6);
    // Numerator is the covered-subset agent Brier (0.01), NOT the full-set 0.6067.
    expect(r.decomposition!.subsetBrier).toBeCloseTo(0.01, 6);
    expect(r.decomposition!.skillScore).toBeCloseTo(1 - 0.01 / 0.25, 6);
    // Full-set Brier is still reported separately for the quant gate.
    expect(r.brier).toBeCloseTo(0.543333, 6);
  });

  it('computes the skill ratio from unrounded means, not the reporting grid', () => {
    // Both Briers sit at the ~1e-6 scale, so rounding each to the 6-decimal grid
    // first would collapse a real -40% skill gap to exactly 0. The ratio must be
    // taken over the raw means.
    const r = computeBrierCalibration(
      Array.from({ length: 10 }, () => ({
        prob: 0.9988167840433801, outcome: 1 as const, marketProb: 0.999,
      })),
    );
    // Both published Briers round onto the SAME 1e-6 grid line, so a consumer
    // reading only those fields sees "agent == market" — the raw ratio is what
    // preserves the real -40% gap.
    expect(r.marketBrier).toBe(1e-6);
    expect(r.decomposition!.subsetBrier).toBe(1e-6);
    expect(r.decomposition!.skillScore).toBeCloseTo(-0.4, 6);
  });

  it('nulls skillScore when the market Brier rounds to zero (no headroom to beat)', () => {
    const tiny = computeBrierCalibration(
      Array.from({ length: 5 }, () => ({
        prob: 0.5, outcome: 1 as const, marketProb: 0.9999999,
      })),
    );
    expect(tiny.marketBrier).toBe(0); // (1e-7)^2 = 1e-14 rounds onto the 0 grid line
    expect(tiny.decomposition!.skillScore).toBeNull();

    // The discriminating band: marketProb 0.9995 is a LEGAL tick whose raw Brier
    // (2.5e-7) is far above 1e-9 but still rounds to 0. Guarding on the raw value
    // would publish skillScore -999999 beside a marketBrier of 0.
    const band = computeBrierCalibration([
      { prob: 0.5, outcome: 1, marketProb: 0.9995 },
    ]);
    expect(band.marketBrier).toBe(0);
    expect(band.decomposition!.skillScore).toBeNull();
    expect(band.decomposition!.subsetBrier).toBe(0.25);
  });
});

describe('ALPHA-07 quant gate + determinism', () => {
  it('flags a Brier above the PolyKit v4 0.18 gate', () => {
    const good = computeBrierCalibration(obs([[0.8, 1], [0.2, 0]], 20));
    expect(good.brier!).toBeLessThanOrEqual(POLYKIT_BRIER_GATE);
    expect(good.passesQuantGate).toBe(true);

    const bad = computeBrierCalibration(obs([[0.5, 1], [0.5, 0]], 20));
    expect(bad.brier).toBeCloseTo(0.25, 6);
    expect(bad.passesQuantGate).toBe(false);
  });

  it('gates on the reported Brier so the field and the flag cannot disagree', () => {
    // Discriminating input: raw mean is 0.4242646^2 = 0.18000045, which FAILS a
    // raw gate but rounds to 0.18 on the reporting grid, which PASSES. A raw-gate
    // implementation would report brier 0.18 alongside passesQuantGate false.
    const r = computeBrierCalibration([{ prob: 0.4242646, outcome: 0 }]);
    expect(r.brier).toBe(0.18);
    expect(r.passesQuantGate).toBe(true);
    expect(r.brier! <= POLYKIT_BRIER_GATE).toBe(r.passesQuantGate);
  });

  it('is deterministic and does not mutate its input', () => {
    const rows = obs([[0.15, 0], [0.45, 1], [0.75, 1], [0.9, 1]], 7);
    const frozen = JSON.parse(JSON.stringify(rows)) as BrierObservation[];
    const a = computeBrierCalibration(rows);
    const b = computeBrierCalibration(rows);
    expect(a).toEqual(b);
    expect(rows).toEqual(frozen);
    // Reordering input must not change the aggregate curve.
    expect(computeBrierCalibration([...rows].reverse())).toEqual(a);
  });
});