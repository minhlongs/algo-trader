/**
 * PolyKit v3 — Real-Time Continuous Polymarket Multi-Bot Streaming Engine.
 *
 * Replaces 10-minute cron polling with continuous dual-WebSocket event-driven
 * paper execution backed by live Polymarket L2 orderbooks (`POST /books`) and
 * serial 1-slot Qwen 4 (`:8089`) fair-value calibration:
 *   - Bot 1 (`fair-value-sniper`): <500ms fill when WS ask crosses Qwen fair_prob_yes.
 *   - Bot 2 (`barrier-vol-quant`): real-time crypto spot + realized sigma first-passage
 *     mismatch firing on Binance/Polymarket WS ticks.
 *   - Bot 3 (`overreaction-fade` / `ws-shock-detector`): 5m rolling WS shock -> P1 Qwen.
 *   - Bot 4 (Continuous Qwen 4 Brain + 45s News Delta + autoresearch Mutator): feeds
 *     `poly_fair_values`, executes immediate entries on edge, re-audits adverse open
 *     positions (`clv <= -1000 bps`), and evolves pruned arms.
 *
 * Paper money only ($1,000 paper bankroll in data/paper-trades.db; zero live keys).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import WebSocket from 'ws';
import { calcTakerFee, classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import { logger } from '../../shared/utils/logger';
import {
  computeAnchoredAnnualizedVol,
  isEligibleBarrierTenor,
  type AnchoredVolInput,
} from './poly-barrier-vol-anchor';
import {
  computeBestBid,
  computeOrderbookVwap,
  inferMarketTheme,
  inspectMarketLive,
  scanUmaResolutionTraps,
  type ClobMarketMeta,
  type InspectMarketOptions,
  type MarketInspectionReport,
  type RawBookLevel,
} from './poly-desk-inspector';
import {
  computeCatalystScore,
  fetchLiquidBinaryMarkets,
  fetchMarketNewsHeadlines,
  type GammaBinaryMarket,
  type NewsHeadline,
} from './qwen-batch-runner';
import {
  resolveOpenPaperTrades,
  type MarketResolutionFetcher,
  type ResolutionReport,
} from './resolution-tracker';
import type { FairValueRow, PaperScorecard, PaperTradeRow, SqlitePaperStore } from './sqlite-paper-store';
import {
  DEFAULT_STRATEGY_ARMS,
  ensureTournamentStrategies,
  evaluateStrategyTournament,
  evolveStrategyArm,
  type StrategyLeaderboardEntry,
} from './strategy-tournament';
import { evaluateLongshotCalibrationGuard, formatLongshotCalibrationLine } from './poly-longshot-guard';
import { checkPostStopLossCooldown } from './poly-post-sl-cooldown-guard';

export const POLY_WS_URL = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
export const BINANCE_WS_URL =
  'wss://data-stream.binance.vision/stream?streams=btcusdt@bookTicker/ethusdt@bookTicker/solusdt@bookTicker';
const CLOB_BOOKS_URL = 'https://clob.polymarket.com/books';
const CLOB_MARKET_URL = 'https://clob.polymarket.com/markets';
const BINANCE_KLINES_URL = 'https://data-api.binance.vision/api/v3/klines';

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
 * PM-03 guard: hard stake cap for short-horizon (<24h) barrier entries.
 * Zero-drift Brownian `sigma1m` first-passage math overestimates OTM barrier
 * touch probability under <24h horizons because it ignores fat-tail jump risk
 * (the `2l96a` ETH $1500/15.7h trade sized $41.41 -> -$24.60). Cap short-horizon
 * stakes at $20 so a single jump cannot breach the daily drawdown halt.
 */
export const SHORT_HORIZON_BARRIER_MAX_USD = 20;

/** Horizon (hours) below which a barrier entry is treated as jump-risk dominated. */
export const SHORT_HORIZON_BARRIER_HOURS = 24;

/**
 * Fat-tail edge haircut applied to short-horizon barrier candidates.
 * `computeCryptoBarrierProbYes` assumes continuous zero-drift Brownian motion;
 * real crypto exhibits jump risk that inflates the true touch probability of
 * OTM barriers. Shrink the modelled edge by this fraction before sizing so the
 * Kelly stake reflects residual (post-jump) edge rather than raw model edge.
 */
export const SHORT_HORIZON_BARRIER_EDGE_HAIRCUT = 0.5;

/**
 * PM-05 guard: early-warning CLV threshold that triggers a P1 brain re-audit
 * BEFORE the position reaches the hard -1000 bps stop-reaudit threshold.
 *
 * Trade `paper-1796931936729-pgekv` (YES @ 0.65, exit 0.588 = -500 bps CLV,
 * pnl -$4.77) fell into a blind spot: the real-time WS path only reacted at
 * `clvBps <= -1000`, and the 10-min tournament tick needs -1200 bps absolute
 * or -25% relative drawdown. A -500 bps move (~9.5% relative decline on 0.65)
 * triggered nothing — the trade was only closed manually via CLI after the loss
 * had already accumulated. This intermediate guard enqueues a P1 re-audit at
 * -500 bps so the Qwen brain can evaluate thesis integrity before losses deepen.
 * P1 (vs P0 for hard-stop) ensures the early-warning yields to a later hard-stop
 * re-audit when CLV crosses -1000, via the existing queue dedupe/upgrade logic.
 */
export const EARLY_WARNING_CLV_BPS = -500;

/**
 * Resolve remaining hours-to-expiry for an entry candidate from `endDateIso`.
 * Returns null when the date is missing/unparseable (guard stays inactive).
 */
export function candidateHoursLeft(endDateIso: string | null, now: number): number | null {
  if (!endDateIso) return null;
  const endMs = Date.parse(endDateIso);
  if (!Number.isFinite(endMs)) return null;
  return (endMs - now) / 3_600_000;
}

/**
 * PM-03 short-horizon barrier guard inputs, resolved once per entry.
 * `hoursLeft` null => guard inactive (no expiry metadata).
 */
export interface ShortHorizonBarrierGuard {
  isShortHorizon: boolean;
  hoursLeft: number | null;
  /** Post-haircut edge used for sizing/gating (raw edge * (1 - haircut)). */
  edgeMultiplier: number;
  /** Hard stake cap in USD (SHORT_HORIZON_BARRIER_MAX_USD when short-horizon). */
  maxStakeUsd: number;
}

/**
 * Resolve the PM-03 short-horizon barrier guard for a candidate.
 * A candidate is short-horizon when its strategy arm is `barrier-vol-quant`
 * (or trigger source `ws-barrier-quant`) AND `hoursLeft < 24`.
 */
export function resolveShortHorizonBarrierGuard(
  candidate: EntryCandidate,
  now: number,
): ShortHorizonBarrierGuard {
  const isBarrier =
    candidate.strategyArm.trim().toLowerCase() === 'barrier-vol-quant' ||
    candidate.triggerSource === 'ws-barrier-quant';
  const hoursLeft = candidateHoursLeft(candidate.endDateIso, now);
  const isShortHorizon = isBarrier && hoursLeft !== null && hoursLeft < SHORT_HORIZON_BARRIER_HOURS;
  return {
    isShortHorizon,
    hoursLeft,
    edgeMultiplier: isShortHorizon ? 1 - SHORT_HORIZON_BARRIER_EDGE_HAIRCUT : 1,
    maxStakeUsd: isShortHorizon ? SHORT_HORIZON_BARRIER_MAX_USD : Number.POSITIVE_INFINITY,
  };
}

/**
 * PM-04 guard: canonicalize a crypto barrier market into an `ASSET:strike` signature
 * (e.g. `BTC:40000`) from free-form thesis/question text, mirroring the read-only
 * post-mortem's `extractBarrierGroupKey` grouping so live entry gating and ledger
 * diagnostics agree on what "the same barrier" means.
 *
 * The ledger's `paper_trades_v3` table has no `question` column — barrier identity is
 * only recoverable from the `thesis` text that `evaluateBarrierBot` writes at entry
 * (`"BTC spot=$... barrier=40000 ABOVE (...)"`). Two distinct Polymarket markets/tenors
 * on the exact same underlying asset+strike (the `paper-1796939420181-kex20` /
 * `paper-1796936188606-yplrn` BTC:40000 pair) each pass the per-conditionId duplicate
 * check, then both consume slots of the 2-slot theme cap and lock out every other BTC
 * opportunity (zeroTradeStreak=31).
 *
 * Returns null when no unambiguous asset+barrier signature is present (guard inactive).
 * `k`/`K` suffixes are expanded (`40K` -> `40000`) and thousands separators stripped.
 */
export function extractBarrierSignature(text: string | null | undefined): string | null {
  const src = String(text ?? '');
  const m = src.match(/\b(BTC|ETH|SOL)(?:USDT|USD)?\b.*?\bbarrier\s*[=:]?\s*\$?([\d,.]+k?)/i);
  if (!m) return null;
  const asset = m[1].toUpperCase();
  const rawStrike = m[2].toLowerCase().replace(/,/g, '');
  const strike = rawStrike.endsWith('k')
    ? String(Number(rawStrike.slice(0, -1)) * 1000)
    : rawStrike;
  if (!/^\d+(\.\d+)?$/.test(strike)) return null;
  return `${asset}:${strike}`;
}

/**
 * PM-04 guard: true when any open ACTIVE ledger trade already holds the same barrier
 * signature. Scans open active rows' theses (the only barrier-identity source in the
 * ledger) via `extractBarrierSignature`; a null candidate signature (non-barrier
 * market) is never a duplicate.
 */
export function hasDuplicateBarrierStrike(
  store: SqlitePaperStore,
  candidateSignature: string | null,
): boolean {
  if (!candidateSignature) return false;
  const openRows = store.list({ status: 'open', mode: 'active', limit: 200 });
  return openRows.some((row) => extractBarrierSignature(row.thesis) === candidateSignature);
}

interface TrackedMarket {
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
  lastMid: number | null;
  lastUpdateAt: number;
  midHistory: Array<{ ts: number; mid: number }>;
  barrierSpec: CryptoBarrierSpec | null;
  headlines: NewsHeadline[];
}

interface BrainTask {
  conditionId: string;
  priority: 0 | 1 | 2 | 3;
  reason: string;
  queuedAt: number;
  tradeId?: string;
}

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
}

export interface PolySessionHandoff {
  updatedAt: string;
  updatedAtMs: number;
  sessionSeq: number;
  lastMode: PolyRunMode;
  lastSummary: string;
  tradesEnteredLastTurn: number;
  consecutiveZeroTradeTurns: number;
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
  firstSafeStep: string;
}

export const DEFAULT_POLY_HANDOFF_PATH =
  process.env['POLY_HANDOFF_PATH'] || path.resolve(process.cwd(), 'data/poly-next-input.json');

// ─── Pure Parsing & Quantitative Math Helpers ─────────────────────────────────

function toFinitePrice(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < 1 ? Number(n.toFixed(4)) : null;
}

/**
 * Parse raw Polymarket CLOB WebSocket JSON payloads into normalized book snapshots
 * or price_change deltas. Tolerates ping/pong plain-text frames cleanly.
 */
export function parseWsPayload(raw: string): WsBookUpdate[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'PONG' || trimmed === 'pong' || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const packets = Array.isArray(parsed) ? parsed : [parsed];
  const out: WsBookUpdate[] = [];

  for (const pkt of packets) {
    if (!pkt || typeof pkt !== 'object') continue;
    const obj = pkt as Record<string, unknown>;

    const priceChanges = obj['price_changes'];
    if (Array.isArray(priceChanges)) {
      const cid = typeof obj['market'] === 'string' ? obj['market'] : undefined;
      for (const ch of priceChanges) {
        if (!ch || typeof ch !== 'object') continue;
        const rec = ch as Record<string, unknown>;
        const assetId = typeof rec['asset_id'] === 'string' ? rec['asset_id'].trim() : '';
        if (!assetId) continue;
        const bestBid = toFinitePrice(rec['best_bid']);
        const bestAsk = toFinitePrice(rec['best_ask']);
        const lastPrice = toFinitePrice(rec['price']);
        if (bestBid !== null || bestAsk !== null || lastPrice !== null) {
          out.push({ kind: 'price_change', assetId, conditionId: cid, bestBid, bestAsk, lastPrice });
        }
      }
      continue;
    }

    const assetId = typeof obj['asset_id'] === 'string' ? obj['asset_id'].trim() : '';
    const bids = Array.isArray(obj['bids']) ? (obj['bids'] as RawBookLevel[]) : null;
    const asks = Array.isArray(obj['asks']) ? (obj['asks'] as RawBookLevel[]) : null;
    if (assetId && (bids || asks)) {
      out.push({
        kind: 'book',
        assetId,
        conditionId: typeof obj['market'] === 'string' ? obj['market'] : undefined,
        bids: bids ?? [],
        asks: asks ?? [],
      });
      continue;
    }

    const bestBid = toFinitePrice(obj['best_bid']);
    const bestAsk = toFinitePrice(obj['best_ask']);
    const lastPrice = toFinitePrice(obj['price']);
    if (assetId && (bestBid !== null || bestAsk !== null || lastPrice !== null)) {
      out.push({
        kind: 'price_change',
        assetId,
        conditionId: typeof obj['market'] === 'string' ? obj['market'] : undefined,
        bestBid,
        bestAsk,
        lastPrice,
      });
    }
  }

  return out;
}

