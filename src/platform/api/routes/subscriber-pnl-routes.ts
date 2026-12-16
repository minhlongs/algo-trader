/**
 * Subscriber P&L REST Routes
 * GET /api/v1/subscriber/:id/pnl        — lifetime P&L summary
 * GET /api/v1/subscriber/:id/equity     — equity curve time-series
 * GET /api/v1/subscriber/:id/activity   — KPI counts (signals, fills, DLP)
 * GET /api/v1/subscriber/:id/trades     — daily P&L breakdown
 * GET /api/v1/subscriber/:id/tearsheet  — multi-format tearsheet report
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
import { createSubscriberTearsheetHandler } from './subscriber-tearsheet-handler';

export const subscriberPnlRouter: Router = Router();

const pnlAggregator = new SubscriberPnLAggregator();
const equityBuilder = new SubscriberEquityCurveBuilder();
const activityService = new SubscriberActivityMetricsService();

const DAY_MS = 86_400_000;
const DEFAULT_RANGE_MS = 30 * DAY_MS;
const MAX_RANGE_MS = 365 * DAY_MS;

/** Extract subscriberId + admin flag from Bearer JWT claims (set by auth middleware). */
function extractTokenClaims(req: Request): {
  tokenSubscriberId: string | null;
  isAdmin: boolean;
} {
  // Real JWT parsing done upstream by license-validation middleware.
  const claims = (req as Request & { claims?: { sub?: string; role?: string } }).claims;
  return {
    tokenSubscriberId: claims?.sub ?? null,
    isAdmin: claims?.role === 'admin',
  };
}

export function parseRange(req: Request): { fromMs: number; toMs: number } {
  const toMs = Date.now();
  const raw = req.query.rangeMs;
  const parsed = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : DEFAULT_RANGE_MS;
  const rangeMs =
    Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, MAX_RANGE_MS) : DEFAULT_RANGE_MS;
  return { fromMs: toMs - rangeMs, toMs };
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
    const startingCapital = parseFloat((req.query.capital as string) || '10000');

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
subscriberPnlRouter.get(
  '/:id/tearsheet',
  requireTier('PRO'),
  createSubscriberTearsheetHandler({
    pnlAggregator,
    equityBuilder,
    extractTokenClaims,
    parseRange,
  }),
);
