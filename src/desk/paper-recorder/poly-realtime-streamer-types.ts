/**
 * Core shared types for the PolyKit real-time streamer family: WS book updates,
 * entry-candidate/gate contracts, the PM-03 short-horizon guard input, and the
 * engine-private tracked-market/task shapes (exported so the engine companion
 * can consume them). Extracted verbatim from poly-realtime-streamer.ts
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER). Pure types only — no runtime exports.
 */
import type { RawBookLevel } from './poly-desk-inspector';
import type { NewsHeadline } from './qwen-batch-runner';

export type WsBookUpdate =
  | {
      kind: 'book';
      assetId: string;
      conditionId?: string;
      bids: RawBookLevel[];
      asks: RawBookLevel[];
    }
  | {
      kind: 'price_change';
      assetId: string;
      conditionId?: string;
      bestBid: number | null;
      bestAsk: number | null;
      lastPrice: number | null;
    };

export interface CryptoBarrierSpec {
  asset: 'BTC' | 'ETH' | 'SOL';
  strike: number;
  direction: 'ABOVE' | 'BELOW';
  hoursLeft: number;
  isTouchBarrier: boolean;
}

export interface EntryCandidate {
  conditionId: string;
  question: string;
  description: string;
  endDateIso: string | null;
  yesTokenId: string;
  noTokenId: string;
  pYes: number;
  confidence: number;
  strategyArm: string;
  thesis: string;
  triggerSource: string;
  /** ALPHA-02: True only when backed by a hard external physical/cross-venue oracle (e.g. METAR, Kalshi). */
  hasPrimarySourceOracle?: boolean;
}

export interface BookSnapshot {
  bids: RawBookLevel[];
  asks: RawBookLevel[];
}

export type BatchBooksFetcher = (tokenIds: string[]) => Promise<Map<string, BookSnapshot>>;

export interface EntryGateOptions {
  now?: number;
  minEdge?: number;
  minConfidence?: number;
  bankrollUsd?: number;
  minTradeUsd?: number;
  maxTradeUsd?: number;
  maxOpenPositions?: number;
  maxPerTheme?: number;
  maxDailyDrawdownUsd?: number;
  maxShadowOpen?: number;
  maxSlippageBps?: number;
  cooldownMap?: Map<string, { at: number; pYes: number }>;
  cooldownMs?: number;
  batchBooksFetcher?: BatchBooksFetcher;
}

export type EntryOutcome =
  | {
      entered: true;
      tradeId: string;
      mode: 'active' | 'shadow';
      side: 'YES' | 'NO';
      sizeUsd: number;
      effPrice: number;
      netEdge: number;
      slippageBps: number;
      takerFeeRate: number;
    }
  | { entered: false; reason: string };

/**
 * PM-03 short-horizon + PM-LIVE-EEAM1 long-horizon barrier guard inputs, resolved once per entry.
 * `hoursLeft` null => guard inactive (no expiry metadata).
 */
export interface ShortHorizonBarrierGuard {
  isShortHorizon: boolean;
  /** PM-LIVE-EEAM1/WVEOD: true when hoursLeft >= 48h - 0.05h tolerance (long-horizon, inclusive boundary). */
  isLongHorizon: boolean;
  /**
   * PM-LIVE-R9N34: true when 24h <= hoursLeft < 47.95h — the "mid-horizon dead zone"
   * that neither the short-horizon (<24h) nor long-horizon (>=48h) guard covered.
   */
  isMidHorizon: boolean;
  hoursLeft: number | null;
  /** Post-haircut edge used for sizing/gating (raw edge * (1 - haircut)). */
  edgeMultiplier: number;
  /** Hard stake cap in USD (SHORT_HORIZON_BARRIER_MAX_USD when short-horizon, else Infinity). */
  maxStakeUsd: number;
}

export interface TrackedMarket {
  conditionId: string;
  question: string;
  description: string;
  endDateIso: string | null;
  yesTokenId: string;
  noTokenId: string;
  theme: string;
  volume24hr: number;
  liquidity: number;
  yesBestBid: number | null;
  yesBestAsk: number | null;
  noBestBid: number | null;
  noBestAsk: number | null;
  /** Lowest WS ask observed since the last 60s ambush sweep (prevents intra-minute strict-cross blindness). */
  yesMinAsk?: number | null;
  yesMinAskAt?: number;
  noMinAsk?: number | null;
  noMinAskAt?: number;
  lastMid: number | null;
  lastUpdateAt: number;
  midHistory: Array<{ ts: number; mid: number }>;
  barrierSpec: CryptoBarrierSpec | null;
  headlines: NewsHeadline[];
}

export interface BrainTask {
  conditionId: string;
  priority: 0 | 1 | 2 | 3;
  reason: string;
  queuedAt: number;
  tradeId?: string;
}
