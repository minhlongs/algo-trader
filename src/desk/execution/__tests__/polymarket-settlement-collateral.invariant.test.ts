import { describe, expect, it } from 'vitest';
import { PolymarketSettlementRegistry } from '../polymarket-settlement-registry';
import { PolymarketFillTracker } from '../polymarket-fill-tracker';
import { PolymarketCollateralLocks } from '../polymarket-collateral-locks';
import { PolymarketOrderReconciler } from '../polymarket-order-reconciler';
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
  });
});
