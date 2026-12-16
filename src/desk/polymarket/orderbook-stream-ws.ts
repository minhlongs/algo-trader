/**
 * OrderBookStream — WebSocket handlers & heartbeat.
 * Extracted from orderbook-stream.ts.
 */

import WebSocket from 'ws';
import { logger } from '../../shared/utils/logger';
import { type TradingEventBus } from '../events/trading-event-bus';
import {
  parseWsMessage,
  mergeAndBuildPricePayload,
  buildSubscribePayload,
  buildChunkedSubscribePayloads,
  resolveAuthoritativeTickSizeMicro,
} from './orderbook-stream-parse';
import { handleDisconnect, type OrderBookStreamReconnectCtx } from './orderbook-stream-reconnect';
import type { PolyBookIntegrityGate } from './poly-book-integrity';

/** Structural view of the OrderBookStream facade that ws handlers need. */
export interface OrderBookStreamWsCtx {
  ws: WebSocket | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  subscribedTokenIds: Set<string>;
  lastPrices: Map<string, { bestBid: number; bestAsk: number }>;
  wsTickSizeMicroByToken: Map<string, number>;
  tickSizeMicroByToken: Map<string, number>;
  bookIntegrityGate?: PolyBookIntegrityGate;
  eventBus: TradingEventBus;
  reconnectAttempts: number;
  closed: boolean;
  scheduleReconnect(): void;
  clearReconnectTimer(): void;
  stopHeartbeat(): void;
  emit(event: string | symbol, ...args: unknown[]): boolean;
  connect(): void;
  onOpen(): void;
  onMessage(raw: string): void;
  onError(err: Error): void;
  onClose(code: number, reason: Buffer): void;
  processPriceEvent(event: {
    tokenId: string;
    bestBid: number;
    bestAsk: number;
    lastTradePrice?: number;
    volume24h?: number;
    tickSizeMicro?: number;
  }): void;
  sendSubscribe(tokenId: string): void;
  startHeartbeat(): void;
}

/** Setup WebSocket event handlers. */
export function setupWebSocketHandlers(ctx: OrderBookStreamWsCtx): void {
  if (!ctx.ws) return;

  ctx.ws.on('open', () => ctx.onOpen());
  ctx.ws.on('message', (data: WebSocket.RawData) => ctx.onMessage(data.toString()));
  ctx.ws.on('pong', () => logger.debug('[OrderBookStream] Pong received'));
  ctx.ws.on('error', (err) => ctx.onError(err));
  ctx.ws.on('close', (code, reason) => ctx.onClose(code, reason));
}

/** Handle WebSocket open: reset reconnect, start heartbeat, and send chunked subscribe frames. */
export function onOpen(ctx: OrderBookStreamWsCtx): void {
  logger.info('[OrderBookStream] Connected to Polymarket CLOB WebSocket');
  ctx.reconnectAttempts = 0;
  ctx.bookIntegrityGate?.onReconnect();
  startHeartbeat(ctx);

  if (ctx.ws && ctx.ws.readyState === WebSocket.OPEN && ctx.subscribedTokenIds.size > 0) {
    const payloads = buildChunkedSubscribePayloads(ctx.subscribedTokenIds);
    for (const payload of payloads) {
      ctx.ws.send(payload);
    }
  }

  ctx.emit('connected');
  ctx.eventBus.emitConnectionStatus({
    component: 'OrderBookStream',
    status: 'connected',
    timestamp: Date.now(),
  });
}

/** Handle incoming WebSocket message: parse and process. */
export function onMessage(ctx: OrderBookStreamWsCtx, raw: string): void {
  try {
    const events = parseWsMessage(raw);
    for (const event of events) {
      if (!ctx.subscribedTokenIds.has(event.tokenId)) continue;
      if (ctx.bookIntegrityGate && (event.eventType === 'book' || event.eventType === 'price_change')) {
        const decision = ctx.bookIntegrityGate.evaluate({
          assetId: event.tokenId,
          kind: event.eventType,
          publisherEpoch: event.publisherEpoch,
          seq: event.seq,
          timestampMs: event.timestampMs,
        });
        if (!decision.accepted) continue;
      }
      if (event.tickSizeMicro !== undefined && event.tickSizeMicro > 0) {
        const prevWs = ctx.wsTickSizeMicroByToken.get(event.tokenId);
        const finerWs = prevWs !== undefined ? Math.min(prevWs, event.tickSizeMicro) : event.tickSizeMicro;
        ctx.wsTickSizeMicroByToken.set(event.tokenId, finerWs);
        const authoritative = resolveAuthoritativeTickSizeMicro(
          finerWs,
          ctx.tickSizeMicroByToken.get(event.tokenId),
        );
        ctx.tickSizeMicroByToken.set(event.tokenId, authoritative);
        ctx.emit('tick_size_change', { tokenId: event.tokenId, tickSizeMicro: authoritative });
        continue;
      }
      processPriceEvent(ctx, event);
    }
  } catch (err) {
    logger.warn('[OrderBookStream] Message parse error', { err, raw: raw.slice(0, 200) });
  }
}

/** Handle WebSocket error. */
export function onError(ctx: OrderBookStreamWsCtx, err: Error): void {
  logger.error('[OrderBookStream] WebSocket error', { err: err.message });
  ctx.eventBus.emitConnectionStatus({
    component: 'OrderBookStream',
    status: 'error',
    timestamp: Date.now(),
    error: err.message,
  });
}

/** Handle WebSocket close: stop heartbeat, emit status, schedule reconnect. */
export function onClose(ctx: OrderBookStreamWsCtx, code: number, reason: Buffer): void {
  handleDisconnect(ctx as unknown as OrderBookStreamReconnectCtx, code, reason);
}

/** Process price event: merge with last known, emit updates. */
export function processPriceEvent(
  ctx: OrderBookStreamWsCtx,
  event: { tokenId: string; bestBid: number; bestAsk: number; lastTradePrice?: number; volume24h?: number },
): void {
  const { tokenId, bestBid, bestAsk } = event;
  const merged = mergeAndBuildPricePayload(tokenId, bestBid, bestAsk, ctx.lastPrices.get(tokenId));
  if (!merged) return;

  ctx.lastPrices.set(tokenId, { bestBid: merged.mergedBid, bestAsk: merged.mergedAsk });
  ctx.emit('update', { tokenId, bestBid: merged.mergedBid, bestAsk: merged.mergedAsk });
  ctx.eventBus.emitPriceUpdate(merged.payload);
  logger.debug('[OrderBookStream] PRICE_UPDATE', merged.payload);
}

/** Send subscribe message for a single token. */
export function sendSubscribe(ctx: OrderBookStreamWsCtx, tokenId: string): void {
  if (!ctx.ws || ctx.ws.readyState !== WebSocket.OPEN) return;
  ctx.ws.send(buildSubscribePayload(tokenId));
  logger.debug('[OrderBookStream] Subscribed', { tokenId });
}

/** Start heartbeat ping interval. */
export function startHeartbeat(ctx: OrderBookStreamWsCtx): void {
  stopHeartbeat(ctx);
  ctx.heartbeatTimer = setInterval(() => {
    if (ctx.ws?.readyState === WebSocket.OPEN) {
      ctx.ws.ping();
    } else {
      stopHeartbeat(ctx);
    }
  }, 30_000);
}

/** Stop heartbeat ping interval. */
export function stopHeartbeat(ctx: OrderBookStreamWsCtx): void {
  if (ctx.heartbeatTimer) {
    clearInterval(ctx.heartbeatTimer);
    ctx.heartbeatTimer = null;
  }
}
