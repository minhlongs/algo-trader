/**
 * fleet-portal.ts — RaaS Self-Serve Web Key Portal, Atomic D1 Coupons, Ed25519 Claim & Revocation API.
 *
 * Routes:
 *   POST /v1/portal/redeem    — IP rate-limited atomic coupon redemption -> 15-min single-use Claim Code
 *   POST /v1/license/claim    — Exchange Claim Code + machineHash -> Ed25519 license (kid: 2026-q4-web) + per-node ingestToken
 *   POST /v1/admin/coupons    — Admin create/update coupon (FLEET_ADMIN_TOKEN)
 *   POST /v1/admin/revoke     — Admin revoke license jti & sync KV revocation list (FLEET_ADMIN_TOKEN)
 *   POST /v1/webhooks/billing — SePay / Polar paid RaaS webhook -> mints 7-day Claim Code (BILLING_WEBHOOK_SECRET)
 */

import type { Env } from '../edge-proxy-types';
import { CORS, SECURITY_HEADERS } from '../edge-proxy-constants';
import {
  constantTimeEqual,
  generateClaimCode,
  generateRandomHex,
  normalizeClaimCode,
  sha256Hex,
  signEd25519LicenseWebCrypto,
} from './fleet-portal-crypto';

const WEB_ISSUER_KID = '2026-q4-web';
const CLAIM_TTL_MS = 15 * 60_000;
const BILLING_CLAIM_TTL_MS = 7 * 86_400_000;
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_SEC = 600;
const MAX_BODY_BYTES = 8192;
const COUPON_RE = /^[A-Z0-9_-]{3,32}$/;
const MACHINE_HASH_RE = /^[a-f0-9]{16,64}$/;
const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;
const VALID_TIERS = new Set(['founder', 'solo', 'pro', 'desk']);
const DEFAULT_KITS = ['polykit', 'cashclawkit', 'hyperforestkit'];
const REVOKED_KV_KEY = 'fleet:revoked_jtis';

interface CouponRow {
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

interface ClaimRow {
  code_hash: string;
  email: string;
  node_label: string;
  coupon_code: string | null;
  tier: string;
  kits_json: string;
  days: number;
  expires_at_ms: number;
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS, ...SECURITY_HEADERS },
  });
}

function checkSecretHeader(actual: string | null, expected: string | undefined, label: string): Response | null {
  const secret = String(expected ?? '').trim();
  if (!secret) return json({ ok: false, error: `${label}_unconfigured` }, 503);
  const token = (actual ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token || !constantTimeEqual(token, secret)) return json({ ok: false, error: 'unauthorized' }, 401);
  return null;
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const cl = Number(request.headers.get('Content-Length') ?? 0);
  if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) return null;
  const text = await request.text();
  if (!text || new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch { return null; }
}

async function checkIpRateLimit(request: Request, env: Env, bucket: string): Promise<boolean> {
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
  const key = `rl:${bucket}:${await sha256Hex(ip)}`;
  const cur = Number((await env.CACHE.get(key)) ?? '0');
  if (Number.isFinite(cur) && cur >= RATE_LIMIT_MAX) return false;
  await env.CACHE.put(key, String((Number.isFinite(cur) ? cur : 0) + 1), { expirationTtl: RATE_LIMIT_WINDOW_SEC });
  return true;
}

function sanitizeNodeId(raw: string, fallback = 'm1max-node'): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return NODE_ID_RE.test(clean) ? clean : fallback;
}

function parseKitsJson(raw: string): string[] {
  try {
    const arr: unknown = JSON.parse(raw);
    if (Array.isArray(arr) && arr.every((x) => typeof x === 'string' && x.length > 0)) return arr as string[];
  } catch { /* fallback */ }
  return [...DEFAULT_KITS];
}

