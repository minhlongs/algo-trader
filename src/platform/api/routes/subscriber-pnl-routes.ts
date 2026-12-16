/**
 * Subscriber P&L REST Routes
 * GET /api/v1/subscriber/:id/pnl        — lifetime P&L summary
 * GET /api/v1/subscriber/:id/equity     — equity curve time-series
 * GET /api/v1/subscriber/:id/activity   — KPI counts (signals, fills, DLP)
 * GET /api/v1/subscriber/:id/trades     — daily P&L breakdown
 *
 * Auth: Bearer JWT required. Non-admin callers may only access their own :id.
 * Tenant isolation: all queries go through subscriber-tenant-isolator.
 */

import { Router, Request, Response } from 'express';
import { SubscriberPnLAggregator } from '../../raas/subscriber-pnl-aggregator';
import { SubscriberEquityCurveBuilder } from '../../raas/subscriber-equity-curve-builder';
import { SubscriberActivityMetricsService } from '../../raas/subscriber-activity-metrics';
import { assertTenantAccess } from '../../raas/subscriber-tenant-isolator';
import { requireTier } from '../../middleware/feature-gate';
import {
  buildPortfolioStatistics,
  buildTradeStatistics,
  buildTearsheetReport,
  computeDrawdownMetrics,
  type ClosedTrade,
} from '../../../shared/analytics';

export const subscriberPnlRouter: Router = Router();

const pnlAggregator = new SubscriberPnLAggregator();
const equityBuilder = new SubscriberEquityCurveBuilder();
const activityService = new SubscriberActivityMetricsService();

const DAY_MS = 86_400_000;
const DEFAULT_RANGE_MS = 30 * DAY_MS;

/** Extract subscriberId + admin flag from Bearer JWT claims (set by auth middleware). */
function extractTokenClaims(req: Request): {
  tokenSubscriberId: string | null;
  isAdmin: boolean;
} {
  // Real JWT parsing done upstream by license-validation middleware.
  // Claims attached to req as (req as any).claims — standard Express pattern.
  const claims = (req as Request & { claims?: { sub?: string; role?: string } }).claims;
  return {
    tokenSubscriberId: claims?.sub ?? null,
    isAdmin: claims?.role === 'admin',
  };
}

function parseRange(req: Request): { fromMs: number; toMs: number } {
  const toMs = Date.now();
  const rangeMs = parseInt(req.query.rangeMs as string || String(DEFAULT_RANGE_MS), 10);
  return { fromMs: toMs - Math.abs(rangeMs), toMs };
}

/** GET /subscriber/:id/pnl */
subscriberPnlRouter.get('/:id/pnl', requireTier('PRO'), async (req: Request, res: Response): Promise<void> => {
  const subscriberId = String(req.params.id ?? '');
  try {
    const { tokenSubscriberId, isAdmin } = extractTokenClaims(req);
    assertTenantAccess(subscriberId, tokenSubscriberId, isAdmin);

    const summary = await pnlAggregator.getSummary(subscriberId);
    res.json(summary);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    if (message.includes('cross-tenant') || message.includes('no subscriber identity')) {
      res.status(403).json({ error: message });
      return;
    }
    res.status(500).json({ error: message });
  }
});

/** GET /subscriber/:id/equity */
subscriberPnlRouter.get('/:id/equity', requireTier('PRO'), async (req: Request, res: Response): Promise<void> => {
  const subscriberId = String(req.params.id ?? '');
  try {
    const { tokenSubscriberId, isAdmin } = extractTokenClaims(req);
    assertTenantAccess(subscriberId, tokenSubscriberId, isAdmin);

    const { fromMs, toMs } = parseRange(req);
    const startingCapital = parseFloat(req.query.capital as string || '10000');

    const curve = await equityBuilder.build(subscriberId, fromMs, toMs, startingCapital);
    res.json(curve);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    if (message.includes('cross-tenant') || message.includes('no subscriber identity')) {
      res.status(403).json({ error: message });
      return;
    }
    res.status(500).json({ error: message });
  }
});

/** GET /subscriber/:id/activity */
subscriberPnlRouter.get('/:id/activity', requireTier('PRO'), async (req: Request, res: Response): Promise<void> => {
  const subscriberId = String(req.params.id ?? '');
  try {
    const { tokenSubscriberId, isAdmin } = extractTokenClaims(req);
    assertTenantAccess(subscriberId, tokenSubscriberId, isAdmin);

    const metrics = await activityService.getMetrics(subscriberId);
    res.json(metrics);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    if (message.includes('cross-tenant') || message.includes('no subscriber identity')) {
      res.status(403).json({ error: message });
      return;
    }
    res.status(500).json({ error: message });
  }
});

/** GET /subscriber/:id/trades — daily P&L breakdown */
subscriberPnlRouter.get('/:id/trades', requireTier('PRO'), async (req: Request, res: Response): Promise<void> => {
  const subscriberId = String(req.params.id ?? '');
  try {
    const { tokenSubscriberId, isAdmin } = extractTokenClaims(req);
    assertTenantAccess(subscriberId, tokenSubscriberId, isAdmin);

    const { fromMs, toMs } = parseRange(req);
    const breakdown = await pnlAggregator.getDailyBreakdown(subscriberId, fromMs, toMs);
    res.json({ subscriberId, breakdown });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    if (message.includes('cross-tenant') || message.includes('no subscriber identity')) {
      res.status(403).json({ error: message });
      return;
    }
    res.status(500).json({ error: message });
  }
});

/** GET /subscriber/:id/tearsheet?format=json|html|markdown */
subscriberPnlRouter.get('/:id/tearsheet', requireTier('PRO'), async (req: Request, res: Response): Promise<void> => {
  const subscriberId = String(req.params.id ?? '');
  try {
    const { tokenSubscriberId, isAdmin } = extractTokenClaims(req);
    assertTenantAccess(subscriberId, tokenSubscriberId, isAdmin);

    const { fromMs, toMs } = parseRange(req);
    const rawCapital = typeof req.query.capital === 'string' ? Number(req.query.capital) : 10_000;
    const startingCapital = Number.isFinite(rawCapital) && rawCapital > 0 ? rawCapital : 10_000;
    const format = String(req.query.format ?? 'json').toLowerCase();
    if (!['json', 'html', 'markdown', 'md'].includes(format)) {
      res.status(400).json({ error: 'Unsupported format; use json, html, or markdown' });
      return;
    }

    const [equityResult, breakdown] = await Promise.all([
      equityBuilder.build(subscriberId, fromMs, toMs, startingCapital),
      pnlAggregator.getDailyBreakdown(subscriberId, fromMs, toMs),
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
    const portfolio = buildPortfolioStatistics(equityCurve, dailyTrades, { periodsPerYear: 252 });
    const report = buildTearsheetReport({
      title: `Subscriber Tearsheet — ${subscriberId}`,
      portfolio,
      trades: tradeStats,
      drawdown,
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
    res.status(500).json({ error: message });
  }
});
