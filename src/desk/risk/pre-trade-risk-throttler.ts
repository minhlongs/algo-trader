/**
 * Deterministic Pre-Trade Risk Gate & Sliding-Window Order Throttler
 *
 * Enforces trading state machine (ACTIVE / REDUCING / HALTED), sliding-window
 * order rate limits, per-order notional caps, total exposure caps, and
 * fail-closed input validation with zero wall-clock calls.
 */

export type TradingState = 'ACTIVE' | 'REDUCING' | 'HALTED';

export interface PreTradeRiskThrottlerConfig {
  readonly maxOrdersPerWindow: number;
  readonly windowMs: number;
  readonly maxOrderNotionalUsdc: number;
  readonly maxTotalExposureUsdc: number;
  readonly initialState?: TradingState;
  readonly binaryMarket?: boolean;
}

export interface PreTradeOrderCheck {
  readonly price: number;
  readonly size: number;
  readonly nowMs: number;
  readonly currentExposureUsdc: number;
  readonly isReducing?: boolean;
}

export interface RiskCheckResult {
  readonly allowed: boolean;
  readonly reason?: string;
}

export class PreTradeRiskThrottler {
  private readonly maxOrdersPerWindow: number;
  private readonly windowMs: number;
  private readonly maxOrderNotionalUsdc: number;
  private readonly maxTotalExposureUsdc: number;
  private readonly binaryMarket: boolean;

  private state: TradingState;
  private lastNowMs = Number.NEGATIVE_INFINITY;
  private readonly windowTimestamps: number[] = [];

  constructor(config: PreTradeRiskThrottlerConfig) {
    if (!Number.isInteger(config.maxOrdersPerWindow) || config.maxOrdersPerWindow <= 0) {
      throw new Error('maxOrdersPerWindow must be a positive integer');
    }
    if (!Number.isFinite(config.windowMs) || config.windowMs <= 0) {
      throw new Error('windowMs must be a positive finite number');
    }
    if (!Number.isFinite(config.maxOrderNotionalUsdc) || config.maxOrderNotionalUsdc <= 0) {
      throw new Error('maxOrderNotionalUsdc must be a positive finite number');
    }
    if (!Number.isFinite(config.maxTotalExposureUsdc) || config.maxTotalExposureUsdc <= 0) {
      throw new Error('maxTotalExposureUsdc must be a positive finite number');
    }
    this.maxOrdersPerWindow = config.maxOrdersPerWindow;
    this.windowMs = config.windowMs;
    this.maxOrderNotionalUsdc = config.maxOrderNotionalUsdc;
    this.maxTotalExposureUsdc = config.maxTotalExposureUsdc;
    this.binaryMarket = config.binaryMarket ?? true;
    this.state = config.initialState ?? 'ACTIVE';
  }

  getState(): TradingState {
    return this.state;
  }

  setState(next: TradingState): void {
    this.state = next;
  }

  getWindowOrderCount(nowMs: number): number {
    if (!Number.isFinite(nowMs)) return this.windowTimestamps.length;
    const cutoff = nowMs - this.windowMs;
    let count = 0;
    for (const ts of this.windowTimestamps) {
      if (ts > cutoff) count++;
    }
    return count;
  }

  checkOrder(req: PreTradeOrderCheck): RiskCheckResult {
    if (!Number.isFinite(req.nowMs) || req.nowMs < this.lastNowMs) {
      return { allowed: false, reason: 'INVALID_TIMESTAMP' };
    }
    if (!Number.isFinite(req.price) || req.price <= 0) {
      return { allowed: false, reason: 'INVALID_PRICE' };
    }
    if (this.binaryMarket && req.price >= 1) {
      return { allowed: false, reason: 'BINARY_PRICE_OUT_OF_RANGE' };
    }
    if (!Number.isFinite(req.size) || req.size <= 0) {
      return { allowed: false, reason: 'INVALID_SIZE' };
    }
    if (!Number.isFinite(req.currentExposureUsdc) || req.currentExposureUsdc < 0) {
      return { allowed: false, reason: 'INVALID_EXPOSURE' };
    }

    this.lastNowMs = req.nowMs;
    const isReducing = req.isReducing === true;

    if (this.state === 'HALTED') {
      return { allowed: false, reason: 'TRADING_HALTED' };
    }
    if (this.state === 'REDUCING' && !isReducing) {
      return { allowed: false, reason: 'REDUCING_ONLY' };
    }

    const orderNotionalUsdc = req.price * req.size;
    if (!Number.isFinite(orderNotionalUsdc) || orderNotionalUsdc > this.maxOrderNotionalUsdc) {
      return { allowed: false, reason: 'MAX_ORDER_NOTIONAL_EXCEEDED' };
    }
    if (!isReducing && req.currentExposureUsdc + orderNotionalUsdc > this.maxTotalExposureUsdc) {
      return { allowed: false, reason: 'MAX_TOTAL_EXPOSURE_EXCEEDED' };
    }

    const cutoff = req.nowMs - this.windowMs;
    while (this.windowTimestamps.length > 0 && this.windowTimestamps[0]! <= cutoff) {
      this.windowTimestamps.shift();
    }
    if (this.windowTimestamps.length >= this.maxOrdersPerWindow) {
      return { allowed: false, reason: 'RATE_LIMIT_EXCEEDED' };
    }

    this.windowTimestamps.push(req.nowMs);
    return { allowed: true };
  }
}
