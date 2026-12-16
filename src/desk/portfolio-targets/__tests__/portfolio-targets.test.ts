import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  CallbackSignalExporter,
  CompositeRiskManagementPipeline,
  MaxDrawdownPerSecurityRiskModel,
  MaxSectorExposureRiskModel,
  PortfolioTargetCollection,
  SignalExportManager,
  TrailingStopRiskModel,
  WebhookSignalExporter,
  createPercentTarget,
  createQuantityTarget,
  type RiskContext,
  type SignalExportTarget,
} from '../index';
import { createRaasTargetsRouter } from '../../../platform/api/routes/raas-targets-routes';
import type { License } from '../../../shared/types/license';

describe('PortfolioTargetCollection', () => {
  it('deduplicates targets by symbol and keeps the latest value', () => {
    const col = new PortfolioTargetCollection();
    col.add(createPercentTarget('BTC-USD', 0.25, { sector: 'crypto' }));
    col.add(createPercentTarget('BTC-USD', 0.5, { sector: 'crypto', tag: 'updated' }));

    expect(col.size).toBe(1);
    expect(col.get('BTC-USD')).toMatchObject({
      symbol: 'BTC-USD',
      quantity: 0.5,
      targetType: 'PERCENT',
      tag: 'updated',
    });
  });

  it('prunes expired targets based on nowMs', () => {
    const col = new PortfolioTargetCollection();
    col.addAll([
      createQuantityTarget('ETH-USD', 2, { expiresAtMs: 1_000 }),
      createQuantityTarget('SOL-USD', 10, { expiresAtMs: 2_000 }),
      createQuantityTarget('BTC-USD', 1),
    ]);

    const pruned = col.pruneExpired(1_500);
    expect(pruned).toEqual(['ETH-USD']);
    expect(col.values().map((t) => t.symbol)).toEqual(['SOL-USD', 'BTC-USD']);
  });

  it('rejects non-finite quantities and empty symbols', () => {
    const col = new PortfolioTargetCollection();
    expect(() => createPercentTarget('BTC-USD', Number.NaN)).toThrow();
    expect(() => createQuantityTarget('BTC-USD', Number.POSITIVE_INFINITY)).toThrow();
    expect(() => createPercentTarget('   ', 0.1)).toThrow();
    expect(() =>
      col.add({ symbol: 'BTC-USD', quantity: Number.NEGATIVE_INFINITY, targetType: 'PERCENT' }),
    ).toThrow();
  });
});

describe('RiskManagementModels & CompositeRiskManagementPipeline', () => {
  it('liquidates positions breaching MaxDrawdownPerSecurityRiskModel', () => {
    const model = new MaxDrawdownPerSecurityRiskModel(0.05);
    const context: RiskContext = {
      nowMs: 1_000,
      positions: {
        'BTC-USD': { quantity: 1, unrealizedPnlPct: -0.06, sector: 'crypto' },
        'ETH-USD': { quantity: 2, unrealizedPnlPct: -0.02, sector: 'crypto' },
      },
    };

    const result = model.manageRisk([createPercentTarget('ETH-USD', 0.3)], context);
    const btc = result.find((t) => t.symbol === 'BTC-USD');
    const eth = result.find((t) => t.symbol === 'ETH-USD');

    expect(btc).toMatchObject({ symbol: 'BTC-USD', quantity: 0, tag: 'risk:max-drawdown' });
    expect(eth).toMatchObject({ symbol: 'ETH-USD', quantity: 0.3 });
  });

  it('liquidates positions breaching TrailingStopRiskModel only when peak > 0', () => {
    const model = new TrailingStopRiskModel(0.04);
    const context: RiskContext = {
      nowMs: 1_000,
      positions: {
        'SOL-USD': { quantity: 5, unrealizedPnlPct: 0.05, peakUnrealizedPnlPct: 0.10 },
        'DOGE-USD': { quantity: 100, unrealizedPnlPct: -0.05, peakUnrealizedPnlPct: 0 },
      },
    };

    const result = model.manageRisk([], context);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ symbol: 'SOL-USD', quantity: 0, tag: 'risk:trailing-stop' });
  });

  it('scales down PERCENT targets proportionally in MaxSectorExposureRiskModel', () => {
    const model = new MaxSectorExposureRiskModel(0.5);
    const targets = [
      createPercentTarget('BTC-USD', 0.6, { sector: 'crypto' }),
      createPercentTarget('ETH-USD', -0.4, { sector: 'crypto' }),
      createPercentTarget('SPY', 0.3, { sector: 'equity' }),
    ];

    const result = model.manageRisk(targets, { nowMs: 1_000, positions: {} });
    const btc = result.find((t) => t.symbol === 'BTC-USD');
    const eth = result.find((t) => t.symbol === 'ETH-USD');
    const spy = result.find((t) => t.symbol === 'SPY');

    expect(btc?.quantity).toBeCloseTo(0.3, 6);
    expect(eth?.quantity).toBeCloseTo(-0.2, 6);
    expect(spy?.quantity).toBeCloseTo(0.3, 6);
  });

  it('chains models sequentially in CompositeRiskManagementPipeline and records auditTrail', () => {
    const pipeline = new CompositeRiskManagementPipeline([
      new MaxDrawdownPerSecurityRiskModel(0.05),
      new TrailingStopRiskModel(0.04),
      new MaxSectorExposureRiskModel(0.4),
    ]);

    const context: RiskContext = {
      nowMs: 2_000,
      positions: {
        'BTC-USD': { quantity: 1, unrealizedPnlPct: -0.08, sector: 'crypto' },
        'SOL-USD': { quantity: 2, unrealizedPnlPct: 0.02, peakUnrealizedPnlPct: 0.08, sector: 'crypto' },
      },
    };

    const { targets, auditTrail } = pipeline.run(
      [
        createPercentTarget('ETH-USD', 0.3, { sector: 'crypto' }),
        createPercentTarget('AVAX-USD', 0.3, { sector: 'crypto' }),
      ],
      context,
    );

    expect(auditTrail).toEqual([
      { model: 'MaxDrawdownPerSecurityRiskModel', mutatedSymbols: ['BTC-USD'] },
      { model: 'TrailingStopRiskModel', mutatedSymbols: ['SOL-USD'] },
      { model: 'MaxSectorExposureRiskModel', mutatedSymbols: ['ETH-USD', 'AVAX-USD'] },
    ]);
    expect(targets.find((t) => t.symbol === 'ETH-USD')?.quantity).toBeCloseTo(0.2, 6);
    expect(targets.find((t) => t.symbol === 'AVAX-USD')?.quantity).toBeCloseTo(0.2, 6);
  });
});

