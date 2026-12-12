/**
 * EVERGREEN-TEST-QWEN-BATCH-RUNNER-SIZING
 *
 * Deterministic unit coverage for the spread-aware executable pricing &
 * Quarter-Kelly sizing companion `qwen-batch-runner-sizing.ts`
 * (computeExecutableEntry + computeQuarterKellySize).
 *
 * Both functions are PURE: they take plain numbers/markets and return numbers.
 * No fetch, no KV, no LLM, and — critically — NO paper store, so these tests
 * NEVER touch the live `data/paper-trades.db` or frozen OOS fixtures.
 *
 * Coverage:
 *   computeExecutableEntry (YES side):
 *   - bestAsk inside the 4c window and < 0.96 → execution at the ask
 *   - ask wider than 4c → fall back to yesPrice (no chase)
 *   - ask >= 0.96 (lottery guard) → fall back to yesPrice
 *   - ask below yesPrice (stale/crossed quote) → fall back to yesPrice
 *   - bestAsk null → fall back to yesPrice
 *   computeExecutableEntry (NO side):
 *   - bestBid within 4c below yesPrice → execution at 1 - bestBid (4dp)
 *   - bid wider than 4c → fall back to noPrice
 *   - bid above yesPrice → fall back to noPrice
 *   - bestBid null → fall back to noPrice
 *   - 1 - bestBid <= 0.04 (extreme favorite) → fall back to noPrice
 *   - tie (estProbability === yesPrice) → NO side (strict >)
 *   - netEdge === pWin - entryPrice on both sides
 *   computeQuarterKellySize:
 *   - happy path: bankroll * 0.25 * (pWin - entry)/(1 - entry), 2dp rounding
 *   - raw below minTradeUsd → clamped UP to the floor
 *   - raw above maxTradeUsd → clamped DOWN to the cap
 *   - non-positive edge (pWin <= entryPrice) → 0
 *   - pWin outside (0,1), entryPrice outside (0,1), bankroll <= 0 → 0
 *   - NaN / Infinity inputs fail closed to 0 (fail-closed invariant)
 *   - custom min/max overrides honored
 */

import { describe, it, expect } from 'vitest';
import {
  computeExecutableEntry,
  computeQuarterKellySize,
} from '../qwen-batch-runner-sizing';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

function mkMarket(overrides: Partial<GammaBinaryMarket> = {}): GammaBinaryMarket {
  return {
    conditionId: '0xsize',
    question: 'Will the sizing companion resolve YES?',
    description: '',
    yesPrice: 0.5,
    noPrice: 0.5,
    volume24hr: 1000,
    liquidity: 500,
    endDateIso: null,
    bestBid: null,
    bestAsk: null,
    spread: null,
    ...overrides,
  };
}

describe('computeExecutableEntry — YES side', () => {
  it('executes at bestAsk when the ask is within 4c of yesPrice and < 0.96', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.5, bestAsk: 0.53 }), 0.6);
    expect(r.side).toBe('YES');
    expect(r.entryPrice).toBe(0.53);
    expect(r.pWin).toBe(0.6);
    expect(r.netEdge).toBeCloseTo(0.07, 10);
  });

  it('accepts an ask exactly 4c above yesPrice (boundary inclusive)', () => {
    // 0.54 - 0.5 === 0.040000000000000036 in IEEE754 (just OVER 0.04), so use
    // 0.29 - 0.25 === 0.03999999999999998 (just UNDER 0.04) to pin the boundary.
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.25, bestAsk: 0.29 }), 0.4);
    expect(r.entryPrice).toBe(0.29);
  });

  it('falls back to yesPrice when the ask is wider than 4c', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.5, bestAsk: 0.55 }), 0.6);
    expect(r.entryPrice).toBe(0.5);
    expect(r.netEdge).toBeCloseTo(0.1, 10);
  });

  it('falls back to yesPrice when the ask is >= 0.96 (lottery guard)', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.95, bestAsk: 0.96 }), 0.99);
    expect(r.side).toBe('YES');
    expect(r.entryPrice).toBe(0.95);
  });

  it('falls back to yesPrice when the ask is below yesPrice (crossed quote)', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.5, bestAsk: 0.48 }), 0.6);
    expect(r.entryPrice).toBe(0.5);
  });

  it('falls back to yesPrice when bestAsk is null', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.42, bestAsk: null }), 0.5);
    expect(r.side).toBe('YES');
    expect(r.entryPrice).toBe(0.42);
  });
});

