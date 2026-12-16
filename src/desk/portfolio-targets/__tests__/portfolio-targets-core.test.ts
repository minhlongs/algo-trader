import { describe, expect, it } from 'vitest';
import {
  CompositeRiskManagementPipeline,
  MaxDrawdownPerSecurityRiskModel,
  MaxSectorExposureRiskModel,
  PortfolioTargetCollection,
  TrailingStopRiskModel,
  createPercentTarget,
  createQuantityTarget,
  type RiskContext,
} from '../index';

describe('PortfolioTargetCollection', () => {
  it('deduplicates targets by symbol and keeps the latest value', () => {
    const col = new PortfolioTargetCollection();
    col.add(createPercentTarget('BTC-USD', 0.25, { sector: 'crypto' }));
    col.add(createPercentTarget('BTC-USD', 0.5, { sector: 'crypto', tag: 'updated' }));

    expect(col.size).toBe(1);
    expect(col.get('BTC-USD')).toMatchObject({
      symbol: 'BTC-USD',
      quantity: 0.5,
      targetType: 'PERCENT',
      tag: 'updated',
    });
  });

  it('prunes expired targets based on nowMs', () => {
    const col = new PortfolioTargetCollection();
    col.addAll([
      createQuantityTarget('ETH-USD', 2, { expiresAtMs: 1_000 }),
      createQuantityTarget('SOL-USD', 10, { expiresAtMs: 2_000 }),
      createQuantityTarget('BTC-USD', 1),
    ]);

    const pruned = col.pruneExpired(1_500);
    expect(pruned).toEqual(['ETH-USD']);
    expect(col.values().map((t) => t.symbol)).toEqual(['SOL-USD', 'BTC-USD']);
  });

  it('rejects non-finite quantities and empty symbols', () => {
    const col = new PortfolioTargetCollection();
    expect(() => createPercentTarget('BTC-USD', Number.NaN)).toThrow();
    expect(() => createQuantityTarget('BTC-USD', Number.POSITIVE_INFINITY)).toThrow();
    expect(() => createPercentTarget('   ', 0.1)).toThrow();
    expect(() =>
      col.add({ symbol: 'BTC-USD', quantity: Number.NEGATIVE_INFINITY, targetType: 'PERCENT' }),
    ).toThrow();
  });
});

describe('RiskManagementModels & CompositeRiskManagementPipeline', () => {
  it('liquidates positions breaching MaxDrawdownPerSecurityRiskModel', () => {
    const model = new MaxDrawdownPerSecurityRiskModel(0.05);
    const context: RiskContext = {
      nowMs: 1_000,
      positions: {
        'BTC-USD': { quantity: 1, unrealizedPnlPct: -0.06, sector: 'crypto' },
        'ETH-USD': { quantity: 2, unrealizedPnlPct: -0.02, sector: 'crypto' },
      },
    };

    const result = model.manageRisk([createPercentTarget('ETH-USD', 0.3)], context);
    expect(result.find((t) => t.symbol === 'BTC-USD')).toMatchObject({
      symbol: 'BTC-USD',
      quantity: 0,
      tag: 'risk:max-drawdown',
    });
    expect(result.find((t) => t.symbol === 'ETH-USD')).toMatchObject({
      symbol: 'ETH-USD',
      quantity: 0.3,
    });
  });

  it('liquidates positions breaching TrailingStopRiskModel only when peak > 0', () => {
    const model = new TrailingStopRiskModel(0.04);
    const context: RiskContext = {
      nowMs: 1_000,
      positions: {
        'SOL-USD': { quantity: 5, unrealizedPnlPct: 0.05, peakUnrealizedPnlPct: 0.1 },
        'DOGE-USD': { quantity: 100, unrealizedPnlPct: -0.05, peakUnrealizedPnlPct: 0 },
      },
    };

    const result = model.manageRisk([], context);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ symbol: 'SOL-USD', quantity: 0, tag: 'risk:trailing-stop' });
  });

  it('scales down PERCENT targets proportionally in MaxSectorExposureRiskModel', () => {
    const model = new MaxSectorExposureRiskModel(0.5);
    const targets = [
      createPercentTarget('BTC-USD', 0.6, { sector: 'crypto' }),
      createPercentTarget('ETH-USD', -0.4, { sector: 'crypto' }),
      createPercentTarget('SPY', 0.3, { sector: 'equity' }),
    ];

    const result = model.manageRisk(targets, { nowMs: 1_000, positions: {} });
    expect(result.find((t) => t.symbol === 'BTC-USD')?.quantity).toBeCloseTo(0.3, 6);
    expect(result.find((t) => t.symbol === 'ETH-USD')?.quantity).toBeCloseTo(-0.2, 6);
    expect(result.find((t) => t.symbol === 'SPY')?.quantity).toBeCloseTo(0.3, 6);
  });

  it('chains models sequentially in CompositeRiskManagementPipeline and records auditTrail', () => {
    const pipeline = new CompositeRiskManagementPipeline([
      new MaxDrawdownPerSecurityRiskModel(0.05),
      new TrailingStopRiskModel(0.04),
      new MaxSectorExposureRiskModel(0.4),
    ]);

    const context: RiskContext = {
      nowMs: 2_000,
      positions: {
        'BTC-USD': { quantity: 1, unrealizedPnlPct: -0.08, sector: 'crypto' },
        'SOL-USD': { quantity: 2, unrealizedPnlPct: 0.02, peakUnrealizedPnlPct: 0.08, sector: 'crypto' },
      },
    };

    const { targets, auditTrail } = pipeline.run(
      [
        createPercentTarget('ETH-USD', 0.3, { sector: 'crypto' }),
        createPercentTarget('AVAX-USD', 0.3, { sector: 'crypto' }),
      ],
      context,
    );

    expect(auditTrail).toEqual([
      { model: 'MaxDrawdownPerSecurityRiskModel', mutatedSymbols: ['BTC-USD'] },
      { model: 'TrailingStopRiskModel', mutatedSymbols: ['SOL-USD'] },
      { model: 'MaxSectorExposureRiskModel', mutatedSymbols: ['ETH-USD', 'AVAX-USD'] },
    ]);
    expect(targets.find((t) => t.symbol === 'ETH-USD')?.quantity).toBeCloseTo(0.2, 6);
    expect(targets.find((t) => t.symbol === 'AVAX-USD')?.quantity).toBeCloseTo(0.2, 6);
  });
});
