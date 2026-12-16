/**
 * Backtest Tearsheet Adapter
 *
 * Adapts BacktestTrade[] + equityCurve into a multi-format TearsheetReport
 * (JSON / Markdown / HTML) using the shared Lean-inspired analytics engine.
 */

import type { BacktestTrade } from './types';
import { deflatedSharpeRatio } from './deflated-sharpe';
import {
  TradeBuilder,
  buildPortfolioStatistics,
  buildTradeStatistics,
  buildTearsheetReport,
  computeDrawdownMetrics,
  type PortfolioStatisticsOptions,
  type TearsheetReport,
} from '../analytics';

/**
 * Additive tearsheet helper adapting BacktestTrade[] + equityCurve into a
 * multi-format TearsheetReport (JSON / Markdown / HTML).
 */
export function computeBacktestTearsheet(
  trades: BacktestTrade[],
  equityCurve: Array<{ timestamp: string; equity: number }>,
  options: { title?: string; portfolio?: PortfolioStatisticsOptions } = {},
): TearsheetReport {
  const builder = new TradeBuilder('FIFO');
  for (const t of trades) {
    builder.processFill({
      symbol: t.tokenId,
      side: t.side,
      quantity: t.size,
      price: t.price,
      fee: t.venueCostUsd ?? 0,
      timestampMs: Date.parse(t.timestamp) || 0,
    });
  }
  const closedTrades = builder.getClosedTrades();
  const tradeStats = buildTradeStatistics(closedTrades);
  const drawdown = computeDrawdownMetrics(equityCurve);
  const portfolio = buildPortfolioStatistics(equityCurve, closedTrades, {
    deflatedSharpeFn: deflatedSharpeRatio,
    ...options.portfolio,
  });

  return buildTearsheetReport({
    title: options.title ?? 'Backtest Tearsheet',
    portfolio,
    trades: tradeStats,
    drawdown,
  });
}
