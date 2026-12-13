import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { DevilArm } from './poly-devil-review';
import { getPaperDbPath } from './sqlite-paper-store';

export interface DevilArmStats {
  reviews: number;
  proceed: number;
  caution: number;
  kill: number;
  error: number;
  avgLatencyMs: number;
  linkedTrades: number;
  closedTrades: number;
  wins: number;
  realizedPnl: number;
  avgClvBps: number | null;
  closedBrier: number | null;
}

export interface DevilAbReport {
  available: boolean;
  dbPath: string;
  subagent: DevilArmStats;
  inline: DevilArmStats;
}

interface ReviewRawRow {
  id: string;
  market_id: string;
  arm: string;
  verdict: string;
  latency_ms: number;
  created_at: number;
}

interface TradeRawRow {
  id: string;
  market_id: string;
  status: string;
  pnl: number | null;
  est_prob: number | null;
  resolved_outcome: string | null;
  clv_bps: number | null;
  created_at: number;
}

function emptyArmStats(): DevilArmStats {
  return {
    reviews: 0,
    proceed: 0,
    caution: 0,
    kill: 0,
    error: 0,
    avgLatencyMs: 0,
    linkedTrades: 0,
    closedTrades: 0,
    wins: 0,
    realizedPnl: 0,
    avgClvBps: null,
    closedBrier: null,
  };
}

function buildArmStats(reviews: ReviewRawRow[], trades: TradeRawRow[], usedTradeIds: Set<string>): DevilArmStats {
  const s = emptyArmStats();
  if (reviews.length === 0) return s;
  let latencySum = 0;
  let clvSum = 0;
  let clvCount = 0;
  let brierSum = 0;
  let brierCount = 0;

  for (const r of reviews) {
    s.reviews += 1;
    // Sanitize non-finite latency_ms (text-typed rows can leak NaN via Number('abc'))
    const latency = Number(r.latency_ms || 0);
    if (Number.isFinite(latency)) latencySum += latency;
    const v = String(r.verdict || '').toUpperCase();
    if (v === 'PROCEED') s.proceed += 1;
    else if (v === 'CAUTION') s.caution += 1;
    else if (v === 'KILL') s.kill += 1;
    else s.error += 1;

    const matched = trades.find(
      (t) =>
        !usedTradeIds.has(t.id) &&
        t.market_id === r.market_id &&
        Number(t.created_at || 0) >= Number(r.created_at || 0) &&
        Number(t.created_at || 0) - Number(r.created_at || 0) <= 90 * 60 * 1000,
    );
    if (!matched) continue;
    usedTradeIds.add(matched.id);
    s.linkedTrades += 1;
    if (matched.clv_bps !== null && Number.isFinite(Number(matched.clv_bps))) {
      clvSum += Number(matched.clv_bps);
      clvCount += 1;
    }
    if (matched.status === 'closed') {
      s.closedTrades += 1;
      // Sanitize non-finite pnl (text-typed rows can leak NaN via Number('abc'))
      const pnl = Number(matched.pnl || 0);
      const safePnl = Number.isFinite(pnl) ? pnl : 0;
      s.realizedPnl = Math.round((s.realizedPnl + safePnl) * 100) / 100;
      if (safePnl > 0) s.wins += 1;
      if (
        matched.est_prob !== null &&
        Number.isFinite(Number(matched.est_prob)) &&
        (matched.resolved_outcome === 'YES' || matched.resolved_outcome === 'NO')
      ) {
        const y = matched.resolved_outcome === 'YES' ? 1 : 0;
        brierSum += (Number(matched.est_prob) - y) ** 2;
        brierCount += 1;
      }
    }
  }

  s.avgLatencyMs = Math.round(latencySum / s.reviews);
  s.avgClvBps = clvCount > 0 ? Math.round((clvSum / clvCount) * 100) / 100 : null;
  s.closedBrier = brierCount > 0 ? Math.round((brierSum / brierCount) * 10000) / 10000 : null;
  return s;
}

export function computeDevilAbReport(dbPath = getPaperDbPath()): DevilAbReport {
  if (!fs.existsSync(dbPath)) {
    return { available: false, dbPath, subagent: emptyArmStats(), inline: emptyArmStats() };
  }
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: 3000 });
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    const reviews = tables.has('poly_devil_reviews')
      ? (db
          .prepare(
            'SELECT id, market_id, arm, verdict, latency_ms, created_at FROM poly_devil_reviews WHERE COALESCE(is_probe, 0) = 0 ORDER BY created_at ASC',
          )
          .all() as unknown as ReviewRawRow[])
      : [];
    const trades = tables.has('paper_trades_v3')
      ? (db
          .prepare(
            "SELECT id, market_id, status, pnl, est_prob, resolved_outcome, clv_bps, created_at FROM paper_trades_v3 WHERE COALESCE(mode, 'active') != 'shadow' ORDER BY created_at ASC",
          )
          .all() as unknown as TradeRawRow[])
      : [];

    const byArm = (arm: DevilArm): ReviewRawRow[] => reviews.filter((r) => r.arm === arm);
    const usedTradeIds = new Set<string>();
    return {
      available: true,
      dbPath,
      subagent: buildArmStats(byArm('subagent'), trades, usedTradeIds),
      inline: buildArmStats(byArm('inline'), trades, usedTradeIds),
    };
  } finally {
    db.close();
  }
}

export function formatDevilAbReport(report: DevilAbReport): string {
  const fmtArm = (name: string, a: DevilArmStats): string =>
    `${name}: reviews=${a.reviews} (P=${a.proceed} C=${a.caution} K=${a.kill} E=${a.error}) | avgLatency=${a.avgLatencyMs}ms | linked=${a.linkedTrades} closed=${a.closedTrades} wins=${a.wins} pnl=$${a.realizedPnl.toFixed(2)} avgClv=${a.avgClvBps ?? 'na'}bps brier=${a.closedBrier ?? 'na'}`;
  return [
    `Devil A/B Telemetry (available=${report.available}, excludes is_probe=1):`,
    `  ${fmtArm('subagent', report.subagent)}`,
    `  ${fmtArm('inline  ', report.inline)}`,
  ].join('\n');
}