/** Standard normal CDF via Abramowitz & Stegun rational approximation (|err| < 7.5e-8). */
export function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t);
  const erf = 1 - poly * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * erf);
}

/** Parse unambiguous single-asset BTC/ETH/SOL barrier or expiry price-target markets. */
export function parseCryptoBarrierSpec(
  question: string,
  description: string,
  endDateIso: string | null,
  nowMs = Date.now(),
): CryptoBarrierSpec | null {
  if (!endDateIso) return null;
  const endMs = Date.parse(endDateIso);
  if (!Number.isFinite(endMs) || endMs <= nowMs + 15 * 60_000) return null;
  const hoursLeft = (endMs - nowMs) / 3_600_000;
  if (hoursLeft > 45 * 24) return null;

  const qLower = question.toLowerCase();
  if (/\b(etf|microstrategy|strategy inc|mstr|dominance|market cap|all-time high|ath|flippen)\b/i.test(qLower)) {
    return null;
  }

  const hasBtc = /\b(bitcoin|btc)\b/i.test(qLower);
  const hasEth = /\b(ethereum|eth)\b/i.test(qLower);
  const hasSol = /\b(solana|sol)\b/i.test(qLower);
  const matchCount = Number(hasBtc) + Number(hasEth) + Number(hasSol);
  if (matchCount !== 1) return null;
  const asset: 'BTC' | 'ETH' | 'SOL' = hasBtc ? 'BTC' : hasEth ? 'ETH' : 'SOL';

  const priceMatch = question.match(/\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*([kK])?/);
  if (!priceMatch) return null;
  const rawNum = Number(priceMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(rawNum) || rawNum <= 0) return null;
  const strike = priceMatch[2] ? rawNum * 1000 : rawNum;

  const sanityBounds: Record<'BTC' | 'ETH' | 'SOL', [number, number]> = {
    BTC: [5_000, 500_000],
    ETH: [200, 30_000],
    SOL: [5, 2_500],
  };
  const [minS, maxS] = sanityBounds[asset];
  if (strike < minS || strike > maxS) return null;

  const isBelow = /\b(below|under|dip to|drop to|fall below|less than|<=|<)\b/i.test(qLower);
  const isAbove = /\b(above|over|reach|hit|exceed|greater than|at least|>=|>)\b/i.test(qLower);
  if (isBelow === isAbove) return null;

  const combined = `${question}\n${description}`;
  const isTouchBarrier = /\b(reach|hit|dip to|drop to|1[- ]minute candle|any candle|1m)\b/i.test(combined);

  return {
    asset,
    strike,
    direction: isAbove ? 'ABOVE' : 'BELOW',
    hoursLeft,
    isTouchBarrier,
  };
}

/**
 * Compute real-time first-passage barrier or terminal expiry YES probability from
 * live spot price and 1-minute realized volatility. Returns null if spot has already
 * touched the barrier (deferring to Qwen 4 + historical candle audit).
 */
export function computeCryptoBarrierProbYes(
  spec: CryptoBarrierSpec,
  spotPrice: number,
  sigma1m: number,
  volAnchor?: Omit<AnchoredVolInput, 'sigma1m'>,
): number | null {
  if (!(spotPrice > 0) || !(spec.strike > 0) || !(sigma1m > 0) || !(spec.hoursLeft > 0)) {
    return null;
  }

  const annualVol = volAnchor
    ? computeAnchoredAnnualizedVol({ sigma1m, ...volAnchor }).annualVol
    : Math.min(1.5, Math.max(0.35, sigma1m * Math.sqrt(525_600)));
  const sigmaT = annualVol * Math.sqrt(spec.hoursLeft / 8_760);
  if (!(sigmaT > 0.002)) return null;

  if (spec.isTouchBarrier) {
    if (
      (spec.direction === 'ABOVE' && spotPrice >= spec.strike) ||
      (spec.direction === 'BELOW' && spotPrice <= spec.strike)
    ) {
      return null;
    }
    const logDist = Math.abs(Math.log(spotPrice / spec.strike));
    const pTouch = 2 * normCdf(-logDist / sigmaT);
    return Number(Math.min(0.95, Math.max(0.05, pTouch)).toFixed(4));
  }

  const d2 = (Math.log(spotPrice / spec.strike) - 0.5 * sigmaT * sigmaT) / sigmaT;
  const pAbove = normCdf(d2);
  const pYes = spec.direction === 'ABOVE' ? pAbove : 1 - pAbove;
  return Number(Math.min(0.95, Math.max(0.05, pYes)).toFixed(4));
}

/** Fetch live L2 orderbooks for up to dozens of token IDs in one batch POST call. */
export async function fetchBatchClobBooks(
  tokenIds: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, BookSnapshot>> {
  const out = new Map<string, BookSnapshot>();
  const uniq = Array.from(new Set(tokenIds.filter((t) => typeof t === 'string' && t.trim().length > 0)));
  if (uniq.length === 0) return out;

  try {
    const resp = await fetchImpl(CLOB_BOOKS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'algo-trader/3.1' },
      body: JSON.stringify(uniq.map((id) => ({ token_id: id }))),
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) return out;
    const body = (await resp.json()) as unknown;
    if (!Array.isArray(body)) return out;
    for (const item of body) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const assetId = typeof rec['asset_id'] === 'string' ? rec['asset_id'] : '';
      if (!assetId) continue;
      out.set(assetId, {
        bids: Array.isArray(rec['bids']) ? (rec['bids'] as RawBookLevel[]) : [],
        asks: Array.isArray(rec['asks']) ? (rec['asks'] as RawBookLevel[]) : [],
      });
    }
  } catch {
    return out;
  }
  return out;
}

