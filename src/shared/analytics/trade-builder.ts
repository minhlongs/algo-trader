/**
 * Trade Builder — FIFO / LIFO Fill-to-Trade Matcher with MAE/MFE Forensics
 *
 * Adapted from QuantConnect/Lean `TradeBuilder` (Apache-2.0 License).
 * Pure TypeScript, zero external dependencies (Node 22 + Cloudflare Workers safe).
 * Tracks open lots with intra-trade min/max price excursions and emits closed
 * round-trip trades including partial fills, position flips, and binary $0/$1
 * prediction-market settlements.
 */

export type MatchingMethod = 'FIFO' | 'LIFO';
export type TradeSide = 'BUY' | 'SELL';
export type TradeDirection = 'LONG' | 'SHORT';

export interface TradeFill {
  symbol: string;
  side: TradeSide;
  quantity: number;
  price: number;
  fee: number;
  timestampMs: number;
  strategyArm?: string;
}

export interface ClosedTrade {
  symbol: string;
  direction: TradeDirection;
  entryTimeMs: number;
  exitTimeMs: number;
  durationMs: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  grossPnl: number;
  fees: number;
  netPnl: number;
  /** Maximum Adverse Excursion (<= 0). */
  mae: number;
  /** Maximum Favorable Excursion (>= 0). */
  mfe: number;
  /** End-trade drawdown: grossPnl - mfe (<= 0). */
  endTradeDrawdown: number;
  isWin: boolean;
  strategyArm?: string;
}

export interface OpenLot {
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  entryPrice: number;
  entryFeePerUnit: number;
  entryTimeMs: number;
  minPrice: number;
  maxPrice: number;
  strategyArm?: string;
}

const EPSILON = 1e-12;

export class TradeBuilder {
  private readonly matchingMethod: MatchingMethod;
  private readonly openLots = new Map<string, OpenLot[]>();
  private readonly closedTrades: ClosedTrade[] = [];

  constructor(matchingMethod: MatchingMethod = 'FIFO') {
    this.matchingMethod = matchingMethod;
  }

  /** Record an intra-trade market price observation to update MAE/MFE bounds. */
  setMarketPrice(symbol: string, price: number): void {
    if (!Number.isFinite(price)) return;
    const lots = this.openLots.get(symbol);
    if (!lots || lots.length === 0) return;
    for (const lot of lots) {
      if (price < lot.minPrice) lot.minPrice = price;
      if (price > lot.maxPrice) lot.maxPrice = price;
    }
  }

  /** Process an execution fill, matching against opposite open lots or opening a new lot. */
  processFill(fill: TradeFill): ClosedTrade[] {
    if (!Number.isFinite(fill.quantity) || fill.quantity <= 0 || !Number.isFinite(fill.price)) {
      return [];
    }
    this.setMarketPrice(fill.symbol, fill.price);

    const fillDirection: TradeDirection = fill.side === 'BUY' ? 'LONG' : 'SHORT';
    const feePerUnit = Number.isFinite(fill.fee) ? fill.fee / fill.quantity : 0;
    const lots = this.openLots.get(fill.symbol) ?? [];
    const newlyClosed: ClosedTrade[] = [];

    let remainingQty = fill.quantity;

    while (remainingQty > EPSILON && lots.length > 0) {
      const lotIndex = this.matchingMethod === 'FIFO' ? 0 : lots.length - 1;
      const lot = lots[lotIndex];
      if (lot.direction === fillDirection) {
        break;
      }

      const matchedQty = Math.min(remainingQty, lot.quantity);
      const minPrice = Math.min(lot.minPrice, fill.price);
      const maxPrice = Math.max(lot.maxPrice, fill.price);

      const grossPnl =
        lot.direction === 'LONG'
          ? (fill.price - lot.entryPrice) * matchedQty
          : (lot.entryPrice - fill.price) * matchedQty;
      const fees = (lot.entryFeePerUnit + feePerUnit) * matchedQty;
      const netPnl = grossPnl - fees;

      const rawMae =
        lot.direction === 'LONG'
          ? (minPrice - lot.entryPrice) * matchedQty
          : (lot.entryPrice - maxPrice) * matchedQty;
      const rawMfe =
        lot.direction === 'LONG'
          ? (maxPrice - lot.entryPrice) * matchedQty
          : (lot.entryPrice - minPrice) * matchedQty;

      const mae = Math.min(0, rawMae);
      const mfe = Math.max(0, rawMfe);
      const endTradeDrawdown = Math.min(0, grossPnl - mfe);

      const closed: ClosedTrade = {
        symbol: fill.symbol,
        direction: lot.direction,
        entryTimeMs: lot.entryTimeMs,
        exitTimeMs: fill.timestampMs,
        durationMs: Math.max(0, fill.timestampMs - lot.entryTimeMs),
        entryPrice: lot.entryPrice,
        exitPrice: fill.price,
        quantity: matchedQty,
        grossPnl,
        fees,
        netPnl,
        mae,
        mfe,
        endTradeDrawdown,
        isWin: netPnl > 0,
        ...(lot.strategyArm !== undefined ? { strategyArm: lot.strategyArm } : {}),
      };

      this.closedTrades.push(closed);
      newlyClosed.push(closed);

      lot.quantity -= matchedQty;
      remainingQty -= matchedQty;

      if (lot.quantity <= EPSILON) {
        lots.splice(lotIndex, 1);
      }
    }

    if (remainingQty > EPSILON) {
      lots.push({
        symbol: fill.symbol,
        direction: fillDirection,
        quantity: remainingQty,
        entryPrice: fill.price,
        entryFeePerUnit: feePerUnit,
        entryTimeMs: fill.timestampMs,
        minPrice: fill.price,
        maxPrice: fill.price,
        ...(fill.strategyArm !== undefined ? { strategyArm: fill.strategyArm } : {}),
      });
    }

    if (lots.length > 0) {
      this.openLots.set(fill.symbol, lots);
    } else {
      this.openLots.delete(fill.symbol);
    }

    return newlyClosed;
  }

  getClosedTrades(): ClosedTrade[] {
    return [...this.closedTrades];
  }

  getOpenLots(symbol?: string): OpenLot[] {
    if (symbol !== undefined) {
      return (this.openLots.get(symbol) ?? []).map((lot) => ({ ...lot }));
    }
    const all: OpenLot[] = [];
    for (const lots of this.openLots.values()) {
      for (const lot of lots) all.push({ ...lot });
    }
    return all;
  }

  reset(): void {
    this.openLots.clear();
    this.closedTrades.length = 0;
  }
}
