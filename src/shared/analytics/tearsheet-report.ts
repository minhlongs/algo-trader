/**
 * Tearsheet Report Engine — Composable ReportElement Architecture
 *
 * Pure TypeScript tearsheet generator producing JSON, Markdown, and XSS-safe
 * HTML outputs with zero external JS/CSS/Python dependencies.
 */

import type { TradeStatistics, PortfolioStatistics } from './statistics-builder';
import type { DrawdownMetrics } from './drawdown-metrics';

export interface ReportElement {
  readonly id: string;
  readonly title: string;
  toJson(): Record<string, unknown>;
  toMarkdown(): string;
  toHtml(): string;
}

export interface TearsheetInput {
  title: string;
  generatedAt?: string;
  portfolio: PortfolioStatistics;
  trades: TradeStatistics;
  drawdown: DrawdownMetrics;
  extraElements?: ReportElement[];
}

export interface TearsheetReport {
  json: Record<string, unknown>;
  markdown: string;
  html: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pct(n: number): string {
  return Number.isFinite(n) ? `${(n * 100).toFixed(2)}%` : 'n/a';
}

function num(n: number, digits = 2): string {
  return Number.isFinite(n) ? n.toFixed(digits) : 'n/a';
}

function usd(n: number): string {
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : 'n/a';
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

  toJson(): Record<string, unknown> {
    return { ...this.portfolio };
  }

  toMarkdown(): string {
    const p = this.portfolio;
    return [
      `## ${this.title}`,
      `| Metric | Value |`,
      `| --- | --- |`,
      `| Total Return | ${pct(p.totalReturn)} |`,
      `| CAGR | ${pct(p.cagr)} |`,
      `| Annualized Volatility | ${pct(p.annualizedVolatility)} |`,
      `| Sharpe Ratio | ${num(p.sharpeRatio)} |`,
      `| Sortino Ratio | ${num(p.sortinoRatio)} |`,
      `| Calmar Ratio | ${num(p.calmarRatio)} |`,
      `| Deflated Sharpe p-value | ${p.deflatedSharpePValue === null ? 'n/a' : num(p.deflatedSharpePValue, 4)} |`,
    ].join('\n');
  }

  toHtml(): string {
    const p = this.portfolio;
    return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2>${renderTableHtml([
      ['Total Return', pct(p.totalReturn)],
      ['CAGR', pct(p.cagr)],
      ['Annualized Volatility', pct(p.annualizedVolatility)],
      ['Sharpe Ratio', num(p.sharpeRatio)],
      ['Sortino Ratio', num(p.sortinoRatio)],
      ['Calmar Ratio', num(p.calmarRatio)],
      ['Deflated Sharpe p-value', p.deflatedSharpePValue === null ? 'n/a' : num(p.deflatedSharpePValue, 4)],
    ])}</section>`;
  }
}

export class TradeForensicsElement implements ReportElement {
  readonly id = 'trade-forensics';
  readonly title = 'Trade Forensics';
  constructor(private readonly stats: TradeStatistics) {}

  toJson(): Record<string, unknown> {
    return { ...this.stats };
  }

  toMarkdown(): string {
    const t = this.stats;
    return [
      `## ${this.title}`,
      `| Metric | Value |`,
      `| --- | --- |`,
      `| Total Trades | ${t.totalTrades} (${t.winningTrades}W / ${t.losingTrades}L / ${t.breakevenTrades}BE) |`,
      `| Win Rate | ${pct(t.winRate)} |`,
      `| Profit Factor | ${num(t.profitFactor)} |`,
      `| Expectancy | ${usd(t.expectancy)} |`,
      `| Avg MAE / MFE | ${usd(t.avgMae)} / ${usd(t.avgMfe)} |`,
      `| Avg End-Trade DD | ${usd(t.avgEndTradeDrawdown)} |`,
      `| Max Streaks (W / L) | ${t.maxConsecutiveWins} / ${t.maxConsecutiveLosses} |`,
    ].join('\n');
  }

