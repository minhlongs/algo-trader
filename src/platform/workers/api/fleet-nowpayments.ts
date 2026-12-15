/**
 * fleet-nowpayments.ts — NOWPayments-Only Crypto Checkout & IPN Webhook for QuantKit RaaS.
 *
 * Security & correctness invariants:
 *   - HMAC-SHA512 over `JSON.stringify(sortObjectDeep(parsed))` with constant-time compare
 *   - Mints 7-day Claim Code ONLY when `payment_status === 'finished'` (never early on `confirmed`)
 *   - Atomic D1 `UPDATE fleet_orders ... WHERE order_id = ? AND status = 'pending' RETURNING *`
 *   - Fail-closed 503 when `FLEET_DB`, `NOWPAYMENTS_API_KEY`, or `NOWPAYMENTS_IPN_SECRET` is missing
 *   - Optional native Cloudflare `env.EMAIL.send(...)` receipt delivery ($0, zero Resend/SMTP)
 */

import type { Env } from '../edge-proxy-types';
import { SECURITY_HEADERS } from '../edge-proxy-constants';
import { constantTimeEqual as hexTimingEqual, sortObjectDeep } from '../nowpayments-utils';
import { generateClaimCode, generateRandomHex, sha256Hex } from './fleet-portal-crypto';
import { checkIpRateLimit } from './fleet-portal';

const BILLING_CLAIM_TTL_MS = 7 * 86_400_000;
const ORDER_CLAIM_KV_TTL_SEC = 86_400;
const MAX_BODY_BYTES = 16_384;
const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;
const DEFAULT_KITS = ['polykit', 'cashclawkit', 'hyperforestkit'];

export interface RaaSPlan {
  readonly id: string;
  readonly label: string;
  readonly tier: 'pro';
  readonly priceUsd: number;
  readonly days: number;
  readonly kits: readonly string[];
}

export const RAAS_PLANS: Readonly<Record<string, RaaSPlan>> = Object.freeze({
  pro_monthly: { id: 'pro_monthly', label: 'QuantKit Pro (30 ngày)', tier: 'pro', priceUsd: 99, days: 30, kits: DEFAULT_KITS },
  pro_yearly: { id: 'pro_yearly', label: 'QuantKit Pro (365 ngày)', tier: 'pro', priceUsd: 890, days: 365, kits: DEFAULT_KITS },
});

interface OrderRow {
  order_id: string;
  poll_token_hash: string;
  email: string;
  node_label: string;
  plan_id: string;
  tier: string;
  kits_json: string;
  days: number;
  expected_usd: number;
  status: string;
  nowpayments_invoice_id: string | null;
  claim_code_hash: string | null;
}

function jsonResp(payload: unknown, status = 200, origin = '*'): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Order-Token',
      ...SECURITY_HEADERS,
    },
  });
}

function sanitizeNodeId(raw: string, fallback = 'm1max-node'): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return NODE_ID_RE.test(clean) ? clean : fallback;
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const cl = Number(request.headers.get('Content-Length') ?? 0);
  if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) return null;
  const text = await request.text();
  if (!text || new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch { return null; }
}

export async function verifyNowPaymentsSignature(
  parsedBody: Record<string, unknown>,
  signatureHeader: string | null,
  ipnSecret: string,
): Promise<boolean> {
  const sig = String(signatureHeader ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(sig) || !ipnSecret) return false;
  const canonical = JSON.stringify(sortObjectDeep(parsedBody));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(ipnSecret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(canonical));
  const expectedHex = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, '0')).join('');
  return hexTimingEqual(sig, expectedHex);
}

async function sendClaimEmailBestEffort(
  env: Env,
  params: { to: string; claimCode: string; installCmd: string; planLabel: string },
): Promise<void> {
  if (!env.EMAIL || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(params.to)) return;
  const from = String(env.EMAIL_FROM || 'QuantKit <noreply@mekongmind.com>').replace(/[\r\n]+/g, ' ').trim();
  const safeTo = params.to.replace(/[\r\n]+/g, ' ').trim();
  try {
    await env.EMAIL.send({
      to: safeTo,
      from,
      subject: `QuantKit RaaS — Lệnh cài đặt 1 dòng (${params.planLabel})`,
      text: [
        'Cảm ơn bạn đã kích hoạt QuantKit RaaS.',
        '',
        `Mã kích hoạt (hiệu lực 7 ngày): ${params.claimCode}`,
        '',
        'Dán đúng 1 dòng lệnh sau vào Terminal trên Mac M1 Max:',
        params.installCmd,
      ].join('\n'),
    });
  } catch { /* non-fatal: browser polling /order/:id still delivers the install command */ }
}

