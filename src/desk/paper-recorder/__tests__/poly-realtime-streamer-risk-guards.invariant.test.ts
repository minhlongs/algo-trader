/**
 * Invariant / property suite for the deterministic risk guards extracted from
 * the PolyKit real-time streamer (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-RISK-).
 *
 * Guards under test:
 *   RG1-RG9   extractBarrierSignature: null-safe, asset whitelist, case insensitivity,
 *             USDT/USD suffix stripping, k-suffix expansion, comma stripping,
 *             non-numeric strike rejection, decimal k expansion
 *   RG10-RG12 hasDuplicateBarrierStrike: null-signature short-circuit (no store call),
 *             matching open thesis → true, no match → false
 *   RG13-RG15 isOpposingObi4c: fail-closed on null/undefined/non-finite,
 *             boundary-inclusive at -0.35, above-threshold → false
 *   RG16-RG20 validateThesisSideConsistency: NO-side claim detection, pYes threshold,
 *             ask price threshold, null-ask rejection path
 *   RG21      Constants: exact values for EARLY_WARNING_CLV_BPS, MAX_PLAUSIBLE_RAW_EDGE,
 *             OPPOSING_OBI4C_BLOCK_THRESHOLD
 */
import { describe, it, expect } from 'vitest';
import {
  EARLY_WARNING_CLV_BPS,
  MAX_PLAUSIBLE_RAW_EDGE,
  OPPOSING_OBI4C_BLOCK_THRESHOLD,
  extractBarrierSignature,
  hasDuplicateBarrierStrike,
  isOpposingObi4c,
  validateThesisSideConsistency,
} from '../poly-realtime-streamer-risk-guards';
import type { SqlitePaperStore } from '../sqlite-paper-store';
import type { PaperTradeRow } from '../sqlite-paper-store-types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal PaperTradeRow with only the thesis field populated. */
function rowWithThesis(thesis: string | null): PaperTradeRow {
  return {
    id: `test-${thesis ?? 'null'}`,
    market_id: 'm1',
    side: 'YES',
    size_usd: 10,
    entry_price: 0.5,
    exit_price: null,
    pnl: null,
    strategy: 'test',
    source: 'test',
    confidence: 0.5,
    status: 'open',
    created_at: 0,
    closed_at: null,
    resolution_source: null,
    resolved_outcome: null,
    est_prob: null,
    thesis,
    theme: null,
    taker_fee: null,
    slippage_bps: null,
    venue: 'polymarket',
    mode: 'active',
    mtm_price: null,
    mtm_pnl: null,
    clv_bps: null,
    mtm_updated_at: null,
    exit_reason: null,
  };
}

/** Create a mock SqlitePaperStore that returns the given rows from list(). */
function mockStore(rows: PaperTradeRow[]): SqlitePaperStore & { _lastOpts?: Record<string, unknown> } {
  const store = {
    list: (opts?: Record<string, unknown>) => {
      (store as any)._lastOpts = opts;
      return rows;
    },
  } as unknown as SqlitePaperStore & { _lastOpts?: Record<string, unknown> };
  return store;
}

