/**
 * Watch-sensor, streamer-options and session-handoff type contracts for the
 * PolyKit real-time streamer family. Extracted verbatim from
 * poly-realtime-streamer.ts (EVERGREEN-MOD-POLY-REALTIME-STREAMER). Pure types
 * only — no runtime exports, no side effects.
 */
import type {
  ClobMarketMeta,
  InspectMarketOptions,
  MarketInspectionReport,
} from './poly-desk-inspector';
import type { GammaBinaryMarket, NewsHeadline } from './qwen-batch-runner';
import type { MarketResolutionFetcher, ResolutionReport } from './resolution-tracker';
import type { PaperScorecard } from './sqlite-paper-store';
import type { StrategyLeaderboardEntry } from './strategy-tournament';
import type { RunDevilReviewOpts, RunDevilReviewResult } from './poly-devil-review';
import type { BatchBooksFetcher } from './poly-realtime-streamer-types';

export interface PolyStreamerOptions {
  llmUrl?: string;
  llmModel?: string;
  maxMarkets?: number;
  minEdge?: number;
  minConfidence?: number;
  fairTtlMin?: number;
  bankrollUsd?: number;
  maxOpenPositions?: number;
  runDurationMs?: number;
  disableNews?: boolean;
  disableBinanceWs?: boolean;
  silentLogs?: boolean;
  marketFetcher?: () => Promise<GammaBinaryMarket[]>;
  batchBooksFetcher?: BatchBooksFetcher;
  /** PM-LIVE-LINTER (wave 90): handoff file used for starvation-streak detection. */
  handoffPath?: string;
  /** Optional Bearer API key for local Metal `:8090` `/v1/chat/completions` auth (never logged). */
  llmApiKey?: string;
  /** When true, route all daemon entries through 0%-fee resting Maker Ambushes (never cross spread as Taker). */
  makerOnly?: boolean;
  /** When true, disable MTM stop-loss / thesis-broken early exits so binary positions hold to resolution or TP. */
  disableMtmStopLoss?: boolean;
  /** Strategy arms permitted to place active paper Maker Ambushes; all other arms stay shadow-only. */
  activeAnchorArms?: readonly string[];
  /** Optional atomic JSON heartbeat path updated every maintenance cycle for daemon liveness checks. */
  heartbeatFile?: string;
  /** Optional pause-flag path; when present, new entries are skipped while WS/MTM/resolve keep running. */
  pauseFile?: string;
  /** Optional injectable Devil's Advocate reviewer for deterministic testing (defaults to `runDevilReview`). */
  devilReviewer?: (opts: RunDevilReviewOpts) => Promise<RunDevilReviewResult>;
  /** Optional deterministic market shard index (0..shardTotal-1); falls back to POLYKIT_SHARD_INDEX. */
  shardIndex?: number;
  /** Optional total market shard count (>= 1); falls back to POLYKIT_SHARD_TOTAL. */
  shardTotal?: number;
  /** Max silence window (ms) before Binance WS watchdog forces terminate/reconnect (default 30_000). */
  binanceWatchdogMs?: number;
  /** Optional explicit runtime release version (e.g. QuantKit `VERSION`) stamped into daemon heartbeat. */
  runtimeVersion?: string;
}

export type WatchTriggerEvent =
  | 'BOT_EXECUTION'
  | 'ADVERSE_OPEN_POSITION'
  | 'WS_PRICE_SHOCK'
  | 'UNCALIBRATED_OR_NEWS_CATALYST'
  | 'WATCH_TIMEOUT';

export interface WatchBotExecution {
  kind: 'ENTRY' | 'EXIT';
  tradeId: string;
  mode: 'active' | 'shadow';
  strategy: string;
  side: 'YES' | 'NO';
  price: number;
  amountUsd: number;
  pnl?: number;
  question: string;
  trigger: string;
}

export interface WatchAdverseAlert {
  tradeId: string;
  conditionId: string;
  mode: 'active' | 'shadow';
  strategy: string;
  side: 'YES' | 'NO';
  entryPrice: number;
  liqPrice: number | null;
  mtmPnl: number | null;
  clvBps: number | null;
  question: string;
}