describe('WebhookSignalExporter & SignalExportManager', () => {
  it('rejects non-HTTPS and SSRF-private URLs', () => {
    expect(() => new WebhookSignalExporter({ url: 'http://example.com/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://localhost/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://127.0.0.1/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://169.254.169.254/latest/meta-data' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://10.0.0.1/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://192.168.1.5/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://[::1]/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://[::ffff:127.0.0.1]/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://[::ffff:169.254.169.254]/latest' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://[fe90::1]/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://localhost./hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://100.64.0.1/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://0.1.2.3/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://[64:ff9b::127.0.0.1]/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://[2002:7f00:1::1]/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://[100::1]/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://[ff02::1]/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://224.0.0.1/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://198.18.0.1/hook' })).toThrow();
    expect(() => new WebhookSignalExporter({ url: 'https://user:pass@example.com/hook' })).toThrow();
    // Legitimate public HTTPS domains starting with fc/fd must NOT be blocked
    expect(() => new WebhookSignalExporter({ url: 'https://fc-trading.example.com/hook' })).not.toThrow();
  });

  it('cancels/drains response body on both 200 and 500 responses', async () => {
    const cancel200 = vi.fn().mockResolvedValue(undefined);
    const cancel500 = vi.fn().mockResolvedValue(undefined);

    const makeMockRes = (status: number, cancel: ReturnType<typeof vi.fn>) =>
      ({
        ok: status >= 200 && status < 300,
        status,
        body: { cancel },
      }) as unknown as Response;

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeMockRes(200, cancel200))
      .mockResolvedValueOnce(makeMockRes(500, cancel500));

    const exporter = new WebhookSignalExporter({
      url: 'https://hooks.partner.example/targets',
      fetchFn: mockFetch,
    });

    const okOutcome = await exporter.send([createPercentTarget('BTC-USD', 0.2)]);
    expect(okOutcome.ok).toBe(true);
    expect(cancel200).toHaveBeenCalledTimes(1);

    const errOutcome = await exporter.send([createPercentTarget('BTC-USD', 0.2)]);
    expect(errOutcome.ok).toBe(false);
    expect(errOutcome.error).toBe('HTTP 500');
    expect(cancel500).toHaveBeenCalledTimes(1);
  });

  it('posts signed JSON payload via mocked fetch', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ received: true }), { status: 200 }),
    );
    const exporter = new WebhookSignalExporter({
      name: 'partner-hook',
      url: 'https://hooks.partner.example/targets',
      bearerToken: 'tok_test',
      signer: (payload) => `sha256=${payload.length}`,
      fetchFn: mockFetch,
    });

    const outcome = await exporter.send([createPercentTarget('BTC-USD', 0.2)], { source: 'test' });
    expect(outcome.ok).toBe(true);
    expect(outcome.sentCount).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [, init] = mockFetch.mock.calls[0]!;
    expect(init?.redirect).toBe('error');
    const headers = init?.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok_test');
    expect(headers['X-Signature-256']).toMatch(/^sha256=\d+$/);
  });

  it('isolates exporter failures in SignalExportManager', async () => {
    const received: string[] = [];
    const okExporter = new CallbackSignalExporter('in-process', (targets) => {
      received.push(...targets.map((t) => t.symbol));
    });
    const throwingExporter: SignalExportTarget = {
      name: 'broken-sink',
      send: async () => {
        throw new Error('sink exploded');
      },
    };

    const manager = new SignalExportManager([throwingExporter, okExporter]);
    const results = await manager.export([createPercentTarget('ETH-USD', 0.15)]);

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ exporter: 'broken-sink', ok: false, error: 'sink exploded' });
    expect(results[1]).toMatchObject({ exporter: 'in-process', ok: true, sentCount: 1 });
    expect(received).toEqual(['ETH-USD']);
  });
});

