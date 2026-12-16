import { describe, expect, it } from 'vitest';
import { BinaryL2MatchEngine, type FillResult } from '../binary-l2-match-engine';

describe('BinaryL2MatchEngine', () => {
  it('sweeps multiple L2 ask levels with exact volume-weighted avgPrice and BPS taker fee', () => {
    const engine = new BinaryL2MatchEngine({ feeMode: 'BPS', takerFeeBps: 50, makerFeeBps: 0 });
    engine.updateBook({
      timestampMs: 1000,
      bids: [{ price: 0.48, size: 100 }],
      asks: [
        { price: 0.50, size: 40 },
        { price: 0.52, size: 60 },
      ],
    });

    const res = engine.submitOrder({
      id: 'ord-1',
      side: 'BUY',
      type: 'LIMIT',
      price: 0.52,
      size: 70,
      timestampMs: 1000,
    });

    expect(res.status).toBe('FILLED');
    expect(res.fills).toHaveLength(1);
    const fill = res.fills[0]!;
    const expectedAvg = (40 * 0.50 + 30 * 0.52) / 70;
    expect(fill.filledSize).toBeCloseTo(70, 10);
    expect(fill.avgPrice).toBeCloseTo(expectedAvg, 10);
    expect(fill.liquiditySide).toBe('TAKER');
    expect(fill.feeUsdc).toBeCloseTo(70 * expectedAvg * 0.005, 10);
    expect(fill.timestampMs).toBe(1000);
  });

  it('rejects POST_ONLY orders that would immediately cross the book', () => {
    const engine = new BinaryL2MatchEngine();
    engine.updateBook({
      timestampMs: 100,
      bids: [{ price: 0.45, size: 50 }],
      asks: [{ price: 0.50, size: 50 }],
    });

    const rejected = engine.submitOrder({
      id: 'po-cross',
      side: 'BUY',
      type: 'POST_ONLY',
      price: 0.50,
      size: 10,
      timestampMs: 100,
    });
    expect(rejected.status).toBe('REJECTED');
    expect(rejected.reason).toBe('POST_ONLY_WOULD_CROSS');
    expect(rejected.fills).toHaveLength(0);

    const resting = engine.submitOrder({
      id: 'po-rest',
      side: 'BUY',
      type: 'POST_ONLY',
      price: 0.49,
      size: 10,
      timestampMs: 100,
    });
    expect(resting.status).toBe('RESTING');
    expect(engine.getRestingOrders()).toHaveLength(1);
  });

  it('executes FOK all-or-nothing with zero partial fills when liquidity is insufficient', () => {
    const engine = new BinaryL2MatchEngine();
    engine.updateBook({
      timestampMs: 100,
      bids: [{ price: 0.60, size: 25 }],
      asks: [{ price: 0.62, size: 25 }],
    });

    const cancelled = engine.submitOrder({
      id: 'fok-fail',
      side: 'BUY',
      type: 'FOK',
      price: 0.62,
      size: 30,
      timestampMs: 100,
    });
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.reason).toBe('FOK_INSUFFICIENT_LIQUIDITY');
    expect(cancelled.fills).toHaveLength(0);
    expect(engine.getRestingOrders()).toHaveLength(0);

    const filled = engine.submitOrder({
      id: 'fok-ok',
      side: 'BUY',
      type: 'FOK',
      price: 0.62,
      size: 25,
      timestampMs: 100,
    });
    expect(filled.status).toBe('FILLED');
    expect(filled.fills[0]?.filledSize).toBe(25);
  });

  it('activates orders after submitLatencyMs via advanceTo deterministic clock', () => {
    const engine = new BinaryL2MatchEngine({ submitLatencyMs: 50 });
    engine.updateBook({
      timestampMs: 1000,
      bids: [{ price: 0.40, size: 100 }],
      asks: [{ price: 0.42, size: 100 }],
    });

    const submitted = engine.submitOrder({
      id: 'lat-1',
      side: 'BUY',
      type: 'LIMIT',
      price: 0.42,
      size: 20,
      timestampMs: 1000,
    });
    expect(submitted.status).toBe('PENDING');
    expect(submitted.fills).toHaveLength(0);

    expect(engine.advanceTo(1049)).toHaveLength(0);
    const fills = engine.advanceTo(1050);
    expect(fills).toHaveLength(1);
    expect(fills[0]?.orderId).toBe('lat-1');
    expect(fills[0]?.timestampMs).toBe(1050);
  });

  it('tracks queueAhead on resting limit orders and fills deterministically on market trades and book cross', () => {
    const engine = new BinaryL2MatchEngine({ feeMode: 'BINARY_VARIANCE', binaryFeeRate: 0.02, makerFeeBps: 0 });
    engine.updateBook({
      timestampMs: 100,
      bids: [{ price: 0.50, size: 30 }],
      asks: [{ price: 0.55, size: 50 }],
    });

    const rest = engine.submitOrder({
      id: 'rest-1',
      side: 'BUY',
      type: 'LIMIT',
      price: 0.50,
      size: 20,
      timestampMs: 100,
    });
    expect(rest.status).toBe('RESTING');
    expect(engine.getRestingOrders()[0]?.queueAhead).toBe(30);

    // Market sell of 25 only consumes queueAhead (30 -> 5), zero fill yet
    expect(engine.onMarketTrade('SELL', 0.50, 25, 110)).toHaveLength(0);
    expect(engine.getRestingOrders()[0]?.queueAhead).toBe(5);

    // Market sell of 15 consumes remaining 5 queueAhead and fills 10 of our order
    const tradeFills = engine.onMarketTrade('SELL', 0.50, 15, 120);
    expect(tradeFills).toHaveLength(1);
    expect(tradeFills[0]?.filledSize).toBe(10);
    expect(tradeFills[0]?.liquiditySide).toBe('MAKER');
    expect(tradeFills[0]?.feeUsdc).toBe(0);

    // Book ask crosses to 0.50 -> remaining 10 fills immediately as MAKER
    const crossFills = engine.updateBook({
      timestampMs: 130,
      bids: [{ price: 0.49, size: 20 }],
      asks: [{ price: 0.50, size: 20 }],
    });
    expect(crossFills).toHaveLength(1);
    expect(crossFills[0]?.filledSize).toBe(10);
    expect(engine.getRestingOrders()).toHaveLength(0);
  });

  it('computes binary variance fee p*(1-p)*rate and validates invalid inputs and monotonic clock', () => {
    const engine = new BinaryL2MatchEngine({ feeMode: 'BINARY_VARIANCE', binaryFeeRate: 0.04 });
    engine.updateBook({
      timestampMs: 500,
      bids: [{ price: 0.25, size: 100 }],
      asks: [{ price: 0.75, size: 100 }],
    });

    const invalidPrice = engine.submitOrder({ id: 'bad-p', side: 'BUY', type: 'LIMIT', price: 1.0, size: 10, timestampMs: 500 });
    expect(invalidPrice.status).toBe('REJECTED');
    expect(invalidPrice.reason).toBe('INVALID_PRICE');

    const invalidSize = engine.submitOrder({ id: 'bad-s', side: 'BUY', type: 'LIMIT', price: 0.5, size: 0, timestampMs: 500 });
    expect(invalidSize.status).toBe('REJECTED');
    expect(invalidSize.reason).toBe('INVALID_SIZE');

    expect(() => engine.advanceTo(499)).toThrow('Non-monotonic timestamp');

    const res = engine.submitOrder({ id: 'var-fee', side: 'BUY', type: 'LIMIT', price: 0.75, size: 100, timestampMs: 500 });
    expect(res.fills[0]?.feeUsdc).toBeCloseTo(100 * 0.75 * 0.25 * 0.04, 10);
  });

  it('produces byte-identical fills across identical deterministic runs', () => {
    const runSimulation = (): FillResult[] => {
      const engine = new BinaryL2MatchEngine({ submitLatencyMs: 25, feeMode: 'BPS', takerFeeBps: 20, makerFeeBps: 5 });
      const all: FillResult[] = [];
      all.push(...engine.updateBook({ timestampMs: 10, bids: [{ price: 0.40, size: 20 }], asks: [{ price: 0.45, size: 20 }] }));
      engine.submitOrder({ id: 'o1', side: 'BUY', type: 'LIMIT', price: 0.45, size: 10, timestampMs: 10 });
      engine.submitOrder({ id: 'o2', side: 'BUY', type: 'LIMIT', price: 0.40, size: 15, timestampMs: 15 });
      all.push(...engine.advanceTo(40));
      all.push(...engine.onMarketTrade('SELL', 0.40, 30, 50));
      return all;
    };

    expect(runSimulation()).toEqual(runSimulation());
  });

  it('surfaces activatedFills when a subsequent submitOrder advances past prior pending latency', () => {
    const engine = new BinaryL2MatchEngine({ submitLatencyMs: 50 });
    engine.updateBook({
      timestampMs: 1000,
      bids: [{ price: 0.40, size: 100 }],
      asks: [{ price: 0.42, size: 100 }],
    });

    const first = engine.submitOrder({
      id: 'ord-a',
      side: 'BUY',
      type: 'LIMIT',
      price: 0.42,
      size: 15,
      timestampMs: 1000,
    });
    expect(first.status).toBe('PENDING');
    expect(first.activatedFills).toEqual([]);

    const second = engine.submitOrder({
      id: 'ord-b',
      side: 'BUY',
      type: 'LIMIT',
      price: 0.42,
      size: 10,
      timestampMs: 1060,
    });
    expect(second.status).toBe('PENDING');
    expect(second.activatedFills).toHaveLength(1);
    expect(second.activatedFills?.[0]?.orderId).toBe('ord-a');
    expect(second.activatedFills?.[0]?.filledSize).toBe(15);
    expect(second.activatedFills?.[0]?.timestampMs).toBe(1050);
  });

  it('accumulates BINARY_VARIANCE fee per swept level and emits crossed resting fills in FIFO order', () => {
    const engine = new BinaryL2MatchEngine({ feeMode: 'BINARY_VARIANCE', binaryFeeRate: 0.04 });
    engine.updateBook({
      timestampMs: 100,
      bids: [{ price: 0.20, size: 100 }],
      asks: [
        { price: 0.25, size: 50 },
        { price: 0.75, size: 50 },
      ],
    });

    const sweep = engine.submitOrder({
      id: 'multi-var',
      side: 'BUY',
      type: 'LIMIT',
      price: 0.75,
      size: 100,
      timestampMs: 100,
    });
    const exactPerLevelFee = 50 * 0.25 * 0.75 * 0.04 + 50 * 0.75 * 0.25 * 0.04;
    const avgPriceFee = 100 * 0.5 * 0.5 * 0.04;
    expect(sweep.fills[0]?.feeUsdc).toBeCloseTo(exactPerLevelFee, 10);
    expect(sweep.fills[0]?.feeUsdc).toBeLessThan(avgPriceFee);

    engine.submitOrder({ id: 'fifo-1', side: 'BUY', type: 'LIMIT', price: 0.20, size: 5, timestampMs: 101 });
    engine.submitOrder({ id: 'fifo-2', side: 'BUY', type: 'LIMIT', price: 0.20, size: 5, timestampMs: 102 });
    const crossed = engine.updateBook({
      timestampMs: 103,
      bids: [{ price: 0.19, size: 10 }],
      asks: [{ price: 0.20, size: 50 }],
    });
    expect(crossed.map((f) => f.orderId)).toEqual(['fifo-1', 'fifo-2']);
  });

  it('cancels pending and resting orders cleanly via cancelOrder', () => {
    const engine = new BinaryL2MatchEngine({ submitLatencyMs: 50 });
    engine.updateBook({
      timestampMs: 100,
      bids: [{ price: 0.40, size: 10 }],
      asks: [{ price: 0.60, size: 10 }],
    });

    engine.submitOrder({ id: 'p-1', side: 'BUY', type: 'LIMIT', price: 0.40, size: 10, timestampMs: 100 });
    expect(engine.cancelOrder('p-1')).toBe(true);
    expect(engine.advanceTo(200)).toEqual([]);
    expect(engine.getRestingOrders()).toEqual([]);

    engine.submitOrder({ id: 'r-1', side: 'BUY', type: 'LIMIT', price: 0.40, size: 10, timestampMs: 200 });
    engine.advanceTo(250);
    expect(engine.getRestingOrders()).toHaveLength(1);
    expect(engine.cancelOrder('r-1')).toBe(true);
    expect(engine.getRestingOrders()).toHaveLength(0);
    expect(engine.cancelOrder('non-existent')).toBe(false);
  });

  it('shares queue consumption across multiple resting orders at the same price level', () => {
    const engine = new BinaryL2MatchEngine();
    engine.updateBook({
      timestampMs: 100,
      bids: [{ price: 0.50, size: 50 }],
      asks: [{ price: 0.55, size: 50 }],
    });
    engine.submitOrder({ id: 'o-1', side: 'BUY', type: 'LIMIT', price: 0.50, size: 10, timestampMs: 100 });
    engine.submitOrder({ id: 'o-2', side: 'BUY', type: 'LIMIT', price: 0.50, size: 10, timestampMs: 101 });

    // Trade of 65 consumes 50 shared queue, fills o-1 (10), and fills 5 of o-2
    const fills = engine.onMarketTrade('SELL', 0.50, 65, 110);
    expect(fills.map((f) => ({ id: f.orderId, size: f.filledSize }))).toEqual([
      { id: 'o-1', size: 10 },
      { id: 'o-2', size: 5 },
    ]);
    expect(engine.getRestingOrders()[0]?.remainingSize).toBe(5);
  });

  it('caps touch fills by available crossing liquidity while full-filling on strict cross', () => {
    const engine = new BinaryL2MatchEngine();
    engine.updateBook({
      timestampMs: 100,
      bids: [{ price: 0.50, size: 10 }],
      asks: [{ price: 0.55, size: 10 }],
    });
    engine.submitOrder({ id: 'b-1', side: 'BUY', type: 'LIMIT', price: 0.50, size: 20, timestampMs: 100 });

    // Touch at 0.50 with only 6 available -> partial fill of 6, 14 stays resting
    const touchFills = engine.updateBook({
      timestampMs: 110,
      bids: [{ price: 0.49, size: 10 }],
      asks: [{ price: 0.50, size: 6 }],
    });
    expect(touchFills).toHaveLength(1);
    expect(touchFills[0]?.filledSize).toBe(6);
    expect(engine.getRestingOrders()[0]?.remainingSize).toBe(14);

    // Strict cross at 0.49 -> full fill of remaining 14
    const strictFills = engine.updateBook({
      timestampMs: 120,
      bids: [{ price: 0.48, size: 10 }],
      asks: [{ price: 0.49, size: 2 }],
    });
    expect(strictFills).toHaveLength(1);
    expect(strictFills[0]?.filledSize).toBe(14);
    expect(engine.getRestingOrders()).toHaveLength(0);
  });

  it('keeps shared queue synchronized across multi-trade sequences and prunes depleted touch levels', () => {
    const engine = new BinaryL2MatchEngine();
    engine.updateBook({
      timestampMs: 100,
      bids: [{ price: 0.50, size: 100 }],
      asks: [{ price: 0.55, size: 50 }],
    });
    engine.submitOrder({ id: 'q-1', side: 'BUY', type: 'LIMIT', price: 0.50, size: 20, timestampMs: 100 });
    engine.submitOrder({ id: 'q-2', side: 'BUY', type: 'LIMIT', price: 0.50, size: 30, timestampMs: 101 });

    expect(engine.onMarketTrade('SELL', 0.50, 60, 110)).toEqual([]);
    const fills2 = engine.onMarketTrade('SELL', 0.50, 70, 120);
    expect(fills2.map((f) => ({ id: f.orderId, size: f.filledSize }))).toEqual([
      { id: 'q-1', size: 20 },
      { id: 'q-2', size: 10 },
    ]);

    // Exhaust top ask on touch fill, then POST_ONLY at 0.50 should rest cleanly (no zombie 0-size ask)
    engine.updateBook({
      timestampMs: 130,
      bids: [{ price: 0.49, size: 10 }],
      asks: [{ price: 0.50, size: 20 }, { price: 0.52, size: 10 }],
    });
    const postOnly = engine.submitOrder({ id: 'po-1', side: 'BUY', type: 'POST_ONLY', price: 0.50, size: 5, timestampMs: 131 });
    expect(postOnly.status).toBe('RESTING');
  });
});
