/**
 * poly-insight-ledger-bridge.ts — Connects PolyKit `paper_trades_v3` rows into
 * QuantConnect/Lean `InsightManager` + `BinaryMarketBrierClvScorer`.
 *
 * Pure TypeScript, zero I/O: accepts `PaperTradeRow[]` from `SqlitePaperStore`
 * and produces per-arm Brier score, CLV bps, hit rate, and directional accuracy.
 */

import {
  BinaryMarketBrierClvScorer,
  createInitialInsightScore,
  InsightManager,
  type Insight,
  type InsightSourceSummary,
} from '../../signal/insights';
import type { PaperTradeRow } from './sqlite-paper-store-types';

export interface PolyInsightLedgerOptions {
  nowMs?: number;
  maxRetained?: number;
  /** Filter by ledger mode ('active' | 'shadow' | 'all'). Default: 'all'. */
  mode?: 'active' | 'shadow' | 'all';
}

export interface PolyInsightLedgerReport {
  totalTrades: number;
  activeCount: number;
  closedCount: number;
  byArm: InsightSourceSummary[];
  activeInsights: Insight[];
  closedInsights: Insight[];
}

const DEFAULT_PERIOD_MS = 24 * 3_600_000;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function toYesEntryProb(row: PaperTradeRow): number {
  const raw = clamp01(row.entry_price);
  return row.side === 'NO' ? clamp01(1 - raw) : raw;
}

function toPredictedProbYes(row: PaperTradeRow, fallbackYesProb: number): number {
  if (typeof row.est_prob === 'number' && Number.isFinite(row.est_prob)) {
    return clamp01(row.est_prob);
  }
  return fallbackYesProb;
}

function resolveOutcomeYesProb(row: PaperTradeRow): number | null {
  const outcome = String(row.resolved_outcome ?? '').trim().toUpperCase();
  if (outcome === 'YES') return 1;
  if (outcome === 'NO') return 0;
  if (row.status === 'closed' && typeof row.exit_price === 'number' && Number.isFinite(row.exit_price)) {
    const px = clamp01(row.exit_price);
    return row.side === 'NO' ? clamp01(1 - px) : px;
  }
  return null;
}

function rowToInsight(row: PaperTradeRow, nowMs: number): Insight {
  const generatedTimeMs = Number.isFinite(row.created_at) ? row.created_at : 0;
  const closeTimeMs =
    row.status === 'closed' && typeof row.closed_at === 'number' && Number.isFinite(row.closed_at) && row.closed_at >= generatedTimeMs
      ? row.closed_at
      : Math.max(generatedTimeMs, nowMs) + DEFAULT_PERIOD_MS;
  const referenceValue = toYesEntryProb(row);
  const predictedProbYes = toPredictedProbYes(row, referenceValue);
  const direction = row.side === 'NO' ? 'DOWN' : 'UP';
  return {
    id: row.id,
    sourceModel: row.strategy || 'unknown',
    symbol: row.market_id,
    type: 'PROBABILITY',
    direction,
    generatedTimeMs,
    closeTimeMs,
    periodMs: Math.max(0, closeTimeMs - generatedTimeMs),
    referenceValue,
    referenceValueFinal: referenceValue,
    confidence: Number.isFinite(row.confidence) ? clamp01(row.confidence) : undefined,
    predictedProbYes,
    weight: Number.isFinite(row.size_usd) && row.size_usd > 0 ? row.size_usd : undefined,
    tag: row.mode,
    score: createInitialInsightScore(generatedTimeMs),
  };
}

/**
 * Hydrate PolyKit paper trades into `InsightManager` and score all settled or
 * mark-to-market rows with `BinaryMarketBrierClvScorer`.
 */
export function buildPolyInsightLedgerSummary(
  trades: readonly PaperTradeRow[],
  options: PolyInsightLedgerOptions = {},
): PolyInsightLedgerReport {
  const nowMs = options.nowMs ?? Date.now();
  const modeFilter = options.mode ?? 'all';
  const filtered = trades.filter((t) => modeFilter === 'all' || t.mode === modeFilter);
  const scorer = new BinaryMarketBrierClvScorer();
  const manager = new InsightManager({
    maxRetained: options.maxRetained ?? Math.max(10_000, filtered.length + 16),
    probabilityScorer: scorer,
  });

  const ordered = [...filtered].sort((a, b) => a.created_at - b.created_at);
  for (const row of ordered) {
    const insight = rowToInsight(row, nowMs);
    const outcomeYesProb = resolveOutcomeYesProb(row);
    if (row.status === 'closed' && outcomeYesProb !== null) {
      const settledAt = row.closed_at ?? nowMs;
      const scored = scorer.score(insight, outcomeYesProb, settledAt);
      insight.referenceValueFinal = outcomeYesProb;
      insight.score = { ...scored, isFinalScore: true, updatedTimeMs: settledAt };
      manager.addInsights([insight]);
      continue;
    }
    if (typeof row.mtm_price === 'number' && Number.isFinite(row.mtm_price)) {
      const mtmYesProb = row.side === 'NO' ? clamp01(1 - clamp01(row.mtm_price)) : clamp01(row.mtm_price);
      const mtmTs = typeof row.mtm_updated_at === 'number' && Number.isFinite(row.mtm_updated_at) ? row.mtm_updated_at : nowMs;
      const mtmScore = scorer.score(insight, mtmYesProb, mtmTs);
      insight.referenceValueFinal = mtmYesProb;
      insight.score = { ...mtmScore, isFinalScore: false, updatedTimeMs: mtmTs };
    }
    manager.addInsights([insight]);
  }

  const activeInsights = manager.getActiveInsights();
  const closedInsights = manager.getClosedInsights();
  const byArm = manager.getSummaryBySource().sort((a, b) => b.scoredInsights - a.scoredInsights);

  return {
    totalTrades: filtered.length,
    activeCount: activeInsights.length,
    closedCount: closedInsights.length,
    byArm,
    activeInsights,
    closedInsights,
  };
}
