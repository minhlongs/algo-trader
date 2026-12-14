/**
 * poly-western-alpha-monotonicity.invariant.test.ts — Invariant & Property Tests for
 * Engine 1b: Intra-Event Strike Ladder & Calendar Deadline Monotonicity Arb
 * (poly-western-alpha-monotonicity.ts → scanMonotonicityArbs).
 *
 * EVERGREEN-INVARIANT-POLY-WESTERN-ALPHA-MONOTONIC: hunt implicit invariants &
 * counterexamples. Complements the happy-path coverage in poly-western-alpha.test.ts;
 * this file locks the ENGINE-level gate chain for BOTH ladders (strike + calendar)
 * plus the wave-76 daily-resolving discovery fallback: the liquidInWindow filter,
 * the strike-ladder stem+date grouping and all-pairs comparison, the calendar-ladder
 * stem-only grouping and ADJACENT-pair comparison, the 12h calendar gap, the yesMid
 * side bands, the wave-75 daily-resolving relaxation (inversion floor 0.015→0.010,
 * side band [0.04,0.96]→[0.03,0.97]) and its starvation attribution, target
 * selection by liquidity, the open-market skip, the estEdge floor/cap, the velocity
 * days-floor, the rankScore 0.25 factor, the fallback's edge/side/band contract and
 * its fixed rankScore=0, purity/determinism, and the module/barrel export contract.
 *
 * All expectations below were empirically verified against the live implementation
 * (probe1–probe5 ground-truth capture, 2026-12-14) BEFORE being locked — every
 * fixture is deviation-safe so each probe isolates exactly one gate.
 *
 * Locks down (code loci in poly-western-alpha-monotonicity.ts):
 *  MA1  liquidInWindow filter: liquidity >= ctx.minLiquidity (inclusive) AND
 *       hoursToExpiry/24 <= ctx.maxDaysToExpiry (inclusive). A leg filtered out
 *       cannot pair; the survivor may still trigger the wave-76 fallback.
 *  MA2  Strike ladder grouping: key = `${stem}::${endDateIso.slice(0,10)}` — same
 *       stem AND same expiry DATE group; different dates are separate groups (no
 *       pair). Calendar grouping key = stem ONLY (date ignored) — same stem across
 *       different dates DOES group.
 *  MA3  Strike ladder compares ALL pairs (i<j) after sort by strike ascending;
 *       equal strikes skipped (`harder.strike <= easier.strike` continue). Calendar
 *       ladder compares ADJACENT pairs only (i, i+1) after sort by endMs ascending,
 *       gated by a 12h minimum endMs gap (exactly 12h KEPT, 11.9h SKIPPED).
 *  MA4  yesMid side band [0.03, 0.97] INCLUSIVE on both legs (ladder) — 0.029/0.971
 *       DROP, 0.03/0.97 KEEP. Calendar same band on both legs (0.971 earlier DROP,
 *       0.97 earlier KEEP; daily 0.05/0.03 pair KEEP via relaxed side floor).
 *  MA5  Inversion floor: bothDaily (both legs hoursToExpiry in [24,72]) → 0.010;
 *       else strict 0.015. diff = round4(richer - easier) for strike,
 *       round4(earlier - later) for calendar — SIGNED: a normal ladder
 *       (easier ≥ harder, earlier < later) yields diff ≤ 0 and NEVER fires
 *       (no Math.abs / operand-swap regression). Float artifacts round4-normalized
 *       (0.88-0.85=0.030000000000000027 → 0.03; 0.865-0.85=0.015000000000000013 → 0.015).
 *  MA6  Side band + starvation attribution: side band bothDaily → [0.03, 0.97],
 *       else [0.04, 0.96] (sidePrice = faded side's price: NO leg → noMid, YES leg
 *       → yesMid; 0.035 daily KEEP / non-daily DROP; 0.04 non-daily KEEP via float
 *       0.040000000000000036). isStarvation = bothDaily && (diff < 0.015 ||
 *       sidePrice < 0.04 || sidePrice > 0.96) → arm 'negrisk-structural-arb-starvation';
 *       else 'negrisk-structural-arb'. diff 0.012 bothDaily → starvation; diff 0.02
 *       bothDaily sidePrice in [0.04,0.96] → NOT starvation; one non-daily leg →
 *       strict 0.015 floor drops diff 0.012.
 *  MA7  Target selection: strike → pickHarderNo = harder.liquidity >= easier.liquidity
 *       (tie → harder, NO side); else easier (YES side). Calendar → pickLaterYes =
 *       later.liquidity >= earlier.liquidity (tie → later, YES side); else earlier
 *       (NO side). openMarketIds skip compares the TARGET's conditionId only — and
 *       when that skip empties the signal list on DAILY legs, the wave-76 fallback
 *       RESURRECTS on a surviving non-open daily leg (accepted engine behavior).
 *  MA8  estEdge = min(0.18, round4(max(0.05, diff + 0.02))) — floor 0.05 (diff 0.01
 *       → 0.03 → 0.05), cap 0.18 (diff 0.20 → 0.22 → 0.18). velocityBpsPerDay =
 *       round(estEdge*10000 / max(0.25, hoursToExpiry/24)) — days floor 0.25 (h=6 →
 *       vel 7200 for edge 0.18). rankScore = vel * (capped||cd ? 0.25 : 1) + 200 —
 *       single 0.25 even when BOTH capped and on cooldown. liquidityUsd/volume24hr
 *       Math.round-ed on the target.
 *  MA9  Wave-76 fallback fires ONLY when signals.length === 0; daily-resolving
 *       [24,72] inclusive (h=24/72 KEEP, h=23.9/72.1 DROP); picks highest-liquidity
 *       non-open market (stable sort — liq tie keeps input order); edge =
 *       min(0.08, round4(0.02 + |yesMid-0.5|*0.06)) with floor 0.02 ALWAYS satisfied
 *       (min dist 0 → 0.02) and cap 0.08 UNREACHABLE (max dist 0.47 → 0.0482);
 *       side = yesMid >= 0.5 ? YES : NO; sidePrice band [0.03, 0.97]; arm ALWAYS
 *       starvation; rankScore FIXED 0 (capped/cd still recorded on the signal);
 *       alphaSummary 'Daily-resolving fallback: SIDE@price liq=$N exp=Hh' with
 *       toLocaleString('en-US') thousands separators.
 *  MA10 liquidInWindow maxDays boundary: hoursToExpiry/24 === maxDaysToExpiry KEEP
 *       (<=); custom maxDaysToExpiry honored.
 *  MA11 Purity/determinism: frozen inputs never mutated, input array order preserved
 *       (internal group arrays are fresh copies), byte-identical repeats,
 *       kind='MONOTONIC_ARB', alreadyOpen=false always, eventTitle passed VERBATIM
 *       (no trim, no question fallback), question copied from the TARGET market,
 *       empty input → [].
 *  MA12 Module exports EXACTLY scanMonotonicityArbs (no default); barrel does NOT
 *       re-export it (direct-import contract).
 *  MA13 starvationMode has NO effect on this engine (unlike endgame/negrisk) —
 *       ctx.starvationMode is never read here.
 */

