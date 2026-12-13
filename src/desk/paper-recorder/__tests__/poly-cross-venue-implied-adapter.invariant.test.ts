/**
 * poly-cross-venue-implied-adapter.invariant.test.ts — Invariant & Property Tests for
 * the Non-Candle Implied-Probability Reference Adapter (poly-cross-venue-implied-adapter.ts).
 *
 * EVERGREEN-INVARIANT-POLY-CROSS-VENUE-IMPLIED-ADA: Hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-cross-venue-implied-adapter.ts):
 *  I1  Freshness gate: non-finite nowMs/observedAtMs/maxQuoteAgeMs, maxQuoteAgeMs <= 0,
 *      negative age (future quote), or age > maxQuoteAgeMs → null. Age == max is ACCEPTED (inclusive).
 *  I2  Sanity gate: impliedProbYes/barrierProbYes must be finite in (0,1) exclusive;
 *      yesBid finite > 0; yesAsk finite < 1; yesAsk >= yesBid (pre-rounding).
 *  I3  Post-r4 book invariant (regression): after 4-decimal rounding, yesAsk must remain
 *      < 1 AND strictly > yesBid. Inputs that round to ask >= 1 or collapse/cross the book
 *      are REJECTED (previously leaked: 0.999951 → ask 1.0; 0.49995/0.50004 → bid==ask 0.5).
 *  I4  Passthrough hygiene: NaN/negative-finite sizes are nulled or preserved as-is;
 *      NaN closeTimeMs → null; non-finite velocityBpsPerMin → 0; undefined sizes → null.
 *  I5  Batch routing: normalizeImpliedRefs discriminates by field VALUE (Number.isFinite),
 *      not key presence — a CEX input with explicit `impliedProbYes: undefined` must still
 *      route to the CEX validator (previously misrouted via `'in'` and silently dropped).
 *  I6  Output shape: venue tag, contractId=symbol, title, oracleClass='EXCHANGE_INDEX',
 *      reliability 0.9 (deribit) / 0.85 (cex), observedAtMs echoed, prices rounded to 4 decimals.
 *  I7  Determinism: same input + same nowMs → deep-equal output; batch preserves order
 *      and silently drops invalid entries.
 */

import { describe, it, expect } from 'vitest';
import {
  normalizeDeribitImplied,
  normalizeCexBarrierImplied,
  normalizeImpliedRefs,
} from '../poly-cross-venue-implied-adapter';
import type {
  DeribitImpliedInput,
  CexBarrierImpliedInput,
} from '../poly-cross-venue-implied-adapter';

const NOW = 1_700_000_000_000;

function deribit(overrides: Partial<DeribitImpliedInput> = {}): DeribitImpliedInput {
  return {
    symbol: 'BTC_USDC-31DEC25-100000-C',
    title: 'Will BTC close above $100k on Dec 31?',
    impliedProbYes: 0.5,
    yesBid: 0.4,
    yesAsk: 0.6,
    observedAtMs: NOW - 1_000,
    closeTimeMs: NOW + 3_600_000,
    ...overrides,
  };
}

function cex(overrides: Partial<CexBarrierImpliedInput> = {}): CexBarrierImpliedInput {
  return {
    symbol: 'BINANCE_BTCUSD_BARRIER_100K_APR25',
    title: 'BTC barrier 100k Apr 25',
    barrierProbYes: 0.5,
    yesBid: 0.4,
    yesAsk: 0.6,
    observedAtMs: NOW - 1_000,
    closeTimeMs: NOW + 3_600_000,
    ...overrides,
  };
}

