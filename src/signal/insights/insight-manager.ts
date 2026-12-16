/**
 * Insight Manager
 *
 * Ported and adapted from QuantConnect/Lean (Apache-2.0 License)
 * `Common/Algorithm/Framework/Alphas/Analysis/InsightManager.cs`.
 *
 * Tracks active and finalized insights in memory with bounded retention,
 * scores open insights on each step, finalizes expired or resolved insights,
 * and aggregates per-source performance summaries.
 */

import type { Insight, InsightSourceSummary } from './insight-types';
import {
  BinaryMarketBrierClvScorer,
  DefaultDirectionalMagnitudeScorer,
  type InsightScoreFunction,
} from './insight-score-functions';

export interface InsightManagerOptions {
  /** Maximum number of closed insights retained in memory (default: 10_000) */
  maxRetained?: number;
  /** Scorer used for PRICE insights */
  priceScorer?: InsightScoreFunction;
  /** Scorer used for PROBABILITY insights */
  probabilityScorer?: InsightScoreFunction;
}

const DEFAULT_MAX_RETAINED = 10_000;

export class InsightManager {
  private readonly maxRetained: number;
  private readonly priceScorer: InsightScoreFunction;
  private readonly probabilityScorer: InsightScoreFunction;
  private readonly active: Map<string, Insight> = new Map();
  private readonly closed: Insight[] = [];
  private readonly scoredIds: Set<string> = new Set();

  constructor(options: InsightManagerOptions = {}) {
    const rawMax = options.maxRetained ?? DEFAULT_MAX_RETAINED;
    this.maxRetained = Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : DEFAULT_MAX_RETAINED;
    this.priceScorer = options.priceScorer ?? new DefaultDirectionalMagnitudeScorer();
    this.probabilityScorer = options.probabilityScorer ?? new BinaryMarketBrierClvScorer();
  }

  /** Register one or more insights for lifecycle tracking */
  addInsights(insights: readonly Insight[]): void {
    for (const insight of insights) {
      if (insight.score.isFinalScore) {
        this.active.delete(insight.id);
        this.scoredIds.add(insight.id);
        this.pushClosed(insight);
      } else {
        this.active.set(insight.id, insight);
        if (this.active.size > this.maxRetained) {
          const oldest = this.active.keys().next().value;
          if (oldest !== undefined) {
            this.active.delete(oldest);
            this.scoredIds.delete(oldest);
          }
        }
      }
    }
  }

  /**
   * Advance the manager to `nowMs` using latest symbol prices.
   * Updates scores for active insights and finalizes any whose `closeTimeMs <= nowMs`.
   */
  step(nowMs: number, currentPrices: Readonly<Record<string, number>>): void {
    for (const [id, insight] of this.active.entries()) {
      const price = currentPrices[insight.symbol];
      if (typeof price === 'number' && Number.isFinite(price)) {
        const scorer = this.selectScorer(insight);
        insight.referenceValueFinal = price;
        insight.score = scorer.score(insight, price, nowMs);
        this.scoredIds.add(id);
      }

      if (nowMs >= insight.closeTimeMs) {
        insight.score = { ...insight.score, isFinalScore: true, updatedTimeMs: nowMs };
        this.active.delete(id);
        this.pushClosed(insight);
      }
    }
  }

  /**
   * Immediately settle all active insights for a symbol at `outcomePrice` (e.g. 0 or 1).
   * Returns the number of insights finalized.
   */
  resolveSymbol(symbol: string, outcomePrice: number, nowMs: number): number {
    if (!Number.isFinite(outcomePrice)) return 0;

    let resolvedCount = 0;
    for (const [id, insight] of this.active.entries()) {
      if (insight.symbol !== symbol) continue;

      const scorer = this.selectScorer(insight);
      const nextScore = scorer.score(insight, outcomePrice, nowMs);
      insight.referenceValueFinal = outcomePrice;
      insight.score = { ...nextScore, isFinalScore: true, updatedTimeMs: nowMs };
      this.scoredIds.add(id);
      this.active.delete(id);
      this.pushClosed(insight);
      resolvedCount += 1;
    }

    return resolvedCount;
  }

  /** Return active insights (optionally filtered to those still open at `nowMs`) */
  getActiveInsights(nowMs?: number): Insight[] {
    const items = Array.from(this.active.values());
    if (typeof nowMs !== 'number') return items;
    return items.filter((insight) => nowMs < insight.closeTimeMs);
  }

  /** Return a shallow copy of retained closed insights */
  getClosedInsights(): Insight[] {
    return [...this.closed];
  }

  /** Aggregate scoring metrics grouped by `sourceModel` */
  getSummaryBySource(): InsightSourceSummary[] {
    const grouped = new Map<string, { active: Insight[]; closed: Insight[] }>();

    const ensureBucket = (sourceModel: string): { active: Insight[]; closed: Insight[] } => {
      let bucket = grouped.get(sourceModel);
      if (!bucket) {
        bucket = { active: [], closed: [] };
        grouped.set(sourceModel, bucket);
      }
      return bucket;
    };

    for (const insight of this.active.values()) {
      ensureBucket(insight.sourceModel).active.push(insight);
    }
    for (const insight of this.closed) {
      ensureBucket(insight.sourceModel).closed.push(insight);
    }

    const summaries: InsightSourceSummary[] = [];
    for (const [sourceModel, bucket] of grouped.entries()) {
      const scored = bucket.closed.filter((i) => this.scoredIds.has(i.id));
      const unscoredExpired = bucket.closed.length - scored.length;
      const scoredCount = scored.length;
      const activeCount = bucket.active.length;

      let dirSum = 0;
      let magSum = 0;
      let hits = 0;
      let brierSum = 0;
      let brierCount = 0;
      let clvSum = 0;
      let clvCount = 0;

      for (const insight of scored) {
        dirSum += insight.score.direction;
        magSum += insight.score.magnitude;
        if (insight.score.direction > 0.5) hits += 1;
        if (insight.score.brierScore !== null) {
          brierSum += insight.score.brierScore;
          brierCount += 1;
        }
        if (insight.score.clvBps !== null) {
          clvSum += insight.score.clvBps;
          clvCount += 1;
        }
      }

      summaries.push({
        sourceModel,
        totalInsights: bucket.closed.length + activeCount,
        scoredInsights: scoredCount,
        unscoredExpired,
        activeInsights: activeCount,
        avgDirectionScore: scoredCount > 0 ? dirSum / scoredCount : 0,
        avgMagnitudeScore: scoredCount > 0 ? magSum / scoredCount : 0,
        avgBrierScore: brierCount > 0 ? brierSum / brierCount : null,
        avgClvBps: clvCount > 0 ? clvSum / clvCount : null,
        hitRate: scoredCount > 0 ? hits / scoredCount : 0,
      });
    }

    return summaries;
  }

  private selectScorer(insight: Insight): InsightScoreFunction {
    return insight.type === 'PROBABILITY' ? this.probabilityScorer : this.priceScorer;
  }

  private pushClosed(insight: Insight): void {
    this.closed.push(insight);
    if (this.closed.length > this.maxRetained) {
      const evicted = this.closed.splice(0, this.closed.length - this.maxRetained);
      for (const item of evicted) this.scoredIds.delete(item.id);
    }
  }
}