import { describe, expect, it } from 'vitest';
import { scanMonotonicityArbs } from '../poly-western-alpha-monotonicity';
import * as monoModule from '../poly-western-alpha-monotonicity';
import * as barrel from '../poly-western-alpha';
import type { ParsedBinaryMarket } from '../poly-western-alpha-parse';
import type { ScanContext, WesternAlphaSignal } from '../poly-western-alpha-types';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0); // 2026-12-14T12:00:00Z
const H = 3_600_000;

function mkt(over: Partial<ParsedBinaryMarket> = {}): ParsedBinaryMarket {
  return {
    conditionId: 'cid-x',
    question: 'Will Bitcoin close above 100k on December 20?',
    description: 'x',
    eventTitle: 'Ev',
    theme: 'btc',
    yesMid: 0.5,
    noMid: 0.5,
    bestBid: null,
    bestAsk: null,
    spread: null,
    liquidity: 10000,
    volume24hr: 5000,
    endDateIso: new Date(NOW + 48 * H).toISOString(),
    endMs: NOW + 48 * H,
    hoursToExpiry: 48,
    ...over,
  };
}

function ctxOf(over: Partial<ScanContext> = {}): ScanContext {
  return {
    now: NOW,
    maxDaysToExpiry: 30,
    minLiquidity: 1000,
    saturatedThemes: new Set<string>(),
    openMarketIds: new Set<string>(),
    cooldownIds: new Set<string>(),
    ...over,
  };
}

/** Strike-ladder pair sharing stem+date: easier (lower K) / harder (higher K). */
function strikePair(easierYes: number, harderYes: number, over: { e?: Partial<ParsedBinaryMarket>; h?: Partial<ParsedBinaryMarket> } = {}) {
  const e = mkt({
    conditionId: 'e',
    question: 'Will Bitcoin close above 100k on December 20?',
    yesMid: easierYes,
    noMid: 1 - easierYes,
    ...over.e,
  });
  const h = mkt({
    conditionId: 'h',
    question: 'Will Bitcoin close above 110k on December 20?',
    yesMid: harderYes,
    noMid: 1 - harderYes,
    ...over.h,
  });
  return { e, h };
}

/** Calendar pair (no strike-threshold phrasing → isolates the calendar loop). */
function calPair(earlierYes: number, laterYes: number, over: { e?: Partial<ParsedBinaryMarket>; l?: Partial<ParsedBinaryMarket> } = {}) {
  const e = mkt({
    conditionId: 'e',
    question: 'Will Bitcoin be above threshold by December 20?',
    yesMid: earlierYes,
    noMid: 1 - earlierYes,
    ...over.e,
  });
  const l = mkt({
    conditionId: 'l',
    question: 'Will Bitcoin be above threshold by January 20?',
    yesMid: laterYes,
    noMid: 1 - laterYes,
    ...over.l,
  });
  return { e, l };
}

/** Strategy-arm extraction helper for arm-attribution assertions. */
function arms(sigs: WesternAlphaSignal[]): string[] {
  return sigs.map((s) => s.strategyArm);
}

