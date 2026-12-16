import { describe, expect, it } from 'vitest';
import { PolymarketSettlementRegistry } from '../polymarket-settlement-registry';
import { PolymarketFillTracker } from '../polymarket-fill-tracker';
import { PolymarketCollateralLocks } from '../polymarket-collateral-locks';
import { PolymarketOrderReconciler } from '../polymarket-order-reconciler';
import { hydrateFifoLedger, serializeFifoLedger, voidFillInFifoLedger } from '../polymarket-order-reconciler-ledger';
import { IntegerMicroUnitFifoLedger } from '../integer-micro-unit-fifo-ledger';
import { fetchPolymarketBalance } from '../polymarket-balance-provider';

describe('Polymarket Settlement Evidence, Fill Tracker, and Collateral Locks Invariants', () => {
  it('buffers pre-registration WS fills, drains atomically on register, and skips REST_FAILED trades', () => {
    const registry = new PolymarketSettlementRegistry();
    const tracker = new PolymarketFillTracker({ settlementRegistry: registry });

    // Two WS fills arrive before HTTP order registration
    const first = tracker.onFill({
      tradeId: 'trade-ok',
      venueOrderId: 'ord-1',
      fillSize: 40,
      fillPrice: 0.5,
      timestamp: 1000,
    });
    const second = tracker.onFill({
      tradeId: 'trade-failed',
      venueOrderId: 'ord-1',
      fillSize: 60,
      fillPrice: 0.5,
      timestamp: 1001,
    });

    expect(first.applied).toBe(false);
    expect(first.reason).toBe('BUFFERED');
    expect(second.applied).toBe(false);
    expect(second.reason).toBe('BUFFERED');
    expect(tracker.getBufferedCount('ord-1')).toBe(2);

    // REST marks second trade as REST_FAILED before order registration completes
    registry.recordRestResult('trade-failed', 'REST_FAILED', 'ord-1', 1002);

    const drained = tracker.registerOrder('ord-1', 100);
    expect(tracker.getBufferedCount('ord-1')).toBe(0);
    expect(drained.drainedFills.map((f) => f.tradeId)).toEqual(['trade-ok']);
    expect(drained.skippedTradeIds).toEqual(['trade-failed']);
    expect(drained.order.filledSize).toBe(40);
    expect(drained.order.remainingSize).toBe(60);
    expect(drained.order.status).toBe('PARTIALLY_FILLED');
  });

  it('triggers exactly one OrderFillVoided on REST_FAILED and reverses reconciler position, FIFO ledger, and unsettled BUY collateral with zero drift', async () => {
    const registry = new PolymarketSettlementRegistry();
    const locks = new PolymarketCollateralLocks();
    const reconciler = new PolymarketOrderReconciler(1000);

    reconciler.createOrder({
      intentId: 'intent-buy-1',
      orderId: 'ord-buy-1',
      marketId: 'mkt-1',
      tokenId: 'tok-yes',
      side: 'BUY',
      requestedSize: 100,
      limitPrice: 0.55,
      timestamp: 1000,
    });

    // Apply BUY fill (100 @ 0.55 = $55 + $0.50 fee)
    reconciler.applyEvent({
      eventId: 'ev-fill-1',
      orderId: 'ord-buy-1',
      type: 'FILLED',
      fillSize: 100,
      fillPrice: 0.55,
      feeUsdc: 0.5,
      timestamp: 1010,
    });
    registry.markFillObserved('trade-buy-1', 'ord-buy-1', 1010);
    locks.noteUnsettledBuySpend('trade-buy-1', 55.5);

    // Balance provider reflects unsettled BUY spend while settlement is in flight
    const midBalance = await fetchPolymarketBalance({ defaultUsdcBalance: 1000 }, undefined, locks);
    expect(midBalance.USDC?.used).toBeCloseTo(55.5, 6);
    expect(midBalance.USDC?.free).toBeCloseTo(944.5, 6);

    // On-chain settlement fails via REST -> emits exactly one compensating void
    const res1 = registry.recordRestResult('trade-buy-1', 'REST_FAILED', 'ord-buy-1', 1020);
    expect(res1.voidAction).toEqual({
      type: 'OrderFillVoided',
      tradeId: 'trade-buy-1',
      orderId: 'ord-buy-1',
      timestamp: 1020,
    });
    expect(res1.record.ledgerState).toBe('VOID_PENDING');

    // Duplicate REST_FAILED never double-voids
    const res2 = registry.recordRestResult('trade-buy-1', 'REST_FAILED', 'ord-buy-1', 1025);
    expect(res2.voidAction).toBeNull();

    // Apply compensating reversal to reconciler + release unsettled collateral lock
    reconciler.voidFill({
      voidEventId: `void:${res1.voidAction!.tradeId}`,
      orderId: 'ord-buy-1',
      fillSize: 100,
      fillPrice: 0.55,
      feeUsdc: 0.5,
      timestamp: 1020,
    });
    registry.markVoidObserved('trade-buy-1', 1021);
    locks.releaseOnSettlementVoided('trade-buy-1');

    const summary = reconciler.reconcile();
    expect(summary.unexplainedDriftUsdc).toBe(0);
    expect(summary.cashUsdc).toBeCloseTo(1000, 9);
    expect(summary.totalFeesUsdc).toBeCloseTo(0, 9);
    expect(summary.positionsByToken['tok-yes']).toBe(0);
    expect(reconciler.getFifoLedger().openSharesMicro('tok-yes')).toBe(0);
    expect(reconciler.getFifoLedger().realizableCashMicro).toBe(0);
    expect(locks.getUnsettledBuySpendUsdc()).toBe(0);
    expect(registry.getRecord('trade-buy-1')?.ledgerState).toBe('VOID_OBSERVED');
  });

  it('enforces first-admitted terminal REST immutability and quarantine deferral', () => {
    const registry = new PolymarketSettlementRegistry();

    registry.recordStreamEvent('trade-q', 'QUARANTINED', 'ord-q', 100);
    expect(registry.shouldDeferClearing('trade-q')).toBe(true);

    // Terminal REST_CONFIRMED wins and clears quarantine
    const confirmed = registry.recordRestResult('trade-q', 'REST_CONFIRMED', 'ord-q', 110);
    expect(confirmed.record.venueState).toBe('REST_CONFIRMED');
    expect(registry.shouldDeferClearing('trade-q')).toBe(false);

    // Conflicting late stream event or REST_FAILED cannot overwrite REST_CONFIRMED
    const afterStream = registry.recordStreamEvent('trade-q', 'QUARANTINED', 'ord-q', 120);
    expect(afterStream.venueState).toBe('REST_CONFIRMED');
    const afterRest = registry.recordRestResult('trade-q', 'REST_FAILED', 'ord-q', 130);
    expect(afterRest.record.venueState).toBe('REST_CONFIRMED');
    expect(afterRest.voidAction).toBeNull();
  });

  it('rejects stale RefreshTickets on epoch regression or session reset', () => {
    const locks = new PolymarketCollateralLocks();
    locks.noteUnsettledBuySpend('trade-1', 100);

    const slowTicket = locks.beginRefresh();
    const fastTicket = locks.beginRefresh();

    // Fast refresh lands first
    const fastRes = locks.applyRefresh(fastTicket, 500);
    expect(fastRes).toEqual({
      status: 'FRESH',
      totalUsdc: 500,
      lockedUsdc: 100,
      freeUsdc: 400,
    });

    // Slow pre-fill refresh arrives later with stale higher balance -> rejected
    const slowRes = locks.applyRefresh(slowTicket, 600);
    expect(slowRes).toEqual({ status: 'STALE' });
    expect(locks.getLastVenueTotalUsdc()).toBe(500);

    // Session reset invalidates any in-flight ticket from previous session
    const preResetTicket = locks.beginRefresh();
    locks.resetSession();
    expect(locks.applyRefresh(preResetTicket, 999)).toEqual({ status: 'STALE' });

    // New session ticket succeeds
    const postResetTicket = locks.beginRefresh();
    const postRes = locks.applyRefresh(postResetTicket, 450);
    expect(postRes).toEqual({
      status: 'FRESH',
      totalUsdc: 450,
      lockedUsdc: 100,
      freeUsdc: 350,
    });
  });

  it('snaps sub-dust unfilled residuals to FILLED', () => {
    const tracker = new PolymarketFillTracker({ dustThreshold: 1e-4 });
    tracker.registerOrder('ord-dust', 10);

    const res = tracker.onFill({
      tradeId: 'trade-dust-1',
      venueOrderId: 'ord-dust',
      fillSize: 9.99995,
      fillPrice: 0.6,
      timestamp: 2000,
    });

    expect(res.applied).toBe(true);
    expect(res.dustSnapped).toBe(true);
    expect(res.order?.remainingSize).toBe(0);
    expect(res.order?.status).toBe('FILLED');
  });

  it('fails closed when SettlementRegistry exceeds maxRecords capacity', () => {
    const registry = new PolymarketSettlementRegistry({ maxRecords: 2 });
    registry.recordStreamEvent('t-1', 'PROVISIONAL', 'o-1', 1);
    registry.recordStreamEvent('t-2', 'PROVISIONAL', 'o-2', 2);

    expect(() => registry.recordStreamEvent('t-3', 'PROVISIONAL', 'o-3', 3)).toThrow(
      /capacity exceeded/i,
    );
    expect(registry.size()).toBe(2);
    expect(registry.getRecord('t-1')).toBeDefined();
    expect(registry.getRecord('t-2')).toBeDefined();
    expect(registry.canApplyFill('t-3')).toBe(false);
  });

  it('restores exact realizedTradingPnlMicro and original FIFO open lot cost basis on SELL void', () => {
    const reconciler = new PolymarketOrderReconciler(1000);
    reconciler.createOrder({
      intentId: 'i-buy', orderId: 'o-buy', marketId: 'm1', tokenId: 'tok-a',
      side: 'BUY', requestedSize: 100, limitPrice: 0.4, timestamp: 100,
    });
    reconciler.applyEvent({
      eventId: 'ev-buy', orderId: 'o-buy', type: 'FILLED',
      fillSize: 100, fillPrice: 0.4, feeUsdc: 0.2, timestamp: 110,
    });

    reconciler.createOrder({
      intentId: 'i-sell', orderId: 'o-sell', marketId: 'm1', tokenId: 'tok-a',
      side: 'SELL', requestedSize: 60, limitPrice: 0.7, timestamp: 120,
    });
    reconciler.applyEvent({
      eventId: 'ev-sell', orderId: 'o-sell', type: 'FILLED',
      fillSize: 60, fillPrice: 0.7, feeUsdc: 0.15, timestamp: 130,
    });

    const ledger = reconciler.getFifoLedger();
    expect(ledger.realizedTradingPnlMicro).toBeGreaterThan(0);
    expect(ledger.openSharesMicro('tok-a')).toBe(40_000_000);

    reconciler.voidFill({
      voidEventId: 'void-sell', orderId: 'o-sell', originalEventId: 'ev-sell',
      fillSize: 60, fillPrice: 0.7, feeUsdc: 0.15, timestamp: 140,
    });

    expect(ledger.realizedTradingPnlMicro).toBe(0);
    expect(ledger.openSharesMicro('tok-a')).toBe(100_000_000);
    expect(ledger.openCostBasisMicro('tok-a')).toBe(40_200_000);
    expect(reconciler.reconcile().unexplainedDriftUsdc).toBe(0);
  });

  it('rejects BUY over-void and negative-position voids, preserves CANCELLED status, and keeps negative maker rebates exact', () => {
    const reconciler = new PolymarketOrderReconciler(1000);
    reconciler.createOrder({
      intentId: 'i-b1', orderId: 'o-b1', marketId: 'm1', tokenId: 'tok-b',
      side: 'BUY', requestedSize: 100, limitPrice: 0.5, timestamp: 100,
    });
    reconciler.applyEvent({
      eventId: 'ev-b1', orderId: 'o-b1', type: 'PARTIALLY_FILLED',
      fillSize: 50, fillPrice: 0.5, feeUsdc: -0.05, timestamp: 110,
    });
    reconciler.applyEvent({ eventId: 'ev-cancel', orderId: 'o-b1', type: 'CANCELLED', timestamp: 115 });

    // Invalid / over-sized void rejected cleanly without mutating state
    expect(() => reconciler.voidFill({ voidEventId: 'v-over', orderId: 'o-b1', fillSize: 60, timestamp: 120 })).toThrow();
    expect(() => reconciler.voidFill({ voidEventId: 'v-zero', orderId: 'o-b1', fillSize: 0, timestamp: 121 })).toThrow();

    // Sell 40 shares so only 10 remain; voiding 50 BUY shares would go negative -> rejected
    reconciler.createOrder({
      intentId: 'i-s1', orderId: 'o-s1', marketId: 'm1', tokenId: 'tok-b',
      side: 'SELL', requestedSize: 40, limitPrice: 0.6, timestamp: 125,
    });
    reconciler.applyEvent({
      eventId: 'ev-s1', orderId: 'o-s1', type: 'FILLED',
      fillSize: 40, fillPrice: 0.6, timestamp: 126,
    });
    expect(() => reconciler.voidFill({ voidEventId: 'v-neg', orderId: 'o-b1', fillSize: 50, timestamp: 130 })).toThrow();

    // Voiding 10 shares succeeds, preserves CANCELLED status, and reverses negative maker rebate without Math.max(0) clamp
    const after = reconciler.voidFill({
      voidEventId: 'v-ok', orderId: 'o-b1', fillSize: 10, fillPrice: 0.5, feeUsdc: -0.01, timestamp: 135,
    });
    expect(after.status).toBe('CANCELLED');
    expect(after.feesPaidUsdc).toBeCloseTo(-0.04, 9);
    expect(reconciler.reconcile().unexplainedDriftUsdc).toBe(0);
  });

  it('keeps QUARANTINED immune to late stream events, blocks STREAM_CONFIRMED downgrade, and guards markVoidObserved', () => {
    const registry = new PolymarketSettlementRegistry();
    registry.recordStreamEvent('t-q', 'QUARANTINED', 'o-q', 100);
    expect(registry.recordStreamEvent('t-q', 'STREAM_CONFIRMED', 'o-q', 110).venueState).toBe('QUARANTINED');
    expect(registry.recordStreamEvent('t-q', 'PROVISIONAL', 'o-q', 120).venueState).toBe('QUARANTINED');

    registry.recordStreamEvent('t-s', 'STREAM_CONFIRMED', 'o-s', 100);
    expect(registry.recordStreamEvent('t-s', 'PROVISIONAL', 'o-s', 110).venueState).toBe('STREAM_CONFIRMED');

    expect(() => registry.markVoidObserved('t-s', 120)).toThrow(/ledgerState/i);
  });

  it('rejects invalid fillSize, overfills, fills on FILLED orders, and duplicate tradeIds in preRegBuffer', () => {
    const tracker = new PolymarketFillTracker({ dustThreshold: 1e-4 });

    expect(tracker.onFill({ tradeId: 't-bad', venueOrderId: 'o-1', fillSize: 0, fillPrice: 0.5, timestamp: 1 }).reason)
      .toBe('INVALID_FILL_SIZE');
    expect(tracker.onFill({ tradeId: 't-buf', venueOrderId: 'o-1', fillSize: 50, fillPrice: 0.5, timestamp: 2 }).reason)
      .toBe('BUFFERED');
    expect(tracker.onFill({ tradeId: 't-buf', venueOrderId: 'o-1', fillSize: 50, fillPrice: 0.5, timestamp: 3 }).reason)
      .toBe('DUPLICATE_TRADE');
    expect(tracker.getBufferedCount('o-1')).toBe(1);

    tracker.registerOrder('o-1', 100);
    expect(tracker.onFill({ tradeId: 't-over', venueOrderId: 'o-1', fillSize: 60, fillPrice: 0.5, timestamp: 4 }).reason)
      .toBe('OVERFILL');
    expect(tracker.onFill({ tradeId: 't-exact', venueOrderId: 'o-1', fillSize: 50, fillPrice: 0.5, timestamp: 5 }).applied)
      .toBe(true);
    expect(tracker.onFill({ tradeId: 't-after', venueOrderId: 'o-1', fillSize: 1, fillPrice: 0.5, timestamp: 6 }).reason)
      .toBe('ORDER_ALREADY_FILLED');
  });

  it('fences pre-settlement RefreshTickets on releaseOnSettlementConfirmed, validates venueTotalUsdc, and applies locks to custom balanceProvider', async () => {
    const locks = new PolymarketCollateralLocks();
    locks.noteUnsettledBuySpend('t-1', 100);
    const preSettlementTicket = locks.beginRefresh();

    // Settlement confirms and releases the lock -> pre-settlement ticket must be fenced out
    expect(locks.releaseOnSettlementConfirmed('t-1')).toBe(100);
    expect(locks.applyRefresh(preSettlementTicket, 1000)).toEqual({ status: 'STALE' });

    const postSettlementTicket = locks.beginRefresh();
    expect(() => locks.applyRefresh(postSettlementTicket, -1)).toThrow(/Invalid venueTotalUsdc/i);
    expect(locks.applyRefresh(postSettlementTicket, 900)).toEqual({
      status: 'FRESH', totalUsdc: 900, lockedUsdc: 0, freeUsdc: 900,
    });

    // Custom balanceProvider still respects collateralLocks
    locks.noteUnsettledBuySpend('t-2', 75);
    const bal = await fetchPolymarketBalance(
      { balanceProvider: async () => ({ USDC: { free: 1000, used: 0, total: 1000 } }) },
      undefined,
      locks,
    );
    expect(bal.USDC).toEqual({ free: 925, used: 75, total: 1000 });
  });

  it('persists sellDisposals across serialize/hydrate and supports split partial SELL voids with zero PnL drift', () => {
    const reconciler = new PolymarketOrderReconciler(1000);
    reconciler.createOrder({
      intentId: 'i-b', orderId: 'o-b', marketId: 'm1', tokenId: 'tok-x',
      side: 'BUY', requestedSize: 100, limitPrice: 0.4, timestamp: 100,
    });
    reconciler.applyEvent({
      eventId: 'ev-b', orderId: 'o-b', type: 'FILLED',
      fillSize: 100, fillPrice: 0.4, timestamp: 110,
    });
    reconciler.createOrder({
      intentId: 'i-s', orderId: 'o-s', marketId: 'm1', tokenId: 'tok-x',
      side: 'SELL', requestedSize: 100, limitPrice: 0.6, timestamp: 120,
    });
    reconciler.applyEvent({
      eventId: 'ev-s', orderId: 'o-s', type: 'FILLED',
      fillSize: 100, fillPrice: 0.6, timestamp: 130,
    });

    const snapshot = serializeFifoLedger(reconciler.getFifoLedger());
    expect(snapshot.sellDisposals).toHaveLength(1);

    const restoredLedger = new IntegerMicroUnitFifoLedger();
    hydrateFifoLedger(restoredLedger, snapshot, {}, []);
    const orderRecord = reconciler.getOrder('o-s')!;

    voidFillInFifoLedger(restoredLedger, orderRecord, {
      fillSize: 40, fillPrice: 0.6, originalEventId: 'ev-s',
    });
    voidFillInFifoLedger(restoredLedger, orderRecord, {
      fillSize: 60, fillPrice: 0.6, originalEventId: 'ev-s',
    });

    expect(restoredLedger.realizedTradingPnlMicro).toBe(0);
    expect(restoredLedger.openSharesMicro('tok-x')).toBe(100_000_000);
    expect(restoredLedger.openCostBasisMicro('tok-x')).toBe(40_000_000);
  });

  it('prunes terminal records and auto-evicts oldest terminal record at capacity before failing closed', () => {
    const registry = new PolymarketSettlementRegistry({ maxRecords: 2 });
    registry.markFillObserved('t-term', 'o-1', 100);
    registry.recordRestResult('t-term', 'REST_CONFIRMED', 'o-1', 110);
    registry.recordStreamEvent('t-active', 'PROVISIONAL', 'o-2', 120);

    // At capacity (2/2), inserting t-new evicts terminal t-term instead of throwing
    expect(registry.canApplyFill('t-new')).toBe(true);
    registry.recordStreamEvent('t-new', 'PROVISIONAL', 'o-3', 130);
    expect(registry.size()).toBe(2);
    expect(registry.getRecord('t-term')).toBeUndefined();
    expect(registry.getRecord('t-new')).toBeDefined();

    // Now both records are non-terminal -> fails closed
    expect(registry.canApplyFill('t-overflow')).toBe(false);
    expect(() => registry.recordStreamEvent('t-overflow', 'PROVISIONAL', 'o-4', 140)).toThrow(/capacity exceeded/i);

    // Explicit pruneTerminal removes only terminal records
    registry.markFillObserved('t-active', 'o-2', 150);
    registry.recordRestResult('t-active', 'REST_CONFIRMED', 'o-2', 160);
    expect(registry.pruneTerminal()).toBe(1);
    expect(registry.size()).toBe(1);
    expect(registry.getRecord('t-new')).toBeDefined();
  });
});
