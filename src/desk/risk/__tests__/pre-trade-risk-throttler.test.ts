import { describe, expect, it } from 'vitest';
import { PreTradeRiskThrottler } from '../pre-trade-risk-throttler';
import {
  CompositeRiskManagementPipeline,
  PreTradeThrottleRiskModel,
  createPercentTarget,
  createQuantityTarget,
} from '../../../shared/portfolio-targets';

describe('PreTradeRiskThrottler', () => {
  const createThrottler = () =>
    new PreTradeRiskThrottler({
      maxOrdersPerWindow: 2,
      windowMs: 1000,
      maxOrderNotionalUsdc: 100,
      maxTotalExposureUsdc: 200,
    });

  it('enforces sliding-window rate limits and expires old timestamps deterministically', () => {
    const throttler = createThrottler();

    expect(throttler.checkOrder({ price: 0.5, size: 20, nowMs: 1000, currentExposureUsdc: 0 })).toEqual({ allowed: true });
    expect(throttler.checkOrder({ price: 0.5, size: 20, nowMs: 1200, currentExposureUsdc: 10 })).toEqual({ allowed: true });

    const blocked = throttler.checkOrder({ price: 0.5, size: 20, nowMs: 1500, currentExposureUsdc: 20 });
    expect(blocked).toEqual({ allowed: false, reason: 'RATE_LIMIT_EXCEEDED' });

    // At t=2000, order at t=1000 has expired (2000 - 1000 >= 1000)
    expect(throttler.checkOrder({ price: 0.5, size: 20, nowMs: 2000, currentExposureUsdc: 20 })).toEqual({ allowed: true });
    expect(throttler.getWindowOrderCount(2000)).toBe(2);
  });

  it('blocks all orders in HALTED state and allows only reducing orders in REDUCING state', () => {
    const throttler = createThrottler();
    throttler.setState('HALTED');
    expect(throttler.getState()).toBe('HALTED');
    expect(
      throttler.checkOrder({ price: 0.5, size: 10, nowMs: 100, currentExposureUsdc: 50, isReducing: true }),
    ).toEqual({ allowed: false, reason: 'TRADING_HALTED' });

    throttler.setState('REDUCING');
    expect(
      throttler.checkOrder({ price: 0.5, size: 10, nowMs: 200, currentExposureUsdc: 50, isReducing: false }),
    ).toEqual({ allowed: false, reason: 'REDUCING_ONLY' });
    expect(
      throttler.checkOrder({ price: 0.5, size: 10, nowMs: 200, currentExposureUsdc: 50, isReducing: true }),
    ).toEqual({ allowed: true });
  });

  it('enforces per-order notional and total exposure caps while permitting reducing orders', () => {
    const throttler = createThrottler();

    // 0.5 * 220 = 110 > maxOrderNotionalUsdc (100)
    expect(
      throttler.checkOrder({ price: 0.5, size: 220, nowMs: 100, currentExposureUsdc: 0 }),
    ).toEqual({ allowed: false, reason: 'MAX_ORDER_NOTIONAL_EXCEEDED' });

    // 180 + 50 = 230 > maxTotalExposureUsdc (200)
    expect(
      throttler.checkOrder({ price: 0.5, size: 100, nowMs: 100, currentExposureUsdc: 180, isReducing: false }),
    ).toEqual({ allowed: false, reason: 'MAX_TOTAL_EXPOSURE_EXCEEDED' });

    // Reducing order is permitted even when current exposure is near/above cap
    expect(
      throttler.checkOrder({ price: 0.5, size: 100, nowMs: 100, currentExposureUsdc: 190, isReducing: true }),
    ).toEqual({ allowed: true });
  });

  it('fails closed on invalid prices, sizes, exposures, and backwards timestamps', () => {
    const throttler = createThrottler();

    expect(throttler.checkOrder({ price: 0, size: 10, nowMs: 100, currentExposureUsdc: 0 })).toEqual({
      allowed: false,
      reason: 'INVALID_PRICE',
    });
    expect(throttler.checkOrder({ price: 1, size: 10, nowMs: 100, currentExposureUsdc: 0 })).toEqual({
      allowed: false,
      reason: 'BINARY_PRICE_OUT_OF_RANGE',
    });
    expect(throttler.checkOrder({ price: 0.5, size: -5, nowMs: 100, currentExposureUsdc: 0 })).toEqual({
      allowed: false,
      reason: 'INVALID_SIZE',
    });
    expect(throttler.checkOrder({ price: 0.5, size: 10, nowMs: 100, currentExposureUsdc: -1 })).toEqual({
      allowed: false,
      reason: 'INVALID_EXPOSURE',
    });
    expect(throttler.checkOrder({ price: 0.5, size: 10, nowMs: 200, currentExposureUsdc: 0 })).toEqual({ allowed: true });
    expect(throttler.checkOrder({ price: 0.5, size: 10, nowMs: 150, currentExposureUsdc: 0 })).toEqual({
      allowed: false,
      reason: 'INVALID_TIMESTAMP',
    });
  });

  it('integrates with CompositeRiskManagementPipeline via PreTradeThrottleRiskModel', () => {
    const throttler = new PreTradeRiskThrottler({
      maxOrdersPerWindow: 1,
      windowMs: 1000,
      maxOrderNotionalUsdc: 100,
      maxTotalExposureUsdc: 500,
    });
    const pipeline = new CompositeRiskManagementPipeline([
      new PreTradeThrottleRiskModel(throttler, { priceBySymbol: { YES_A: 0.5, YES_B: 0.5 } }),
    ]);

    const targets = [
      createQuantityTarget('YES_A', 40),
      createQuantityTarget('YES_B', 40),
    ];

    const result = pipeline.run(targets, {
      nowMs: 1000,
      positions: {
        YES_A: { quantity: 0, unrealizedPnlPct: 0 },
        YES_B: { quantity: 10, unrealizedPnlPct: 0 },
      },
    });

    expect(result.targets[0]?.quantity).toBe(40);
    expect(result.targets[1]?.quantity).toBe(10); // reverted to current held qty due to rate limit
    expect(result.targets[1]?.tag).toContain('risk:pre-trade-throttled:RATE_LIMIT_EXCEEDED');
    expect(result.auditTrail).toEqual([
      { model: 'PreTradeThrottleRiskModel', mutatedSymbols: ['YES_B'] },
    ]);
  });

  it('rejects position flips (+10 -> -5) in REDUCING state and fails closed on PERCENT targets', () => {
    const throttler = new PreTradeRiskThrottler({
      maxOrdersPerWindow: 10,
      windowMs: 1000,
      maxOrderNotionalUsdc: 1000,
      maxTotalExposureUsdc: 5000,
    });
    throttler.setState('REDUCING');
    const pipeline = new CompositeRiskManagementPipeline([
      new PreTradeThrottleRiskModel(throttler, { priceBySymbol: { YES_A: 0.5, YES_B: 0.5 } }),
    ]);

    const flipResult = pipeline.run([createQuantityTarget('YES_A', -5)], {
      nowMs: 1000,
      positions: { YES_A: { quantity: 10, unrealizedPnlPct: 0 } },
    });
    expect(flipResult.targets[0]?.quantity).toBe(10);
    expect(flipResult.targets[0]?.tag).toContain('risk:pre-trade-throttled:REDUCING_ONLY');

    const percentResult = pipeline.run([createPercentTarget('YES_B', 0.25)], {
      nowMs: 1001,
      positions: { YES_B: { quantity: 10, unrealizedPnlPct: 0 } },
    });
    expect(percentResult.targets[0]?.targetType).toBe('QUANTITY');
    expect(percentResult.targets[0]?.quantity).toBe(10);
    expect(percentResult.targets[0]?.tag).toContain('risk:pre-trade-throttled:UNSUPPORTED_TARGET_TYPE');
  });

  it('tracks running quantity per symbol across multiple targets in the same batch', () => {
    const throttler = new PreTradeRiskThrottler({
      maxOrdersPerWindow: 1,
      windowMs: 1000,
      maxOrderNotionalUsdc: 100,
      maxTotalExposureUsdc: 500,
    });
    const pipeline = new CompositeRiskManagementPipeline([
      new PreTradeThrottleRiskModel(throttler, { priceBySymbol: { YES_A: 0.5 } }),
    ]);

    const result = pipeline.run(
      [createQuantityTarget('YES_A', 20), createQuantityTarget('YES_A', 50)],
      {
        nowMs: 1000,
        positions: { YES_A: { quantity: 0, unrealizedPnlPct: 0 } },
      },
    );

    expect(result.targets[0]?.quantity).toBe(20);
    expect(result.targets[1]?.quantity).toBe(20);
    expect(result.targets[1]?.tag).toContain('risk:pre-trade-throttled:RATE_LIMIT_EXCEEDED');
  });
});
