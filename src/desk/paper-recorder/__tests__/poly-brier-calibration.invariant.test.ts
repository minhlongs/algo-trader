/**
 * poly-brier-calibration.invariant.test.ts — Invariant & Property Tests for
 * Brier Calibration Curve & Murphy Decomposition (poly-brier-calibration.ts).
 *
 * EVERGREEN-INVARIANT-POLY-BRIER-CALIBRATION: Hunt implicit invariants & counterexamples.
 *
 * Locks down (see poly-brier-calibration.ts for code loci):
 *  I1  isScored: prob strictly exclusive (0, 1); outcome exactly 0|1 — no coercion
 *  I2  zero-fabrication: scored + skipped === input length, always
 *  I3  empty/unscorable input -> all-null result, passesQuantGate false
 *  I4  Murphy identity BS = RELIABILITY - RESOLUTION + UNCERTAINTY (r6-exact)
 *  I5  decomposition identity: reliability + uncertainty >= brier (Cauchy-Schwarz)
 *  I6  climatology is the minimizer: base-rate forecast Brier <= any scored Brier
 *  I7  skill score uses the IDENTICAL market-covered subset for both means
 *  I8  skillScore null on empty market subset, standalone decompose, or ~0 market Brier
 *  I9  skill ratio taken over RAW means (grid rounding must not collapse the gap)
 *  I10 display-curve conservation: bin counts/sums reconstruct the full scored set
 *  I11 curve bins: non-empty, ordered by lo, hi == lo + 1/binCount, no zero-count bins
 *  I12 bin edges: prob on a decimal edge lands in the UPPER bin (no float off-by-one)
 *  I13 passesQuantGate === (reported brier <= POLYKIT_BRIER_GATE) — field & flag agree
 *  I14 pure + deterministic: no mutation, order-invariant, repeat-stable
 *  I15 fail-fast: computeBrierCalibration throws on non-array / bad binCount;
 *      decomposeBrierScore nulls (never throws) on the same inputs
 *  I16 NaN/Infinity poison: rejected at every position (prob, outcome, marketProb)
 *  I17 r6 reporting grid: all published fields land on the 6-decimal grid, no -0
 */

import { describe, it, expect } from 'vitest';
import {
  BRIER_BIN_COUNT,
  POLYKIT_BRIER_GATE,
  computeBrierCalibration,
  decomposeBrierScore,
  type BrierObservation,
} from '../poly-brier-calibration';

const GRID = 1e-6;

/** Deterministic observation builder: repeat (prob, outcome) pairs. */
function obs(spec: ReadonlyArray<readonly [number, 0 | 1]>, repeat = 1): BrierObservation[] {
  const out: BrierObservation[] = [];
  for (let i = 0; i < repeat; i++) {
    for (const [prob, outcome] of spec) out.push({ prob, outcome });
  }
  return out;
}

/**
 * True when v sits on the 6-decimal reporting grid (and is not -0). The 1e-3
 * slack absorbs float representation error of v * 1e6 for large-magnitude
 * values; any genuinely unrounded field would be off-grid by far more.
 */
function onGrid(v: number): boolean {
  return Object.is(v, 0) || Math.abs(v * 1e6 - Math.round(v * 1e6)) < 1e-3;
}

