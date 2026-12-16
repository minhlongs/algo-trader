/**
 * Insight & InsightScore Types
 *
 * Ported and adapted from QuantConnect/Lean (Apache-2.0 License)
 * `Common/Algorithm/Framework/Alphas/Insight.cs` and `InsightScore.cs`,
 * extended with Polymarket binary probability scoring (Brier score & CLV bps).
 */

import type { Signal } from '../signal-types';

/** Predicted direction of price or probability movement */
export type InsightDirection = 'UP' | 'FLAT' | 'DOWN';

/** Target domain: standard asset price or binary market probability in [0, 1] */
export type InsightType = 'PRICE' | 'PROBABILITY';

/** Mutable score snapshot for an insight */
export interface InsightScore {
  /** Directional accuracy in [0, 1] */
  direction: number;
  /** Magnitude accuracy in [0, 1] */
  magnitude: number;
  /** Brier score in [0, 1] (lower is better) for binary probability markets; null for PRICE */
  brierScore: number | null;
  /** Closing Line Value in basis points (signed for UP vs DOWN); null if not applicable */
  clvBps: number | null;
  /** True once the insight has expired or its underlying symbol has resolved */
  isFinalScore: boolean;
  /** Unix ms timestamp of the last score update */
  updatedTimeMs: number;
}

/** Alpha insight emitted by a strategy or model */
export interface Insight {
  id: string;
  sourceModel: string;
  symbol: string;
  type: InsightType;
  direction: InsightDirection;
  generatedTimeMs: number;
  closeTimeMs: number;
  periodMs: number;
  referenceValue: number;
  referenceValueFinal: number;
  magnitude?: number;
  confidence?: number;
  weight?: number;
  tag?: string;
  score: InsightScore;
}

/** Aggregated scoring summary per source model */
export interface InsightSourceSummary {
  sourceModel: string;
  totalInsights: number;
  scoredInsights: number;
  activeInsights: number;
  avgDirectionScore: number;
  avgMagnitudeScore: number;
  avgBrierScore: number | null;
  avgClvBps: number | null;
  hitRate: number;
}

/** Create a default initial (unscored) InsightScore */
export function createInitialInsightScore(updatedTimeMs: number): InsightScore {
  return {
    direction: 0,
    magnitude: 0,
    brierScore: null,
    clvBps: null,
    isFinalScore: false,
    updatedTimeMs,
  };
}

/**
 * Bridge an existing Signal into a Lean-compatible Insight.
 * Maps BUY -> UP, SELL -> DOWN, and uses signal.expiresAt - signal.ts for periodMs.
 */
export function createInsightFromSignal(
  signal: Signal,
  referenceValue: number,
  type: InsightType = 'PRICE',
): Insight {
  const periodMs = Math.max(0, signal.expiresAt - signal.ts);
  const direction: InsightDirection = signal.side === 'BUY' ? 'UP' : 'DOWN';

  return {
    id: signal.id,
    sourceModel: signal.strategy,
    symbol: signal.market,
    type,
    direction,
    generatedTimeMs: signal.ts,
    closeTimeMs: signal.expiresAt,
    periodMs,
    referenceValue,
    referenceValueFinal: referenceValue,
    confidence: signal.confidence,
    weight: signal.size,
    score: createInitialInsightScore(signal.ts),
  };
}
