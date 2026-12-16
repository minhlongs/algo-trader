import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  CallbackSignalExporter,
  SignalExportManager,
  TenantSignalExportRegistry,
  WebhookSignalExporter,
  createPercentTarget,
  type SignalExportTarget,
} from '../index';
import {
  createRaasTargetsRouter,
  raasTargetsRouter,
} from '../../../platform/api/routes/raas-targets-routes';
import { sseBroadcaster } from '../../../signal/sse-signal-broadcaster';
import type { License } from '../../../shared/types/license';

describe('WebhookSignalExporter & SignalExportManager', () => {
  it('blocks private IPs, .internal, and IPv4-compat IPv6 while allowing public numeric subdomains', () => {
    const blocked = [
      'http://example.com/hook',
      'https://localhost/hook',
      'https://localhost./hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/hook',
      'https://192.168.1.5/hook',
      'https://100.64.0.1/hook',
      'https://0.1.2.3/hook',
      'https://224.0.0.1/hook',
      'https://198.18.0.1/hook',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::0.0.1.1]/hook',
      'https://[fe90::1]/hook',
      'https://[64:ff9b::127.0.0.1]/hook',
      'https://[2002:7f00:1::1]/hook',
      'https://[100::1]/hook',
      'https://[ff02::1]/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://user:pass@example.com/hook',
    ];
    for (const url of blocked) {
      expect(() => new WebhookSignalExporter({ url }), url).toThrow();
    }

    const allowed = [
      'https://fc-trading.example.com/hook',
      'https://10.example.com/hook',
      'https://0.example.com/hook',
    ];
    for (const url of allowed) {
      expect(() => new WebhookSignalExporter({ url }), url).not.toThrow();
    }
  });

  it('cancels/drains response body on both 200 and 500 responses and signs payloads', async () => {
    const cancel200 = vi.fn().mockResolvedValue(undefined);
    const cancel500 = vi.fn().mockResolvedValue(undefined);
    const makeRes = (status: number, cancel: ReturnType<typeof vi.fn>) =>
      ({ ok: status < 300, status, body: { cancel } }) as unknown as Response;

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeRes(200, cancel200))
      .mockResolvedValueOnce(makeRes(500, cancel500));

    const exporter = new WebhookSignalExporter({
      url: 'https://hooks.partner.example/targets',
      bearerToken: 'tok_test',
      signer: (payload) => `sha256=${payload.length}`,
      fetchFn: mockFetch,
    });

    const ok = await exporter.send([createPercentTarget('BTC-USD', 0.2)], { source: 'test' });
    expect(ok.ok).toBe(true);
    expect(cancel200).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0]!;
    expect(init?.redirect).toBe('error');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok_test');

    const err = await exporter.send([createPercentTarget('BTC-USD', 0.2)]);
    expect(err.ok).toBe(false);
    expect(err.error).toBe('HTTP 500');
    expect(cancel500).toHaveBeenCalledTimes(1);
  });

  it('isolates exporter failures and tenant registries cleanly', async () => {
    const received: string[] = [];
    const okExp = new CallbackSignalExporter('in-process', (t) => received.push(...t.map((x) => x.symbol)));
    const badExp: SignalExportTarget = {
      name: 'broken',
      send: async () => {
        throw new Error('sink exploded');
      },
    };

    const manager = new SignalExportManager([badExp, okExp]);
    const results = await manager.export([createPercentTarget('ETH-USD', 0.15)]);
    expect(results[0]).toMatchObject({ exporter: 'broken', ok: false, error: 'sink exploded' });
    expect(results[1]).toMatchObject({ exporter: 'in-process', ok: true, sentCount: 1 });

    const registry = new TenantSignalExportRegistry();
    const t1: string[] = [];
    registry.registerExporter('tenant-1', new CallbackSignalExporter('t1', (ts) => t1.push(...ts.map((x) => x.symbol))));
    expect(registry.listTenants()).toEqual(['tenant-1']);
    expect(await registry.exportForTenant('missing', [createPercentTarget('BTC-USD', 0.1)])).toEqual([]);
    await registry.exportForTenant('tenant-1', [createPercentTarget('SOL-USD', 0.2)]);
    expect(t1).toEqual(['SOL-USD']);
  });
});

