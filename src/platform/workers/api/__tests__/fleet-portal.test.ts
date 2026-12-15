import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { D1Database, KVNamespace } from '@cloudflare/workers-types';
import type { Env } from '../../edge-proxy-types';
import {
  handleAdminCouponPost,
  handleAdminRevokePost,
  handleLicenseClaimPost,
  handlePortalRedeemPost,
} from '../fleet-portal';
import {
  handleNowPaymentsWebhookPost,
  handleOrderStatusGet,
  handlePortalCheckoutPost,
} from '../fleet-nowpayments';
import {
  handleAdminNodeCommandPost,
  handleFleetHeartbeatPost,
  handleFleetManifestGet,
  handleFleetNodesGet,
} from '../fleet';
import { renderPortalHtml } from '../fleet-portal-html';
import { renderDashboardHtml, renderOrderStatusHtml, renderPwaManifestJson } from '../fleet-dashboard-html';
import { sortObjectDeep } from '../../nowpayments-utils';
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
  code: string; discount_pct: number; max_uses: number; usage_count: number;
  tier: string; kits_json: string; days: number; expires_at_ms: number; active: number;
}
interface MockClaim {
  code_hash: string; email: string; node_label: string; coupon_code: string | null;
  source: string; tier: string; kits_json: string; days: number; expires_at_ms: number;
  used_at_ms: number | null; claimed_machine_hash: string | null; claimed_jti: string | null;
}
interface MockLicense {
  jti: string; kid: string; sub: string; tier: string; kits_json: string;
  machine_hash: string; node_id: string; ingest_token_hash: string;
  revoked_at_ms: number | null; expires_at_ms: number;
}
interface MockOrder {
  order_id: string; poll_token_hash: string; email: string; node_label: string;
  plan_id: string; tier: string; kits_json: string; days: number; expected_usd: number;
  status: string; nowpayments_invoice_id: string | null; nowpayments_payment_id: string | null;
  claim_code_hash: string | null;
}
interface MockNode {
  node_id: string; version: string; os: string; mode: string;
  equity_usd: number | null; bankroll_usd: number | null; realized_pnl_usd: number;
  open_mtm_usd: number; open_trades: number; tracked_markets: number; resolved_n: number;
  brier: number | null; avg_clv_bps: number | null; p0_count: number;
  daemon_updated_at_ms: number | null; desired_cmd: string | null; desired_cmd_at_ms: number | null; reported_at_ms: number;
}

