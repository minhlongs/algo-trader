import { describe, expect, it } from 'vitest';
import {
  ExperienceLibrary,
  InMemoryExperienceStore,
  evaluateTradesEmpirically,
  type BinaryInsightObservation,
} from '../../../../src/desk/harness';
import { runDriftHarnessOptimization } from '../../../../src/desk/wiring/qwen-drift-harness-optimizer';
import type { ClosedTrade, EquityPoint } from '../../../../src/shared/analytics';
import type { QualityMetrics } from '../../../../src/desk/wiring/qwen-signals-helpers';

function sampleTrade(netPnl: number, fees: number, idx: number): ClosedTrade {
  return {
    symbol: 'POLY-BTC-100K',
    direction: 'LONG',
    entryTimeMs: 1_700_000_000_000 + idx * 3_600_000,
    exitTimeMs: 1_700_000_000_000 + idx * 3_600_000 + 900_000,
    durationMs: 900_000,
    entryPrice: 0.5,
    exitPrice: netPnl > 0 ? 0.6 : 0.4,
    quantity: 100,
    grossPnl: netPnl + fees,
    fees,
    netPnl,
    mae: netPnl < 0 ? netPnl : -0.5,
    mfe: netPnl > 0 ? netPnl : 0.5,
    endTradeDrawdown: netPnl < 0 ? netPnl - 0.5 : 0,
    isWin: netPnl > 0,
  };
}

