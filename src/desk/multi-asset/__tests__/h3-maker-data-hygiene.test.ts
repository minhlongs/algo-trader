/**
 * h3-maker-data-hygiene.test.ts — Deterministic regression tests for H3-MAKER-SHADOW-01.
 *
 * Proves the anti-self-hedge guard rejects the recorded anomaly class
 * (`SHORT_HYPERLIQUID_LONG_HYPERLIQUID`) and that snapshot hygiene is fail-closed
 * on stale quotes, NaN rates, missing timestamps, and malformed rows.
 * 100% pure/deterministic (no clock, no I/O — `nowMs` is always injected).
 */

import { describe, expect, it } from 'vitest';
import {
  guardCrossVenuePair,
  sanitizeFundingSnapshot,
  type RawFundingQuote,
} from '../h3-maker-data-hygiene';

const NOW = 1_765_000_000_000; // fixed deterministic clock

function quote(overrides: Partial<RawFundingQuote> = {}): RawFundingQuote {
  return {
    venueId: 'hyperliquid',
    symbol: 'SOL-PERP',
    fundingRate: 0.0002,
    fundingIntervalHours: 1,
    markPrice: 180.5,
    takerFeeRate: 0.00035,
    observedAtMs: NOW - 60_000,
    ...overrides,
  };
}

