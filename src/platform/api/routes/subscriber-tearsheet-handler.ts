/**
 * Subscriber Tearsheet Route Handler
 * GET /api/v1/subscriber/:id/tearsheet?format=json|html|markdown
 */

import type { Request, Response } from 'express';
import type { SubscriberPnLAggregator } from '../../raas/subscriber-pnl-aggregator';
import type { SubscriberEquityCurveBuilder } from '../../raas/subscriber-equity-curve-builder';
import { assertTenantAccess } from '../../raas/subscriber-tenant-isolator';
import {
  buildPortfolioStatistics,
  buildTradeStatistics,
  buildTearsheetReport,
  computeDrawdownMetrics,
  type ClosedTrade,
} from '../../../shared/analytics';

const DAY_MS = 86_400_000;
const DEFAULT_CAPITAL = 10_000;

/** Parse starting capital query param: finite and > 0, else default 10_000. */
export function parseCapital(raw: unknown): number {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_CAPITAL;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CAPITAL;
}

export interface TearsheetHandlerDeps {
  pnlAggregator: SubscriberPnLAggregator;
  equityBuilder: SubscriberEquityCurveBuilder;
  extractTokenClaims: (req: Request) => { tokenSubscriberId: string | null; isAdmin: boolean };
  parseRange: (req: Request) => { fromMs: number; toMs: number };
}

export function createSubscriberTearsheetHandler(deps: TearsheetHandlerDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const subscriberId = String(req.params.id ?? '');
    try {
      const { tokenSubscriberId, isAdmin } = deps.extractTokenClaims(req);
      assertTenantAccess(subscriberId, tokenSubscriberId, isAdmin);

      const { fromMs, toMs } = deps.parseRange(req);
      const startingCapital = parseCapital(req.query.capital);
      const format = String(req.query.format ?? 'json').toLowerCase();
      if (!['json', 'html', 'markdown', 'md'].includes(format)) {
        res.status(400).json({ error: 'Unsupported format; use json, html, or markdown' });
        return;
      }

      const [equityResult, breakdown] = await Promise.all([
        deps.equityBuilder.build(subscriberId, fromMs, toMs, startingCapital),
        deps.pnlAggregator.getDailyBreakdown(subscriberId, fromMs, toMs),
      ]);

      const mappedCurve = equityResult.curve.map((p) => ({
        timestamp: `${p.date}T00:00:00.000Z`,
        equity: p.nav,
      }));
      const equityCurve =
        mappedCurve.length > 0
          ? [{ timestamp: new Date(fromMs).toISOString(), equity: startingCapital }, ...mappedCurve]
          : [];

      const dailyTrades: ClosedTrade[] = breakdown.map((d) => {
        const ts = Date.parse(`${d.date}T00:00:00.000Z`) || 0;
        return {
          symbol: 'PORTFOLIO_DAILY',
          direction: d.netPnl >= 0 ? 'LONG' : 'SHORT',
          entryTimeMs: ts,
          exitTimeMs: ts + DAY_MS,
          durationMs: DAY_MS,
          entryPrice: 0,
          exitPrice: 0,
          quantity: d.tradeCount,
          grossPnl: d.netPnl,
          fees: 0,
          netPnl: d.netPnl,
          mae: Math.min(0, d.netPnl),
          mfe: Math.max(0, d.netPnl),
          endTradeDrawdown: Math.min(0, d.netPnl - Math.max(0, d.netPnl)),
          isWin: d.netPnl > 0,
        };
      });

      const tradeStats = buildTradeStatistics(dailyTrades);
      const drawdown = computeDrawdownMetrics(equityCurve);
      const portfolio = buildPortfolioStatistics(equityCurve, dailyTrades, { periodsPerYear: 365 });
      const report = buildTearsheetReport({
        title: `Subscriber Tearsheet — ${subscriberId}`,
        portfolio,
        trades: tradeStats,
        drawdown,
        tradeForensicsBasis: 'daily_bucket_proxy',
      });

      if (format === 'html') {
        res
          .setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
          .setHeader('X-Content-Type-Options', 'nosniff')
          .type('text/html; charset=utf-8')
          .send(report.html);
        return;
      }
      if (format === 'markdown' || format === 'md') {
        res.type('text/markdown; charset=utf-8').send(report.markdown);
        return;
      }
      res.json(report.json);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      if (message.includes('cross-tenant') || message.includes('no subscriber identity')) {
        res.status(403).json({ error: message });
        return;
      }
      res.status(500).json({ error: 'Failed to generate tearsheet' });
    }
  };
}
