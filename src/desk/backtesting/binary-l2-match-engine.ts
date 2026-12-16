/**
 * Deterministic Binary L2 Orderbook Matching Engine
 *
 * Specialized for binary [0, 1] prediction-market CLOBs (Polymarket / Kalshi).
 * Pure TypeScript, zero wall-clock calls, 100% deterministic under identical event streams.
 */

import type {
  BinaryOrderRequest, FeeMode, FillResult, L2BookSnapshot,
  LiquiditySide, MatchEngineConfig, OrderSide, OrderSubmissionResult, RestingOrder,
} from './binary-l2-match-types';

export type { FillResult } from './binary-l2-match-types';

interface PendingOrder { readonly req: BinaryOrderRequest; readonly activateAtMs: number; readonly seq: number; }

const EPS = 1e-12;
const isValidBinaryPrice = (p: number): boolean => Number.isFinite(p) && p > 0 && p < 1;
const isPositiveFinite = (v: number): boolean => Number.isFinite(v) && v > 0;

export class BinaryL2MatchEngine {
  private readonly submitLatencyMs: number;
  private readonly feeMode: FeeMode;
  private readonly makerFeeBps: number;
  private readonly takerFeeBps: number;
  private readonly binaryFeeRate: number;
  private currentNowMs = 0;
  private seqCounter = 0;
  private bids: Array<{ price: number; size: number }> = [];
  private asks: Array<{ price: number; size: number }> = [];
  private readonly pending: PendingOrder[] = [];
  private readonly resting: RestingOrder[] = [];

  constructor(config: MatchEngineConfig = {}) {
    const latency = config.submitLatencyMs ?? 0;
    if (!Number.isFinite(latency) || latency < 0) throw new Error('submitLatencyMs must be a non-negative finite number');
    this.submitLatencyMs = latency;
    this.feeMode = config.feeMode ?? 'BPS';
    this.makerFeeBps = config.makerFeeBps ?? 0;
    this.takerFeeBps = config.takerFeeBps ?? 0;
    this.binaryFeeRate = config.binaryFeeRate ?? 0;
  }

  get nowMs(): number { return this.currentNowMs; }
  getRestingOrders(): readonly RestingOrder[] { return this.resting.map((o) => ({ ...o })); }

  cancelOrder(orderId: string): boolean {
    const pendingIdx = this.pending.findIndex((p) => p.req.id === orderId);
    if (pendingIdx !== -1) { this.pending.splice(pendingIdx, 1); return true; }
    const restingIdx = this.resting.findIndex((r) => r.id === orderId);
    if (restingIdx !== -1) { this.resting.splice(restingIdx, 1); return true; }
    return false;
  }

  private assertMonotonic(ts: number): void {
    if (!Number.isFinite(ts) || ts < this.currentNowMs) throw new Error(`Non-monotonic timestamp: ${ts} < ${this.currentNowMs}`);
  }

  private computeFee(price: number, size: number, liquidity: LiquiditySide): number {
    if (this.feeMode === 'BINARY_VARIANCE') {
      const rate = liquidity === 'TAKER' ? this.binaryFeeRate : this.makerFeeBps / 10_000;
      return size * price * (1 - price) * rate;
    }
    const bps = liquidity === 'TAKER' ? this.takerFeeBps : this.makerFeeBps;
    return size * price * (bps / 10_000);
  }

  updateBook(snapshot: L2BookSnapshot): FillResult[] {
    const fills: FillResult[] = snapshot.timestampMs !== undefined ? this.advanceTo(snapshot.timestampMs) : [];
    this.bids = snapshot.bids
      .filter((l) => isValidBinaryPrice(l.price) && isPositiveFinite(l.size))
      .map((l) => ({ price: l.price, size: l.size }))
      .sort((a, b) => b.price - a.price);
    this.asks = snapshot.asks
      .filter((l) => isValidBinaryPrice(l.price) && isPositiveFinite(l.size))
      .map((l) => ({ price: l.price, size: l.size }))
      .sort((a, b) => a.price - b.price);

    const remainingResting: RestingOrder[] = [];
    for (const order of this.resting) {
      const opp = order.side === 'BUY' ? this.asks[0] : this.bids[0];
      const strictCross = opp !== undefined && (order.side === 'BUY' ? opp.price < order.price - EPS : opp.price > order.price + EPS);
      const touchCross = opp !== undefined && Math.abs(opp.price - order.price) <= EPS;
      if (strictCross) {
        fills.push(this.makeFill(order.id, order.side, order.price, order.remainingSize, 'MAKER', this.currentNowMs));
      } else if (touchCross && opp.size > EPS) {
        const fillSize = Math.min(order.remainingSize, opp.size);
        opp.size -= fillSize;
        order.remainingSize -= fillSize;
        fills.push(this.makeFill(order.id, order.side, order.price, fillSize, 'MAKER', this.currentNowMs));
        if (order.remainingSize > EPS) remainingResting.push(order);
      } else {
        remainingResting.push(order);
      }
    }
    this.resting.length = 0;
    this.resting.push(...remainingResting);
    while (this.bids.length > 0 && this.bids[0]!.size <= EPS) this.bids.shift();
    while (this.asks.length > 0 && this.asks[0]!.size <= EPS) this.asks.shift();
    return fills;
  }

