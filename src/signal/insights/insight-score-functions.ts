/**
 * Insight Score Functions
 *
 * Ported and adapted from QuantConnect/Lean (Apache-2.0 License)
 * `Common/Algorithm/Framework/Alphas/Analysis/IInsightScoreFunction.cs` and
 * `DefaultInsightScoreFunction.cs`, plus a PolyKit binary market scorer
 * computing Brier score and Closing Line Value (CLV) in basis points.
 */

import type { Insight, InsightScore } from './insight-types';

const EPSILON = 1e-9;

/** Pluggable scorer interface matching Lean's IInsightScoreFunction */
export interface InsightScoreFunction {
  score(insight: Insight, currentPrice: number, nowMs: number): InsightScore;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function scoreDirectionMove(direction: Insight['direction'], move: number): number {
  if (direction === 'FLAT') {
    return Math.abs(move) <= EPSILON ? 1 : 0;
  }
  if (Math.abs(move) <= EPSILON) {
    return 0.5;
  }
  if (direction === 'UP') {
    return move > 0 ? 1 : 0;
  }
  return move < 0 ? 1 : 0;
}

/**
 * Default directional + magnitude scorer matching Lean's DefaultInsightScoreFunction semantics.
 */
export class DefaultDirectionalMagnitudeScorer implements InsightScoreFunction {
  score(insight: Insight, currentPrice: number, nowMs: number): InsightScore {
    const ref = insight.referenceValue;
    const rawDiff = currentPrice - ref;
    const actualMove = Math.abs(ref) > EPSILON ? rawDiff / Math.abs(ref) : rawDiff;

    const direction = scoreDirectionMove(insight.direction, actualMove);

    let magnitude = 0;
    if (typeof insight.magnitude === 'number' && Number.isFinite(insight.magnitude)) {
      const expected = insight.magnitude;
      const denom = Math.max(Math.abs(expected), EPSILON);
      const errorRatio = Math.abs(actualMove - expected) / denom;
      magnitude = clamp01(1 - Math.min(1, errorRatio));
    } else {
      magnitude = direction;
    }

    return {
      direction,
      magnitude,
      brierScore: null,
      clvBps: null,
      isFinalScore: insight.score.isFinalScore,
      updatedTimeMs: nowMs,
    };
  }
}

/**
 * Specialized scorer for binary prediction markets (e.g. Polymarket) where
 * prices represent probabilities in [0, 1].
 *
 * - predictedProb: uses `insight.predictedProbYes` (explicit P(YES)) when finite,
 *   else `entryProb` for FLAT, `1 - confidence` for DOWN, `confidence` for UP, else `entryProb`.
 * - brierScore: `(predictedProb - outcome)^2` in [0, 1] (lower is better),
 *   evaluated against `currentPrice` (exact 0/1 on settlement, mark-to-market otherwise).
 * - clvBps: `(currentPrice - entryProb) * 10_000` for UP, `(entryProb - currentPrice) * 10_000` for DOWN,
 *   and `-|currentPrice - entryProb| * 10_000` for FLAT.
 */
export class BinaryMarketBrierClvScorer implements InsightScoreFunction {
  score(insight: Insight, currentPrice: number, nowMs: number): InsightScore {
    const entryProb = clamp01(insight.referenceValue);
    const effectiveCloseProb = clamp01(currentPrice);

    const predictedProb =
      typeof insight.predictedProbYes === 'number' && Number.isFinite(insight.predictedProbYes)
        ? clamp01(insight.predictedProbYes)
        : insight.direction === 'FLAT'
          ? entryProb
          : typeof insight.confidence === 'number' && Number.isFinite(insight.confidence)
            ? insight.direction === 'DOWN'
              ? 1 - clamp01(insight.confidence)
              : clamp01(insight.confidence)
            : entryProb;

    const brierScore = (predictedProb - effectiveCloseProb) ** 2;

    const rawDelta = effectiveCloseProb - entryProb;
    let clvBps: number;
    if (insight.direction === 'UP') {
      clvBps = rawDelta * 10_000 + 0;
    } else if (insight.direction === 'DOWN') {
      clvBps = -rawDelta * 10_000 + 0;
    } else {
      clvBps = -Math.abs(rawDelta) * 10_000 + 0;
    }

    const direction = scoreDirectionMove(insight.direction, rawDelta);
    const magnitude = clamp01(1 - Math.abs(predictedProb - effectiveCloseProb));

    return {
      direction,
      magnitude,
      brierScore,
      clvBps,
      isFinalScore: insight.score.isFinalScore,
      updatedTimeMs: nowMs,
    };
  }
}
