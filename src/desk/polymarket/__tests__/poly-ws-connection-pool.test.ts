import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderBookStream } from '../orderbook-stream';
import { PolyBookIntegrityGate } from '../poly-book-integrity';
import { PolyMarketWsPool, type PoolSocket } from '../poly-ws-connection-pool';

class MockPoolSocket extends EventEmitter implements PoolSocket {
  public readyState = 1; // OPEN
  public sent: string[] = [];
  public closedCount = 0;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3; // CLOSED
    this.closedCount++;
  }
}

describe('PolyMarketWsPool', () => {
  it('lazily spawns secondary shards when subscriptions exceed maxSubscriptionsPerShard', () => {
    const createdShards = new Map<number, MockPoolSocket>();
    const pool = new PolyMarketWsPool({
      maxSubscriptionsPerShard: 2,
      socketFactory: (_url, shardId) => {
        const sock = new MockPoolSocket();
        createdShards.set(shardId, sock);
        return sock;
      },
    });

    pool.subscribe(['a1', 'a2', 'a3', 'a4', 'a5']);

    const stats = pool.getStats();
    expect(stats.shardCount).toBe(3);
    expect(stats.primaryActive).toBe(true);
    expect(stats.secondaryShardCount).toBe(2);
    expect(stats.totalSubscriptions).toBe(5);
    expect(stats.subscriptionsByShard).toEqual({ 0: 2, 1: 2, 2: 1 });
    expect(createdShards.size).toBe(3);

    pool.closeAll();
  });

  it('persists primary shard 0 when empty and auto-closes secondary shards when empty', () => {
    const createdShards = new Map<number, MockPoolSocket>();
    const pool = new PolyMarketWsPool({
      maxSubscriptionsPerShard: 2,
      socketFactory: (_url, shardId) => {
        const sock = new MockPoolSocket();
        createdShards.set(shardId, sock);
        return sock;
      },
    });

    pool.subscribe(['a1', 'a2', 'a3']);
    expect(pool.getStats().shardCount).toBe(2);

    // Unsubscribe secondary shard's only asset -> secondary shard 1 auto-closes
    pool.unsubscribe(['a3']);
    expect(createdShards.get(1)?.closedCount).toBe(1);
    expect(pool.getStats().shardCount).toBe(1);
    expect(pool.getStats().secondaryShardCount).toBe(0);

    // Unsubscribe primary shard's assets -> primary shard 0 stays open
    pool.unsubscribe(['a1', 'a2']);
    expect(createdShards.get(0)?.closedCount).toBe(0);
    expect(pool.getStats().primaryActive).toBe(true);
    expect(pool.getStats().shardCount).toBe(1);
    expect(pool.getStats().totalSubscriptions).toBe(0);

    pool.closeAll();
  });

  it('routes global events only on primary shard 0 and discards them on secondary shards', () => {
    const createdShards = new Map<number, MockPoolSocket>();
    const globalEvents: Array<{ raw: string; shardId: number }> = [];
    const messages: Array<{ raw: string; shardId: number }> = [];

    const pool = new PolyMarketWsPool({
      maxSubscriptionsPerShard: 1,
      socketFactory: (_url, shardId) => {
        const sock = new MockPoolSocket();
        createdShards.set(shardId, sock);
        return sock;
      },
      onGlobalEvent: (raw, shardId) => globalEvents.push({ raw, shardId }),
      onMessage: (raw, shardId) => messages.push({ raw, shardId }),
    });

    pool.subscribe(['a1', 'a2']);
    const globalFrame = JSON.stringify({ event_type: 'market_resolved', market: 'm-1' });
    const bookFrame = JSON.stringify({ event_type: 'book', asset_id: 'a2', bids: [] });

    createdShards.get(0)?.emit('message', globalFrame);
    createdShards.get(1)?.emit('message', globalFrame);
    createdShards.get(1)?.emit('message', bookFrame);

    expect(globalEvents).toEqual([{ raw: globalFrame, shardId: 0 }]);
    expect(messages).toEqual([
      { raw: globalFrame, shardId: 0 },
      { raw: bookFrame, shardId: 1 },
    ]);
    expect(pool.getStats().discardedGlobalEvents).toBe(1);

    pool.closeAll();
  });

  it('closes all shards cleanly on closeAll()', () => {
    const createdShards = new Map<number, MockPoolSocket>();
    const pool = new PolyMarketWsPool({
      maxSubscriptionsPerShard: 1,
      socketFactory: (_url, shardId) => {
        const sock = new MockPoolSocket();
        createdShards.set(shardId, sock);
        return sock;
      },
    });

    pool.subscribe(['a1', 'a2', 'a3']);
    pool.closeAll();

    for (const sock of createdShards.values()) {
      expect(sock.closedCount).toBe(1);
    }
    expect(pool.getStats().shardCount).toBe(0);
    expect(pool.getStats().totalSubscriptions).toBe(0);
  });

  it('cleans up closed shards and allows resubscription onto a healthy shard', () => {
    const socketsByShard = new Map<number, MockPoolSocket>();
    const closedShards: number[] = [];
    const pool = new PolyMarketWsPool({
      maxSubscriptionsPerShard: 2,
      socketFactory: (_url, shardId) => {
        const sock = new MockPoolSocket();
        socketsByShard.set(shardId, sock);
        return sock;
      },
      onClose: (_code, shardId) => closedShards.push(shardId),
    });

    pool.subscribe(['a1', 'a2', 'a3']);
    const shard1 = socketsByShard.get(1)!;
    shard1.readyState = 3; // CLOSED
    shard1.emit('close', 1006, Buffer.alloc(0));

    expect(closedShards).toEqual([1]);
    expect(pool.getStats().shardCount).toBe(1);
    expect(pool.getStats().totalSubscriptions).toBe(2);

    // Resubscribing a3 spawns a fresh healthy shard (id 2)
    pool.subscribe(['a3']);
    expect(pool.getStats().shardCount).toBe(2);
    expect(pool.getStats().totalSubscriptions).toBe(3);
    expect(socketsByShard.get(2)?.sent).toHaveLength(1);
    pool.closeAll();
  });

  it('flushes queued subscriptions when a CONNECTING shard transitions to open', () => {
    const socketsByShard = new Map<number, MockPoolSocket>();
    const pool = new PolyMarketWsPool({
      maxSubscriptionsPerShard: 2,
      socketFactory: (_url, shardId) => {
        const sock = new MockPoolSocket();
        sock.readyState = 0; // CONNECTING
        socketsByShard.set(shardId, sock);
        return sock;
      },
    });

    pool.subscribe(['a1', 'a2']);
    const primary = socketsByShard.get(0)!;
    expect(primary.sent).toHaveLength(0);
    expect(pool.isPrimaryConnected()).toBe(false);

    primary.readyState = 1; // OPEN
    primary.emit('open');
    expect(pool.isPrimaryConnected()).toBe(true);
    expect(primary.sent).toHaveLength(1);
    const frame = JSON.parse(primary.sent[0]) as { type: string; assets_ids: string[]; channels: string[] };
    expect(frame.type).toBe('subscribe');
    expect(frame.assets_ids).toEqual(['a1', 'a2']);
    expect(frame.channels).toContain('book');
    pool.closeAll();
  });

  it('treats duplicate subscribe/unsubscribe as idempotent and routes market-keyed secondary frames', () => {
    const socketsByShard = new Map<number, MockPoolSocket>();
    const messages: Array<{ raw: string; shardId: number }> = [];
    const pool = new PolyMarketWsPool({
      maxSubscriptionsPerShard: 1,
      socketFactory: (_url, shardId) => {
        const sock = new MockPoolSocket();
        socketsByShard.set(shardId, sock);
        return sock;
      },
      onMessage: (raw, shardId) => messages.push({ raw, shardId }),
    });

    pool.subscribe(['a1', 'a1', 'a2']);
    pool.subscribe(['a1']);
    expect(pool.getStats().totalSubscriptions).toBe(2);
    expect(socketsByShard.get(0)?.sent).toHaveLength(1);

    // Market-keyed book frame on secondary shard should NOT be discarded as global
    const marketBookFrame = JSON.stringify({ event_type: 'book', market: 'm-2', bids: [] });
    socketsByShard.get(1)?.emit('message', marketBookFrame);
    expect(messages).toEqual([{ raw: marketBookFrame, shardId: 1 }]);
    expect(pool.getStats().discardedGlobalEvents).toBe(0);

    pool.unsubscribe(['a2', 'a2', 'unknown']);
    expect(pool.getStats().totalSubscriptions).toBe(1);
    pool.closeAll();
  });

  describe('OrderBookStream pooled integration', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('uses wsPool for connect(), isConnected(), and recovery resubscribe()', () => {
      const socketsByShard = new Map<number, MockPoolSocket>();
      const pool = new PolyMarketWsPool({
        socketFactory: (_url, shardId) => {
          const sock = new MockPoolSocket();
          sock.readyState = 0; // CONNECTING
          socketsByShard.set(shardId, sock);
          return sock;
        },
      });
      const gate = new PolyBookIntegrityGate({
        snapshotTimeoutMs: 500,
        maxRecoveryRetries: 2,
        onRecoveryNeeded: (assetId) => pool.resubscribe(assetId),
      });
      const stream = new OrderBookStream(undefined, { wsPool: pool, bookIntegrityGate: gate });

      stream.connect();
      expect(stream.ws).toBeNull();
      expect(socketsByShard.has(0)).toBe(true);
      expect(stream.isConnected()).toBe(false);

      const primary = socketsByShard.get(0)!;
      primary.readyState = 1; // OPEN
      primary.emit('open');
      expect(stream.isConnected()).toBe(true);

      stream.subscribe('tok-pooled');
      expect(primary.sent).toHaveLength(1);

      // Recovery triggers resubscribe on the open pooled shard
      vi.advanceTimersByTime(500);
      expect(primary.sent).toHaveLength(2);
      stream.disconnect();
    });
  });
});