function clamp(minVal: number, maxVal: number, val: number): number {
  return Math.min(maxVal, Math.max(minVal, val));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function armMinEdgeFloor(strategyArm: string, baseMinEdge: number): number {
  if (strategyArm === 'macro-consensus-arb') return Math.max(baseMinEdge, 0.07);
  if (strategyArm === 'catalyst-news-lag' || strategyArm === 'barrier-vol-quant') {
    return Math.max(baseMinEdge, 0.06);
  }
  if (strategyArm === 'smart-money-flow') return Math.max(baseMinEdge, 0.055);
  return baseMinEdge;
}

/**
 * Upper bound on plausible raw probability edge (pWin - entryPrice) for a single entry.
 * Anything above this is almost certainly a thesis/probability-side inversion (e.g. Qwen
 * returns P(NO)=0.82 but the pipeline feeds it as pYes=0.82 on a 0.19-YES market, producing
 * a spurious +63% "edge" on the wrong side). Reject such entries instead of buying the
 * inverted thesis.
 */
export const MAX_PLAUSIBLE_RAW_EDGE = 0.35;

/**
 * Detect thesis/side probability inversions. Returns a rejection reason when the thesis
 * text explicitly claims edge on the NO/hold side but the caller has passed a high pYes
 * against a low-priced YES market (the exact `44hzt` BoE inversion pattern).
 *
 * Heuristic (zero LLM, deterministic):
 *   - thesis contains "edge on NO" / "hold" / "NO side" / "edge is on NO"
 *   - AND pYes >= 0.75 (Qwen's P(NO/hold) mislabelled as pYes)
 *   - AND the live YES ask is <= 0.30 (market agrees thesis is on NO side)
 *
 * Returns null when the thesis is consistent with pYes.
 */
export function validateThesisSideConsistency(
  thesis: string,
  pYes: number,
  yesAskPrice: number | null,
): string | null {
  const t = thesis.toLowerCase();
  const claimsNoSide =
    /\bedge\s+on\s+no\b/.test(t) ||
    /\bedge\s+is\s+on\s+no\b/.test(t) ||
    /\bno\s+side\b/.test(t) ||
    /\b(edge|value)\s+on\s+the\s+no\b/.test(t);
  if (!claimsNoSide) return null;
  if (pYes < 0.75) return null;
  if (yesAskPrice !== null && yesAskPrice > 0.30) return null;
  return `thesis claims edge on NO side but pYes=${pYes.toFixed(2)} with YES ask=${
    yesAskPrice === null ? 'n/a' : yesAskPrice.toFixed(2)
  } (prob/side inversion)`;
}

/**
 * Atomic L2 Orderbook-Verified Entry Gate for paper execution.
 * Walks real CLOB asks (`computeOrderbookVwap`), charges dynamic taker fee,
 * scales sizing by Bandit `kelly_multiplier`, routes PRUNED arms to `shadow` ($25),
 * and enforces strict theme/open/daily drawdown caps matching `poly-risk-guard.cjs`.
 */
export async function attemptLiveOrderbookEntry(
  store: SqlitePaperStore,
  candidate: EntryCandidate,
  opts: EntryGateOptions = {},
): Promise<EntryOutcome> {
  const now = opts.now ?? Date.now();
  const baseMinEdge = opts.minEdge ?? 0.05;
  const minConf = opts.minConfidence ?? 0.6;
  const bankroll = opts.bankrollUsd ?? 1000;
  const minTradeUsd = opts.minTradeUsd ?? 10;
  const maxTradeUsd = opts.maxTradeUsd ?? 50;
  const maxOpen = opts.maxOpenPositions ?? 20;
  const maxPerTheme = opts.maxPerTheme ?? 2;
  const maxDailyLoss = opts.maxDailyDrawdownUsd ?? 50;
  const maxShadowOpen = opts.maxShadowOpen ?? 40;
  const maxSlippageBps = opts.maxSlippageBps ?? 180;
  const cooldownMs = opts.cooldownMs ?? 5 * 60_000;

  if (!Number.isFinite(candidate.pYes) || candidate.pYes <= 0.01 || candidate.pYes >= 0.99) {
    return { entered: false, reason: 'invalid pYes' };
  }
  if (!Number.isFinite(candidate.confidence) || candidate.confidence < minConf) {
    return { entered: false, reason: `confidence ${candidate.confidence.toFixed(2)} < ${minConf}` };
  }

  ensureTournamentStrategies(store, now);
  const armName = candidate.strategyArm.trim().toLowerCase();
  const arm = store.getStrategy(armName);
  const mode: 'active' | 'shadow' = arm?.status === 'pruned' ? 'shadow' : 'active';
  const banditMult =
    mode === 'active' && arm && Number.isFinite(arm.kelly_multiplier) && arm.kelly_multiplier > 0
      ? arm.kelly_multiplier
      : 1.0;

  const theme = inferMarketTheme(candidate.question, candidate.description);

  if (mode === 'active') {
    if (store.hasOpenTradeForMarket(candidate.conditionId)) {
      return { entered: false, reason: 'duplicate open active market' };
    }
    // PM-04 guard: two distinct markets/tenors on the exact same underlying asset+strike
    // barrier (e.g. BTC:40000) must not consume both slots of the 2-slot theme cap.
    // The per-conditionId check above cannot see this — barrier identity lives only in
    // the recorded thesis text, so match the candidate's signature against open rows.
    const candidateBarrierSig =
      extractBarrierSignature(candidate.thesis) ?? extractBarrierSignature(candidate.question);
    if (hasDuplicateBarrierStrike(store, candidateBarrierSig)) {
      return {
        entered: false,
        reason: `duplicate barrier strike ${candidateBarrierSig} already open (PM-04 theme-cap lockout guard)`,
      };
    }
    const postSlCooldown = checkPostStopLossCooldown(store.getDb(), {
      marketId: candidate.conditionId,
      barrierSig: candidateBarrierSig ?? undefined,
      nowMs: now,
    });
    if (postSlCooldown.blocked) {
      return {
        entered: false,
        reason: postSlCooldown.reason ?? 'post-stop-loss 24h cooldown active',
      };
    }
    if (store.countOpen() >= maxOpen) {
      return { entered: false, reason: `max active open (${maxOpen}) reached` };
    }
    if (store.countOpenForTheme(theme) >= maxPerTheme) {
      return { entered: false, reason: `theme cap ${maxPerTheme}/2 reached (${theme})` };
    }
    if (store.getDailyRealizedPnl(now) <= -Math.abs(maxDailyLoss)) {
      return { entered: false, reason: 'daily drawdown halt active' };
    }
  } else {
    if (store.hasOpenTradeForStrategy(candidate.conditionId, armName, 'shadow')) {
      return { entered: false, reason: 'duplicate open shadow strategy market' };
    }
    const openShadowCount = store.list({ status: 'open', mode: 'shadow', limit: 200 }).length;
    if (openShadowCount >= maxShadowOpen) {
      return { entered: false, reason: `max shadow open (${maxShadowOpen}) reached` };
    }
  }

  const prevCool = opts.cooldownMap?.get(`${candidate.conditionId}:${mode}`);
  if (
    prevCool &&
    now - prevCool.at < cooldownMs &&
    Math.abs(candidate.pYes - prevCool.pYes) < 0.04
  ) {
    return { entered: false, reason: 'entry cooldown active' };
  }

  const fetchBooks = opts.batchBooksFetcher ?? ((ids: string[]) => fetchBatchClobBooks(ids));
  const books = await fetchBooks([candidate.yesTokenId, candidate.noTokenId]);
  const yesBook = books.get(candidate.yesTokenId);
  const noBook = books.get(candidate.noTokenId);
  if (!yesBook && !noBook) {
    return { entered: false, reason: 'live CLOB /books unreachable or empty' };
  }

  const category = classifyMarketCategory(`${candidate.question} ${candidate.description}`);
  const prelimUsd = mode === 'shadow' ? 25 : 40;
  const yPrelim = computeOrderbookVwap(yesBook?.asks ?? [], prelimUsd, {
    rawBids: yesBook?.bids ?? [],
    category,
    minEdge: baseMinEdge,
  });
  const nPrelim = computeOrderbookVwap(noBook?.asks ?? [], prelimUsd, {
    rawBids: noBook?.bids ?? [],
    category,
    minEdge: baseMinEdge,
  });

  const yEdge =
    yPrelim.effectiveCostWithFee !== null ? candidate.pYes - yPrelim.effectiveCostWithFee : -1;
  const nEdge =
    nPrelim.effectiveCostWithFee !== null ? 1 - candidate.pYes - nPrelim.effectiveCostWithFee : -1;

  const side: 'YES' | 'NO' | null =
    yEdge >= nEdge && yEdge > 0 ? 'YES' : nEdge > 0 ? 'NO' : null;
  if (!side) {
    return { entered: false, reason: 'no positive side vs live CLOB asks' };
  }

  const uma = scanUmaResolutionTraps(candidate.question, candidate.description, candidate.endDateIso, now);
  const hasSubjective = uma.flags.some((f) => f.code === 'SUBJECTIVE_WORDING');
  const requiredEdge = Math.max(
    armMinEdgeFloor(armName, baseMinEdge),
    hasSubjective ? 0.09 : baseMinEdge,
  );

  // PM-03 guard: short-horizon (<24h) barrier entries carry fat-tail jump risk that the
  // zero-drift Brownian model ignores. Haircut the modelled edge before sizing/gating and
  // cap the stake at SHORT_HORIZON_BARRIER_MAX_USD so one jump cannot breach the daily halt.
  const shGuard = resolveShortHorizonBarrierGuard(candidate, now);
  const hairCutEdge = (rawEdge: number): number => rawEdge * shGuard.edgeMultiplier;

  const chosenBook = side === 'YES' ? yesBook : noBook;
  const prelimSummary = side === 'YES' ? yPrelim : nPrelim;
  const pWin = side === 'YES' ? candidate.pYes : 1 - candidate.pYes;
  if (!prelimSummary.effectiveCostWithFee || prelimSummary.effectiveCostWithFee >= 0.96) {
    return { entered: false, reason: 'prelim ask missing or >= 0.96' };
  }

  let targetUsd = 25;
  if (mode === 'active') {
    const fullKelly = (pWin - prelimSummary.effectiveCostWithFee) / (1 - prelimSummary.effectiveCostWithFee);
    if (!(fullKelly > 0)) return { entered: false, reason: 'non-positive Kelly' };
    // PM-03: size on the post-haircut Kelly for short-horizon barrier entries and
    // hard-cap the stake at SHORT_HORIZON_BARRIER_MAX_USD.
    const effectiveKelly = shGuard.isShortHorizon ? fullKelly * shGuard.edgeMultiplier : fullKelly;
    const rawTarget = bankroll * 0.25 * banditMult * effectiveKelly;
    targetUsd = clamp(
      minTradeUsd,
      Math.min(maxTradeUsd, shGuard.maxStakeUsd),
      round2(rawTarget),
    );
  }

  let finalVwap = computeOrderbookVwap(chosenBook?.asks ?? [], targetUsd, {
    rawBids: chosenBook?.bids ?? [],
    category,
    minEdge: requiredEdge,
  });
  if (
    mode === 'active' &&
    (!finalVwap.sufficientDepth || finalVwap.slippageBps > maxSlippageBps) &&
    targetUsd > 15
  ) {
    targetUsd = 15;
    finalVwap = computeOrderbookVwap(chosenBook?.asks ?? [], targetUsd, {
      rawBids: chosenBook?.bids ?? [],
      category,
      minEdge: requiredEdge,
    });
  }

  if (!finalVwap.sufficientDepth || finalVwap.effectiveCostWithFee === null) {
    return { entered: false, reason: `insufficient L2 depth for $${targetUsd}` };
  }
  if (finalVwap.slippageBps > maxSlippageBps) {
    return { entered: false, reason: `slippage ${finalVwap.slippageBps}bps > ${maxSlippageBps}bps` };
  }
  if (finalVwap.effectiveCostWithFee <= 0.01 || finalVwap.effectiveCostWithFee >= 0.96) {
    return { entered: false, reason: `effPrice ${finalVwap.effectiveCostWithFee} out of range` };
  }

  const netEdge = pWin - finalVwap.effectiveCostWithFee;
  if (netEdge < requiredEdge - 1e-6) {
    return {
      entered: false,
      reason: `netEdge ${(netEdge * 100).toFixed(2)}% < ${(requiredEdge * 100).toFixed(2)}%`,
    };
  }

  // PM-03 guard: after the haircut, a short-horizon barrier entry must still clear the
  // arm edge floor on residual (post-jump) edge — otherwise the model edge was almost
  // entirely jump-risk premium, not alpha.
  const hairCutNetEdge = hairCutEdge(netEdge);
  if (shGuard.isShortHorizon && hairCutNetEdge < requiredEdge - 1e-6) {
    return {
      entered: false,
      reason: `short-horizon barrier hairCutEdge ${(hairCutNetEdge * 100).toFixed(2)}% < ${(requiredEdge * 100).toFixed(2)}% (${shGuard.hoursLeft?.toFixed(1)}h left, jump risk)`,
    };
  }

  // ALPHA-02: Jon-Becker favorite-longshot calibration guard — block unverified Taker YES
  // entries below 0.15 and require passive Maker or >=8% adjusted edge on YES below 0.25
  // (exempt verified oracle signals backed by METAR/Kalshi).
  // TODO: When METAR/Weather oracle is wired into entry candidates, callers MUST set
  // hasPrimarySourceOracle=true for oracle-backed signals to bypass the haircut.
  const preTradeMid =
    finalVwap.bestBid !== null &&
    finalVwap.bestAsk !== null &&
    finalVwap.bestBid > 0 &&
    finalVwap.bestAsk > 0 &&
    finalVwap.bestAsk < 1 &&
    finalVwap.bestBid <= finalVwap.bestAsk
      ? (finalVwap.bestBid + finalVwap.bestAsk) / 2
      : undefined;
  const longshotGuard = evaluateLongshotCalibrationGuard({
    side,
    entryPrice: finalVwap.effectiveCostWithFee,
    rawNetEdge: netEdge,
    executionStyle: 'TAKER',
    hasPrimarySourceOracle: candidate.hasPrimarySourceOracle === true,
    referenceMid: preTradeMid,
  });
  if (!longshotGuard.allowTaker) {
    return {
      entered: false,
      reason: formatLongshotCalibrationLine(longshotGuard),
    };
  }

  // PM-01 guard: reject implausible raw edges (>35%) — almost always a thesis/probability
  // side inversion (e.g. Qwen P(NO)=0.82 mislabelled as pYes=0.82 on a 0.19-YES market).
  if (netEdge > MAX_PLAUSIBLE_RAW_EDGE) {
    return {
      entered: false,
      reason: `rawEdge ${(netEdge * 100).toFixed(1)}% > ${(MAX_PLAUSIBLE_RAW_EDGE * 100).toFixed(0)}% plausible cap (prob/side inversion suspected)`,
    };
  }

  // PM-01 guard: thesis explicitly claims edge on NO side but pYes is high against a low
  // YES ask — the exact `44hzt` BoE inversion pattern. Reject before recording.
  const rawYesAsk = side === 'YES' ? finalVwap.effectiveCostWithFee : yesBook?.asks?.[0]?.price;
  const yesAskForGuard = rawYesAsk !== undefined && rawYesAsk !== null ? Number(rawYesAsk) : null;
  const thesisInversion = validateThesisSideConsistency(candidate.thesis, candidate.pYes, yesAskForGuard);
  if (thesisInversion) {
    return { entered: false, reason: thesisInversion };
  }

  const prefix = mode === 'shadow' ? `[SHADOW] ` : '';
  const thesisText = `${prefix}[${candidate.triggerSource}] ${candidate.thesis} (edge=${(netEdge * 100).toFixed(1)}%)`;
  const tradeId = `paper-${now}-${Math.random().toString(36).slice(2, 7)}`;

  store.record({
    id: tradeId,
    marketId: candidate.conditionId,
    side,
    sizeUsd: targetUsd,
    entryPrice: finalVwap.effectiveCostWithFee,
    strategy: armName,
    source: 'qwen',
    confidence: candidate.confidence,
    estProb: candidate.pYes,
    thesis: thesisText,
    theme,
    takerFee: finalVwap.takerFeeRate,
    slippageBps: finalVwap.slippageBps,
    mode,
    createdAt: now,
  });

  opts.cooldownMap?.set(`${candidate.conditionId}:${mode}`, { at: now, pYes: candidate.pYes });

  return {
    entered: true,
    tradeId,
    mode,
    side,
    sizeUsd: targetUsd,
    effPrice: finalVwap.effectiveCostWithFee,
    netEdge: round4(netEdge),
    slippageBps: finalVwap.slippageBps,
    takerFeeRate: finalVwap.takerFeeRate,
  };
}

// ─── Helper Fetchers for Binance 1m Vol & CLOB Meta ───────────────────────────

async function fetchBinance1mSigma(symbol: 'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT'): Promise<number> {
  const resp = await fetch(`${BINANCE_KLINES_URL}?symbol=${symbol}&interval=1m&limit=180`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!resp.ok) throw new Error(`Binance klines HTTP ${resp.status} for ${symbol}`);
  const rows = (await resp.json()) as Array<[number, string, string, string, string]>;
  if (!Array.isArray(rows) || rows.length < 30) {
    throw new Error(`Insufficient Binance klines for ${symbol}`);
  }
  const logReturns: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = Number(rows[i - 1][4]);
    const cur = Number(rows[i][4]);
    if (prev > 0 && cur > 0) logReturns.push(Math.log(cur / prev));
  }
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance =
    logReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / Math.max(1, logReturns.length - 1);
  return Math.sqrt(variance);
}

async function fetchClobMarketMeta(conditionId: string): Promise<ClobMarketMeta | null> {
  try {
    const resp = await fetch(`${CLOB_MARKET_URL}/${encodeURIComponent(conditionId)}`, {
      headers: { 'User-Agent': 'algo-trader/3.1' },
      signal: AbortSignal.timeout(8_000),
    });
    return resp.ok ? ((await resp.json()) as ClobMarketMeta) : null;
  } catch {
    return null;
  }
}

interface BrainVerdict {
  probability: number;
  confidence: number;
  strategyArm: string;
  reasoning: string;
}

function parseBrainVerdict(raw: string): BrainVerdict | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s === -1 || e <= s) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(s, e + 1)) as Record<string, unknown>;
    const probability = Number(parsed['probability']);
    const confidence = Number(parsed['confidence']);
    if (!Number.isFinite(probability) || probability <= 0.01 || probability >= 0.99) return null;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
    const validArms = new Set(DEFAULT_STRATEGY_ARMS.map((a) => a.name));
    const rawArm = typeof parsed['strategyArm'] === 'string' ? parsed['strategyArm'].trim().toLowerCase() : '';
    const strategyArm = validArms.has(rawArm) ? rawArm : 'catalyst-news-lag';
    const reasoning =
      typeof parsed['reasoning'] === 'string' && parsed['reasoning'].trim()
        ? parsed['reasoning'].trim().slice(0, 260)
        : 'Real-time Qwen 4 calibration';
    return { probability, confidence, strategyArm, reasoning };
  } catch {
    return null;
  }
}

// ─── Main Continuous Multi-Bot Streamer ───────────────────────────────────────

export class PolyRealtimeStreamer {
  private readonly store: SqlitePaperStore;
  private readonly llmUrl: string;
  private readonly llmModel: string;
  private readonly maxMarkets: number;
  private readonly minEdge: number;
  private readonly minConfidence: number;
  private readonly fairTtlMs: number;
  private readonly bankrollUsd: number;
  private readonly maxOpenPositions: number;
  private readonly runDurationMs?: number;
  private readonly disableNews: boolean;
  private readonly disableBinanceWs: boolean;
  private readonly silentLogs: boolean;
  private readonly marketFetcher?: () => Promise<GammaBinaryMarket[]>;
  private readonly batchBooksFetcher?: BatchBooksFetcher;
  private readonly pendingAsyncOps = new Set<Promise<unknown>>();
  private onWatchEvent?: (ev: {
    trigger: WatchTriggerEvent;
    reason: string;
    conditionId?: string;
    execution?: WatchBotExecution;
    adverse?: WatchAdverseAlert;
  }) => void;

  private polyWs: WebSocket | null = null;
  private binanceWs: WebSocket | null = null;
  private stopped = false;

  private readonly marketsByCondition = new Map<string, TrackedMarket>();
  private readonly tokenToMarket = new Map<string, { conditionId: string; side: 'YES' | 'NO' }>();
  private readonly subscribedTokens = new Set<string>();
  private readonly fairValues = new Map<string, FairValueRow>();
  private readonly openTrades = new Map<string, PaperTradeRow>();
  private readonly inFlightEntries = new Set<string>();
  private readonly inFlightExits = new Set<string>();
  private readonly cooldownMap = new Map<string, { at: number; pYes: number }>();
  private readonly reauditCooldown = new Map<string, number>();
  private readonly shockCooldown = new Map<string, number>();
  private readonly seenHeadlines = new Map<string, Set<string>>();