export interface WatchCandidateBrief {
  conditionId: string;
  question: string;
  theme: string;
  triggerReason: string;
  catalystScore: number;
  endDateIso: string | null;
  hoursToExpiry: number | null;
  wsYesBid: number | null;
  wsYesAsk: number | null;
  volume24hr: number;
  liquidity: number;
  fairProbYes: number | null;
  fairTtlMin: number | null;
  umaRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  umaFlags: string[];
  yes: MarketInspectionReport['yes'];
  no: MarketInspectionReport['no'];
  headlines: NewsHeadline[];
  rulesSnippet: string;
}

export interface WatchSensorOptions {
  timeoutSec?: number;
  warmupMs?: number;
  topK?: number;
  maxMarkets?: number;
  minEdge?: number;
  minConfidence?: number;
  bankrollUsd?: number;
  maxOpenPositions?: number;
  enableNews?: boolean;
  noWs?: boolean;
  now?: number;
  handoffPath?: string;
  marketFetcher?: () => Promise<GammaBinaryMarket[]>;
  inspectFn?: (conditionId: string, opts?: InspectMarketOptions) => Promise<MarketInspectionReport>;
  newsFetcher?: (market: GammaBinaryMarket, now: number) => Promise<NewsHeadline[]>;
  resolutionFetcher?: MarketResolutionFetcher;
  batchBooksFetcher?: BatchBooksFetcher;
}

export interface WatchSensorReport {
  timestamp: string;
  trigger: WatchTriggerEvent;
  triggerReason: string;
  elapsedMs: number;
  wsMessages: number;
  binanceTicks: number;
  trackedMarkets: number;
  spotPrices: Record<'BTC' | 'ETH' | 'SOL', number>;
  resolution: ResolutionReport;
  scorecard: PaperScorecard;
  leaderboard: StrategyLeaderboardEntry[];
  executions: WatchBotExecution[];
  adverseAlerts: WatchAdverseAlert[];
  focusMarkets: WatchCandidateBrief[];
}

export interface ArmFairValueInput {
  conditionId: string;
  pYes: number;
  confidence: number;
  strategyArm: string;
  thesis: string;
  ttlMin?: number;
  now?: number;
  inspectFn?: (conditionId: string, opts?: InspectMarketOptions) => Promise<MarketInspectionReport>;
  clobMarketFetcher?: (conditionId: string) => Promise<ClobMarketMeta | null>;
}

export type PolyRunMode = 'watch' | 'deep-tournament';

export interface PolySkipEntry {
  expiresAt: number;
  reason: string;
  /**
   * PM-LIVE-LINTER (wave 93): epoch-ms of the entry's FIRST skip write. The
   * starvation skip cap anchors to this per-entry clock instead of the handoff
   * file's `updatedAtMs`: the live relay rewrites the file every ~1.3 min and
   * re-extends re-skipped entries, so a file-anchored cap never drains the
   * blanket at the real cycle cadence (wave-93 repro: skip still active 11 min
   * after its first write). Optional + additive — entries written before wave
   * 93 lack it and fail open to the file anchor.
   */
  writtenAtMs?: number;
}

export interface PolySessionHandoff {
  updatedAt: string;
  updatedAtMs: number;
  sessionSeq: number;
  lastMode: PolyRunMode;
  lastSummary: string;
  tradesEnteredLastTurn: number;
  consecutiveZeroTradeTurns: number;
  /**
   * PM-LIVE-LINTER (wave 109): ms-until timestamp through which the wave-91
   * `skipped-low-edge` drain cap stays engaged. Stamped by the writer on every
   * write made under an active starvation streak and latched for one
   * `STARVATION_SKIP_CAP_MINUTES` window afterwards so the relief does not
   * chatter off on the first trade. Absent on legacy handoff files (the reader
   * then falls back to the pre-wave-109 instantaneous-streak gate).
   */
  skipReliefUntilMs?: number;
  recommendedNextMode: PolyRunMode;
  watchPositions: string[];
  skipMarkets: Record<string, PolySkipEntry>;
  firstSafeStep: string;
}

export interface WritePolyHandoffInput {
  lastMode?: PolyRunMode;
  lastSummary: string;
  tradesEnteredLastTurn?: number;
  recommendedNextMode?: PolyRunMode | 'auto';
  watchPositions?: string[];
  skipMarketIds?: string[];
  skipReason?: string;
  skipTtlMin?: number;
  strictHexSkipIds?: boolean;
  firstSafeStep: string;
}

export interface BrainVerdict {
  probability: number;
  confidence: number;
  strategyArm: string;
  reasoning: string;
}
