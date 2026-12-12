/**
 * Gamma market parsing + question-stem extraction for the Western alpha engines.
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 */

import { inferMarketTheme } from './poly-desk-inspector';
import type { RawGammaMarket } from './poly-western-alpha-types';
import { parseJsonOrArray, round4, toNum } from './poly-western-alpha-math';

export interface ParsedBinaryMarket {
  conditionId: string;
  question: string;
  description: string;
  eventTitle: string;
  theme: string;
  yesMid: number;
  noMid: number;
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  liquidity: number;
  volume24hr: number;
  endDateIso: string;
  endMs: number;
  hoursToExpiry: number;
}

/**
 * Strict binary-market parser: only active, open, 2-outcome Yes/No markets with a
 * finite mid inside (0.005, 0.995), >2h to expiry, and a non-empty question survive.
 */
export function parseBinaryMarket(
  m: RawGammaMarket,
  eventTitle: string,
  fallbackEndDate: string | undefined,
  now: number,
): ParsedBinaryMarket | null {
  if (!m.active || m.closed || !m.conditionId) return null;
  const outcomes = parseJsonOrArray(m.outcomes).map((o) => String(o).trim().toLowerCase());
  if (outcomes.length !== 2 || outcomes[0] !== 'yes' || outcomes[1] !== 'no') return null;

  const prices = parseJsonOrArray(m.outcomePrices).map((p) => Number(p));
  if (prices.length < 2 || !Number.isFinite(prices[0]) || prices[0] <= 0.005 || prices[0] >= 0.995) {
    return null;
  }

  const endDateIso = (m.endDate || fallbackEndDate || '').trim();
  const endMs = endDateIso ? Date.parse(endDateIso) : NaN;
  if (!Number.isFinite(endMs) || endMs <= now) return null;

  const hoursToExpiry = Number(((endMs - now) / 3_600_000).toFixed(1));
  if (hoursToExpiry <= 2) return null;

  const question = (m.question || '').trim();
  const description = (m.description || '').trim();
  if (!question) return null;

  const yesMid = round4(prices[0]);
  const rawNoPrice = prices[1];
  const noMid = round4(
    Number.isFinite(rawNoPrice) && rawNoPrice > 0.005 && rawNoPrice < 0.995
      ? rawNoPrice
      : 1 - yesMid,
  );
  const rawBid = toNum(m.bestBid);
  const rawAsk = toNum(m.bestAsk);
  const bestBid = rawBid !== null && rawBid > 0 && rawBid < 1 ? rawBid : null;
  const bestAsk = rawAsk !== null && rawAsk > 0 && rawAsk < 1 ? rawAsk : null;
  const spread =
    bestBid !== null && bestAsk !== null && bestAsk >= bestBid
      ? round4(bestAsk - bestBid)
      : null;

  return {
    conditionId: m.conditionId.trim(),
    question,
    description,
    eventTitle: eventTitle.trim() || question,
    theme: inferMarketTheme(question, description),
    yesMid,
    noMid,
    bestBid,
    bestAsk,
    spread,
    liquidity: Math.max(0, toNum(m.liquidity) ?? 0),
    volume24hr: Math.max(0, toNum(m.volume24hr) ?? 0),
    endDateIso,
    endMs,
    hoursToExpiry,
  };
}

/**
 * Extracts an upward strike threshold ("above/over/reach/hit/exceed $X[k|m|b]")
 * from a question. Downward phrasing (below/under/dip/.../<=) never matches.
 */
export function extractUpwardThreshold(question: string): { stem: string; strike: number } | null {
  if (/\b(?:below|under|dip|drop|less than|at most|lower than|not reach|never reach|not exceed|fail to)\b|<=/i.test(question)) {
    return null;
  }
  const re = /(?:above|over|reach|hit|exceed|>=|>)\s*\$?\s*([\d,]+(?:\.\d+)?)\s*([kmb])?\b/i;
  const m = re.exec(question);
  if (!m) return null;
  const base = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(base) || base <= 0) return null;
  const unit = (m[2] || '').toLowerCase();
  const mult = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : unit === 'b' ? 1_000_000_000 : 1;
  const strike = base * mult;
  const stem = question
    .replace(m[0], '<THRESHOLD>')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return { stem, strike };
}

/** Extracts a calendar-deadline stem ("by/before/on or before <Month> <day>[, <year>]"). */
export function extractCalendarStem(question: string): string | null {
  const re = /\b(?:by|before|on or before)\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:,?\s*\d{4})?\b/i;
  const m = re.exec(question);
  if (!m) return null;
  return question
    .replace(m[0], '<DEADLINE>')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}