  private readonly brainQueue: BrainTask[] = [];
  private readonly spotPrices: Record<'BTC' | 'ETH' | 'SOL', number> = { BTC: 0, ETH: 0, SOL: 0 };
  private readonly sigma1m: Record<'BTC' | 'ETH' | 'SOL', number> = {
    BTC: 0.0008,
    ETH: 0.001,
    SOL: 0.0014,
  };
  private lastBarrierSpotSweepAt = 0;
  private lastBarrierSpot: Record<'BTC' | 'ETH' | 'SOL', number> = { BTC: 0, ETH: 0, SOL: 0 };

  private wsMessagesCount = 0;
  private binanceTicksCount = 0;
  private sniperEntriesCount = 0;
  private barrierEntriesCount = 0;
  private qwenCalibrationsCount = 0;
  private earlyExitsCount = 0;

  private timers: ReturnType<typeof setInterval>[] = [];
  private reconnectPolyTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectBinanceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(store: SqlitePaperStore, opts: PolyStreamerOptions = {}) {
    this.store = store;
    this.llmUrl = (opts.llmUrl ?? 'http://127.0.0.1:8089/v1').replace(/\/+$/, '');
    this.llmModel = opts.llmModel ?? 'Qwen4-35B-A3B';
    this.maxMarkets = opts.maxMarkets ?? 60;
    this.minEdge = opts.minEdge ?? 0.05;
    this.minConfidence = opts.minConfidence ?? 0.62;
    this.fairTtlMs = (opts.fairTtlMin ?? 25) * 60_000;
    this.bankrollUsd = opts.bankrollUsd ?? 1000;
    this.maxOpenPositions = opts.maxOpenPositions ?? 20;
    this.runDurationMs = opts.runDurationMs;
    this.disableNews = opts.disableNews ?? false;
    this.disableBinanceWs = opts.disableBinanceWs ?? false;
    this.silentLogs = opts.silentLogs ?? false;
    this.marketFetcher = opts.marketFetcher;
    this.batchBooksFetcher = opts.batchBooksFetcher;
  }

  private logInfo(msg: string): void {
    if (!this.silentLogs) logger.info(msg);
  }

  private logWarn(msg: string, meta?: Record<string, unknown>): void {
    if (!this.silentLogs) logger.warn(msg, meta);
  }

  /** Track background tick-triggered async work so tests can await deterministically. */
  private trackAsync<T>(p: Promise<T>): void {
    this.pendingAsyncOps.add(p);
    void p.finally(() => {
      this.pendingAsyncOps.delete(p);
    });
  }

  async flushPendingOps(): Promise<void> {
    while (this.pendingAsyncOps.size > 0) {
      await Promise.allSettled(Array.from(this.pendingAsyncOps));
    }
  }

  /** Load fair values & open trades and register a market directly (used in tests or warmups). */
  registerTrackedMarket(m: GammaBinaryMarket, now = Date.now()): void {
    this.loadCachesFromStore(now);
    if (!m.yesTokenId || !m.noTokenId) return;
    const mid = round4((m.yesPrice + (m.bestAsk ?? m.yesPrice)) / 2);
    this.marketsByCondition.set(m.conditionId, {
      conditionId: m.conditionId,
      question: m.question,
      description: m.description,
      endDateIso: m.endDateIso,
      yesTokenId: m.yesTokenId,
      noTokenId: m.noTokenId,
      theme: inferMarketTheme(m.question, m.description),
      volume24hr: m.volume24hr,
      liquidity: m.liquidity,
      yesBestBid: m.bestBid ?? null,
      yesBestAsk: m.bestAsk ?? null,
      noBestBid: m.bestAsk !== null && m.bestAsk !== undefined ? round4(1 - m.bestAsk) : null,
      noBestAsk: m.bestBid !== null && m.bestBid !== undefined ? round4(1 - m.bestBid) : null,
      lastMid: mid,
      lastUpdateAt: now,
      midHistory: [{ ts: now, mid }],
      barrierSpec: parseCryptoBarrierSpec(m.question, m.description, m.endDateIso, now),
      headlines: m.headlines ?? [],
    });
    this.tokenToMarket.set(m.yesTokenId, { conditionId: m.conditionId, side: 'YES' });
    this.tokenToMarket.set(m.noTokenId, { conditionId: m.conditionId, side: 'NO' });
  }

