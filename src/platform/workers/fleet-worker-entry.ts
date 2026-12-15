/**
 * Standalone QuantKit 100-Node Fleet Control Plane Worker (`quantkit-fleet`).
 * Reuses `api/fleet.ts` with zero duplication ($0 Cloudflare Workers Free tier).
 */

import type { Env } from './edge-proxy-types';
import { CORS, SECURITY_HEADERS } from './edge-proxy-constants';
import {
  handleFleetHeartbeatPost,
  handleFleetManifestGet,
  handleFleetManifestPut,
  handleFleetNodesGet,
} from './api/fleet';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS, ...SECURITY_HEADERS } });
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
    return new Response('Not Found', { status: 404, headers: { ...CORS, ...SECURITY_HEADERS } });
  },
};