describe('I1 freshness gate (both normalizers)', () => {
  it('rejects non-finite nowMs', () => {
    expect(normalizeDeribitImplied(deribit(), NaN)).toBeNull();
    expect(normalizeCexBarrierImplied(cex(), NaN)).toBeNull();
    expect(normalizeDeribitImplied(deribit(), Infinity)).toBeNull();
  });

  it('rejects non-finite observedAtMs and maxQuoteAgeMs <= 0', () => {
    expect(normalizeDeribitImplied(deribit({ observedAtMs: NaN }), NOW)).toBeNull();
    expect(normalizeCexBarrierImplied(cex({ observedAtMs: NaN }), NOW)).toBeNull();
    expect(normalizeDeribitImplied(deribit(), NOW, 0)).toBeNull();
    expect(normalizeDeribitImplied(deribit(), NOW, -1)).toBeNull();
    expect(normalizeDeribitImplied(deribit(), NOW, NaN)).toBeNull();
    expect(normalizeCexBarrierImplied(cex(), NOW, 0)).toBeNull();
  });

  it('rejects future quotes (negative age) and stale quotes (age > max)', () => {
    expect(normalizeDeribitImplied(deribit({ observedAtMs: NOW + 1 }), NOW)).toBeNull();
    expect(normalizeDeribitImplied(deribit({ observedAtMs: NOW - 120_001 }), NOW)).toBeNull();
    expect(normalizeCexBarrierImplied(cex({ observedAtMs: NOW + 1 }), NOW)).toBeNull();
    expect(normalizeCexBarrierImplied(cex({ observedAtMs: NOW - 120_001 }), NOW)).toBeNull();
  });

  it('accepts age exactly equal to maxQuoteAgeMs (inclusive boundary)', () => {
    expect(normalizeDeribitImplied(deribit({ observedAtMs: NOW - 120_000 }), NOW)).not.toBeNull();
    expect(normalizeCexBarrierImplied(cex({ observedAtMs: NOW - 120_000 }), NOW)).not.toBeNull();
    // Custom max honored too.
    expect(normalizeDeribitImplied(deribit({ observedAtMs: NOW - 5_000 }), NOW, 5_000)).not.toBeNull();
    expect(normalizeDeribitImplied(deribit({ observedAtMs: NOW - 5_001 }), NOW, 5_000)).toBeNull();
  });
});

describe('I2 sanity gate (probability & book bounds)', () => {
  it.each([0, 1, -0.5, 1.5, NaN, Infinity])(
    'rejects out-of-open-interval impliedProbYes=%p',
    (prob) => {
      expect(normalizeDeribitImplied(deribit({ impliedProbYes: prob }), NOW)).toBeNull();
    },
  );

  it.each([0, 1, -0.5, 1.5, NaN, Infinity])(
    'rejects out-of-open-interval barrierProbYes=%p',
    (prob) => {
      expect(normalizeCexBarrierImplied(cex({ barrierProbYes: prob }), NOW)).toBeNull();
    },
  );

  it.each([
    ['yesBid = 0', { yesBid: 0 }],
    ['negative yesBid', { yesBid: -0.1 }],
    ['yesAsk = 1', { yesAsk: 1 }],
    ['yesAsk > 1', { yesAsk: 1.2 }],
    ['crossed book (ask < bid)', { yesBid: 0.7, yesAsk: 0.3 }],
    ['NaN yesBid', { yesBid: NaN }],
    ['NaN yesAsk', { yesAsk: NaN }],
  ])('rejects %s', (_label, overrides) => {
    expect(normalizeDeribitImplied(deribit(overrides), NOW)).toBeNull();
    expect(normalizeCexBarrierImplied(cex(overrides), NOW)).toBeNull();
  });

  it('rejects pre-r4 bid == ask via post-r4 collapse (observable behavior; I2/I3 both return null)', () => {
    // 0.5/0.5 passes the I2 sanity gate (ask >= bid) but collapses under r4 → I3 rejects.
    // From outside the two gates are indistinguishable, so lock the observable outcome.
    expect(normalizeDeribitImplied(deribit({ yesBid: 0.5, yesAsk: 0.5 }), NOW)).toBeNull();
    expect(normalizeCexBarrierImplied(cex({ yesBid: 0.5, yesAsk: 0.5 }), NOW)).toBeNull();
  });
});

