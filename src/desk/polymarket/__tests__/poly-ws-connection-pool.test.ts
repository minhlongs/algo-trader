import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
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
});