describe('MA1 — liquidInWindow filter (liquidity >= min, hoursToExpiry/24 <= maxDays)', () => {
  it('MA1a: liquidity strictly below minLiquidity is filtered out (no pair)', () => {
    const { e, h } = strikePair(0.85, 0.88, { e: { liquidity: 999 } });
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    // easier filtered → group has 1 member → no strike signal; e is non-daily → no fallback
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf())).toEqual([]);
  });

  it('MA1b: liquidity === minLiquidity is KEPT (>= inclusive)', () => {
    const { e, h } = strikePair(0.85, 0.88, { e: { liquidity: 1000 } });
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('h');
  });

  it('MA1c: hoursToExpiry/24 strictly above maxDaysToExpiry is filtered out', () => {
    const { e, h } = strikePair(0.85, 0.88);
    // e stays daily (h=48); harder at 721h → 721/24 = 30.04 > 30 → filtered
    h.hoursToExpiry = 30 * 24 + 1; h.endMs = NOW + (30 * 24 + 1) * H;
    // harder filtered → group has 1 member → no strike signal; e daily → fallback fires on e
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('e');
    expect(sigs[0].strategyArm).toBe('negrisk-structural-arb-starvation');
    expect(sigs[0].rankScore).toBe(0);
  });

  it('MA1d: single non-daily market → [] (no pair possible AND no fallback; the maxDays-inclusive boundary itself is locked by MA10a)', () => {
    const m = mkt({ conditionId: 'solo', liquidity: 1000, hoursToExpiry: 720, endMs: NOW + 720 * H, endDateIso: new Date(NOW + 720 * H).toISOString() });
    // solo 720h market: 720/24 = 30 <= 30 kept by the filter, but a single
    // non-daily market can neither pair nor trigger the wave-76 fallback → [].
    expect(scanMonotonicityArbs([m], 'T', ctxOf())).toEqual([]);
  });
});

describe('MA2 — grouping keys: strike = stem::date, calendar = stem only', () => {
  it('MA2a: strike ladder same stem + same date groups and pairs', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].alphaSummary).toContain('Strike inversion K=110000');
  });

  it('MA2b: strike ladder IDENTICAL stem + DIFFERENT endDateIso → separate groups → no pair', () => {
    // '100k'/'110k' both normalize to the SAME stem 'will bitcoin close <threshold>
    // on december 20?' (the threshold regex consumes 'above 100k'/'above 110k'
    // wholesale) — a stem-only grouping WOULD pair them (diff 0.03). The date
    // suffix in the key ('::2026-12-16' vs '::2026-12-25') splits them → no strike
    // signal; the daily 'a' leg then triggers the wave-76 fallback.
    const a = mkt({ conditionId: 'a', question: 'Will Bitcoin close above 100k on December 20?', yesMid: 0.85, noMid: 0.15, hoursToExpiry: 48, endMs: NOW + 48 * H, endDateIso: new Date(NOW + 48 * H).toISOString() });
    const c = mkt({ conditionId: 'c', question: 'Will Bitcoin close above 110k on December 20?', yesMid: 0.88, noMid: 0.12, hoursToExpiry: 264, endMs: NOW + 264 * H, endDateIso: new Date(NOW + 264 * H).toISOString() });
    const sigs = scanMonotonicityArbs([a, c], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('a');
    expect(sigs[0].alphaSummary).toContain('Daily-resolving fallback');
  });

  it('MA2c: calendar ladder same stem across DIFFERENT dates groups (date ignored)', () => {
    // stem = 'will bitcoin be above threshold <deadline>?' for both Dec 20 and Jan 20
    const { e, l } = calPair(0.86, 0.85);
    e.hoursToExpiry = 48; e.endMs = NOW + 48 * H;
    l.hoursToExpiry = 72; l.endMs = NOW + 72 * H;
    const sigs = scanMonotonicityArbs([e, l], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].alphaSummary).toContain('Calendar inversion');
  });
});