function createMockD1(): D1Database {
  const coupons = new Map<string, MockCoupon>();
  const claims = new Map<string, MockClaim>();
  const licenses = new Map<string, MockLicense>();
  const orders = new Map<string, MockOrder>();
  const nodes = new Map<string, MockNode>();
  const rateLimits = new Map<string, { hits: number; reset_at_ms: number }>();

  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const stmt = {
      bind: (...b: unknown[]) => { args = b; return stmt; },
      first: async <T,>(): Promise<T | null> => {
        if (sql.includes('INSERT INTO fleet_rate_limits')) {
          const [key, nextReset, nowMs] = args as [string, number, number];
          const cur = rateLimits.get(key);
          const next = !cur || cur.reset_at_ms <= nowMs ? { hits: 1, reset_at_ms: nextReset } : { hits: cur.hits + 1, reset_at_ms: cur.reset_at_ms };
          rateLimits.set(key, next);
          return { hits: next.hits } as unknown as T;
        }
        if (sql.includes('UPDATE fleet_coupons')) {
          const [code, nowMs] = args as [string, number];
          const c = coupons.get(code);
          if (!c || c.active !== 1 || c.discount_pct !== 100 || c.usage_count >= c.max_uses || c.expires_at_ms <= nowMs) return null;
          c.usage_count += 1;
          return { ...c } as unknown as T;
        }
        if (sql.includes('UPDATE fleet_claims')) {
          const [nowMs, machineHash, jti, codeHash] = args as [number, string, string, string];
          const cl = claims.get(codeHash);
          if (!cl || cl.used_at_ms !== null || cl.expires_at_ms <= nowMs) return null;
          cl.used_at_ms = nowMs; cl.claimed_machine_hash = machineHash; cl.claimed_jti = jti;
          return { ...cl } as unknown as T;
        }
        if (sql.includes('SELECT node_id, revoked_at_ms, expires_at_ms FROM fleet_licenses')) {
          const [tokenHash] = args as [string];
          const lic = [...licenses.values()].find((l) => l.ingest_token_hash === tokenHash);
          return (lic ? { node_id: lic.node_id, revoked_at_ms: lic.revoked_at_ms, expires_at_ms: lic.expires_at_ms } : null) as unknown as T | null;
        }
        if (sql.includes('UPDATE fleet_licenses SET revoked_at_ms')) {
          const [nowMs, jti] = args as [number, string];
          const lic = licenses.get(jti);
          if (!lic) return null;
          lic.revoked_at_ms = nowMs;
          return { jti: lic.jti, ingest_token_hash: lic.ingest_token_hash } as unknown as T;
        }
        if (sql.includes('FROM fleet_orders WHERE order_id')) {
          const [orderId] = args as [string];
          return (orders.get(orderId) ?? null) as unknown as T | null;
        }
        if (/UPDATE fleet_orders\s+SET status = 'paid'/.test(sql)) {
          const [paymentId, codeHash, _paidAt, orderId] = args as [string, string, number, string];
          const o = orders.get(orderId);
          if (!o || o.status !== 'pending') return null;
          o.status = 'paid'; o.nowpayments_payment_id = paymentId; o.claim_code_hash = codeHash;
          return { order_id: o.order_id } as unknown as T;
        }
        if (sql.includes('INSERT INTO fleet_nodes')) {
          const [node_id, version, os, mode, equity_usd, bankroll_usd, realized_pnl_usd, open_mtm_usd, open_trades, tracked_markets, resolved_n, brier, avg_clv_bps, p0_count, daemon_updated_at_ms, reported_at_ms] =
            args as [string, string, string, string, number | null, number | null, number, number, number, number, number, number | null, number | null, number, number | null, number];
          const prev = nodes.get(node_id);
          const next: MockNode = {
            node_id, version, os, mode, equity_usd, bankroll_usd, realized_pnl_usd, open_mtm_usd,
            open_trades, tracked_markets, resolved_n, brier, avg_clv_bps, p0_count, daemon_updated_at_ms,
            desired_cmd: prev?.desired_cmd ?? null, desired_cmd_at_ms: prev?.desired_cmd_at_ms ?? null, reported_at_ms,
          };
          nodes.set(node_id, next);
          return { desired_cmd: next.desired_cmd, desired_cmd_at_ms: next.desired_cmd_at_ms } as unknown as T;
        }
        if (sql.includes('UPDATE fleet_nodes SET desired_cmd = ?,')) {
          const [cmd, ts, nodeId] = args as [string, number, string];
          const n = nodes.get(nodeId);
          if (!n) return null;
          n.desired_cmd = cmd;
          n.desired_cmd_at_ms = ts;
          return { node_id: n.node_id } as unknown as T;
        }
        return null;
      },
      run: async () => {
        if (sql.includes('INSERT INTO fleet_coupons')) {
          const [code, discount_pct, max_uses, tier, kits_json, days, expires_at_ms, active] =
            args as [string, number, number, string, string, number, number, number];
          coupons.set(code, { code, discount_pct, max_uses, usage_count: 0, tier, kits_json, days, expires_at_ms, active });
        } else if (sql.includes('INSERT INTO fleet_claims')) {
          const isCoupon = sql.includes("'coupon'");
          const [code_hash, email, node_label, coupon_code, tier, kits_json, days, expires_at_ms] = isCoupon
            ? (args as [string, string, string, string, string, string, number, number])
            : [args[0] as string, args[1] as string, args[2] as string, null, args[3] as string, args[4] as string, args[5] as number, args[6] as number];
          claims.set(code_hash, {
            code_hash, email, node_label, coupon_code, source: isCoupon ? 'coupon' : 'nowpayments',
            tier, kits_json, days, expires_at_ms, used_at_ms: null, claimed_machine_hash: null, claimed_jti: null,
          });
        } else if (sql.includes('INSERT INTO fleet_licenses')) {
          const [jti, kid, sub, tier, kits_json, machine_hash, node_id, ingest_token_hash, _iat, expires_at_ms] =
            args as [string, string, string, string, string, string, string, string, number, number];
          licenses.set(jti, { jti, kid, sub, tier, kits_json, machine_hash, node_id, ingest_token_hash, revoked_at_ms: null, expires_at_ms });
        } else if (sql.includes('INSERT INTO fleet_orders')) {
          const [order_id, poll_token_hash, email, node_label, plan_id, tier, kits_json, days, expected_usd] =
            args as [string, string, string, string, string, string, string, number, number];
          orders.set(order_id, {
            order_id, poll_token_hash, email, node_label, plan_id, tier, kits_json, days, expected_usd,
            status: 'pending', nowpayments_invoice_id: null, nowpayments_payment_id: null, claim_code_hash: null,
          });
        } else if (sql.includes('UPDATE fleet_nodes SET desired_cmd = NULL')) {
          const [nodeId, cmd, ts] = args as [string, string, number];
          const n = nodes.get(nodeId);
          if (n && n.desired_cmd === cmd && n.desired_cmd_at_ms === ts) n.desired_cmd = null;
        } else if (sql.includes('UPDATE fleet_orders SET nowpayments_invoice_id')) {
          const [invId, orderId] = args as [string, string];
          const o = orders.get(orderId);
          if (o) o.nowpayments_invoice_id = invId;
        }
        return { success: true };
      },
      all: async <T,>() => {
        if (sql.includes('SELECT jti FROM fleet_licenses')) {
          return { results: [...licenses.values()].filter((l) => l.revoked_at_ms !== null).map((l) => ({ jti: l.jti })) as unknown as T[] };
        }
        if (sql.includes('FROM fleet_nodes ORDER BY')) {
          return { results: [...nodes.values()].sort((a, b) => b.reported_at_ms - a.reported_at_ms) as unknown as T[] };
        }
        return { results: [] as T[] };
      },
    };
    return stmt;
  };
  return { prepare } as unknown as D1Database;
}