describe('I1/I2/I16 — input admission: strict exclusivity, zero-fabrication, NaN poison', () => {
  it('rejects prob at the exclusive boundaries 0 and 1, and non-binary outcomes', () => {
    const r = computeBrierCalibration([
      { prob: 0, outcome: 1 },
      { prob: 1, outcome: 0 },
      { prob: 0.5, outcome: 2 as 0 | 1 },
      { prob: Number.NaN, outcome: 1 },
      { prob: 0.5, outcome: Number.NaN as 0 | 1 },
      { prob: 0.5, outcome: 0.5 as 0 | 1 },
      { prob: -0, outcome: 1 }, // -0 fails prob > 0
      { prob: 0.5, outcome: -1 as 0 | 1 },
    ]);
    expect(r.scored).toBe(0);
    // I2: every rejected row is COUNTED, never silently dropped or coerced.
    expect(r.scored + r.skipped).toBe(8);
    expect(r.skipped).toBe(8);
  });

  it('counts scored + skipped === input length for any mixed input', () => {
    const rows: BrierObservation[] = [
      { prob: 0.5, outcome: 1 },
      { prob: Infinity, outcome: 1 },
      { prob: 0.2, outcome: 0 },
      { prob: 1.2, outcome: 1 },
      { prob: -0.5, outcome: 0 },
    ];
    const r = computeBrierCalibration(rows);
    expect(r.scored).toBe(2);
    expect(r.skipped).toBe(3);
    expect(r.scored + r.skipped).toBe(rows.length);
  });

  it('rejects Infinity marketProb but never lets it poison the market mean', () => {
    const r = computeBrierCalibration([
      { prob: 0.7, outcome: 1, marketProb: 0.5 },
      { prob: 0.7, outcome: 1, marketProb: Infinity },
      { prob: 0.7, outcome: 1, marketProb: -Infinity },
      { prob: 0.7, outcome: 1, marketProb: Number.NaN },
      { prob: 0.7, outcome: 1, marketProb: 0 },
      { prob: 0.7, outcome: 1, marketProb: 1 },
    ]);
    expect(r.marketScored).toBe(1);
    expect(r.marketSkipped).toBe(5);
    // Market mean is over the single legal reference only: (0.5-1)^2 = 0.25.
    expect(r.marketBrier).toBeCloseTo(0.25, 6);
  });

  it('treats a missing marketProb as uncovered, never as 0 or 0.5', () => {
    const r = computeBrierCalibration([
      { prob: 0.7, outcome: 1 },
      { prob: 0.7, outcome: 1, marketProb: null },
      { prob: 0.7, outcome: 1, marketProb: undefined },
    ]);
    expect(r.marketScored).toBe(0);
    expect(r.marketBrier).toBeNull();
    expect(r.decomposition!.skillScore).toBeNull();
    // Full-set Brier is unaffected by the missing references.
    expect(r.brier).toBeCloseTo(0.09, 6);
  });
});

describe('I3/I15 — empty & malformed input contracts', () => {
  it('returns the all-null shape for empty input and never passes the gate', () => {
    const r = computeBrierCalibration([]);
    expect(r).toMatchObject({
      scored: 0, skipped: 0, brier: null, baseRate: null,
      climatologyBrier: null, marketBrier: null, marketScored: 0,
      marketSkipped: 0, decomposition: null, bins: [],
    });
    expect(r.passesQuantGate).toBe(false);
  });

  it('throws on non-array observations and non-positive-integer binCount', () => {
    expect(() => computeBrierCalibration(null as unknown as BrierObservation[])).toThrow(/array/);
    expect(() => computeBrierCalibration(undefined as unknown as BrierObservation[])).toThrow(/array/);
    expect(() => computeBrierCalibration({} as unknown as BrierObservation[])).toThrow(/array/);
    expect(() => computeBrierCalibration([], 0)).toThrow(/binCount/);
    expect(() => computeBrierCalibration([], -3)).toThrow(/binCount/);
    expect(() => computeBrierCalibration([], 2.5)).toThrow(/binCount/);
    expect(() => computeBrierCalibration([], Number.NaN)).toThrow(/binCount/);
    expect(() => computeBrierCalibration([], Infinity)).toThrow(/binCount/);
  });

  it('decomposeBrierScore nulls (never throws) on non-array or unscorable input', () => {
    expect(decomposeBrierScore(null as unknown as BrierObservation[])).toBeNull();
    expect(decomposeBrierScore(undefined as unknown as BrierObservation[])).toBeNull();
    expect(decomposeBrierScore([])).toBeNull();
    expect(decomposeBrierScore([{ prob: 0, outcome: 1 }, { prob: 1, outcome: 0 }])).toBeNull();
    expect(decomposeBrierScore([{ prob: Number.NaN, outcome: 1 }])).toBeNull();
  });
});

