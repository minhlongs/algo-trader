import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../platform/middleware/feature-gate', () => ({
  requireTier: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));

import {
  parseCapital,
  subscriberPnlRouter,
} from '../../../platform/api/routes/subscriber-pnl-routes';
import { SubscriberPnLAggregator } from '../../../platform/raas/subscriber-pnl-aggregator';
import { SubscriberEquityCurveBuilder } from '../../../platform/raas/subscriber-equity-curve-builder';
import { SubscriberActivityMetricsService } from '../../../platform/raas/subscriber-activity-metrics';

describe('parseCapital', () => {
  it('accepts positive finite numeric strings and falls back to 10_000 otherwise', () => {
    expect(parseCapital('25000')).toBe(25_000);
    expect(parseCapital('1234.5')).toBe(1234.5);
    expect(parseCapital('0')).toBe(10_000);
    expect(parseCapital('-500')).toBe(10_000);
    expect(parseCapital('NaN')).toBe(10_000);
    expect(parseCapital('Infinity')).toBe(10_000);
    expect(parseCapital('   ')).toBe(10_000);
    expect(parseCapital(undefined)).toBe(10_000);
  });
});

describe('subscriberPnlRouter error sanitization', () => {
  function buildApp(sub?: string, role?: string) {
    const app = express();
    app.use((req, _res, next) => {
      (req as express.Request & { claims?: { sub?: string; role?: string } }).claims = { sub, role };
      next();
    });
    app.use('/api/v1/subscriber', subscriberPnlRouter);
    return app;
  }

  it('sanitizes 500 errors across /pnl, /equity, /activity, /trades without leaking internal messages', async () => {
    const secret = 'SQLITE_CORRUPT: internal_table_secret_xyz';
    const spies = [
      vi.spyOn(SubscriberPnLAggregator.prototype, 'getSummary').mockRejectedValue(new Error(secret)),
      vi.spyOn(SubscriberPnLAggregator.prototype, 'getDailyBreakdown').mockRejectedValue(new Error(secret)),
      vi.spyOn(SubscriberEquityCurveBuilder.prototype, 'build').mockRejectedValue(new Error(secret)),
      vi.spyOn(SubscriberActivityMetricsService.prototype, 'getMetrics').mockRejectedValue(new Error(secret)),
    ];

    try {
      const app = buildApp('sub-1', 'subscriber');
      for (const path of ['pnl', 'equity', 'activity', 'trades']) {
        const res = await request(app).get(`/api/v1/subscriber/sub-1/${path}`);
        expect(res.status, path).toBe(500);
        expect(JSON.stringify(res.body), path).not.toContain(secret);
      }

      // Cross-tenant 403 remains intact
      const forbidden = await request(app).get('/api/v1/subscriber/sub-2/pnl');
      expect(forbidden.status).toBe(403);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