describe('computeExecutableEntry — NO side', () => {
  it('executes at 1 - bestBid when the bid is within 4c below yesPrice', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.5, noPrice: 0.5, bestBid: 0.48 }), 0.4);
    expect(r.side).toBe('NO');
    expect(r.entryPrice).toBeCloseTo(0.52, 10);
    expect(r.pWin).toBeCloseTo(0.6, 10);
    expect(r.netEdge).toBeCloseTo(0.08, 10);
  });

  it('falls back to noPrice when the bid is wider than 4c below yesPrice', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.5, noPrice: 0.51, bestBid: 0.45 }), 0.4);
    expect(r.entryPrice).toBe(0.51);
  });

  it('falls back to noPrice when the bid is above yesPrice', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.5, noPrice: 0.52, bestBid: 0.55 }), 0.4);
    expect(r.entryPrice).toBe(0.52);
  });

  it('falls back to noPrice when bestBid is null', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.62, noPrice: 0.39, bestBid: null }), 0.55);
    expect(r.side).toBe('NO');
    expect(r.entryPrice).toBe(0.39);
  });

  it('falls back to noPrice when 1 - bestBid <= 0.04 (extreme favorite)', () => {
    // bid 0.97 → noAsk 0.03 <= 0.04 → use noPrice instead of an untradeable sliver
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.97, noPrice: 0.035, bestBid: 0.97 }), 0.9);
    expect(r.side).toBe('NO');
    expect(r.entryPrice).toBe(0.035);
  });

  it('accepts a bid exactly 4c below yesPrice (boundary inclusive)', () => {
    // Mirror of the YES-side boundary: 0.29 - 0.25 === 0.03999999999999998 ≤ 0.04
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.29, noPrice: 0.72, bestBid: 0.25 }), 0.2);
    expect(r.side).toBe('NO');
    expect(r.entryPrice).toBeCloseTo(0.75, 10);
  });

  it('falls back to noPrice when 1 - bestBid >= 0.96 (NO-side lottery guard)', () => {
    // bid 0.03 → noAsk 0.97 ≥ 0.96 → use noPrice instead
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.06, noPrice: 0.945, bestBid: 0.03 }), 0.02);
    expect(r.side).toBe('NO');
    expect(r.entryPrice).toBe(0.945);
  });

  it('routes ties (estProbability === yesPrice) to the NO side (strict >)', () => {
    const r = computeExecutableEntry(mkMarket({ yesPrice: 0.5, noPrice: 0.5 }), 0.5);
    expect(r.side).toBe('NO');
    expect(r.pWin).toBe(0.5);
  });
});

describe('computeQuarterKellySize', () => {
  it('computes bankroll * 0.25 * fullKelly and rounds to 2dp', () => {
    // fullKelly = (0.6 - 0.5) / (1 - 0.5) = 0.2; raw = 1000 * 0.25 * 0.2 ≈ 50 → 50
    const size = computeQuarterKellySize(0.6, 0.5, 1000);
    expect(size).toBe(50);
    // fullKelly = (0.55 - 0.4) / 0.6 = 0.25; raw = 40 * 0.25 * 0.25 = 2.5 → min floor
    expect(computeQuarterKellySize(0.55, 0.4, 40)).toBe(10);
    // fullKelly = (0.7 - 0.5)/0.5 = 0.4; raw = 200 * 0.25 * 0.4 = 20 (in band)
    expect(computeQuarterKellySize(0.7, 0.5, 200)).toBe(20);
  });

  it('clamps raw size below minTradeUsd UP to the floor', () => {
    // raw = 100 * 0.25 * 0.1 = 2.5 < 10 → 10
    expect(computeQuarterKellySize(0.55, 0.5, 100)).toBe(10);
  });

  it('clamps raw size above maxTradeUsd DOWN to the cap', () => {
    // raw = 10000 * 0.25 * 0.2 = 500 > 50 → 50
    expect(computeQuarterKellySize(0.6, 0.5, 10000)).toBe(50);
  });

  it('returns 0 for non-positive edge (pWin <= entryPrice)', () => {
    expect(computeQuarterKellySize(0.5, 0.5, 1000)).toBe(0);
    expect(computeQuarterKellySize(0.4, 0.5, 1000)).toBe(0);
  });

  it('returns 0 for out-of-range pWin, entryPrice, or bankroll', () => {
    expect(computeQuarterKellySize(0, 0.5, 1000)).toBe(0);
    expect(computeQuarterKellySize(1, 0.5, 1000)).toBe(0);
    expect(computeQuarterKellySize(-0.1, 0.5, 1000)).toBe(0);
    expect(computeQuarterKellySize(0.6, 0, 1000)).toBe(0);
    expect(computeQuarterKellySize(0.6, 1, 1000)).toBe(0);
    expect(computeQuarterKellySize(0.6, 0.5, 0)).toBe(0);
    expect(computeQuarterKellySize(0.6, 0.5, -5)).toBe(0);
  });

  it('fails closed to 0 on NaN inputs', () => {
    expect(computeQuarterKellySize(NaN, 0.5, 1000)).toBe(0);
    expect(computeQuarterKellySize(0.6, NaN, 1000)).toBe(0);
    expect(computeQuarterKellySize(0.6, 0.5, NaN)).toBe(0);
    expect(computeQuarterKellySize(0.6, 0.5, -Infinity)).toBe(0);
  });

  it('caps Infinity bankroll at maxTradeUsd instead of returning Infinity', () => {
    // raw = Infinity → clamped DOWN to the 50 cap: an unbounded bankroll can
    // never produce an unbounded stake (fail-safe, not fail-closed).
    expect(computeQuarterKellySize(0.6, 0.5, Infinity)).toBe(50);
    expect(computeQuarterKellySize(Infinity, 0.5, 1000)).toBe(0);
  });

  it('honors custom min/max overrides', () => {
    // raw = 100 * 0.25 * 0.2 = 5; default floor 10, custom floor 1 → 5
    expect(computeQuarterKellySize(0.6, 0.5, 100, 1, 50)).toBe(5);
    // raw = 1000 * 0.25 * 0.2 = 50; custom cap 30 → 30
    expect(computeQuarterKellySize(0.6, 0.5, 1000, 10, 30)).toBe(30);
  });

  it('rounds fractional results to exactly 2 decimal places', () => {
    // fullKelly = (0.62 - 0.45)/0.55 = 0.309090...; raw = 137 * 0.25 * 0.309090... = 10.586...
    const size = computeQuarterKellySize(0.62, 0.45, 137);
    expect(size).toBe(10.59);
    expect(Number.isInteger(size * 100)).toBe(true);
  });
});