describe('I4/I5/I6 — Murphy decomposition invariants', () => {
  it('keeps BS = RELIABILITY - RESOLUTION + UNCERTAINTY exact on the r6 grid', () => {
    const cases: BrierObservation[][] = [
      obs([[0.1, 0], [0.3, 0], [0.6, 1], [0.85, 1], [0.95, 1]], 12),
      obs([[0.5, 1], [0.5, 0]], 40), // pure coin flip: reliability 0, resolution 0
      [{ prob: 0.02, outcome: 1 }, { prob: 0.98, outcome: 0 }], // inverted extremes
      obs([[0.1, 1], [0.9, 0]], 25),
    ];
    for (const rows of cases) {
      const d = decomposeBrierScore(rows)!;
      // Identity on the reporting grid (each term r6-rounded, so allow 1e-6 slack).
      expect(d.reliability - d.resolution + d.uncertainty).toBeCloseTo(d.brier, 6);
      // Cauchy-Schwarz: reliability + uncertainty >= brier always.
      expect(d.reliability + d.uncertainty).toBeGreaterThanOrEqual(d.brier - GRID);
      expect(d.reliability).toBeGreaterThanOrEqual(0);
      expect(d.resolution).toBeGreaterThanOrEqual(0);
      expect(d.uncertainty).toBeGreaterThanOrEqual(0);
    }
  });

  it('matches the standalone decomposition against the embedded one', () => {
    const rows = obs([[0.15, 0], [0.45, 1], [0.75, 1], [0.9, 1]], 7);
    const r = computeBrierCalibration(rows);
    const standalone = decomposeBrierScore(rows)!;
    expect(r.decomposition!.brier).toBe(standalone.brier);
    expect(r.decomposition!.reliability).toBe(standalone.reliability);
    expect(r.decomposition!.resolution).toBe(standalone.resolution);
    expect(r.decomposition!.uncertainty).toBe(standalone.uncertainty);
    // Embedded form additionally carries the market subset fields.
    expect(r.decomposition!.skillScore).toBeNull(); // no market refs in this set
    expect(standalone.skillScore).toBeNull();
    expect(standalone.subsetBrier).toBeNull();
  });

  it('never lets a constant (uninformative) forecast beat the climatology Brier', () => {
    // I6: base-rate * (1 - baseRate) is the minimum over constant forecasts,
    // so any scored set's Brier must be >= climatologyBrier when the forecaster
    // has no resolution... in general BS >= uncertainty - resolution, and for a
    // set whose predictions equal the base rate everywhere, BS === uncertainty.
    const rows = obs([[0.3, 1]], 3).concat(obs([[0.3, 0]], 7));
    const r = computeBrierCalibration(rows);
    expect(r.baseRate).toBeCloseTo(0.3, 6);
    expect(r.climatologyBrier).toBeCloseTo(0.21, 6);
    // Constant 0.3 forecaster: Brier equals climatology exactly, resolution 0.
    expect(r.brier).toBeCloseTo(0.21, 6);
    const d = r.decomposition!;
    expect(d.resolution).toBeCloseTo(0, 6);
    expect(d.reliability).toBeCloseTo(0, 6);
    expect(d.uncertainty).toBeCloseTo(r.climatologyBrier!, 6);
  });

  it('charges maximum reliability and zero resolution for fully inverted forecasts', () => {
    const d = decomposeBrierScore(obs([[0.9, 0]], 20))!;
    expect(d.reliability).toBeCloseTo(0.81, 6);
    expect(d.resolution).toBeCloseTo(0, 6);
    expect(d.uncertainty).toBeCloseTo(0, 6);
    expect(d.brier).toBeCloseTo(0.81, 6);
  });
});