describe('createRaasTargetsRouter', () => {
  function buildTestApp(tier?: string, role?: string, withExporter = true) {
    const received: string[] = [];
    const manager = new SignalExportManager(
      withExporter
        ? [
            new CallbackSignalExporter('test-sink', (targets) => {
              received.push(...targets.map((t) => t.symbol));
            }),
          ]
        : [],
    );

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (tier) {
        req.license = { tier } as unknown as License;
      }
      if (role) {
        (req as express.Request & { claims?: { role?: string } }).claims = { role };
      }
      next();
    });
    app.use('/api/v1/raas/targets', createRaasTargetsRouter(manager));
    return { app, received };
  }

  it('enforces PRO tier via requireTier middleware', async () => {
    const { app } = buildTestApp('FREE', 'admin');
    const res = await request(app)
      .post('/api/v1/raas/targets/export')
      .send({ targets: [{ symbol: 'BTC-USD', quantity: 0.2, targetType: 'PERCENT' }] });

    expect(res.status).toBe(403);
  });

  it('rejects non-admin PRO callers with 403', async () => {
    const { app } = buildTestApp('PRO', 'subscriber');
    const res = await request(app)
      .post('/api/v1/raas/targets/export')
      .send({ targets: [{ symbol: 'BTC-USD', quantity: 0.2, targetType: 'PERCENT' }] });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Admin role required for global portfolio target export');
  });

  it('returns 400 on invalid Zod payload', async () => {
    const { app } = buildTestApp('PRO', 'admin');
    const res = await request(app)
      .post('/api/v1/raas/targets/export')
      .send({ targets: [] });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid portfolio target export payload');
  });

  it('returns status no_exporters_configured when no exporters are registered', async () => {
    const { app } = buildTestApp('PRO', 'admin', false);
    const res = await request(app)
      .post('/api/v1/raas/targets/export')
      .send({ targets: [{ symbol: 'BTC-USD', quantity: 0.2, targetType: 'PERCENT' }] });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('no_exporters_configured');
    expect(res.body.exportResults).toEqual([]);
  });

  it('runs risk pipeline and dispatches targets for valid admin PRO request', async () => {
    const { app, received } = buildTestApp('PRO', 'admin');
    const res = await request(app)
      .post('/api/v1/raas/targets/export')
      .send({
        targets: [
          { symbol: 'BTC-USD', quantity: 0.4, targetType: 'PERCENT', sector: 'crypto' },
          { symbol: 'ETH-USD', quantity: 0.4, targetType: 'PERCENT', sector: 'crypto' },
        ],
        riskContext: {
          nowMs: 5_000,
          positions: {
            'SOL-USD': { quantity: 10, unrealizedPnlPct: -0.1, sector: 'crypto' },
          },
        },
        riskConfig: {
          maxDrawdownPct: 0.05,
          maxSectorWeight: 0.4,
        },
        metadata: { desk: 'quantkit' },
      });

    expect(res.status).toBe(200);
    expect(res.body.auditTrail).toHaveLength(2);
    expect(res.body.exportResults).toEqual([
      expect.objectContaining({ exporter: 'test-sink', ok: true, sentCount: 3 }),
    ]);
    expect(received).toEqual(['BTC-USD', 'ETH-USD', 'SOL-USD']);
  });
});
