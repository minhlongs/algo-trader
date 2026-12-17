/**
 * SQLite Paper Store — Trade Mutations Module
 *
 * Extracted from sqlite-paper-store.ts to reduce LOC and improve separation of concerns.
 * Handles all write operations on trades: resolution, mark-to-market updates, and early exits.
 */

import { DatabaseSync } from 'node:sqlite';
import type { PaperTradeResolution } from './sqlite-paper-store-types';
import { validateResolution, validateEarlyExit } from './sqlite-paper-store-validation';
import { deriveRealizedClvBps, isClvConvergenceZone } from './sqlite-paper-store-clv';

/**
 * Close an open trade with its real resolution. Returns false when the trade
 * is unknown or already closed (resolution is idempotent).
 */
export function markResolved(db: DatabaseSync, id: string, res: PaperTradeResolution): boolean {
  validateResolution(id, res);
  const result = db
    .prepare(
      `UPDATE paper_trades_v3
       SET status = 'closed', exit_price = ?, pnl = ?, closed_at = ?,
           resolution_source = ?, resolved_outcome = ?, exit_reason = 'clob-resolved'
       WHERE id = ? AND status = 'open'`
    )
    .run(res.exitPrice, res.pnl, res.resolvedAt, res.resolutionSource, res.outcome, id);
  return Number(result.changes) > 0;
}

/**
 * Backfill `resolved_outcome` and `resolution_source` onto an ALREADY-CLOSED
 * trade (e.g. closed early via stop-loss, take-profit, or capital-rotation)
 * once its underlying market settles to YES/NO.
 *
 * Strictly read-only on realized P&L fields: NEVER modifies `pnl`, `exit_price`,
 * `closed_at`, `exit_reason`, or `status`. Idempotent (`resolved_outcome IS NULL`).
 */
export function backfillResolvedOutcome(
  db: DatabaseSync,
  id: string,
  res: { outcome: 'YES' | 'NO'; resolutionSource: string },
): boolean {
  if (res.outcome !== 'YES' && res.outcome !== 'NO') {
    throw new Error(`Invalid backfill resolution outcome ${String(res.outcome)} for "${id}" — must be 'YES' or 'NO'`);
  }
  const source = typeof res.resolutionSource === 'string' ? res.resolutionSource.trim() : '';
  if (!source) {
    throw new Error(`Invalid backfill resolutionSource for "${id}" — must be non-empty`);
  }
  const result = db
    .prepare(
      `UPDATE paper_trades_v3
       SET resolved_outcome = ?, resolution_source = COALESCE(NULLIF(resolution_source, ''), ?)
       WHERE id = ? AND status = 'closed' AND (resolved_outcome IS NULL OR resolved_outcome = '')`,
    )
    .run(res.outcome, source, id);
  return Number(result.changes) > 0;
}

/** Update live CLOB mark-to-market price, unrealized P&L, and pre-convergence CLV bps on an open trade. */
export function updateTradeMtm(
  db: DatabaseSync,
  id: string,
  mtm: { mtmPrice: number; mtmPnl: number; clvBps: number; updatedAt: number },
): boolean {
  const freezeClv = isClvConvergenceZone(mtm.mtmPrice);
  const result = freezeClv
    ? db
        .prepare(
          `UPDATE paper_trades_v3
           SET mtm_price = ?, mtm_pnl = ?, clv_bps = COALESCE(clv_bps, ?), mtm_updated_at = ?
           WHERE id = ? AND status = 'open'`,
        )
        .run(mtm.mtmPrice, mtm.mtmPnl, mtm.clvBps, mtm.updatedAt, id)
    : db
        .prepare(
          `UPDATE paper_trades_v3
           SET mtm_price = ?, mtm_pnl = ?, clv_bps = ?, mtm_updated_at = ?
           WHERE id = ? AND status = 'open'`,
        )
        .run(mtm.mtmPrice, mtm.mtmPnl, mtm.clvBps, mtm.updatedAt, id);
  return Number(result.changes) > 0;
}

/**
 * Close an open trade early into live CLOB bid liquidity before market resolution.
 *
 * PM-LIVE-V5TIE: `clv_bps` is normally only written by `updateTradeMtm`, which
 * is gated to `status = 'open'` — so without an explicit `mid` here the column
 * freezes at the last pre-close MTM tick and understates the realized closing
 * line. Pass `mid` (the book mid the exit was priced from) whenever the caller
 * observed one; the realized CLV is then re-stamped on the closed row.
 *
 * `mid` is intentionally OPTIONAL rather than derived from `exitPrice`: the
 * bandit's Zombie-Resurrection promotion gate counts a CLV *sample* only for
 * rows with a finite `clv_bps`, so synthesizing one here would fabricate
 * promotion evidence for trades that were never marked.
 */
export function closeEarly(
  db: DatabaseSync,
  id: string,
  payload: { exitPrice: number; pnl: number; reason: string; closedAt: number; mid?: number | null; exitTakerFee?: number | null },
): boolean {
  validateEarlyExit(id, payload);
  // entry_price is read from the row itself, never from the caller: the caller
  // supplies only the observed mid, so a stale in-memory row can't skew CLV.
  const row = db
    .prepare(`SELECT entry_price, clv_bps FROM paper_trades_v3 WHERE id = ? AND status = 'open'`)
    .get(id) as { entry_price: number; clv_bps: number | null } | undefined;
  const realizedClvBps = deriveRealizedClvBps(row?.entry_price ?? Number.NaN, payload.mid, {
    priorClvBps: row?.clv_bps ?? null,
  });
  const exitFee =
    typeof payload.exitTakerFee === 'number' && Number.isFinite(payload.exitTakerFee) && payload.exitTakerFee >= 0
      ? Math.round(payload.exitTakerFee * 10_000) / 10_000
      : null;
  const result = db
    .prepare(
      `UPDATE paper_trades_v3
       SET status = 'closed', exit_price = ?, pnl = ?, closed_at = ?,
           resolution_source = 'clob-early-exit', exit_reason = ?, mtm_price = ?, mtm_pnl = ?
           ${realizedClvBps !== null ? ', clv_bps = ?' : ''}
           ${exitFee !== null ? ', taker_fee = ROUND(COALESCE(taker_fee, 0) + ?, 4)' : ''}
       WHERE id = ? AND status = 'open'`,
    )
    .run(
      payload.exitPrice,
      payload.pnl,
      payload.closedAt,
      payload.reason,
      payload.exitPrice,
      payload.pnl,
      ...(realizedClvBps !== null ? [realizedClvBps] : []),
      ...(exitFee !== null ? [exitFee] : []),
      id,
    );
  return Number(result.changes) > 0;
}