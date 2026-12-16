/**
 * poly-tearsheet-exporter.ts — Proof-of-Edge Tearsheet Generator for PolyKit.
 *
 * Bridges live SQLite `paper_trades_v3` rows through QuantConnect/Lean
 * `TradeBuilder` + `StatisticsBuilder` + `buildTearsheetReport` and appends
 * per-arm `InsightSourceSummary` (Brier score & CLV bps) from
 * `poly-insight-ledger-bridge.ts`.
 */

import {
  buildPortfolioStatistics,
  buildTearsheetReport,
  buildTradeStatistics,
  computeDrawdownMetrics,
  escapeHtml,
  TradeBuilder,
  type ClosedTrade,
  type EquityPoint,
  type ReportElement,
  type TearsheetReport,
} from '../../shared/analytics';
import type { InsightSourceSummary } from '../../signal/insights';
import { buildPolyInsightLedgerSummary } from './poly-insight-ledger-bridge';
import type { PaperTradeRow } from './sqlite-paper-store-types';

export interface PolyTearsheetOptions {
  title?: string;
  initialBankrollUsd?: number;
  mode?: 'active' | 'shadow' | 'all';
  nTrials?: number;
  nowMs?: number;
}

export interface PolyTearsheetBundle {
  report: TearsheetReport;
  closedTrades: ClosedTrade[];
  armInsights: InsightSourceSummary[];
  counts: {
    totalRows: number;
    activeClosed: number;
    shadowClosed: number;
    openRows: number;
    wins: number;
    losses: number;
  };
}

class ArmInsightsReportElement implements ReportElement {
  readonly id = 'armInsights';
  readonly title = 'Per-Arm Binary Insights (Brier & CLV)';

  constructor(private readonly summaries: readonly InsightSourceSummary[]) {}

  toJson(): Record<string, unknown> {
    return {
      armCount: this.summaries.length,
      arms: this.summaries.map((s) => ({
        strategyArm: s.sourceModel,
        totalInsights: s.totalInsights,
        scoredInsights: s.scoredInsights,
        activeInsights: s.activeInsights,
        avgBrierScore: s.avgBrierScore,
        avgClvBps: s.avgClvBps,
        hitRate: s.hitRate,
      })),
    };
  }

  toMarkdown(): string {
    if (this.summaries.length === 0) return `## ${this.title}\n\n_No scored insights yet._`;
    const rows = [
      `## ${this.title}`,
      '',
      '| Strategy Arm | Scored | Active | Brier | Avg CLV (bps) | Hit Rate |',
      '|---|---:|---:|---:|---:|---:|',
      ...this.summaries.map((s) => {
        const brier = s.avgBrierScore !== null ? s.avgBrierScore.toFixed(4) : 'n/a';
        const clv = s.avgClvBps !== null ? `${s.avgClvBps >= 0 ? '+' : ''}${s.avgClvBps.toFixed(1)}` : 'n/a';
        const safeArm = String(s.sourceModel).replace(/[\r\n|]+/g, ' ').trim() || 'unknown';
        return `| ${safeArm} | ${s.scoredInsights} | ${s.activeInsights} | ${brier} | ${clv} | ${(s.hitRate * 100).toFixed(1)}% |`;
      }),
    ];
    return rows.join('\n');
  }

  toHtml(): string {
    if (this.summaries.length === 0) return `<section><h2>${escapeHtml(this.title)}</h2><p>No scored insights yet.</p></section>`;
    const body = this.summaries
      .map((s) => {
        const brier = s.avgBrierScore !== null ? s.avgBrierScore.toFixed(4) : 'n/a';
        const clv = s.avgClvBps !== null ? `${s.avgClvBps >= 0 ? '+' : ''}${s.avgClvBps.toFixed(1)}` : 'n/a';
        return `<tr><td>${escapeHtml(s.sourceModel)}</td><td>${s.scoredInsights}</td><td>${s.activeInsights}</td><td>${brier}</td><td>${clv}</td><td>${(s.hitRate * 100).toFixed(1)}%</td></tr>`;
      })
      .join('');
    return `<section><h2>${escapeHtml(this.title)}</h2><table><thead><tr><th>Strategy Arm</th><th>Scored</th><th>Active</th><th>Brier</th><th>Avg CLV (bps)</th><th>Hit Rate</th></tr></thead><tbody>${body}</tbody></table></section>`;
  }
}

