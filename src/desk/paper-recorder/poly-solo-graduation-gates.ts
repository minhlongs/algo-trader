import type { DatabaseSync } from 'node:sqlite';
import { normalizeEventDedupeKey } from './poly-rea-fast-fail';
export { evaluateSingleArmGoLiveGate, normalizeEventDedupeKey } from './poly-rea-fast-fail';

export interface GraduationGateResult {
  id: string;
  label: string;
  passed: boolean;
  actual: number | string | null;
  threshold: string;
  detail: string;
}

export interface AnonymizedTradeTelemetryRow {
  strategy_arm: string;
  side: 'YES' | 'NO';
  entry_price_bucket: string;
  execution_style: 'MAKER' | 'TAKER';
  hold_minutes: number | null;
  clv_bps: number | null;
  brier_sq_err: number | null;
  realized_roi_bps: number | null;
  exit_reason: string | null;
  code_sha: string;
}

export interface SoloPostMortemReport {
  schemaVersion: 'solo-high-quant-v1';
  generatedAtIso: string;
  codeSha: string;
  sinceMs: number | null;
  readyForFleetDistribution: boolean;
  passedCount: number;
  totalGates: 7;
  gates: GraduationGateResult[];
  anonymizedRows: AnonymizedTradeTelemetryRow[];
}

export interface SoloGraduationOptions {
  sinceMs?: number;
  codeSha?: string;
  assumedBankrollUsd?: number;
}

interface RawTradeRow {
  id: string; market_id: string; side: 'YES' | 'NO'; size_usd: number; entry_price: number;
  pnl: number | null; strategy: string; source: string; status: string; created_at: number;
  closed_at: number | null; resolution_source: string | null; resolved_outcome: string | null;
  est_prob: number | null; clv_bps: number | null; exit_reason: string | null;
}

const FIVE_MIN_MS = 300_000;
const DAY_MS = 86_400_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;

function priceBucket(p: number): string {
  if (p < 0.2) return '0.00-0.19';
  if (p < 0.4) return '0.20-0.39';
  if (p < 0.6) return '0.40-0.59';
  if (p < 0.8) return '0.60-0.79';
  return '0.80-1.00';
}

function loadFilledAmbushIds(db: DatabaseSync): Set<string> {
  const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='poly_maker_ambushes'").get() as { name?: string } | undefined;
  if (!tbl?.name) return new Set();
  const rows = db.prepare("SELECT filled_trade_id FROM poly_maker_ambushes WHERE status = 'filled' AND filled_trade_id IS NOT NULL").all() as Array<{ filled_trade_id: string }>;
  return new Set(rows.map((r) => r.filled_trade_id));
}

function isMakerTrade(row: RawTradeRow, ambushIds: Set<string>): boolean {
  if (ambushIds.has(row.id)) return true;
  const hay = `${row.source} ${row.resolution_source ?? ''} ${row.strategy}`.toLowerCase();
  return hay.includes('maker') || hay.includes('ambush');
}