describe('sanitizeFundingSnapshot (H3-MAKER-SHADOW-01)', () => {
  it('normalizes venue/symbol keys and keeps all valid cross-venue quotes', () => {
    const res = sanitizeFundingSnapshot(
      [
        quote({ venueId: ' Hyperliquid ', symbol: ' sol-perp ' }),
        quote({ venueId: 'BINANCE', symbol: 'SOL-PERP', fundingIntervalHours: 8, takerFeeRate: 0.0004 }),
      ],
      { nowMs: NOW },
    );
    expect(res.rejectedCount).toBe(0);
    expect(res.dedupedCount).toBe(0);
    expect(res.quotes).toHaveLength(2);
    expect(res.quotes.map((q) => q.venueId).sort()).toEqual(['binance', 'hyperliquid']);
    expect(res.quotes.every((q) => q.symbol === 'SOL-PERP')).toBe(true);
  });

  it('rejects non-finite funding rates (NaN/Infinity) fail-closed, never coerces to 0', () => {
    const res = sanitizeFundingSnapshot(
      [quote({ fundingRate: Number.NaN }), quote({ fundingRate: Number.POSITIVE_INFINITY }), quote()],
      { nowMs: NOW },
    );
    expect(res.quotes).toHaveLength(1);
    expect(res.rejectionReasons['NON_FINITE_RATE']).toBe(2);
    expect(res.rejectedCount).toBe(2);
  });

  it('rejects stale quotes older than maxQuoteAgeMs and future-dated quotes as distinct reasons', () => {
    const res = sanitizeFundingSnapshot(
      [
        quote({ observedAtMs: NOW - 16 * 60_000 }), // 16 min old > 15 min default
        quote({ observedAtMs: NOW + 5_000 }), // future-dated (clock skew)
        quote(),
      ],
      { nowMs: NOW },
    );
    expect(res.quotes).toHaveLength(1);
    expect(res.rejectionReasons['STALE_QUOTE']).toBe(1);
    expect(res.rejectionReasons['FUTURE_DATED']).toBe(1);
    expect(res.rejectedCount).toBe(2);
  });

  it('rejects quotes with a missing/non-finite observedAtMs (MISSING_TIMESTAMP, fail-closed)', () => {
    const noTs = { ...quote() } as RawFundingQuote;
    delete (noTs as { observedAtMs?: number }).observedAtMs;
    const res = sanitizeFundingSnapshot([noTs, quote({ observedAtMs: Number.NaN }), quote()], { nowMs: NOW });
    expect(res.quotes).toHaveLength(1);
    expect(res.rejectionReasons['MISSING_TIMESTAMP']).toBe(2);
  });

  it('honors a custom maxQuoteAgeMs window', () => {
    const res = sanitizeFundingSnapshot([quote({ observedAtMs: NOW - 10 * 60_000 })], {
      nowMs: NOW,
      maxQuoteAgeMs: 5 * 60_000,
    });
    expect(res.quotes).toHaveLength(0);
    expect(res.rejectionReasons['STALE_QUOTE']).toBe(1);
  });

  it('dedupes same (symbol, venue) keeping the freshest quote and counts deduped losers', () => {
    const res = sanitizeFundingSnapshot(
      [
        quote({ observedAtMs: NOW - 300_000, fundingRate: 0.0001 }),
        quote({ observedAtMs: NOW - 60_000, fundingRate: 0.0009 }),
      ],
      { nowMs: NOW },
    );
    expect(res.quotes).toHaveLength(1);
    expect(res.quotes[0]!.fundingRate).toBe(0.0009);
    expect(res.dedupedCount).toBe(1);
    expect(res.rejectedCount).toBe(0); // dedupe is not a data-quality rejection
  });

  it('dedupe tie-break is first-wins on equal timestamps (deterministic)', () => {
    const res = sanitizeFundingSnapshot(
      [
        quote({ observedAtMs: NOW - 60_000, fundingRate: 0.0001 }),
        quote({ observedAtMs: NOW - 60_000, fundingRate: 0.0009 }),
      ],
      { nowMs: NOW },
    );
    expect(res.quotes).toHaveLength(1);
    expect(res.quotes[0]!.fundingRate).toBe(0.0001); // first row wins the tie
    expect(res.dedupedCount).toBe(1);
  });

  it('drops malformed rows, invalid intervals, non-positive mark prices, and null input', () => {
    const res = sanitizeFundingSnapshot(
      [
        null as unknown as RawFundingQuote,
        quote({ venueId: '  ' }),
        quote({ fundingIntervalHours: 0 }),
        quote({ markPrice: -1 }),
        quote({ takerFeeRate: Number.NaN }),
      ],
      { nowMs: NOW },
    );
    expect(res.quotes).toHaveLength(0);
    expect(res.rejectionReasons['MALFORMED_ROW']).toBe(1);
    expect(res.rejectionReasons['MISSING_VENUE_OR_SYMBOL']).toBe(1);
    expect(res.rejectionReasons['INVALID_INTERVAL']).toBe(1);
    expect(res.rejectionReasons['INVALID_MARK_PRICE']).toBe(1);
    expect(res.rejectionReasons['INVALID_TAKER_FEE']).toBe(1);
    expect(res.rejectedCount).toBe(5);

    const nullRes = sanitizeFundingSnapshot(null, { nowMs: NOW });
    expect(nullRes.quotes).toHaveLength(0);
    expect(nullRes.rejectionReasons['NOT_ARRAY']).toBe(1);
    expect(nullRes.rejectedCount).toBe(1); // consistent: NOT_ARRAY counts as one rejection

    const undefRes = sanitizeFundingSnapshot(undefined, { nowMs: NOW });
    expect(undefRes.rejectionReasons['NOT_ARRAY']).toBe(1);
    expect(undefRes.rejectedCount).toBe(1);

    const emptyRes = sanitizeFundingSnapshot([], { nowMs: NOW });
    expect(emptyRes.quotes).toHaveLength(0);
    expect(emptyRes.rejectedCount).toBe(0);
  });

  it('dedupes case/whitespace-variant duplicates of the same venue into one row (root-cause lock)', () => {
    const res = sanitizeFundingSnapshot(
      [
        quote({ venueId: 'HYPERLIQUID', fundingRate: 0.0001, observedAtMs: NOW - 300_000 }),
        quote({ venueId: ' hyperliquid ', fundingRate: 0.0009, observedAtMs: NOW - 60_000 }),
      ],
      { nowMs: NOW },
    );
    expect(res.quotes).toHaveLength(1);
    expect(res.quotes[0]!.venueId).toBe('hyperliquid');
    expect(res.quotes[0]!.fundingRate).toBe(0.0009); // freshest wins across case variants
    expect(res.dedupedCount).toBe(1);
    expect(res.rejectedCount).toBe(0);
  });

  it('is deterministic: identical input produces identical output', () => {
    const input = [quote(), quote({ venueId: 'binance', fundingIntervalHours: 8 })];
    const a = sanitizeFundingSnapshot(input, { nowMs: NOW });
    const b = sanitizeFundingSnapshot(input, { nowMs: NOW });
    expect(a).toEqual(b);
  });
});