describe('I3 post-r4 book invariant (regression: rounding leaks)', () => {
  it('rejects yesAsk that rounds UP to 1.0 (0.999951 → 1.0)', () => {
    // Pre-fix: passed the gate (ask < 1) but r4 emitted yesAsk = 1 — an invalid
    // probability downstream. Post-fix: rejected.
    expect(
      normalizeDeribitImplied(deribit({ yesBid: 0.999949, yesAsk: 0.999951 }), NOW),
    ).toBeNull();
    expect(
      normalizeCexBarrierImplied(cex({ yesBid: 0.999949, yesAsk: 0.999951 }), NOW),
    ).toBeNull();
  });

  it('rejects books that collapse to bid == ask after rounding (0.49995/0.50004 → 0.5/0.5)', () => {
    expect(
      normalizeDeribitImplied(deribit({ yesBid: 0.49995, yesAsk: 0.50004 }), NOW),
    ).toBeNull();
    expect(
      normalizeCexBarrierImplied(cex({ yesBid: 0.49995, yesAsk: 0.50004 }), NOW),
    ).toBeNull();
  });

  it('accepts a valid 4-decimal book and rounds cleanly', () => {
    const q = normalizeDeribitImplied(deribit({ yesBid: 0.412345, yesAsk: 0.567894 }), NOW);
    expect(q).not.toBeNull();
    expect(q!.yesBid).toBe(0.4123);
    expect(q!.yesAsk).toBe(0.5679);
    expect(q!.yesAsk).toBeGreaterThan(q!.yesBid);
    expect(q!.yesAsk).toBeLessThan(1);
  });

  it('rejects yesBid that rounds DOWN to 0 (0.00004 → 0)', () => {
    expect(
      normalizeDeribitImplied(deribit({ yesBid: 0.00004, yesAsk: 0.0001 }), NOW),
    ).toBeNull();
    expect(
      normalizeCexBarrierImplied(cex({ yesBid: 0.00004, yesAsk: 0.0001 }), NOW),
    ).toBeNull();
  });
});

describe('I4 passthrough hygiene (sizes, closeTimeMs, velocity)', () => {
  it('nulls NaN/negative sizes, preserves finite non-negative sizes, nulls undefined sizes', () => {
    const q = normalizeDeribitImplied(
      deribit({ yesBidSizeUsd: NaN, yesAskSizeUsd: undefined }),
      NOW,
    );
    expect(q!.yesBidSizeUsd).toBeNull();
    expect(q!.yesAskSizeUsd).toBeNull();

    const q2 = normalizeDeribitImplied(
      deribit({ yesBidSizeUsd: 1_500.25, yesAskSizeUsd: 0 }),
      NOW,
    );
    expect(q2!.yesBidSizeUsd).toBe(1_500.25);
    expect(q2!.yesAskSizeUsd).toBe(0);

    const q3 = normalizeCexBarrierImplied(cex({ yesBidSizeUsd: undefined }), NOW);
    expect(q3!.yesBidSizeUsd).toBeNull();
  });

  it('nulls negative sizes on both normalizers (finitePositiveDepth convention)', () => {
    const q = normalizeDeribitImplied(
      deribit({ yesBidSizeUsd: -5, yesAskSizeUsd: -0.01 }),
      NOW,
    );
    expect(q!.yesBidSizeUsd).toBeNull();
    expect(q!.yesAskSizeUsd).toBeNull();

    const q2 = normalizeCexBarrierImplied(
      cex({ yesBidSizeUsd: -1_000, yesAskSizeUsd: Infinity }),
      NOW,
    );
    expect(q2!.yesBidSizeUsd).toBeNull();
    expect(q2!.yesAskSizeUsd).toBeNull();
  });

  it('nulls NaN closeTimeMs, echoes finite closeTimeMs, preserves null', () => {
    expect(normalizeDeribitImplied(deribit({ closeTimeMs: NaN }), NOW)!.closeTimeMs).toBeNull();
    expect(normalizeCexBarrierImplied(cex({ closeTimeMs: NaN }), NOW)!.closeTimeMs).toBeNull();
    expect(
      normalizeDeribitImplied(deribit({ closeTimeMs: NOW + 999 }), NOW)!.closeTimeMs,
    ).toBe(NOW + 999);
    expect(normalizeDeribitImplied(deribit({ closeTimeMs: null }), NOW)!.closeTimeMs).toBeNull();
  });

  it('defaults non-finite/undefined velocityBpsPerMin to 0, echoes finite velocity', () => {
    expect(normalizeDeribitImplied(deribit({ velocityBpsPerMin: NaN }), NOW)!.velocityBpsPerMin).toBe(0);
    expect(normalizeDeribitImplied(deribit({ velocityBpsPerMin: undefined }), NOW)!.velocityBpsPerMin).toBe(0);
    expect(normalizeDeribitImplied(deribit({ velocityBpsPerMin: -12.5 }), NOW)!.velocityBpsPerMin).toBe(-12.5);
    expect(normalizeCexBarrierImplied(cex({ velocityBpsPerMin: NaN }), NOW)!.velocityBpsPerMin).toBe(0);
    expect(normalizeCexBarrierImplied(cex({ velocityBpsPerMin: 3.25 }), NOW)!.velocityBpsPerMin).toBe(3.25);
  });
});