// ===========================================================================
// RG1-RG9: extractBarrierSignature
// ===========================================================================
describe('extractBarrierSignature (RG1-RG9)', () => {
  // RG1: null/undefined → null
  it('RG1: returns null for null input', () => {
    expect(extractBarrierSignature(null)).toBeNull();
  });

  it('RG1: returns null for undefined input', () => {
    expect(extractBarrierSignature(undefined)).toBeNull();
  });

  // RG2: empty / no-match text → null
  it('RG2: returns null for empty string', () => {
    expect(extractBarrierSignature('')).toBeNull();
  });

  it('RG2: returns null for text without asset+barrier pattern', () => {
    expect(extractBarrierSignature('random text about markets')).toBeNull();
  });

  it('RG2: returns null when asset present but no barrier keyword', () => {
    expect(extractBarrierSignature('BTC spot=$40000 looking bullish')).toBeNull();
  });

  // RG3: only BTC, ETH, SOL recognized
  it('RG3: recognizes BTC', () => {
    expect(extractBarrierSignature('BTC barrier=40000')).toBe('BTC:40000');
  });

  it('RG3: recognizes ETH', () => {
    expect(extractBarrierSignature('ETH barrier=3000')).toBe('ETH:3000');
  });

  it('RG3: recognizes SOL', () => {
    expect(extractBarrierSignature('SOL barrier=100')).toBe('SOL:100');
  });

  it('RG3: rejects unsupported asset (DOGE)', () => {
    expect(extractBarrierSignature('DOGE barrier=0.15')).toBeNull();
  });

  it('RG3: rejects unsupported asset (XRP)', () => {
    expect(extractBarrierSignature('XRP barrier=2.5')).toBeNull();
  });

  // RG4: case-insensitive asset+barrier match
  it('RG4: matches lowercase asset and barrier', () => {
    expect(extractBarrierSignature('btc barrier=40000')).toBe('BTC:40000');
  });

  it('RG4: matches mixed case', () => {
    expect(extractBarrierSignature('Btc Barrier=40000')).toBe('BTC:40000');
  });

  // RG5: USDT/USD suffix stripped
  it('RG5: strips USDT suffix', () => {
    expect(extractBarrierSignature('BTCUSDT barrier=40000')).toBe('BTC:40000');
  });

  it('RG5: strips USD suffix', () => {
    expect(extractBarrierSignature('ETHUSD barrier=3000')).toBe('ETH:3000');
  });

  it('RG5: strips USDT suffix case-insensitively', () => {
    expect(extractBarrierSignature('BtcUsdt barrier=40000')).toBe('BTC:40000');
  });

  // RG6: k/K suffix ×1000 expansion
  it('RG6: expands lowercase k suffix', () => {
    expect(extractBarrierSignature('BTC barrier=40k')).toBe('BTC:40000');
  });

  it('RG6: expands uppercase K suffix', () => {
    expect(extractBarrierSignature('BTC barrier=40K')).toBe('BTC:40000');
  });

  // RG7: comma stripping
  it('RG7: strips commas from strike', () => {
    expect(extractBarrierSignature('BTC barrier=40,000')).toBe('BTC:40000');
  });

  it('RG7: strips multiple commas', () => {
    expect(extractBarrierSignature('ETH barrier=3,000')).toBe('ETH:3000');
  });

  // RG8: non-numeric strike → null
  it('RG8: returns null when strike text is not matched by the regex', () => {
    // The regex capture group [\d,.]+k? requires at least one digit/comma/dot,
    // so "abc" never matches → null
    expect(extractBarrierSignature('BTC barrier=abc')).toBeNull();
  });

  it('RG8: returns null for bare dot strike (fails numeric validation)', () => {
    // "barrier=." → regex captures ".", fails /^\d+(\.\d+)?$/ → null
    expect(extractBarrierSignature('BTC barrier=.')).toBeNull();
  });

  // RG9: decimal k expansion
  it('RG9: expands decimal k (40.5K → 40500)', () => {
    expect(extractBarrierSignature('BTC barrier=40.5K')).toBe('BTC:40500');
  });

  it('RG9: expands decimal k with comma (1.5k → 1500)', () => {
    expect(extractBarrierSignature('SOL barrier=1.5k')).toBe('SOL:1500');
  });

  // Additional edge cases
  it('handles realistic thesis text', () => {
    expect(
      extractBarrierSignature('BTC spot=$42000 barrier=40000 ABOVE (call expiry)')
    ).toBe('BTC:40000');
  });

  it('handles barrier with colon separator', () => {
    expect(extractBarrierSignature('BTC barrier:40000')).toBe('BTC:40000');
  });

  it('handles barrier with space before value', () => {
    expect(extractBarrierSignature('BTC barrier 40000')).toBe('BTC:40000');
  });

  it('handles barrier with dollar sign', () => {
    expect(extractBarrierSignature('BTC barrier=$40,000')).toBe('BTC:40000');
  });

  it('returns null when barrier keyword appears before asset', () => {
    // The regex requires asset first, then barrier
    expect(extractBarrierSignature('barrier=40000 BTC')).toBeNull();
  });
});