describe('guardCrossVenuePair (anti-self-hedge guard)', () => {
  it('REPRO: rejects the recorded SHORT_HYPERLIQUID_LONG_HYPERLIQUID same-venue self-hedge', () => {
    const verdict = guardCrossVenuePair(
      quote({ venueId: 'HYPERLIQUID' }),
      quote({ venueId: ' hyperliquid ' }),
      { nowMs: NOW },
    );
    expect(verdict).toEqual({ ok: false, reason: 'SELF_HEDGE' });
  });

  it('rejects self-hedge even when case differs only (Hyperliquid vs hyperliquid)', () => {
    const verdict = guardCrossVenuePair(quote({ venueId: 'Hyperliquid' }), quote({ venueId: 'HYPERLIQUID' }), {
      nowMs: NOW,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toBe('SELF_HEDGE');
  });

  it('accepts a genuine cross-venue pair and returns normalized lowercase venue keys', () => {
    const verdict = guardCrossVenuePair(
      quote({ venueId: ' Hyperliquid ' }),
      quote({ venueId: 'BINANCE', fundingIntervalHours: 8 }),
      { nowMs: NOW },
    );
    expect(verdict).toEqual({ ok: true, shortVenueId: 'hyperliquid', longVenueId: 'binance' });
  });

  it('rejects non-finite funding rate on either leg', () => {
    const verdict = guardCrossVenuePair(quote({ fundingRate: Number.NaN }), quote({ venueId: 'binance' }), { nowMs: NOW });
    expect(verdict).toEqual({ ok: false, reason: 'NON_FINITE_RATE' });
    const otherLeg = guardCrossVenuePair(quote({ venueId: 'binance' }), quote({ fundingRate: Number.POSITIVE_INFINITY }), { nowMs: NOW });
    expect(otherLeg).toEqual({ ok: false, reason: 'NON_FINITE_RATE' });
  });

  it('rejects stale quotes on either leg', () => {
    const stale = guardCrossVenuePair(quote({ observedAtMs: NOW - 20 * 60_000 }), quote({ venueId: 'binance' }), { nowMs: NOW });
    expect(stale).toEqual({ ok: false, reason: 'STALE_QUOTE' });
  });

  it('rejects future-dated quotes as FUTURE_DATED (distinct from STALE_QUOTE)', () => {
    const future = guardCrossVenuePair(quote({ venueId: 'binance' }), quote({ observedAtMs: NOW + 1 }), { nowMs: NOW });
    expect(future).toEqual({ ok: false, reason: 'FUTURE_DATED' });
  });

  it('rejects legs with missing/non-finite observedAtMs (MISSING_TIMESTAMP)', () => {
    const noTs = { ...quote() } as RawFundingQuote;
    delete (noTs as { observedAtMs?: number }).observedAtMs;
    expect(guardCrossVenuePair(noTs, quote({ venueId: 'binance' }), { nowMs: NOW })).toEqual({
      ok: false,
      reason: 'MISSING_TIMESTAMP',
    });
    expect(
      guardCrossVenuePair(quote({ venueId: 'binance' }), quote({ observedAtMs: Number.NaN }), { nowMs: NOW }),
    ).toEqual({ ok: false, reason: 'MISSING_TIMESTAMP' });
  });

  it('rejects missing legs (null/undefined)', () => {
    expect(guardCrossVenuePair(null, quote(), { nowMs: NOW })).toEqual({ ok: false, reason: 'MISSING_QUOTE' });
    expect(guardCrossVenuePair(quote(), undefined, { nowMs: NOW })).toEqual({ ok: false, reason: 'MISSING_QUOTE' });
  });

  it('checks SELF_HEDGE before data-quality rejections (venue identity is the primary invariant)', () => {
    const staleSelf = guardCrossVenuePair(
      quote({ venueId: 'hyperliquid', observedAtMs: NOW - 99 * 60_000 }),
      quote({ venueId: 'hyperliquid', observedAtMs: NOW - 99 * 60_000 }),
      { nowMs: NOW },
    );
    expect(staleSelf).toEqual({ ok: false, reason: 'SELF_HEDGE' });

    const nanSelf = guardCrossVenuePair(
      quote({ venueId: 'hyperliquid', fundingRate: Number.NaN }),
      quote({ venueId: 'hyperliquid', fundingRate: Number.NaN }),
      { nowMs: NOW },
    );
    expect(nanSelf).toEqual({ ok: false, reason: 'SELF_HEDGE' });
  });

  it('rejects legs trading different symbols (SYMBOL_MISMATCH)', () => {
    const verdict = guardCrossVenuePair(quote({ symbol: 'SOL-PERP' }), quote({ venueId: 'binance', symbol: 'BTC-PERP' }), {
      nowMs: NOW,
    });
    expect(verdict).toEqual({ ok: false, reason: 'SYMBOL_MISMATCH' });
    // Case/whitespace-insensitive symbol equality still passes the symbol check
    const same = guardCrossVenuePair(quote({ symbol: ' sol-perp ' }), quote({ venueId: 'binance', symbol: 'SOL-PERP' }), {
      nowMs: NOW,
    });
    expect(same).toEqual({ ok: true, shortVenueId: 'hyperliquid', longVenueId: 'binance' });
  });

  it('checks NON_FINITE_RATE before STALE_QUOTE (data-quality precedence is deterministic)', () => {
    const verdict = guardCrossVenuePair(
      quote({ venueId: 'binance', fundingRate: Number.NaN, observedAtMs: NOW - 99 * 60_000 }),
      quote({ venueId: 'hyperliquid' }),
      { nowMs: NOW },
    );
    expect(verdict).toEqual({ ok: false, reason: 'NON_FINITE_RATE' });
  });

  it('is deterministic: identical inputs produce identical verdicts', () => {
    const v1 = guardCrossVenuePair(quote(), quote({ venueId: 'binance' }), { nowMs: NOW });
    const v2 = guardCrossVenuePair(quote(), quote({ venueId: 'binance' }), { nowMs: NOW });
    expect(v1).toEqual(v2);
  });
});