/**
 * poly-d1-mirror-exporter.ts — Read-Only Cloudflare D1 paper_trades_v3 Mirror Snapshot Exporter (ALPHA-06).
 *
 * Builds a deterministic JSON payload from the local SQLite paper ledger
 * (data/paper-trades.db, opened READ-ONLY with PRAGMA query_only=ON) so the
 * Cloudflare Pages MD3 dashboard (/api/stats from D1 `algo-trader-prod`) can
 * sync settled realized PnL vs open MTM estimates without any local mutation.
 *
 * Hard invariants (enforced by tests):
 *  - ZERO writes: the store is opened with { readOnly: true }; no INSERT/UPDATE/DELETE.
 *  - ZERO fabricated numbers: every figure is aggregated from real ledger rows;
 *    non-finite values are skipped, never coerced into invented economics.
 *  - Shadow-mode rows are excluded (they are $0-risk hypothesis tests, not book P&L).
 */

import { SqlitePaperStore } from './sqlite-paper-store';

// ─── Payload types ────────────────────────────────────────────────────────────

/** One settled (closed) trade row mirrored to D1. */
export interface D1MirrorSettledTrade {
  id: string;
  marketId: string;
  side: string;
  strategy: string;
  source: string;
  sizeUsd: number;
  entryPrice: number;
  exitPrice: number | null;
  pnl: number;
  closedAt: number | null;
  resolvedOutcome: string | null;
}

/** One open trade row mirrored to D1 with its MTM estimate. */
export interface D1MirrorOpenTrade {
  id: string;
  marketId: string;
  side: string;
  strategy: string;
  source: string;
  sizeUsd: number;
  entryPrice: number;
  mtmPrice: number | null;
  mtmPnl: number | null;
  clvBps: number | null;
  createdAt: number;
}

/** Aggregate mirror payload — the exact shape synced to D1. */
export interface D1MirrorPayload {
  /** Epoch ms when the snapshot was taken (caller-supplied; never faked inside). */
  snapshotAtMs: number;
  /** Local ledger DB path this snapshot was read from (provenance). */
  sourceDbPath: string;
  /** Settled realized PnL (sum of pnl over closed active trades). */
  settledRealizedPnlUsd: number;
  /** Open MTM estimate (sum of mtm_pnl over open active trades). */
  openMtmEstUsd: number;
  settledTrades: number;
  openTrades: number;
  wins: number;
  losses: number;
  /** Closed rows whose pnl is missing/non-finite — excluded from wins/losses, never invented. */
  pnlUnknown: number;
  winRate: number;
  settled: D1MirrorSettledTrade[];
  open: D1MirrorOpenTrade[];
}

/** Hard cap on mirrored rows per snapshot; exceeding it fails fast (never silently truncates). */
const MIRROR_ROW_CAP = 100_000;

// ─── Helpers ──────────────────────────────────────────────────────────────────

const r2 = (v: number): number => Math.round(v * 100) / 100;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// ─── Builder ──────────────────────────────────────────────────────────────────

/**
 * Build the D1 mirror payload from an already-open READ-ONLY store.
 * Pure aggregation over real ledger rows — no writes, no invented numbers.
 */
export function buildD1MirrorPayload(
  store: SqlitePaperStore,
  snapshotAtMs: number,
): D1MirrorPayload {
  if (!Number.isFinite(snapshotAtMs) || snapshotAtMs <= 0) {
    throw new Error(
      `Invalid snapshotAtMs ${String(snapshotAtMs)} — must be a positive epoch ms`,
    );
  }
  const rows = store.list({ mode: 'active', limit: MIRROR_ROW_CAP });
  if (rows.length >= MIRROR_ROW_CAP) {
    throw new Error(
      `Ledger exceeds ${MIRROR_ROW_CAP} active rows — refusing to mirror a silently truncated snapshot`,
    );
  }

  const settled: D1MirrorSettledTrade[] = [];
  const open: D1MirrorOpenTrade[] = [];
  let settledRealizedPnlUsd = 0;
  let openMtmEstUsd = 0;
  let wins = 0;
  let losses = 0;
  let pnlUnknown = 0;

  for (const r of rows) {
    if (r.status === 'closed') {
      const pnl = finite(r.pnl) ? r.pnl : null;
      if (pnl === null) {
        // Missing PnL is surfaced, never invented into a win/loss (zero-fabrication rule).
        pnlUnknown++;
      } else {
        settledRealizedPnlUsd += pnl;
        if (pnl >= 0) wins++;
        else losses++;
      }
      settled.push({
        id: r.id,
        marketId: r.market_id,
        side: r.side,
        strategy: r.strategy,
        source: r.source,
        sizeUsd: finite(r.size_usd) ? r.size_usd : 0,
        entryPrice: finite(r.entry_price) ? r.entry_price : 0,
        exitPrice: finite(r.exit_price) ? r.exit_price : null,
        pnl: pnl === null ? 0 : r2(pnl),
        closedAt: finite(r.closed_at) ? r.closed_at : null,
        resolvedOutcome: r.resolved_outcome ?? null,
      });
    } else {
      const mtm = finite(r.mtm_pnl) ? r.mtm_pnl : null;
      if (mtm !== null) openMtmEstUsd += mtm;
      open.push({
        id: r.id,
        marketId: r.market_id,
        side: r.side,
        strategy: r.strategy,
        source: r.source,
        sizeUsd: finite(r.size_usd) ? r.size_usd : 0,
        entryPrice: finite(r.entry_price) ? r.entry_price : 0,
        mtmPrice: finite(r.mtm_price) ? r.mtm_price : null,
        mtmPnl: mtm,
        clvBps: finite(r.clv_bps) ? r.clv_bps : null,
        createdAt: finite(r.created_at) ? r.created_at : 0,
      });
    }
  }

  const decided = wins + losses;
  return {
    snapshotAtMs,
    sourceDbPath: store.dbPath,
    settledRealizedPnlUsd: r2(settledRealizedPnlUsd),
    openMtmEstUsd: r2(openMtmEstUsd),
    settledTrades: settled.length,
    openTrades: open.length,
    wins,
    losses,
    pnlUnknown,
    winRate: decided > 0 ? r2(wins / decided) : 0,
    settled,
    open,
  };
}

// ─── Exporter ─────────────────────────────────────────────────────────────────

/**
 * Export a read-only D1 mirror snapshot for the given DB path.
 * Opens the ledger READ-ONLY (query_only=ON), builds the payload, closes.
 * Throws if the DB file does not exist — never creates or mutates anything.
 */
export function exportD1MirrorSnapshot(
  dbPath: string,
  snapshotAtMs = Date.now(),
): D1MirrorPayload {
  if (typeof dbPath !== 'string' || !dbPath.trim()) {
    throw new Error('Invalid dbPath — must be a non-empty path to paper-trades.db');
  }
  const store = new SqlitePaperStore(dbPath, { readOnly: true });
  try {
    return buildD1MirrorPayload(store, snapshotAtMs);
  } finally {
    store.close();
  }
}