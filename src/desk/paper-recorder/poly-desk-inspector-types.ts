/**
 * PolyKit Desk Inspector — shared type definitions.
 *
 * Pure TypeScript interfaces for orderbook levels, VWAP summaries, market tape,
 * UMA resolution scans, and inspection reports. Extracted to keep the main
 * analysis module under the 320 LOC modularization threshold.
 */

import type { PolymarketCategory } from '../polymarket/polymarket-fee-calculator';

/** Raw orderbook level from CLOB API (price and size may be string or number). */
export interface RawBookLevel {
  price: string | number;
  size: string | number;
}

/** Computed VWAP and execution metrics for one side (bid or ask) of a binary market. */
export interface VwapSideSummary {
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  vwapPrice: number | null;
  filledUsd: number;
  filledShares: number;
  unfilledUsd: number;
  sufficientDepth: boolean;
  depthWithin4cUsd: number;
  bidDepthWithin4cUsd: number;
  obi4c: number;
  microPrice: number | null;
  microLeadBps: number;
  executionRegime: 'TAKER_OK' | 'PASSIVE_SNIPER_ONLY';
  slippageBps: number;
  takerFeeRate: number;
  effectiveCostWithFee: number | null;
  minRequiredWinProb: number | null;
}

/** Raw trade from Data API v2 `/v2/trades` endpoint. */
export interface RawDataApiTrade {
  proxy_wallet?: string;
  side?: string;
  outcome?: string;
  condition_id?: string;
  size?: number | string;
  price?: number | string;
  timestamp?: number | string;
}

/** Summary of recent trade flow: aggressive YES/NO USD, whale prints, dominant side. */
export interface MarketTapeSummary {
  tradeCount: number;
  yesAggressiveUsd: number;
  noAggressiveUsd: number;
  tapeImbalance: number;
  whalePrints500Count: number;
  largestPrintUsd: number;
  dominantSide: 'YES' | 'NO' | 'NEUTRAL';
  lastTradeAgeSec: number | null;
}

/** UMA resolution trap flag (code + detail string). */
export interface UmaTrapFlag {
  code: string;
  detail: string;
}

/** UMA resolution scan result: risk level, flags, and inferred theme. */
/** Hard subjective UMA phrases that must NEVER be exempted, even for shadow sports boilerplate. */
export const HARD_SUBJECTIVE_WORDING_RE = /\b(discretion|industry downturn|significant)\b/i;

const SUBJECTIVE_WORDING_BOILERPLATE_RE = /\bconsensus of credible\b/i;

export interface UmaResolutionScan {
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  flags: UmaTrapFlag[];
  theme: string;
}

/** Full market inspection report: metadata, orderbook VWAP, UMA scan, and tape. */
export interface MarketInspectionReport {
  conditionId: string;
  question: string;
  description: string;
  endDateIso: string | null;
  hoursToExpiry: number | null;
  velocityDays: number | null;
  category: PolymarketCategory;
  theme: string;
  targetSizeUsd: number;
  yesTokenId?: string;
  noTokenId?: string;
  yes: VwapSideSummary;
  no: VwapSideSummary;
  uma: UmaResolutionScan;
  tape: MarketTapeSummary | null;
}

/** CLOB market metadata from `GET /markets/{condition_id}`. */
export interface ClobMarketMeta {
  condition_id?: string;
  question?: string;
  description?: string;
  end_date_iso?: string | null;
  closed?: boolean;
  tokens?: Array<{ token_id: string; outcome: string; price?: number }>;
}

/** Options for `inspectMarketLive`: size, time, fetchers, and tape toggle. */
export interface InspectMarketOptions {
  sizeUsd?: number;
  now?: number;
  minEdge?: number;
  includeTape?: boolean;
  clobMarketFetcher?: (conditionId: string) => Promise<ClobMarketMeta | null>;
  gammaDescriptionFetcher?: (conditionId: string) => Promise<{ question?: string; description?: string; endDate?: string } | null>;
  clobBookFetcher?: (tokenId: string) => Promise<{ bids?: RawBookLevel[]; asks?: RawBookLevel[] } | null>;
  tapeFetcher?: (conditionId: string) => Promise<RawDataApiTrade[]>;
}

