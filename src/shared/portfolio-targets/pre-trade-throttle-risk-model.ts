/**
 * Pre-Trade Throttle Risk Model
 *
 * Adapts `PreTradeRiskThrottler` into a `RiskManagementModel` for
 * `CompositeRiskManagementPipeline`. Rejected targets revert to their
 * existing held quantity (no-op delta) and receive a structured risk tag.
 */

import type { PortfolioTarget } from './portfolio-target';
import type { RiskContext, RiskManagementModel } from './risk-mutation-pipeline';

export interface PreTradeOrderCheckInput {
  readonly price: number;
  readonly size: number;
  readonly nowMs: number;
  readonly currentExposureUsdc: number;
  readonly isReducing?: boolean;
}

export interface PreTradeOrderCheckResult {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface PreTradeOrderChecker {
  checkOrder(req: PreTradeOrderCheckInput): PreTradeOrderCheckResult;
}

export interface PreTradeThrottleRiskModelOptions {
  readonly defaultPrice?: number;
  readonly priceBySymbol?: Readonly<Record<string, number>>;
}

export class PreTradeThrottleRiskModel implements RiskManagementModel {
  readonly name = 'PreTradeThrottleRiskModel';
  private readonly throttler: PreTradeOrderChecker;
  private readonly defaultPrice: number;
  private readonly priceBySymbol: Readonly<Record<string, number>>;

  constructor(
    throttler: PreTradeOrderChecker,
    options: PreTradeThrottleRiskModelOptions = {},
  ) {
    this.throttler = throttler;
    this.defaultPrice = options.defaultPrice ?? 0.5;
    this.priceBySymbol = options.priceBySymbol ?? {};
  }

  manageRisk(targets: readonly PortfolioTarget[], context: RiskContext): PortfolioTarget[] {
    let runningExposureUsdc = 0;
    const runningQtyBySymbol = new Map<string, number>();
    for (const [symbol, pos] of Object.entries(context.positions)) {
      const px = this.priceBySymbol[symbol] ?? this.defaultPrice;
      runningExposureUsdc += Math.abs(pos.quantity) * px;
      runningQtyBySymbol.set(symbol, pos.quantity);
    }

    return targets.map((target) => {
      const currentQty = runningQtyBySymbol.get(target.symbol) ?? 0;
      if (target.targetType !== 'QUANTITY') {
        const tagSuffix = 'risk:pre-trade-throttled:UNSUPPORTED_TARGET_TYPE';
        return {
          ...target,
          targetType: 'QUANTITY',
          quantity: currentQty,
          tag: target.tag ? `${target.tag}|${tagSuffix}` : tagSuffix,
        };
      }

      const deltaQty = target.quantity - currentQty;
      if (deltaQty === 0) return target;

      const price = this.priceBySymbol[target.symbol] ?? this.defaultPrice;
      const isReducing = currentQty !== 0 && target.quantity * currentQty >= 0 && Math.abs(target.quantity) < Math.abs(currentQty);
      const check = this.throttler.checkOrder({
        price,
        size: Math.abs(deltaQty),
        nowMs: context.nowMs,
        currentExposureUsdc: runningExposureUsdc,
        isReducing,
      });

      if (!check.allowed) {
        const tagSuffix = `risk:pre-trade-throttled:${check.reason ?? 'UNKNOWN'}`;
        return {
          ...target,
          quantity: currentQty,
          tag: target.tag ? `${target.tag}|${tagSuffix}` : tagSuffix,
        };
      }

      const nextExposureDelta = (Math.abs(target.quantity) - Math.abs(currentQty)) * price;
      runningExposureUsdc = Math.max(0, runningExposureUsdc + nextExposureDelta);
      runningQtyBySymbol.set(target.symbol, target.quantity);
      return target;
    });
  }
}
