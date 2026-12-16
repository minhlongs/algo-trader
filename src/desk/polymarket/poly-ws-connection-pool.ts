/**
 * PolyMarketWsPool — Lazy multi-shard WebSocket connection pool for Polymarket CLOB.
 * Primary shard (0) persists even when empty; secondary shards spawn lazily and auto-close when empty.
 */
import WebSocket from 'ws';
import { buildChunkedSubscribePayloads } from './orderbook-stream-parse';
import type { PoolSocket, PolyMarketWsPoolOptions, PolyWsPoolStats, SocketFactory } from './poly-ws-connection-pool-types';
export type { PoolSocket, PolyMarketWsPoolOptions, PolyWsPoolStats, SocketFactory };

const WS_OPEN_STATE = 1;
const DEFAULT_WS_URL = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const DEFAULT_MAX_SUBS = 250;
const GLOBAL_EVENT_TYPES = new Set(['market_resolved', 'new_market', 'global']);
interface PoolShard { readonly id: number; readonly socket: PoolSocket; readonly assets: Set<string>; pingTimer?: ReturnType<typeof setInterval>; }

function defaultIsGlobalEvent(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const eventType = String(parsed['event_type'] ?? parsed['type'] ?? '');
    if (GLOBAL_EVENT_TYPES.has(eventType)) return true;
    return eventType.length > 0 && parsed['asset_id'] === undefined && parsed['market'] === undefined && !Array.isArray(parsed['price_changes']);
  } catch { return false; }
}