describe('Empirical Evaluator & Qwen Drift Harness Optimizer (PR 3/3)', () => {
  it('combines TradeStatistics, PortfolioStatistics, and BinaryMarketBrierClvScorer', () => {
    const trades = [
      sampleTrade(15, 0.2, 0),
      sampleTrade(18, 0.2, 1),
      sampleTrade(-3, 0.2, 2),
      sampleTrade(20, 0.2, 3),
    ];
    const equityCurve: EquityPoint[] = [
      { timestamp: 1_700_000_000_000, equity: 1000 },
      { timestamp: 1_700_086_400_000, equity: 1015 },
      { timestamp: 1_700_172_800_000, equity: 1033 },
      { timestamp: 1_700_259_200_000, equity: 1030 },
      { timestamp: 1_700_345_600_000, equity: 1050 },
    ];
    const binaryInsights: BinaryInsightObservation[] = [
      {
        insight: {
          id: 'ins-1',
          symbol: 'POLY-BTC-100K',
          direction: 'UP',
          type: 'PRICE',
          generatedTimeMs: 1_700_000_000_000,
          closeTimeMs: 1_700_086_400_000,
          periodMs: 86_400_000,
          referenceValue: 0.55,
          confidence: 0.8,
          sourceModel: 'qwen-m1max',
          score: {
            direction: 0,
            magnitude: 0,
            brierScore: null,
            clvBps: null,
            isFinalScore: true,
            updatedTimeMs: 1_700_000_000_000,
          },
        },
        closePrice: 1.0,
        nowMs: 1_700_086_400_000,
      },
    ];

    const metrics = evaluateTradesEmpirically({ trades, equityCurve, binaryInsights });
    expect(metrics.sampleCount).toBe(4);
    expect(metrics.winRate).toBe(0.75);
    expect(metrics.brierScore).toBeCloseTo(0.04, 4);
    expect(metrics.clv).toBeCloseTo(4500, 1);
    expect(metrics.empiricalScore).toBeGreaterThan(metrics.sharpe!);
  });

  it('runs budget-bounded INV/DOM drift optimization and distills experience into ExperienceLibrary', async () => {
    const library = new ExperienceLibrary(new InMemoryExperienceStore());
    const driftMetrics: QualityMetrics = {
      signalCount: 40,
      closedTradeCount: 25,
      winRate: 0.36,
      sharpe: 0.15,
      windowStartMs: 1_700_000_000_000,
      windowEndMs: 1_700_604_800_000,
    };

    // High-fee losing trades filtered out by tighter maxSlippagePct in INV/COMPOSE candidates
    const trades = [
      sampleTrade(-25, 0.7, 0), // 1.4% fee ratio -> included in base (1.5%), excluded by INV (1.3%)
      sampleTrade(-20, 0.7, 1),
      sampleTrade(18, 0.1, 2),  // 0.2% fee ratio -> kept in all candidates
      sampleTrade(22, 0.1, 3),
      sampleTrade(16, 0.1, 4),
    ];

    const report = await runDriftHarnessOptimization({
      source: 'qwen-btc-poly',
      metrics: driftMetrics,
      triggerReasons: ['win_rate_below_threshold', 'sharpe_below_threshold'],
      trades,
      experienceLibrary: library,
      k: 1,
      mode: 'parallel',
      asOfTimestampMs: 1_700_604_800_000,
    });

    expect(report.domain).toBe('polymarket:crypto');
    expect(report.ledgerSummary.rolloutCount).toBe(4);
    expect(report.ledgerSummary.sessionCount).toBe(3);
    expect(report.improvedOverBase).toBe(true);
    expect(report.distilledExperienceId).toBeDefined();
    expect(library.listAll()).toHaveLength(1);
  });

  it('guards NaN trades, clamps negative-equity drawdown to [0, 1], skips NaN closePrice, and rejects 100%-filtered drift candidates', async () => {
    const dirtyTrades = [
      sampleTrade(Number.NaN, 0.1, 0),
      sampleTrade(-1500, 0.1, 1), // exceeds synthetic 1000 equity -> drawdown must clamp at 1.0
      sampleTrade(100, 0.1, 2),
    ];
    const metrics = evaluateTradesEmpirically({
      trades: dirtyTrades,
      binaryInsights: [
        {
          insight: {
            id: 'ins-nan',
            symbol: 'POLY-BTC-100K',
            direction: 'UP',
            type: 'PRICE',
            generatedTimeMs: 1_700_000_000_000,
            closeTimeMs: 1_700_086_400_000,
            periodMs: 86_400_000,
            referenceValue: 0.5,
            confidence: 0.7,
            sourceModel: 'qwen-m1max',
            score: {
              direction: 0,
              magnitude: 0,
              brierScore: null,
              clvBps: null,
              isFinalScore: true,
              updatedTimeMs: 1_700_000_000_000,
            },
          },
          closePrice: Number.NaN,
          nowMs: 1_700_086_400_000,
        },
      ],
    });
    expect(metrics.sampleCount).toBe(2);
    expect(metrics.maxDrawdown).toBeLessThanOrEqual(1);
    expect(metrics.maxDrawdown).toBeGreaterThanOrEqual(0);
    expect(metrics.brierScore).toBeUndefined();
    expect(Number.isFinite(metrics.empiricalScore)).toBe(true);

    // When all trades exceed candidate maxSlippagePct, degenerate candidates are dropped and base wins
    const allHighFeeTrades = [sampleTrade(10, 2.0, 0), sampleTrade(12, 2.0, 1)]; // 4% fee ratio > 1.5%
    const report = await runDriftHarnessOptimization({
      source: 'qwen-btc-poly',
      metrics: {
        signalCount: 30,
        closedTradeCount: 2,
        winRate: 0.4,
        sharpe: 0.1,
        windowStartMs: 1_700_000_000_000,
        windowEndMs: 1_700_604_800_000,
      },
      triggerReasons: ['win_rate_below_threshold'],
      trades: allHighFeeTrades,
      experienceLibrary: new ExperienceLibrary(new InMemoryExperienceStore()),
      k: 1,
      mode: 'parallel',
      asOfTimestampMs: 1_700_604_800_000,
    });
    expect(report.selectionMethod).toBe('fallback-base');
    expect(report.improvedOverBase).toBe(false);
  });

  it('fails closed without polluting ExperienceLibrary when no empirical trades or insights are provided', async () => {
    const library = new ExperienceLibrary(new InMemoryExperienceStore());
    const report = await runDriftHarnessOptimization({
      source: 'qwen-btc-poly',
      metrics: {
        signalCount: 40,
        closedTradeCount: 25,
        winRate: 0.35,
        sharpe: 0.1,
        windowStartMs: 1_700_000_000_000,
        windowEndMs: 1_700_604_800_000,
      },
      triggerReasons: ['win_rate_below_threshold'],
      trades: [],
      experienceLibrary: library,
    });

    expect(report.improvedOverBase).toBe(false);
    expect(report.selectionMethod).toBe('fallback-base');
    expect(report.distilledExperienceId).toBeUndefined();
    expect(report.ledgerSummary.rolloutCount).toBe(0);
    expect(library.listAll()).toHaveLength(0);
  });
});
