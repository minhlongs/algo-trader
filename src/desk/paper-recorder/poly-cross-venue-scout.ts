/**
 * poly-cross-venue-scout.ts — ALPHA-04 Scout-Packet Cross-Venue Price-Transfer Adapter (<200 LOC).
 *
 * Maps scout-packet market data (Polymarket CLOB inspection + Kalshi public-REST intel) into the
 * Engine A contracts (PolymarketTargetBook + VenueL2Quote) and runs evaluateCrossVenueTransfer
 * with ZERO candles/OHLCV. Fail-closed: malformed or missing books/quotes produce SKIP rows,
 * never fabricated signals.
 */

import { evaluateCrossVenueTransfer } from './poly-cross-venue-transfer-engine';
import type {
  CrossVenueTransferSignal,
  OracleClass,
  PolymarketTargetBook,
  VenueL2Quote,
} from './poly-cross-venue-types';

/** Kalshi public-REST quote as surfaced by fetchCrossVenueIntel (top-of-book may be null). */
export interface ScoutCrossVenueIntelQuote {
  ticker: string;
  title: string;
  yesBid: number | null;
  yesAsk: number | null;
  closeTime: string | null;
}

/** Per-candidate scout input: live Polymarket book + UMA risk + best-effort Kalshi match. */
export interface ScoutCrossVenueInput {
  conditionId: string;
  question: string;
  endDateIso: string | null;
  yesBestBid: number | null;
  yesBestAsk: number | null;
  yesBidDepthUsd: number | null;
  yesAskDepthUsd: number | null;
  yesObi4c: number | null;
  tapeImbalance: number | null;
  tapeDominantSide: 'YES' | 'NO' | 'NEUTRAL' | null;
  umaRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  kalshi: ScoutCrossVenueIntelQuote | null;
}

export interface ScoutCrossVenueRow {
  conditionId: string;
  question: string;
  signal: CrossVenueTransferSignal | null;
  skipReason: string | null;
}

/** HIGH UMA risk is subjective-resolved → fail-closed ORACLE_INCOMPATIBLE inside the engine. */
function mapUmaRiskToOracleClass(risk: 'LOW' | 'MEDIUM' | 'HIGH'): OracleClass {
  return risk === 'HIGH' ? 'UMA_SUBJECTIVE' : 'UMA_OBJECTIVE';
}

function parseIsoToMs(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function finitePositiveDepth(v: number | null): number {
  return v !== null && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Builds the Polymarket target book; null when the top-of-book is unusable (fail-closed). */
export function buildScoutTargetBook(input: ScoutCrossVenueInput, nowMs: number): PolymarketTargetBook | null {
  const { yesBestBid: bid, yesBestAsk: ask } = input;
  if (bid === null || ask === null || !Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  if (bid <= 0 || ask >= 1 || ask < bid) return null;
  return {
    conditionId: input.conditionId,
    title: input.question,
    yesBid: bid,
    yesAsk: ask,
    yesBidSizeUsd: finitePositiveDepth(input.yesBidDepthUsd),
    yesAskSizeUsd: finitePositiveDepth(input.yesAskDepthUsd),
    closeTimeMs: parseIsoToMs(input.endDateIso),
    oracleClass: mapUmaRiskToOracleClass(input.umaRiskLevel),
    yesObi4c: input.yesObi4c !== null && Number.isFinite(input.yesObi4c) ? input.yesObi4c : 0,
    tapeImbalance: input.tapeImbalance !== null && Number.isFinite(input.tapeImbalance) ? input.tapeImbalance : null,
    tapeDominantSide: input.tapeDominantSide ?? null,
    observedAtMs: nowMs,
  };
}

/** Builds the Kalshi reference L2 quote; null when top-of-book is absent (public REST may omit it). */
export function buildKalshiVenueQuote(kalshi: ScoutCrossVenueIntelQuote | null, nowMs: number): VenueL2Quote | null {
  if (!kalshi) return null;
  const { yesBid: bid, yesAsk: ask } = kalshi;
  if (bid === null || ask === null || !Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  if (bid <= 0 || ask >= 1 || ask < bid) return null;
  return {
    venue: 'kalshi',
    contractId: kalshi.ticker,
    title: kalshi.title,
    yesBid: bid,
    yesAsk: ask,
    yesBidSizeUsd: null,
    yesAskSizeUsd: null,
    observedAtMs: nowMs,
    closeTimeMs: parseIsoToMs(kalshi.closeTime),
    oracleClass: 'CFTC_REGULATED',
    reliability: 0.95,
  };
}

/**
 * Runs Engine A for one scout candidate. Always returns a row: `signal` when the transfer engine
 * produced an actionable mode, otherwise `skipReason` carries the BAT_CHIEN veto / structural skip.
 */
export function evaluateScoutCrossVenueTransfer(
  input: ScoutCrossVenueInput,
  nowMs: number,
  opts: { maxQuoteAgeMs?: number; minMakerEdgeBps?: number } = {},
): ScoutCrossVenueRow {
  const base = { conditionId: input.conditionId, question: input.question };
  const target = buildScoutTargetBook(input, nowMs);
  if (!target) return { ...base, signal: null, skipReason: 'INVALID_TARGET_BOOK' };
  const ref = buildKalshiVenueQuote(input.kalshi, nowMs);
  if (!ref) return { ...base, signal: null, skipReason: 'NO_KALSHI_TOP_OF_BOOK' };

  const signal = evaluateCrossVenueTransfer(target, [ref], {
    nowMs,
    ...(opts.maxQuoteAgeMs !== undefined ? { maxQuoteAgeMs: opts.maxQuoteAgeMs } : {}),
    ...(opts.minMakerEdgeBps !== undefined ? { minMakerEdgeBps: opts.minMakerEdgeBps } : {}),
  });
  if (signal.mode === 'BAT_CHIEN') {
    return { ...base, signal: null, skipReason: signal.vetoReason ?? 'BAT_CHIEN' };
  }
  return { ...base, signal, skipReason: null };
}

/** Scout-packet formatter: one compact line per candidate (zero-candle transfer verdict). */
export function formatScoutCrossVenueLine(row: ScoutCrossVenueRow): string {
  if (!row.signal) return `   - ${row.conditionId} SKIP(${row.skipReason ?? 'NO_SIGNAL'})`;
  const s = row.signal;
  const fair = s.fairProbYes === null ? 'na' : s.fairProbYes.toFixed(3);
  const limit = s.makerLimitPrice === null ? 'na' : s.makerLimitPrice.toFixed(3);
  const tox = s.toxicity.toxicityScore.toFixed(2);
  return `   - ${row.conditionId} ${s.mode} ${s.side} fair=${fair} polyMicro=${s.polyMicroYes.toFixed(3)} edge=${s.transferEdgeBps}bps limit=${limit} refs=${s.eligibleRefCount} tox=${tox}`;
}