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

describe('TearsheetReport', () => {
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

  it('records tradeForensicsBasis in JSON, Markdown, and HTML when set to daily_bucket_proxy', () => {
    const curve = [
      { timestamp: '2026-01-01T00:00:00Z', equity: 1000 },
      { timestamp: '2026-01-02T00:00:00Z', equity: 1020 },
    ];
    const trades = [makeTrade(20)];
    const report = buildTearsheetReport({
      title: 'Subscriber Proxy Tearsheet',
      portfolio: buildPortfolioStatistics(curve, trades),
      trades: buildTradeStatistics(trades),
      drawdown: computeDrawdownMetrics(curve),
      tradeForensicsBasis: 'daily_bucket_proxy',
    });

    expect(report.json.tradeForensicsBasis).toBe('daily_bucket_proxy');
    expect(report.markdown).toContain('daily_bucket_proxy');
    expect(report.html).toContain('daily_bucket_proxy');
  });
});
