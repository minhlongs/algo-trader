/**
 * Standalone QuantKit 100-Node Fleet Control Plane + Self-Serve Web Key Portal Worker (`quantkit-fleet`).
 * Reuses `api/fleet.ts` + `api/fleet-portal.ts` ($0 Cloudflare Workers + D1 Free tier).
 */

import type { Env } from './edge-proxy-types';
import { CORS, SECURITY_HEADERS } from './edge-proxy-constants';
import {
  handleFleetHeartbeatPost,
  handleFleetManifestGet,
  handleFleetManifestPut,
  handleFleetNodesGet,
} from './api/fleet';
import {
  handleAdminCouponPost,
  handleAdminRevokePost,
  handleBillingWebhookPost,
  handleLicenseClaimPost,
  handlePortalRedeemPost,
} from './api/fleet-portal';
import { renderPortalHtml } from './api/fleet-portal-html';

const INSTALL_SH_URL = 'https://github.com/minhlongs/algo-trader/releases/latest/download/install.sh';

async function handleInstallScriptGet(): Promise<Response> {
  const upstream = await fetch(INSTALL_SH_URL, { redirect: 'follow' });
  if (!upstream.ok) {
    return new Response('# quantkit install.sh temporarily unavailable\nexit 1\n', {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS },
    });
  }
  const body = await upstream.text();
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/x-shellscript; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      ...SECURITY_HEADERS,
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS, ...SECURITY_HEADERS } });
    }
    if ((path === '/' || path === '/get') && request.method === 'GET') {
      return new Response(renderPortalHtml(url.origin), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
      });
    }
    if (path === '/install.sh' && request.method === 'GET') {
      return handleInstallScriptGet();
    }
    if (path === '/health' && request.method === 'GET') {
      return new Response(JSON.stringify({ ok: true, service: 'quantkit-fleet', ts: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...CORS, ...SECURITY_HEADERS },
      });
    }
    if (path === '/v1/fleet/manifest' && request.method === 'GET') return handleFleetManifestGet(env);
    if (path === '/v1/fleet/manifest' && request.method === 'PUT') return handleFleetManifestPut(request, env);
    if (path === '/v1/fleet/heartbeat' && request.method === 'POST') return handleFleetHeartbeatPost(request, env);
    if (path === '/v1/fleet/nodes' && request.method === 'GET') return handleFleetNodesGet(request, env);
    if (path === '/v1/portal/redeem' && request.method === 'POST') return handlePortalRedeemPost(request, env, url.origin);
    if (path === '/v1/license/claim' && request.method === 'POST') return handleLicenseClaimPost(request, env, url.origin);
    if (path === '/v1/admin/coupons' && request.method === 'POST') return handleAdminCouponPost(request, env);
    if (path === '/v1/admin/revoke' && request.method === 'POST') return handleAdminRevokePost(request, env);
    if (path === '/v1/webhooks/billing' && request.method === 'POST') return handleBillingWebhookPost(request, env, url.origin);
    return new Response('Not Found', { status: 404, headers: { ...CORS, ...SECURITY_HEADERS } });
  },
};
