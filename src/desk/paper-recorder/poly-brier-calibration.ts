/**
 * poly-brier-calibration.ts — Brier Calibration Curve & Murphy Decomposition (ALPHA-07).
 *
 * PolyKit v4 enforces `brierScore <= 0.18` as a core quant gate (WarPosture in
 * `poly-binh-phap-engine.ts`). A raw Brier mean cannot say WHY a model is
 * miscalibrated, so this module adds two diagnostics: a calibration curve
 * (predicted band vs observed YES frequency), and Murphy's (1973) decomposition
 *   BS = RELIABILITY - RESOLUTION + UNCERTAINTY
 * where UNCERTAINTY is the base-rate (climatology) Brier, RESOLUTION is the
 * variance the forecast explains, and RELIABILITY is the miscalibration penalty.
 *
 * The identity is EXACT because decomposition bins by distinct forecast VALUE
 * (not by fixed-width decile): Murphy's derivation assumes forecasts are
 * constant within a bin, so bucketing continuous probabilities into deciles
 * would leak a within-bin variance term into RELIABILITY and charge a
 * high-conviction forecaster phantom miscalibration. The displayed curve uses
 * deciles for readability; the math uses value bins.
 *
 * Hard invariants (enforced by tests):
 *  - PURE + DETERMINISTIC: no clock, no RNG, no I/O. Same input -> same output.
 *  - ZERO FABRICATION: unscorable rows are counted in `skipped`, never coerced;
 *    the skill score compares agent vs market on an identical row subset.
 *  - READ-ONLY: consumes caller-supplied rows; never touches the paper ledger.
 */

// ─── Input / output contracts ─────────────────────────────────────────────────

/** One settled forecast observation fed into the calibration curve. */
export interface BrierObservation {
  /** Estimated P(YES) at entry, exclusive (0, 1). */
  prob: number;
  /** Realized binary outcome: 1 = YES resolved true, 0 = NO resolved true. */
  outcome: 0 | 1;
  /** Optional market-implied P(YES) at entry; enables the skill ratio term. */
  marketProb?: number | null;
}

/** One calibration bin on the displayed curve. */
export interface BrierCalibrationBin {
  /** Inclusive lower bound of the bin. */
  lo: number;
  /** Exclusive upper bound of the bin (1 for the top bin). */
  hi: number;
  /** Settled observations landing in this bin. */
  count: number;
  /** Mean predicted probability inside the bin. */
  avgPredicted: number;
  /** Observed YES frequency inside the bin. */
  observedRate: number;
  /** avgPredicted - observedRate (positive = over-predicting YES). */
  gap: number;
  /** Mean squared error contributed by this bin's observations. */
  meanBrier: number;
}

/** Murphy (1973) three-term Brier decomposition. */
export interface BrierMurphyDecomposition {
  /** Mean squared error over all scored observations. */
  brier: number;
  /** Irreducible miscalibration penalty (lower is better). */
  reliability: number;
  /** Variance explained by the forecast (higher is better). */
  resolution: number;
  /** Base-rate Brier of a constant climatology forecast (lower is better). */
  uncertainty: number;
  /**
   * 1 - agentBrier/marketBrier, where BOTH means are taken over the same
   * market-covered row subset (never the full scored set vs the market subset —
   * that mismatch would fabricate skill out of differing denominators). The
   * ratio is computed over unrounded means and only the result is rounded.
   * Null when the market subset is empty, when the market Brier rounds to ~0
   * (no headroom to beat), or on the standalone `decomposeBrierScore` form,
   * which has no market reference at all.
   */
  skillScore: number | null;
  /** Agent Brier restricted to the market-covered subset (the skill numerator). */
  subsetBrier: number | null;
}