describe('I7/I8/I9 — skill score: identical subset, null guards, raw ratio', () => {
  it('computes both means over the IDENTICAL market-covered subset', () => {
    const r = computeBrierCalibration([
      { prob: 0.9, outcome: 1, marketProb: 0.5 }, // covered
      { prob: 0.9, outcome: 0 },                  // uncovered
      { prob: 0.9, outcome: 0 },                  // uncovered
    ]);
    expect(r.marketScored).toBe(1);
    expect(r.marketSkipped).toBe(2);
    expect(r.marketBrier).toBeCloseTo(0.25, 6);
    // Numerator is the covered-subset agent Brier (0.01), NOT the full-set value.
    expect(r.decomposition!.subsetBrier).toBeCloseTo(0.01, 6);
    expect(r.decomposition!.skillScore).toBeCloseTo(1 - 0.01 / 0.25, 6);
    // Full-set Brier is still reported separately for the quant gate.
    expect(r.brier).toBeCloseTo(0.543333, 6);
  });

  it('nulls skillScore whenever the market subset is empty or the market Brier rounds to 0', () => {
    // Empty market subset.
    expect(computeBrierCalibration([{ prob: 0.7, outcome: 1 }]).decomposition!.skillScore).toBeNull();
    // Market Brier rounds onto the 0 grid line (raw 1e-14).
    const tiny = computeBrierCalibration(
      Array.from({ length: 5 }, () => ({ prob: 0.5, outcome: 1 as const, marketProb: 0.9999999 })),
    );
    expect(tiny.marketBrier).toBe(0);
    expect(tiny.decomposition!.skillScore).toBeNull();
    // Legal tick 0.9995: raw Brier 2.5e-7 publishes as 0 — guard on the GRID value.
    const band = computeBrierCalibration([{ prob: 0.5, outcome: 1, marketProb: 0.9995 }]);
    expect(band.marketBrier).toBe(0);
    expect(band.decomposition!.skillScore).toBeNull();
    expect(band.decomposition!.subsetBrier).toBe(0.25);
  });

  it('takes the skill ratio over RAW means so grid rounding cannot collapse the gap', () => {
    const r = computeBrierCalibration(
      Array.from({ length: 10 }, () => ({
        prob: 0.9988167840433801, outcome: 1 as const, marketProb: 0.999,
      })),
    );
    // Both published Briers land on the SAME 1e-6 grid line...
    expect(r.marketBrier).toBe(1e-6);
    expect(r.decomposition!.subsetBrier).toBe(1e-6);
    // ...but the raw ratio preserves the real -40% gap.
    expect(r.decomposition!.skillScore).toBeCloseTo(-0.4, 6);
  });

  it('keeps skillScore <= 1 and finite for every legal market reference', () => {
    // Perfect agent (prob 0.999999 vs outcome 1) against a mediocre market.
    const r = computeBrierCalibration([
      { prob: 0.999999, outcome: 1, marketProb: 0.5 },
      { prob: 0.000001, outcome: 0, marketProb: 0.5 },
    ]);
    expect(r.decomposition!.skillScore).toBeCloseTo(1, 6);
    expect(r.decomposition!.skillScore!).toBeLessThanOrEqual(1);
    expect(Number.isFinite(r.decomposition!.skillScore!)).toBe(true);
  });
});

