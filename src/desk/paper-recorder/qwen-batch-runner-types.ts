/**
 * Qwen Batch Runner — public types & interfaces companion
 * (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts so the
 * barrel can re-export 100% of the public surface unchanged.
 */

import type {
  MarketResolutionFetcher,
  ResolutionReport,
} from './resolution-tracker';
import type { PaperScorecard, PaperStoreStats } from './sqlite-paper-store';

export interface NewsHeadline {
  title: string;
  pubDate: string;
  source: string;
}

export interface GammaBinaryMarket {
  conditionId: string;
  question: string;
  description: string;
  yesPrice: number;
  noPrice: number;
  volume24hr: number;
  liquidity: number;
  endDateIso: string | null;
  bestBid?: number | null;
  bestAsk?: number | null;
  spread?: number | null;
  oneHourPriceChange?: number | null;
  oneDayPriceChange?: number | null;
  oneWeekPriceChange?: number | null;
  yesTokenId?: string | null;
  noTokenId?: string | null;
  headlines?: NewsHeadline[];
}

export interface CalibrationVerdict {
  probability: number;
  confidence: number;
  reasoning: string;
}

export type EvaluationAction =
  | 'recorded'
  | 'dry-run-signal'
  | 'no-edge'
  | 'low-confidence'
  | 'llm-failed';

export interface MarketEvaluationItem {
  conditionId: string;
  question: string;
  yesPrice: number;
  estimatedProbability: number | null;
  confidence: number | null;
  edge: number | null;
  side: 'YES' | 'NO' | null;
  sizeUsd: number | null;
  action: EvaluationAction;
  reasoning: string;
}

export interface QwenBatchOptions {
  llmUrl?: string;
  llmModel?: string;
  maxMarkets?: number;
  deepK?: number;
  minVolume24h?: number;
  minLiquidity?: number;
  maxSpread?: number;
  minEdge?: number;
  minConfidence?: number;
  maxDaysToExpiry?: number;
  minMinutesToExpiry?: number;
  allowNonYesNoBinary?: boolean;
  maxOpenPositions?: number;
  bankrollUsd?: number;
  maxTradeUsd?: number;
  minTradeUsd?: number;
  source?: string;
  strategy?: string;
  dryRun?: boolean;
  enableNews?: boolean;
  now?: number;
  marketFetcher?: () => Promise<GammaBinaryMarket[]>;
  newsFetcher?: (market: GammaBinaryMarket) => Promise<NewsHeadline[]>;
  triageRunner?: (markets: GammaBinaryMarket[], deepK: number) => Promise<GammaBinaryMarket[]>;
  llmCalibrator?: (market: GammaBinaryMarket) => Promise<CalibrationVerdict | null>;
  resolutionFetcher?: MarketResolutionFetcher;
}

export interface QwenBatchCycleReport {
  timestamp: string;
  resolution: ResolutionReport;
  openBefore: number;
  openLimitReached: boolean;
  candidatesFetched: number;
  newsEnrichedCount: number;
  triagedCount: number;
  marketsEvaluated: number;
  recorded: number;
  signalsFound: number;
  items: MarketEvaluationItem[];
}

export type CryptoSpotSnapshot = Record<string, number>;

export interface MarketRadarCandidate extends GammaBinaryMarket {
  catalystScore: number;
  theme: string;
}

export interface MarketRadarOptions extends QwenBatchOptions {
  topK?: number;
  spotFetcher?: () => Promise<CryptoSpotSnapshot>;
}

export interface MarketRadarReport {
  timestamp: string;
  spotPrices: CryptoSpotSnapshot;
  resolution: ResolutionReport;
  stats: PaperStoreStats;
  scorecard: PaperScorecard;
  openCount: number;
  maxOpenPositions: number;
  candidatesFetched: number;
  newsEnrichedCount: number;
  candidates: MarketRadarCandidate[];
}