// ===========================================================================
// RG10-RG12: hasDuplicateBarrierStrike
// ===========================================================================
describe('hasDuplicateBarrierStrike (RG10-RG12)', () => {
  // RG10: null signature → false (short-circuit, no store call)
  it('RG10: returns false for null candidate signature without calling store', () => {
    let storeCalled = false;
    const store = {
      list: () => {
        storeCalled = true;
        return [];
      },
    } as unknown as SqlitePaperStore;

    expect(hasDuplicateBarrierStrike(store, null)).toBe(false);
    expect(storeCalled).toBe(false);
  });

  // RG11: matching open thesis → true
  it('RG11: returns true when open trade has matching barrier signature', () => {
    const store = mockStore([
      rowWithThesis('BTC spot=$42000 barrier=40000 ABOVE'),
      rowWithThesis('ETH barrier=3000 BELOW'),
    ]);

    expect(hasDuplicateBarrierStrike(store, 'BTC:40000')).toBe(true);
    // M-3: verify store.list() was called with the expected filter opts
    expect(store._lastOpts).toMatchObject({ status: 'open', mode: 'active' });
  });

  it('RG11: matches across case variations in thesis', () => {
    const store = mockStore([
      rowWithThesis('btc barrier=40k ABOVE'),
    ]);

    // "40k" expands to "40000", asset uppercased to "BTC"
    expect(hasDuplicateBarrierStrike(store, 'BTC:40000')).toBe(true);
  });

  // RG12: no match → false
  it('RG12: returns false when no open trade matches', () => {
    const store = mockStore([
      rowWithThesis('ETH barrier=3000 BELOW'),
      rowWithThesis('SOL barrier=100 ABOVE'),
    ]);

    expect(hasDuplicateBarrierStrike(store, 'BTC:40000')).toBe(false);
  });

  it('RG12: returns false when open trades have null theses', () => {
    const store = mockStore([
      rowWithThesis(null),
      rowWithThesis(null),
    ]);

    expect(hasDuplicateBarrierStrike(store, 'BTC:40000')).toBe(false);
  });

  it('RG12: returns false for empty store', () => {
    const store = mockStore([]);
    expect(hasDuplicateBarrierStrike(store, 'BTC:40000')).toBe(false);
  });

  it('RG12: different strike on same asset is not a duplicate', () => {
    const store = mockStore([
      rowWithThesis('BTC barrier=50000 ABOVE'),
    ]);

    expect(hasDuplicateBarrierStrike(store, 'BTC:40000')).toBe(false);
  });
});

// ===========================================================================
// RG13-RG15: isOpposingObi4c
// ===========================================================================
describe('isOpposingObi4c (RG13-RG15)', () => {
  // RG13: fail-closed on null/undefined/non-finite
  it('RG13: returns true for null (fail-closed)', () => {
    expect(isOpposingObi4c(null)).toBe(true);
  });

  it('RG13: returns true for undefined (fail-closed)', () => {
    expect(isOpposingObi4c(undefined)).toBe(true);
  });

  it('RG13: returns true for NaN (fail-closed)', () => {
    expect(isOpposingObi4c(NaN)).toBe(true);
  });

  it('RG13: returns true for Infinity (fail-closed)', () => {
    expect(isOpposingObi4c(Infinity)).toBe(true);
  });

  it('RG13: returns true for -Infinity (fail-closed)', () => {
    expect(isOpposingObi4c(-Infinity)).toBe(true);
  });

  // RG14: boundary-inclusive at -0.35
  it('RG14: returns true at exactly -0.35 (boundary inclusive)', () => {
    expect(isOpposingObi4c(-0.35)).toBe(true);
  });

  it('RG14: returns true below -0.35', () => {
    expect(isOpposingObi4c(-0.44)).toBe(true);
  });

  it('RG14: returns true for -1.0 (maximum opposition)', () => {
    expect(isOpposingObi4c(-1.0)).toBe(true);
  });

  // RG15: above threshold → false
  it('RG15: returns false at -0.34 (just above threshold)', () => {
    expect(isOpposingObi4c(-0.34)).toBe(false);
  });

  it('RG15: returns false at 0 (neutral)', () => {
    expect(isOpposingObi4c(0)).toBe(false);
  });

  it('RG15: returns false at 1.0 (maximum support)', () => {
    expect(isOpposingObi4c(1.0)).toBe(false);
  });

  it('RG15: returns false for positive values', () => {
    expect(isOpposingObi4c(0.5)).toBe(false);
  });

  it('RG15: returns false at -0.3499999999999999 (nextafter above -0.35)', () => {
    // -0.3499999999999999 is the smallest IEEE 754 double strictly greater than -0.35.
    // Since -0.3499999999999999 > -0.35, the guard should NOT block.
    expect(isOpposingObi4c(-0.3499999999999999)).toBe(false);
  });
});

