import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPolyDaemonExecutionRuntime } from '../poly-live-daemon-wiring';
import { PolymarketOrderReconciler } from '../../execution/polymarket-order-reconciler';
import { PolymarketCollateralLocks } from '../../execution/polymarket-collateral-locks';
import { fetchPolymarketBalance } from '../../execution/polymarket-balance-provider';
import { parseWsMessage } from '../orderbook-stream-parse';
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

describe('Polymarket runtime hardening integration', () => {
  it('runs closed-loop BUY maker lifecycle -> self-cross block -> fill -> REST_FAILED void with zero drift', async () => {
    const reconciler = new PolymarketOrderReconciler(1_000);
    const runtime = createPolyDaemonExecutionRuntime({
      repoRoot: '/tmp/poly-runtime-hardening-test',
      executionMode: 'paper',
      licenseCheck: () => ({ allowEntries: true, reason: 'ok' }),
      reconciler,
      paperSubmit: async () => ({
        accepted: true,
        reason: 'PAPER_ACCEPTED',
        orderId: 'ord-buy-1',
      }),
    });

    // 1. Submit BUY maker order -> ownOrderBook records RESTING & collateralLocks reserves USDC
    const buyRes = await runtime.router.submitMakerOrder({
      tokenId: 'tok-yes',
      side: 'BUY',
      limitPrice: 0.4,
      sizeUsd: 40, // 100 shares @ 0.40
    });
    expect(buyRes.accepted).toBe(true);
    expect(buyRes.orderId).toBe('ord-buy-1');
    expect(runtime.ownOrderBook.getOwnOrders('tok-yes')).toHaveLength(1);
    expect(runtime.ownOrderBook.getOwnOrders('tok-yes')[0]?.status).toBe('RESTING');
    expect(runtime.collateralLocks.getReservedOrdersUsdc()).toBeCloseTo(40, 8);

    // 2. Opposite SELL at or below 0.40 is blocked by ownOrderBook self-cross guard
    const selfCrossRes = await runtime.router.submitMakerOrder({
      tokenId: 'tok-yes',
      side: 'SELL',
      limitPrice: 0.4,
      sizeUsd: 20,
    });
    expect(selfCrossRes.accepted).toBe(false);
    expect(selfCrossRes.reason).toContain('SELF_CROSS_BLOCKED');

    // 3. Fill occurs: track in reconciler, settlementRegistry, release resting order, note unsettled spend
    reconciler.createOrder({
      intentId: 'intent-buy-1',
      orderId: 'ord-buy-1',
      marketId: 'mkt-1',
      tokenId: 'tok-yes',
      side: 'BUY',
      limitPrice: 0.4,
      requestedSize: 100,
      timestamp: 1_000,
    });
    reconciler.applyEvent({
      eventId: 'evt-fill-1',
      orderId: 'ord-buy-1',
      type: 'FILLED',
      fillSize: 100,
      fillPrice: 0.4,
      feeUsdc: 0,
      timestamp: 1_001,
    });
    runtime.router.releaseTrackedOrder('ord-buy-1');
    expect(runtime.ownOrderBook.getOwnOrders('tok-yes')).toHaveLength(0);
    expect(runtime.collateralLocks.getReservedOrdersUsdc()).toBe(0);

    runtime.settlementRegistry.markFillObserved('trade-fail-1', 'ord-buy-1', 1_001);
    runtime.collateralLocks.noteUnsettledBuySpend('trade-fail-1', 40);
    expect(runtime.collateralLocks.getUnsettledBuySpendUsdc()).toBeCloseTo(40, 8);

    // 4. REST verdict arrives as REST_FAILED -> automatically voids fill, releases collateral, marks VOID_OBSERVED
    const verdictRes = runtime.applySettlementRestVerdict(
      'trade-fail-1',
      'REST_FAILED',
      {
        orderId: 'ord-buy-1',
        fillSize: 100,
        fillPrice: 0.4,
        feeUsdc: 0,
        originalEventId: 'evt-fill-1',
        timestamp: 1_005,
      },
    );

    expect(verdictRes.voidAction?.type).toBe('OrderFillVoided');
    expect(verdictRes.record.venueState).toBe('REST_FAILED');
    expect(verdictRes.record.ledgerState).toBe('VOID_OBSERVED');
    expect(verdictRes.releasedCollateralUsdc).toBeCloseTo(40, 8);
    expect(runtime.collateralLocks.getUnsettledBuySpendUsdc()).toBe(0);
    expect(verdictRes.voidedOrder?.filledSize).toBe(0);

    const recon = reconciler.reconcile();
    expect(recon.unexplainedDriftUsdc).toBe(0);
    expect(recon.cashUsdc).toBeCloseTo(1_000, 8);

    runtime.close();
  });

  it('fences slow pre-settlement balanceProvider() responses so they cannot overwrite newer free USDC', async () => {
    const locks = new PolymarketCollateralLocks();

    let resolveSlow!: (val: { USDC: { free: number; used: number; total: number } }) => void;
    const slowProvider = () =>
      new Promise<{ USDC: { free: number; used: number; total: number } }>((resolve) => {
        resolveSlow = resolve;
      });

    // Start slow pre-settlement balance fetch (captures epoch 1)
    const slowPromise = fetchPolymarketBalance({ balanceProvider: slowProvider }, undefined, locks);

    // Faster post-settlement balance fetch completes first (epoch 2) with updated lower total (960)
    const fastBalance = await fetchPolymarketBalance(
      {
        balanceProvider: async () => ({
          USDC: { free: 960, used: 0, total: 960 },
        }),
      },
      undefined,
      locks,
    );
    expect(fastBalance.USDC.free).toBe(960);
    expect(fastBalance.USDC.total).toBe(960);

    // Now the slow pre-settlement response resolves with stale total 1000
    resolveSlow({ USDC: { free: 1_000, used: 0, total: 1_000 } });
    const slowBalance = await slowPromise;

    // Stale response MUST NOT overstate free USDC as 1000
    expect(slowBalance.USDC.total).toBe(960);
    expect(slowBalance.USDC.free).toBe(960);
  });

  it('expands Polymarket CLOB batch price_changes payloads into individual ParsedEvents', () => {
    const raw = JSON.stringify({
      event_type: 'price_change',
      market: 'cond-123',
      timestamp: '1700000123456',
      price_changes: [
        { asset_id: 'tok-a', best_bid: '0.45', best_ask: '0.47', price: '0.45', size: '50', side: 'BUY' },
        { asset_id: 'tok-b', best_bid: '0.53', best_ask: '0.55', price: '0.55', size: '25', side: 'SELL' },
      ],
    });

    const parsed = parseWsMessage(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      tokenId: 'tok-a',
      bestBid: 0.45,
      bestAsk: 0.47,
      eventType: 'price_change',
      timestampMs: 1700000123456,
    });
    expect(parsed[1]).toMatchObject({
      tokenId: 'tok-b',
      bestBid: 0.53,
      bestAsk: 0.55,
      eventType: 'price_change',
      timestampMs: 1700000123456,
    });
  });

  describe('PolyMarketWsPool PING keepalive and auto-reconnect', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('sends periodic PING keepalive frames and auto-reconnects/resubscribes on unexpected close', () => {
      const sockets: MockPoolSocket[] = [];
      const reconnectEvents: Array<{ shardId: number; assets: readonly string[] }> = [];

      const pool = new PolyMarketWsPool({
        pingIntervalMs: 10_000,
        autoReconnect: true,
        reconnectBaseMs: 500,
        reconnectMaxMs: 4_000,
        socketFactory: () => {
          const sock = new MockPoolSocket();
          sockets.push(sock);
          return sock;
        },
        onShardReconnect: (shardId, assets) => reconnectEvents.push({ shardId, assets }),
      });

      const gate = new PolyBookIntegrityGate({ snapshotTimeoutMs: 5_000 });
      const onReconnectSpy = vi.spyOn(gate, 'onReconnect');
      const stream = new OrderBookStream(undefined, { wsPool: pool, bookIntegrityGate: gate });

      stream.subscribe('tok-1');
      expect(sockets).toHaveLength(1);
      const firstSocket = sockets[0]!;
      expect(firstSocket.sent).toHaveLength(1); // initial subscribe

      // Advance 10s -> PING keepalive sent
      vi.advanceTimersByTime(10_000);
      expect(firstSocket.sent).toContain('PING');

      // Unexpected close triggers reconnect after 500ms backoff + resubscribe + gate.onReconnect()
      firstSocket.readyState = 3;
      firstSocket.emit('close', 1006, Buffer.alloc(0));
      expect(onReconnectSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(500);
      expect(sockets).toHaveLength(2);
      const secondSocket = sockets[1]!;
      expect(reconnectEvents).toEqual([{ shardId: 0, assets: ['tok-1'] }]);
      expect(secondSocket.sent.some((m) => m.includes('tok-1') && m.includes('subscribe'))).toBe(true);
      expect(onReconnectSpy).toHaveBeenCalledTimes(2);

      stream.disconnect();
    });
  });
});
