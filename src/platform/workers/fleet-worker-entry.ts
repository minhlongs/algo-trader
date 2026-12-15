/**
 * Standalone QuantKit 1,000-Node Fleet Control Plane + Self-Serve Web Key Portal Worker (`quantkit-fleet`).
 *
 * Domain-independent Cloudflare Workers Paid ($5/mo) Core:
 *   - All generated links/callbacks derive dynamically from `url.origin` (works on *.workers.dev & custom domains alike)
 *   - R2 `RELEASES_R2` ($0 egress) serves `/install.sh` + `/releases/*` with GitHub fallback
 *   - D1 `FLEET_DB` (50M writes/mo) stores coupons, NOWPayments orders, claims, licenses, fleet_nodes, rate limits
 *   - Native Cloudflare Email (`EMAIL`) sends transactional Claim Code receipts ($0)
 */

import type { Env } from './edge-proxy-types';
import { SECURITY_HEADERS } from './edge-proxy-constants';
import {
  handleAdminNodeCommandPost,
  handleFleetHeartbeatPost,
  handleFleetManifestGet,
  handleFleetManifestPut,
  handleFleetNodesGet,
} from './api/fleet';
import {
  handleAdminCouponPost,
  handleAdminRevokePost,
  handleLicenseClaimPost,
  handlePortalRedeemPost,
} from './api/fleet-portal';
import {
  handleNowPaymentsWebhookPost,
  handleOrderStatusGet,
  handlePortalCheckoutPost,
} from './api/fleet-nowpayments';
import { renderPortalHtml } from './api/fleet-portal-html';
import { renderDashboardHtml, renderOrderStatusHtml, renderPwaManifestJson } from './api/fleet-dashboard-html';

const INSTALL_SH_FALLBACK_URL = 'https://github.com/minhlongs/algo-trader/releases/latest/download/install.sh';
const SAFE_R2_KEY_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

function safeDecodeUriComponent(raw: string): string | null {
  try { return decodeURIComponent(raw).trim(); } catch { return null; }
}

function buildCors(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Order-Token',
  };
}

async function handleInstallScriptGet(env: Env): Promise<Response> {
  if (env.RELEASES_R2) {
    try {
      const obj = await env.RELEASES_R2.get('latest/install.sh');
      if (obj) {
        return new Response(await obj.text(), {
          status: 200,
          headers: { 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...SECURITY_HEADERS },
        });
      }
    } catch { /* fallback to GitHub Releases */ }
  }
  const upstream = await fetch(INSTALL_SH_FALLBACK_URL, { redirect: 'follow' });
  if (!upstream.ok) {
    return new Response('# quantkit install.sh temporarily unavailable\nexit 1\n', {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS },
    });
  }
  return new Response(await upstream.text(), {
    status: 200,
    headers: { 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...SECURITY_HEADERS },
  });
}

async function handleReleaseAssetGet(env: Env, key: string): Promise<Response> {
  if (!env.RELEASES_R2 || !SAFE_R2_KEY_RE.test(key) || key.includes('..')) {
    return new Response('Not Found', { status: 404, headers: SECURITY_HEADERS });
  }
  const obj = await env.RELEASES_R2.get(key);
  if (!obj) return new Response('Not Found', { status: 404, headers: SECURITY_HEADERS });
  const contentType = key.endsWith('.tar.gz') ? 'application/gzip' : 'text/plain; charset=utf-8';
  return new Response(obj.body as unknown as BodyInit, {
    status: 200,
    headers: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=86400, immutable', ...SECURITY_HEADERS },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = buildCors(url.origin);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, ...SECURITY_HEADERS } });
    if ((path === '/' || path === '/get') && request.method === 'GET') {
      return new Response(renderPortalHtml(url.origin), {
        status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
      });
    }
    if (path === '/dashboard' && request.method === 'GET') {
      return new Response(renderDashboardHtml(url.origin), {
        status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
      });
    }
    if (path === '/manifest.json' && request.method === 'GET') {
      return new Response(renderPwaManifestJson(), {
        status: 200, headers: { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=3600', ...SECURITY_HEADERS },
      });
    }
    if (path.startsWith('/order/') && request.method === 'GET') {
      const orderId = safeDecodeUriComponent(path.slice('/order/'.length));
      if (!orderId) return new Response('Bad Request', { status: 400, headers: { ...cors, ...SECURITY_HEADERS } });
      return new Response(renderOrderStatusHtml(url.origin, orderId), {
        status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
      });
    }
    if (path === '/install.sh' && request.method === 'GET') return handleInstallScriptGet(env);
    if (path.startsWith('/releases/') && request.method === 'GET') return handleReleaseAssetGet(env, path.slice('/releases/'.length));
    if (path === '/health' && request.method === 'GET') {
      return new Response(JSON.stringify({ ok: true, service: 'quantkit-fleet', version: env.QUANTKIT_LATEST_VERSION ?? '1.4.0', ts: Date.now() }), {
        status: 200, headers: { 'Content-Type': 'application/json', ...cors, ...SECURITY_HEADERS },
      });
    }

    if (path === '/v1/fleet/manifest' && request.method === 'GET') return handleFleetManifestGet(env);
    if (path === '/v1/fleet/manifest' && request.method === 'PUT') return handleFleetManifestPut(request, env);
    if (path === '/v1/fleet/heartbeat' && request.method === 'POST') return handleFleetHeartbeatPost(request, env);
    if (path === '/v1/fleet/nodes' && request.method === 'GET') return handleFleetNodesGet(request, env);
    if (path === '/v1/portal/redeem' && request.method === 'POST') return handlePortalRedeemPost(request, env, url.origin);
    if (path === '/v1/portal/checkout' && request.method === 'POST') return handlePortalCheckoutPost(request, env, url.origin);
    if (path.startsWith('/v1/portal/orders/') && request.method === 'GET') {
      const orderId = safeDecodeUriComponent(path.slice('/v1/portal/orders/'.length));
      if (!orderId) return new Response(JSON.stringify({ ok: false, error: 'invalid_order_id' }), { status: 400, headers: { 'Content-Type': 'application/json', ...cors, ...SECURITY_HEADERS } });
      return handleOrderStatusGet(request, env, url.origin, orderId);
    }
    if (path === '/v1/license/claim' && request.method === 'POST') return handleLicenseClaimPost(request, env, url.origin);
    if (path === '/v1/admin/coupons' && request.method === 'POST') return handleAdminCouponPost(request, env);
    if (path === '/v1/admin/revoke' && request.method === 'POST') return handleAdminRevokePost(request, env);
    if (path.startsWith('/v1/admin/nodes/') && path.endsWith('/cmd') && request.method === 'POST') {
      const nodeId = safeDecodeUriComponent(path.slice('/v1/admin/nodes/'.length, -'/cmd'.length));
      if (!nodeId) return new Response(JSON.stringify({ ok: false, error: 'invalid_node_id' }), { status: 400, headers: { 'Content-Type': 'application/json', ...cors, ...SECURITY_HEADERS } });
      return handleAdminNodeCommandPost(request, env, nodeId);
    }
    if (path === '/v1/webhooks/nowpayments' && request.method === 'POST') return handleNowPaymentsWebhookPost(request, env, url.origin);
    return new Response('Not Found', { status: 404, headers: { ...cors, ...SECURITY_HEADERS } });
  },
};
