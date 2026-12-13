/**
 * SQLite Paper Store Analytics Helpers
 *
 * Brier calibration scoring, theme exposure aggregation, and stats computation.
 */

import type {
  CalibrationBucket,
  PaperStoreStats,
  ThemeExposure,
} from './sqlite-paper-store-types';

/**
 * Compute Brier calibration scorecard from closed trade rows.
 * Returns scoredCount, brierScore, and calibration buckets.
 */
export function computeBrierScorecard(
  closedRows: Array<{ est_prob: number | null; resolved_outcome: 'YES' | 'NO' }>,
): {
  scoredCount: number;
  brierScore: number | null;
  buckets: CalibrationBucket[];
} {
  const binDefs: Array<{ label: string; min: number; max: number }> = [
    { label: '0.00-0.20', min: 0.0, max: 0.2 },
    { label: '0.20-0.40', min: 0.2, max: 0.4 },
    { label: '0.40-0.60', min: 0.4, max: 0.6 },
    { label: '0.60-0.80', min: 0.6, max: 0.8 },
    { label: '0.80-1.00', min: 0.8, max: 1.0001 },
  ];
  const binAccum = binDefs.map((b) => ({ label: b.label, count: 0, sumPred: 0, sumActual: 0 }));

  let scoredCount = 0;
  let brierSum = 0;
  for (const r of closedRows) {
    if (typeof r.est_prob !== 'number' || !Number.isFinite(r.est_prob)) continue;
    if (r.est_prob <= 0 || r.est_prob >= 1) continue;
    const y = r.resolved_outcome === 'YES' ? 1 : 0;
    scoredCount++;
    brierSum += (r.est_prob - y) ** 2;

    const idx = binDefs.findIndex((b) => r.est_prob! >= b.min && r.est_prob! < b.max);
    if (idx >= 0) {
      binAccum[idx].count++;
      binAccum[idx].sumPred += r.est_prob;
      binAccum[idx].sumActual += y;
    }
  }

  const buckets: CalibrationBucket[] = binAccum
    .filter((b) => b.count > 0)
    .map((b) => {
      const avgPredictedYes = Number((b.sumPred / b.count).toFixed(4));
      const actualYesRate = Number((b.sumActual / b.count).toFixed(4));
      return {
        label: b.label,
        count: b.count,
        avgPredictedYes,
        actualYesRate,
        gap: Number((avgPredictedYes - actualYesRate).toFixed(4)),
      };
    });

  return {
    scoredCount,
    brierScore: scoredCount > 0 ? Number((brierSum / scoredCount).toFixed(4)) : null,
    buckets,
  };
}

/**
 * Aggregate open trades by theme (untagged rows grouped under 'untagged').
 */
export function aggregateThemeExposure(
  rows: Array<{ theme: string | null; size_usd: number }>,
): Record<string, ThemeExposure> {
  const out: Record<string, ThemeExposure> = {};
  for (const r of rows) {
    const key = r.theme && r.theme.trim() ? r.theme.trim().toLowerCase() : 'untagged';
    if (!out[key]) out[key] = { count: 0, exposureUsd: 0 };
    out[key].count++;
    out[key].exposureUsd = Number((out[key].exposureUsd + (r.size_usd ?? 0)).toFixed(2));
  }
  return out;
}

/**
 * Compute aggregate stats from trade rows.
 */
export function computeStats(
  rows: Array<{ status: string; pnl: number | null; source: string }>,
): PaperStoreStats {
  const stats: PaperStoreStats = {
    total: rows.length,
    open: 0,
    closed: 0,
    wins: 0,
    losses: 0,
    totalPnl: 0,
    winRate: 0,
    bySource: {},
  };
  for (const r of rows) {
    if (!stats.bySource[r.source]) stats.bySource[r.source] = { trades: 0, closed: 0, pnl: 0 };
    stats.bySource[r.source].trades++;
    if (r.status === 'open') {
      stats.open++;
      continue;
    }
    stats.closed++;
    stats.bySource[r.source].closed++;
    const pnl = r.pnl ?? 0;
    stats.totalPnl += pnl;
    stats.bySource[r.source].pnl += pnl;
    if (pnl >= 0) stats.wins++;
    else stats.losses++;
  }
  const decided = stats.wins + stats.losses;
  stats.winRate = decided > 0 ? stats.wins / decided : 0;
  return stats;
}