  toHtml(): string {
    const t = this.stats;
    return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2>${renderTableHtml([
      ['Total Trades', `${t.totalTrades} (${t.winningTrades}W / ${t.losingTrades}L / ${t.breakevenTrades}BE)`],
      ['Win Rate', pct(t.winRate)],
      ['Profit Factor', num(t.profitFactor)],
      ['Expectancy', usd(t.expectancy)],
      ['Avg MAE / MFE', `${usd(t.avgMae)} / ${usd(t.avgMfe)}`],
      ['Avg End-Trade DD', usd(t.avgEndTradeDrawdown)],
      ['Max Streaks (W / L)', `${t.maxConsecutiveWins} / ${t.maxConsecutiveLosses}`],
    ])}</section>`;
  }
}

export class DrawdownElement implements ReportElement {
  readonly id = 'drawdown';
  readonly title = 'Drawdown Analysis';
  constructor(private readonly drawdown: DrawdownMetrics) {}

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
    const d = this.drawdown;
    const recovery = d.maxDrawdownRecoveryDays === null ? 'Unrecovered' : `${num(d.maxDrawdownRecoveryDays, 1)}d`;
    return [
      `## ${this.title}`,
      `| Metric | Value |`,
      `| --- | --- |`,
      `| Max Drawdown | ${pct(d.maxDrawdown)} |`,
      `| Max DD Recovery | ${recovery} |`,
      `| Average Drawdown | ${pct(d.averageDrawdown)} |`,
      `| Longest Drawdown | ${num(d.longestDrawdownDays, 1)}d |`,
      `| RoMaD | ${num(d.returnOverMaxDrawdown)} |`,
    ].join('\n');
  }

  toHtml(): string {
    const d = this.drawdown;
    const recovery = d.maxDrawdownRecoveryDays === null ? 'Unrecovered' : `${num(d.maxDrawdownRecoveryDays, 1)}d`;
    return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2>${renderTableHtml([
      ['Max Drawdown', pct(d.maxDrawdown)],
      ['Max DD Recovery', recovery],
      ['Average Drawdown', pct(d.averageDrawdown)],
      ['Longest Drawdown', `${num(d.longestDrawdownDays, 1)}d`],
      ['RoMaD', num(d.returnOverMaxDrawdown)],
    ])}</section>`;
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
    const rows = entries.map(([month, ret]) => `| ${month} | ${pct(ret)} |`);
    return [`## ${this.title}`, `| Month | Return |`, `| --- | --- |`, ...rows].join('\n');
  }

  toHtml(): string {
    const entries = Object.entries(this.monthlyReturns).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
      return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2><p>No monthly return observations.</p></section>`;
    }
    return `<section data-element="${this.id}"><h2>${escapeHtml(this.title)}</h2>${renderTableHtml(
      entries.map(([month, ret]) => [month, pct(ret)]),
    )}</section>`;
  }
}

export function buildTearsheetReport(input: TearsheetInput): TearsheetReport {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const elements: ReportElement[] = [
    new SummaryMetricsElement(input.portfolio),
    new TradeForensicsElement(input.trades),
    new DrawdownElement(input.drawdown),
    new MonthlyReturnsElement(input.portfolio.monthlyReturns),
    ...(input.extraElements ?? []),
  ];

  const sections: Record<string, Record<string, unknown>> = {};
  for (const el of elements) {
    sections[el.id] = el.toJson();
  }

  const json: Record<string, unknown> = {
    title: input.title,
    generatedAt,
    sections,
  };

  const markdown = [
    `# ${input.title}`,
    `Generated: ${generatedAt}`,
    '',
    ...elements.map((el) => el.toMarkdown()),
  ].join('\n\n');

  const html = [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(input.title)}</title>`,
    '</head><body>',
    `<h1>${escapeHtml(input.title)}</h1>`,
    `<p>Generated: ${escapeHtml(generatedAt)}</p>`,
    ...elements.map((el) => el.toHtml()),
    '</body></html>',
  ].join('\n');

  return { json, markdown, html };
}
