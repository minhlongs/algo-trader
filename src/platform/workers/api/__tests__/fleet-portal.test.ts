import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { D1Database, KVNamespace } from '@cloudflare/workers-types';
import type { Env } from '../../edge-proxy-types';
import {
  handleAdminCouponPost,
  handleAdminRevokePost,
  handleBillingWebhookPost,
  handleLicenseClaimPost,
  handlePortalRedeemPost,
} from '../fleet-portal';
import { handleFleetHeartbeatPost, handleFleetManifestGet } from '../fleet';
import { renderPortalHtml } from '../fleet-portal-html';
import { verifyQuantKitLicense } from '../../../../core/license/ed25519-license';

function createMockKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => { store.set(k, v); },
    delete: async (k: string) => { store.delete(k); },
    list: async (opts?: { prefix?: string }) => ({
      keys: [...store.keys()]
        .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
        .map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    }),
  } as unknown as KVNamespace;
}

interface MockCoupon {
  code: string;
  discount_pct: number;
  max_uses: number;
  usage_count: number;
  tier: string;
  kits_json: string;
  days: number;
  expires_at_ms: number;
  active: number;
}

interface MockClaim {
  code_hash: string;
  email: string;
  node_label: string;
  coupon_code: string | null;
  source: string;
  tier: string;
  kits_json: string;
  days: number;
  expires_at_ms: number;
  used_at_ms: number | null;
  claimed_machine_hash: string | null;
  claimed_jti: string | null;
}

interface MockLicense {
  jti: string;
  kid: string;
  sub: string;
  tier: string;
  kits_json: string;
  machine_hash: string;
  node_id: string;
  ingest_token_hash: string;
  revoked_at_ms: number | null;
}

function createMockD1(): D1Database {
  const coupons = new Map<string, MockCoupon>();
  const claims = new Map<string, MockClaim>();
  const licenses = new Map<string, MockLicense>();

  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const stmt = {
      bind: (...b: unknown[]) => { args = b; return stmt; },
      first: async <T,>(): Promise<T | null> => {
        if (sql.includes('UPDATE fleet_coupons')) {
          const [code, nowMs] = args as [string, number];
          const c = coupons.get(code);
          if (!c || c.active !== 1 || c.discount_pct !== 100 || c.usage_count >= c.max_uses || c.expires_at_ms <= nowMs) {
            return null;
          }
          c.usage_count += 1;
          return { ...c } as unknown as T;
        }
        if (sql.includes('UPDATE fleet_claims')) {
          const [nowMs, machineHash, jti, codeHash] = args as [number, string, string, string];
          const cl = claims.get(codeHash);
          if (!cl || cl.used_at_ms !== null || cl.expires_at_ms <= nowMs) return null;
          cl.used_at_ms = nowMs;
          cl.claimed_machine_hash = machineHash;
          cl.claimed_jti = jti;
          return { ...cl } as unknown as T;
        }
        if (sql.includes('UPDATE fleet_licenses SET revoked_at_ms')) {
          const [nowMs, jti] = args as [number, string];
          const lic = licenses.get(jti);
          if (!lic) return null;
          lic.revoked_at_ms = nowMs;
          return { jti: lic.jti, ingest_token_hash: lic.ingest_token_hash } as unknown as T;
        }
        return null;
      },
      run: async () => {
        if (sql.includes('INSERT INTO fleet_coupons')) {
          const [code, discount_pct, max_uses, tier, kits_json, days, expires_at_ms, active] =
            args as [string, number, number, string, string, number, number, number];
          coupons.set(code, { code, discount_pct, max_uses, usage_count: 0, tier, kits_json, days, expires_at_ms, active });
        } else if (sql.includes('INSERT INTO fleet_claims')) {
          const [code_hash, email, node_label, coupon_code, tier, kits_json, days, expires_at_ms] =
            sql.includes("'coupon'")
              ? (args as [string, string, string, string, string, string, number, number])
              : [args[0] as string, args[1] as string, args[2] as string, null, args[4] as string, args[5] as string, args[6] as number, args[7] as number];
          claims.set(code_hash, {
            code_hash, email, node_label, coupon_code, source: 'coupon', tier, kits_json, days, expires_at_ms,
            used_at_ms: null, claimed_machine_hash: null, claimed_jti: null,
          });
        } else if (sql.includes('INSERT INTO fleet_licenses')) {
          const [jti, kid, sub, tier, kits_json, machine_hash, node_id, ingest_token_hash] =
            args as [string, string, string, string, string, string, string, string];
          licenses.set(jti, { jti, kid, sub, tier, kits_json, machine_hash, node_id, ingest_token_hash, revoked_at_ms: null });
        }
        return { success: true };
      },
      all: async <T,>() => {
        if (sql.includes('SELECT jti FROM fleet_licenses')) {
          const results = [...licenses.values()].filter((l) => l.revoked_at_ms !== null).map((l) => ({ jti: l.jti }));
          return { results: results as unknown as T[] };
        }
        return { results: [] as T[] };
      },
    };
    return stmt;
  };
  return { prepare } as unknown as D1Database;
}