export async function handlePortalRedeemPost(request: Request, env: Env, origin: string): Promise<Response> {
  if (!env.FLEET_DB) return json({ ok: false, error: 'fleet_db_unconfigured' }, 503);
  if (!(await checkIpRateLimit(request, env, 'redeem'))) {
    return json({ ok: false, error: 'rate_limited', message: 'Thử lại sau vài phút.' }, 429);
  }
  const body = await readBody(request);
  if (!body) return json({ ok: false, error: 'invalid_json' }, 400);

  const email = String(body.email ?? '').trim().slice(0, 120);
  const couponCode = String(body.couponCode ?? '').trim().toUpperCase();
  const nodeLabel = sanitizeNodeId(String(body.nodeLabel ?? email.split('@')[0] ?? ''), 'm1max-node');
  if (email.length < 3) return json({ ok: false, error: 'invalid_email', message: 'Vui lòng nhập email hoặc tên.' }, 400);
  if (!COUPON_RE.test(couponCode)) return json({ ok: false, error: 'invalid_coupon', message: 'Mã giảm giá không hợp lệ.' }, 400);

  const nowMs = Date.now();
  const coupon = await env.FLEET_DB.prepare(
    `UPDATE fleet_coupons
     SET usage_count = usage_count + 1
     WHERE code = ? AND active = 1 AND discount_pct = 100 AND usage_count < max_uses AND expires_at_ms > ?
     RETURNING code, discount_pct, max_uses, usage_count, tier, kits_json, days, expires_at_ms, active`,
  ).bind(couponCode, nowMs).first<CouponRow>();

  if (!coupon) {
    return json({ ok: false, error: 'coupon_unavailable', message: 'Mã giảm giá không tồn tại, đã hết lượt hoặc hết hạn.' }, 404);
  }

  const claimCode = generateClaimCode();
  const codeHash = await sha256Hex(claimCode);
  const expiresAtMs = nowMs + CLAIM_TTL_MS;
  await env.FLEET_DB.prepare(
    `INSERT INTO fleet_claims (code_hash, email, node_label, coupon_code, source, tier, kits_json, days, expires_at_ms, created_at_ms)
     VALUES (?, ?, ?, ?, 'coupon', ?, ?, ?, ?, ?)`,
  ).bind(codeHash, email, nodeLabel, coupon.code, coupon.tier, coupon.kits_json, coupon.days, expiresAtMs, nowMs).run();

  const installCmd = `curl -fsSL ${origin}/install.sh | sh -s -- --claim ${claimCode}`;
  return json({
    ok: true,
    couponCode: coupon.code,
    tier: coupon.tier,
    kits: parseKitsJson(coupon.kits_json),
    claimCode,
    expiresAtMs,
    installCmd,
  });
}

