/**
 * Polymarket Pre-Registration Fill Buffer & Dust-Residual Snapper
 *
 * Buffers WebSocket fill events arriving before HTTP order registration, drains
 * them atomically on registration while consulting `PolymarketSettlementRegistry`,
 * and snaps sub-dust unfilled residuals to `FILLED`.
 */

import type { PolymarketSettlementRegistry } from './polymarket-settlement-registry';

export interface TrackedFillEvent {
  readonly tradeId: string; readonly venueOrderId: string; readonly fillSize: number;
  readonly fillPrice: number; readonly feeUsdc?: number; readonly timestamp: number;
}
export type TrackedOrderStatus = 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED';
export type FillApplyReason =
  | 'APPLIED' | 'BUFFERED' | 'BLOCKED_REST_FAILED' | 'DUPLICATE_TRADE'
  | 'INVALID_FILL_SIZE' | 'ORDER_ALREADY_FILLED' | 'OVERFILL';
export interface TrackedOrderState {
  readonly venueOrderId: string; readonly orderSize: number; filledSize: number;
  remainingSize: number; status: TrackedOrderStatus; dustSnapped: boolean;
}
export interface FillApplyResult {
  readonly applied: boolean; readonly reason: FillApplyReason;
  readonly order?: TrackedOrderState; readonly dustSnapped?: boolean;
}
export interface RegisterOrderDrainResult {
  readonly order: TrackedOrderState; readonly drainedFills: TrackedFillEvent[]; readonly skippedTradeIds: string[];
}
export interface PolymarketFillTrackerOptions {
  readonly settlementRegistry?: PolymarketSettlementRegistry; readonly dustThreshold?: number;
  readonly maxBufferedPerOrder?: number; readonly maxBufferedTotal?: number;
}

const DEFAULT_DUST_THRESHOLD = 1e-4;
const DEFAULT_MAX_BUFFERED_PER_ORDER = 100;
const DEFAULT_MAX_BUFFERED_TOTAL = 5_000;

export class PolymarketFillTracker {
  private readonly orders = new Map<string, TrackedOrderState>();
  private readonly preRegBuffer = new Map<string, TrackedFillEvent[]>();
  private readonly bufferedTradeIds = new Set<string>();
  private readonly appliedTradeIds = new Set<string>();
  private readonly settlementRegistry?: PolymarketSettlementRegistry;
  private readonly dustThreshold: number;
  private readonly maxBufferedPerOrder: number;
  private readonly maxBufferedTotal: number;
  private bufferedTotal = 0;

  constructor(options: PolymarketFillTrackerOptions = {}) {
    this.settlementRegistry = options.settlementRegistry;
    this.dustThreshold = options.dustThreshold ?? DEFAULT_DUST_THRESHOLD;
    this.maxBufferedPerOrder = options.maxBufferedPerOrder ?? DEFAULT_MAX_BUFFERED_PER_ORDER;
    this.maxBufferedTotal = options.maxBufferedTotal ?? DEFAULT_MAX_BUFFERED_TOTAL;
  }

  getOrder(venueOrderId: string): TrackedOrderState | undefined {
    const order = this.orders.get(venueOrderId);
    return order ? { ...order } : undefined;
  }

  getBufferedCount(venueOrderId?: string): number {
    return venueOrderId !== undefined ? (this.preRegBuffer.get(venueOrderId)?.length ?? 0) : this.bufferedTotal;
  }

  onFill(event: TrackedFillEvent): FillApplyResult {
    if (!Number.isFinite(event.fillSize) || event.fillSize <= 0) {
      return { applied: false, reason: 'INVALID_FILL_SIZE' };
    }
    if (this.appliedTradeIds.has(event.tradeId) || this.bufferedTradeIds.has(event.tradeId)) {
      return { applied: false, reason: 'DUPLICATE_TRADE' };
    }
    if (!this.orders.has(event.venueOrderId)) {
      this.bufferPreRegistrationFill(event);
      return { applied: false, reason: 'BUFFERED' };
    }
    return this.applyToRegisteredOrder(event);
  }

  registerOrder(venueOrderId: string, orderSize: number): RegisterOrderDrainResult {
    if (!Number.isFinite(orderSize) || orderSize <= 0) {
      throw new Error(`Invalid orderSize for ${venueOrderId}: ${orderSize}`);
    }
    let order = this.orders.get(venueOrderId);
    if (!order) {
      order = { venueOrderId, orderSize, filledSize: 0, remainingSize: orderSize, status: 'OPEN', dustSnapped: false };
      this.orders.set(venueOrderId, order);
    }

    const buffered = this.preRegBuffer.get(venueOrderId) ?? [];
    if (buffered.length > 0) {
      this.preRegBuffer.delete(venueOrderId);
      this.bufferedTotal -= buffered.length;
      for (const fill of buffered) this.bufferedTradeIds.delete(fill.tradeId);
    }

    const drainedFills: TrackedFillEvent[] = [];
    const skippedTradeIds: string[] = [];
    for (const fill of buffered) {
      const res = this.applyToRegisteredOrder(fill);
      if (res.applied) drainedFills.push(fill);
      else skippedTradeIds.push(fill.tradeId);
    }
    return { order: { ...order }, drainedFills, skippedTradeIds };
  }

  private bufferPreRegistrationFill(event: TrackedFillEvent): void {
    const queue = this.preRegBuffer.get(event.venueOrderId) ?? [];
    if (queue.length >= this.maxBufferedPerOrder) {
      throw new Error(`Pre-registration fill buffer cap exceeded for order ${event.venueOrderId} (max=${this.maxBufferedPerOrder})`);
    }
    if (this.bufferedTotal >= this.maxBufferedTotal) {
      throw new Error(`Global pre-registration fill buffer cap exceeded (max=${this.maxBufferedTotal})`);
    }
    queue.push(event);
    this.preRegBuffer.set(event.venueOrderId, queue);
    this.bufferedTradeIds.add(event.tradeId);
    this.bufferedTotal += 1;
  }

  private applyToRegisteredOrder(event: TrackedFillEvent): FillApplyResult {
    if (!Number.isFinite(event.fillSize) || event.fillSize <= 0) {
      return { applied: false, reason: 'INVALID_FILL_SIZE' };
    }
    if (this.appliedTradeIds.has(event.tradeId)) return { applied: false, reason: 'DUPLICATE_TRADE' };
    if (this.settlementRegistry && !this.settlementRegistry.canApplyFill(event.tradeId)) {
      return { applied: false, reason: 'BLOCKED_REST_FAILED' };
    }
    const order = this.orders.get(event.venueOrderId);
    if (!order) return { applied: false, reason: 'BUFFERED' };
    if (order.status === 'FILLED') return { applied: false, reason: 'ORDER_ALREADY_FILLED', order: { ...order } };
    if (order.filledSize + event.fillSize > order.orderSize + this.dustThreshold) {
      return { applied: false, reason: 'OVERFILL', order: { ...order } };
    }

    this.appliedTradeIds.add(event.tradeId);
    order.filledSize += event.fillSize;
    order.remainingSize = Math.max(0, order.orderSize - order.filledSize);

    let dustSnapped = false;
    if (order.remainingSize > 0 && order.remainingSize < this.dustThreshold) {
      order.remainingSize = 0;
      order.status = 'FILLED';
      order.dustSnapped = true;
      dustSnapped = true;
    } else {
      order.status = order.remainingSize === 0 ? 'FILLED' : 'PARTIALLY_FILLED';
    }
    return { applied: true, reason: 'APPLIED', order: { ...order }, dustSnapped };
  }
}
