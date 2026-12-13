/**
 * h3-maker-data-hygiene.ts — Cross-Venue Funding Data Hygiene & Anti-Self-Hedge Guard (< 200 LOC).
 *
 * Track B (H3_MAKER Wave 1) deterministic input hygiene for the multi-asset shadow sleeve.
 * Strictly 100% Paper/Shadow: pure functions, zero I/O, zero live order authority.
 * Root cause (H3-MAKER-SHADOW-01): the shadow ledger recorded a same-venue self-hedge
 * (`SHORT_HYPERLIQUID_LONG_HYPERLIQUID`) because venue comparison was case-sensitive and
 * quote freshness was never validated. Fail-closed: never coerces NaN→0, never assumes fresh.
 *  - `sanitizeFundingSnapshot`: drops malformed/non-finite/timestamp-less quotes, normalizes
 *    venue/symbol keys, dedupes per (symbol, venue) keeping freshest, rejects stale/future-dated.
 *  - `guardCrossVenuePair`: rejects `venueA === venueB` self-hedges (trim+lower normalized),
 *    cross-symbol legs, non-finite rates, missing timestamps, and stale quotes.
 */

/** Raw funding quote as it arrives from feeds or `--input` snapshot JSON. */
export interface RawFundingQuote {
  readonly venueId: string;
  readonly symbol: string;
  readonly fundingRate: number;
  readonly fundingIntervalHours: number;
  readonly markPrice: number;
  readonly takerFeeRate: number;
  /** Observation epoch ms. REQUIRED: a quote without a finite timestamp is rejected
   *  (MISSING_TIMESTAMP) — fail-closed, freshness is never assumed. */
  readonly observedAtMs: number;
}

/** Hygiene-validated quote ready for sleeve evaluation. */
export interface SanitizedFundingQuote extends RawFundingQuote {}

export interface FundingSnapshotHygieneOptions {
  /** Reject quotes older than this many ms relative to `nowMs` (default 15 min).
   *  Values <= 0 fall back to the default; "reject everything" is not expressible. */
  readonly maxQuoteAgeMs?: number;
  /** Deterministic evaluation clock (epoch ms). Defaults to `Date.now()` at call time. */
  readonly nowMs?: number;
}

export interface SanitizedFundingSnapshot {
  readonly quotes: readonly SanitizedFundingQuote[];
  /** Rows dropped for data-quality reasons (sum of `rejectionReasons` values);
   *  dedupe losers are counted separately in `dedupedCount`. */
  readonly rejectedCount: number;
  readonly dedupedCount: number;
  readonly rejectionReasons: Readonly<Record<string, number>>;
}

export type CrossVenueGuardVerdict =
  | { readonly ok: true; readonly shortVenueId: string; readonly longVenueId: string }
  | {
      readonly ok: false;
      readonly reason:
        | 'SELF_HEDGE'
        | 'SYMBOL_MISMATCH'
        | 'STALE_QUOTE'
        | 'FUTURE_DATED'
        | 'NON_FINITE_RATE'
        | 'MISSING_TIMESTAMP'
        | 'MISSING_QUOTE';
    };

const DEFAULT_MAX_QUOTE_AGE_MS = 15 * 60 * 1000;