/** Canonical correlation theme bucket to prevent hidden cluster over-betting. */
export function inferMarketTheme(question: string, description = ''): string {
  const q = ` ${question.toLowerCase()} `;
  const full = `${q} ${description.toLowerCase().slice(0, 300)} `;
  // Match on the question title first so resolution-source Boilerplate doesn't hijack theme
  if (/\b(bitcoin|btc)\b/.test(q)) return 'btc';
  if (/\b(ethereum|eth|solana|sol|xrp|doge|crypto|altcoin)\b/.test(q)) return 'eth-crypto';
  if (/\b(fed|fomc|bank of england|boe|ecb|boj|interest rate|interest rates|bps|rate cut|rate hike|central bank)\b/.test(q)) {
    return 'central-banks';
  }
  if (/\b(shutdown|debt ceiling|appropriations|tariff|tariffs|fiscal|treasury)\b/.test(q)) return 'us-fiscal';
  if (/\b(israel|iran|ukraine|russia|gaza|ceasefire|taiwan|china|nato|strike|invasion|war)\b/.test(q)) return 'geopolitics';
  if (/\b(ai\b|artificial intelligence|openai|nvidia|nvda|h100|gpu|ornn|gpt|claude|gemini|chip)\b/.test(q)) return 'ai-tech';
  if (/\b(trump|biden|senate|house|congress|election|governor|mayor|poll|impeach)\b/.test(q)) return 'us-politics';
  if (/\b(s&p|sp500|nasdaq|recession|cpi|inflation|gdp|unemployment|nonfarm)\b/.test(q)) return 'equities-macro';
  if (/\b(movie|grossing|box office|oscar|grammy|nba|nfl|fifa|ufc|super bowl|avengers)\b/.test(q)) return 'culture-sports';
  if (/\b(bitcoin|btc)\b/.test(full)) return 'btc';
  return 'other';
}

/** Deterministic UMA & resolution wording trap detector (zero LLM calls). */
export function scanUmaResolutionTraps(
  question: string,
  description: string,
  endDateIso: string | null,
  nowMs = Date.now(),
): UmaResolutionScan {
  const text = `${question}\n${description}`;
  const flags: UmaTrapFlag[] = [];

  if (/\b(1[- ]minute candle|\b1m\b|any candle|final\s+"?(low|high)"?\s+price)\b/i.test(text)) {
    flags.push({
      code: 'INTRADAY_CANDLE_TOUCH',
      detail: 'Resolves on intraday 1m wick High/Low touch (not daily close) — flash wicks settle immediately.',
    });
  }
  if (/\b(11:59\s*PM\s*ET|\bET\b|\bEST\b|\bEDT\b|\bUTC\b)\b/.test(text)) {
    flags.push({
      code: 'TIMEZONE_CUTOFF',
      detail: 'Explicit timezone cutoff present — verify ET vs UTC boundary before deadline.',
    });
  }
  let hoursUntilEnd: number | null = null;
  if (endDateIso) {
    const endMs = Date.parse(endDateIso);
    if (Number.isFinite(endMs) && endMs - nowMs > 0 && endMs - nowMs <= 24 * 3_600_000) {
      hoursUntilEnd = (endMs - nowMs) / 3_600_000;
      flags.push({
        code: 'IMMINENT_EXPIRY_24H',
        detail: 'Expires within <24h — verify exact event schedule and oracle reporting lag.',
      });
    }
  }
  if (/\b(at least (two|three|four)|all of the following|arithmetic mean|index value)\b/i.test(text)) {
    flags.push({
      code: 'MULTI_CONDITION_OR_INDEX',
      detail: 'Composite basket or arithmetic index average — compute exact remaining-day math.',
    });
  }
  if (HARD_SUBJECTIVE_WORDING_RE.test(text) || SUBJECTIVE_WORDING_BOILERPLATE_RE.test(text)) {
    flags.push({
      code: 'SUBJECTIVE_WORDING',
      detail: 'Contains discretionary/consensus phrasing — require wider margin of safety.',
    });
  }
  if (description.trim().length < 50) {
    flags.push({
      code: 'SPARSE_RULES',
      detail: 'Resolution description <50 chars — inspect primary Gamma page before trading.',
    });
  }

  // Objective oracle rules:
  // - SUBJECTIVE_WORDING / SPARSE_RULES / ultra-imminent (<2h) expiry remain HIGH.
  // - IMMINENT_EXPIRY_24H with >=2h left on an objective oracle is MEDIUM (not TUYET_DIA).
  // - TIMEZONE_CUTOFF alone (standard ET/UTC phrasing) stays LOW while preserved in flags.
  const hasSubjectiveOrSparse = flags.some((f) => f.code === 'SUBJECTIVE_WORDING' || f.code === 'SPARSE_RULES');
  const hasUltraImminent = hoursUntilEnd !== null && hoursUntilEnd < 2;
  const nonBenignFlags = flags.filter((f) => f.code !== 'TIMEZONE_CUTOFF');
  const riskLevel: UmaResolutionScan['riskLevel'] =
    hasSubjectiveOrSparse || hasUltraImminent || nonBenignFlags.length >= 3
      ? 'HIGH'
      : nonBenignFlags.length >= 1
        ? 'MEDIUM'
        : 'LOW';

  return {
    riskLevel,
    flags,
    theme: inferMarketTheme(question, description),
  };
}