function buildClosedTradesViaBuilder(rows: readonly PaperTradeRow[]): ClosedTrade[] {
  const builder = new TradeBuilder('FIFO');
  const closedRows = rows
    .filter(
      (r) =>
        r.status === 'closed' &&
        Number.isFinite(r.entry_price) &&
        r.entry_price > 0 &&
        Number.isFinite(r.size_usd) &&
        r.size_usd > 0,
    )
    .sort((a, b) => (a.closed_at ?? a.created_at) - (b.closed_at ?? b.created_at));

  for (const row of closedRows) {
    const qty = row.size_usd / Math.max(0.0001, row.entry_price);
    // `paper_trades_v3.taker_fee` stores a decimal rate (already baked into `entry_price` & `pnl`),
    // so pass `fee: 0` USD to TradeBuilder to avoid double-counting or unit mismatch.
    const exitPrice =
      typeof row.exit_price === 'number' && Number.isFinite(row.exit_price) && row.exit_price >= 0
        ? row.exit_price
        : typeof row.pnl === 'number' && Number.isFinite(row.pnl)
          ? Math.max(0, (row.size_usd + row.pnl) / Math.max(1e-9, qty))
          : row.entry_price;
    const entryTs = Number.isFinite(row.created_at) ? row.created_at : 0;
    const exitTs =
      typeof row.closed_at === 'number' && Number.isFinite(row.closed_at) && row.closed_at >= entryTs
        ? row.closed_at
        : entryTs + 1000;
    const sym = `${row.market_id}:${row.id}`;
    builder.processFill({ symbol: sym, side: 'BUY', quantity: qty, price: row.entry_price, fee: 0, timestampMs: entryTs, strategyArm: row.strategy });
    if (typeof row.mtm_price === 'number' && Number.isFinite(row.mtm_price) && row.mtm_price >= 0) {
      builder.setMarketPrice(sym, row.mtm_price);
    }
    builder.processFill({ symbol: sym, side: 'SELL', quantity: qty, price: exitPrice, fee: 0, timestampMs: exitTs, strategyArm: row.strategy });
  }
  return builder.getClosedTrades();
}

function buildEquityCurve(closedTrades: readonly ClosedTrade[], initialBankrollUsd: number, nowMs: number): EquityPoint[] {
  if (closedTrades.length === 0) {
    return [{ timestamp: nowMs, equity: initialBankrollUsd }];
  }
  const firstTs = Math.max(0, closedTrades[0].entryTimeMs - 1000);
  const points: EquityPoint[] = [{ timestamp: firstTs, equity: initialBankrollUsd }];
  let equity = initialBankrollUsd;
  for (const trade of closedTrades) {
    equity += trade.netPnl;
    points.push({ timestamp: trade.exitTimeMs, equity });
  }
  return points;
}

/**
 * Generate a complete PolyKit Proof-of-Edge Tearsheet (JSON, Markdown, HTML)
 * directly from `paper_trades_v3` rows.
 */
export function buildPolyTearsheetBundle(
  rows: readonly PaperTradeRow[],
  options: PolyTearsheetOptions = {},
): PolyTearsheetBundle {
  const mode = options.mode ?? 'all';
  const nowMs = options.nowMs ?? Date.now();
  const initialBankrollUsd = options.initialBankrollUsd ?? 1000;
  const filtered = rows.filter((r) => mode === 'all' || r.mode === mode);
  const closedTrades = buildClosedTradesViaBuilder(filtered);
  const equityCurve = buildEquityCurve(closedTrades, initialBankrollUsd, nowMs);
  const tradeStats = buildTradeStatistics(closedTrades);
  const portfolioStats = buildPortfolioStatistics(equityCurve, closedTrades, {
    nTrials: Math.max(1, options.nTrials ?? 1),
  });
  const drawdown = computeDrawdownMetrics(equityCurve);
  const insightLedger = buildPolyInsightLedgerSummary(filtered, { nowMs, mode });

  const report = buildTearsheetReport({
    title: options.title ?? `PolyKit Proof-of-Edge Tearsheet (${mode.toUpperCase()})`,
    generatedAt: new Date(nowMs).toISOString(),
    portfolio: portfolioStats,
    trades: tradeStats,
    drawdown,
    tradeForensicsBasis: 'fill_level',
    extraElements: [new ArmInsightsReportElement(insightLedger.byArm)],
  });

  const activeClosed = filtered.filter((r) => r.status === 'closed' && r.mode === 'active').length;
  const shadowClosed = filtered.filter((r) => r.status === 'closed' && r.mode === 'shadow').length;
  const openRows = filtered.filter((r) => r.status === 'open').length;
  const wins = closedTrades.filter((t) => t.netPnl > 0).length;
  const losses = closedTrades.filter((t) => t.netPnl < 0).length;

  return {
    report,
    closedTrades,
    armInsights: insightLedger.byArm,
    counts: { totalRows: filtered.length, activeClosed, shadowClosed, openRows, wins, losses },
  };
}