  submitOrder(req: BinaryOrderRequest): OrderSubmissionResult {
    this.assertMonotonic(req.timestampMs);
    if (!isValidBinaryPrice(req.price)) return { orderId: req.id, status: 'REJECTED', reason: 'INVALID_PRICE', fills: [] };
    if (!isPositiveFinite(req.size)) return { orderId: req.id, status: 'REJECTED', reason: 'INVALID_SIZE', fills: [] };
    const pendingFills = this.advanceTo(req.timestampMs);
    const seq = ++this.seqCounter;
    if (this.submitLatencyMs > 0) {
      this.pending.push({ req, activateAtMs: req.timestampMs + this.submitLatencyMs, seq });
      this.pending.sort((a, b) => a.activateAtMs - b.activateAtMs || a.seq - b.seq);
      return { orderId: req.id, status: 'PENDING', fills: [], activatedFills: pendingFills };
    }
    const result = this.activateOrder(req, seq, req.timestampMs);
    return pendingFills.length > 0 ? { ...result, activatedFills: pendingFills } : result;
  }

  advanceTo(nowMs: number): FillResult[] {
    this.assertMonotonic(nowMs);
    const fills: FillResult[] = [];
    while (this.pending.length > 0 && this.pending[0]!.activateAtMs <= nowMs) {
      const next = this.pending.shift()!;
      this.currentNowMs = next.activateAtMs;
      fills.push(...this.activateOrder(next.req, next.seq, next.activateAtMs).fills);
    }
    this.currentNowMs = nowMs;
    return fills;
  }

  onMarketTrade(side: OrderSide, price: number, size: number, timestampMs: number): FillResult[] {
    this.assertMonotonic(timestampMs);
    if (!isValidBinaryPrice(price) || !isPositiveFinite(size)) return [];
    const fills = this.advanceTo(timestampMs);
    const targetSide: OrderSide = side === 'SELL' ? 'BUY' : 'SELL';
    const eligible = this.resting
      .filter((o) => o.side === targetSide && (targetSide === 'BUY' ? o.price >= price - EPS : o.price <= price + EPS))
      .sort((a, b) => (targetSide === 'BUY' ? b.price - a.price : a.price - b.price) || a.seq - b.seq);

    let remaining = size;
    const consumedQueueByPrice = new Map<number, number>();
    for (const order of eligible) {
      const alreadyConsumed = consumedQueueByPrice.get(order.price) ?? 0;
      order.queueAhead = Math.max(0, order.queueAhead - alreadyConsumed);
      if (remaining <= EPS) continue;
      const consumeQueue = Math.min(order.queueAhead, remaining);
      order.queueAhead -= consumeQueue;
      remaining -= consumeQueue;
      if (consumeQueue > 0) consumedQueueByPrice.set(order.price, alreadyConsumed + consumeQueue);
      if (remaining <= EPS) continue;
      const fillSize = Math.min(order.remainingSize, remaining);
      order.remainingSize -= fillSize;
      remaining -= fillSize;
      fills.push(this.makeFill(order.id, order.side, order.price, fillSize, 'MAKER', timestampMs));
    }
    for (let i = this.resting.length - 1; i >= 0; i--) {
      if (this.resting[i]!.remainingSize <= EPS) this.resting.splice(i, 1);
    }
    return fills;
  }

  private activateOrder(req: BinaryOrderRequest, seq: number, nowMs: number): OrderSubmissionResult {
    const levels = req.side === 'BUY' ? this.asks : this.bids;
    const crosses = (p: number): boolean => (req.side === 'BUY' ? p <= req.price + EPS : p >= req.price - EPS);
    if (req.type === 'POST_ONLY' && levels.length > 0 && crosses(levels[0]!.price)) {
      return { orderId: req.id, status: 'REJECTED', reason: 'POST_ONLY_WOULD_CROSS', fills: [] };
    }
    if (req.type === 'FOK') {
      let available = 0;
      for (const lvl of levels) { if (!crosses(lvl.price)) break; available += lvl.size; }
      if (available + EPS < req.size) return { orderId: req.id, status: 'CANCELLED', reason: 'FOK_INSUFFICIENT_LIQUIDITY', fills: [] };
    }

    let remaining = req.size;
    let totalNotional = 0;
    let totalFilled = 0;
    let totalFee = 0;
    for (const lvl of levels) {
      if (remaining <= EPS || !crosses(lvl.price)) break;
      const take = Math.min(lvl.size, remaining);
      lvl.size -= take; remaining -= take; totalFilled += take;
      totalNotional += take * lvl.price;
      totalFee += this.computeFee(lvl.price, take, 'TAKER');
    }
    while (levels.length > 0 && levels[0]!.size <= EPS) levels.shift();

    const fills: FillResult[] = totalFilled > EPS
      ? [this.makeFill(req.id, req.side, totalNotional / totalFilled, totalFilled, 'TAKER', nowMs, totalFee)]
      : [];
    if (remaining <= EPS) return { orderId: req.id, status: 'FILLED', fills };

    const sameSide = req.side === 'BUY' ? this.bids : this.asks;
    const queueAhead = sameSide.find((l) => Math.abs(l.price - req.price) <= EPS)?.size ?? 0;
    this.resting.push({ id: req.id, side: req.side, price: req.price, remainingSize: remaining, queueAhead, seq, activatedAtMs: nowMs });
    return { orderId: req.id, status: totalFilled > EPS ? 'PARTIAL' : 'RESTING', fills };
  }

  private makeFill(orderId: string, side: OrderSide, avgPrice: number, filledSize: number, liquiditySide: LiquiditySide, timestampMs: number, feeUsdc = this.computeFee(avgPrice, filledSize, liquiditySide)): FillResult {
    return { orderId, side, avgPrice, filledSize, feeUsdc, liquiditySide, timestampMs };
  }
}