  async start(): Promise<void> {
    const now = Date.now();
    ensureTournamentStrategies(this.store, now);
    this.loadCachesFromStore(now);

    this.logInfo(
      `[STREAM:INIT] Starting continuous PolyKit real-time multi-bot engine (llm=${this.llmUrl}, maxMarkets=${this.maxMarkets}, loadedFairValues=${this.fairValues.size}, openTrades=${this.openTrades.size})`,
    );

    await Promise.allSettled([
      this.refreshSigmaAndSpots(),
      this.refreshMarketUniverse(now),
    ]);

    this.connectPolymarketWs();
    if (!this.disableBinanceWs) {
      this.connectBinanceWs();
    }

    this.timers.push(setInterval(() => this.flushMtmSnapshot(), 15_000));
    this.timers.push(setInterval(() => this.logHeartbeat(), 30_000));
    if (!this.disableNews) {
      this.timers.push(
        setInterval(() => {
          void this.pollBreakingNewsDeltas();
        }, 45_000),
      );
    }
    this.timers.push(
      setInterval(() => {
        void this.periodicMaintenance();
      }, 60_000),
    );

    const stopPromise = new Promise<void>((resolve) => {
      const finish = () => {
        this.stop();
        resolve();
      };
      if (this.runDurationMs && this.runDurationMs > 0) {
        setTimeout(finish, this.runDurationMs);
      }
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });

    await Promise.race([this.runQwenBrainLoop(), stopPromise]);
    this.stop();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.reconnectPolyTimer) clearTimeout(this.reconnectPolyTimer);
    if (this.reconnectBinanceTimer) clearTimeout(this.reconnectBinanceTimer);
    this.flushMtmSnapshot();
    try {
      this.polyWs?.close();
    } catch {
      // ignore
    }
    try {
      this.binanceWs?.close();
    } catch {
      // ignore
    }
    this.logInfo('[STREAM:STOP] Real-time multi-bot streamer stopped gracefully');
  }

  // ─── Cache & Universe Sync ─────────────────────────────────────────────────

  private loadCachesFromStore(now = Date.now()): void {
    this.fairValues.clear();
    for (const fv of this.store.listFairValues({ activeOnly: true, nowMs: now, limit: 250 })) {
      this.fairValues.set(fv.condition_id, fv);
    }
    this.syncOpenTradesCache();
  }

  private syncOpenTradesCache(): void {
    this.openTrades.clear();
    for (const row of this.store.list({ status: 'open', mode: 'all', limit: 500 })) {
      this.openTrades.set(row.id, row);
    }
  }

  private async refreshSigmaAndSpots(): Promise<void> {
    const pairs: Array<['BTC' | 'ETH' | 'SOL', 'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT']> = [
      ['BTC', 'BTCUSDT'],
      ['ETH', 'ETHUSDT'],
      ['SOL', 'SOLUSDT'],
    ];
    await Promise.allSettled(
      pairs.map(async ([sym, pair]) => {
        try {
          this.sigma1m[sym] = await fetchBinance1mSigma(pair);
        } catch {
          // keep prior sigma fallback
        }
        if (this.spotPrices[sym] <= 0) {
          try {
            const resp = await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${pair}`, {
              signal: AbortSignal.timeout(5_000),
            });
            if (resp.ok) {
              const d = (await resp.json()) as { price?: string };
              const p = Number(d.price);
              if (Number.isFinite(p) && p > 0) this.spotPrices[sym] = p;
            }
          } catch {
            // ignore
          }
        }
      }),
    );
  }

  private async refreshMarketUniverse(now = Date.now()): Promise<void> {
    const gammaMarkets = this.marketFetcher
      ? await this.marketFetcher()
      : await fetchLiquidBinaryMarkets({
          minVolume24h: 8_000,
          minLiquidity: 4_000,
          maxSpread: 0.05,
          maxDaysToExpiry: 45,
          now,
        });

    const newTokens: string[] = [];
    const registerTracked = (m: GammaBinaryMarket, yesTok: string, noTok: string) => {
      const existing = this.marketsByCondition.get(m.conditionId);
      const mid = round4((m.yesPrice + (m.bestAsk ?? m.yesPrice)) / 2);
      const spec = parseCryptoBarrierSpec(m.question, m.description, m.endDateIso, now);
      if (existing) {
        existing.volume24hr = m.volume24hr;
        existing.liquidity = m.liquidity;
        existing.endDateIso = m.endDateIso;
        existing.barrierSpec = spec;
      } else {
        this.marketsByCondition.set(m.conditionId, {
          conditionId: m.conditionId,
          question: m.question,
          description: m.description,
          endDateIso: m.endDateIso,
          yesTokenId: yesTok,
          noTokenId: noTok,
          theme: inferMarketTheme(m.question, m.description),
          volume24hr: m.volume24hr,
          liquidity: m.liquidity,
          yesBestBid: m.bestBid ?? null,
          yesBestAsk: m.bestAsk ?? null,
          noBestBid: m.bestAsk !== null && m.bestAsk !== undefined ? round4(1 - m.bestAsk) : null,
          noBestAsk: m.bestBid !== null && m.bestBid !== undefined ? round4(1 - m.bestBid) : null,
          lastMid: mid,
          lastUpdateAt: now,
          midHistory: [{ ts: now, mid }],
          barrierSpec: spec,
          headlines: [],
        });
      }
      this.tokenToMarket.set(yesTok, { conditionId: m.conditionId, side: 'YES' });
      this.tokenToMarket.set(noTok, { conditionId: m.conditionId, side: 'NO' });
      if (!this.subscribedTokens.has(yesTok)) newTokens.push(yesTok);
      if (!this.subscribedTokens.has(noTok)) newTokens.push(noTok);
    };

    const sorted = [...gammaMarkets].sort((a, b) => b.volume24hr - a.volume24hr).slice(0, this.maxMarkets);
    for (const m of sorted) {
      if (m.yesTokenId && m.noTokenId) {
        registerTracked(m, m.yesTokenId, m.noTokenId);
      }
    }

    // Also ensure every open trade's market has live WS token mapping
    for (const t of this.openTrades.values()) {
      if (this.marketsByCondition.has(t.market_id)) continue;
      const meta = await fetchClobMarketMeta(t.market_id);
      if (!meta || !meta.tokens) continue;
      const yTok = meta.tokens.find((tok) => tok.outcome.trim().toLowerCase() === 'yes');
      const nTok = meta.tokens.find((tok) => tok.outcome.trim().toLowerCase() === 'no');
      if (!yTok || !nTok) continue;
      registerTracked(
        {
          conditionId: t.market_id,
          question: meta.question ?? t.market_id,
          description: meta.description ?? '',
          yesPrice: 0.5,
          noPrice: 0.5,
          volume24hr: 0,
          liquidity: 0,
          endDateIso: meta.end_date_iso ?? null,
          yesTokenId: yTok.token_id,
          noTokenId: nTok.token_id,
        },
        yTok.token_id,
        nTok.token_id,
      );
    }

    if (newTokens.length > 0) {
      this.subscribeTokens(newTokens);
    }

    // Enqueue uncalibrated or expired liquid markets at P3 so Qwen 4 constantly refreshes watchbook
    for (const tm of this.marketsByCondition.values()) {
      if (tm.barrierSpec || tm.volume24hr < 10_000) continue;
      const fv = this.fairValues.get(tm.conditionId);
      if (!fv || fv.expires_at <= now + 3 * 60_000) {
        this.enqueueBrainTask({ conditionId: tm.conditionId, priority: 3, reason: 'initial-or-ttl-refresh', queuedAt: now });
      }
    }

    this.logInfo(
      `[UNIVERSE] Synced trackedMarkets=${this.marketsByCondition.size}, tokens=${this.tokenToMarket.size}, barrierBots=${Array.from(this.marketsByCondition.values()).filter((m) => m.barrierSpec !== null).length}, brainQueue=${this.brainQueue.length}`,
    );
  }

  // ─── WebSockets (Polymarket CLOB + Binance Vision) ─────────────────────────

  private subscribeTokens(tokenIds: string[]): void {
    const clean = tokenIds.filter((t) => !this.subscribedTokens.has(t));
    if (clean.length === 0) return;
    for (const t of clean) this.subscribedTokens.add(t);

    if (this.polyWs?.readyState === WebSocket.OPEN) {
      for (let i = 0; i < clean.length; i += 50) {
        const chunk = clean.slice(i, i + 50);
        this.polyWs.send(JSON.stringify({ assets_ids: chunk, type: 'market' }));
      }
    }
  }

  private connectPolymarketWs(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(POLY_WS_URL);
      this.polyWs = ws;
      ws.on('open', () => {
        const allTokens = Array.from(this.subscribedTokens);
        this.logInfo(`[WS:POLY] Connected — subscribing ${allTokens.length} CLOB tokens in 50-token chunks`);
        for (let i = 0; i < allTokens.length; i += 50) {
          ws.send(JSON.stringify({ assets_ids: allTokens.slice(i, i + 50), type: 'market' }));
        }
      });
      ws.on('message', (raw) => {
        this.handlePolymarketMessage(raw.toString());
      });
      ws.on('error', (err) => {
        this.logWarn('[WS:POLY] Socket error', { err: err.message });
      });
      ws.on('close', (code) => {
        if (this.stopped) return;
        this.logWarn(`[WS:POLY] Disconnected (code=${code}) — reconnecting in 3s`);
        this.reconnectPolyTimer = setTimeout(() => this.connectPolymarketWs(), 3_000);
      });
    } catch (err) {
      this.logWarn('[WS:POLY] Connect exception — retrying in 5s', { err: (err as Error).message });
      this.reconnectPolyTimer = setTimeout(() => this.connectPolymarketWs(), 5_000);
    }
  }

  private connectBinanceWs(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(BINANCE_WS_URL);
      this.binanceWs = ws;
      ws.on('open', () => {
        this.logInfo('[WS:BINANCE] Connected to live BTC/ETH/SOL bookTicker stream');
      });
      ws.on('message', (raw) => {
        this.handleBinanceMessage(raw.toString());
      });
      ws.on('error', (err) => {
        this.logWarn('[WS:BINANCE] Socket error', { err: err.message });
      });
      ws.on('close', () => {
        if (this.stopped) return;
        this.logWarn('[WS:BINANCE] Disconnected — reconnecting in 3s');
        this.reconnectBinanceTimer = setTimeout(() => this.connectBinanceWs(), 3_000);
      });
    } catch {
      this.reconnectBinanceTimer = setTimeout(() => this.connectBinanceWs(), 5_000);
    }
  }

  /** Process one raw Polymarket CLOB WS frame (exposed for unit tests). */
  handlePolymarketMessage(raw: string, now = Date.now()): void {
    const updates = parseWsPayload(raw);
    if (updates.length === 0) return;
    this.wsMessagesCount += updates.length;

    const touchedConditions = new Set<string>();
    for (const u of updates) {
      const ref = this.tokenToMarket.get(u.assetId);
      if (!ref) continue;
      const tm = this.marketsByCondition.get(ref.conditionId);
      if (!tm) continue;

      let bid: number | null = null;
      let ask: number | null = null;
      if (u.kind === 'book') {
        bid = computeBestBid(u.bids);
        const sortedAsks = u.asks
          .map((a) => Number(a.price))
          .filter((p) => Number.isFinite(p) && p > 0 && p < 1)
          .sort((a, b) => a - b);
        ask = sortedAsks.length > 0 ? round4(sortedAsks[0]) : null;
      } else {
        bid = u.bestBid;
        ask = u.bestAsk;
        if (bid === null && ask === null && u.lastPrice !== null) {
          bid = round4(Math.max(0.01, u.lastPrice - 0.01));
          ask = round4(Math.min(0.99, u.lastPrice + 0.01));
        }
      }

      if (ref.side === 'YES') {
        if (bid !== null) tm.yesBestBid = bid;
        if (ask !== null) tm.yesBestAsk = ask;
      } else {
        if (bid !== null) tm.noBestBid = bid;
        if (ask !== null) tm.noBestAsk = ask;
      }

      const mid =
        tm.yesBestBid !== null && tm.yesBestAsk !== null
          ? round4((tm.yesBestBid + tm.yesBestAsk) / 2)
          : tm.yesBestAsk ?? tm.yesBestBid;
      if (mid !== null) {
        tm.lastMid = mid;
        tm.lastUpdateAt = now;
        tm.midHistory.push({ ts: now, mid });
        const cutoff = now - 5 * 60_000;
        while (tm.midHistory.length > 1 && tm.midHistory[0].ts < cutoff) {
          tm.midHistory.shift();
        }
      }
      touchedConditions.add(tm.conditionId);
    }

    for (const cid of touchedConditions) {
      const tm = this.marketsByCondition.get(cid);
      if (tm) this.onMarketTick(tm, now);
    }
  }

  private handleBinanceMessage(raw: string, now = Date.now()): void {
    try {
      const msg = JSON.parse(raw) as { data?: { s?: string; b?: string; a?: string } };
      const symRaw = msg.data?.s;
      const b = Number(msg.data?.b);
      const a = Number(msg.data?.a);
      if (!symRaw || !(b > 0) || !(a > 0)) return;
      const mid = round2((b + a) / 2);
      const key = symRaw === 'BTCUSDT' ? 'BTC' : symRaw === 'ETHUSDT' ? 'ETH' : symRaw === 'SOLUSDT' ? 'SOL' : null;
      if (!key) return;

      this.spotPrices[key] = mid;
      this.binanceTicksCount++;

      if (now - this.lastBarrierSpotSweepAt < 1_000) return;
      const prev = this.lastBarrierSpot[key];
      const pctMove = prev > 0 ? Math.abs(mid - prev) / prev : 1;
      if (pctMove < 0.0025) return;

      this.lastBarrierSpotSweepAt = now;
      this.lastBarrierSpot[key] = mid;

      for (const tm of this.marketsByCondition.values()) {
        if (tm.barrierSpec?.asset === key) {
          void this.evaluateBarrierBot(tm, now);
        }
      }
    } catch {
      // ignore malformed tick
    }
  }

  // ─── Real-Time Per-Tick Reaction Paths ─────────────────────────────────────

  private onMarketTick(tm: TrackedMarket, now: number): void {
    // 1. Live MTM/CLV & Instant Take-Profit Exit on Open Positions
    for (const trade of this.openTrades.values()) {
      if (trade.market_id !== tm.conditionId) continue;
      const rawBid = trade.side === 'YES' ? tm.yesBestBid : tm.noBestBid;
      const rawAsk = trade.side === 'YES' ? tm.yesBestAsk : tm.noBestAsk;
      if (rawBid === null) continue;

      const mid = rawAsk !== null ? (rawBid + rawAsk) / 2 : rawBid;
      const cat = classifyMarketCategory(`${tm.question} ${tm.theme}`);
      const feeRate = calcTakerFee(cat, rawBid);
      const liqPrice = round4(Math.max(0.001, rawBid * (1 - feeRate)));
      const shares = trade.size_usd / trade.entry_price;
      const mtmPnl = round2(shares * liqPrice - trade.size_usd);
      const clvBps = Math.round((mid - trade.entry_price) * 10_000);

      trade.mtm_price = liqPrice;
      trade.mtm_pnl = mtmPnl;
      trade.clv_bps = clvBps;
      trade.mtm_updated_at = now;

      const maxProfit = shares - trade.size_usd;
      const capturedRatio = maxProfit > 0 ? mtmPnl / maxProfit : 0;
      if (liqPrice >= 0.95 || (capturedRatio >= 0.78 && mtmPnl >= 7.5)) {
        this.trackAsync(
          this.executeVerifiedEarlyExit(trade, tm, liqPrice >= 0.95 ? 'auto-tp-95c' : 'ws-take-profit', now),
        );
      } else if (clvBps <= -1000) {
        // Hard stop-reaudit: position deeply adverse, P0 brain re-audit
        this.onWatchEvent?.({
          trigger: 'ADVERSE_OPEN_POSITION',
          reason: `open trade ${trade.id} clv=${clvBps}bps`,
          conditionId: tm.conditionId,
          adverse: {
            tradeId: trade.id,
            conditionId: tm.conditionId,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            entryPrice: trade.entry_price,
            liqPrice,
            mtmPnl,
            clvBps,
            question: tm.question,
          },
        });
        const lastAudit = this.reauditCooldown.get(trade.id) ?? 0;
        if (now - lastAudit > 10 * 60_000) {
          this.reauditCooldown.set(trade.id, now);
          this.enqueueBrainTask({
            conditionId: tm.conditionId,
            priority: 0,
            reason: `stop-reaudit clv=${clvBps}bps`,
            queuedAt: now,
            tradeId: trade.id,
          });
        }
      } else if (clvBps <= EARLY_WARNING_CLV_BPS) {
        // PM-05 early-warning: position moderately adverse (e.g. -500 bps on
        // a 0.65 entry ≈ 9.5% relative decline). Enqueue a P1 brain re-audit so
        // the Qwen brain evaluates thesis integrity before losses deepen to the
        // hard -1000 bps threshold. Uses a separate cooldown key to avoid
        // blocking the hard-stop re-audit when CLV crosses -1000 later.
        this.onWatchEvent?.({
          trigger: 'ADVERSE_OPEN_POSITION',
          reason: `early-warning trade ${trade.id} clv=${clvBps}bps`,
          conditionId: tm.conditionId,
          adverse: {
            tradeId: trade.id,
            conditionId: tm.conditionId,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            entryPrice: trade.entry_price,
            liqPrice,
            mtmPnl,
            clvBps,
            question: tm.question,
          },
        });
        const earlyKey = `${trade.id}:early`;
        const lastEarlyAudit = this.reauditCooldown.get(earlyKey) ?? 0;
        if (now - lastEarlyAudit > 10 * 60_000) {
          this.reauditCooldown.set(earlyKey, now);
          this.enqueueBrainTask({
            conditionId: tm.conditionId,
            priority: 1,
            reason: `early-warning-reaudit clv=${clvBps}bps`,
            queuedAt: now,
            tradeId: trade.id,
          });
        }
      }
    }

    // 2. Bot 1: Qwen Fair-Value WS Sniper (<500ms react when WS ask crosses fair prob)
    const fv = this.fairValues.get(tm.conditionId);
    if (fv && fv.expires_at > now && fv.confidence >= this.minConfidence) {
      const yGap = tm.yesBestAsk !== null ? fv.fair_prob_yes - tm.yesBestAsk : -1;
      const nGap = tm.noBestAsk !== null ? 1 - fv.fair_prob_yes - tm.noBestAsk : -1;
      if (Math.max(yGap, nGap) >= this.minEdge + 0.003) {
        this.trackAsync(
          this.fireEntryFromBot(
            {
              conditionId: tm.conditionId,
              question: tm.question,
              description: tm.description,
              endDateIso: tm.endDateIso,
              yesTokenId: tm.yesTokenId,
              noTokenId: tm.noTokenId,
              pYes: fv.fair_prob_yes,
              confidence: fv.confidence,
              strategyArm: fv.strategy_arm,
              thesis: fv.thesis,
              triggerSource: 'ws-fair-sniper',
            },
            now,
          ),
        );
      }
    }

    // 3. Bot 2: Crypto Spot/Vol Barrier Bot
    if (tm.barrierSpec) {
      this.trackAsync(this.evaluateBarrierBot(tm, now));
    }

    // 4. Bot 3: 5m WS Shock Detector -> P1 Qwen Calibration
    if (tm.midHistory.length >= 2 && tm.lastMid !== null) {
      const oldest = tm.midHistory[0];
      const delta = tm.lastMid - oldest.mid;
      const lastShock = this.shockCooldown.get(tm.conditionId) ?? 0;
      if (Math.abs(delta) >= 0.03 && now - lastShock > 3 * 60_000) {
        this.shockCooldown.set(tm.conditionId, now);
        const shockReason = `ws-price-shock ${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}c (${tm.question.slice(0, 48)})`;
        this.logInfo(
          `[WS:SHOCK] ${tm.conditionId.slice(0, 12)} mid ${(oldest.mid * 100).toFixed(1)}c -> ${(tm.lastMid * 100).toFixed(1)}c (${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}c in 5m) -> P1 Qwen`,
        );
        this.onWatchEvent?.({
          trigger: 'WS_PRICE_SHOCK',
          reason: shockReason,
          conditionId: tm.conditionId,
        });
        this.enqueueBrainTask({
          conditionId: tm.conditionId,
          priority: 1,
          reason: shockReason,
          queuedAt: now,
        });
      }
    }
  }

  private async evaluateBarrierBot(tm: TrackedMarket, now: number): Promise<void> {
    if (!tm.barrierSpec) return;
    if (!isEligibleBarrierTenor(tm.barrierSpec.hoursLeft).eligible) return;
    const spot = this.spotPrices[tm.barrierSpec.asset];
    const sig = this.sigma1m[tm.barrierSpec.asset];
    if (!(spot > 0) || !(sig > 0)) return;

    const pYes = computeCryptoBarrierProbYes(tm.barrierSpec, spot, sig, { studentTDof: 5 });
    if (pYes === null) {
      this.enqueueBrainTask({
        conditionId: tm.conditionId,
        priority: 1,
        reason: 'barrier-already-crossed-verify',
        queuedAt: now,
      });
      return;
    }

    const refMid = tm.lastMid ?? 0.5;
    const rawDiv = Math.abs(pYes - refMid);
    if (rawDiv > 0.28) {
      this.enqueueBrainTask({
        conditionId: tm.conditionId,
        priority: 1,
        reason: `barrier-anomaly-div=${(rawDiv * 100).toFixed(1)}%`,
        queuedAt: now,
      });
      return;
    }

    const yEdge = tm.yesBestAsk !== null ? pYes - tm.yesBestAsk : -1;
    const nEdge = tm.noBestAsk !== null ? 1 - pYes - tm.noBestAsk : -1;
    if (Math.max(yEdge, nEdge) < 0.065) return;

    await this.fireEntryFromBot(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes,
        confidence: 0.74,
        strategyArm: 'barrier-vol-quant',
        thesis: `${tm.barrierSpec.asset} spot=$${spot} sigma1m=${(sig * 100).toFixed(3)}% barrier=${tm.barrierSpec.strike} ${tm.barrierSpec.direction} (${tm.barrierSpec.hoursLeft.toFixed(1)}h left); risk: volatility regime jump`,
        triggerSource: 'ws-barrier-quant',
      },
      now,
    );
  }

  /** Serialized per-conditionId fill dispatcher so rapid WS ticks never race. */
  async fireEntryFromBot(candidate: EntryCandidate, now = Date.now()): Promise<EntryOutcome> {
    if (this.inFlightEntries.has(candidate.conditionId)) {
      return { entered: false, reason: 'entry already in flight' };
    }
    this.inFlightEntries.add(candidate.conditionId);
    try {
      const outcome = await attemptLiveOrderbookEntry(this.store, candidate, {
        now,
        minEdge: this.minEdge,
        minConfidence: this.minConfidence,
        bankrollUsd: this.bankrollUsd,
        maxOpenPositions: this.maxOpenPositions,
        cooldownMap: this.cooldownMap,
        batchBooksFetcher: this.batchBooksFetcher,
      });
      if (outcome.entered) {
        if (candidate.triggerSource === 'ws-fair-sniper') this.sniperEntriesCount++;
        if (candidate.triggerSource === 'ws-barrier-quant') this.barrierEntriesCount++;
        const recorded = this.store.get(outcome.tradeId);
        if (recorded) this.openTrades.set(recorded.id, recorded);
        this.logInfo(
          `[BOT:ENTRY] ${outcome.tradeId} (${outcome.mode}/${candidate.strategyArm} via ${candidate.triggerSource}) ${outcome.side} $${outcome.sizeUsd.toFixed(2)} @${outcome.effPrice.toFixed(4)} netEdge=+${(outcome.netEdge * 100).toFixed(2)}% slip=${outcome.slippageBps}bps | ${candidate.question.slice(0, 65)}`,
        );
        this.onWatchEvent?.({
          trigger: 'BOT_EXECUTION',
          reason: `${candidate.triggerSource} entered ${outcome.side} $${outcome.sizeUsd.toFixed(2)} @${outcome.effPrice.toFixed(4)}`,
          conditionId: candidate.conditionId,
          execution: {
            kind: 'ENTRY',
            tradeId: outcome.tradeId,
            mode: outcome.mode,
            strategy: candidate.strategyArm,
            side: outcome.side,
            price: outcome.effPrice,
            amountUsd: outcome.sizeUsd,
            question: candidate.question,
            trigger: candidate.triggerSource,
          },
        });
      }
      return outcome;
    } finally {
      this.inFlightEntries.delete(candidate.conditionId);
    }
  }

  private async executeVerifiedEarlyExit(
    trade: PaperTradeRow,
    tm: TrackedMarket,
    reason: string,
    now: number,
  ): Promise<void> {
    if (this.inFlightExits.has(trade.id)) return;
    this.inFlightExits.add(trade.id);
    try {
      const tokenId = trade.side === 'YES' ? tm.yesTokenId : tm.noTokenId;
      const books = await (this.batchBooksFetcher ? this.batchBooksFetcher([tokenId]) : fetchBatchClobBooks([tokenId]));
      const book = books.get(tokenId);
      const bestBid = computeBestBid(book?.bids ?? []);
      if (bestBid === null || bestBid <= 0) return;

      const cat = classifyMarketCategory(`${tm.question} ${tm.theme}`);
      const feeRate = calcTakerFee(cat, bestBid);
      const exitPrice = round4(Math.max(0.001, bestBid * (1 - feeRate)));
      const shares = trade.size_usd / trade.entry_price;
      const pnl = round2(shares * exitPrice - trade.size_usd);
      if (this.store.closeEarly(trade.id, { exitPrice, pnl, reason, closedAt: now })) {
        this.openTrades.delete(trade.id);
        this.earlyExitsCount++;
        const sign = pnl >= 0 ? '+' : '';
        this.logInfo(
          `[BOT:EXIT] ${trade.id} (${reason}) netBid=${exitPrice.toFixed(4)} pnl=${sign}$${pnl.toFixed(2)} | ${tm.question.slice(0, 60)}`,
        );
        this.onWatchEvent?.({
          trigger: 'BOT_EXECUTION',
          reason: `${reason} exited ${trade.id} pnl=${sign}$${pnl.toFixed(2)}`,
          conditionId: tm.conditionId,
          execution: {
            kind: 'EXIT',
            tradeId: trade.id,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            price: exitPrice,
            amountUsd: trade.size_usd,
            pnl,
            question: tm.question,
            trigger: reason,
          },
        });
      }
    } finally {
      this.inFlightExits.delete(trade.id);
    }
  }

  // ─── Continuous 1-Slot Qwen 4 Brain Loop & Timers ──────────────────────────

  private enqueueBrainTask(task: BrainTask): void {
    const existingIdx = this.brainQueue.findIndex(
      (t) => t.conditionId === task.conditionId && t.tradeId === task.tradeId,
    );
    if (existingIdx >= 0) {
      if (task.priority < this.brainQueue[existingIdx].priority) {
        this.brainQueue[existingIdx] = task;
      }
      return;
    }
    if (this.brainQueue.length >= 80 && task.priority >= 3) return;
    this.brainQueue.push(task);
    this.brainQueue.sort((a, b) => a.priority - b.priority || a.queuedAt - b.queuedAt);
  }

  private async runQwenBrainLoop(): Promise<void> {
    while (!this.stopped) {
      const task = this.brainQueue.shift();
      if (!task) {
        await new Promise((r) => setTimeout(r, 1_500));
        continue;
      }

      const tm = this.marketsByCondition.get(task.conditionId);
      if (!tm) continue;

      try {
        await this.calibrateWithQwenBrain(tm, task);
      } catch (err) {
        logger.warn('[QWEN:ERR] Brain task failed', {
          conditionId: task.conditionId,
          err: (err as Error).message,
        });
      }

      await new Promise((r) => setTimeout(r, 250));
    }
  }

  private async calibrateWithQwenBrain(tm: TrackedMarket, task: BrainTask): Promise<void> {
    const now = Date.now();
    const midApprox = tm.lastMid ?? 0.5;
    const [inspectRes, newsRes] = await Promise.allSettled([
      inspectMarketLive(tm.conditionId, { sizeUsd: 40 }),
      this.disableNews
        ? Promise.resolve([] as NewsHeadline[])
        : fetchMarketNewsHeadlines(
            {
              conditionId: tm.conditionId,
              question: tm.question,
              description: tm.description,
              yesPrice: midApprox,
              noPrice: 1 - midApprox,
              volume24hr: tm.volume24hr,
              liquidity: tm.liquidity,
              endDateIso: tm.endDateIso,
            },
            now,
          ),
    ]);
    const report = inspectRes.status === 'fulfilled' ? inspectRes.value : null;
    const headlines = newsRes.status === 'fulfilled' ? newsRes.value : tm.headlines;
    if (!report) return;
    tm.headlines = headlines;

    const board = evaluateStrategyTournament(this.store, { now });
    const armSummary = board
      .map((s) => `${s.name} [${s.status.toUpperCase()} kelly=${s.kellyMultiplier.toFixed(2)}x]: ${s.ruleDirective}`)
      .join('\n');

    const yAsk = report.yes.vwapPrice ?? report.yes.bestAsk;
    const nAsk = report.no.vwapPrice ?? report.no.bestAsk;
    const newsLines =
      headlines.length > 0
        ? headlines.slice(0, 4).map((h) => `- [${h.source}] ${h.title}`).join('\n')
        : '- none in last 3d';

    const spotContext =
      this.spotPrices.BTC > 0
        ? `Live crypto spots: BTC=$${this.spotPrices.BTC} ETH=$${this.spotPrices.ETH} SOL=$${this.spotPrices.SOL}`
        : '';

    const systemPrompt = [
      'You are the continuous real-time Polymarket calibration brain (Paper Mode).',
      'Think concisely (<350 words) and respond ONLY with valid JSON:',
      '{"probability": <float 0.02..0.98>, "confidence": <float 0.0..1.0>, "strategyArm": "<one of the 5 arm names>", "reasoning": "<catalyst + main risk in <=160 chars>"}',
      'Use strategyArm ONLY from: catalyst-news-lag, barrier-vol-quant, endgame-bond, overreaction-fade, macro-consensus-arb.',
    ].join('\n');

    const userPrompt = [
      `Trigger: ${task.reason} | Theme: ${report.theme} | Expiry: ${report.endDateIso ?? '?'} (${report.hoursToExpiry ?? '?'}h left)`,
      `Question: ${report.question}`,
      `YES book: bid=${report.yes.bestBid ?? '-'} ask=${yAsk ?? '-'} effPrice=$${report.yes.effectiveCostWithFee ?? '-'} (slip=${report.yes.slippageBps}bps)`,
      `NO  book: bid=${report.no.bestBid ?? '-'} ask=${nAsk ?? '-'} effPrice=$${report.no.effectiveCostWithFee ?? '-'} (slip=${report.no.slippageBps}bps)`,
      `UMA Risk: ${report.uma.riskLevel} ${report.uma.flags.map((f) => f.code).join(',') || 'NONE'}`,
      spotContext,
      `Recent news:\n${newsLines}`,
      `Rules: ${report.description.replace(/\s+/g, ' ').trim().slice(0, 550)}`,
      `5 Strategy Arms:\n${armSummary}`,
    ]
      .filter(Boolean)
      .join('\n');

    const verdict = await this.queryQwenJson(systemPrompt, userPrompt);
    if (!verdict) return;

    this.qwenCalibrationsCount++;
    const midNow = report.yes.bestBid !== null && report.yes.bestAsk !== null
      ? round4((report.yes.bestBid + report.yes.bestAsk) / 2)
      : tm.lastMid ?? 0.5;

    const fvRow: FairValueRow = {
      condition_id: tm.conditionId,
      question: tm.question,
      yes_token_id: tm.yesTokenId,
      no_token_id: tm.noTokenId,
      fair_prob_yes: verdict.probability,
      confidence: verdict.confidence,
      strategy_arm: verdict.strategyArm,
      theme: report.theme,
      thesis: verdict.reasoning,
      calibrated_mid: midNow,
      updated_at: now,
      expires_at: now + this.fairTtlMs,
    };
    this.store.upsertFairValue(fvRow);
    this.fairValues.set(tm.conditionId, fvRow);

    logger.info(
      `[QWEN:CAL] pYes=${verdict.probability.toFixed(3)} conf=${verdict.confidence.toFixed(2)} arm=${verdict.strategyArm} mktMid=${midNow.toFixed(3)} (${task.reason}) | ${tm.question.slice(0, 58)}`,
    );

    // P0 Stop Re-Audit on bleeding open position
    if (task.tradeId) {
      const openTrade = this.openTrades.get(task.tradeId);
      if (openTrade) {
        const pWin = openTrade.side === 'YES' ? verdict.probability : 1 - verdict.probability;
        const liveBid = openTrade.side === 'YES' ? report.yes.bestBid : report.no.bestBid;
        if (liveBid !== null && pWin < liveBid - 0.02) {
          await this.executeVerifiedEarlyExit(openTrade, tm, 'thesis-broken-reaudit', now);
          return;
        }
      }
    }

    // Attempt immediate L2 entry if live book clears edge right now
    await this.fireEntryFromBot(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes: verdict.probability,
        confidence: verdict.confidence,
        strategyArm: verdict.strategyArm,
        thesis: verdict.reasoning,
        triggerSource: `qwen-${task.reason.split(' ')[0]}`,
      },
      now,
    );
  }

  private async queryQwenJson(systemPrompt: string, userPrompt: string): Promise<BrainVerdict | null> {
    const endpoint = `${this.llmUrl}/chat/completions`;
    const runCall = async (extra: Record<string, unknown>) => {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.llmModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.15,
          ...extra,
        }),
        signal: AbortSignal.timeout(70_000),
      });
      if (!resp.ok) return null;
      const d = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return parseBrainVerdict(d.choices?.[0]?.message?.content ?? '');
    };

    try {
      const primary = await runCall({ max_tokens: 1536 });
      if (primary) return primary;
      return await runCall({
        max_tokens: 400,
        temperature: 0.1,
        chat_template_kwargs: { enable_thinking: false },
      });
    } catch {
      return null;
    }
  }

  private async pollBreakingNewsDeltas(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    const topSlice = Array.from(this.marketsByCondition.values())
      .sort((a, b) => b.volume24hr - a.volume24hr)
      .slice(0, 18);

    for (const tm of topSlice) {
      if (this.stopped) break;
      const headlines = await fetchMarketNewsHeadlines(
        {
          conditionId: tm.conditionId,
          question: tm.question,
          description: tm.description,
          yesPrice: tm.lastMid ?? 0.5,
          noPrice: 1 - (tm.lastMid ?? 0.5),
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          endDateIso: tm.endDateIso,
        },
        now,
      );
      if (headlines.length === 0) continue;

      let prevSeen = this.seenHeadlines.get(tm.conditionId);
      if (!prevSeen) {
        prevSeen = new Set(headlines.map((h) => h.title.toLowerCase()));
        this.seenHeadlines.set(tm.conditionId, prevSeen);
        tm.headlines = headlines;
        continue;
      }

      const fresh = headlines.filter((h) => !prevSeen!.has(h.title.toLowerCase()));
      if (fresh.length > 0) {
        for (const f of fresh) prevSeen.add(f.title.toLowerCase());
        tm.headlines = headlines;
        logger.info(`[NEWS:DELTA] ${fresh.length} new headline(s) for ${tm.question.slice(0, 50)} -> P2 Qwen`);
        this.enqueueBrainTask({
          conditionId: tm.conditionId,
          priority: 2,
          reason: `news-delta: ${fresh[0].title.slice(0, 40)}`,
          queuedAt: now,
        });
      }
    }
  }

  private flushMtmSnapshot(): void {
    const now = Date.now();
    for (const t of this.openTrades.values()) {
      if (t.mtm_price !== null && t.mtm_pnl !== null && t.clv_bps !== null) {
        this.store.updateTradeMtm(t.id, {
          mtmPrice: t.mtm_price,
          mtmPnl: t.mtm_pnl,
          clvBps: t.clv_bps,
          updatedAt: t.mtm_updated_at ?? now,
        });
      }
    }
  }

  private async periodicMaintenance(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    this.flushMtmSnapshot();
    const res = await resolveOpenPaperTrades(this.store, { now });
    if (res.resolved > 0) {
      logger.info(`[SETTLE] Resolved ${res.resolved} open position(s) via CLOB API`);
    }
    this.syncOpenTradesCache();
    const board = evaluateStrategyTournament(this.store, { now });
    await this.autoMutatePrunedArms(board, now);
    await this.refreshSigmaAndSpots();
    await this.refreshMarketUniverse(now);
  }

  private async autoMutatePrunedArms(board: StrategyLeaderboardEntry[], now: number): Promise<void> {
    for (const s of board) {
      const needsMutation =
        s.transition === 'PRUNED_NOW' ||
        (s.status === 'pruned' && s.generation === 1) ||
        (s.status === 'pruned' && s.shadowGenTrades >= 4 && (s.shadowGenAvgClvBps ?? 0) < 0);
      if (!needsMutation) continue;

      const sys = 'Tighten one numeric filter/threshold to fix the failing Polymarket strategy arm. Output JSON ONLY: {"hypothesis":"...","rule":"..."}';
      const usr = `Arm: ${s.name} gen=${s.generation}\nPrune reason: ${s.pruneReason ?? 'negative CLV'}\nCurrent rule: ${s.ruleDirective}`;
      try {
        const resp = await fetch(`${this.llmUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: this.llmModel,
            messages: [
              { role: 'system', content: sys },
              { role: 'user', content: usr },
            ],
            max_tokens: 350,
            temperature: 0.2,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!resp.ok) continue;
        const d = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const txt = (d.choices?.[0]?.message?.content ?? '').trim();
        const st = txt.indexOf('{');
        const en = txt.lastIndexOf('}');
        if (st === -1 || en <= st) continue;
        const parsed = JSON.parse(txt.slice(st, en + 1)) as { hypothesis?: string; rule?: string };
        if (
          typeof parsed.hypothesis === 'string' &&
          parsed.hypothesis.trim().length >= 10 &&
          typeof parsed.rule === 'string' &&
          parsed.rule.trim().length >= 15
        ) {
          const ev = evolveStrategyArm(this.store, {
            strategy: s.name,
            hypothesis: parsed.hypothesis,
            newRule: parsed.rule,
            now,
          });
          logger.info(`[EVOLVE] Mutated pruned arm ${ev.updated.name} -> gen=${ev.updated.generation}`);
        }
      } catch {
        // non-fatal; retry next maintenance cycle
      }
    }
  }

  private logHeartbeat(): void {
    const activeOpen = Array.from(this.openTrades.values()).filter((t) => (t.mode ?? 'active') === 'active');
    const mtmSum = activeOpen.reduce((acc, t) => acc + (t.mtm_pnl ?? 0), 0);
    const stats = this.store.stats();
    const spots = `BTC=$${this.spotPrices.BTC || '-'} ETH=$${this.spotPrices.ETH || '-'} SOL=$${this.spotPrices.SOL || '-'}`;
    logger.info(
      `[STREAM:HEARTBEAT] wsMsgs=${this.wsMessagesCount} binanceTicks=${this.binanceTicksCount} | markets=${this.marketsByCondition.size} fairValues=${this.fairValues.size} qwenQueue=${this.brainQueue.length} | entries(sniper=${this.sniperEntriesCount},barrier=${this.barrierEntriesCount},qwenCal=${this.qwenCalibrationsCount},exits=${this.earlyExitsCount}) | active=${activeOpen.length}/${this.maxOpenPositions} mtm=${mtmSum >= 0 ? '+' : ''}$${mtmSum.toFixed(2)} realized=${stats.totalPnl >= 0 ? '+' : ''}$${stats.totalPnl.toFixed(2)} | ${spots}`,
    );
  }

  /**
   * Run a zero-LLM event-blocking real-time WebSocket watch window.
   * Executes Bot 1 (`ws-fair-sniper`), Bot 2 (`barrier-vol-quant`), live MTM/CLV,
   * and `auto-tp-95c` exits immediately on incoming ticks without making any LLM HTTP call,
   * then returns a compact briefing when a market catalyst or alert warrants Qwen 4 reasoning.
   */
  async runWatchWindow(opts: WatchSensorOptions = {}): Promise<WatchSensorReport> {
    const startMs = Date.now();
    const now = opts.now ?? startMs;
    const timeoutMs = Math.max(500, (opts.timeoutSec ?? 45) * 1000);
    const warmupMs = opts.noWs ? 0 : Math.min(timeoutMs, opts.warmupMs ?? 3500);
    const topK = Math.max(1, Math.min(5, opts.topK ?? 2));
    const enableNews = opts.enableNews ?? true;
    const priorHandoff = readPolySessionHandoff(opts.handoffPath, now);
    const activeSkipMap = priorHandoff.skipMarkets;
    const isMarketActionableCandidate = (
      tm: TrackedMarket,
      curNow: number,
      saturated: Set<string>,
      hasPrunedArm: boolean,
    ): boolean => {
      if (this.store.hasOpenTradeForMarket(tm.conditionId)) return false;
      const skip = activeSkipMap[tm.conditionId];
      if (skip && skip.expiresAt > curNow) return false;
      const fv = this.fairValues.get(tm.conditionId);
      if (fv && fv.expires_at > curNow + 180_000) return false;
      if (saturated.has(tm.theme) && !hasPrunedArm) return false;
      return true;
    };

    ensureTournamentStrategies(this.store, now);
    this.loadCachesFromStore(now);

    const executions: WatchBotExecution[] = [];
    const adverseByTrade = new Map<string, WatchAdverseAlert>();
    const shockedConditions = new Set<string>();
    let resolvedTrigger: WatchTriggerEvent = 'WATCH_TIMEOUT';
    let resolvedReason = `watch window elapsed (${Math.round(timeoutMs / 1000)}s)`;
    const triggeredConditionIds: string[] = [];

    const [resOutcome] = await Promise.all([
      resolveOpenPaperTrades(this.store, { now, fetcher: opts.resolutionFetcher }),
      opts.noWs ? Promise.resolve() : this.refreshSigmaAndSpots(),
      this.refreshMarketUniverse(now),
    ]);
    this.loadCachesFromStore(now);

    if (!opts.noWs) {
      this.connectPolymarketWs();
      this.connectBinanceWs();
    }

    const pushCond = (cid?: string) => {
      if (cid && !triggeredConditionIds.includes(cid)) {
        triggeredConditionIds.push(cid);
      }
    };

    const scoreTrackedCatalyst = (tm: TrackedMarket): number => {
      const mid = tm.lastMid ?? 0.5;
      return computeCatalystScore({
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        yesPrice: mid,
        noPrice: 1 - mid,
        volume24hr: tm.volume24hr,
        liquidity: tm.liquidity,
        endDateIso: tm.endDateIso,
        bestBid: tm.yesBestBid,
        bestAsk: tm.yesBestAsk,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        headlines: tm.headlines,
      });
    };

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (trigger: WatchTriggerEvent, reason: string) => {
        if (done) return;
        done = true;
        resolvedTrigger = trigger;
        resolvedReason = reason;
        clearTimeout(timeoutTimer);
        clearTimeout(warmupTimer);
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
        resolve();
      };
      const onSig = () => finish('WATCH_TIMEOUT', 'signal received');

      this.onWatchEvent = (ev) => {
        if (ev.execution) {
          executions.push(ev.execution);
          pushCond(ev.conditionId);
          if (Date.now() - startMs >= Math.min(1200, warmupMs)) {
            finish('BOT_EXECUTION', ev.reason);
          }
          return;
        }
        if (ev.adverse) {
          adverseByTrade.set(ev.adverse.tradeId, ev.adverse);
          pushCond(ev.conditionId);
          if (Date.now() - startMs >= warmupMs) {
            finish('ADVERSE_OPEN_POSITION', ev.reason);
          }
          return;
        }
        if (ev.trigger === 'WS_PRICE_SHOCK') {
          if (ev.conditionId) shockedConditions.add(ev.conditionId);
          pushCond(ev.conditionId);
          if (Date.now() - startMs >= warmupMs) {
            finish('WS_PRICE_SHOCK', ev.reason);
          }
        }
      };

      const checkPostWarmup = () => {
        if (executions.length > 0) {
          finish('BOT_EXECUTION', `${executions.length} WS bot execution(s)`);
          return;
        }
        if (adverseByTrade.size > 0) {
          const firstAdv = Array.from(adverseByTrade.values())[0];
          finish('ADVERSE_OPEN_POSITION', `open trade ${firstAdv.tradeId} clv=${firstAdv.clvBps}bps`);
          return;
        }
        if (shockedConditions.size > 0) {
          finish('WS_PRICE_SHOCK', `${shockedConditions.size} market WS move >= 3c`);
          return;
        }
        const curNow = opts.now ?? Date.now();
        const scorecardNow = this.store.scorecard(curNow, 2);
        const saturated = new Set(scorecardNow.saturatedThemes);
        const hasPruned = evaluateStrategyTournament(this.store, { now: curNow }).some(
          (s) => s.status === 'pruned',
        );
        const uncalibrated = Array.from(this.marketsByCondition.values())
          .filter((tm) => {
            if (tm.barrierSpec || tm.volume24hr < 10_000) return false;
            return isMarketActionableCandidate(tm, curNow, saturated, hasPruned);
          })
          .sort((a, b) => scoreTrackedCatalyst(b) - scoreTrackedCatalyst(a));

        if (uncalibrated.length > 0) {
          pushCond(uncalibrated[0].conditionId);
          finish(
            'UNCALIBRATED_OR_NEWS_CATALYST',
            `${uncalibrated.length} uncalibrated uncapped catalyst market(s) ready`,
          );
        }
      };

      const timeoutTimer = setTimeout(() => {
        finish('WATCH_TIMEOUT', `watch window elapsed (${Math.round(timeoutMs / 1000)}s)`);
      }, timeoutMs);
      const warmupTimer = setTimeout(checkPostWarmup, warmupMs);
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);
    });

    this.onWatchEvent = undefined;
    await this.flushPendingOps();
    this.flushMtmSnapshot();
    this.stop();

    const finishNow = opts.now ?? Date.now();
    const scorecard = this.store.scorecard(finishNow, 2);
    const leaderboard = evaluateStrategyTournament(this.store, { now: finishNow });

    // Surface any adverse open position already sitting in store even without a fresh WS tick
    for (const trade of this.openTrades.values()) {
      if ((trade.clv_bps ?? 0) <= -1000 && !adverseByTrade.has(trade.id)) {
        const tm = this.marketsByCondition.get(trade.market_id);
        adverseByTrade.set(trade.id, {
          tradeId: trade.id,
          conditionId: trade.market_id,
          mode: trade.mode === 'shadow' ? 'shadow' : 'active',
          strategy: trade.strategy,
          side: trade.side,
          entryPrice: trade.entry_price,
          liqPrice: trade.mtm_price,
          mtmPnl: trade.mtm_pnl,
          clvBps: trade.clv_bps,
          question: tm?.question ?? trade.market_id,
        });
      }
    }

    const saturatedSet = new Set(scorecard.saturatedThemes);
    const hasPrunedArm = leaderboard.some((s) => s.status === 'pruned');
    const triggeredSet = new Set(triggeredConditionIds);
    const poolMarkets = Array.from(this.marketsByCondition.values()).filter((tm) => {
      if (triggeredSet.has(tm.conditionId)) return true;
      return isMarketActionableCandidate(tm, finishNow, saturatedSet, hasPrunedArm);
    });
    const candidatePool =
      poolMarkets.length > 0
        ? poolMarkets
        : Array.from(this.marketsByCondition.values()).filter(
            (tm) => !this.store.hasOpenTradeForMarket(tm.conditionId),
          );

    const rankedMarkets = candidatePool.sort((a, b) => {
      const aTrig = triggeredConditionIds.indexOf(a.conditionId);
      const bTrig = triggeredConditionIds.indexOf(b.conditionId);
      if (aTrig >= 0 && bTrig < 0) return -1;
      if (bTrig >= 0 && aTrig < 0) return 1;
      if (aTrig >= 0 && bTrig >= 0) return aTrig - bTrig;

      const aUncal = !this.fairValues.has(a.conditionId) ? 1 : 0;
      const bUncal = !this.fairValues.has(b.conditionId) ? 1 : 0;
      const aUncap = !saturatedSet.has(a.theme) ? 1 : 0;
      const bUncap = !saturatedSet.has(b.theme) ? 1 : 0;
      if (aUncap !== bUncap) return bUncap - aUncap;
      if (aUncal !== bUncal) return bUncal - aUncal;
      return scoreTrackedCatalyst(b) - scoreTrackedCatalyst(a);
    });

    // Reserve at most 1 capped-theme candidate when a PRUNED arm needs shadow validation
    const picked: TrackedMarket[] = [];
    let cappedPicked = 0;
    for (const tm of rankedMarkets) {
      if (picked.length >= topK) break;
      const isTrig = triggeredSet.has(tm.conditionId);
      if (!isTrig && saturatedSet.has(tm.theme)) {
        if (!hasPrunedArm || cappedPicked >= 1) continue;
        cappedPicked++;
      }
      picked.push(tm);
    }
    const selected = picked.length > 0 ? picked : rankedMarkets.slice(0, topK);
    const inspectMarket = opts.inspectFn ?? ((cid: string, iOpts?: InspectMarketOptions) => inspectMarketLive(cid, iOpts));
    const fetchNews =
      opts.newsFetcher ??
      ((gm: GammaBinaryMarket, t: number) => fetchMarketNewsHeadlines(gm, t));

    const focusResults = await Promise.allSettled(
      selected.map(async (tm): Promise<WatchCandidateBrief> => {
        const midApprox = tm.lastMid ?? 0.5;
        const gm: GammaBinaryMarket = {
          conditionId: tm.conditionId,
          question: tm.question,
          description: tm.description,
          yesPrice: midApprox,
          noPrice: 1 - midApprox,
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          endDateIso: tm.endDateIso,
          bestBid: tm.yesBestBid,
          bestAsk: tm.yesBestAsk,
          yesTokenId: tm.yesTokenId,
          noTokenId: tm.noTokenId,
        };
        const [insp, headlines] = await Promise.all([
          inspectMarket(tm.conditionId, { sizeUsd: 35, now: finishNow }),
          enableNews ? fetchNews(gm, finishNow) : Promise.resolve([] as NewsHeadline[]),
        ]);
        const fv = this.fairValues.get(tm.conditionId);
        const reasonTag = shockedConditions.has(tm.conditionId)
          ? 'ws-shock'
          : !fv
            ? 'uncalibrated'
            : fv.expires_at <= finishNow + 180_000
              ? 'ttl-expiring'
              : 'refresh';
        return {
          conditionId: tm.conditionId,
          question: insp.question || tm.question,
          theme: insp.theme || tm.theme,
          triggerReason: reasonTag,
          catalystScore: Number(scoreTrackedCatalyst(tm).toFixed(2)),
          endDateIso: insp.endDateIso ?? tm.endDateIso,
          hoursToExpiry: insp.hoursToExpiry,
          wsYesBid: tm.yesBestBid,
          wsYesAsk: tm.yesBestAsk,
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          fairProbYes: fv?.fair_prob_yes ?? null,
          fairTtlMin: fv ? Math.max(0, Math.round((fv.expires_at - finishNow) / 60_000)) : null,
          umaRiskLevel: insp.uma.riskLevel,
          umaFlags: insp.uma.flags.map((f) => f.code),
          yes: insp.yes,
          no: insp.no,
          headlines: headlines.slice(0, 3),
          rulesSnippet: (insp.description || tm.description).replace(/\s+/g, ' ').trim().slice(0, 420),
        };
      }),
    );

    const focusMarkets: WatchCandidateBrief[] = [];
    for (const r of focusResults) {
      if (r.status === 'fulfilled') focusMarkets.push(r.value);
    }

    return {
      timestamp: new Date(finishNow).toISOString(),
      trigger: resolvedTrigger,
      triggerReason: resolvedReason,
      elapsedMs: Math.max(0, Date.now() - startMs),
      wsMessages: this.wsMessagesCount,
      binanceTicks: this.binanceTicksCount,
      trackedMarkets: this.marketsByCondition.size,
      spotPrices: { ...this.spotPrices },
      resolution: resOutcome,
      scorecard,
      leaderboard,
      executions,
      adverseAlerts: Array.from(adverseByTrade.values()),
      focusMarkets,
    };
  }
}

