import { describe, it, expect } from 'vitest';
import {
  computeDrawdownMetrics,
  buildTradeStatistics,
  buildPortfolioStatistics,
  buildTearsheetReport,
  type ClosedTrade,
} from '../index';
import { computeBacktestTearsheet } from '../../backtesting/metrics-calculator';
import { formatTradeForensicsBlock } from '../../paper-recorder/poly-profit-proof-format';

function makeTrade(netPnl: number, mae = -5, mfe = 15, fees = 1): ClosedTrade {
  return {
    symbol: 'TOK',
    direction: 'LONG',
    entryTimeMs: 1_000,
    exitTimeMs: 61_000,
    durationMs: 60_000,
    entryPrice: 100,
    exitPrice: 100 + netPnl,
    quantity: 1,
    grossPnl: netPnl + fees,
    fees,
    netPnl,
    mae,
    mfe,
    endTradeDrawdown: Math.min(0, netPnl - mfe),
    isWin: netPnl > 0,
  };
}

describe('DrawdownMetrics', () => {
  it('computes recovered drawdown metrics and recovery days', () => {
    const curve = [
      { timestamp: '2026-01-01T00:00:00Z', equity: 100 },
      { timestamp: '2026-01-02T00:00:00Z', equity: 80 },
      { timestamp: '2026-01-03T00:00:00Z', equity: 90 },
      { timestamp: '2026-01-04T00:00:00Z', equity: 110 },
    ];
    const dd = computeDrawdownMetrics(curve);
    expect(dd.maxDrawdown).toBeCloseTo(0.2, 8);
    expect(dd.maxDrawdownPeakIndex).toBe(0);
    expect(dd.maxDrawdownTroughIndex).toBe(1);
    expect(dd.maxDrawdownRecoveryDays).toBeCloseTo(3, 8);
    expect(dd.longestDrawdownDays).toBeCloseTo(3, 8);
    expect(dd.returnOverMaxDrawdown).toBeCloseTo(0.5, 8);
  });

  it('returns null recovery days for unrecovered drawdown', () => {
    const curve = [
      { timestamp: '2026-01-01T00:00:00Z', equity: 100 },
      { timestamp: '2026-01-05T00:00:00Z', equity: 75 },
      { timestamp: '2026-01-10T00:00:00Z', equity: 85 },
    ];
    const dd = computeDrawdownMetrics(curve);
    expect(dd.maxDrawdown).toBeCloseTo(0.25, 8);
    expect(dd.maxDrawdownRecoveryDays).toBeNull();
    expect(dd.longestDrawdownDays).toBeCloseTo(9, 8);
  });
});

describe('StatisticsBuilder & TearsheetReport', () => {
  it('computes trade statistics including streaks, expectancy, and MAE/MFE', () => {
    const trades = [
      makeTrade(20, -4, 25),
      makeTrade(10, -2, 12),
      makeTrade(-15, -18, 2),
      makeTrade(-5, -8, 1),
      makeTrade(-10, -12, 0),
      makeTrade(30, -1, 35),
    ];
    const stats = buildTradeStatistics(trades);
    expect(stats.totalTrades).toBe(6);
    expect(stats.winningTrades).toBe(3);
    expect(stats.losingTrades).toBe(3);
    expect(stats.winRate).toBeCloseTo(0.5, 8);
    expect(stats.netProfit).toBeCloseTo(30, 8);
    expect(stats.profitFactor).toBeCloseTo(2.0, 8);
    expect(stats.expectancy).toBeCloseTo(5, 8);
    expect(stats.maxConsecutiveWins).toBe(2);
    expect(stats.maxConsecutiveLosses).toBe(3);
    expect(stats.avgMae).toBeLessThan(0);
    expect(stats.avgMfe).toBeGreaterThan(0);
  });

  it('computes portfolio statistics with monthly returns, rolling Sharpe, and DSR delegation', () => {
    const curve = Array.from({ length: 40 }, (_, i) => {
      const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString();
      const equity = 1000 + i * 12 + (i % 3 === 0 ? -5 : 4);
      return { timestamp: date, equity };
    });

    const portfolio = buildPortfolioStatistics(curve, [], {
      periodsPerYear: 252,
      rollingWindow: 10,
      nTrials: 5,
    });

    expect(portfolio.totalReturn).toBeGreaterThan(0.3);
    expect(portfolio.sharpeRatio).toBeGreaterThan(0);
    expect(portfolio.rollingSharpe.length).toBeGreaterThan(20);
    expect(Object.keys(portfolio.monthlyReturns)).toEqual(['2026-01', '2026-02']);
    expect(portfolio.deflatedSharpePValue).not.toBeNull();
    expect(portfolio.deflatedSharpePValue!).toBeGreaterThanOrEqual(0);
    expect(portfolio.deflatedSharpePValue!).toBeLessThanOrEqual(1);
  });

  it('renders JSON, Markdown, and XSS-safe HTML tearsheets', () => {
    const curve = [
      { timestamp: '2026-01-01T00:00:00Z', equity: 1000 },
      { timestamp: '2026-01-02T00:00:00Z', equity: 1050 },
      { timestamp: '2026-01-03T00:00:00Z', equity: 1020 },
      { timestamp: '2026-01-04T00:00:00Z', equity: 1100 },
    ];
    const trades = [makeTrade(50), makeTrade(-20)];
    const report = buildTearsheetReport({
      title: 'Strategy <script>alert("xss")</script>',
      generatedAt: '2026-01-05T00:00:00Z',
      portfolio: buildPortfolioStatistics(curve, trades),
      trades: buildTradeStatistics(trades),
      drawdown: computeDrawdownMetrics(curve),
    });

    expect(report.json.title).toContain('<script>');
    expect(report.markdown).toContain('## Summary Metrics');
    expect(report.markdown).toContain('## Trade Forensics');
    expect(report.html).not.toContain('<script>');
    expect(report.html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });

  it('integrates computeBacktestTearsheet and formatTradeForensicsBlock', () => {
    const btTrades = [
      { timestamp: '2026-01-01T00:00:00Z', tokenId: 'YES_1', side: 'BUY' as const, price: 0.4, size: 10, pnl: null },
      { timestamp: '2026-01-02T00:00:00Z', tokenId: 'YES_1', side: 'SELL' as const, price: 0.9, size: 10, pnl: 5, venueCostUsd: 0.1 },
    ];
    const curve = [
      { timestamp: '2026-01-01T00:00:00Z', equity: 100 },
      { timestamp: '2026-01-02T00:00:00Z', equity: 104.9 },
    ];
    const tearsheet = computeBacktestTearsheet(btTrades, curve, { title: 'BT Test' });
    expect(tearsheet.markdown).toContain('# BT Test');
    expect(tearsheet.html).toContain('Trade Forensics');

    const block = formatTradeForensicsBlock(buildTradeStatistics([makeTrade(10), makeTrade(-4)]));
    expect(block).toContain('Trade Forensics:');
    expect(block).toContain('MAE=');
    expect(block).toContain('MFE=');
  });
});