describe('I5 batch routing by field value (regression: `in` misroute)', () => {
  it('routes CEX input with explicit `impliedProbYes: undefined` to the CEX validator', () => {
    // Pre-fix: `'impliedProbYes' in input` was true (key present, value undefined),
    // misrouting to the Deribit validator which rejected the missing prob → silent drop.
    const cexWithGhostKey = {
      ...cex(),
      impliedProbYes: undefined as unknown as number,
    };
    const refs = normalizeImpliedRefs([cexWithGhostKey], NOW);
    expect(refs).toHaveLength(1);
    expect(refs[0]!.venue).toBe('cex_barrier_implied');
  });

  it('routes genuine Deribit input correctly and mixed batches preserve order', () => {
    const refs = normalizeImpliedRefs(
      [
        deribit({ symbol: 'D1' }),
        cex({ symbol: 'C1' }),
        deribit({ symbol: 'D2', observedAtMs: NOW - 999_999 }), // stale → dropped
        cex({ symbol: 'C2', yesBid: 0 }), // invalid → dropped
      ],
      NOW,
    );
    expect(refs.map((r) => r.contractId)).toEqual(['D1', 'C1']);
    expect(refs[0]!.venue).toBe('deribit_implied');
    expect(refs[1]!.venue).toBe('cex_barrier_implied');
  });

  it('honors custom maxQuoteAgeMs in batch mode', () => {
    const refs = normalizeImpliedRefs([deribit({ observedAtMs: NOW - 10_000 })], NOW, 5_000);
    expect(refs).toHaveLength(0);
    const refs2 = normalizeImpliedRefs([deribit({ observedAtMs: NOW - 3_000 })], NOW, 5_000);
    expect(refs2).toHaveLength(1);
  });
});

describe('I6 output shape & venue metadata', () => {
  it('emits deribit metadata with reliability 0.9', () => {
    const q = normalizeDeribitImplied(deribit({ observedAtMs: NOW - 500 }), NOW - 500)!;
    expect(q.venue).toBe('deribit_implied');
    expect(q.contractId).toBe('BTC_USDC-31DEC25-100000-C');
    expect(q.title).toContain('BTC');
    expect(q.oracleClass).toBe('EXCHANGE_INDEX');
    expect(q.reliability).toBe(0.9);
    expect(q.observedAtMs).toBe(NOW - 500);
  });

  it('emits cex metadata with reliability 0.85', () => {
    const q = normalizeCexBarrierImplied(cex({ observedAtMs: NOW - 500 }), NOW - 500)!;
    expect(q.venue).toBe('cex_barrier_implied');
    expect(q.contractId).toBe('BINANCE_BTCUSD_BARRIER_100K_APR25');
    expect(q.oracleClass).toBe('EXCHANGE_INDEX');
    expect(q.reliability).toBe(0.85);
  });

  it('never surfaces impliedProbYes/barrierProbYes in the quote (bid/ask passthrough only)', () => {
    const q = normalizeDeribitImplied(deribit({ impliedProbYes: 0.77 }), NOW)!;
    expect(Object.keys(q)).not.toContain('impliedProbYes');
    expect(q.yesBid).toBe(0.4);
    expect(q.yesAsk).toBe(0.6);
  });
});

describe('I7 determinism', () => {
  it('same input + same nowMs → deep-equal outputs', () => {
    const input = deribit({ yesBid: 0.333333, yesAsk: 0.666666, velocityBpsPerMin: 7.5 });
    expect(normalizeDeribitImplied(input, NOW)).toEqual(normalizeDeribitImplied(input, NOW));
  });

  it('output prices always satisfy 0 < yesBid < yesAsk < 1 (property over sample grid)', () => {
    // Every grid input is unambiguously valid — a null here would itself be a regression.
    let accepted = 0;
    for (let bid = 0.05; bid <= 0.9; bid += 0.05) {
      const ask = Math.min(0.95, bid + 0.05);
      const q = normalizeDeribitImplied(deribit({ yesBid: bid, yesAsk: ask }), NOW);
      expect(q).not.toBeNull();
      expect(q!.yesBid).toBeGreaterThan(0);
      expect(q!.yesAsk).toBeLessThan(1);
      expect(q!.yesAsk).toBeGreaterThan(q!.yesBid);
      accepted += 1;
    }
    expect(accepted).toBeGreaterThan(0);
  });
});