/**
 * Run a zero-LLM event-blocking WebSocket sensor session for interactive Claude Code CLI.
 */
export async function runRealtimeWatchSensor(
  store: SqlitePaperStore,
  opts: WatchSensorOptions = {},
): Promise<WatchSensorReport> {
  const streamer = new PolyRealtimeStreamer(store, {
    maxMarkets: opts.maxMarkets ?? 80,
    minEdge: opts.minEdge ?? 0.05,
    minConfidence: opts.minConfidence ?? 0.6,
    bankrollUsd: opts.bankrollUsd ?? 1000,
    maxOpenPositions: opts.maxOpenPositions ?? 20,
    disableNews: opts.enableNews === false,
    disableBinanceWs: opts.noWs === true,
    silentLogs: true,
    marketFetcher: opts.marketFetcher,
    batchBooksFetcher: opts.batchBooksFetcher,
  });
  return streamer.runWatchWindow(opts);
}

/**
 * Calibrate and persist a fair-value target in `poly_fair_values` so the sub-second
 * WebSocket sniper (`ws-fair-sniper`) executes immediately when CLOB asks cross edge.
 */
export async function armMarketFairValue(
  store: SqlitePaperStore,
  input: ArmFairValueInput,
): Promise<FairValueRow> {
  const now = input.now ?? Date.now();
  const conditionId = input.conditionId.trim();
  if (!conditionId) {
    throw new Error('--market <conditionId> is required');
  }
  if (!Number.isFinite(input.pYes) || input.pYes <= 0.01 || input.pYes >= 0.99) {
    throw new Error(`--prob must be in (0.01, 0.99) (got ${input.pYes})`);
  }
  if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) {
    throw new Error(`--confidence must be in [0, 1] (got ${input.confidence})`);
  }
  const arm = input.strategyArm.trim().toLowerCase();
  const validArms = new Set(DEFAULT_STRATEGY_ARMS.map((a) => a.name));
  if (!validArms.has(arm)) {
    throw new Error(
      `--strategy must be one of: ${Array.from(validArms).join(', ')} (got "${input.strategyArm}")`,
    );
  }
  const thesis = input.thesis.trim();
  if (thesis.length < 10) {
    throw new Error('--thesis must be at least 10 characters');
  }
  const ttlMin = input.ttlMin ?? 30;
  if (!Number.isFinite(ttlMin) || ttlMin <= 0) {
    throw new Error(`--ttl-min must be positive (got ${ttlMin})`);
  }

  const inspectFn =
    input.inspectFn ?? ((cid: string, iOpts?: InspectMarketOptions) => inspectMarketLive(cid, iOpts));
  const clobFetcher = input.clobMarketFetcher ?? fetchClobMarketMeta;

  const [report, clobMeta] = await Promise.all([
    inspectFn(conditionId, { sizeUsd: 25, now }),
    clobFetcher(conditionId),
  ]);

  const tokens = clobMeta?.tokens ?? [];
  const yTok = tokens.find((t) => t.outcome.trim().toLowerCase() === 'yes')?.token_id ?? '';
  const nTok = tokens.find((t) => t.outcome.trim().toLowerCase() === 'no')?.token_id ?? '';
  if (!yTok || !nTok) {
    throw new Error(`Unable to resolve YES/NO CLOB token IDs for conditionId=${conditionId}`);
  }

  const mid =
    report.yes.bestBid !== null && report.yes.bestAsk !== null
      ? round4((report.yes.bestBid + report.yes.bestAsk) / 2)
      : report.yes.bestAsk ?? report.yes.bestBid ?? 0.5;

  // PM-01 guard: reject thesis/side probability inversions before arming the WS sniper.
  const yesAskForGuard = report.yes.bestAsk ?? null;
  const inversion = validateThesisSideConsistency(thesis, input.pYes, yesAskForGuard);
  if (inversion) {
    throw new Error(`set-fair-value rejected: ${inversion}`);
  }
  // PM-01 guard: reject implausible raw edge between pYes and live YES ask (>35%).
  if (yesAskForGuard !== null) {
    const rawEdge = input.pYes - yesAskForGuard;
    if (rawEdge > MAX_PLAUSIBLE_RAW_EDGE) {
      throw new Error(
        `set-fair-value rejected: rawEdge ${(rawEdge * 100).toFixed(1)}% > ${(MAX_PLAUSIBLE_RAW_EDGE * 100).toFixed(0)}% plausible cap (prob/side inversion suspected)`,
      );
    }
  }

  const row: FairValueRow = {
    condition_id: conditionId,
    question: report.question || clobMeta?.question || conditionId,
    yes_token_id: yTok,
    no_token_id: nTok,
    fair_prob_yes: round4(input.pYes),
    confidence: round2(input.confidence),
    strategy_arm: arm,
    theme: report.theme,
    thesis: thesis.slice(0, 300),
    calibrated_mid: mid,
    updated_at: now,
    expires_at: now + Math.round(ttlMin * 60_000),
  };

  store.upsertFairValue(row);
  return row;
}

