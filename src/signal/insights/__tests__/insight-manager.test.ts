import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Signal } from '../../signal-types';
import {
  BinaryMarketBrierClvScorer,
  DefaultDirectionalMagnitudeScorer,
  InsightManager,
  createInitialInsightScore,
  createInsightFromSignal,
  type Insight,
} from '../index';

vi.mock('../../../platform/middleware/feature-gate', () => ({
  requireTier: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));

import { createRaasInsightsRouter } from '../../../platform/api/routes/raas-insights-routes';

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

describe('createInsightFromSignal', () => {
  it('bridges BUY and SELL signals into UP and DOWN insights', () => {
    const buySignal: Signal = {
      id: 'sig-1',
      ts: 10_000,
      market: 'BTC-USD',
      side: 'BUY',
      size: 0.25,
      confidence: 0.8,
      strategy: 'rsi-sma',
      ttl: 60,
      expiresAt: 70_000,
    };

    const insight = createInsightFromSignal(buySignal, 50_000);
    expect(insight.id).toBe('sig-1');
    expect(insight.sourceModel).toBe('rsi-sma');
    expect(insight.symbol).toBe('BTC-USD');
    expect(insight.type).toBe('PRICE');
    expect(insight.direction).toBe('UP');
    expect(insight.periodMs).toBe(60_000);
    expect(insight.referenceValue).toBe(50_000);
    expect(insight.confidence).toBe(0.8);
    expect(insight.weight).toBe(0.25);
    expect(insight.score.isFinalScore).toBe(false);

    const sellSignal: Signal = { ...buySignal, id: 'sig-2', side: 'SELL' };
    const probInsight = createInsightFromSignal(sellSignal, 0.62, 'PROBABILITY');
    expect(probInsight.direction).toBe('DOWN');
    expect(probInsight.type).toBe('PROBABILITY');
  });
});

describe('DefaultDirectionalMagnitudeScorer', () => {
  const scorer = new DefaultDirectionalMagnitudeScorer();

  it('scores UP, DOWN, FLAT directions and zero-move tie correctly', () => {
    const up = makeInsight({ direction: 'UP', referenceValue: 100, magnitude: 0.1 });
    const upWin = scorer.score(up, 110, 1_500);
    expect(upWin.direction).toBe(1);
    expect(upWin.magnitude).toBeCloseTo(1, 6);
    expect(upWin.brierScore).toBeNull();
    expect(upWin.clvBps).toBeNull();

    const upLoss = scorer.score(up, 95, 1_500);
    expect(upLoss.direction).toBe(0);
    expect(upLoss.magnitude).toBe(0);

    const upZero = scorer.score(up, 100, 1_500);
    expect(upZero.direction).toBe(0.5);

    const down = makeInsight({ direction: 'DOWN', referenceValue: 100, magnitude: -0.05 });
    const downWin = scorer.score(down, 95, 1_500);
    expect(downWin.direction).toBe(1);
    expect(downWin.magnitude).toBeCloseTo(1, 6);

    const flat = makeInsight({ direction: 'FLAT', referenceValue: 100 });
    expect(scorer.score(flat, 100, 1_500).direction).toBe(1);
    expect(scorer.score(flat, 101, 1_500).direction).toBe(0);
  });
});

describe('BinaryMarketBrierClvScorer', () => {
  const scorer = new BinaryMarketBrierClvScorer();

  it('computes Brier score and signed CLV bps for YES/NO settlements', () => {
    const upYes = makeInsight({
      type: 'PROBABILITY',
      symbol: 'POLY-YES',
      direction: 'UP',
      referenceValue: 0.6,
      confidence: 0.8,
    });
    const settledYes = scorer.score(upYes, 1, 2_000);
    expect(settledYes.brierScore).toBeCloseTo(0.04, 6); // (0.8 - 1)^2
    expect(settledYes.clvBps).toBeCloseTo(4_000, 6); // (1 - 0.6) * 10_000
    expect(settledYes.direction).toBe(1);

    const settledNo = scorer.score(upYes, 0, 2_000);
    expect(settledNo.brierScore).toBeCloseTo(0.64, 6); // (0.8 - 0)^2
    expect(settledNo.clvBps).toBeCloseTo(-6_000, 6);
    expect(settledNo.direction).toBe(0);

    const downNo = makeInsight({
      type: 'PROBABILITY',
      symbol: 'POLY-NO',
      direction: 'DOWN',
      referenceValue: 0.6,
      predictedProbYes: 0.2,
    });
    const downWin = scorer.score(downNo, 0, 2_000);
    expect(downWin.brierScore).toBeCloseTo(0.04, 6); // (0.2 - 0)^2
    expect(downWin.clvBps).toBeCloseTo(6_000, 6); // -(0 - 0.6) * 10_000
    expect(downWin.direction).toBe(1);
  });

  it('scores winning SELL binary insight using directional side-confidence correctly', () => {
    const sellSignal: Signal = {
      id: 'sig-sell-poly',
      ts: 1_000,
      market: 'POLY-NO-WIN',
      side: 'SELL',
      size: 1,
      confidence: 0.85,
      strategy: 'poly-model',
      ttl: 60,
      expiresAt: 2_000,
    };
    const insight = createInsightFromSignal(sellSignal, 0.55, 'PROBABILITY');
    expect(insight.confidence).toBe(0.85);
    expect(insight.predictedProbYes).toBeCloseTo(0.15, 6);

    const score = scorer.score(insight, 0, 2_000);
    expect(score.brierScore).toBeCloseTo(0.0225, 6); // (0.15 - 0)^2
    expect(score.magnitude).toBeCloseTo(0.85, 6);
    expect(score.direction).toBe(1);

    // Also verify DOWN insight without explicit predictedProbYes falls back to 1 - confidence
    const downFallback = makeInsight({
      type: 'PROBABILITY',
      symbol: 'POLY-NO-FALLBACK',
      direction: 'DOWN',
      referenceValue: 0.55,
      confidence: 0.85,
    });
    const fallbackScore = scorer.score(downFallback, 0, 2_000);
    expect(fallbackScore.brierScore).toBeCloseTo(0.0225, 6);
    expect(fallbackScore.magnitude).toBeCloseTo(0.85, 6);
  });
});

describe('InsightManager', () => {
  it('tracks lifecycle, finalizes on expiry, resolves symbols, and summarizes by source', () => {
    const manager = new InsightManager();
    const priceInsight = makeInsight({
      id: 'p1',
      sourceModel: 'alpha-price',
      symbol: 'ETH-USD',
      direction: 'UP',
      referenceValue: 2_000,
      generatedTimeMs: 1_000,
      closeTimeMs: 3_000,
    });
    const polyInsight = makeInsight({
      id: 'b1',
      sourceModel: 'alpha-poly',
      symbol: 'ELECTION-YES',
      type: 'PROBABILITY',
      direction: 'UP',
      referenceValue: 0.55,
      confidence: 0.75,
      generatedTimeMs: 1_000,
      closeTimeMs: 5_000,
    });

    manager.addInsights([priceInsight, polyInsight]);
    expect(manager.getActiveInsights()).toHaveLength(2);

    // Mid-flight step updates score without finalizing
    manager.step(2_000, { 'ETH-USD': 2_100, 'ELECTION-YES': 0.65 });
    expect(manager.getActiveInsights()).toHaveLength(2);
    expect(manager.getClosedInsights()).toHaveLength(0);

    // Step past priceInsight closeTimeMs finalizes p1
    manager.step(3_000, { 'ETH-USD': 2_200, 'ELECTION-YES': 0.7 });
    expect(manager.getActiveInsights()).toHaveLength(1);
    expect(manager.getClosedInsights()).toHaveLength(1);
    expect(manager.getClosedInsights()[0].score.isFinalScore).toBe(true);

    // Explicitly resolve binary market early
    const resolved = manager.resolveSymbol('ELECTION-YES', 1, 3_500);
    expect(resolved).toBe(1);
    expect(manager.getActiveInsights()).toHaveLength(0);
    expect(manager.getClosedInsights()).toHaveLength(2);

    const summaries = manager.getSummaryBySource();
    const priceSummary = summaries.find((s) => s.sourceModel === 'alpha-price');
    const polySummary = summaries.find((s) => s.sourceModel === 'alpha-poly');

    expect(priceSummary).toMatchObject({
      totalInsights: 1,
      scoredInsights: 1,
      activeInsights: 0,
      avgDirectionScore: 1,
      avgBrierScore: null,
      avgClvBps: null,
      hitRate: 1,
    });
    expect(polySummary?.avgBrierScore).toBeCloseTo(0.0625, 6);
    expect(polySummary?.avgClvBps).toBeCloseTo(4_500, 6);
    expect(polySummary?.hitRate).toBe(1);
  });

  it('enforces bounded retention eviction on closed insights', () => {
    const manager = new InsightManager({ maxRetained: 2 });
    manager.addInsights([
      makeInsight({ id: 'i1', closeTimeMs: 1_500 }),
      makeInsight({ id: 'i2', closeTimeMs: 1_600 }),
      makeInsight({ id: 'i3', closeTimeMs: 1_700 }),
    ]);

    manager.step(2_000, { 'BTC-USD': 105 });
    const closed = manager.getClosedInsights();
    expect(closed).toHaveLength(2);
    expect(closed.map((c) => c.id)).toEqual(['i2', 'i3']);
  });

  it('excludes unpriced expired insights from scoredInsights/hitRate and increments unscoredExpired', () => {
    const manager = new InsightManager();
    manager.addInsights([
      makeInsight({ id: 'priced-1', sourceModel: 'desk-a', symbol: 'BTC-USD', closeTimeMs: 1_500 }),
      makeInsight({ id: 'unpriced-1', sourceModel: 'desk-a', symbol: 'MISSING-USD', closeTimeMs: 1_500 }),
    ]);

    manager.step(2_000, { 'BTC-USD': 110 });

    expect(manager.getActiveInsights()).toHaveLength(0);
    expect(manager.getClosedInsights()).toHaveLength(2);

    const [summary] = manager.getSummaryBySource();
    expect(summary).toMatchObject({
      sourceModel: 'desk-a',
      totalInsights: 2,
      scoredInsights: 1,
      unscoredExpired: 1,
      activeInsights: 0,
      avgDirectionScore: 1,
      hitRate: 1,
    });
  });
});

describe('createRaasInsightsRouter', () => {
  it('serves GET /scores and validates + evaluates POST /evaluate', async () => {
    const manager = new InsightManager();
    manager.addInsights([makeInsight({ id: 's1', sourceModel: 'desk-1', closeTimeMs: 1_500 })]);
    manager.step(2_000, { 'BTC-USD': 110 });

    const app = express();
    app.use(express.json());
    app.use('/api/v1/raas/insights', createRaasInsightsRouter(manager));

    const scoresRes = await request(app).get('/api/v1/raas/insights/scores');
    expect(scoresRes.status).toBe(200);
    expect(scoresRes.body.summaries).toHaveLength(1);
    expect(scoresRes.body.summaries[0].sourceModel).toBe('desk-1');

    const badRes = await request(app).post('/api/v1/raas/insights/evaluate').send({
      insights: 'not-an-array',
    });
    expect(badRes.status).toBe(400);
    expect(badRes.body.error).toBe('Invalid evaluation payload');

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
    expect(evalRes.body.activeCount).toBe(0);
    expect(evalRes.body.summaries[0].sourceModel).toBe('poly-desk');
    expect(evalRes.body.summaries[0].avgBrierScore).toBeCloseTo(0.04, 6);
    expect(evalRes.body.summaries[0].avgClvBps).toBeCloseTo(5_000, 6);
  });
});
