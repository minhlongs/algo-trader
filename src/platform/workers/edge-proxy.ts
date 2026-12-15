/**
 * Cloudflare Workers Edge Proxy + Standalone Auth
 * Routing table + re-exports. Submodules contain types, constants, regions, metrics.
 */

// ── Backward-compatible re-exports ──
export type { Env } from './edge-proxy-types';
export { ShardManager, StrategyShard } from '../../durable-objects';

// ── Route & Submodule Handlers ──
import { handleSignup, handleLogin, handleMe, handleListUsers, handleSetRole, handleDeleteUser, notImplementedResponse, type AuthEnv } from './auth-handlers';
import { handleGetMySubscription, handleUpgrade, handleCancel, handleGetTiers } from './api/subscriptions';
import { handleNowPaymentsIPN } from './api/webhooks-nowpayments';
import { handleValidateCoupon, handleApplyCoupon, handleRedeemCoupon, handleActivateCoupon } from './coupon-handlers';
import { handleVersion } from './api/version';
import {
  handleFleetHeartbeatPost,
  handleFleetManifestGet,
  handleFleetManifestPut,
  handleFleetNodesGet,
} from './api/fleet';
import { handleEnergy9Delivery } from './api/energy-9';
import { handleCopilotAsk } from './api/copilot';
import { handleTelegramWebhook, handleSetTelegramWebhook } from './api/telegram-bot';
import { handleGetRing, handleExecuteStrategy, handleGetStrategiesList, handleGetMarkets, handleGetShardById } from './api/markets';
import type { Env, CloudflareCf } from './edge-proxy-types';
import { CORS, SECURITY_HEADERS } from './edge-proxy-constants';
import { getClientRegion, getCachedRegionHealth, selectBestRegion, routeToRegion, updateRegionHealthCache } from './edge-proxy-regions';
import { handleMetrics, metricEntry } from './edge-proxy-metrics';
import {
  handleTenantConfigSave, handlePaperTradesLedger,
  handleHealthRoute, handleRootRoute, handleVpsFallbackRoute,
  handleMetricsGetRoute, handlePaperTradingTickRoute, handlePaperTradingStatusRoute,
} from './edge-proxy-inline-routes';

// ── Paper trading (env-gated startup) ──
import { initPaperTrading, runPaperTradingTick, stopPaperTrading, getPaperTradingStatus } from './paper-trading-entry';
import type { PaperTradingEnv } from './paper-trading-entry';
import type { D1Database } from '../../desk/paper-trading/paper-trading-loop';
import { logger } from '../../shared/utils/logger';
import type { KVStore } from '../../desk/paper-trading/paper-trading-loop';

/** Type alias compatible with both Env and auth-handlers Env (same KV get signatures). */
type AnyEnv = AuthEnv;