/** Read live cross-session PolyKit handoff contract, pruning expired skipMarket cooldowns. */
export function readPolySessionHandoff(
  filePath = DEFAULT_POLY_HANDOFF_PATH,
  nowMs = Date.now(),
): PolySessionHandoff {
  const fallback: PolySessionHandoff = {
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: 0,
    sessionSeq: 0,
    lastMode: 'watch',
    lastSummary: 'No prior /poly-live cycle recorded yet',
    tradesEnteredLastTurn: 0,
    consecutiveZeroTradeTurns: 0,
    recommendedNextMode: 'watch',
    watchPositions: [],
    skipMarkets: {},
    firstSafeStep: 'Run poly-ledger watch --timeout 35 --top 2 to listen for live WS triggers',
  };
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PolySessionHandoff>;
    const rawSkips = parsed.skipMarkets ?? {};
    const activeSkips: Record<string, PolySkipEntry> = {};
    for (const [cid, entry] of Object.entries(rawSkips)) {
      if (entry && typeof entry.expiresAt === 'number' && entry.expiresAt > nowMs) {
        activeSkips[cid] = entry;
      }
    }
    return {
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : fallback.updatedAt,
      updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : 0,
      sessionSeq: typeof parsed.sessionSeq === 'number' ? parsed.sessionSeq : 0,
      lastMode: parsed.lastMode === 'deep-tournament' ? 'deep-tournament' : 'watch',
      lastSummary: typeof parsed.lastSummary === 'string' ? parsed.lastSummary : fallback.lastSummary,
      tradesEnteredLastTurn:
        typeof parsed.tradesEnteredLastTurn === 'number' ? parsed.tradesEnteredLastTurn : 0,
      consecutiveZeroTradeTurns:
        typeof parsed.consecutiveZeroTradeTurns === 'number' ? parsed.consecutiveZeroTradeTurns : 0,
      recommendedNextMode:
        parsed.recommendedNextMode === 'deep-tournament' ? 'deep-tournament' : 'watch',
      watchPositions: Array.isArray(parsed.watchPositions) ? parsed.watchPositions : [],
      skipMarkets: activeSkips,
      firstSafeStep:
        typeof parsed.firstSafeStep === 'string' && parsed.firstSafeStep.trim()
          ? parsed.firstSafeStep
          : fallback.firstSafeStep,
    };
  } catch {
    return fallback;
  }
}

