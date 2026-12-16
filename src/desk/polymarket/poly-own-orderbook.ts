/**
 * poly-own-orderbook.ts — Maker OwnOrderBook for self-cross prevention & L2 subtraction.
 *
 * Tracks our own IN_FLIGHT and RESTING maker orders per tokenId so quotes never
 * self-cross and market L2 books can be filtered without mutating upstream snapshots.
 */

export type OwnOrderSide = 'BUY' | 'SELL';
export type OwnOrderStatus = 'IN_FLIGHT' | 'RESTING';

export interface OwnOrderEntry {
  readonly orderId: string;
  readonly tokenId: string;
  readonly side: OwnOrderSide;
  readonly price: number;
  readonly size: number;
  readonly status: OwnOrderStatus;
  readonly updatedAtMs?: number;
}

export interface PriceLevel {
  readonly price: number;
  readonly size: number;
}

export interface MarketOrderBookSnapshot {
  readonly bids: readonly PriceLevel[];
  readonly asks: readonly PriceLevel[];
}

const DEPLETED_EPSILON = 1e-12;
const PRICE_KEY_SCALE = 1e9;

function toPriceKey(price: number): number {
  return Math.round(price * PRICE_KEY_SCALE);
}

function assertValidPrice(price: number): void {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0 || price >= 1) {
    throw new RangeError(`Invalid Polymarket price: ${String(price)} (must be finite and in (0, 1))`);
  }
}

function assertValidSize(size: number): void {
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
    throw new RangeError(`Invalid order size: ${String(size)} (must be finite and > 0)`);
  }
}

function assertValidSide(side: OwnOrderSide): void {
  if (side !== 'BUY' && side !== 'SELL') {
    throw new RangeError(`Invalid order side: ${String(side)} (must be BUY or SELL)`);
  }
}

function assertValidStatus(status: OwnOrderStatus): void {
  if (status !== 'IN_FLIGHT' && status !== 'RESTING') {
    throw new RangeError(`Invalid order status: ${String(status)} (must be IN_FLIGHT or RESTING)`);
  }
}

export class PolyOwnOrderBook {
  private readonly ordersById = new Map<string, OwnOrderEntry>();
  private readonly tokenOrders = new Map<string, Map<string, OwnOrderEntry>>();

  upsertOrder(order: OwnOrderEntry): void {
    if (!order.orderId || order.orderId.trim().length === 0) {
      throw new RangeError('Invalid orderId: must be a non-empty string');
    }
    if (!order.tokenId || order.tokenId.trim().length === 0) {
      throw new RangeError('Invalid tokenId: must be a non-empty string');
    }
    assertValidSide(order.side);
    assertValidStatus(order.status);
    assertValidPrice(order.price);
    assertValidSize(order.size);

    const existing = this.ordersById.get(order.orderId);
    if (existing && existing.tokenId !== order.tokenId) {
      this.removeFromTokenMap(existing.tokenId, existing.orderId);
    }

    const entry: OwnOrderEntry = { ...order };
    this.ordersById.set(entry.orderId, entry);

    let bucket = this.tokenOrders.get(entry.tokenId);
    if (!bucket) {
      bucket = new Map<string, OwnOrderEntry>();
      this.tokenOrders.set(entry.tokenId, bucket);
    }
    bucket.set(entry.orderId, entry);
  }

  removeOrder(orderId: string): boolean {
    const existing = this.ordersById.get(orderId);
    if (!existing) return false;
    this.ordersById.delete(orderId);
    this.removeFromTokenMap(existing.tokenId, orderId);
    return true;
  }

  clearToken(tokenId: string): void {
    const bucket = this.tokenOrders.get(tokenId);
    if (!bucket) return;
    for (const orderId of bucket.keys()) this.ordersById.delete(orderId);
    this.tokenOrders.delete(tokenId);
  }

  getOwnOrders(tokenId: string): OwnOrderEntry[] {
    const bucket = this.tokenOrders.get(tokenId);
    return bucket ? Array.from(bucket.values(), (o) => ({ ...o })) : [];
  }

  wouldSelfCross(tokenId: string, side: OwnOrderSide, price: number): boolean {
    assertValidSide(side);
    assertValidPrice(price);

    const bucket = this.tokenOrders.get(tokenId);
    if (!bucket || bucket.size === 0) {
      return false;
    }

    const priceKey = toPriceKey(price);
    if (side === 'BUY') {
      let bestOwnAskKey = Number.POSITIVE_INFINITY;
      for (const order of bucket.values()) {
        if (order.side === 'SELL') {
          const askKey = toPriceKey(order.price);
          if (askKey < bestOwnAskKey) bestOwnAskKey = askKey;
        }
      }
      return priceKey >= bestOwnAskKey;
    }

    let bestOwnBidKey = Number.NEGATIVE_INFINITY;
    for (const order of bucket.values()) {
      if (order.side === 'BUY') {
        const bidKey = toPriceKey(order.price);
        if (bidKey > bestOwnBidKey) bestOwnBidKey = bidKey;
      }
    }
    return priceKey <= bestOwnBidKey;
  }

  subtractFromMarketBook(
    tokenId: string,
    book: MarketOrderBookSnapshot,
  ): { bids: PriceLevel[]; asks: PriceLevel[] } {
    const bucket = this.tokenOrders.get(tokenId);
    if (!bucket || bucket.size === 0) {
      return {
        bids: book.bids.map((lvl) => ({ price: lvl.price, size: lvl.size })),
        asks: book.asks.map((lvl) => ({ price: lvl.price, size: lvl.size })),
      };
    }

    const ownBidSizes = new Map<number, number>();
    const ownAskSizes = new Map<number, number>();
    for (const order of bucket.values()) {
      const key = toPriceKey(order.price);
      if (order.side === 'BUY') {
        ownBidSizes.set(key, (ownBidSizes.get(key) ?? 0) + order.size);
      } else {
        ownAskSizes.set(key, (ownAskSizes.get(key) ?? 0) + order.size);
      }
    }

    return {
      bids: subtractSideLevels(book.bids, ownBidSizes),
      asks: subtractSideLevels(book.asks, ownAskSizes),
    };
  }

  private removeFromTokenMap(tokenId: string, orderId: string): void {
    const bucket = this.tokenOrders.get(tokenId);
    if (!bucket) {
      return;
    }
    bucket.delete(orderId);
    if (bucket.size === 0) {
      this.tokenOrders.delete(tokenId);
    }
  }
}

function subtractSideLevels(
  levels: readonly PriceLevel[],
  ownSizesByPriceKey: ReadonlyMap<number, number>,
): PriceLevel[] {
  const result: PriceLevel[] = [];
  for (const level of levels) {
    const ownSize = ownSizesByPriceKey.get(toPriceKey(level.price)) ?? 0;
    const remaining = Math.max(0, level.size - ownSize);
    if (remaining > DEPLETED_EPSILON) {
      result.push({ price: level.price, size: remaining });
    }
  }
  return result;
}
