/**
 * Tearsheet Report Engine — Composable ReportElement Architecture
 *
 * Pure TypeScript tearsheet generator producing JSON, Markdown, and XSS-safe
 * HTML outputs with zero external JS/CSS/Python dependencies.
 */

import type { TradeStatistics, PortfolioStatistics } from './statistics-builder';
import type { DrawdownMetrics } from './drawdown-metrics';
import {
  escapeHtml,
  SummaryMetricsElement,
  TradeForensicsElement,
  DrawdownElement,
  MonthlyReturnsElement,
  type ReportElement,
  type TradeForensicsBasis,
} from './tearsheet-elements';

export {
  escapeHtml,
  SummaryMetricsElement,
  TradeForensicsElement,
  DrawdownElement,
  MonthlyReturnsElement,
  type ReportElement,
  type TradeForensicsBasis,
};

export interface TearsheetInput {
  title: string;
  generatedAt?: string;
  portfolio: PortfolioStatistics;
  trades: TradeStatistics;
  drawdown: DrawdownMetrics;
  tradeForensicsBasis?: TradeForensicsBasis;
  extraElements?: ReportElement[];
}

export type TearsheetReportInput = TearsheetInput;

export interface TearsheetJson extends Record<string, unknown> {
  title: string;
  generatedAt: string;
  tradeForensicsBasis?: TradeForensicsBasis;
  sections: Record<string, Record<string, unknown>>;
}

export interface TearsheetReport {
  json: TearsheetJson;
  markdown: string;
  html: string;
}

export function buildTearsheetReport(input: TearsheetInput): TearsheetReport {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const elements: ReportElement[] = [
    new SummaryMetricsElement(input.portfolio),
    new TradeForensicsElement(input.trades, input.tradeForensicsBasis),
    new DrawdownElement(input.drawdown),
    new MonthlyReturnsElement(input.portfolio.monthlyReturns),
    ...(input.extraElements ?? []),
  ];

  const sections: Record<string, Record<string, unknown>> = {};
  for (const el of elements) {
    sections[el.id] = el.toJson();
  }

  const json: TearsheetJson = {
    title: input.title,
    generatedAt,
    ...(input.tradeForensicsBasis !== undefined
      ? { tradeForensicsBasis: input.tradeForensicsBasis }
      : {}),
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