/** Full calibration curve + decomposition result. */
export interface BrierCalibrationResult {
  /** Rows accepted into the curve. */
  scored: number;
  /** Rows rejected (non-finite, out-of-range prob/outcome) — surfaced, never dropped silently. */
  skipped: number;
  /** Mean Brier over scored rows; null when nothing is scorable. */
  brier: number | null;
  /** Climatology base rate (fraction of YES outcomes); null when nothing scored. */
  baseRate: number | null;
  /** Brier of a constant base-rate forecast; null when nothing scored. */
  climatologyBrier: number | null;
  /** Mean Brier of the market reference over the market-covered subset. */
  marketBrier: number | null;
  /** Rows carrying a usable market reference (the skill-score denominator). */
  marketScored: number;
  /** Scored rows lacking a usable market reference — excluded from skill, never imputed. */
  marketSkipped: number;
  /** Murphy decomposition; null when nothing is scorable. */
  decomposition: BrierMurphyDecomposition | null;
  /** Decile calibration curve, ordered by lo. Empty when nothing scored. */
  bins: BrierCalibrationBin[];
  /** True when `brier` clears the PolyKit v4 quant gate (<= 0.18). */
  passesQuantGate: boolean;
}

/** PolyKit v4 core quant gate on mean Brier. */
export const POLYKIT_BRIER_GATE = 0.18;

/** Number of equal-width bins on the displayed calibration curve. */
export const BRIER_BIN_COUNT = 10;

/**
 * Round to the 6-decimal reporting grid. The `+ 0` normalizes `-0` (which
 * `Math.round(-0.5)` produces) back to `0`, so a consumer comparing with
 * `Object.is` or `toBe(0)` is not tripped by a signed zero.
 */
const r6 = (v: number): number => Math.round(v * 1e6) / 1e6 + 0;

const isScored = (o: BrierObservation): boolean =>
  typeof o?.prob === 'number' &&
  Number.isFinite(o.prob) &&
  o.prob > 0 &&
  o.prob < 1 &&
  (o.outcome === 0 || o.outcome === 1);

const isMarketRef = (o: BrierObservation): boolean =>
  typeof o.marketProb === 'number' &&
  Number.isFinite(o.marketProb) &&
  o.marketProb > 0 &&
  o.marketProb < 1;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Per-distinct-forecast-value accumulator — the exact Murphy grouping. */
interface ValueBin {
  prob: number;
  count: number;
  sumOutcome: number;
  sumSq: number;
}

/**
 * Group observations by distinct forecast value. Murphy's decomposition is only
 * exact when forecasts are constant within a bin, so this — not deciles — is
 * the grouping the math consumes.
 */
function groupByValue(scored: readonly BrierObservation[]): ValueBin[] {
  const byProb = new Map<number, ValueBin>();
  for (const o of scored) {
    const b = byProb.get(o.prob);
    if (b) {
      b.count++;
      b.sumOutcome += o.outcome;
      b.sumSq += (o.prob - o.outcome) ** 2;
    } else {
      byProb.set(o.prob, { prob: o.prob, count: 1, sumOutcome: o.outcome, sumSq: (o.prob - o.outcome) ** 2 });
    }
  }
  return [...byProb.values()];
}

/**
 * Bucket scored observations into `binCount` equal-width deciles for display.
 * Edges are compared directly rather than by dividing, because `0.3 / 0.1`
 * evaluates to 2.9999999999999996 and would misfile a tick-exact 0.30 price.
 */