describe('MA3 — pair enumeration: strike ALL pairs, calendar ADJACENT only', () => {
  it('MA3a: strike ladder 3 legs → all C(3,2)=3 pairs fire (minus equal-strike skips)', () => {
    const a = mkt({ conditionId: 'a', question: 'Will Bitcoin close above 100k on December 20?', yesMid: 0.85, noMid: 0.15 });
    const b = mkt({ conditionId: 'b', question: 'Will Bitcoin close above 105k on December 20?', yesMid: 0.87, noMid: 0.13 });
    const c = mkt({ conditionId: 'c', question: 'Will Bitcoin close above 110k on December 20?', yesMid: 0.95, noMid: 0.05 });
    for (const x of [a, b, c]) { x.hoursToExpiry = 120; x.endMs = NOW + 120 * H; }
    const sigs = scanMonotonicityArbs([a, b, c], 'T', ctxOf());
    // pairs: (a,b) diff 0.02 KEEP, (a,c) diff 0.10 KEEP, (b,c) diff 0.08 KEEP → 3 signals
    expect(sigs).toHaveLength(3);
    expect(sigs.map((s) => s.alphaSummary)).toEqual([
      'Strike inversion K=105000 (0.870) vs K=100000 (0.850)',
      'Strike inversion K=110000 (0.950) vs K=100000 (0.850)',
      'Strike inversion K=110000 (0.950) vs K=105000 (0.870)',
    ]);
  });

  it('MA3b: strike ladder equal strikes are skipped (harder.strike <= easier.strike)', () => {
    const e1 = mkt({ conditionId: 'e1', question: 'Will Bitcoin close above 100k on December 20?', yesMid: 0.85, noMid: 0.15 });
    const e2 = mkt({ conditionId: 'e2', question: 'Will Bitcoin close above 100k on December 20?', yesMid: 0.86, noMid: 0.14 });
    const h = mkt({ conditionId: 'h', question: 'Will Bitcoin close above 110k on December 20?', yesMid: 0.90, noMid: 0.10 });
    for (const x of [e1, e2, h]) { x.hoursToExpiry = 120; x.endMs = NOW + 120 * H; }
    const sigs = scanMonotonicityArbs([e1, e2, h], 'T', ctxOf());
    // (e1,e2) equal strike SKIP; (e1,h) and (e2,h) fire → 2 signals, both target h
    expect(sigs).toHaveLength(2);
    expect(sigs.every((s) => s.conditionId === 'h')).toBe(true);
  });

  it('MA3c: calendar ladder 3 legs → only ADJACENT pairs (i,i+1) compared', () => {
    const a = mkt({ conditionId: 'a', question: 'Will Bitcoin be above threshold by December 20?', yesMid: 0.85, noMid: 0.15, hoursToExpiry: 48, endMs: NOW + 48 * H, endDateIso: new Date(NOW + 48 * H).toISOString() });
    const b = mkt({ conditionId: 'b', question: 'Will Bitcoin be above threshold by January 20?', yesMid: 0.84, noMid: 0.16, hoursToExpiry: 120, endMs: NOW + 120 * H, endDateIso: new Date(NOW + 120 * H).toISOString() });
    const c = mkt({ conditionId: 'c', question: 'Will Bitcoin be above threshold by February 20?', yesMid: 0.70, noMid: 0.30, hoursToExpiry: 336, endMs: NOW + 336 * H, endDateIso: new Date(NOW + 336 * H).toISOString() });
    const sigs = scanMonotonicityArbs([a, b, c], 'T', ctxOf());
    // sorted by endMs: a(48) b(120) c(336). Adjacent: (a,b) diff 0.01 < 0.015 DROP; (b,c) diff 0.14 KEEP.
    // (a,c) is NOT adjacent → never compared (diff 0.15 would fire if it were).
    expect(sigs).toHaveLength(1);
    expect(sigs[0].alphaSummary).toBe('Calendar inversion 2026-12-19 (0.840) >= 2026-12-28 (0.700)');
  });

  it('MA3e: calendar gap EXACTLY 12h is KEPT (later.endMs - earlier.endMs < 12h skips; 12h does not skip)', () => {
    const { e, l } = calPair(0.87, 0.85); // diff 0.02 ≥ 0.015
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    l.hoursToExpiry = 132; l.endMs = NOW + 132 * H; // gap exactly 12h
    const sigs = scanMonotonicityArbs([e, l], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].alphaSummary).toContain('Calendar inversion');
  });
  it('MA3f: calendar gap 11.9h < 12h → adjacent pair SKIPPED (non-daily legs → no fallback either)', () => {
    const { e, l } = calPair(0.87, 0.85); // diff 0.02 would fire if the gap gate passed
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    l.hoursToExpiry = 131.9; l.endMs = NOW + 131.9 * H; // gap 11.9h
    expect(scanMonotonicityArbs([e, l], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA3d: calendar adjacent-only is order-independent (sort by endMs, not input order)', () => {
    const { e, l } = calPair(0.86, 0.85);
    e.hoursToExpiry = 48; e.endMs = NOW + 48 * H;
    l.hoursToExpiry = 72; l.endMs = NOW + 72 * H;
    const forward = scanMonotonicityArbs([e, l], 'T', ctxOf());
    const reversed = scanMonotonicityArbs([l, e], 'T', ctxOf());
    expect(forward).toHaveLength(1);
    expect(reversed).toHaveLength(1);
    expect(forward[0].alphaSummary).toBe(reversed[0].alphaSummary);
  });
});

describe('MA4 — yesMid band [0.03, 0.97] inclusive on ladder legs', () => {
  function pairAt(easierYes: number, harderYes: number) {
    const { e, h } = strikePair(easierYes, harderYes);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    return scanMonotonicityArbs([e, h], 'T', ctxOf());
  }
  it('MA4a: easier 0.029 < 0.03 → leg rejected → no pair', () => {
    expect(pairAt(0.029, 0.5)).toHaveLength(0);
  });
  it('MA4b: easier 0.03 === floor → kept (diff 0.47 → edge capped 0.18)', () => {
    const sigs = pairAt(0.03, 0.5);
    expect(sigs).toHaveLength(1);
    expect(sigs[0].estimatedEdge).toBe(0.18);
  });
  it('MA4c: harder 0.971 > 0.97 → leg rejected → no pair', () => {
    expect(pairAt(0.5, 0.971)).toHaveLength(0);
  });
  it('MA4d: harder 0.97 === ceiling kept on DAILY legs (sidePrice 0.030000000000000027 in relaxed band)', () => {
    // non-daily would DROP this pair: 1-0.97 = 0.030000000000000027 < 0.04 strict floor.
    // daily band [0.03, 0.97] keeps it (starvation arm, sidePrice < 0.04).
    const { e, h } = strikePair(0.5, 0.97);
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].marketMidPrice).toBe(0.030000000000000027);
    expect(sigs[0].strategyArm).toBe('negrisk-structural-arb-starvation');
  });
  it('MA4e: harder 0.99 > 0.97 rejected even though easier 0.97 is in-band', () => {
    expect(pairAt(0.97, 0.99)).toHaveLength(0);
  });
  it('MA4f: calendar earlier 0.971 > 0.97 → leg rejected (diff 0.471 would otherwise fire)', () => {
    const { e, l } = calPair(0.971, 0.5);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    l.hoursToExpiry = 336; l.endMs = NOW + 336 * H;
    expect(scanMonotonicityArbs([e, l], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA4g: calendar earlier 0.97 === ceiling → KEPT (diff 0.47, sidePrice 0.5 in strict band)', () => {
    const { e, l } = calPair(0.97, 0.5);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    l.hoursToExpiry = 336; l.endMs = NOW + 336 * H;
    const sigs = scanMonotonicityArbs([e, l], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].alphaSummary).toContain('Calendar inversion');
  });
  it('MA4h: calendar daily 0.05/0.03 pair KEPT via relaxed side floor (0.03 ≥ 0.03, starvation arm)', () => {
    const { e, l } = calPair(0.05, 0.03);
    e.hoursToExpiry = 24; e.endMs = NOW + 24 * H;
    l.hoursToExpiry = 48; l.endMs = NOW + 48 * H;
    const sigs = scanMonotonicityArbs([e, l], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    // target = later (liq tie), sidePrice = later.yesMid = 0.03: non-daily strict
    // floor 0.04 would DROP this; daily relaxed floor 0.03 keeps it → starvation.
    expect(sigs[0].marketMidPrice).toBe(0.03);
    expect(sigs[0].strategyArm).toBe('negrisk-structural-arb-starvation');
  });
});

describe('MA5 — inversion floor + float artifacts (round4 normalizes)', () => {
  it('MA5a: non-daily 0.88-0.85 raw 0.030000000000000027 → round4 0.03 ≥ 0.015 fires', () => {
    expect(0.88 - 0.85).toBe(0.030000000000000027);
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0]).toMatchObject({
      conditionId: 'h', recommendedSide: 'NO', marketMidPrice: 0.12,
      estimatedEdge: 0.05, velocityBpsPerDay: 100, rankScore: 300,
      strategyArm: 'negrisk-structural-arb', kind: 'MONOTONIC_ARB',
    });
  });
  it('MA5b: non-daily exact 0.015 boundary (0.865-0.85 raw 0.015000000000000013 → 0.015) fires', () => {
    expect(0.865 - 0.85).toBe(0.015000000000000013);
    const { e, h } = strikePair(0.85, 0.865);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf())).toHaveLength(1);
  });
  it('MA5c: non-daily just below 0.015 (0.8649-0.85 → 0.0149) drops', () => {
    const { e, h } = strikePair(0.85, 0.8649);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA5d: daily 0.01 boundary (0.86-0.85 raw 0.010000000000000009 → 0.01) fires at relaxed floor', () => {
    expect(0.86 - 0.85).toBe(0.010000000000000009);
    const { e, h } = strikePair(0.85, 0.86); // both h=48 → daily
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].strategyArm).toBe('negrisk-structural-arb-starvation');
  });
  it('MA5e: daily just below 0.01 (0.8599-0.85 → 0.0099) drops the pair; wave-76 fallback still fires', () => {
    const { e, h } = strikePair(0.85, 0.8599);
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    // no structural signal → fallback on highest-liq daily leg (tie → first, e)
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('e');
    expect(sigs[0].alphaSummary).toContain('Daily-resolving fallback');
    expect(sigs[0].rankScore).toBe(0);
  });
  it('MA5f: calendar non-daily 0.0149 drops (strict floor)', () => {
    const { e, l } = calPair(0.85, 0.8351); // 0.85-0.8351 = 0.0149
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    l.hoursToExpiry = 336; l.endMs = NOW + 336 * H;
    expect(scanMonotonicityArbs([e, l], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA5g: strike NORMAL ladder (easier 0.85 > harder 0.30) → diff -0.55 never fires (signed, no Math.abs)', () => {
    const { e, h } = strikePair(0.85, 0.30);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    // round4(0.30 - 0.85) = -0.55 < 0.015; non-daily legs → no fallback either.
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA5h: calendar NORMAL term structure (earlier 0.30 < later 0.85) → diff -0.55 never fires', () => {
    const { e, l } = calPair(0.30, 0.85);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    l.hoursToExpiry = 336; l.endMs = NOW + 336 * H;
    expect(scanMonotonicityArbs([e, l], 'T', ctxOf())).toHaveLength(0);
  });
});

