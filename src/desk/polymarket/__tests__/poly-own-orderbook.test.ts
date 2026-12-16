import { describe, expect, it, vi } from 'vitest';
import { PolyOwnOrderBook, type MarketOrderBookSnapshot } from '../poly-own-orderbook';
import { PolyExecutionRouter } from '../poly-execution-router';
import { LogOddsAvellanedaStoikovMarketMaker } from '../log-odds-avellaneda-stoikov-mm';

describe('PolyOwnOrderBook', () => {
  it('detects self-cross against resting and in-flight opposite-side orders', () => {
    const book = new PolyOwnOrderBook();

    book.upsertOrder({
      orderId: 'ask-1',
      tokenId: 'tok-yes',
      side: 'SELL',
      price: 0.6,
      size: 50,
      status: 'RESTING',
    });
    book.upsertOrder({
      orderId: 'bid-1',
      tokenId: 'tok-yes',
      side: 'BUY',
      price: 0.45,
      size: 40,
      status: 'IN_FLIGHT',
    });

    // BUY touching or exceeding best own ask (0.60) self-crosses
    expect(book.wouldSelfCross('tok-yes', 'BUY', 0.6)).toBe(true);
    expect(book.wouldSelfCross('tok-yes', 'BUY', 0.65)).toBe(true);
    expect(book.wouldSelfCross('tok-yes', 'BUY', 0.59)).toBe(false);

    // SELL touching or below best own bid (0.45, in-flight) self-crosses
    expect(book.wouldSelfCross('tok-yes', 'SELL', 0.45)).toBe(true);
    expect(book.wouldSelfCross('tok-yes', 'SELL', 0.4)).toBe(true);
    expect(book.wouldSelfCross('tok-yes', 'SELL', 0.46)).toBe(false);

    // Unrelated token never self-crosses
    expect(book.wouldSelfCross('tok-other', 'BUY', 0.99)).toBe(false);
  });

  it('subtracts own sizes from L2 market book without negative sizes, removes depleted levels, and preserves input immutability', () => {
    const book = new PolyOwnOrderBook();
    book.upsertOrder({
      orderId: 'b1',
      tokenId: 'tok-1',
      side: 'BUY',
      price: 0.5,
      size: 30,
      status: 'RESTING',
    });
    book.upsertOrder({
      orderId: 'b2',
      tokenId: 'tok-1',
      side: 'BUY',
      price: 0.5,
      size: 20,
      status: 'IN_FLIGHT',
    });
    book.upsertOrder({
      orderId: 'b3',
      tokenId: 'tok-1',
      side: 'BUY',
      price: 0.49,
      size: 100, // exceeds market size (clamped to 0 and removed)
      status: 'RESTING',
    });
    book.upsertOrder({
      orderId: 'a1',
      tokenId: 'tok-1',
      side: 'SELL',
      price: 0.55,
      size: 25,
      status: 'RESTING',
    });

    const marketBook: MarketOrderBookSnapshot = {
      bids: [
        { price: 0.5, size: 80 },
        { price: 0.49, size: 60 },
        { price: 0.48, size: 40 },
      ],
      asks: [
        { price: 0.55, size: 25 }, // exact depletion -> removed
        { price: 0.56, size: 70 },
      ],
    };

    const originalSnapshot = JSON.stringify(marketBook);
    const filtered = book.subtractFromMarketBook('tok-1', marketBook);

    // Input book is never mutated
    expect(JSON.stringify(marketBook)).toBe(originalSnapshot);

    expect(filtered.bids).toEqual([
      { price: 0.5, size: 30 },
      { price: 0.48, size: 40 },
    ]);
    expect(filtered.asks).toEqual([{ price: 0.56, size: 70 }]);
  });

  it('supports upsert updates, removeOrder, and clearToken lifecycle', () => {
    const book = new PolyOwnOrderBook();
    book.upsertOrder({
      orderId: 'o1',
      tokenId: 'tok-a',
      side: 'BUY',
      price: 0.4,
      size: 10,
      status: 'IN_FLIGHT',
    });
    expect(book.getOwnOrders('tok-a')).toHaveLength(1);

    // Update price & status in place
    book.upsertOrder({
      orderId: 'o1',
      tokenId: 'tok-a',
      side: 'BUY',
      price: 0.42,
      size: 15,
      status: 'RESTING',
    });
    expect(book.getOwnOrders('tok-a')[0]?.price).toBe(0.42);
    expect(book.getOwnOrders('tok-a')[0]?.status).toBe('RESTING');

    expect(book.removeOrder('o1')).toBe(true);
    expect(book.removeOrder('o1')).toBe(false);
    expect(book.getOwnOrders('tok-a')).toHaveLength(0);

    book.upsertOrder({
      orderId: 'o2',
      tokenId: 'tok-b',
      side: 'SELL',
      price: 0.7,
      size: 20,
      status: 'RESTING',
    });
    book.clearToken('tok-b');
    expect(book.getOwnOrders('tok-b')).toHaveLength(0);
    expect(book.wouldSelfCross('tok-b', 'BUY', 0.9)).toBe(false);
  });

  it('rejects invalid prices and sizes strictly', () => {
    const book = new PolyOwnOrderBook();

    expect(() =>
      book.upsertOrder({
        orderId: 'bad-1',
        tokenId: 'tok-1',
        side: 'BUY',
        price: 0,
        size: 10,
        status: 'RESTING',
      }),
    ).toThrow(RangeError);

    expect(() =>
      book.upsertOrder({
        orderId: 'bad-2',
        tokenId: 'tok-1',
        side: 'BUY',
        price: 1,
        size: 10,
        status: 'RESTING',
      }),
    ).toThrow(RangeError);

    expect(() =>
      book.upsertOrder({
        orderId: 'bad-3',
        tokenId: 'tok-1',
        side: 'BUY',
        price: Number.NaN,
        size: 10,
        status: 'RESTING',
      }),
    ).toThrow(RangeError);

    expect(() =>
      book.upsertOrder({
        orderId: 'bad-4',
        tokenId: 'tok-1',
        side: 'BUY',
        price: 0.5,
        size: 0,
        status: 'RESTING',
      }),
    ).toThrow(RangeError);

    expect(() =>
      book.upsertOrder({
        orderId: 'bad-5',
        tokenId: 'tok-1',
        side: 'BUY',
        price: 0.5,
        size: -5,
        status: 'RESTING',
      }),
    ).toThrow(RangeError);

    expect(() => book.wouldSelfCross('tok-1', 'BUY', 1.2)).toThrow(RangeError);
  });

  it('integrates with PolyExecutionRouter pre-trade self-cross guard and MM filterMarketBook', async () => {
    const ownBook = new PolyOwnOrderBook();
    ownBook.upsertOrder({
      orderId: 'rest-ask',
      tokenId: 'tok-yes',
      side: 'SELL',
      price: 0.55,
      size: 20,
      status: 'RESTING',
    });

    const paperSubmit = vi.fn().mockResolvedValue({ accepted: true, orderId: 'paper-1' });
    const router = new PolyExecutionRouter({
      executionMode: 'paper',
      globalKillFlagPath: '/nonexistent/kill-flag-test',
      ownOrderBook: ownBook,
      paperSubmit,
    });

    const blocked = await router.submitMakerOrder({
      tokenId: 'tok-yes',
      side: 'BUY',
      limitPrice: 0.55,
      sizeUsd: 10,
    });
    expect(blocked.accepted).toBe(false);
    expect(blocked.reason).toContain('SELF_CROSS_BLOCKED');
    expect(paperSubmit).not.toHaveBeenCalled();

    const allowed = await router.submitMakerOrder({
      tokenId: 'tok-yes',
      side: 'BUY',
      limitPrice: 0.54,
      sizeUsd: 10,
    });
    expect(allowed.accepted).toBe(true);
    expect(paperSubmit).toHaveBeenCalledTimes(1);

    const mm = new LogOddsAvellanedaStoikovMarketMaker();
    const filtered = mm.filterMarketBook(
      'tok-yes',
      { bids: [{ price: 0.54, size: 10 }], asks: [{ price: 0.55, size: 50 }] },
      ownBook,
    );
    expect(filtered.asks).toEqual([{ price: 0.55, size: 30 }]);
  });

  it('prevents self-cross across IEEE-754 float precision boundaries', () => {
    const book = new PolyOwnOrderBook();
    // 0.1 + 0.2 === 0.30000000000000004 > 0.3 in raw IEEE-754
    book.upsertOrder({
      orderId: 'ask-float',
      tokenId: 'tok-float',
      side: 'SELL',
      price: 0.1 + 0.2,
      size: 10,
      status: 'RESTING',
    });
    expect(book.wouldSelfCross('tok-float', 'BUY', 0.3)).toBe(true);

    // 0.3 - 0.1 === 0.19999999999999998 < 0.2 in raw IEEE-754
    book.upsertOrder({
      orderId: 'bid-float',
      tokenId: 'tok-float',
      side: 'BUY',
      price: 0.3 - 0.1,
      size: 10,
      status: 'RESTING',
    });
    expect(book.wouldSelfCross('tok-float', 'SELL', 0.2)).toBe(true);
  });

  it('moves an existing orderId cleanly across tokenId and side on upsertOrder', () => {
    const book = new PolyOwnOrderBook();
    book.upsertOrder({
      orderId: 'move-1',
      tokenId: 'tok-old',
      side: 'BUY',
      price: 0.4,
      size: 10,
      status: 'IN_FLIGHT',
    });
    expect(book.wouldSelfCross('tok-old', 'SELL', 0.4)).toBe(true);

    book.upsertOrder({
      orderId: 'move-1',
      tokenId: 'tok-new',
      side: 'SELL',
      price: 0.6,
      size: 15,
      status: 'RESTING',
    });
    expect(book.getOwnOrders('tok-old')).toHaveLength(0);
    expect(book.wouldSelfCross('tok-old', 'SELL', 0.4)).toBe(false);
    expect(book.getOwnOrders('tok-new')).toHaveLength(1);
    expect(book.wouldSelfCross('tok-new', 'BUY', 0.6)).toBe(true);
  });
});
