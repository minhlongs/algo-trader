/**
 * Types for Deterministic Binary L2 Orderbook Matching Engine
 */

export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'LIMIT' | 'POST_ONLY' | 'FOK';
export type LiquiditySide = 'MAKER' | 'TAKER';
export type FeeMode = 'BPS' | 'BINARY_VARIANCE';

export interface L2Level {
  readonly price: number;
  readonly size: number;
}

export interface L2BookSnapshot {
  readonly bids: readonly L2Level[];
  readonly asks: readonly L2Level[];
  readonly timestampMs?: number;
}

export interface MatchEngineConfig {
  readonly submitLatencyMs?: number;
  readonly feeMode?: FeeMode;
  readonly makerFeeBps?: number;
  readonly takerFeeBps?: number;
  readonly binaryFeeRate?: number;
}

export interface BinaryOrderRequest {
  readonly id: string;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly price: number;
  readonly size: number;
  readonly timestampMs: number;
}

export interface FillResult {
  readonly orderId: string;
  readonly side: OrderSide;
  readonly avgPrice: number;
  readonly filledSize: number;
  readonly feeUsdc: number;
  readonly liquiditySide: LiquiditySide;
  readonly timestampMs: number;
}

export interface OrderSubmissionResult {
  readonly orderId: string;
  readonly status: 'PENDING' | 'RESTING' | 'FILLED' | 'PARTIAL' | 'REJECTED' | 'CANCELLED';
  readonly reason?: string;
  readonly fills: readonly FillResult[];
  readonly activatedFills?: readonly FillResult[];
}

export interface RestingOrder {
  readonly id: string;
  readonly side: OrderSide;
  readonly price: number;
  remainingSize: number;
  queueAhead: number;
  readonly seq: number;
  readonly activatedAtMs: number;
}