describe('MA6 — side band + starvation attribution (wave-75)', () => {
  it('MA6a: non-daily sidePrice 0.035 < 0.04 floor → dropped', () => {
    const { e, h } = strikePair(0.85, 0.965); // harder noMid 0.035
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA6b: daily sidePrice 0.035 in [0.03,0.97] fires + starvation (sidePrice<0.04)', () => {
    const { e, h } = strikePair(0.85, 0.965);
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf()); // both h=48 daily
    expect(sigs).toHaveLength(1);
    expect(sigs[0].strategyArm).toBe('negrisk-structural-arb-starvation');
    // fixture noMid = 1 - 0.965 → float artifact, NOT the literal 0.035
    expect(sigs[0].marketMidPrice).toBe(0.03500000000000003);
  });
  it('MA6c: non-daily sidePrice 0.04 === floor kept, non-starvation arm', () => {
    const { e, h } = strikePair(0.85, 0.96); // harder noMid 0.04, diff 0.11
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].strategyArm).toBe('negrisk-structural-arb');
  });
  it('MA6d: daily diff 0.012 < 0.015 → starvation arm (relaxed-floor-only fire)', () => {
    const { e, h } = strikePair(0.85, 0.862); // diff 0.012, both daily h=48
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(arms(sigs)).toEqual(['negrisk-structural-arb-starvation']);
  });
  it('MA6e: daily diff 0.02 ≥ 0.015 and side in [0.04,0.96] → NON-starvation arm', () => {
    const { e, h } = strikePair(0.85, 0.87); // diff 0.02, harder noMid 0.13
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(arms(sigs)).toEqual(['negrisk-structural-arb']);
  });
  it('MA6f: daily diff 0.012 but NON-daily leg → strict 0.015 floor drops the pair (fallback still fires)', () => {
    const { e, h } = strikePair(0.85, 0.862);
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H; // e stays 48 daily → not bothDaily
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].alphaSummary).toContain('Daily-resolving fallback');
    expect(sigs[0].rankScore).toBe(0);
  });
});