// ===========================================================================
// RG16-RG20: validateThesisSideConsistency
// ===========================================================================
describe('validateThesisSideConsistency (RG16-RG20)', () => {
  // RG16: no NO-side claim → null
  it('RG16: returns null when thesis does not claim NO side', () => {
    expect(validateThesisSideConsistency('edge on YES side', 0.80, 0.25)).toBeNull();
  });

  it('RG16: returns null for empty thesis', () => {
    expect(validateThesisSideConsistency('', 0.80, 0.25)).toBeNull();
  });

  it('RG16: returns null for thesis with unrelated text', () => {
    expect(validateThesisSideConsistency('BTC momentum breakout', 0.80, 0.25)).toBeNull();
  });

  // RG17: pYes < 0.75 → null (even with NO-side claim)
  it('RG17: returns null when pYes < 0.75 despite NO-side claim', () => {
    expect(validateThesisSideConsistency('edge on NO', 0.74, 0.25)).toBeNull();
  });

  it('RG17: returns null at pYes = 0.749', () => {
    expect(validateThesisSideConsistency('edge on NO', 0.749, 0.25)).toBeNull();
  });

  // RG18: pYes >= 0.75 + low ask → rejection
  it('RG18: returns rejection at pYes = 0.75 (boundary) with low ask', () => {
    const result = validateThesisSideConsistency('edge on NO', 0.75, 0.25);
    expect(result).toContain('prob/side inversion');
  });

  it('RG18: returns rejection for high pYes with very low ask', () => {
    const result = validateThesisSideConsistency('edge on NO', 0.82, 0.19);
    expect(result).toContain('prob/side inversion');
  });

  it('RG18: rejection message includes pYes and ask values', () => {
    const result = validateThesisSideConsistency('edge on NO', 0.82, 0.19);
    expect(result).toContain('0.82');
    expect(result).toContain('0.19');
  });

  // RG19: high ask (>0.30) → null
  it('RG19: returns null when ask > 0.30 despite NO-side claim and high pYes', () => {
    expect(validateThesisSideConsistency('edge on NO', 0.82, 0.31)).toBeNull();
  });

  it('RG19: returns null at ask = 0.31 (just above threshold)', () => {
    expect(validateThesisSideConsistency('edge on NO', 0.82, 0.31)).toBeNull();
  });

  // RG20: null ask + high pYes + NO claim → rejection
  it('RG20: returns rejection when ask is null (fail-closed)', () => {
    const result = validateThesisSideConsistency('edge on NO', 0.82, null);
    expect(result).toContain('prob/side inversion');
    expect(result).toContain('n/a');
  });

  // Boundary: ask = 0.30 exactly
  it('ask = 0.30 exactly is NOT > 0.30, so rejection fires', () => {
    const result = validateThesisSideConsistency('edge on NO', 0.82, 0.30);
    expect(result).toContain('prob/side inversion');
  });

  // NO-side claim pattern variants
  it('detects "edge is on no" pattern', () => {
    const result = validateThesisSideConsistency('the edge is on no side here', 0.82, 0.20);
    expect(result).toContain('prob/side inversion');
  });

  it('detects "no side" pattern', () => {
    const result = validateThesisSideConsistency('value is on the no side', 0.82, 0.20);
    expect(result).toContain('prob/side inversion');
  });

  it('detects "edge on the no" pattern', () => {
    const result = validateThesisSideConsistency('edge on the no market', 0.82, 0.20);
    expect(result).toContain('prob/side inversion');
  });

  it('detects "value on the no" pattern', () => {
    const result = validateThesisSideConsistency('value on the no side looks strong', 0.82, 0.20);
    expect(result).toContain('prob/side inversion');
  });

  it('is case-insensitive', () => {
    const result = validateThesisSideConsistency('EDGE ON NO', 0.82, 0.20);
    expect(result).toContain('prob/side inversion');
  });

  // L-1: NaN / non-finite edge cases — pin current behavior
  it('NaN pYes with NO-side claim fires rejection (NaN < 0.75 is false)', () => {
    const result = validateThesisSideConsistency('edge on NO', NaN, 0.20);
    expect(result).toContain('prob/side inversion');
    expect(result).toContain('NaN');
  });

  it('NaN ask with NO-side claim and high pYes fires rejection (NaN > 0.30 is false)', () => {
    const result = validateThesisSideConsistency('edge on NO', 0.82, NaN);
    expect(result).toContain('prob/side inversion');
    expect(result).toContain('NaN');
  });

  it('negative pYes returns null (pYes < 0.75)', () => {
    expect(validateThesisSideConsistency('edge on NO', -0.5, 0.20)).toBeNull();
  });
});

// ===========================================================================
// RG21: Constants
// ===========================================================================
describe('Constants (RG21)', () => {
  it('EARLY_WARNING_CLV_BPS is -500', () => {
    expect(EARLY_WARNING_CLV_BPS).toBe(-500);
  });

  it('MAX_PLAUSIBLE_RAW_EDGE is 0.35', () => {
    expect(MAX_PLAUSIBLE_RAW_EDGE).toBe(0.35);
  });

  it('OPPOSING_OBI4C_BLOCK_THRESHOLD is 0.35', () => {
    expect(OPPOSING_OBI4C_BLOCK_THRESHOLD).toBe(0.35);
  });
});