function rawDataToString(data: string | Buffer | ArrayBuffer | Buffer[]): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export class PolyMarketWsPool {
  private readonly url: string;
  private readonly maxSubscriptionsPerShard: number;
  private readonly socketFactory: SocketFactory;
  private readonly isGlobalEvent: (raw: string) => boolean;
  private readonly pingIntervalMs: number;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly shards = new Map<number, PoolShard>();
  private readonly assetToShard = new Map<string, number>();
  private readonly reconnectTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly reconnectAttempts = new Map<number, number>();
  private readonly reconnectListeners = new Set<(shardId: number, assets: readonly string[]) => void>();
  private readonly closeListeners = new Set<(code: number, shardId: number) => void>();
  private nextSecondaryShardId = 1;
  private discardedGlobalEvents = 0;
  private closed = false;

  constructor(private readonly options: PolyMarketWsPoolOptions = {}) {
    this.url = options.url ?? DEFAULT_WS_URL;
    const cap = options.maxSubscriptionsPerShard ?? DEFAULT_MAX_SUBS;
    this.maxSubscriptionsPerShard = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_MAX_SUBS;
    this.socketFactory = options.socketFactory ?? ((url) => new WebSocket(url));
    this.isGlobalEvent = options.isGlobalEvent ?? defaultIsGlobalEvent;
    this.pingIntervalMs = options.pingIntervalMs ?? 10_000;
    this.autoReconnect = options.autoReconnect === true;
    this.reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? 1_000);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 30_000);
  }

  addReconnectListener(fn: (shardId: number, assets: readonly string[]) => void): void { this.reconnectListeners.add(fn); }
  addCloseListener(fn: (code: number, shardId: number) => void): void { this.closeListeners.add(fn); }
  ensurePrimaryShard(): void { if (!this.closed && !this.shards.has(0)) this.createShard(0); }
  isPrimaryConnected(): boolean { return this.shards.get(0)?.socket.readyState === WS_OPEN_STATE; }

  resubscribe(assetId: string): void {
    if (this.closed) return;
    const trimmed = assetId.trim();
    const shardId = this.assetToShard.get(trimmed);
    const shard = shardId !== undefined ? this.shards.get(shardId) : undefined;
    if (shard && shard.socket.readyState === WS_OPEN_STATE) this.sendSubscribe(shard.socket, [trimmed]);
  }

  subscribe(assetIds: Iterable<string>): void {
    if (this.closed) return;
    this.ensurePrimaryShard();
    const addedByShard = new Map<PoolShard, string[]>();
    for (const rawId of assetIds) {
      const assetId = rawId.trim();
      if (!assetId || this.assetToShard.has(assetId)) continue;
      const shard = this.findOrSpawnAvailableShard();
      shard.assets.add(assetId);
      this.assetToShard.set(assetId, shard.id);
      const list = addedByShard.get(shard) ?? [];
      list.push(assetId);
      addedByShard.set(shard, list);
    }
    for (const [shard, newlyAdded] of addedByShard.entries()) {
      if (shard.socket.readyState === WS_OPEN_STATE && newlyAdded.length > 0) this.sendSubscribe(shard.socket, newlyAdded);
    }
  }

  unsubscribe(assetIds: Iterable<string>): void {
    const removedByShard = new Map<PoolShard, string[]>();
    for (const rawId of assetIds) {
      const assetId = rawId.trim();
      const shardId = this.assetToShard.get(assetId);
      if (shardId === undefined) continue;
      this.assetToShard.delete(assetId);
      const shard = this.shards.get(shardId);
      if (!shard) continue;
      shard.assets.delete(assetId);
      const list = removedByShard.get(shard) ?? [];
      list.push(assetId);
      removedByShard.set(shard, list);
    }
    for (const [shard, removed] of removedByShard.entries()) {
      if (shard.socket.readyState === WS_OPEN_STATE && removed.length > 0) this.safeSend(shard.socket, JSON.stringify({ type: 'unsubscribe', assets_ids: removed }));
      if (shard.id !== 0 && shard.assets.size === 0) this.closeShard(shard);
    }
  }

  getStats(): PolyWsPoolStats {
    const subscriptionsByShard: Record<number, number> = {};
    for (const [id, shard] of this.shards.entries()) subscriptionsByShard[id] = shard.assets.size;
    const primaryActive = this.shards.has(0);
    return {
      shardCount: this.shards.size, primaryActive, secondaryShardCount: primaryActive ? this.shards.size - 1 : this.shards.size,
      totalSubscriptions: this.assetToShard.size, maxSubscriptionsPerShard: this.maxSubscriptionsPerShard,
      discardedGlobalEvents: this.discardedGlobalEvents, subscriptionsByShard,
    };
  }

  closeAll(): void {
    this.closed = true;
    for (const t of this.reconnectTimers.values()) clearTimeout(t);
    this.reconnectTimers.clear();
    this.reconnectAttempts.clear();
    for (const shard of Array.from(this.shards.values())) this.closeShard(shard);
    this.shards.clear();
    this.assetToShard.clear();
  }
  private findOrSpawnAvailableShard(): PoolShard {
    for (const id of Array.from(this.shards.keys()).sort((a, b) => a - b)) {
      const shard = this.shards.get(id);
      if (shard && shard.socket.readyState <= WS_OPEN_STATE && shard.assets.size < this.maxSubscriptionsPerShard) return shard;
    }
    return this.createShard(this.nextSecondaryShardId++);
  }
  private createShard(id: number, initialAssets: readonly string[] = []): PoolShard {
    const socket = this.socketFactory(this.url, id);
    const shard: PoolShard = { id, socket, assets: new Set<string>(initialAssets) };
    this.shards.set(id, shard);
    for (const assetId of initialAssets) this.assetToShard.set(assetId, id);
    if (socket.readyState === WS_OPEN_STATE) this.startPing(shard);
    socket.on('open', () => {
      if (this.closed || this.shards.get(id) !== shard) return;
      this.reconnectAttempts.delete(id);
      this.startPing(shard);
      if (shard.assets.size > 0 && socket.readyState === WS_OPEN_STATE) this.sendSubscribe(socket, shard.assets);
    });
    socket.on('message', (data) => {
      if (this.closed || this.shards.get(id) !== shard) return;
      const raw = rawDataToString(data);
      if (this.isGlobalEvent(raw)) { if (id === 0) { this.options.onGlobalEvent?.(raw, 0); this.options.onMessage?.(raw, 0); } else this.discardedGlobalEvents++; return; }
      this.options.onMessage?.(raw, id);
    });
    socket.on('error', (err) => { if (!this.closed && this.shards.get(id) === shard) this.options.onError?.(err, id); });
    socket.on('close', (code) => {
      if (this.closed || this.shards.get(id) !== shard) return;
      if (shard.pingTimer) { clearInterval(shard.pingTimer); shard.pingTimer = undefined; }
      this.shards.delete(id);
      const assets = Array.from(shard.assets);
      for (const assetId of assets) if (this.assetToShard.get(assetId) === id) this.assetToShard.delete(assetId);
      this.options.onClose?.(code, id);
      for (const fn of this.closeListeners) fn(code, id);
      if (this.autoReconnect && (id === 0 || assets.length > 0)) this.scheduleShardReconnect(id, assets);
    });
    return shard;
  }
  private startPing(shard: PoolShard): void {
    if (shard.pingTimer) clearInterval(shard.pingTimer);
    if (this.pingIntervalMs <= 0) return;
    const timer = setInterval(() => { if (!this.closed && this.shards.get(shard.id) === shard && shard.socket.readyState === WS_OPEN_STATE) this.safeSend(shard.socket, 'PING'); }, this.pingIntervalMs);
    timer.unref?.();
    shard.pingTimer = timer;
  }
  private scheduleShardReconnect(id: number, assets: readonly string[]): void {
    const attempt = this.reconnectAttempts.get(id) ?? 0;
    this.reconnectAttempts.set(id, attempt + 1);
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, attempt));
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(id);
      if (this.closed || this.shards.has(id)) return;
      const shard = this.createShard(id, assets);
      if (shard.socket.readyState === WS_OPEN_STATE && assets.length > 0) this.sendSubscribe(shard.socket, assets);
      this.options.onShardReconnect?.(id, assets);
      for (const fn of this.reconnectListeners) fn(id, assets);
    }, delay);
    timer.unref?.();
    this.reconnectTimers.set(id, timer);
  }
  private sendSubscribe(socket: PoolSocket, assetIds: Iterable<string>): void { for (const p of buildChunkedSubscribePayloads(assetIds)) this.safeSend(socket, p); }
  private safeSend(socket: PoolSocket, payload: string): void { try { socket.send(payload); } catch { /* closed */ } }
  private closeShard(shard: PoolShard): void { if (shard.pingTimer) { clearInterval(shard.pingTimer); shard.pingTimer = undefined; } this.shards.delete(shard.id); try { shard.socket.removeAllListeners?.(); shard.socket.close(); } catch { /* ignore */ } }
}