/**
 * Persist end-of-turn output as next turn's input with automatic watch -> deep-tournament
 * escalation after consecutive zero-trade watch cycles.
 */
export function writePolySessionHandoff(
  input: WritePolyHandoffInput,
  filePath = DEFAULT_POLY_HANDOFF_PATH,
  nowMs = Date.now(),
): PolySessionHandoff {
  const prev = readPolySessionHandoff(filePath, nowMs);
  const lastMode: PolyRunMode = input.lastMode ?? 'watch';
  const entered = Math.max(0, Math.floor(input.tradesEnteredLastTurn ?? 0));
  const consecutiveZeroTradeTurns = entered > 0 ? 0 : prev.consecutiveZeroTradeTurns + 1;

  let recommendedNextMode: PolyRunMode;
  if (input.recommendedNextMode && input.recommendedNextMode !== 'auto') {
    recommendedNextMode = input.recommendedNextMode;
  } else if (lastMode === 'deep-tournament') {
    recommendedNextMode = 'watch';
  } else if (consecutiveZeroTradeTurns >= 2) {
    recommendedNextMode = 'deep-tournament';
  } else {
    recommendedNextMode = 'watch';
  }

  const skipTtlMs = Math.max(1, input.skipTtlMin ?? 30) * 60_000;
  const mergedSkips: Record<string, PolySkipEntry> = { ...prev.skipMarkets };
  for (const rawCid of input.skipMarketIds ?? []) {
    const cid = rawCid.trim();
    if (!cid) continue;
    mergedSkips[cid] = {
      expiresAt: nowMs + skipTtlMs,
      reason: (input.skipReason ?? 'skipped-low-edge').slice(0, 80),
    };
  }

  const next: PolySessionHandoff = {
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs,
    sessionSeq: prev.sessionSeq + 1,
    lastMode,
    lastSummary: input.lastSummary.trim().slice(0, 400),
    tradesEnteredLastTurn: entered,
    consecutiveZeroTradeTurns,
    recommendedNextMode,
    watchPositions: (input.watchPositions ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 10),
    skipMarkets: mergedSkips,
    firstSafeStep: input.firstSafeStep.trim().slice(0, 320),
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}