export async function handleLicenseClaimPost(request: Request, env: Env, origin: string): Promise<Response> {
  if (!env.FLEET_DB) return json({ ok: false, error: 'fleet_db_unconfigured' }, 503);
  if (!env.QUANTKIT_ISSUER_PRIVATE_KEY) return json({ ok: false, error: 'issuer_key_unconfigured' }, 503);
  if (!(await checkIpRateLimit(request, env, 'claim'))) return json({ ok: false, error: 'rate_limited' }, 429);

  const body = await readBody(request);
  if (!body) return json({ ok: false, error: 'invalid_json' }, 400);

  const claimCode = normalizeClaimCode(String(body.claimCode ?? ''));
  const machineHash = String(body.machineHash ?? '').trim().toLowerCase();
  if (!claimCode) return json({ ok: false, error: 'invalid_claim_code' }, 400);
  if (!MACHINE_HASH_RE.test(machineHash)) return json({ ok: false, error: 'invalid_machine_hash' }, 400);

  const nowMs = Date.now();
  const codeHash = await sha256Hex(claimCode);
  const jti = `qk_${generateRandomHex(12)}`;

  const claim = await env.FLEET_DB.prepare(
    `UPDATE fleet_claims
     SET used_at_ms = ?, claimed_machine_hash = ?, claimed_jti = ?
     WHERE code_hash = ? AND used_at_ms IS NULL AND expires_at_ms > ?
     RETURNING code_hash, email, node_label, coupon_code, tier, kits_json, days, expires_at_ms`,
  ).bind(nowMs, machineHash, jti, codeHash, nowMs).first<ClaimRow>();

  if (!claim) return json({ ok: false, error: 'claim_invalid_or_expired' }, 404);

  const tier = VALID_TIERS.has(claim.tier) ? (claim.tier as 'founder' | 'solo' | 'pro' | 'desk') : 'pro';
  const kits = parseKitsJson(claim.kits_json);
  const iatSec = Math.floor(nowMs / 1000);
  const expSec = iatSec + Math.max(1, Math.trunc(claim.days || 365)) * 86_400;
  const rawBase = sanitizeNodeId(String(body.nodeId ?? claim.node_label ?? ''), 'node');
  const machSuffix = machineHash.slice(0, 6);
  const nodeId = rawBase.endsWith(`-${machSuffix}`)
    ? rawBase
    : sanitizeNodeId(`${rawBase.slice(0, 40)}-${machSuffix}`, `node-${machSuffix}`);

  const licenseToken = await signEd25519LicenseWebCrypto(
    { v: 1, kid: WEB_ISSUER_KID, jti, sub: claim.email, tier, kits, seats: 1, machineHash, iat: iatSec, exp: expSec, graceDays: 7 },
    env.QUANTKIT_ISSUER_PRIVATE_KEY,
  );

  const ingestToken = `qkn_${generateRandomHex(24)}`;
  const ingestTokenHash = await sha256Hex(ingestToken);
  const tokenExpSec = expSec + 7 * 86_400;
  await env.FLEET_DB.prepare(
    `INSERT INTO fleet_licenses (jti, kid, sub, tier, kits_json, machine_hash, node_id, ingest_token_hash, issued_at_ms, expires_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(jti, WEB_ISSUER_KID, claim.email, tier, JSON.stringify(kits), machineHash, nodeId, ingestTokenHash, nowMs, expSec * 1000).run();

  await env.CACHE.put(
    `fleet:token:${ingestTokenHash}`,
    JSON.stringify({ nodeId, jti, expSec: tokenExpSec }),
    { expiration: tokenExpSec },
  );

  return json({
    ok: true,
    jti,
    tier,
    kits,
    expSec,
    licenseToken,
    fleet: { apiUrl: origin, ingestToken, nodeId },
  });
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  const finite = Number.isFinite(n) ? Math.trunc(n) : fallback;
  return Math.max(min, Math.min(max, finite));
}

export async function handleAdminCouponPost(request: Request, env: Env): Promise<Response> {
  const authErr = checkSecretHeader(request.headers.get('Authorization'), env.FLEET_ADMIN_TOKEN, 'fleet_admin_token');
  if (authErr) return authErr;
  if (!env.FLEET_DB) return json({ ok: false, error: 'fleet_db_unconfigured' }, 503);

  const body = await readBody(request);
  if (!body) return json({ ok: false, error: 'invalid_json' }, 400);
  const code = String(body.code ?? '').trim().toUpperCase();
  if (!COUPON_RE.test(code)) return json({ ok: false, error: 'invalid_code' }, 400);

  const discountPct = clampInt(body.discountPct, 100, 0, 100);
  const maxUses = clampInt(body.maxUses, 5, 1, 10_000);
  const tierRaw = String(body.tier ?? 'pro').trim().toLowerCase();
  const tier = VALID_TIERS.has(tierRaw) ? tierRaw : 'pro';
  const days = clampInt(body.days, 365, 1, 3650);
  const expiresDays = clampInt(body.expiresDays, 90, 1, 3650);
  const kits = Array.isArray(body.kits) && body.kits.every((k) => typeof k === 'string') ? body.kits : DEFAULT_KITS;
  const active = body.active === false ? 0 : 1;
  const nowMs = Date.now();
  const expiresAtMs = nowMs + expiresDays * 86_400_000;

  await env.FLEET_DB.prepare(
    `INSERT INTO fleet_coupons (code, discount_pct, max_uses, usage_count, tier, kits_json, days, expires_at_ms, active, created_at_ms)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET
       discount_pct = excluded.discount_pct,
       max_uses = excluded.max_uses,
       tier = excluded.tier,
       kits_json = excluded.kits_json,
       days = excluded.days,
       expires_at_ms = excluded.expires_at_ms,
       active = excluded.active`,
  ).bind(code, discountPct, maxUses, tier, JSON.stringify(kits), days, expiresAtMs, active, nowMs).run();

  return json({ ok: true, code, discountPct, maxUses, tier, kits, days, expiresAtMs, active: active === 1 });
}

export async function handleAdminRevokePost(request: Request, env: Env): Promise<Response> {
  const authErr = checkSecretHeader(request.headers.get('Authorization'), env.FLEET_ADMIN_TOKEN, 'fleet_admin_token');
  if (authErr) return authErr;
  if (!env.FLEET_DB) return json({ ok: false, error: 'fleet_db_unconfigured' }, 503);

  const body = await readBody(request);
  const jti = String(body?.jti ?? '').trim();
  if (!jti || jti.length > 64) return json({ ok: false, error: 'invalid_jti' }, 400);

  const nowMs = Date.now();
  const row = await env.FLEET_DB.prepare(
    `UPDATE fleet_licenses SET revoked_at_ms = ? WHERE jti = ? RETURNING jti, ingest_token_hash`,
  ).bind(nowMs, jti).first<{ jti: string; ingest_token_hash: string }>();
  if (!row) return json({ ok: false, error: 'jti_not_found' }, 404);

  await env.CACHE.delete(`fleet:token:${row.ingest_token_hash}`);
  const revokedRows = await env.FLEET_DB.prepare(
    `SELECT jti FROM fleet_licenses WHERE revoked_at_ms IS NOT NULL AND expires_at_ms > ? ORDER BY revoked_at_ms DESC`,
  ).bind(nowMs).all<{ jti: string }>();
  const revokedJtis = (revokedRows.results ?? []).map((r) => r.jti);
  await env.CACHE.put(REVOKED_KV_KEY, JSON.stringify(revokedJtis));
  return json({ ok: true, revokedJti: jti, totalRevoked: revokedJtis.length });
}

export async function handleBillingWebhookPost(request: Request, env: Env, origin: string): Promise<Response> {
  const authErr = checkSecretHeader(
    request.headers.get('X-Billing-Secret') ?? request.headers.get('Authorization'),
    env.BILLING_WEBHOOK_SECRET,
    'billing_webhook_secret',
  );
  if (authErr) return authErr;
  if (!env.FLEET_DB) return json({ ok: false, error: 'fleet_db_unconfigured' }, 503);

  const body = await readBody(request);
  if (!body) return json({ ok: false, error: 'invalid_json' }, 400);
  const email = String(body.email ?? '').trim().slice(0, 120);
  if (email.length < 3) return json({ ok: false, error: 'invalid_email' }, 400);

  const source = String(body.provider ?? 'sepay').trim().toLowerCase().slice(0, 24);
  const tierRaw = String(body.tier ?? 'pro').trim().toLowerCase();
  const tier = VALID_TIERS.has(tierRaw) ? tierRaw : 'pro';
  const days = clampInt(body.days, 30, 1, 3650);
  const nodeLabel = sanitizeNodeId(String(body.nodeLabel ?? email.split('@')[0] ?? ''), 'm1max-node');
  const claimCode = generateClaimCode();
  const codeHash = await sha256Hex(claimCode);
  const nowMs = Date.now();
  const expiresAtMs = nowMs + BILLING_CLAIM_TTL_MS;

  await env.FLEET_DB.prepare(
    `INSERT INTO fleet_claims (code_hash, email, node_label, coupon_code, source, tier, kits_json, days, expires_at_ms, created_at_ms)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
  ).bind(codeHash, email, nodeLabel, source, tier, JSON.stringify(DEFAULT_KITS), days, expiresAtMs, nowMs).run();

  return json({
    ok: true,
    source,
    claimCode,
    expiresAtMs,
    installCmd: `curl -fsSL ${origin}/install.sh | sh -s -- --claim ${claimCode}`,
  });
}
