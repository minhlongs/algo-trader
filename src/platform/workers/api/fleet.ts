/**
 * QuantKit 100-Node Fleet Control Plane API (Cloudflare Workers + KV CACHE).
 *
 * Routes:
 *   GET  /v1/fleet/manifest   — Pull-OTA release manifest + remote killSwitch (60s cache)
 *   PUT  /v1/fleet/manifest   — Admin update manifest / killSwitch (FLEET_ADMIN_TOKEN)
 *   POST /v1/fleet/heartbeat  — Outbound node telemetry push (~2KB, 24h TTL, FLEET_INGEST_TOKEN)
 *   GET  /v1/fleet/nodes      — Admin fleet roster & summary via KV prefix list (FLEET_ADMIN_TOKEN)
 */

import type { Env } from '../edge-proxy-types';
import { CORS, SECURITY_HEADERS } from '../edge-proxy-constants';
import { sha256Hex } from './fleet-portal-crypto';

const MANIFEST_KEY = 'fleet:manifest';
const REVOKED_KV_KEY = 'fleet:revoked_jtis';
const NODE_KEY_PREFIX = 'fleet:node:';
const NODE_TTL_SEC = 86_400; // 24h
const MAX_NODES = 500;
const MAX_BODY_BYTES = 8192;
const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;
const VERSION_RE = /^(?!\.{1,2}$)[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
const TARBALL_URL_RE = /^https:\/\/github\.com\/minhlongs\/algo-trader\/releases\/download\/qk-v[0-9A-Za-z._-]+\/[A-Za-z0-9._-]+\.tar\.gz$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export interface FleetManifest {
  version: string;
  channel: string;
  tarballUrl: string | null;
  sha256: string | null;
  canaryPct: number;
  killSwitch: boolean;
  updatedAtMs: number;
}

export interface FleetNodeHeartbeat {
  nodeId: string;
  version: string;
  os: string;
  mode: string;
  equityUsd: number | null;
  bankrollUsd: number | null;
  realizedPnlUsd: number;
  openMtmUsd: number;
  openTrades: number;
  trackedMarkets: number;
  resolvedN: number;
  brier: number | null;
  avgClvBps: number | null;
  p0Count: number;
  daemonUpdatedAtMs: number | null;
  reportedAtMs: number;
}

const DEFAULT_MANIFEST: FleetManifest = {
  version: '1.2.0',
  channel: 'stable',
  tarballUrl: null,
  sha256: null,
  canaryPct: 100,
  killSwitch: false,
  updatedAtMs: 0,
};

function jsonResponse(payload: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS, ...SECURITY_HEADERS, ...extraHeaders },
  });
}

