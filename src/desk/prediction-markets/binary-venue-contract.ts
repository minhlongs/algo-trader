/** Venue-agnostic binary prediction-market contracts and complementary book helper. */

export type BinaryVenueId = 'polymarket' | 'kalshi';
export type BinaryOutcome = 'yes' | 'no';
export type BinaryOrderSide = 'buy' | 'sell';
export type BinaryOrderType = 'limit' | 'market';
export type BinaryTimeInForce = 'gtc' | 'ioc' | 'fok';
export type BinaryInstrumentStatus = 'open' | 'closed' | 'settled' | 'unknown';
export type BinaryOrderStatus = 'accepted' | 'filled' | 'cancelled' | 'rejected';

export interface BinaryVenueCapabilities {
  venue: BinaryVenueId;
  onChainSettlement: boolean;
  supportsPostOnly: boolean;
  supportsFok: boolean;
  supportsCancelReplace: boolean;
  priceTick: number;
  minOrderSize: number;
}

export const POLYMARKET_CAPABILITIES: Readonly<BinaryVenueCapabilities> = Object.freeze({
  venue: 'polymarket',
  onChainSettlement: true,
  supportsPostOnly: true,
  supportsFok: true,
  supportsCancelReplace: false,
  priceTick: 0.01,
  minOrderSize: 1,
});

export const KALSHI_CAPABILITIES: Readonly<BinaryVenueCapabilities> = Object.freeze({
  venue: 'kalshi',
  onChainSettlement: false,
  supportsPostOnly: true,
  supportsFok: true,
  supportsCancelReplace: false,
  priceTick: 0.01,
  minOrderSize: 1,
});

export interface BinaryInstrument {
  instrumentId: string;
  venue: BinaryVenueId;
  title: string;
  subtitle: string;
  category: string;
  status: BinaryInstrumentStatus;
  yesPrice: number;
  noPrice: number;
  volume: number;
  openInterest: number;
  lastUpdatedMs: number;
}

export interface BinaryPriceLevel {
  price: number;
  size: number;
}

export interface BinaryOrderBook {
  instrumentId: string;
  venue: BinaryVenueId;
  yesBids: BinaryPriceLevel[];
  yesAsks: BinaryPriceLevel[];
  noBids: BinaryPriceLevel[];
  noAsks: BinaryPriceLevel[];
  timestampMs: number;
}

export interface BinaryOrderRequest {
  instrumentId: string;
  outcome: BinaryOutcome;
  side: BinaryOrderSide;
  price: number;
  quantity: number;
  orderType?: BinaryOrderType;
  timeInForce?: BinaryTimeInForce;
  postOnly?: boolean;
  clientOrderId?: string;
}

export interface BinaryOrderAck {
  orderId: string;
  clientOrderId?: string;
  venue: BinaryVenueId;
  instrumentId: string;
  status: BinaryOrderStatus;
  filledQuantity: number;
  remainingQuantity: number;
  averagePrice: number;
  feeUsdc: number;
  timestampMs: number;
  reason?: string;
}

export interface BinaryFillEvent {
  fillId: string;
  orderId: string;
  venue: BinaryVenueId;
  instrumentId: string;
  outcome: BinaryOutcome;
  side: BinaryOrderSide;
  price: number;
  quantity: number;
  feeUsdc: number;
  isMaker: boolean;
  timestampMs: number;
}

export interface BinarySettlementEvent {
  venue: BinaryVenueId;
  instrumentId: string;
  winningOutcome: BinaryOutcome | 'void';
  payoutPerContract: number;
  settledAtMs: number;
}

export interface BinaryVenueAdapter {
  getCapabilities(): BinaryVenueCapabilities;
  listInstruments(limit?: number): Promise<BinaryInstrument[]>;
  getOrderBook(instrumentId: string): Promise<BinaryOrderBook>;
  submitOrder(req: BinaryOrderRequest): Promise<BinaryOrderAck>;
  cancelOrder(orderId: string): Promise<BinaryOrderAck>;
}

export interface ComplementaryBinaryBook {
  yesBids: BinaryPriceLevel[];
  yesAsks: BinaryPriceLevel[];
  noBids: BinaryPriceLevel[];
  noAsks: BinaryPriceLevel[];
}

const roundProb = (value: number): number => Math.round(value * 10_000) / 10_000;

function sanitizeBids(levels: ReadonlyArray<BinaryPriceLevel>): BinaryPriceLevel[] {
  return levels
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0)
    .map((l) => ({ price: roundProb(l.price), size: l.size }))
    .filter((l) => l.price > 0 && l.price < 1)
    .sort((a, b) => b.price - a.price);
}

function deriveAsks(oppositeBids: ReadonlyArray<BinaryPriceLevel>): BinaryPriceLevel[] {
  return oppositeBids
    .map((b) => ({ price: roundProb(1 - b.price), size: b.size }))
    .filter((a) => a.price > 0 && a.price < 1)
    .sort((a, b) => a.price - b.price);
}

/** Derive YES asks from NO bids (1 - noPrice) and NO asks from YES bids (1 - yesPrice). */
export function buildComplementaryBinaryBook(
  yesBidsInput: ReadonlyArray<BinaryPriceLevel>,
  noBidsInput: ReadonlyArray<BinaryPriceLevel>,
): ComplementaryBinaryBook {
  const yesBids = sanitizeBids(yesBidsInput);
  const noBids = sanitizeBids(noBidsInput);
  return { yesBids, yesAsks: deriveAsks(noBids), noBids, noAsks: deriveAsks(yesBids) };
}
