export { BacktestRunner } from './backtest-runner';
export { BinaryL2MatchEngine } from './binary-l2-match-engine';
export type {
  BinaryOrderRequest,
  FeeMode,
  FillResult,
  L2BookSnapshot,
  L2Level,
  LiquiditySide,
  MatchEngineConfig,
  OrderSide,
  OrderSubmissionResult,
  OrderType,
  RestingOrder,
} from './binary-l2-match-types';
export { GammaHistoricalProvider } from './gamma-historical-provider';
export { computeMetrics, computeMaxDrawdown, computeSharpeRatio, computeProfitFactor } from './metrics-calculator';
export type {
  BacktestConfig,
  BacktestResult,
  BacktestTrade,
  MetricsReport,
  HistoricalSnapshot,
  HistoricalMarketData,
} from './types';