describe('QuantKit RaaS Web Key Portal (D1 Atomic Coupons + Ed25519 Claim + Per-Node Token + Revocation)', () => {
  it('completes full MYTHO100 $0 redeem -> WebCrypto Ed25519 claim -> per-node heartbeat -> anti-spoof -> revoke', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const env: Env = {
      CACHE: createMockKv(),
      FLEET_DB: createMockD1(),
      ENVIRONMENT: 'test',
      JWT_SECRET: 'unused',
      FLEET_ADMIN_TOKEN: 'admin-secret-123456',
      FLEET_INGEST_TOKEN: 'legacy-ingest-123456',
      QUANTKIT_ISSUER_PRIVATE_KEY: privateKey,
      BILLING_WEBHOOK_SECRET: 'billing-secret-123456',
    };
    const origin = 'https://quantkit-fleet.minhlong-rice.workers.dev';

    // Portal HTML renders Vietnamese 1-command UX
    const html = renderPortalHtml(origin);
    expect(html).toContain('MYTHO100');
    expect(html).toContain('/v1/portal/redeem');

    // 1. Admin creates MYTHO100 ($0, maxUses=1)
    const createRes = await handleAdminCouponPost(
      new Request(`${origin}/v1/admin/coupons`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-secret-123456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'MYTHO100', discountPct: 100, maxUses: 1, tier: 'pro', days: 365 }),
      }),
      env,
    );
    expect(createRes.status).toBe(200);

    // 2. User redeems MYTHO100 -> gets 1-line installCmd + Claim Code
    const redeemRes = await handlePortalRedeemPost(
      new Request(`${origin}/v1/portal/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
        body: JSON.stringify({ email: 'mytho@quantkit.vn', nodeLabel: 'mytho-m1max', couponCode: 'MYTHO100' }),
      }),
      env,
      origin,
    );
    expect(redeemRes.status).toBe(200);
    const redeemJson = (await redeemRes.json()) as { ok: boolean; claimCode: string; installCmd: string };
    expect(redeemJson.ok).toBe(true);
    expect(redeemJson.claimCode).toMatch(/^QK-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(redeemJson.installCmd).toContain(`--claim ${redeemJson.claimCode}`);

    // Second redeem on maxUses=1 fails atomically
    const exhaustedRes = await handlePortalRedeemPost(
      new Request(`${origin}/v1/portal/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.5' },
        body: JSON.stringify({ email: 'other@quantkit.vn', couponCode: 'MYTHO100' }),
      }),
      env,
      origin,
    );
    expect(exhaustedRes.status).toBe(404);

    // 3. Machine claims code -> receives Ed25519 license verified by Node verifier + per-node ingestToken
    const machineHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const claimRes = await handleLicenseClaimPost(
      new Request(`${origin}/v1/license/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
        body: JSON.stringify({ claimCode: redeemJson.claimCode, machineHash, nodeId: 'mytho-m1max' }),
      }),
      env,
      origin,
    );
    expect(claimRes.status).toBe(200);
    const claimJson = (await claimRes.json()) as {
      ok: boolean;
      jti: string;
      licenseToken: string;
      fleet: { ingestToken: string; nodeId: string };
    };
    const verified = verifyQuantKitLicense(claimJson.licenseToken, {
      machineHash,
      requiredKit: 'polykit',
      publicKeysByKid: { '2026-q4-web': publicKey },
    });
    expect(verified.status).toBe('active');
    expect(verified.allowEntries).toBe(true);
    expect(verified.claims?.kits).toEqual(['polykit', 'cashclawkit', 'hyperforestkit']);

    // Replay of same Claim Code fails closed
    const replayRes = await handleLicenseClaimPost(
      new Request(`${origin}/v1/license/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
        body: JSON.stringify({ claimCode: redeemJson.claimCode, machineHash }),
      }),
      env,
      origin,
    );
    expect(replayRes.status).toBe(404);

    // 4. Per-node ingestToken is namespaced by server-generated jti suffix (prevents nodeId hijack), fails 403 if spoofing another node
    expect(claimJson.fleet.nodeId).toBe(`mytho-m1max-${claimJson.jti.slice(-6)}`);
    const hbOk = await handleFleetHeartbeatPost(
      new Request(`${origin}/v1/fleet/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${claimJson.fleet.ingestToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: claimJson.fleet.nodeId, version: '1.3.0', equityUsd: 1000 }),
      }),
      env,
    );
    expect(hbOk.status).toBe(200);

    const hbSpoof = await handleFleetHeartbeatPost(
      new Request(`${origin}/v1/fleet/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${claimJson.fleet.ingestToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: 'node1-local', version: '1.3.0', equityUsd: 999999 }),
      }),
      env,
    );
    expect(hbSpoof.status).toBe(403);

    // 5. Admin revokes jti -> per-node token dies immediately & manifest carries revokedJtis
    const revRes = await handleAdminRevokePost(
      new Request(`${origin}/v1/admin/revoke`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-secret-123456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jti: claimJson.jti }),
      }),
      env,
    );
    expect(revRes.status).toBe(200);

    const hbAfterRevoke = await handleFleetHeartbeatPost(
      new Request(`${origin}/v1/fleet/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${claimJson.fleet.ingestToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: 'mytho-m1max', version: '1.3.0', equityUsd: 1000 }),
      }),
      env,
    );
    expect(hbAfterRevoke.status).toBe(401);

    const manifestRes = await handleFleetManifestGet(env);
    const manifestJson = (await manifestRes.json()) as { manifest: { revokedJtis: string[] } };
    expect(manifestJson.manifest.revokedJtis).toContain(claimJson.jti);

    // 6. Paid RaaS Billing webhook (SePay / Polar) mints 7-day Claim Code
    const billRes = await handleBillingWebhookPost(
      new Request(`${origin}/v1/webhooks/billing`, {
        method: 'POST',
        headers: { 'X-Billing-Secret': 'billing-secret-123456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'sepay', email: 'buyer@m1max.vn', tier: 'pro', days: 30 }),
      }),
      env,
      origin,
    );
    expect(billRes.status).toBe(200);
    const billJson = (await billRes.json()) as { ok: boolean; claimCode: string; installCmd: string };
    expect(billJson.ok).toBe(true);
    expect(billJson.claimCode).toMatch(/^QK-/);
  });
});
