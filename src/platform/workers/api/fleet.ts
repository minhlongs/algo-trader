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
const NODE_TTL_SEC = 86_400; // 24h (legacy KV fallback only)
const MAX_NODES = 1000;
const MAX_BODY_BYTES = 8192;
const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;
const VERSION_RE = /^(?!\.{1,2}$)[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
const TARBALL_URL_RE = /^https:\/\/(?:github\.com\/minhlongs\/algo-trader\/releases\/download\/qk-v[0-9A-Za-z._-]+|(?:dl\.)?quantkit\.us(?:\/releases)?\/v[0-9A-Za-z._-]+|quantkit-fleet\.minhlong-rice\.workers\.dev\/releases\/v[0-9A-Za-z._-]+)\/[A-Za-z0-9._-]+\.tar\.gz$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const VALID_COMMANDS = new Set(['pause', 'resume', 'kill']);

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
  desiredCmd?: string | null;
}

const DEFAULT_MANIFEST: FleetManifest = {
  version: '1.4.0',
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

async function loadManifestWithRevocations(env: Env): Promise<FleetManifest & { revokedJtis: string[] }> {
  const [raw, revokedRaw] = await Promise.all([env.CACHE.get(MANIFEST_KEY), env.CACHE.get(REVOKED_KV_KEY)]);
  let revokedJtis: string[] = [];
  try {
    const parsedRev: unknown = revokedRaw ? JSON.parse(revokedRaw) : [];
    if (Array.isArray(parsedRev)) revokedJtis = parsedRev.filter((x): x is string => typeof x === 'string');
  } catch { /* ignore */ }
  try {
    const manifest = raw ? (JSON.parse(raw) as FleetManifest) : DEFAULT_MANIFEST;
    return { ...manifest, revokedJtis };
  } catch {
    return { ...DEFAULT_MANIFEST, revokedJtis };
  }
}

export async function handleFleetManifestGet(env: Env): Promise<Response> {
  const manifest = await loadManifestWithRevocations(env);
  return jsonResponse({ ok: true, manifest }, 200, { 'Cache-Control': 'public, max-age=60' });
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

interface LicenseTokenRow {
  node_id: string;
  revoked_at_ms: number | null;
  expires_at_ms: number;
}

interface FleetNodeDbRow {
  node_id: string;
  version: string;
  os: string;
  mode: string;
  equity_usd: number | null;
  bankroll_usd: number | null;
  realized_pnl_usd: number;
  open_mtm_usd: number;
  open_trades: number;
  tracked_markets: number;
  resolved_n: number;
  brier: number | null;
  avg_clv_bps: number | null;
  p0_count: number;
  daemon_updated_at_ms: number | null;
  desired_cmd: string | null;
  reported_at_ms: number;
}

async function resolvePerNodeAuth(
  bearer: string,
  env: Env,
): Promise<{ nodeId: string } | { error: string; status: number }> {
  const tokenHash = await sha256Hex(bearer);
  const nowMs = Date.now();
  if (env.FLEET_DB) {
    const lic = await env.FLEET_DB.prepare(
      `SELECT node_id, revoked_at_ms, expires_at_ms FROM fleet_licenses WHERE ingest_token_hash = ? LIMIT 1`,
    ).bind(tokenHash).first<LicenseTokenRow>();
    if (lic) {
      if (lic.revoked_at_ms !== null) return { error: 'token_revoked', status: 401 };
      if (nowMs > lic.expires_at_ms + 7 * 86_400_000) return { error: 'token_expired', status: 401 };
      return { nodeId: lic.node_id };
    }
  }
  const rawBound = await env.CACHE.get(`fleet:token:${tokenHash}`);
  if (!rawBound) return { error: 'unauthorized', status: 401 };
  try {
    const rec = JSON.parse(rawBound) as { nodeId?: string; expSec?: number };
    if (typeof rec.expSec === 'number' && Math.floor(nowMs / 1000) > rec.expSec) {
      return { error: 'token_expired', status: 401 };
    }
    if (typeof rec.nodeId === 'string' && rec.nodeId) return { nodeId: rec.nodeId };
  } catch { /* fallthrough */ }
  return { error: 'unauthorized', status: 401 };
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
    const resolved = await resolvePerNodeAuth(bearer, env);
    if ('error' in resolved) return jsonResponse({ ok: false, error: resolved.error }, resolved.status);
    boundNodeId = resolved.nodeId;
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

  let command: string | null = null;
  if (env.FLEET_DB) {
    const row = await env.FLEET_DB.prepare(
      `INSERT INTO fleet_nodes (
         node_id, version, os, mode, equity_usd, bankroll_usd, realized_pnl_usd, open_mtm_usd,
         open_trades, tracked_markets, resolved_n, brier, avg_clv_bps, p0_count, daemon_updated_at_ms, reported_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         version = excluded.version, os = excluded.os, mode = excluded.mode,
         equity_usd = excluded.equity_usd, bankroll_usd = excluded.bankroll_usd,
         realized_pnl_usd = excluded.realized_pnl_usd, open_mtm_usd = excluded.open_mtm_usd,
         open_trades = excluded.open_trades, tracked_markets = excluded.tracked_markets,
         resolved_n = excluded.resolved_n, brier = excluded.brier, avg_clv_bps = excluded.avg_clv_bps,
         p0_count = excluded.p0_count, daemon_updated_at_ms = excluded.daemon_updated_at_ms,
         reported_at_ms = excluded.reported_at_ms
       RETURNING desired_cmd, desired_cmd_at_ms`,
    ).bind(
      heartbeat.nodeId, heartbeat.version, heartbeat.os, heartbeat.mode,
      heartbeat.equityUsd, heartbeat.bankrollUsd, heartbeat.realizedPnlUsd, heartbeat.openMtmUsd,
      heartbeat.openTrades, heartbeat.trackedMarkets, heartbeat.resolvedN,
      heartbeat.brier, heartbeat.avgClvBps, heartbeat.p0Count, heartbeat.daemonUpdatedAtMs, heartbeat.reportedAtMs,
    ).first<{ desired_cmd: string | null; desired_cmd_at_ms: number | null }>();
    command = row?.desired_cmd ?? null;
    if (command && typeof row?.desired_cmd_at_ms === 'number') {
      await env.FLEET_DB.prepare(
        `UPDATE fleet_nodes SET desired_cmd = NULL WHERE node_id = ? AND desired_cmd = ? AND desired_cmd_at_ms = ?`,
      ).bind(heartbeat.nodeId, command, row.desired_cmd_at_ms).run();
    }
  } else {
    await env.CACHE.put(`${NODE_KEY_PREFIX}${nodeId}`, JSON.stringify(heartbeat), { expirationTtl: NODE_TTL_SEC });
  }

  const manifest = await loadManifestWithRevocations(env);
  return jsonResponse({ ok: true, nodeId, reportedAtMs: nowMs, manifest, command }, 200);
}

export async function handleFleetNodesGet(request: Request, env: Env): Promise<Response> {
  const authErr = checkBearerAuth(request, env.FLEET_ADMIN_TOKEN, 'fleet_admin_token');
  if (authErr) return authErr;

  if (env.FLEET_DB) {
    const res = await env.FLEET_DB.prepare(
      `SELECT node_id, version, os, mode, equity_usd, bankroll_usd, realized_pnl_usd, open_mtm_usd,
              open_trades, tracked_markets, resolved_n, brier, avg_clv_bps, p0_count, daemon_updated_at_ms,
              desired_cmd, reported_at_ms
       FROM fleet_nodes ORDER BY reported_at_ms DESC LIMIT ?`,
    ).bind(MAX_NODES).all<FleetNodeDbRow>();
    const nodes: FleetNodeHeartbeat[] = (res.results ?? []).map((r) => ({
      nodeId: r.node_id, version: r.version, os: r.os, mode: r.mode,
      equityUsd: r.equity_usd, bankrollUsd: r.bankroll_usd, realizedPnlUsd: r.realized_pnl_usd,
      openMtmUsd: r.open_mtm_usd, openTrades: r.open_trades, trackedMarkets: r.tracked_markets,
      resolvedN: r.resolved_n, brier: r.brier, avgClvBps: r.avg_clv_bps, p0Count: r.p0_count,
      daemonUpdatedAtMs: r.daemon_updated_at_ms, desiredCmd: r.desired_cmd, reportedAtMs: r.reported_at_ms,
    }));
    return jsonResponse({ ok: true, count: nodes.length, updatedAtMs: Date.now(), nodes }, 200);
  }

  const listed = await env.CACHE.list({ prefix: NODE_KEY_PREFIX, limit: MAX_NODES });
  const rawNodes = await Promise.all(listed.keys.map((k) => env.CACHE.get(k.name)));
  const nodes: FleetNodeHeartbeat[] = [];
  for (const item of rawNodes) {
    if (!item) continue;
    try {
      const parsed = JSON.parse(item) as FleetNodeHeartbeat;
      if (parsed && typeof parsed.nodeId === 'string') nodes.push(parsed);
    } catch { /* Skip malformed entry */ }
  }
  nodes.sort((a, b) => (b.reportedAtMs ?? 0) - (a.reportedAtMs ?? 0));
  return jsonResponse({ ok: true, count: nodes.length, updatedAtMs: Date.now(), nodes }, 200);
}

export async function handleAdminNodeCommandPost(request: Request, env: Env, nodeId: string): Promise<Response> {
  const authErr = checkBearerAuth(request, env.FLEET_ADMIN_TOKEN, 'fleet_admin_token');
  if (authErr) return authErr;
  if (!env.FLEET_DB) return jsonResponse({ ok: false, error: 'fleet_db_unconfigured' }, 503);
  if (!NODE_ID_RE.test(nodeId)) return jsonResponse({ ok: false, error: 'invalid_node_id' }, 400);

  const body = await readJsonBody(request);
  const cmd = String(body?.command ?? '').trim().toLowerCase();
  if (!VALID_COMMANDS.has(cmd)) return jsonResponse({ ok: false, error: 'invalid_command' }, 400);

  const nowMs = Date.now();
  const updated = await env.FLEET_DB.prepare(
    `UPDATE fleet_nodes SET desired_cmd = ?, desired_cmd_at_ms = ? WHERE node_id = ? RETURNING node_id`,
  ).bind(cmd, nowMs, nodeId).first<{ node_id: string }>();
  if (!updated) return jsonResponse({ ok: false, error: 'node_not_found' }, 404);
  return jsonResponse({ ok: true, nodeId, command: cmd, updatedAtMs: nowMs }, 200);
}
