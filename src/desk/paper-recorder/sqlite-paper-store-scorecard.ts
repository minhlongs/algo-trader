/**
 * SQLite Paper Store — Scorecard Assembly Module
 *
 * Extracted from sqlite-paper-store.ts to reduce LOC and improve separation of
 * concerns. Composes the calibration scorecard the desk cockpit, tournament tick,
 * and alpha scanners read: base stats + theme exposure + saturated-theme detection
 * + Brier buckets + daily/total realized P&L.
 *
 * Pure composition over already-extracted helpers (computeStats,
 * computeBrierScorecard, getOpenByTheme, getDailyRealizedPnl) plus one scoped
 * read for the closed-and-resolved rows the Brier score needs.
 */

import { DatabaseSync } from 'node:sqlite';
import type { PaperScorecard, PaperStoreStats, ThemeExposure } from './sqlite-paper-store-types';
import { computeBrierScorecard } from './sqlite-paper-store-analytics';

/**
 * Read the closed ACTIVE rows that carry a real market outcome, for Brier scoring.
 * Rows without a resolved outcome (unresolved, or shadow-mode) are excluded so the
 * calibration score reflects settled, real-money-equivalent trades only.
 */
export function selectScoredClosedRows(
  db: DatabaseSync,
): Array<{ est_prob: number | null; resolved_outcome: 'YES' | 'NO' }> {
  return db
    .prepare(
      "SELECT est_prob, resolved_outcome FROM paper_trades_v3 WHERE status = 'closed' AND COALESCE(mode, 'active') = 'active' AND resolved_outcome IN ('YES', 'NO')",
    )
    .all() as unknown as Array<{ est_prob: number | null; resolved_outcome: 'YES' | 'NO' }>;
}

/**
 * Assemble the full calibration scorecard from base stats, theme exposure, and
 * Brier buckets. `themeCap` is the open-position count at which a theme is
 * considered saturated (default 2); 'untagged' is never saturated.
 */
export function buildScorecard(
  db: DatabaseSync,
  base: PaperStoreStats,
  openByTheme: Record<string, ThemeExposure>,
  dailyRealizedPnl: number,
  themeCap = 2,
): PaperScorecard {
  const saturatedThemes = Object.entries(openByTheme)
    .filter(([k, v]) => k !== 'untagged' && v.count >= themeCap)
    .map(([k]) => k)
    .sort();
  const totalOpenExposureUsd = Number(
    Object.values(openByTheme)
      .reduce((acc, v) => acc + v.exposureUsd, 0)
      .toFixed(2),
  );

  const { scoredCount, brierScore, buckets } = computeBrierScorecard(selectScoredClosedRows(db));

  return {
    total: base.total,
    open: base.open,
    closed: base.closed,
    wins: base.wins,
    losses: base.losses,
    winRate: base.winRate,
    scoredCount,
    brierScore,
    buckets,
    openByTheme,
    saturatedThemes,
    totalOpenExposureUsd,
    dailyRealizedPnl: Number(dailyRealizedPnl.toFixed(2)),
    totalRealizedPnl: Number(base.totalPnl.toFixed(2)),
  };
}