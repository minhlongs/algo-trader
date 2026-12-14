/**
 * poly-quant-daemon-calibration.ts — Bayesian Probability Shrinkage & Walk-Forward Brier Calibration.
 *
 * Shrinks raw Qwen4 / oracle probabilities toward the live Polymarket mid-price before edge
 * and Quarter-Kelly sizing, and dynamically dampens trust when realized Brier reliability
 * indicates empirical overconfidence. Pure, deterministic, zero I/O.
 */

import { computeBrierCalibration, type BrierObservation } from './poly-brier-calibration';

export interface ProbabilityShrinkageInput {
  readonly rawPYes: number;
  readonly marketMid: number | null;
  readonly strategyArm: string;
  readonly hasPrimarySourceOracle?: boolean;
  readonly brierObservations?: readonly BrierObservation[];
}

export interface ProbabilityShrinkageResult {
  readonly calibratedPYes: number;
  readonly rawPYes: number;
  readonly marketMid: number | null;
  readonly weightUsed: number;
  readonly reliabilityPenalty: number;
}

const EXTERNAL_ANCHOR_ARMS = new Set([
  'cross-venue-price-transfer',
  'negrisk-structural-arb',
  'weather-metar',
]);

function clampProb(p: number): number {
  return Math.min(0.98, Math.max(0.02, Math.round(p * 10_000) / 10_000));
}

/**
 * Computes Bayesian shrinkage toward market mid:
 *   p_cal = (1 - w) * p_mid + w * p_raw
 * where `w` depends on anchor authority (0.80 for verified external oracle, 0.50 for news LLM,
 * 0.45 for unanchored) minus a walk-forward reliability penalty when >= 10 resolved trades show
 * empirical miscalibration (`reliability > 0.015`).
 */
export function shrinkProbabilityToMid(input: ProbabilityShrinkageInput): ProbabilityShrinkageResult {
  const raw = Number.isFinite(input.rawPYes) ? clampProb(input.rawPYes) : 0.5;
  const mid =
    input.marketMid !== null && Number.isFinite(input.marketMid) && input.marketMid > 0.01 && input.marketMid < 0.99
      ? input.marketMid
      : null;

  const arm = String(input.strategyArm || '').trim().toLowerCase();
  let baseWeight = 0.45;
  if (EXTERNAL_ANCHOR_ARMS.has(arm) && input.hasPrimarySourceOracle === true) {
    baseWeight = 0.8;
  } else if (arm === 'catalyst-news-lag') {
    baseWeight = 0.5;
  }

  let reliabilityPenalty = 0;
  if (input.brierObservations && input.brierObservations.length >= 10) {
    const cal = computeBrierCalibration(input.brierObservations);
    if (cal.scored >= 10 && cal.bins.length > 0) {
      // Use decile-binned reliability (not exact-value Murphy reliability, which degenerates
      // to raw Brier on continuous 4-decimal probabilities).
      const binnedRel = cal.bins.reduce((sum, b) => sum + (b.count / cal.scored) * b.gap * b.gap, 0);
      if (Number.isFinite(binnedRel) && binnedRel > 0.015) {
        reliabilityPenalty = Math.min(0.2, Math.round(binnedRel * 4 * 1000) / 1000);
      }
    }
  }

  const weightUsed = Math.max(0.3, Math.round((baseWeight - reliabilityPenalty) * 1000) / 1000);
  if (mid === null) {
    return { calibratedPYes: raw, rawPYes: raw, marketMid: null, weightUsed: 1, reliabilityPenalty };
  }

  const calibratedPYes = clampProb((1 - weightUsed) * mid + weightUsed * raw);
  return { calibratedPYes, rawPYes: raw, marketMid: mid, weightUsed, reliabilityPenalty };
}