describe('I10/I11/I12 — display curve conservation, ordering, edge placement', () => {
  it('reconstructs the full scored set from the curve bins (conservation)', () => {
    const rows = obs([[0.05, 1], [0.15, 1], [0.25, 1], [0.55, 0], [0.85, 1], [0.95, 0]], 9);
    const r = computeBrierCalibration(rows);
    const totalCount = r.bins.reduce((s, b) => s + b.count, 0);
    // observedRate is r6-rounded per bin, so reconstruct with 1e-3 slack per row.
    const totalOutcome = r.bins.reduce((s, b) => s + b.observedRate * b.count, 0);
    expect(totalCount).toBe(r.scored);
    expect(Math.abs(totalOutcome - r.baseRate! * r.scored)).toBeLessThanOrEqual(1e-3 * totalCount);
    // Weighted mean of bin meanBrier === reported full-set Brier (r6 slack).
    const weightedBrier = r.bins.reduce((s, b) => s + b.meanBrier * b.count, 0) / totalCount;
    expect(weightedBrier).toBeCloseTo(r.brier!, 6);
  });

  it('emits non-empty, lo-ordered bins with hi === lo + 1/binCount', () => {
    const r = computeBrierCalibration(obs([[0.05, 1], [0.5, 0], [0.95, 1]], 10));
    expect(r.bins.length).toBeGreaterThan(0);
    for (let i = 0; i < r.bins.length; i++) {
      const b = r.bins[i]!;
      expect(b.count).toBeGreaterThan(0); // no zero-count padding
      expect(b.hi).toBeCloseTo(b.lo + 1 / BRIER_BIN_COUNT, 6);
      if (i > 0) expect(b.lo).toBeGreaterThan(r.bins[i - 1]!.lo);
      expect(b.avgPredicted).toBeGreaterThanOrEqual(b.lo);
      expect(b.avgPredicted).toBeLessThanOrEqual(b.hi);
      expect(b.observedRate).toBeGreaterThanOrEqual(0);
      expect(b.observedRate).toBeLessThanOrEqual(1);
      expect(b.gap).toBeCloseTo(b.avgPredicted - b.observedRate, 6);
    }
  });

  it('files tick-exact decimal-edge prices into the UPPER bin (IEEE-754 guard)', () => {
    // 0.3 / 0.1 === 2.9999999999999996 — a divide-and-floor misfiles 0.30.
    const r = computeBrierCalibration([
      { prob: 0.3, outcome: 1 }, { prob: 0.6, outcome: 1 }, { prob: 0.7, outcome: 1 },
    ]);
    expect(r.bins.map((b) => b.lo)).toEqual([0.3, 0.6, 0.7]);
    // 0.1, 0.2, ..., 0.9 edges all land in the upper bin.
    for (const edge of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
      const one = computeBrierCalibration([{ prob: edge, outcome: 1 }]);
      expect(one.bins).toHaveLength(1);
      expect(one.bins[0]!.lo).toBeCloseTo(edge, 6);
    }
  });

  it('honours a custom binCount with matching edge geometry', () => {
    const r = computeBrierCalibration(obs([[0.45, 1], [0.55, 0]], 20), 2);
    expect(r.bins).toHaveLength(2);
    expect(r.bins[0]).toMatchObject({ lo: 0, hi: 0.5, count: 20 });
    expect(r.bins[1]).toMatchObject({ lo: 0.5, hi: 1, count: 20 });
  });
});