export function evaluateSoloGraduationGates(
  db: DatabaseSync,
  options: SoloGraduationOptions = {},
): SoloPostMortemReport {
  const sinceMs = typeof options.sinceMs === 'number' && Number.isFinite(options.sinceMs) ? options.sinceMs : null;
  const codeSha = (options.codeSha ?? 'unknown').trim() || 'unknown';
  const baseEquity = typeof options.assumedBankrollUsd === 'number' && options.assumedBankrollUsd > 0 ? options.assumedBankrollUsd : 1000;

  const cols = 'id, market_id, side, size_usd, entry_price, pnl, strategy, source, status, created_at, closed_at, resolution_source, resolved_outcome, est_prob, clv_bps, exit_reason';
  const sql = sinceMs !== null
    ? `SELECT ${cols} FROM paper_trades_v3 WHERE mode = 'active' AND created_at >= ? ORDER BY created_at ASC`
    : `SELECT ${cols} FROM paper_trades_v3 WHERE mode = 'active' ORDER BY created_at ASC`;

  const trades = (sinceMs !== null ? db.prepare(sql).all(sinceMs) : db.prepare(sql).all()) as unknown as RawTradeRow[];
  const ambushIds = loadFilledAmbushIds(db);

  const settled = trades.filter((t) => t.resolved_outcome !== null && t.resolved_outcome !== '');
  // Deduplicate settledCount by canonical event_id (collapsing NegRisk sister markets),
  // while computing stake-weighted Brier per distinct market_id so sister markets with
  // different YES/NO outcomes never mix into the same Brier bucket.
  const settledEvents = new Set<string>();
  const settledByMarketId = new Map<string, { eventKey: string; outcome: 0 | 1; probSum: number; probWeight: number }>();
  for (const t of settled) {
    const out = (t.resolved_outcome ?? '').toUpperCase();
    if (out !== 'YES' && out !== 'NO') continue;
    const eventKey = normalizeEventDedupeKey(t);
    settledEvents.add(eventKey);
    const rawMarketKey = (t.market_id ?? '').trim().toLowerCase() || t.id;
    const w = typeof t.size_usd === 'number' && Number.isFinite(t.size_usd) && t.size_usd > 0 ? t.size_usd : 1;
    let bucket = settledByMarketId.get(rawMarketKey);
    if (!bucket) {
      bucket = { eventKey, outcome: out === 'YES' ? 1 : 0, probSum: 0, probWeight: 0 };
      settledByMarketId.set(rawMarketKey, bucket);
    }
    if (typeof t.est_prob === 'number' && Number.isFinite(t.est_prob) && t.est_prob > 0 && t.est_prob < 1) {
      bucket.probSum += t.est_prob * w;
      bucket.probWeight += w;
    }
  }
  const settledCount = settledEvents.size;
  const brierByEvent = new Map<string, number[]>();
  for (const bucket of settledByMarketId.values()) {
    if (bucket.probWeight > 0) {
      const avgProb = bucket.probSum / bucket.probWeight;
      const sqErr = (avgProb - bucket.outcome) ** 2;
      const arr = brierByEvent.get(bucket.eventKey) ?? [];
      arr.push(sqErr);
      brierByEvent.set(bucket.eventKey, arr);
    }
  }
  const brierErrors: number[] = [];
  for (const errs of brierByEvent.values()) {
    brierErrors.push(errs.reduce((a, b) => a + b, 0) / errs.length);
  }
  const brierScore = settledCount >= 30 && brierErrors.length >= 30
    ? Number((brierErrors.reduce((a, b) => a + b, 0) / brierErrors.length).toFixed(4))
    : null;

  const closed = trades
    .filter((t) => t.status === 'closed' && typeof t.pnl === 'number' && Number.isFinite(t.pnl))
    .sort((a, b) => (a.closed_at ?? a.created_at) - (b.closed_at ?? b.created_at));
  const netPnl = closed.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const closedStake = closed.reduce((s, t) => s + (t.size_usd > 0 ? t.size_usd : 0), 0);
  const roiPct = closedStake > 0 ? round2((netPnl / closedStake) * 100) : 0;

  let equity = baseEquity;
  let peak = baseEquity;
  let maxDdPct = 0;
  for (const t of closed) {
    equity += t.pnl ?? 0;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;
  }
  maxDdPct = round2(maxDdPct);

  const clvVals = trades.map((t) => t.clv_bps).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const avgClvBps = clvVals.length > 0 ? round2(clvVals.reduce((a, b) => a + b, 0) / clvVals.length) : null;

  const makerCount = trades.filter((t) => isMakerTrade(t, ambushIds)).length;
  const makerSharePct = trades.length > 0 ? round2((makerCount / trades.length) * 100) : 0;

  let rapidSlCount = 0;
  let dupChurnCount = 0;
  for (const t of trades) {
    const reason = (t.exit_reason ?? '').toLowerCase();
    if (reason === 'stop-loss' && t.closed_at !== null && t.closed_at - t.created_at < FIVE_MIN_MS) rapidSlCount++;
    if ((reason === 'stop-loss' || reason === 'thesis-broken') && t.closed_at !== null) {
      const reentered = trades.some(
        (o) => o.id !== t.id && o.market_id === t.market_id && o.created_at >= t.closed_at! && o.created_at - t.closed_at! <= DAY_MS,
      );
      if (reentered) dupChurnCount++;
    }
  }
  const rapidSlPct = closed.length > 0 ? round2((rapidSlCount / closed.length) * 100) : 0;

  const gates: GraduationGateResult[] = [
    { id: 'settled_count', label: 'Settled Active Trades', passed: settledCount >= 30, actual: settledCount, threshold: '>= 30', detail: `${settledCount} settled active trade(s)` },
    { id: 'brier_score', label: 'Brier Score', passed: brierScore !== null && brierScore <= 0.18, actual: brierScore, threshold: '<= 0.18 (n>=30)', detail: brierScore !== null ? `Brier ${brierScore.toFixed(4)} (n=${brierErrors.length})` : 'insufficient settled samples' },
    { id: 'realized_roi_pct', label: 'Realized ROI %', passed: closed.length > 0 && netPnl > 0 && roiPct >= 3.0, actual: roiPct, threshold: '> 0 PnL & >= +3.0%', detail: `ROI ${roiPct >= 0 ? '+' : ''}${roiPct.toFixed(2)}% across ${closed.length} closed` },
    { id: 'avg_clv_bps', label: 'Average CLV (bps)', passed: avgClvBps !== null && avgClvBps > 50, actual: avgClvBps, threshold: '> +50 bps', detail: avgClvBps !== null ? `${avgClvBps >= 0 ? '+' : ''}${avgClvBps} bps (n=${clvVals.length})` : 'no CLV samples' },
    { id: 'maker_fill_share_pct', label: 'Maker Fill Share %', passed: trades.length > 0 && makerSharePct >= 40, actual: makerSharePct, threshold: '>= 40%', detail: `${makerCount}/${trades.length} (${makerSharePct.toFixed(1)}%) maker fills` },
    { id: 'exit_discipline', label: 'Exit Discipline', passed: trades.length > 0 && rapidSlCount === 0 && dupChurnCount === 0, actual: `rapidSL=${rapidSlPct}%, churn=${dupChurnCount}`, threshold: '0% SL<5m & 0 24h churn', detail: `rapidSL=${rapidSlCount} (${rapidSlPct}%), 24hChurn=${dupChurnCount}` },
    { id: 'max_drawdown_pct', label: 'Max Realized Drawdown %', passed: closed.length > 0 && maxDdPct <= 10, actual: maxDdPct, threshold: '<= 10.0%', detail: `peak-to-trough ${maxDdPct.toFixed(2)}%` },
  ];

  const anonymizedRows: AnonymizedTradeTelemetryRow[] = trades.map((t) => {
    const out = (t.resolved_outcome ?? '').toUpperCase();
    const brierSq = (out === 'YES' || out === 'NO') && typeof t.est_prob === 'number' && Number.isFinite(t.est_prob)
      ? Number(((t.est_prob - (out === 'YES' ? 1 : 0)) ** 2).toFixed(4))
      : null;
    return {
      strategy_arm: t.strategy,
      side: t.side,
      entry_price_bucket: priceBucket(t.entry_price),
      execution_style: isMakerTrade(t, ambushIds) ? 'MAKER' : 'TAKER',
      hold_minutes: t.closed_at !== null ? Number(((t.closed_at - t.created_at) / 60_000).toFixed(1)) : null,
      clv_bps: typeof t.clv_bps === 'number' && Number.isFinite(t.clv_bps) ? Math.round(t.clv_bps) : null,
      brier_sq_err: brierSq,
      realized_roi_bps: t.status === 'closed' && typeof t.pnl === 'number' && t.size_usd > 0 ? Math.round((t.pnl / t.size_usd) * 10_000) : null,
      exit_reason: t.exit_reason ?? null,
      code_sha: codeSha,
    };
  });

  const passedCount = gates.filter((g) => g.passed).length;
  return {
    schemaVersion: 'solo-high-quant-v1',
    generatedAtIso: new Date().toISOString(),
    codeSha,
    sinceMs,
    readyForFleetDistribution: passedCount === 7,
    passedCount,
    totalGates: 7,
    gates,
    anonymizedRows,
  };
}

export function formatSoloPostMortemTable(report: SoloPostMortemReport): string {
  const verdict = report.readyForFleetDistribution ? 'READY FOR FLEET' : 'BLOCKED (HOLD SOLO)';
  const lines = [
    `=== SOLO HIGH QUANT POST-MORTEM (${report.passedCount}/${report.totalGates} GATES) — ${verdict} ===`,
    `Schema: ${report.schemaVersion} | CodeSHA: ${report.codeSha} | Rows: ${report.anonymizedRows.length}`,
    '─'.repeat(78),
    ...report.gates.map((g) => `[${g.passed ? 'PASS' : 'FAIL'}] ${g.label.padEnd(24)} | ${String(g.actual ?? 'n/a').padEnd(20)} | req: ${g.threshold}`),
  ];
  return lines.join('\n') + '\n';
}
