/**
 * Lean-Inspired Analytics & Tearsheet Engine — Barrel Exports
 */

export {
  TradeBuilder,
  type MatchingMethod,
  type TradeSide,
  type TradeDirection,
  type TradeFill,
  type ClosedTrade,
  type OpenLot,
} from './trade-builder';

export {
  computeDrawdownMetrics,
  toTimestampMs,
  type EquityPoint,
  type UnderwaterPoint,
  type DrawdownMetrics,
} from './drawdown-metrics';

export {
  buildTradeStatistics,
  buildPortfolioStatistics,
  type TradeStatistics,
  type PortfolioStatistics,
  type PortfolioStatisticsOptions,
  type RollingSharpePoint,
} from './statistics-builder';

export {
  escapeHtml,
  SummaryMetricsElement,
  TradeForensicsElement,
  DrawdownElement,
  MonthlyReturnsElement,
  buildTearsheetReport,
  type ReportElement,
  type TearsheetInput,
  type TearsheetReport,
} from './tearsheet-report';