function buildCurveBins(
  scored: readonly BrierObservation[],
  binCount: number,
): BrierCalibrationBin[] {
  const edges = Array.from({ length: binCount + 1 }, (_, i) => i / binCount);
  const acc = edges.slice(0, -1).map((lo, i) => ({
    lo, hi: edges[i + 1]!, count: 0, sumProb: 0, sumOutcome: 0, sumSq: 0,
  }));
  for (const o of scored) {
    // `edges[i] <= prob < edges[i+1]` — comparing against precomputed edges
    // rather than dividing keeps tick-exact prices in the bin they belong to.
    let idx = 0;
    while (idx + 1 < binCount && o.prob >= edges[idx + 1]!) idx++;
    const b = acc[idx]!;
    b.count++;
    b.sumProb += o.prob;
    b.sumOutcome += o.outcome;
    b.sumSq += (o.prob - o.outcome) ** 2;
  }
  return acc
    .filter((b) => b.count > 0)
    .map((b) => {
      const avgPredicted = b.sumProb / b.count;
      const observedRate = b.sumOutcome / b.count;
      return {
        lo: r6(b.lo), hi: r6(b.hi), count: b.count,
        avgPredicted: r6(avgPredicted), observedRate: r6(observedRate),
        gap: r6(avgPredicted - observedRate), meanBrier: r6(b.sumSq / b.count),
      };
    });
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Build the calibration curve and Murphy decomposition for a set of settled
 * forecasts. Pure and deterministic; unscorable rows are counted in `skipped`
 * rather than silently dropped or coerced.
 */
export function computeBrierCalibration(
  observations: readonly BrierObservation[],
  binCount: number = BRIER_BIN_COUNT,
): BrierCalibrationResult {
  if (!Array.isArray(observations)) {
    throw new Error('computeBrierCalibration requires an observations array');
  }
  if (!Number.isInteger(binCount) || binCount < 1) {
    throw new Error(`Invalid binCount ${String(binCount)} — must be a positive integer`);
  }

  const scored = observations.filter(isScored);
  const skipped = observations.length - scored.length;

  if (scored.length === 0) {
    return {
      scored: 0, skipped, brier: null, baseRate: null, climatologyBrier: null,
      marketBrier: null, marketScored: 0, marketSkipped: 0,
      decomposition: null, bins: [],
      passesQuantGate: false,
    };
  }

  const n = scored.length;
  const outcomeSum = scored.reduce((s, o) => s + o.outcome, 0);
  const baseRate = outcomeSum / n;
  const brier = scored.reduce((s, o) => s + (o.prob - o.outcome) ** 2, 0) / n;
  const climatologyBrier = baseRate * (1 - baseRate);

  // Skill compares agent vs market on the IDENTICAL subset, so partial market
  // coverage cannot flatter or penalize the agent with a mismatched denominator.
  // The RATIO is taken over raw (unrounded) means: rounding each Brier to the
  // 6-decimal grid first would collapse a 40% skill gap to exactly 0 whenever
  // both Briers sit at the ~1e-6 scale, hiding a real disagreement.
  const marketRows = scored.filter(isMarketRef);
  const marketScored = marketRows.length;
  const marketBrierRaw = marketScored > 0
    ? marketRows.reduce((s, o) => s + (o.marketProb! - o.outcome) ** 2, 0) / marketScored
    : null;
  const subsetBrierRaw = marketScored > 0
    ? marketRows.reduce((s, o) => s + (o.prob - o.outcome) ** 2, 0) / marketScored
    : null;
  // Guard on the GRID value, not the raw one: a legal tick such as
  // marketProb 0.9995 has a raw Brier of 2.5e-7 that publishes as marketBrier 0,
  // and emitting a skill next to a zero published denominator would hand a
  // consumer an Infinity/NaN the moment they divide by the field they can read.
  const skillScore =
    marketBrierRaw !== null && r6(marketBrierRaw) > 0 && subsetBrierRaw !== null
      ? r6(1 - subsetBrierRaw / marketBrierRaw)
      : null;

  // `scored.length > 0` guarantees decomposeBrierScore returns non-null.
  const decomposition = decomposeBrierScore(scored)!;

  return {
    scored: n, skipped, brier: r6(brier), baseRate: r6(baseRate),
    climatologyBrier: r6(climatologyBrier),
    marketBrier: marketBrierRaw === null ? null : r6(marketBrierRaw),
    marketScored, marketSkipped: n - marketScored,
    decomposition: {
      ...decomposition,
      // Published rounded, but the skill ratio above was taken over the raw means.
      subsetBrier: subsetBrierRaw === null ? null : r6(subsetBrierRaw),
      skillScore,
    },
    bins: buildCurveBins(scored, binCount),
    // Gate on the reported (rounded) value so `brier` and `passesQuantGate`
    // can never disagree for a consumer reading the public field.
    passesQuantGate: r6(brier) <= POLYKIT_BRIER_GATE,
  };
}

/**
 * Murphy (1973) reliability / resolution / uncertainty decomposition, binned by
 * distinct forecast value so BS = RELIABILITY - RESOLUTION + UNCERTAINTY holds
 * exactly. Returns null when no observation is scorable.
 */
export function decomposeBrierScore(
  observations: readonly BrierObservation[],
): BrierMurphyDecomposition | null {
  if (!Array.isArray(observations)) return null;
  const scored = observations.filter(isScored);
  const n = scored.length;
  if (n === 0) return null;

  const baseRate = scored.reduce((s, o) => s + o.outcome, 0) / n;
  let reliability = 0;
  let resolution = 0;
  let brierSum = 0;

  for (const b of groupByValue(scored)) {
    const w = b.count / n;
    const observedRate = b.sumOutcome / b.count;
    reliability += w * (b.prob - observedRate) ** 2;
    resolution += w * (observedRate - baseRate) ** 2;
    brierSum += b.sumSq;
  }

  // skillScore/subsetBrier are filled in by computeBrierCalibration, which owns
  // the market-covered subset; the standalone form has no market reference.
  return {
    brier: r6(brierSum / n),
    reliability: r6(reliability),
    resolution: r6(resolution),
    uncertainty: r6(baseRate * (1 - baseRate)),
    skillScore: null,
    subsetBrier: null,
  };
}

// ─── One-Way Calibration Shrinkage + Humility Margin ──────────────────────────

/** Minimum resolved observations required before applying empirical shrinkage. */
export const MIN_CALIBRATION_SHRINKAGE_SAMPLES = 20;

/** Default humility margin subtracted after shrinkage before EV / Kelly sizing. */
export const DEFAULT_HUMILITY_MARGIN = 0.01;

export interface OneWayCalibrationStats {
  /** Number of settled binary observations backing `hitRate` and `meanPredicted`. */
  resolvedCount: number;
  /** Realized win/YES hit rate in [0, 1]. */
  hitRate: number;
  /** Mean raw predicted probability in (0, 1]. */
  meanPredicted: number;
}

export interface OneWayShrinkageResult {
  rawProb: number;
  calibratedProb: number;
  shrinkFactor: number;
  humilityMargin: number;
  appliedShrinkage: boolean;
}

/**
 * One-way empirical calibration shrinkage + humility margin:
 * - When `resolvedCount >= 20` and `hitRate < meanPredicted`, scales `rawProb`
 *   DOWN by `hitRate / meanPredicted`. NEVER inflates above `rawProb`.
 * - Subtracts `humilityMargin` (default 0.01) to guard against residual
 *   estimation noise, then clamps into `[0.01, 0.99]`.
 * - Pure, deterministic, fail-closed on non-finite inputs.
 */
export function applyOneWayCalibrationShrinkage(
  rawProb: number,
  stats?: OneWayCalibrationStats | null,
  humilityMargin: number = DEFAULT_HUMILITY_MARGIN,
): OneWayShrinkageResult {
  const cleanRaw = Number.isFinite(rawProb) ? Math.min(0.99, Math.max(0.01, rawProb)) : 0.5;
  const cleanMargin =
    Number.isFinite(humilityMargin) && humilityMargin >= 0 ? Math.min(0.25, humilityMargin) : DEFAULT_HUMILITY_MARGIN;

  let shrinkFactor = 1;
  let appliedShrinkage = false;
  if (
    stats &&
    Number.isFinite(stats.resolvedCount) &&
    stats.resolvedCount >= MIN_CALIBRATION_SHRINKAGE_SAMPLES &&
    Number.isFinite(stats.hitRate) &&
    Number.isFinite(stats.meanPredicted) &&
    stats.hitRate >= 0 &&
    stats.hitRate <= 1 &&
    stats.meanPredicted > 0 &&
    stats.meanPredicted <= 1 &&
    stats.hitRate < stats.meanPredicted
  ) {
    shrinkFactor = Math.max(0.1, Math.min(1, stats.hitRate / stats.meanPredicted));
    appliedShrinkage = shrinkFactor < 1;
  }

  const shrunk = Math.min(cleanRaw, cleanRaw * shrinkFactor);
  const calibratedProb = r6(Math.min(0.99, Math.max(0.01, shrunk - cleanMargin)));
  return {
    rawProb: r6(cleanRaw),
    calibratedProb,
    shrinkFactor: r6(shrinkFactor),
    humilityMargin: r6(cleanMargin),
    appliedShrinkage,
  };
}