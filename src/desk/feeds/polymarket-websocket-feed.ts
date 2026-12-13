/**
 * Polymarket CLOB WebSocket Feed — real-time price updates via WSS.
 * Endpoint: wss://ws-subscriptions-clob.polymarket.com/ws/market
 * Replaces 30s Gamma API polling with sub-second updates.
 */

import WebSocket, { WebSocketServer } from 'ws';
import http from 'node:http';
import https from 'node:https';
import { logger } from '../../shared/utils/logger';
import { getMessageBus } from '../../shared/messaging/index';
import { parseWsMessage } from './polymarket-websocket-message-parser';
import {
  type PriceUpdate,
  WS_URL,
  NATS_TOPIC_TEMPLATE,
  HEARTBEAT_MS,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
} from './polymarket-websocket-feed-types';

export * from './polymarket-websocket-feed-types';

/**
 * Build an http.Agent that routes Polymarket CLOB WebSocket traffic through an
 * optional forward proxy (HTTP_PROXY/HTTPS_PROXY) or Cloudflare Tunnel.
 *
 * Fleet-readiness (1.000 M1 Max nodes): without a shared proxy/tunnel every node
 * would open its own outbound connection to Polymarket from the same egress IP,
 * which triggers rate-limit/IP-block. Setting POLYKIT_PROXY_URL (or relying on a
 * system-wide Cloudflare Tunnel) concentrates egress behind a single NAT and lets
 * us add per-node auth/rate shaping later.
 */
function buildWsAgent(): http.Agent | https.Agent | undefined {
  const proxyUrl = process.env.POLYKIT_PROXY_URL || process.env.HTTP_PROXY || process.env.HTTPS_PROXY;
  if (!proxyUrl) return undefined;

  const parsed = new URL(proxyUrl);
  const isHttpsProxy = parsed.protocol === 'https:';
  const Agent = isHttpsProxy ? https.Agent : http.Agent;

  return new Agent({
    host: parsed.hostname,
    port: Number(parsed.port) || (isHttpsProxy ? 443 : 80),
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 50,
    timeout: 10_000,
  } as http.AgentOptions);
}

export class PolymarketWebSocketFeed {
  private ws: WebSocket | null = null;
  private subscribedTokenIds: Set<string> = new Set();
  private priceHandlers: Array<(update: PriceUpdate) => void> = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private closed = false;
  private lastPrices: Map<string, Partial<PriceUpdate>> = new Map();

  connect(): void {
    if (this.closed) return;
    logger.info('[PolyWsFeed] Connecting', { url: WS_URL });
    const agent = buildWsAgent();
    this.ws = new WebSocket(WS_URL, { agent });

    this.ws.on('open', () => {
      logger.info('[PolyWsFeed] Connected');
      this.reconnectAttempts = 0;
      this.startHeartbeat();
      for (const tokenId of this.subscribedTokenIds) this.sendSubscribe(tokenId);
    });

    this.ws.on('message', (data: WebSocket.RawData) => {
      try { this.handleMessage(data.toString()); }
      catch (err) { logger.warn('[PolyWsFeed] Message parse error', { err }); }
    });

    this.ws.on('pong', () => logger.debug('[PolyWsFeed] Pong received'));
    this.ws.on('error', (err) => logger.error('[PolyWsFeed] WebSocket error', { err }));

    this.ws.on('close', (code, reason) => {
      logger.warn('[PolyWsFeed] Disconnected', { code, reason: reason.toString() });
      this.stopHeartbeat();
      this.scheduleReconnect();
    });
  }

  subscribe(tokenIds: string[]): void {
    for (const tokenId of tokenIds) {
      if (this.subscribedTokenIds.has(tokenId)) continue;
      this.subscribedTokenIds.add(tokenId);
      if (this.ws?.readyState === WebSocket.OPEN) this.sendSubscribe(tokenId);
    }
  }

  unsubscribe(tokenId: string): void {
    this.subscribedTokenIds.delete(tokenId);
    this.lastPrices.delete(tokenId);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'unsubscribe', channel: 'market', assets_id: tokenId }));
      logger.debug('[PolyWsFeed] Unsubscribed', { tokenId });
    }
  }

  onPriceUpdate(handler: (update: PriceUpdate) => void): void {
    this.priceHandlers.push(handler);
  }

  close(): void {
    this.closed = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.removeAllListeners();
      this.ws.close();
    }
    this.ws = null;
    logger.info('[PolyWsFeed] Closed');
  }

  private sendSubscribe(tokenId: string): void {
    this.ws!.send(JSON.stringify({ type: 'subscribe', channel: 'market', assets_id: tokenId }));
    logger.debug('[PolyWsFeed] Subscribed', { tokenId });
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.ping();
        logger.debug('[PolyWsFeed] Ping sent');
      }
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempts, RECONNECT_MAX_MS);
    this.reconnectAttempts++;
    logger.info('[PolyWsFeed] Reconnecting', { attempt: this.reconnectAttempts, delayMs: delay });
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private handleMessage(raw: string): void {
    const events = parseWsMessage(raw);
    for (const { tokenId, partial } of events) {
      if (!this.subscribedTokenIds.has(tokenId)) continue;
      this.mergePriceAndEmit(tokenId, partial);
    }
  }

  private mergePriceAndEmit(tokenId: string, partial: Partial<PriceUpdate>): void {
    const prev = this.lastPrices.get(tokenId) ?? {};
    const merged = { ...prev, ...partial };
    this.lastPrices.set(tokenId, merged);

    const update: PriceUpdate = {
      tokenId,
      yesPrice: merged.yesPrice ?? 0,
      noPrice: merged.noPrice ?? 0,
      bestBid: merged.bestBid ?? 0,
      bestAsk: merged.bestAsk ?? 0,
      lastTradePrice: merged.lastTradePrice ?? 0,
      volume24h: merged.volume24h ?? 0,
      timestamp: Date.now(),
    };

    for (const handler of this.priceHandlers) {
      try { handler(update); } catch (err) { logger.warn('[PolyWsFeed] Handler error', { err }); }
    }

    const natsTopic = NATS_TOPIC_TEMPLATE.replace('TOKEN', tokenId);
    const bus = getMessageBus();
    if (bus.isConnected()) {
      bus.publish(natsTopic, update, 'polymarket-ws-feed').catch((err) =>
        logger.warn('[PolyWsFeed] NATS publish failed', { err }),
      );
    }
  }
}

export { startPolymarketWebSocket } from './polymarket-websocket-launcher';