// Lazy init: KV binding is only available inside fetch/scheduled handlers.
let paperTradingInitialized = false;
function ensurePaperTrading(kv?: KVStore, env?: PaperTradingEnv, db?: D1Database): void {
  if (String(env?.QWEN_KILL ?? '') === '1') {
    stopPaperTrading();
    paperTradingInitialized = false;
    return;
  }
  if (paperTradingInitialized) return;
  paperTradingInitialized = initPaperTrading(kv, env, db);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (String(env?.QWEN_KILL ?? '') === '1' || path !== '/api/v1/paper-trading/status') {
      ensurePaperTrading(env.CACHE, env, env.SUBSCRIBERS);
    }

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS, ...SECURITY_HEADERS } });
    }

    // ── Metrics (Prometheus) ──
    if (path === '/metrics' && request.method === 'GET') return handleMetricsGetRoute(url, env, handleMetrics);
    if (path === '/metrics' && request.method === 'POST') return metricEntry(request, env);

    // ── Multi-region routing (uses sub-ms KV-cached health probes) ──
    const routingEnabled = env.REGION_ROUTING_ENABLED !== 'false';
    if (routingEnabled && path.startsWith('/api/') && env.VPS_ORIGIN) {
      const cf = (request as unknown as { cf?: CloudflareCf }).cf;
      const bestRegion = selectBestRegion(await getCachedRegionHealth(env), getClientRegion(cf));
      if (bestRegion !== env.ENVIRONMENT) return await routeToRegion(request, bestRegion, env);
    }

    // ── Health & Root ──
    // `/api/health` is an alias for `/health`: the deploy verifiers and the root
    // handler advertise the /api-prefixed form, so both resolve to the same response.
    if (path === '/api/health' && request.method === 'GET') return await handleHealthRoute(env, routingEnabled);
    if (path === '/health' && request.method === 'GET') return await handleHealthRoute(env, routingEnabled);
    if (path === '/' && request.method === 'GET') return handleRootRoute(env);

    // ── Auth routes ──
    const auth = env as AnyEnv;
    if (path === '/api/auth/signup' && request.method === 'POST') return handleSignup(request, auth);
    if (path === '/api/auth/login' && request.method === 'POST') return handleLogin(request, auth);
    if (path === '/api/auth/me' && request.method === 'GET') return handleMe(request, auth);
    if (path === '/api/auth/users' && request.method === 'GET') return handleListUsers(request, auth);
    if (path === '/api/auth/role' && request.method === 'POST') return handleSetRole(request, auth);
    if (path === '/api/auth/delete' && request.method === 'POST') return handleDeleteUser(request, auth);

    // ── Subscriptions ──
    if (path === '/api/v1/subscriptions/me' && request.method === 'GET') return handleGetMySubscription(request, env);
    if (path === '/api/v1/subscriptions/upgrade' && request.method === 'POST') return handleUpgrade(request, env);
    if (path === '/api/v1/subscriptions/cancel' && request.method === 'DELETE') return handleCancel(request, env);
    if (path === '/api/v1/subscriptions/tiers' && request.method === 'GET') return handleGetTiers();

    // ── Paper trading tick & status ──
    if (path === '/api/v1/paper-trading/status' && request.method === 'GET') {
      return handlePaperTradingStatusRoute(() => getPaperTradingStatus(env.CACHE, env));
    }
    if (path === '/api/v1/paper-trading/tick' && request.method === 'POST') {
      return handlePaperTradingTickRoute(env, () => {
        ensurePaperTrading(env.CACHE, env, env.SUBSCRIBERS);
        return runPaperTradingTick(env.CACHE, env, env.SUBSCRIBERS);
      }, request);
    }

    // ── Webhooks + Coupons ──
    if (path === '/api/webhooks/nowpayments' && request.method === 'POST') return handleNowPaymentsIPN(request, env, env.NOWPAYMENTS_IPN_SECRET);
    if (path === '/api/coupons/validate' && request.method === 'POST') return handleValidateCoupon(request, env);
    if (path === '/api/coupons/apply' && request.method === 'POST') return handleApplyCoupon(request, env);
    if (path === '/api/coupons/redeem' && request.method === 'POST') return handleRedeemCoupon(request, env);
    if (path === '/api/coupons/activate' && request.method === 'POST') return handleActivateCoupon(request, env);

    // ── Version + Delivery + Copilot + Telegram ──
    if (path === '/api/version' && request.method === 'GET') return handleVersion(env);
    if (path === '/api/delivery/energy-9' && ['GET', 'POST'].includes(request.method)) return handleEnergy9Delivery(request, env);
    if (path === '/api/copilot/ask' && request.method === 'POST') return handleCopilotAsk(request, env);
    if (path === '/api/telegram/webhook' && request.method === 'POST') return handleTelegramWebhook(request, env);
    if (path === '/api/telegram/set-webhook' && request.method === 'POST') return handleSetTelegramWebhook(request, env);

    // ── Markets + Sharding + Strategy execution ──
    if (path === '/api/markets' && request.method === 'GET') return handleGetMarkets(request, env);
    if (path === '/api/v1/shard/ring' && request.method === 'GET') return handleGetRing(request, env);
    if (path.match(/^\/api\/v1\/shard\/\d+\/health$/) && request.method === 'GET') return handleGetShardById(request, env);
    if (path === '/api/v1/strategies/execute' && request.method === 'POST') return handleExecuteStrategy(request, env);
    if (path === '/api/v1/strategies/list' && request.method === 'GET') return handleGetStrategiesList(request, env);

    // ── Tenant config + Paper trades ledger (extracted route handlers) ──
    if (path.match(/^\/api\/tenants\/[^/]+\/config$/) && request.method === 'POST') return handleTenantConfigSave(request, env, path);
    if (path === '/api/v1/paper-trades' && request.method === 'GET') return handlePaperTradesLedger(request, env);

    // ── QuantKit 100-Node Fleet Control Plane (Pull-OTA + Outbound Heartbeat) ──
    if (path === '/v1/fleet/manifest' && request.method === 'GET') return handleFleetManifestGet(env);
    if (path === '/v1/fleet/manifest' && request.method === 'PUT') return handleFleetManifestPut(request, env);
    if (path === '/v1/fleet/heartbeat' && request.method === 'POST') return handleFleetHeartbeatPost(request, env);
    if (path === '/v1/fleet/nodes' && request.method === 'GET') return handleFleetNodesGet(request, env);

    // ── Fallback ──
    if (env.VPS_ORIGIN && path.startsWith('/api/')) return handleVpsFallbackRoute();
    if (path.startsWith('/api/')) return notImplementedResponse(path);
    return new Response('Not Found', { status: 404, headers: { ...CORS, ...SECURITY_HEADERS } });
  },

  /**
   * Cron trigger handler (CF Workers `scheduled` event).
   * Runs async region health probes into KV + paper trading loop iteration.
   */
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    try {
      await updateRegionHealthCache(env);
    } catch (err) {
      logger.error('[EdgeProxy] Region health cache update failed', { err });
    }
    try {
      ensurePaperTrading(env.CACHE, env, env.SUBSCRIBERS);
      await runPaperTradingTick(env.CACHE, env, env.SUBSCRIBERS);
    } catch (err) {
      logger.error('[EdgeProxy] Paper trading tick failed', { err });
    }
  },
};
