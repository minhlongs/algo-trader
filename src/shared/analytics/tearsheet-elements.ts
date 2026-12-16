/**
 * Tearsheet Report Elements — Composable ReportElement Implementations
 *
 * Pure TypeScript elements rendering JSON, Markdown, and XSS-safe HTML.
 */

import type { TradeStatistics, PortfolioStatistics } from './statistics-builder';
import type { DrawdownMetrics } from './drawdown-metrics';

export type TradeForensicsBasis = 'fill_level' | 'daily_bucket_proxy';

export interface ReportElement {
  readonly id: string;
  readonly title: string;
  toJson(): Record<string, unknown>;
  toMarkdown(): string;
  toHtml(): string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const pct = (n: number): string => (Number.isFinite(n) ? `${(n * 100).toFixed(2)}%` : 'n/a');
const num = (n: number, digits = 2): string => (Number.isFinite(n) ? n.toFixed(digits) : 'n/a');
const usd = (n: number): string => (Number.isFinite(n) ? `$${n.toFixed(2)}` : 'n/a');

function renderTableMd(rows: Array<[string, string]>, headers: [string, string] = ['Metric', 'Value']): string {
  return [`| ${headers[0]} | ${headers[1]} |`, `| --- | --- |`, ...rows.map(([k, v]) => `| ${k} | ${v} |`)].join('\n');
}

function renderTableHtml(rows: Array<[string, string]>): string {
  const body = rows
    .map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`)
    .join('');
  return `<table><tbody>${body}</tbody></table>`;
}

export class SummaryMetricsElement implements ReportElement {
  readonly id = 'summary-metrics';
  readonly title = 'Summary Metrics';
  constructor(private readonly portfolio: PortfolioStatistics) {}

  private rows(): Array<[string, string]> {
    const p = this.portfolio;
    return [
      ['Total Return', pct(p.totalReturn)],
      ['CAGR', pct(p.cagr)],
      ['Annualized Volatility', pct(p.annualizedVolatility)],
      ['Sharpe Ratio', num(p.sharpeRatio)],
      ['Sortino Ratio', num(p.sortinoRatio)],
      ['Calmar Ratio', num(p.calmarRatio)],
      ['Deflated Sharpe p-value', p.deflatedSharpePValue === null ? 'n/a' : num(p.deflatedSharpePValue, 4)],
    ];
  }

  toJson(): Record<string, unknown> {
    return { ...this.portfolio };
  }

  toMarkdown(): string {
    return `## ${this.title}\n${renderTableMd(this.rows())}`;
  }

  toHtml(): string {
    return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2>${renderTableHtml(this.rows())}</section>`;
  }
}

export class TradeForensicsElement implements ReportElement {
  readonly id = 'trade-forensics';
  readonly title = 'Trade Forensics';
  constructor(
    private readonly stats: TradeStatistics,
    private readonly basis?: TradeForensicsBasis,
  ) {}

  private rows(): Array<[string, string]> {
    const t = this.stats;
    return [
      ['Total Trades', `${t.totalTrades} (${t.winningTrades}W / ${t.losingTrades}L / ${t.breakevenTrades}BE)`],
      ['Win Rate', pct(t.winRate)],
      ['Profit Factor', num(t.profitFactor)],
      ['Expectancy', usd(t.expectancy)],
      ['Avg MAE / MFE', `${usd(t.avgMae)} / ${usd(t.avgMfe)}`],
      ['Avg End-Trade DD', usd(t.avgEndTradeDrawdown)],
      ['Max Streaks (W / L)', `${t.maxConsecutiveWins} / ${t.maxConsecutiveLosses}`],
    ];
  }

  toJson(): Record<string, unknown> {
    return { ...this.stats, ...(this.basis !== undefined ? { basis: this.basis } : {}) };
  }

  toMarkdown(): string {
    const note =
      this.basis === 'daily_bucket_proxy'
        ? '\n_Note: Trade forensics derived from daily P&L buckets (daily_bucket_proxy), not fill-level executions._'
        : '';
    return `## ${this.title}${note}\n${renderTableMd(this.rows())}`;
  }

  toHtml(): string {
    const note =
      this.basis === 'daily_bucket_proxy'
        ? '<p><em>Note: Trade forensics derived from daily P&amp;L buckets (daily_bucket_proxy), not fill-level executions.</em></p>'
        : '';
    return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2>${note}${renderTableHtml(this.rows())}</section>`;
  }
}

export class DrawdownElement implements ReportElement {
  readonly id = 'drawdown';
  readonly title = 'Drawdown Analysis';
  constructor(private readonly drawdown: DrawdownMetrics) {}

  private rows(): Array<[string, string]> {
    const d = this.drawdown;
    const recovery = d.maxDrawdownRecoveryDays === null ? 'Unrecovered' : `${num(d.maxDrawdownRecoveryDays, 1)}d`;
    return [
      ['Max Drawdown', pct(d.maxDrawdown)],
      ['Max DD Recovery', recovery],
      ['Average Drawdown', pct(d.averageDrawdown)],
      ['Longest Drawdown', `${num(d.longestDrawdownDays, 1)}d`],
      ['RoMaD', num(d.returnOverMaxDrawdown)],
    ];
  }

  toJson(): Record<string, unknown> {
    return {
      maxDrawdown: this.drawdown.maxDrawdown,
      maxDrawdownRecoveryDays: this.drawdown.maxDrawdownRecoveryDays,
      averageDrawdown: this.drawdown.averageDrawdown,
      longestDrawdownDays: this.drawdown.longestDrawdownDays,
      returnOverMaxDrawdown: this.drawdown.returnOverMaxDrawdown,
    };
  }

  toMarkdown(): string {
    return `## ${this.title}\n${renderTableMd(this.rows())}`;
  }

  toHtml(): string {
    return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2>${renderTableHtml(this.rows())}</section>`;
  }
}

export class MonthlyReturnsElement implements ReportElement {
  readonly id = 'monthly-returns';
  readonly title = 'Monthly Returns';
  constructor(private readonly monthlyReturns: Record<string, number>) {}

  toJson(): Record<string, unknown> {
    return { ...this.monthlyReturns };
  }

  toMarkdown(): string {
    const entries = Object.entries(this.monthlyReturns).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) return `## ${this.title}\n\n_No monthly return observations._`;
    return `## ${this.title}\n${renderTableMd(entries.map(([m, r]) => [m, pct(r)]), ['Month', 'Return'])}`;
  }

  toHtml(): string {
    const entries = Object.entries(this.monthlyReturns).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
      return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2><p>No monthly return observations.</p></section>`;
    }
    return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2>${renderTableHtml(
      entries.map(([m, r]) => [m, pct(r)]),
    )}</section>`;
  }
}