describe('I13/I14/I17 — quant gate agreement, purity, reporting grid', () => {
  it('gates on the REPORTED brier so field and flag can never disagree', () => {
    // Discriminating input: raw mean 0.4242646^2 = 0.18000045 FAILS a raw gate
    // but rounds to 0.18 on the grid, which PASSES.
    const r = computeBrierCalibration([{ prob: 0.4242646, outcome: 0 }]);
    expect(r.brier).toBe(0.18);
    expect(r.passesQuantGate).toBe(true);
    expect(r.brier! <= POLYKIT_BRIER_GATE).toBe(r.passesQuantGate);
    // Sweep: the invariant holds across the whole legal prob range.
    for (let k = 1; k < 1000; k++) {
      const prob = k / 1000;
      const s = computeBrierCalibration([{ prob, outcome: 0 }, { prob, outcome: 1 }]);
      expect(s.brier! <= POLYKIT_BRIER_GATE).toBe(s.passesQuantGate);
    }
  });

  it('is pure, deterministic, order-invariant, and never mutates its input', () => {
    const rows = obs([[0.15, 0], [0.45, 1], [0.75, 1], [0.9, 1]], 7);
    const frozen = JSON.parse(JSON.stringify(rows)) as BrierObservation[];
    const a = computeBrierCalibration(rows);
    const b = computeBrierCalibration(rows);
    expect(a).toEqual(b);
    expect(rows).toEqual(frozen);
    // Reordering input must not change the aggregate curve.
    expect(computeBrierCalibration([...rows].reverse())).toEqual(a);
    // Standalone decomposition is likewise pure and order-invariant.
    const d1 = decomposeBrierScore(rows);
    const d2 = decomposeBrierScore([...rows].reverse());
    expect(d1).toEqual(d2);
    expect(rows).toEqual(frozen);
  });

  it('publishes every numeric field on the 6-decimal grid with no signed zero', () => {
    const r = computeBrierCalibration(
      obs([[0.1, 0], [0.3, 0], [0.6, 1], [0.85, 1], [0.95, 1]], 12).map((o) => ({
        ...o, marketProb: 0.5,
      })),
    );
    const published = [
      r.brier!, r.baseRate!, r.climatologyBrier!, r.marketBrier!,
      r.decomposition!.reliability, r.decomposition!.resolution,
      r.decomposition!.uncertainty, r.decomposition!.subsetBrier!,
      r.decomposition!.skillScore!,
    ];
    for (const v of published) {
      expect(onGrid(v)).toBe(true);
      expect(Object.is(v, -0)).toBe(false);
    }
    for (const b of r.bins) {
      for (const v of [b.lo, b.hi, b.avgPredicted, b.observedRate, b.gap, b.meanBrier]) {
        expect(onGrid(v)).toBe(true);
        expect(Object.is(v, -0)).toBe(false);
      }
    }
  });

  it('normalizes -0 to 0 on the reporting grid (Object.is-safe consumers)', () => {
    // A bin whose mean prediction equals its observed rate has gap exactly 0;
    // r6's `+ 0` must normalize Math.round(-0.5) -> -0 back to +0.
    const r = computeBrierCalibration([
      { prob: 0.5, outcome: 1 }, { prob: 0.5, outcome: 0 },
    ]);
    expect(r.bins[0]!.gap).toBe(0);
    expect(Object.is(r.bins[0]!.gap, -0)).toBe(false);
    // Genuine -0 producer: a bin whose gap is exactly -0.5 lands on the
    // half-grid line, where Math.round(-0.5) yields -0 without the `+ 0` fix.
    // 20 rows in decile [0.2, 0.3): 15 x (0.25, 1) + 5 x (0.25, 0) ->
    // avgPredicted 0.25, observedRate 0.75, gap -0.5.
    const half = computeBrierCalibration(obs([[0.25, 1]], 15).concat(obs([[0.25, 0]], 5)));
    const gapBin = half.bins.find((b) => b.lo === 0.2)!;
    expect(gapBin.avgPredicted).toBe(0.25);
    expect(gapBin.observedRate).toBe(0.75);
    expect(gapBin.gap).toBe(-0.5); // raw half-grid value survives r6 exactly
    expect(Object.is(gapBin.gap, -0.5)).toBe(true);
    // Mirror: 5 x (0.25, 0) + 15 x (0.25, 1) -> observedRate 0.75, gap -0.5.
    const mirror = computeBrierCalibration(obs([[0.25, 0]], 5).concat(obs([[0.25, 1]], 15)));
    const mirrorBin = mirror.bins.find((b) => b.lo === 0.2)!;
    expect(mirrorBin.observedRate).toBe(0.75);
    expect(mirrorBin.gap).toBe(-0.5);
  });
});