describe('createRaasTargetsRouter & default SSE wiring', () => {
  function buildApp(opts: { tier?: string; role?: string; sub?: string; router?: express.Router }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (opts.tier) req.license = { tier: opts.tier } as unknown as License;
      if (opts.role || opts.sub) {
        (req as express.Request & { claims?: { role?: string; sub?: string } }).claims = {
          role: opts.role,
          sub: opts.sub,
        };
      }
      next();
    });
    app.use('/api/v1/raas/targets', opts.router ?? createRaasTargetsRouter());
    return app;
  }

  it('enforces tier, admin global guard, Zod validation, and tenant isolation', async () => {
    const registry = new TenantSignalExportRegistry();
    const tenantHits: string[] = [];
    registry.registerExporter(
      'sub-a',
      new CallbackSignalExporter('sub-a-hook', (ts) => tenantHits.push(...ts.map((t) => t.symbol))),
    );
    const router = createRaasTargetsRouter(new SignalExportManager(), registry);

    expect(
      (await request(buildApp({ tier: 'FREE', role: 'admin', router }))
        .post('/api/v1/raas/targets/export')
        .send({ targets: [{ symbol: 'BTC-USD', quantity: 0.2, targetType: 'PERCENT' }] })).status,
    ).toBe(403);

    expect(
      (await request(buildApp({ tier: 'PRO', role: 'subscriber', sub: 'sub-a', router }))
        .post('/api/v1/raas/targets/export')
        .send({ targets: [{ symbol: 'BTC-USD', quantity: 0.2, targetType: 'PERCENT' }] })).status,
    ).toBe(403);

    expect(
      (await request(buildApp({ tier: 'PRO', role: 'subscriber', sub: 'sub-b', router }))
        .post('/api/v1/raas/targets/export')
        .send({ tenantId: 'sub-a', targets: [{ symbol: 'BTC-USD', quantity: 0.2, targetType: 'PERCENT' }] })).status,
    ).toBe(403);

    expect(
      (await request(buildApp({ tier: 'PRO', role: 'admin', router }))
        .post('/api/v1/raas/targets/export')
        .send({ targets: [] })).status,
    ).toBe(400);

    const ownRes = await request(buildApp({ tier: 'PRO', role: 'subscriber', sub: 'sub-a', router }))
      .post('/api/v1/raas/targets/export')
      .send({ tenantId: 'sub-a', targets: [{ symbol: 'ETH-USD', quantity: 0.3, targetType: 'PERCENT' }] });
    expect(ownRes.status).toBe(200);
    expect(ownRes.body.exportResults[0]).toMatchObject({ exporter: 'sub-a-hook', ok: true, sentCount: 1 });
    expect(tenantHits).toEqual(['ETH-USD']);
  });

  it('wires default raasTargetsRouter to sseBroadcaster for live admin exports', async () => {
    const spy = vi.spyOn(sseBroadcaster, 'broadcast').mockImplementation(() => {});
    try {
      const app = buildApp({ tier: 'PRO', role: 'admin', router: raasTargetsRouter });
      const res = await request(app)
        .post('/api/v1/raas/targets/export')
        .send({
          targets: [{ symbol: 'BTC-USD', quantity: 0.25, targetType: 'PERCENT', tag: 'alpha' }],
          metadata: { strategy: 'quant-desk' },
        });
      expect(res.status).toBe(200);
      expect(res.body.status).toBeUndefined();
      expect(res.body.exportResults).toEqual([
        expect.objectContaining({ exporter: 'sse-broadcaster', ok: true, sentCount: 1 }),
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