export async function handlePortalCheckoutPost(
  request: Request,
  env: Env,
  origin: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (!env.FLEET_DB) return jsonResp({ ok: false, error: 'fleet_db_unconfigured' }, 503, origin);
  if (!(await checkIpRateLimit(request, env, 'checkout'))) {
    return jsonResp({ ok: false, error: 'rate_limited', message: 'Thử lại sau vài phút.' }, 429, origin);
  }
  if (!env.NOWPAYMENTS_API_KEY) {
    return jsonResp({ ok: false, error: 'nowpayments_unconfigured', message: 'Cổng Crypto đang bảo trì, vui lòng dùng mã giảm giá.' }, 503, origin);
  }
  const body = await readJson(request);
  if (!body) return jsonResp({ ok: false, error: 'invalid_json' }, 400, origin);

  const email = String(body.email ?? '').trim().slice(0, 120);
  if (email.length < 3) return jsonResp({ ok: false, error: 'invalid_email', message: 'Vui lòng nhập email.' }, 400, origin);
  const planKey = String(body.planId ?? 'pro_monthly').trim().toLowerCase();
  const plan = Object.hasOwn(RAAS_PLANS, planKey) ? RAAS_PLANS[planKey] : null;
  if (!plan) return jsonResp({ ok: false, error: 'invalid_plan' }, 400, origin);

  const nodeLabel = sanitizeNodeId(String(body.nodeLabel ?? email.split('@')[0] ?? ''), 'm1max-node');
  const orderId = `qko_${generateRandomHex(12)}`;
  const pollToken = generateRandomHex(24);
  const pollTokenHash = await sha256Hex(pollToken);
  const nowMs = Date.now();

  await env.FLEET_DB.prepare(
    `INSERT INTO fleet_orders (order_id, poll_token_hash, email, node_label, plan_id, tier, kits_json, days, expected_usd, status, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).bind(orderId, pollTokenHash, email, nodeLabel, plan.id, plan.tier, JSON.stringify(plan.kits), plan.days, plan.priceUsd, nowMs).run();

  const npRes = await fetchImpl('https://api.nowpayments.io/v1/invoice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': env.NOWPAYMENTS_API_KEY },
    body: JSON.stringify({
      price_amount: plan.priceUsd,
      price_currency: 'usd',
      order_id: orderId,
      order_description: `${plan.label} — ${nodeLabel}`,
      ipn_callback_url: `${origin}/v1/webhooks/nowpayments`,
      success_url: `${origin}/order/${orderId}#t=${pollToken}`,
      cancel_url: `${origin}/?cancelled=1`,
      is_fixed_rate: true,
      is_fee_paid_by_user: true,
    }),
  });
  const npData = (await npRes.json().catch(() => ({}))) as { id?: string | number; invoice_url?: string };
  if (!npRes.ok || typeof npData.invoice_url !== 'string' || !npData.invoice_url.startsWith('https://')) {
    return jsonResp({ ok: false, error: 'nowpayments_invoice_failed' }, 502, origin);
  }
  await env.FLEET_DB.prepare(
    `UPDATE fleet_orders SET nowpayments_invoice_id = ? WHERE order_id = ?`,
  ).bind(String(npData.id ?? ''), orderId).run();

  return jsonResp({
    ok: true,
    orderId,
    planId: plan.id,
    priceUsd: plan.priceUsd,
    invoiceUrl: npData.invoice_url,
    pollToken,
    statusUrl: `${origin}/order/${orderId}#t=${pollToken}`,
  }, 200, origin);
}