describe('MA7 — target selection (liquidity tie → harder/later; lower → other leg)', () => {
  it('MA7a: strike liquidity tie → target = harder (NO side)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs[0].conditionId).toBe('h');
    expect(sigs[0].recommendedSide).toBe('NO');
  });
  it('MA7b: strike harder lower liquidity → target = easier (YES side)', () => {
    const { e, h } = strikePair(0.85, 0.88, { e: { liquidity: 9000 }, h: { liquidity: 5000 } });
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('e');
    expect(sigs[0].recommendedSide).toBe('YES');
    expect(sigs[0].marketMidPrice).toBe(0.85);
  });
  it('MA7c: calendar later liquidity tie → target = later (YES side)', () => {
    const { e, l } = calPair(0.86, 0.85);
    e.hoursToExpiry = 48; e.endMs = NOW + 48 * H;
    l.hoursToExpiry = 72; l.endMs = NOW + 72 * H;
    const sigs = scanMonotonicityArbs([e, l], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('l');
    expect(sigs[0].recommendedSide).toBe('YES');
    expect(sigs[0].marketMidPrice).toBe(0.85);
  });
  it('MA7d: calendar earlier strictly higher liquidity → target = earlier (NO side)', () => {
    const { e, l } = calPair(0.86, 0.85, { l: { liquidity: 5000 } });
    e.hoursToExpiry = 48; e.endMs = NOW + 48 * H;
    l.hoursToExpiry = 72; l.endMs = NOW + 72 * H;
    const sigs = scanMonotonicityArbs([e, l], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('e');
    expect(sigs[0].recommendedSide).toBe('NO');
    expect(sigs[0].marketMidPrice).toBe(0.14);
  });
  it('MA7e: openMarketIds on target skips the signal (strike)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf({ openMarketIds: new Set(['h']) }))).toHaveLength(0);
  });
  it('MA7f: openMarketIds on NON-target leg does not skip (strike)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf({ openMarketIds: new Set(['e']) }));
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('h');
  });
  it('MA7g: open TARGET skip on DAILY legs → wave-76 fallback RESURRECTS on the surviving non-open daily leg', () => {
    const { e, h } = strikePair(0.85, 0.88); // both h=48 daily; structural would target h
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf({ openMarketIds: new Set(['h']) }));
    // Accepted engine behavior: the open-target skip empties `signals`, so the
    // fallback fires on 'e' (daily, non-open; 'h' is excluded from the pool).
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('e');
    expect(sigs[0].alphaSummary).toContain('Daily-resolving fallback');
    expect(sigs[0].rankScore).toBe(0);
  });
});

describe('MA8 — estEdge floor/cap, velocity math, rankScore', () => {
  it('MA8a: estEdge floor 0.05 — daily diff 0.01 → edge max(0.05, 0.03) = 0.05, vel 250 (days 2)', () => {
    const { e, h } = strikePair(0.85, 0.86); // both h=48 daily, diff 0.01
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs[0].estimatedEdge).toBe(0.05);
    expect(sigs[0].velocityBpsPerDay).toBe(250); // round(500/2)
    expect(sigs[0].rankScore).toBe(450); // 250 + 200
  });
  it('MA8b: estEdge cap 0.18 — diff 0.20 → min(0.18, 0.22) = 0.18, vel 360 (days 5)', () => {
    const e = mkt({ conditionId: 'e', question: 'Will Bitcoin close above 100k on December 20?', yesMid: 0.7, noMid: 0.3 });
    const h = mkt({ conditionId: 'h', question: 'Will Bitcoin close above 110k on December 20?', yesMid: 0.9, noMid: 0.1 });
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs[0].estimatedEdge).toBe(0.18);
    expect(sigs[0].velocityBpsPerDay).toBe(360); // round(1800/5)
  });
  it('MA8c: velocity days floor 0.25 — target h=6 → vel round(1800/0.25) = 7200', () => {
    const e = mkt({ conditionId: 'e', question: 'Will Bitcoin close above 100k on December 20?', yesMid: 0.7, noMid: 0.3 });
    const h = mkt({ conditionId: 'h', question: 'Will Bitcoin close above 110k on December 20?', yesMid: 0.9, noMid: 0.1, hoursToExpiry: 6, endMs: NOW + 6 * H });
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs[0].velocityBpsPerDay).toBe(7200);
    expect(sigs[0].hoursToExpiry).toBe(6); // target = harder (liq tie)
  });
  it('MA8d: rankScore capped → vel*0.25 + 200 (vel 100 → 225)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf({ saturatedThemes: new Set(['btc']) }));
    expect(sigs[0].themeCapped).toBe(true);
    expect(sigs[0].rankScore).toBe(225);
  });
  it('MA8e: rankScore cooldown → vel*0.25 + 200; BOTH capped+cd → SINGLE 0.25 factor (not 0.0625)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf({ saturatedThemes: new Set(['btc']), cooldownIds: new Set(['h']) }));
    expect(sigs[0].themeCapped).toBe(true);
    expect(sigs[0].onCooldown).toBe(true);
    expect(sigs[0].rankScore).toBe(225); // 100 * 0.25 + 200, NOT 100*0.0625+200
  });
  it('MA8f: liquidityUsd/volume24hr are Math.round-ed on the target', () => {
    const { e, h } = strikePair(0.85, 0.88, { h: { liquidity: 12345.6, volume24hr: 999.4 } });
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs[0].liquidityUsd).toBe(12346);
    expect(sigs[0].volume24hr).toBe(999);
  });
});

