/**
 * SQLite Paper Store Types & Interfaces
 *
 * Type definitions for trade records, rows, stats, and scorecard shapes.
 */

/** Trade shape accepted by record() — field names mirror paper_trades_v3 columns. */
export interface PaperTradeRecordInput {
  id: string;
  marketId: string;
  side: 'YES' | 'NO';
  sizeUsd: number;
  entryPrice: number;
  strategy: string;
  source: string;
  confidence: number;
  /** Estimated YES probability (0..1) at entry for Brier score tracking */
  estProb?: number | null;
  /** Concise entry thesis / catalyst + risk note */
  thesis?: string | null;
  /** Correlation bucket slug (e.g. 'btc', 'central-banks', 'us-fiscal') */
  theme?: string | null;
  /** Dynamic taker fee decimal paid at entry */
  takerFee?: number | null;
  /** Orderbook VWAP slippage vs bestAsk in basis points */
  slippageBps?: number | null;
  /** Execution venue (default: 'polymarket') */
  venue?: string;
  /** 'active' counts toward $1000 paper bankroll; 'shadow' is $0-risk hypothesis testing */
  mode?: 'active' | 'shadow';
  /** Epoch ms; defaults to now */
  createdAt?: number;
}

/** Full row as stored, including resolution fields (null while open). */
export interface PaperTradeRow {
  id: string;
  market_id: string;
  side: 'YES' | 'NO';
  size_usd: number;
  entry_price: number;
  exit_price: number | null;
  pnl: number | null;
  strategy: string;
  source: string;
  confidence: number;
  status: 'open' | 'closed';
  created_at: number;
  closed_at: number | null;
  resolution_source: string | null;
  resolved_outcome: string | null;
  est_prob: number | null;
  thesis: string | null;
  theme: string | null;
  taker_fee: number | null;
  slippage_bps: number | null;
  venue: string;
  mode: 'active' | 'shadow';
  mtm_price: number | null;
  mtm_pnl: number | null;
  clv_bps: number | null;
  mtm_updated_at: number | null;
  exit_reason: string | null;
}

export interface StrategyArmRow {
  name: string;
  status: 'active' | 'pruned';
  kelly_multiplier: number;
  alpha: number;
  beta: number;
  generation: number;
  rule_directive: string;
  prune_reason: string | null;
  updated_at: number;
}

export interface FairValueRow {
  condition_id: string;
  question: string;
  yes_token_id: string;
  no_token_id: string;
  fair_prob_yes: number;
  confidence: number;
  strategy_arm: string;
  theme: string;
  thesis: string;
  calibrated_mid: number;
  updated_at: number;
  expires_at: number;
}

/** Resolution payload written by markResolved(). */
export interface PaperTradeResolution {
  exitPrice: number;
  pnl: number;
  outcome: 'YES' | 'NO';
  /** Where the outcome came from, e.g. 'clob-api' or 'fixture' */
  resolutionSource: string;
  /** Epoch ms when resolution was applied */
  resolvedAt: number;
}

export interface PaperStoreStats {
  total: number;
  open: number;
  closed: number;
  wins: number;
  losses: number;
  totalPnl: number;
  winRate: number;
  bySource: Record<string, { trades: number; closed: number; pnl: number }>;
}

export interface CalibrationBucket {
  label: string;
  count: number;
  avgPredictedYes: number;
  actualYesRate: number;
  /** avgPredictedYes - actualYesRate (positive = overpredicting YES) */
  gap: number;
}

export interface ThemeExposure {
  count: number;
  exposureUsd: number;
}

export interface PaperScorecard {
  total: number;
  open: number;
  closed: number;
  wins: number;
  losses: number;
  winRate: number;
  scoredCount: number;
  brierScore: number | null;
  buckets: CalibrationBucket[];
  openByTheme: Record<string, ThemeExposure>;
  saturatedThemes: string[];
  totalOpenExposureUsd: number;
  dailyRealizedPnl: number;
  totalRealizedPnl: number;
}

export interface ListOptions {
  status?: 'open' | 'closed';
  source?: string;
  strategy?: string;
  /** Filter by trade mode: 'active' (default), 'shadow', or 'all' */
  mode?: 'active' | 'shadow' | 'all';
  limit?: number;
  /** Rows to skip (pagination); defaults to 0 */
  offset?: number;
}