function constantTimeEquals(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

function checkBearerAuth(request: Request, expectedToken: string | undefined, label: string): Response | null {
  const secret = String(expectedToken ?? '').trim();
  if (!secret) return jsonResponse({ ok: false, error: `${label}_unconfigured` }, 503);
  const match = /^Bearer\s+(.+)$/i.exec((request.headers.get('Authorization') ?? '').trim());
  if (!match || !constantTimeEquals(match[1].trim(), secret)) {
    return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  }
  return null;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : null;
}

const numOrZero = (v: unknown): number => numOrNull(v) ?? 0;
const strShort = (v: unknown, fallback: string, maxLen = 48): string => {
  const s = typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
  return s ? s.slice(0, maxLen) : fallback;
};

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const clHeader = Number(request.headers.get('Content-Length') ?? 0);
  if (Number.isFinite(clHeader) && clHeader > MAX_BODY_BYTES) return null;
  const text = await request.text();
  if (!text || new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function handleFleetManifestGet(env: Env): Promise<Response> {
  const [raw, revokedRaw] = await Promise.all([env.CACHE.get(MANIFEST_KEY), env.CACHE.get(REVOKED_KV_KEY)]);
  let revokedJtis: string[] = [];
  try {
    const parsedRev: unknown = revokedRaw ? JSON.parse(revokedRaw) : [];
    if (Array.isArray(parsedRev)) revokedJtis = parsedRev.filter((x): x is string => typeof x === 'string');
  } catch { /* ignore */ }
  try {
    const manifest = raw ? (JSON.parse(raw) as FleetManifest) : DEFAULT_MANIFEST;
    return jsonResponse({ ok: true, manifest: { ...manifest, revokedJtis } }, 200, { 'Cache-Control': 'public, max-age=60' });
  } catch {
    return jsonResponse({ ok: true, manifest: { ...DEFAULT_MANIFEST, revokedJtis } }, 200, { 'Cache-Control': 'public, max-age=60' });
  }
}

export async function handleFleetManifestPut(request: Request, env: Env): Promise<Response> {
  const authErr = checkBearerAuth(request, env.FLEET_ADMIN_TOKEN, 'fleet_admin_token');
  if (authErr) return authErr;
  const body = await readJsonBody(request);
  if (!body) return jsonResponse({ ok: false, error: 'invalid_json_body' }, 400);

  const version = strShort(body.version, '', 32);
  if (!VERSION_RE.test(version)) return jsonResponse({ ok: false, error: 'invalid_version' }, 400);

  const tarballUrl = typeof body.tarballUrl === 'string' && body.tarballUrl.trim() ? body.tarballUrl.trim() : null;
  if (tarballUrl && !TARBALL_URL_RE.test(tarballUrl)) return jsonResponse({ ok: false, error: 'invalid_tarball_url' }, 400);

  const sha256 = typeof body.sha256 === 'string' && body.sha256.trim() ? body.sha256.trim().toLowerCase() : null;
  if (sha256 && !SHA256_RE.test(sha256)) return jsonResponse({ ok: false, error: 'invalid_sha256' }, 400);

  const manifest: FleetManifest = {
    version,
    channel: strShort(body.channel, 'stable', 16),
    tarballUrl,
    sha256,
    canaryPct: Math.max(0, Math.min(100, Math.round(numOrNull(body.canaryPct) ?? 100))),
    killSwitch: body.killSwitch === true,
    updatedAtMs: Date.now(),
  };
  await env.CACHE.put(MANIFEST_KEY, JSON.stringify(manifest));
  return jsonResponse({ ok: true, manifest }, 200);
}

export async function handleFleetHeartbeatPost(request: Request, env: Env): Promise<Response> {
  const sharedSecret = String(env.FLEET_INGEST_TOKEN ?? '').trim();
  if (!sharedSecret && !env.FLEET_DB) {
    return jsonResponse({ ok: false, error: 'fleet_ingest_token_unconfigured' }, 503);
  }
  const match = /^Bearer\s+(.+)$/i.exec((request.headers.get('Authorization') ?? '').trim());
  const bearer = match ? match[1].trim() : '';
  if (!bearer) return jsonResponse({ ok: false, error: 'unauthorized' }, 401);

  const isSharedValid = Boolean(sharedSecret) && constantTimeEquals(bearer, sharedSecret);
  let boundNodeId: string | null = null;
  if (!isSharedValid) {
    const rawBound = await env.CACHE.get(`fleet:token:${await sha256Hex(bearer)}`);
    if (!rawBound) return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
    try {
      const rec = JSON.parse(rawBound) as { nodeId?: string; expSec?: number };
      if (typeof rec.expSec === 'number' && Math.floor(Date.now() / 1000) > rec.expSec) {
        return jsonResponse({ ok: false, error: 'token_expired' }, 401);
      }
      boundNodeId = typeof rec.nodeId === 'string' ? rec.nodeId : null;
    } catch {
      return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
    }
    if (!boundNodeId) return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  }

  const body = await readJsonBody(request);
  if (!body) return jsonResponse({ ok: false, error: 'invalid_json_body' }, 400);

  const nodeId = strShort(body.nodeId, '', 64);
  if (!NODE_ID_RE.test(nodeId)) return jsonResponse({ ok: false, error: 'invalid_node_id' }, 400);
  if (boundNodeId && boundNodeId !== nodeId) {
    return jsonResponse({ ok: false, error: 'node_id_mismatch' }, 403);
  }

  const nowMs = Date.now();
  const rawVer = strShort(body.version, 'unknown', 32);
  const heartbeat: FleetNodeHeartbeat = {
    nodeId,
    version: VERSION_RE.test(rawVer) ? rawVer : 'unknown',
    os: strShort(body.os, 'unknown', 32),
    mode: strShort(body.mode, 'paper-daemon', 32),
    equityUsd: numOrNull(body.equityUsd),
    bankrollUsd: numOrNull(body.bankrollUsd),
    realizedPnlUsd: numOrZero(body.realizedPnlUsd),
    openMtmUsd: numOrZero(body.openMtmUsd),
    openTrades: Math.max(0, Math.floor(numOrZero(body.openTrades))),
    trackedMarkets: Math.max(0, Math.floor(numOrZero(body.trackedMarkets))),
    resolvedN: Math.max(0, Math.floor(numOrZero(body.resolvedN))),
    brier: numOrNull(body.brier),
    avgClvBps: numOrNull(body.avgClvBps),
    p0Count: Math.max(0, Math.floor(numOrZero(body.p0Count))),
    daemonUpdatedAtMs: numOrNull(body.daemonUpdatedAtMs),
    reportedAtMs: nowMs,
  };
  await env.CACHE.put(`${NODE_KEY_PREFIX}${nodeId}`, JSON.stringify(heartbeat), { expirationTtl: NODE_TTL_SEC });
  return jsonResponse({ ok: true, nodeId, reportedAtMs: nowMs }, 200);
}

export async function handleFleetNodesGet(request: Request, env: Env): Promise<Response> {
  const authErr = checkBearerAuth(request, env.FLEET_ADMIN_TOKEN, 'fleet_admin_token');
  if (authErr) return authErr;

  const listed = await env.CACHE.list({ prefix: NODE_KEY_PREFIX, limit: MAX_NODES });
  const rawNodes = await Promise.all(listed.keys.map((k) => env.CACHE.get(k.name)));
  const nodes: FleetNodeHeartbeat[] = [];
  for (const item of rawNodes) {
    if (!item) continue;
    try {
      const parsed = JSON.parse(item) as FleetNodeHeartbeat;
      if (parsed && typeof parsed.nodeId === 'string') nodes.push(parsed);
    } catch {
      // Skip malformed entry
    }
  }
  nodes.sort((a, b) => (b.reportedAtMs ?? 0) - (a.reportedAtMs ?? 0));
  return jsonResponse({ ok: true, count: nodes.length, updatedAtMs: Date.now(), nodes }, 200);
}
