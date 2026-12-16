/**
 * PolyMarketWsPool — Lazy multi-shard WebSocket connection pool for Polymarket CLOB.
 * Caps each shard at maxSubscriptionsPerShard (default 250). Primary shard (0) persists
 * even when empty and carries global events; secondary shards (1..N) spawn lazily,
 * discard global events, and auto-close cleanly when empty.
 */
import WebSocket from 'ws';
import { buildChunkedSubscribePayloads } from './orderbook-stream-parse';
import type {
  PoolSocket,
  PolyMarketWsPoolOptions,
  PolyWsPoolStats,
  SocketFactory,
} from './poly-ws-connection-pool-types';

export type { PoolSocket, PolyMarketWsPoolOptions, PolyWsPoolStats, SocketFactory };

const WS_OPEN_STATE = 1;
const DEFAULT_WS_URL = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const DEFAULT_MAX_SUBS = 250;
const GLOBAL_EVENT_TYPES = new Set(['market_resolved', 'new_market', 'global']);
interface PoolShard { readonly id: number; readonly socket: PoolSocket; readonly assets: Set<string>; }

function defaultIsGlobalEvent(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const eventType = String(parsed['event_type'] ?? parsed['type'] ?? '');
    if (GLOBAL_EVENT_TYPES.has(eventType)) return true;
    return eventType.length > 0 && parsed['asset_id'] === undefined && parsed['market'] === undefined && !Array.isArray(parsed['price_changes']);
  } catch {
    return false;
  }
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
  private readonly shards = new Map<number, PoolShard>();
  private readonly assetToShard = new Map<string, number>();
  private nextSecondaryShardId = 1;
  private discardedGlobalEvents = 0;
  private closed = false;

  constructor(private readonly options: PolyMarketWsPoolOptions = {}) {
    this.url = options.url ?? DEFAULT_WS_URL;
    const cap = options.maxSubscriptionsPerShard ?? DEFAULT_MAX_SUBS;
    this.maxSubscriptionsPerShard = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_MAX_SUBS;
    this.socketFactory = options.socketFactory ?? ((url) => new WebSocket(url));
    this.isGlobalEvent = options.isGlobalEvent ?? defaultIsGlobalEvent;
  }

  ensurePrimaryShard(): void {
    if (!this.closed && !this.shards.has(0)) this.createShard(0);
  }

  isPrimaryConnected(): boolean {
    return this.shards.get(0)?.socket.readyState === WS_OPEN_STATE;
  }

  resubscribe(assetId: string): void {
    if (this.closed) return;
    const trimmed = assetId.trim();
    const shardId = this.assetToShard.get(trimmed);
    if (shardId === undefined) return;
    const shard = this.shards.get(shardId);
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
      if (shard.socket.readyState === WS_OPEN_STATE && removed.length > 0) {
        this.safeSend(shard.socket, JSON.stringify({ type: 'unsubscribe', assets_ids: removed }));
      }
      if (shard.id !== 0 && shard.assets.size === 0) this.closeShard(shard);
    }
  }

  getStats(): PolyWsPoolStats {
    const subscriptionsByShard: Record<number, number> = {};
    for (const [id, shard] of this.shards.entries()) subscriptionsByShard[id] = shard.assets.size;
    const primaryActive = this.shards.has(0);
    return {
      shardCount: this.shards.size,
      primaryActive,
      secondaryShardCount: primaryActive ? this.shards.size - 1 : this.shards.size,
      totalSubscriptions: this.assetToShard.size,
      maxSubscriptionsPerShard: this.maxSubscriptionsPerShard,
      discardedGlobalEvents: this.discardedGlobalEvents,
      subscriptionsByShard,
    };
  }

  closeAll(): void {
    this.closed = true;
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

  private createShard(id: number): PoolShard {
    const socket = this.socketFactory(this.url, id);
    const shard: PoolShard = { id, socket, assets: new Set<string>() };
    this.shards.set(id, shard);
    socket.on('open', () => {
      if (this.closed || this.shards.get(id) !== shard) return;
      if (shard.assets.size > 0 && socket.readyState === WS_OPEN_STATE) this.sendSubscribe(socket, shard.assets);
    });
    socket.on('message', (data) => {
      if (this.closed || this.shards.get(id) !== shard) return;
      const raw = rawDataToString(data);
      if (this.isGlobalEvent(raw)) {
        if (id === 0) { this.options.onGlobalEvent?.(raw, 0); this.options.onMessage?.(raw, 0); }
        else this.discardedGlobalEvents++;
        return;
      }
      this.options.onMessage?.(raw, id);
    });
    socket.on('error', (err) => {
      if (this.closed || this.shards.get(id) !== shard) return;
      this.options.onError?.(err, id);
    });
    socket.on('close', (code) => {
      if (this.closed || this.shards.get(id) !== shard) return;
      this.shards.delete(id);
      for (const assetId of shard.assets) {
        if (this.assetToShard.get(assetId) === id) this.assetToShard.delete(assetId);
      }
      this.options.onClose?.(code, id);
    });
    return shard;
  }

  private sendSubscribe(socket: PoolSocket, assetIds: Iterable<string>): void {
    for (const payload of buildChunkedSubscribePayloads(assetIds)) this.safeSend(socket, payload);
  }

  private safeSend(socket: PoolSocket, payload: string): void {
    try { socket.send(payload); } catch { /* socket closed concurrently */ }
  }

  private closeShard(shard: PoolShard): void {
    this.shards.delete(shard.id);
    try { shard.socket.removeAllListeners?.(); shard.socket.close(); } catch { /* ignore */ }
  }
}