describe('MA9 — wave-76 daily-resolving fallback contract', () => {
  it('MA9a: yesMid 0.5 → dist 0 → edge floor 0.02, side YES (>= 0.5), rankScore FIXED 0', () => {
    const m = mkt({ conditionId: 'solo', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 48 });
    const sigs = scanMonotonicityArbs([m], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0]).toMatchObject({
      conditionId: 'solo', recommendedSide: 'YES', marketMidPrice: 0.5,
      estimatedEdge: 0.02, strategyArm: 'negrisk-structural-arb-starvation',
      rankScore: 0, kind: 'MONOTONIC_ARB',
    });
    expect(sigs[0].velocityBpsPerDay).toBe(100); // round(200/2), days=2
  });
  it('MA9b: yesMid 0.97 → dist 0.47 → edge round4(0.02+0.0282) = 0.0482, side YES; cap 0.08 UNREACHABLE (0.0482 < 0.08)', () => {
    const m = mkt({ conditionId: 'solo', yesMid: 0.97, noMid: 0.03, hoursToExpiry: 48 });
    const sigs = scanMonotonicityArbs([m], 'T', ctxOf());
    expect(sigs[0].estimatedEdge).toBe(0.0482);
    expect(sigs[0].recommendedSide).toBe('YES');
    expect(sigs[0].estimatedEdge).toBeLessThan(0.08); // max dist 0.47 → cap never binds
  });
  it('MA9c: yesMid 0.03 → side NO, sidePrice noMid 0.97 in band', () => {
    const m = mkt({ conditionId: 'solo', yesMid: 0.03, noMid: 0.97, hoursToExpiry: 48 });
    const sigs = scanMonotonicityArbs([m], 'T', ctxOf());
    expect(sigs[0].recommendedSide).toBe('NO');
    expect(sigs[0].marketMidPrice).toBe(0.97);
  });
  // (MA9d merged into MA9b — cap-unreachability is an assertion on the same fixture.)
  it('MA9e: sidePrice out of [0.03,0.97] → fallback suppressed (yesMid 0.029 → NO@0.971)', () => {
    const m = mkt({ conditionId: 'solo', yesMid: 0.029, noMid: 0.971, hoursToExpiry: 48 });
    expect(scanMonotonicityArbs([m], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA9f: openMarketIds excludes the market from the fallback pool', () => {
    const m = mkt({ conditionId: 'solo', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 48 });
    expect(scanMonotonicityArbs([m], 'T', ctxOf({ openMarketIds: new Set(['solo']) }))).toHaveLength(0);
  });
  it('MA9g: highest-liquidity daily market wins; tie → first in input order (stable sort)', () => {
    const low = mkt({ conditionId: 'low', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 48, liquidity: 2000 });
    const high = mkt({ conditionId: 'high', yesMid: 0.6, noMid: 0.4, hoursToExpiry: 48, liquidity: 9000 });
    const sigs = scanMonotonicityArbs([low, high], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('high');
    // tieA/tieB share the default question → same 100k strike → equal-strike skip
    // (MA3b) → no structural signal → fallback pool tie → stable sort keeps 'a'.
    const tieA = mkt({ conditionId: 'a', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 48 });
    const tieB = mkt({ conditionId: 'b', yesMid: 0.6, noMid: 0.4, hoursToExpiry: 48 });
    expect(scanMonotonicityArbs([tieA, tieB], 'T', ctxOf())[0].conditionId).toBe('a');
  });
  it('MA9h: fallback NEVER fires when a structural signal exists', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 48; h.hoursToExpiry = 48; // both daily
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].alphaSummary).toContain('Strike inversion');
    expect(sigs[0].rankScore).not.toBe(0);
  });
  it('MA9i: non-daily markets never get the fallback (h=120 → 0 signals)', () => {
    const m = mkt({ conditionId: 'solo', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 120 });
    expect(scanMonotonicityArbs([m], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA9j: daily window boundaries inclusive — h=24 and h=72 fire; h=23.9 and h=72.1 do not', () => {
    for (const h of [24, 72]) {
      const m = mkt({ conditionId: `h${h}`, yesMid: 0.5, noMid: 0.5, hoursToExpiry: h });
      const sigs = scanMonotonicityArbs([m], 'T', ctxOf());
      expect(sigs).toHaveLength(1);
      // velocity at the daily edges: edge 0.02 → days = max(0.25, h/24)
      expect(sigs[0].velocityBpsPerDay).toBe(h === 24 ? 200 : Math.round(200 / 3)); // h=24 → 200; h=72 → round(66.67) = 67
    }
    for (const h of [23.9, 72.1]) {
      const m = mkt({ conditionId: `h${h}`, yesMid: 0.5, noMid: 0.5, hoursToExpiry: h });
      expect(scanMonotonicityArbs([m], 'T', ctxOf())).toHaveLength(0);
    }
  });
  it('MA9k: alphaSummary format — side@price.toFixed(3), liq toLocaleString en-US, exp hours', () => {
    const m = mkt({ conditionId: 'solo', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 48, liquidity: 10000 });
    const sigs = scanMonotonicityArbs([m], 'T', ctxOf());
    expect(sigs[0].alphaSummary).toBe('Daily-resolving fallback: YES@0.500 liq=$10,000 exp=48h');
  });
  it('MA9l: fallback respects capped/cd flags but rankScore stays 0', () => {
    const m = mkt({ conditionId: 'solo', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 48, theme: 'btc' });
    const sigs = scanMonotonicityArbs([m], 'T', ctxOf({ saturatedThemes: new Set(['btc']), cooldownIds: new Set(['solo']) }));
    expect(sigs[0].themeCapped).toBe(true);
    expect(sigs[0].onCooldown).toBe(true);
    expect(sigs[0].rankScore).toBe(0);
  });
});

describe('MA10 — maxDaysToExpiry boundary (hoursToExpiry/24 <= maxDays inclusive)', () => {
  it('MA10a: pair at exactly maxDays (720h / 30d) is KEPT', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 720; e.endMs = NOW + 720 * H;
    h.hoursToExpiry = 720; h.endMs = NOW + 720 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
    expect(sigs[0].conditionId).toBe('h');
  });
  it('MA10b: pair one hour over maxDays (721h) → harder filtered → no strike signal', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 720; e.endMs = NOW + 720 * H;
    h.hoursToExpiry = 721; h.endMs = NOW + 721 * H;
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf())).toHaveLength(0);
  });
  it('MA10c: custom maxDaysToExpiry honored (5 days → 120h pair dropped)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf({ maxDaysToExpiry: 5 - 0.001 }))).toHaveLength(0);
    expect(scanMonotonicityArbs([e, h], 'T', ctxOf({ maxDaysToExpiry: 5 }))).toHaveLength(1);
  });
});