function normalizeVenueKey(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function normalizeSymbolKey(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function resolveNowMs(opts?: FundingSnapshotHygieneOptions): number {
  return isFiniteNumber(opts?.nowMs) ? opts.nowMs : Date.now();
}

function resolveMaxAgeMs(opts?: FundingSnapshotHygieneOptions): number {
  return isFiniteNumber(opts?.maxQuoteAgeMs) && opts.maxQuoteAgeMs > 0
    ? opts.maxQuoteAgeMs
    : DEFAULT_MAX_QUOTE_AGE_MS;
}

/**
 * Deterministic snapshot hygiene: validate, normalize, dedupe (freshest wins per
 * (symbol, venue)), and reject stale/future-dated quotes. Never mutates the input;
 * never fabricates values (fail-closed: malformed, timestamp-less, or stale rows are
 * counted in `rejectionReasons` and dropped; dedupe losers in `dedupedCount`).
 */
export function sanitizeFundingSnapshot(
  quotes: readonly RawFundingQuote[] | null | undefined,
  opts?: FundingSnapshotHygieneOptions,
): SanitizedFundingSnapshot {
  const nowMs = resolveNowMs(opts);
  const maxAgeMs = resolveMaxAgeMs(opts);
  const reasons: Record<string, number> = {};
  const bump = (r: string): void => { reasons[r] = (reasons[r] ?? 0) + 1; };

  if (!Array.isArray(quotes)) {
    return { quotes: [], rejectedCount: 1, dedupedCount: 0, rejectionReasons: { NOT_ARRAY: 1 } };
  }

  const byKey = new Map<string, SanitizedFundingQuote>();
  let dedupedCount = 0;
  for (const q of quotes) {
    if (!q || typeof q !== 'object') { bump('MALFORMED_ROW'); continue; }
    const venueId = normalizeVenueKey(q.venueId);
    const symbol = normalizeSymbolKey(q.symbol);
    if (!venueId || !symbol) { bump('MISSING_VENUE_OR_SYMBOL'); continue; }
    if (!isFiniteNumber(q.observedAtMs)) { bump('MISSING_TIMESTAMP'); continue; }
    if (!isFiniteNumber(q.fundingRate)) { bump('NON_FINITE_RATE'); continue; }
    if (!isFiniteNumber(q.fundingIntervalHours) || q.fundingIntervalHours <= 0) { bump('INVALID_INTERVAL'); continue; }
    if (!isFiniteNumber(q.markPrice) || q.markPrice <= 0) { bump('INVALID_MARK_PRICE'); continue; }
    if (!isFiniteNumber(q.takerFeeRate) || q.takerFeeRate < 0) { bump('INVALID_TAKER_FEE'); continue; }

    if (q.observedAtMs > nowMs) { bump('FUTURE_DATED'); continue; }
    if (nowMs - q.observedAtMs > maxAgeMs) { bump('STALE_QUOTE'); continue; }

    const clean: SanitizedFundingQuote = {
      venueId,
      symbol,
      fundingRate: q.fundingRate,
      fundingIntervalHours: q.fundingIntervalHours,
      markPrice: q.markPrice,
      takerFeeRate: q.takerFeeRate,
      observedAtMs: q.observedAtMs,
    };
    const key = `${symbol}::${venueId}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, clean);
    } else if (clean.observedAtMs > prev.observedAtMs) {
      byKey.set(key, clean);
      dedupedCount += 1;
    } else {
      dedupedCount += 1; // older duplicate loses to the fresher quote (first-wins on ties)
    }
  }

  const rejectedCount = Object.values(reasons).reduce((a, b) => a + b, 0);
  return { quotes: [...byKey.values()], rejectedCount, dedupedCount, rejectionReasons: reasons };
}

/**
 * Anti-self-hedge guard for a cross-venue funding pair. Precondition: legs should come
 * from `sanitizeFundingSnapshot` (validates price/fee fields); the guard re-checks venue
 * identity, symbol identity, rate finiteness, and freshness. Rejects (fail-closed), in
 * precedence order: `MISSING_QUOTE` (leg absent) → `SELF_HEDGE` (`venueA === venueB` after
 * trim+lower — the recorded `SHORT_HYPERLIQUID_LONG_HYPERLIQUID` anomaly class; venue
 * identity outranks data-quality rejections) → `SYMBOL_MISMATCH` (legs trade different
 * underlyings) → `MISSING_TIMESTAMP` → `NON_FINITE_RATE` → `FUTURE_DATED` (clock skew) →
 * `STALE_QUOTE` (age > `maxQuoteAgeMs`). On success returns normalized lowercase venue keys.
 */
export function guardCrossVenuePair(
  shortQuote: RawFundingQuote | SanitizedFundingQuote | null | undefined,
  longQuote: RawFundingQuote | SanitizedFundingQuote | null | undefined,
  opts?: FundingSnapshotHygieneOptions,
): CrossVenueGuardVerdict {
  const nowMs = resolveNowMs(opts);
  const maxAgeMs = resolveMaxAgeMs(opts);

  if (!shortQuote || !longQuote || typeof shortQuote !== 'object' || typeof longQuote !== 'object') {
    return { ok: false, reason: 'MISSING_QUOTE' };
  }

  const shortVenueId = normalizeVenueKey(shortQuote.venueId);
  const longVenueId = normalizeVenueKey(longQuote.venueId);
  if (!shortVenueId || !longVenueId) return { ok: false, reason: 'MISSING_QUOTE' };

  // Venue identity is the primary invariant: a same-venue pair is rejected as
  // SELF_HEDGE even when the quotes are also stale (deterministic precedence).
  if (shortVenueId === longVenueId) return { ok: false, reason: 'SELF_HEDGE' };

  // A funding carry is only defined for the same underlying on two venues.
  const shortSymbol = normalizeSymbolKey(shortQuote.symbol);
  const longSymbol = normalizeSymbolKey(longQuote.symbol);
  if (!shortSymbol || !longSymbol || shortSymbol !== longSymbol) {
    return { ok: false, reason: 'SYMBOL_MISMATCH' };
  }

  if (!isFiniteNumber(shortQuote.observedAtMs) || !isFiniteNumber(longQuote.observedAtMs)) {
    return { ok: false, reason: 'MISSING_TIMESTAMP' };
  }

  if (!isFiniteNumber(shortQuote.fundingRate) || !isFiniteNumber(longQuote.fundingRate)) {
    return { ok: false, reason: 'NON_FINITE_RATE' };
  }

  if (shortQuote.observedAtMs > nowMs || longQuote.observedAtMs > nowMs) {
    return { ok: false, reason: 'FUTURE_DATED' };
  }
  if (nowMs - shortQuote.observedAtMs > maxAgeMs || nowMs - longQuote.observedAtMs > maxAgeMs) {
    return { ok: false, reason: 'STALE_QUOTE' };
  }

  return { ok: true, shortVenueId, longVenueId };
}