export async function handleNowPaymentsWebhookPost(request: Request, env: Env, origin: string): Promise<Response> {
  if (!env.FLEET_DB || !env.NOWPAYMENTS_IPN_SECRET) {
    return jsonResp({ ok: false, error: 'nowpayments_ipn_unconfigured' }, 503, origin);
  }
  const body = await readJson(request);
  if (!body) return jsonResp({ ok: false, error: 'invalid_json' }, 400, origin);

  const validSig = await verifyNowPaymentsSignature(body, request.headers.get('x-nowpayments-sig'), env.NOWPAYMENTS_IPN_SECRET);
  if (!validSig) return jsonResp({ ok: false, error: 'invalid_signature' }, 401, origin);

  const orderId = String(body.order_id ?? '').trim();
  const paymentId = String(body.payment_id ?? '').trim();
  const status = String(body.payment_status ?? '').trim().toLowerCase();
  if (!orderId) return jsonResp({ ok: false, error: 'missing_order_id' }, 400, origin);

  if (status !== 'finished') {
    if (status === 'expired' || status === 'failed' || status === 'refunded') {
      await env.FLEET_DB.prepare(`UPDATE fleet_orders SET status = ? WHERE order_id = ? AND status = 'pending'`).bind(status, orderId).run();
    }
    return jsonResp({ ok: true, ignored: true, status }, 200, origin);
  }

  const order = await env.FLEET_DB.prepare(
    `SELECT order_id, poll_token_hash, email, node_label, plan_id, tier, kits_json, days, expected_usd, status, nowpayments_invoice_id, claim_code_hash
     FROM fleet_orders WHERE order_id = ? LIMIT 1`,
  ).bind(orderId).first<OrderRow>();
  if (!order) return jsonResp({ ok: false, error: 'order_not_found' }, 404, origin);

  const priceCurrency = String(body.price_currency ?? '').trim().toLowerCase();
  const priceAmount = Number(body.price_amount ?? 0);
  if (priceCurrency !== 'usd' || !Number.isFinite(priceAmount) || priceAmount < order.expected_usd - 0.01) {
    return jsonResp({ ok: false, error: 'underpaid_or_currency_mismatch' }, 422, origin);
  }

  const nowMs = Date.now();
  const claimCode = generateClaimCode();
  const codeHash = await sha256Hex(claimCode);
  let claimedOrder: { order_id: string } | null = null;
  try {
    claimedOrder = await env.FLEET_DB.prepare(
      `UPDATE fleet_orders
       SET status = 'paid', nowpayments_payment_id = ?, claim_code_hash = ?, paid_at_ms = ?
       WHERE order_id = ? AND status = 'pending'
       RETURNING order_id`,
    ).bind(paymentId || `np_${orderId}`, codeHash, nowMs, orderId).first<{ order_id: string }>();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(msg)) return jsonResp({ ok: true, dedup: true, orderId }, 200, origin);
    throw err;
  }

  if (!claimedOrder) {
    return jsonResp({ ok: true, dedup: true, orderId }, 200, origin);
  }

  await env.FLEET_DB.prepare(
    `INSERT INTO fleet_claims (code_hash, email, node_label, coupon_code, source, tier, kits_json, days, expires_at_ms, created_at_ms)
     VALUES (?, ?, ?, NULL, 'nowpayments', ?, ?, ?, ?, ?)`,
  ).bind(codeHash, order.email, order.node_label, order.tier, order.kits_json, order.days, nowMs + BILLING_CLAIM_TTL_MS, nowMs).run();

  const installCmd = `curl -fsSL ${origin}/install.sh | sh -s -- --claim ${claimCode} --portal ${origin}`;
  await env.CACHE.put(`order:claim:${orderId}`, JSON.stringify({ claimCode, installCmd }), { expirationTtl: ORDER_CLAIM_KV_TTL_SEC });
  await sendClaimEmailBestEffort(env, { to: order.email, claimCode, installCmd, planLabel: order.plan_id });

  return jsonResp({ ok: true, orderId, status: 'paid' }, 200, origin);
}

export async function handleOrderStatusGet(request: Request, env: Env, origin: string, orderId: string): Promise<Response> {
  if (!env.FLEET_DB) return jsonResp({ ok: false, error: 'fleet_db_unconfigured' }, 503, origin);
  const pollToken = String(request.headers.get('X-Order-Token') ?? '').trim();
  if (pollToken.length < 16) return jsonResp({ ok: false, error: 'unauthorized' }, 401, origin);

  const order = await env.FLEET_DB.prepare(
    `SELECT order_id, poll_token_hash, plan_id, tier, expected_usd, status FROM fleet_orders WHERE order_id = ? LIMIT 1`,
  ).bind(orderId).first<Pick<OrderRow, 'order_id' | 'poll_token_hash' | 'plan_id' | 'tier' | 'expected_usd' | 'status'>>();
  if (!order) return jsonResp({ ok: false, error: 'order_not_found' }, 404, origin);

  const providedHash = await sha256Hex(pollToken);
  if (!hexTimingEqual(providedHash, order.poll_token_hash)) {
    return jsonResp({ ok: false, error: 'unauthorized' }, 401, origin);
  }

  let installCmd: string | null = null;
  let claimCode: string | null = null;
  if (order.status === 'paid') {
    const raw = await env.CACHE.get(`order:claim:${orderId}`);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { claimCode?: string; installCmd?: string };
        claimCode = parsed.claimCode ?? null;
        installCmd = parsed.installCmd ?? null;
      } catch { /* ignore */ }
    }
  }
  return jsonResp({ ok: true, orderId: order.order_id, status: order.status, planId: order.plan_id, tier: order.tier, expectedUsd: order.expected_usd, claimCode, installCmd }, 200, origin);
}
