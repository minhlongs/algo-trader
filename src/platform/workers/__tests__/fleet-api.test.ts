import { describe, expect, it } from 'vitest';
import worker from '../edge-proxy';
import type { Env } from '../edge-proxy-types';

function createMemoryKv(): {
  get: (key: string) => Promise<string | null>;
  put: (key: string, value: string, opts?: { expirationTtl?: number }) => Promise<void>;
  list: (opts?: { prefix?: string; limit?: number }) => Promise<{ keys: Array<{ name: string }> }>;
  store: Map<string, { value: string; ttl?: number }>;
} {
  const store = new Map<string, { value: string; ttl?: number }>();
  return {
    store,
    async get(key: string): Promise<string | null> {
      return store.get(key)?.value ?? null;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
      store.set(key, { value, ttl: opts?.expirationTtl });
    },
    async list(opts?: { prefix?: string; limit?: number }): Promise<{ keys: Array<{ name: string }> }> {
      const prefix = opts?.prefix ?? '';
      const limit = opts?.limit ?? 1000;
      const keys = Array.from(store.keys()).filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name }));
      return { keys };
    },
  };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  const kv = createMemoryKv();
  return {
    CACHE: kv as unknown as Env['CACHE'],
    ENVIRONMENT: 'test',
    JWT_SECRET: 'test-jwt-secret',
    FLEET_INGEST_TOKEN: 'ingest-secret-123',
    FLEET_ADMIN_TOKEN: 'admin-secret-456',
    ...overrides,
  } as Env;
}

describe('QuantKit 100-Node Fleet Control Plane API (/v1/fleet/*)', () => {
  it('GET /v1/fleet/manifest returns default manifest and PUT requires FLEET_ADMIN_TOKEN', async () => {
    const env = makeEnv();
    const res1 = await worker.fetch(new Request('https://api.cashclaw.cc/v1/fleet/manifest'), env);
    expect(res1.status).toBe(200);
    const j1 = (await res1.json()) as { ok: boolean; manifest: { killSwitch: boolean } };
    expect(j1.ok).toBe(true);
    expect(j1.manifest.killSwitch).toBe(false);

    // Unauthorized PUT fails closed
    const badPut = await worker.fetch(
      new Request('https://api.cashclaw.cc/v1/fleet/manifest', {
        method: 'PUT',
        headers: { Authorization: 'Bearer wrong' },
        body: JSON.stringify({ version: '1.2.1', killSwitch: true }),
      }),
      env,
    );
    expect(badPut.status).toBe(401);

    // Authorized PUT updates manifest
    const goodPut = await worker.fetch(
      new Request('https://api.cashclaw.cc/v1/fleet/manifest', {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin-secret-456', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: '1.2.1',
          tarballUrl: 'https://github.com/minhlongs/algo-trader/releases/download/qk-v1.2.1/quantkit-v1.2.1.tar.gz',
          sha256: 'a'.repeat(64),
          canaryPct: 10,
          killSwitch: true,
        }),
      }),
      env,
    );
    expect(goodPut.status).toBe(200);

    const res2 = await worker.fetch(new Request('https://api.cashclaw.cc/v1/fleet/manifest'), env);
    const j2 = (await res2.json()) as { manifest: { version: string; killSwitch: boolean; canaryPct: number } };
    expect(j2.manifest.version).toBe('1.2.1');
    expect(j2.manifest.killSwitch).toBe(true);
    expect(j2.manifest.canaryPct).toBe(10);
  });

  it('POST /v1/fleet/heartbeat ingests node telemetry and GET /v1/fleet/nodes returns fleet roster', async () => {
    const env = makeEnv();

    // Missing token -> 401
    const unauth = await worker.fetch(
      new Request('https://api.cashclaw.cc/v1/fleet/heartbeat', {
        method: 'POST',
        body: JSON.stringify({ nodeId: 'thong' }),
      }),
      env,
    );
    expect(unauth.status).toBe(401);

    // Invalid nodeId -> 400
    const badId = await worker.fetch(
      new Request('https://api.cashclaw.cc/v1/fleet/heartbeat', {
        method: 'POST',
        headers: { Authorization: 'Bearer ingest-secret-123' },
        body: JSON.stringify({ nodeId: '../etc/passwd' }),
      }),
      env,
    );
    expect(badId.status).toBe(400);

    // Valid heartbeats for Node 1 and THONG
    for (const node of [
      { nodeId: 'node1-local', version: '1.2.0', equityUsd: 807.81, realizedPnlUsd: -169.62, openMtmUsd: -22.57, openTrades: 85, resolvedN: 69 },
      { nodeId: 'thong', version: '1.2.0', equityUsd: 1083.57, realizedPnlUsd: 15.4, openMtmUsd: 68.17, openTrades: 20, resolvedN: 1 },
    ]) {
      const r = await worker.fetch(
        new Request('https://api.cashclaw.cc/v1/fleet/heartbeat', {
          method: 'POST',
          headers: { Authorization: 'Bearer ingest-secret-123', 'Content-Type': 'application/json' },
          body: JSON.stringify(node),
        }),
        env,
      );
      expect(r.status).toBe(200);
    }

    // GET /v1/fleet/nodes fails closed without admin token
    const noAdmin = await worker.fetch(new Request('https://api.cashclaw.cc/v1/fleet/nodes'), env);
    expect(noAdmin.status).toBe(401);

    // GET /v1/fleet/nodes succeeds with admin token
    const roster = await worker.fetch(
      new Request('https://api.cashclaw.cc/v1/fleet/nodes', {
        headers: { Authorization: 'Bearer admin-secret-456' },
      }),
      env,
    );
    expect(roster.status).toBe(200);
    const body = (await roster.json()) as { ok: boolean; count: number; nodes: Array<{ nodeId: string; equityUsd: number }> };
    expect(body.ok).toBe(true);
    expect(body.count).toBe(2);
    expect(body.nodes.map((n) => n.nodeId).sort()).toEqual(['node1-local', 'thong']);
  });

  it('fails closed with 503 when fleet tokens are not configured', async () => {
    const env = makeEnv({ FLEET_INGEST_TOKEN: '', FLEET_ADMIN_TOKEN: '' });
    const r1 = await worker.fetch(
      new Request('https://api.cashclaw.cc/v1/fleet/heartbeat', { method: 'POST', body: '{}' }),
      env,
    );
    expect(r1.status).toBe(503);
    const r2 = await worker.fetch(new Request('https://api.cashclaw.cc/v1/fleet/nodes'), env);
    expect(r2.status).toBe(503);
  });
});