function signNowPaymentsIpn(body: Record<string, unknown>, secret: string): string {
  return crypto.createHmac('sha512', secret).update(JSON.stringify(sortObjectDeep(body))).digest('hex');
}

describe('QuantKit v1.4 RaaS Portal (D1 Coupons + Ed25519 Claim + D1 Fleet + NOWPayments-Only + PWA)', () => {
  it('completes MYTHO100 $0 redeem -> claim -> D1 heartbeat + command -> anti-spoof -> revoke', async () => {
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
    };
    const origin = 'https://quantkit-fleet.minhlong-rice.workers.dev';

    expect(renderPortalHtml(origin)).toContain('MYTHO100');
    expect(renderPortalHtml(origin)).toContain('/v1/portal/checkout');
    expect(renderDashboardHtml(origin)).toContain('/v1/fleet/nodes');
    expect(renderOrderStatusHtml(origin, 'qko_test1')).toContain('qko_test1');
    expect(JSON.parse(renderPwaManifestJson()).start_url).toBe('/dashboard');

    const createRes = await handleAdminCouponPost(
      new Request(`${origin}/v1/admin/coupons`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-secret-123456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'MYTHO100', discountPct: 100, maxUses: 1, tier: 'pro', days: 365 }),
      }),
      env,
    );
    expect(createRes.status).toBe(200);

    const redeemRes = await handlePortalRedeemPost(
      new Request(`${origin}/v1/portal/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
        body: JSON.stringify({ email: 'mytho@quantkit.us', nodeLabel: 'mytho-m1max', couponCode: 'MYTHO100' }),
      }),
      env,
      origin,
    );
    expect(redeemRes.status).toBe(200);
    const redeemJson = (await redeemRes.json()) as { ok: boolean; claimCode: string; installCmd: string };
    expect(redeemJson.claimCode).toMatch(/^QK-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);

    const exhaustedRes = await handlePortalRedeemPost(
      new Request(`${origin}/v1/portal/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.5' },
        body: JSON.stringify({ email: 'other@quantkit.us', couponCode: 'MYTHO100' }),
      }),
      env,
      origin,
    );
    expect(exhaustedRes.status).toBe(404);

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
    const claimJson = (await claimRes.json()) as { jti: string; licenseToken: string; fleet: { ingestToken: string; nodeId: string } };
    const verified = verifyQuantKitLicense(claimJson.licenseToken, { machineHash, requiredKit: 'polykit', publicKeysByKid: { '2026-q4-web': publicKey } });
    expect(verified.status).toBe('active');
    expect(claimJson.fleet.nodeId).toBe(`mytho-m1max-${claimJson.jti.slice(-6)}`);

    // D1-backed heartbeat + bundled manifest + admin remote command
    const hbOk = await handleFleetHeartbeatPost(
      new Request(`${origin}/v1/fleet/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${claimJson.fleet.ingestToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: claimJson.fleet.nodeId, version: '1.4.0', equityUsd: 1050 }),
      }),
      env,
    );
    expect(hbOk.status).toBe(200);
    const hbJson = (await hbOk.json()) as { ok: boolean; manifest: { version: string }; command: string | null };
    expect(hbJson.manifest.version).toBe('1.4.0');
    expect(hbJson.command).toBeNull();

    const cmdRes = await handleAdminNodeCommandPost(
      new Request(`${origin}/v1/admin/nodes/${claimJson.fleet.nodeId}/cmd`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-secret-123456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'pause' }),
      }),
      env,
      claimJson.fleet.nodeId,
    );
    expect(cmdRes.status).toBe(200);

    const hbCmd = await handleFleetHeartbeatPost(
      new Request(`${origin}/v1/fleet/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${claimJson.fleet.ingestToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: claimJson.fleet.nodeId, version: '1.4.0', equityUsd: 1050 }),
      }),
      env,
    );
    expect(((await hbCmd.json()) as { command: string }).command).toBe('pause');

    // Once delivered, desired_cmd is atomically cleared so subsequent heartbeats do not re-trigger
    const hbCleared = await handleFleetHeartbeatPost(
      new Request(`${origin}/v1/fleet/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${claimJson.fleet.ingestToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: claimJson.fleet.nodeId, version: '1.4.0', equityUsd: 1050 }),
      }),
      env,
    );
    expect(((await hbCleared.json()) as { command: string | null }).command).toBeNull();

    const nodesRes = await handleFleetNodesGet(
      new Request(`${origin}/v1/fleet/nodes`, { headers: { Authorization: 'Bearer admin-secret-123456' } }),
      env,
    );
    const nodesJson = (await nodesRes.json()) as { count: number; nodes: Array<{ nodeId: string }> };
    expect(nodesJson.count).toBe(1);
    expect(nodesJson.nodes[0].nodeId).toBe(claimJson.fleet.nodeId);

    const hbSpoof = await handleFleetHeartbeatPost(
      new Request(`${origin}/v1/fleet/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${claimJson.fleet.ingestToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: 'node1-local', version: '1.4.0', equityUsd: 999999 }),
      }),
      env,
    );
    expect(hbSpoof.status).toBe(403);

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
        body: JSON.stringify({ nodeId: claimJson.fleet.nodeId, version: '1.4.0', equityUsd: 1050 }),
      }),
      env,
    );
    expect(hbAfterRevoke.status).toBe(401);

    const manifestJson = (await (await handleFleetManifestGet(env)).json()) as { manifest: { revokedJtis: string[] } };
    expect(manifestJson.manifest.revokedJtis).toContain(claimJson.jti);
  });

  it('completes NOWPayments-only checkout -> HMAC-SHA512 IPN (finished-only, atomic dedup, CF Email) -> order poll', async () => {
    const sentEmails: Array<{ to: string | string[]; subject: string; text?: string }> = [];
    const env: Env = {
      CACHE: createMockKv(),
      FLEET_DB: createMockD1(),
      ENVIRONMENT: 'test',
      JWT_SECRET: 'unused',
      NOWPAYMENTS_API_KEY: 'np-api-test-key',
      NOWPAYMENTS_IPN_SECRET: 'np-ipn-test-secret-123456',
      EMAIL: {
        send: async (msg) => { sentEmails.push(msg); return { messageId: 'cf-msg-1' }; },
      },
    };
    const origin = 'https://quantkit-fleet.minhlong-rice.workers.dev';
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'inv_999', invoice_url: 'https://nowpayments.io/payment/?iid=inv_999' }), { status: 200 });

    const checkoutRes = await handlePortalCheckoutPost(
      new Request(`${origin}/v1/portal/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'buyer@quantkit.us', nodeLabel: 'buyer-m1max', planId: 'pro_monthly' }),
      }),
      env,
      origin,
      mockFetch,
    );
    expect(checkoutRes.status).toBe(200);
    const checkout = (await checkoutRes.json()) as { ok: boolean; orderId: string; pollToken: string; invoiceUrl: string };
    expect(checkout.invoiceUrl).toContain('nowpayments.io');

    // Invalid HMAC rejected 401
    const badSig = await handleNowPaymentsWebhookPost(
      new Request(`${origin}/v1/webhooks/nowpayments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-nowpayments-sig': '0'.repeat(128) },
        body: JSON.stringify({ order_id: checkout.orderId, payment_status: 'finished', price_currency: 'usd', price_amount: 99 }),
      }),
      env,
      origin,
    );
    expect(badSig.status).toBe(401);

    // `confirmed` does NOT mint
    const confirmedBody = { order_id: checkout.orderId, payment_id: 'pay_1', payment_status: 'confirmed', price_currency: 'usd', price_amount: 99 };
    const confirmedRes = await handleNowPaymentsWebhookPost(
      new Request(`${origin}/v1/webhooks/nowpayments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-nowpayments-sig': signNowPaymentsIpn(confirmedBody, env.NOWPAYMENTS_IPN_SECRET!) },
        body: JSON.stringify(confirmedBody),
      }),
      env,
      origin,
    );
    expect(confirmedRes.status).toBe(200);
    expect(((await confirmedRes.json()) as { ignored: boolean }).ignored).toBe(true);
    expect(sentEmails.length).toBe(0);

    // `finished` atomically mints + sends Cloudflare Email
    const finishedBody = { order_id: checkout.orderId, payment_id: 'pay_1', payment_status: 'finished', price_currency: 'usd', price_amount: 99 };
    const finishedSig = signNowPaymentsIpn(finishedBody, env.NOWPAYMENTS_IPN_SECRET!);
    const finishedRes = await handleNowPaymentsWebhookPost(
      new Request(`${origin}/v1/webhooks/nowpayments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-nowpayments-sig': finishedSig },
        body: JSON.stringify(finishedBody),
      }),
      env,
      origin,
    );
    expect(finishedRes.status).toBe(200);
    expect(sentEmails.length).toBe(1);
    expect(sentEmails[0].text).toContain('--claim QK-');

    // Duplicate replay deduplicated cleanly (no second email/mint)
    const dupRes = await handleNowPaymentsWebhookPost(
      new Request(`${origin}/v1/webhooks/nowpayments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-nowpayments-sig': finishedSig },
        body: JSON.stringify(finishedBody),
      }),
      env,
      origin,
    );
    expect(((await dupRes.json()) as { dedup: boolean }).dedup).toBe(true);
    expect(sentEmails.length).toBe(1);

    // Order status poll rejects bad token, returns installCmd for valid token
    const badPoll = await handleOrderStatusGet(
      new Request(`${origin}/v1/portal/orders/${checkout.orderId}`, { headers: { 'X-Order-Token': 'wrong-token-1234567890' } }),
      env,
      origin,
      checkout.orderId,
    );
    expect(badPoll.status).toBe(401);

    const goodPoll = await handleOrderStatusGet(
      new Request(`${origin}/v1/portal/orders/${checkout.orderId}`, { headers: { 'X-Order-Token': checkout.pollToken } }),
      env,
      origin,
      checkout.orderId,
    );
    expect(goodPoll.status).toBe(200);
    const pollJson = (await goodPoll.json()) as { status: string; installCmd: string };
    expect(pollJson.status).toBe('paid');
    expect(pollJson.installCmd).toContain(`${origin}/install.sh`);
  });
});
