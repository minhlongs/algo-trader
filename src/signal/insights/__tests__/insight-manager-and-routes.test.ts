import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  InsightManager,
  createInitialInsightScore,
  liveInsightManager,
  type Insight,
} from '../index';
import { SignalPublisher } from '../../signal-publisher';

vi.mock('../../../platform/middleware/feature-gate', () => ({
  requireTier: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));

import {
  createRaasInsightsRouter,
  raasInsightsRouter,
} from '../../../platform/api/routes/raas-insights-routes';

function makeInsight(overrides: Partial<Insight> = {}): Insight {
  const generatedTimeMs = overrides.generatedTimeMs ?? 1_000;
  const closeTimeMs = overrides.closeTimeMs ?? 2_000;
  return {
    id: 'ins-1',
    sourceModel: 'model-a',
    symbol: 'BTC-USD',
    type: 'PRICE',
    direction: 'UP',
    generatedTimeMs,
    closeTimeMs,
    periodMs: closeTimeMs - generatedTimeMs,
    referenceValue: 100,
    referenceValueFinal: 100,
    score: createInitialInsightScore(generatedTimeMs),
    ...overrides,
  };
}

describe('InsightManager', () => {
  it('tracks lifecycle, finalizes on expiry, resolves symbols, and summarizes by source', () => {
    const manager = new InsightManager();
    manager.addInsights([
      makeInsight({
        id: 'p1',
        sourceModel: 'alpha-price',
        symbol: 'ETH-USD',
        direction: 'UP',
        referenceValue: 2_000,
        generatedTimeMs: 1_000,
        closeTimeMs: 3_000,
      }),
      makeInsight({
        id: 'b1',
        sourceModel: 'alpha-poly',
        symbol: 'ELECTION-YES',
        type: 'PROBABILITY',
        direction: 'UP',
        referenceValue: 0.55,
        confidence: 0.75,
        generatedTimeMs: 1_000,
        closeTimeMs: 5_000,
      }),
    ]);
    expect(manager.getActiveInsights()).toHaveLength(2);

    manager.step(2_000, { 'ETH-USD': 2_100, 'ELECTION-YES': 0.65 });
    expect(manager.getClosedInsights()).toHaveLength(0);

    manager.step(3_000, { 'ETH-USD': 2_200, 'ELECTION-YES': 0.7 });
    expect(manager.getClosedInsights()).toHaveLength(1);
    expect(manager.getClosedInsights()[0].score.isFinalScore).toBe(true);

    expect(manager.resolveSymbol('ELECTION-YES', 1, 3_500)).toBe(1);
    expect(manager.getActiveInsights()).toHaveLength(0);

    const summaries = manager.getSummaryBySource();
    const priceSummary = summaries.find((s) => s.sourceModel === 'alpha-price');
    const polySummary = summaries.find((s) => s.sourceModel === 'alpha-poly');

    expect(priceSummary).toMatchObject({
      totalInsights: 1,
      scoredInsights: 1,
      avgDirectionScore: 1,
      avgBrierScore: null,
      hitRate: 1,
    });
    expect(polySummary?.avgBrierScore).toBeCloseTo(0.0625, 6);
    expect(polySummary?.avgClvBps).toBeCloseTo(4_500, 6);
  });

  it('enforces bounded retention and excludes unpriced expired insights from hitRate', () => {
    const bounded = new InsightManager({ maxRetained: 2 });
    bounded.addInsights([
      makeInsight({ id: 'i1', closeTimeMs: 1_500 }),
      makeInsight({ id: 'i2', closeTimeMs: 1_600 }),
      makeInsight({ id: 'i3', closeTimeMs: 1_700 }),
    ]);
    bounded.step(2_000, { 'BTC-USD': 105 });
    expect(bounded.getClosedInsights().map((c) => c.id)).toEqual(['i2', 'i3']);

    const manager = new InsightManager();
    manager.addInsights([
      makeInsight({ id: 'priced-1', sourceModel: 'desk-a', symbol: 'BTC-USD', closeTimeMs: 1_500 }),
      makeInsight({ id: 'unpriced-1', sourceModel: 'desk-a', symbol: 'MISSING-USD', closeTimeMs: 1_500 }),
    ]);
    manager.step(2_000, { 'BTC-USD': 110 });
    expect(manager.getSummaryBySource()[0]).toMatchObject({
      totalInsights: 2,
      scoredInsights: 1,
      unscoredExpired: 1,
      hitRate: 1,
    });
  });
});

describe('Live SignalPublisher wiring & RaaS insights routes', () => {
  it('records published signals into liveInsightManager and exposes them via default raasInsightsRouter', async () => {
    const before = liveInsightManager.getActiveInsights().length;
    const publisher = new SignalPublisher({
      saveSignal: vi.fn().mockResolvedValue(undefined),
      getSubscriptions: vi.fn().mockResolvedValue([]),
    });

    const published = await publisher.publish({
      market: 'BTC-LIVE-TEST',
      side: 'BUY',
      size: 0.5,
      confidence: 0.8,
      strategy: 'live-wiring-strat',
      ttlSec: 120,
      ts: Date.now(),
    });
    expect(published).not.toBeNull();
    expect(liveInsightManager.getActiveInsights().length).toBe(before + 1);

    const app = express();
    app.use('/api/v1/raas/insights', raasInsightsRouter);
    const res = await request(app).get('/api/v1/raas/insights/scores');
    expect(res.status).toBe(200);
    expect(res.body.hasLiveFeed).toBe(true);
    expect(res.body.summaries.some((s: { sourceModel: string }) => s.sourceModel === 'live-wiring-strat')).toBe(true);
  });

  it('validates and evaluates POST /evaluate cleanly', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1/raas/insights', createRaasInsightsRouter(new InsightManager()));

    const badRes = await request(app).post('/api/v1/raas/insights/evaluate').send({ insights: 'bad' });
    expect(badRes.status).toBe(400);

    const evalRes = await request(app)
      .post('/api/v1/raas/insights/evaluate')
      .send({
        insights: [
          {
            id: 'e1',
            sourceModel: 'poly-desk',
            symbol: 'POLY-1',
            type: 'PROBABILITY',
            direction: 'UP',
            generatedTimeMs: 1_000,
            closeTimeMs: 2_000,
            referenceValue: 0.5,
            confidence: 0.8,
          },
        ],
        prices: { 'POLY-1': 1 },
        nowMs: 2_500,
      });

    expect(evalRes.status).toBe(200);
    expect(evalRes.body.closedCount).toBe(1);
    expect(evalRes.body.summaries[0].avgBrierScore).toBeCloseTo(0.04, 6);
    expect(evalRes.body.summaries[0].avgClvBps).toBeCloseTo(5_000, 6);
  });
});