describe('MA11 — purity, determinism, verbatim fields', () => {
  it('MA11a: frozen inputs never mutated, results stable', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    Object.freeze(e); Object.freeze(h); Object.freeze([e, h]);
    const frozenCtx = ctxOf();
    Object.freeze(frozenCtx.saturatedThemes); Object.freeze(frozenCtx.openMarketIds); Object.freeze(frozenCtx.cooldownIds);
    expect(() => scanMonotonicityArbs([e, h], 'T', frozenCtx)).not.toThrow();
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs).toHaveLength(1);
  });
  it('MA11b: byte-identical repeats (3 rounds)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const input = [e, h];
    const snap = JSON.parse(JSON.stringify(input));
    const r1 = scanMonotonicityArbs(input, 'T', ctxOf());
    const r2 = scanMonotonicityArbs(input, 'T', ctxOf());
    const r3 = scanMonotonicityArbs(input, 'T', ctxOf());
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(JSON.parse(JSON.stringify(input))).toEqual(snap); // input untouched
  });
  it('MA11c: eventTitle passed VERBATIM (no trim, no fallback to question)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], '  Spaced Title  ', ctxOf());
    expect(sigs[0].eventTitle).toBe('  Spaced Title  ');
  });
  it('MA11d: alreadyOpen ALWAYS false, kind ALWAYS MONOTONIC_ARB (structural + fallback)', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    for (const s of scanMonotonicityArbs([e, h], 'T', ctxOf())) {
      expect(s.alreadyOpen).toBe(false);
      expect(s.kind).toBe('MONOTONIC_ARB');
    }
    const solo = mkt({ conditionId: 'solo', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 48 });
    const fb = scanMonotonicityArbs([solo], 'T', ctxOf());
    expect(fb[0].alreadyOpen).toBe(false);
    expect(fb[0].kind).toBe('MONOTONIC_ARB');
  });
  it('MA11e: empty input → [] (never throws)', () => {
    expect(scanMonotonicityArbs([], 'T', ctxOf())).toEqual([]);
  });
  it('MA11f: question field copied verbatim from the TARGET market', () => {
    const { e, h } = strikePair(0.85, 0.88);
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf());
    expect(sigs[0].question).toBe(h.question);
  });
});

describe('MA12 — module & barrel export contract', () => {
  it('MA12a: module exports EXACTLY [scanMonotonicityArbs] (no default export)', () => {
    expect(Object.keys(monoModule).sort()).toEqual(['scanMonotonicityArbs']);
  });
  it('MA12b: barrel does NOT re-export scanMonotonicityArbs (direct-import contract)', () => {
    expect('scanMonotonicityArbs' in barrel).toBe(false);
  });
});

describe('MA13 — starvationMode is a NO-OP for this engine', () => {
  it('MA13a: identical signals with and without starvationMode', () => {
    const { e, h } = strikePair(0.85, 0.86); // daily diff 0.01 → starvation arm
    const base = scanMonotonicityArbs([e, h], 'T', ctxOf());
    const starved = scanMonotonicityArbs([e, h], 'T', ctxOf({ starvationMode: true }));
    expect(starved).toEqual(base);
    expect(base).toHaveLength(1);
    expect(base[0].strategyArm).toBe('negrisk-structural-arb-starvation');
  });
  it('MA13b: starvationMode does not relax non-daily gates', () => {
    const { e, h } = strikePair(0.85, 0.862); // diff 0.012, both NON-daily (h=120)
    e.hoursToExpiry = 120; e.endMs = NOW + 120 * H;
    h.hoursToExpiry = 120; h.endMs = NOW + 120 * H;
    const sigs = scanMonotonicityArbs([e, h], 'T', ctxOf({ starvationMode: true }));
    // 0.012 < 0.015 strict floor → no structural signal; no daily fallback either
    expect(sigs).toHaveLength(0);
  });
});
