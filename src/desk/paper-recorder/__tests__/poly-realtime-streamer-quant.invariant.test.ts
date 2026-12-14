/**
 * poly-realtime-streamer-quant.invariant.test.ts — Invariant & Property Tests for
 * the PolyKit real-time streamer quant primitives (poly-realtime-streamer-quant.ts):
 * PM-03/EEAM1/WVEOD/R9N34 horizon guard resolver, expiry-hours helper, normal CDF,
 * crypto barrier spec parsing, first-passage probability, and shared clamp/round.
 *
 * EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-QUANT (wave 202): hunt implicit
 * invariants & counterexamples (NaN, 0/1 bounds, cross-side leakage, negative size).
 *
 * This module is the PURE-MATH core the whole barrier pipeline trusts: the guard
 * resolver decides which trades get a 50% edge haircut + $20 stake cap (the PM-03
 * `2l96a` -$24.60 jump-risk fix), and computeCryptoBarrierProbYes turns spot/sigma
 * into the pYes that gates every barrier entry. A boundary slip here silently
 * un-guards a horizon band (R9N34 dead zone) or fails OPEN on NaN/zero inputs.
 * The engine suites (tick I14-I17, universe) lock INTEGRATION behavior; THIS suite
 * locks the implicit invariants and counterexamples of the primitives themselves:
 *
 *   Q1  Constant coherence: short/mid threshold both 24h, all three haircuts 0.5,
 *       tolerance 0.05 << 24 => horizon bands disjoint & exhaustive.
 *   Q2  candidateHoursLeft: null/empty/unparseable -> null (guard inactive);
 *       EXPIRED dates yield NEGATIVE hours (never null); now=NaN yields NaN which
 *       the resolver maps to mid-horizon (fail-safe haircut, never fail-open).
 *   Q3  resolveShortHorizonBarrierGuard: strict <24 short boundary, inclusive
 *       >=47.95 long boundary (WVEOD 47.9727 regression), mid [24, 47.95)
 *       (R9N34 40.6 regression); exactly-one-flag exclusivity; strategyArm is
 *       trim+case-insensitive while triggerSource is strict-equality (asymmetry);
 *       OR-semantics never double-haircut; hoursLeft passthrough identity.
 *   Q4  normCdf: F(0) ~ 0.5 (A&S |err| < 7.5e-8), exact symmetry F(-x) = 1 - F(x),
 *       range [0,1] with strict interior for |x| <= 8.2, exact saturation to 1/0
 *       for |x| >= 8.3 (float64 underflow), NaN propagation, non-strict monotone.
 *   Q5  parseCryptoBarrierSpec: 15-min min tenor (inclusive reject), 1080h max
 *       tenor, asset uniqueness (word boundaries), $-price regex + comma/k-suffix,
 *       per-asset sanity bounds (inclusive), direction exclusivity with DEAD
 *       < > <= >= symbol alternatives (\b anchors), touch detection exact-word
 *       only ('reach' yes, 'reaches'/'hits'/'dips to' no), question+description
 *       combined for touch, default nowMs = Date.now().
 *   Q6  computeCryptoBarrierProbYes: !(x > 0) fail-closed for 0/NaN/negative spot,
 *       strike, sigma1m, hoursLeft; sigmaT > 0.002 floor (cutoff ~0.267h when the
 *       0.35 annual-vol floor is inactive, ~0.286h when active — both regimes
 *       exercised in Q6d); [0.05, 0.95] clamp
 *       + 4dp rounding; touched barrier -> null (spot === strike boundary);
 *       ABOVE/BELOW expiry duality pYes(ABOVE) + pYes(BELOW) = 1 after clamp.
 *   Q7  clamp/round2/round4: min>max -> maxVal wins (Math.min-first ordering),
 *       NaN propagation, round-half-away-from-zero on magnitude, 4dp exactness.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  LONG_HORIZON_BARRIER_EDGE_HAIRCUT,
  LONG_HORIZON_BARRIER_HOURS,
  LONG_HORIZON_BARRIER_TOLERANCE_HOURS,
  MID_HORIZON_BARRIER_EDGE_HAIRCUT,
  MID_HORIZON_BARRIER_HOURS,
  SHORT_HORIZON_BARRIER_EDGE_HAIRCUT,
  SHORT_HORIZON_BARRIER_HOURS,
  SHORT_HORIZON_BARRIER_MAX_USD,
  candidateHoursLeft,
  clamp,
  computeCryptoBarrierProbYes,
  normCdf,
  parseCryptoBarrierSpec,
  resolveShortHorizonBarrierGuard,
  round2,
  round4,
} from '../poly-realtime-streamer-quant';
import type { CryptoBarrierSpec, EntryCandidate } from '../poly-realtime-streamer-types';

/** Deterministic clock: 2026-12-12T09:00:00Z (same epoch as the handoff suite). */
const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);
const HOUR_MS = 3_600_000;

/** ISO string for an ms timestamp. */
const iso = (ms: number): string => new Date(ms).toISOString();

/** Minimal EntryCandidate with overridable fields (non-barrier by default). */
function cand(over: Partial<EntryCandidate> = {}): EntryCandidate {
  return {
    conditionId: '0xcond',
    question: 'Will BTC be above $100,000?',
    description: '',
    endDateIso: null,
    yesTokenId: 'yes',
    noTokenId: 'no',
    pYes: 0.5,
    confidence: 0.6,
    strategyArm: 'momentum',
    thesis: 'test',
    triggerSource: 'ws',
    ...over,
  };
}

/** Barrier candidate whose endDateIso sits at now + hoursLeft. */
function barrierCand(hoursLeft: number | null, over: Partial<EntryCandidate> = {}): EntryCandidate {
  return cand({
    strategyArm: 'barrier-vol-quant',
    endDateIso: hoursLeft === null ? null : iso(T0 + hoursLeft * HOUR_MS),
    ...over,
  });
}

/** Minimal CryptoBarrierSpec with overridable fields. */
function spec(over: Partial<CryptoBarrierSpec> = {}): CryptoBarrierSpec {
  return {
    asset: 'BTC',
    strike: 100_000,
    direction: 'ABOVE',
    hoursLeft: 48,
    isTouchBarrier: false,
    ...over,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

// ─── Q1: guard constant coherence ────────────────────────────────────────────

describe('Q1: guard constant coherence', () => {
  it('Q1a: short and mid horizon thresholds are identical (24h)', () => {
    expect(SHORT_HORIZON_BARRIER_HOURS).toBe(24);
    expect(MID_HORIZON_BARRIER_HOURS).toBe(24);
  });

  it('Q1b: all three horizon haircuts are 0.5 (symmetric guards)', () => {
    expect(SHORT_HORIZON_BARRIER_EDGE_HAIRCUT).toBe(0.5);
    expect(LONG_HORIZON_BARRIER_EDGE_HAIRCUT).toBe(0.5);
    expect(MID_HORIZON_BARRIER_EDGE_HAIRCUT).toBe(0.5);
  });

  it('Q1c: long-horizon tolerance (0.05h) is far below the 24h short threshold', () => {
    // The WVEOD comment claims "no candidate can satisfy both guards" — the
    // tolerance band must stay orders of magnitude below the short-horizon cut.
    expect(LONG_HORIZON_BARRIER_TOLERANCE_HOURS).toBe(0.05);
    expect(LONG_HORIZON_BARRIER_TOLERANCE_HOURS).toBeLessThan(SHORT_HORIZON_BARRIER_HOURS);
  });

  it('Q1d: short-horizon stake cap is a positive finite USD amount', () => {
    expect(SHORT_HORIZON_BARRIER_MAX_USD).toBe(20);
    expect(Number.isFinite(SHORT_HORIZON_BARRIER_MAX_USD)).toBe(true);
    expect(SHORT_HORIZON_BARRIER_MAX_USD).toBeGreaterThan(0);
  });

  it('Q1e: horizon bands are disjoint and exhaustive for finite hoursLeft', () => {
    // short = (-inf, 24), mid = [24, 47.95), long = [47.95, +inf): a sweep of
    // the boundary neighborhood never yields two flags at once nor a gap.
    const longCut = LONG_HORIZON_BARRIER_HOURS - LONG_HORIZON_BARRIER_TOLERANCE_HOURS;
    for (const h of [-100, -1, 0, 23.9999, 24, 24.0001, 40.6, longCut - 1e-9, longCut, longCut + 1e-9, 48, 1000]) {
      const g = resolveShortHorizonBarrierGuard(barrierCand(h), T0);
      const flags = [g.isShortHorizon, g.isMidHorizon, g.isLongHorizon].filter(Boolean).length;
      expect(flags, `h=${h}`).toBe(1);
      const expected = h < SHORT_HORIZON_BARRIER_HOURS ? 'short' : h < longCut ? 'mid' : 'long';
      const actual = g.isShortHorizon ? 'short' : g.isMidHorizon ? 'mid' : 'long';
      expect(actual, `h=${h}`).toBe(expected);
    }
  });
});

// ─── Q2: candidateHoursLeft ──────────────────────────────────────────────────

describe('Q2: candidateHoursLeft', () => {
  it('Q2a: null and empty-string endDateIso both yield null (guard inactive)', () => {
    expect(candidateHoursLeft(null, T0)).toBeNull();
    expect(candidateHoursLeft('', T0)).toBeNull();
  });

  it('Q2b: unparseable dates yield null, never NaN', () => {
    expect(candidateHoursLeft('not-a-date', T0)).toBeNull();
    expect(candidateHoursLeft('NaN', T0)).toBeNull();
    expect(candidateHoursLeft('1e999', T0)).toBeNull();
    expect(candidateHoursLeft('2026-13-45T99:99:99Z', T0)).toBeNull();
  });

  it('Q2c: expired dates yield NEGATIVE hours (fail-safe, never null)', () => {
    // An expired market must NOT look "unknown": the resolver maps negative
    // hoursLeft to short-horizon (haircut + stake cap), the conservative side.
    const h = candidateHoursLeft(iso(T0 - 2 * HOUR_MS), T0);
    expect(h).toBe(-2);
    expect(h).not.toBeNull();
  });

  it('Q2d: now = NaN yields NaN (not null) — resolver maps it to mid-horizon', () => {
    const h = candidateHoursLeft(iso(T0 + HOUR_MS), NaN);
    expect(h).toBeNaN();
    const g = resolveShortHorizonBarrierGuard(barrierCand(1), NaN);
    // NaN comparisons are all false => !short && !long => mid (fail-safe haircut).
    expect(g.isMidHorizon).toBe(true);
    expect(g.isShortHorizon).toBe(false);
    expect(g.isLongHorizon).toBe(false);
    expect(g.edgeMultiplier).toBe(0.5);
  });

  it('Q2e: exact ms-to-hours conversion (1h = 3_600_000 ms)', () => {
    expect(candidateHoursLeft(iso(T0 + HOUR_MS), T0)).toBe(1);
    expect(candidateHoursLeft(iso(T0 + 90 * 60_000), T0)).toBe(1.5);
    expect(candidateHoursLeft(iso(T0), T0)).toBe(0);
  });

  it('Q2f: now = -Infinity yields +Infinity hours (resolver maps to long-horizon)', () => {
    const h = candidateHoursLeft(iso(T0 + HOUR_MS), -Infinity);
    expect(h).toBe(Number.POSITIVE_INFINITY);
    const g = resolveShortHorizonBarrierGuard(barrierCand(1), -Infinity);
    expect(g.isLongHorizon).toBe(true);
    expect(g.isShortHorizon).toBe(false);
    expect(g.edgeMultiplier).toBe(0.5);
  });
});

// ─── Q3: resolveShortHorizonBarrierGuard ─────────────────────────────────────

describe('Q3: resolveShortHorizonBarrierGuard', () => {
  it('Q3a: non-barrier candidate -> all flags false, multiplier 1, Infinity cap', () => {
    const g = resolveShortHorizonBarrierGuard(cand({ endDateIso: iso(T0 + HOUR_MS) }), T0);
    expect(g.isShortHorizon).toBe(false);
    expect(g.isMidHorizon).toBe(false);
    expect(g.isLongHorizon).toBe(false);
    expect(g.edgeMultiplier).toBe(1);
    expect(g.maxStakeUsd).toBe(Number.POSITIVE_INFINITY);
    // hoursLeft is still resolved for non-barrier candidates (informational).
    expect(g.hoursLeft).toBe(1);
  });

  it('Q3b: strategyArm match is trim + case-insensitive', () => {
    for (const arm of ['barrier-vol-quant', ' Barrier-Vol-Quant ', 'BARRIER-VOL-QUANT']) {
      const g = resolveShortHorizonBarrierGuard(
        cand({ strategyArm: arm, endDateIso: iso(T0 + HOUR_MS) }),
        T0,
      );
      expect(g.isShortHorizon, `arm=${JSON.stringify(arm)}`).toBe(true);
      expect(g.edgeMultiplier).toBe(0.5);
    }
  });

  it('Q3c: triggerSource match is STRICT equality (asymmetry vs strategyArm)', () => {
    const exact = resolveShortHorizonBarrierGuard(
      cand({ triggerSource: 'ws-barrier-quant', endDateIso: iso(T0 + HOUR_MS) }),
      T0,
    );
    expect(exact.isShortHorizon).toBe(true);
    // Case/whitespace variants do NOT match triggerSource (strict === only).
    for (const src of ['WS-BARRIER-QUANT', ' ws-barrier-quant', 'ws-barrier-quant ']) {
      const g = resolveShortHorizonBarrierGuard(cand({ triggerSource: src, endDateIso: iso(T0 + HOUR_MS) }), T0);
      expect(g.isShortHorizon, `src=${JSON.stringify(src)}`).toBe(false);
      expect(g.edgeMultiplier).toBe(1);
    }
  });

  it('Q3d: barrier + null endDateIso -> guard inactive (all false, multiplier 1)', () => {
    const g = resolveShortHorizonBarrierGuard(barrierCand(null), T0);
    expect(g.isShortHorizon).toBe(false);
    expect(g.isMidHorizon).toBe(false);
    expect(g.isLongHorizon).toBe(false);
    expect(g.hoursLeft).toBeNull();
    expect(g.edgeMultiplier).toBe(1);
    expect(g.maxStakeUsd).toBe(Number.POSITIVE_INFINITY);
  });

  it('Q3e: short-horizon boundary is STRICT < 24h (23.9999 short, 24 mid)', () => {
    const just = resolveShortHorizonBarrierGuard(barrierCand(23.9999), T0);
    expect(just.isShortHorizon).toBe(true);
    expect(just.edgeMultiplier).toBe(0.5);
    expect(just.maxStakeUsd).toBe(SHORT_HORIZON_BARRIER_MAX_USD);

    const exact = resolveShortHorizonBarrierGuard(barrierCand(24), T0);
    expect(exact.isShortHorizon).toBe(false);
    expect(exact.isMidHorizon).toBe(true);
    expect(exact.maxStakeUsd).toBe(Number.POSITIVE_INFINITY);
  });

  it('Q3f: long-horizon boundary is INCLUSIVE >= 47.95h (WVEOD regression)', () => {
    // paper-1797051698231-wveod: true 47.9727h displayed as "48.0h" — the
    // tolerance band must guard it exactly like 48.1h.
    const wveod = resolveShortHorizonBarrierGuard(barrierCand(47.9727), T0);
    expect(wveod.isLongHorizon).toBe(true);
    expect(wveod.isMidHorizon).toBe(false);
    expect(wveod.edgeMultiplier).toBe(0.5);

    const cut = resolveShortHorizonBarrierGuard(barrierCand(47.95), T0);
    expect(cut.isLongHorizon).toBe(true);

    const below = resolveShortHorizonBarrierGuard(barrierCand(47.9499), T0);
    expect(below.isLongHorizon).toBe(false);
    expect(below.isMidHorizon).toBe(true);
  });

  it('Q3g: R9N34 regression — 40.6h mid-horizon dead zone is guarded', () => {
    // paper-1797078251960-r9n34: 40.6h, 9.0% raw edge, edgeMultiplier was 1
    // (neither guard fired) and stopped at -784bps CLV. Now: mid-horizon.
    const g = resolveShortHorizonBarrierGuard(barrierCand(40.6), T0);
    expect(g.isMidHorizon).toBe(true);
    expect(g.isShortHorizon).toBe(false);
    expect(g.isLongHorizon).toBe(false);
    expect(g.edgeMultiplier).toBe(0.5);
    expect(g.maxStakeUsd).toBe(Number.POSITIVE_INFINITY);
  });

  it('Q3h: negative hoursLeft (expired) maps to short-horizon (fail-safe)', () => {
    const g = resolveShortHorizonBarrierGuard(barrierCand(-5), T0);
    expect(g.isShortHorizon).toBe(true);
    expect(g.edgeMultiplier).toBe(0.5);
    expect(g.maxStakeUsd).toBe(SHORT_HORIZON_BARRIER_MAX_USD);
    expect(g.hoursLeft).toBe(-5);
  });

  it('Q3i: exactly one horizon flag for any known finite hoursLeft', () => {
    for (const h of [-10, 0, 12, 23.999, 24, 30, 47.949, 47.95, 48, 100, 500]) {
      const g = resolveShortHorizonBarrierGuard(barrierCand(h), T0);
      const flags = [g.isShortHorizon, g.isMidHorizon, g.isLongHorizon].filter(Boolean);
      expect(flags.length, `h=${h}`).toBe(1);
    }
  });

  it('Q3j: edgeMultiplier is 0.5 for every guarded band, 1 only when unguarded', () => {
    const guarded = [0, 24, 40.6, 48].map((h) => resolveShortHorizonBarrierGuard(barrierCand(h), T0));
    for (const g of guarded) expect(g.edgeMultiplier).toBe(0.5);
    const unguarded = [
      resolveShortHorizonBarrierGuard(barrierCand(null), T0),
      resolveShortHorizonBarrierGuard(cand({ endDateIso: iso(T0 + HOUR_MS) }), T0),
    ];
    for (const g of unguarded) expect(g.edgeMultiplier).toBe(1);
  });

  it('Q3k: maxStakeUsd is $20 ONLY for short-horizon, Infinity otherwise', () => {
    expect(resolveShortHorizonBarrierGuard(barrierCand(1), T0).maxStakeUsd).toBe(20);
    expect(resolveShortHorizonBarrierGuard(barrierCand(24), T0).maxStakeUsd).toBe(Number.POSITIVE_INFINITY);
    expect(resolveShortHorizonBarrierGuard(barrierCand(48), T0).maxStakeUsd).toBe(Number.POSITIVE_INFINITY);
  });

  it('Q3l: hoursLeft passthrough identity (guard.hoursLeft === candidateHoursLeft)', () => {
    for (const h of [0.5, 24, 40.6, 47.9727, -3]) {
      const c = barrierCand(h);
      const g = resolveShortHorizonBarrierGuard(c, T0);
      expect(g.hoursLeft).toBe(candidateHoursLeft(c.endDateIso, T0));
    }
  });

  it('Q3m: OR-semantics — both sources matching yields ONE classification, no double haircut', () => {
    const g = resolveShortHorizonBarrierGuard(
      cand({
        strategyArm: 'barrier-vol-quant',
        triggerSource: 'ws-barrier-quant',
        endDateIso: iso(T0 + HOUR_MS),
      }),
      T0,
    );
    expect(g.isShortHorizon).toBe(true);
    expect(g.edgeMultiplier).toBe(0.5); // not 0.25 or 0
    expect(g.maxStakeUsd).toBe(20);
  });
});

// ─── Q4: normCdf ─────────────────────────────────────────────────────────────

describe('Q4: normCdf', () => {
  it('Q4a: F(0) = 0.5 within the A&S approximation error bound', () => {
    expect(Math.abs(normCdf(0) - 0.5)).toBeLessThan(7.5e-8);
  });

  it('Q4b: exact symmetry F(-x) = 1 - F(x) across the grid', () => {
    for (let x = -8; x <= 8; x += 0.01) {
      expect(Math.abs(normCdf(-x) - (1 - normCdf(x)))).toBeLessThanOrEqual(1e-15);
    }
  });

  it('Q4c: known reference values within 7.5e-8 (A&S 7.1.26 accuracy)', () => {
    expect(Math.abs(normCdf(1) - 0.8413447460685429)).toBeLessThan(7.5e-8);
    expect(Math.abs(normCdf(-1) - 0.15865525393145707)).toBeLessThan(7.5e-8);
    expect(Math.abs(normCdf(1.96) - 0.9750021048517795)).toBeLessThan(7.5e-8);
    expect(Math.abs(normCdf(-1.96) - 0.0249978951482204)).toBeLessThan(7.5e-8);
  });

  it('Q4d: range is [0,1] for all finite x; strict interior for |x| <= 8.2', () => {
    for (let x = -10; x <= 10; x += 0.1) {
      const v = normCdf(x);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
      if (Math.abs(x) <= 8.2) {
        expect(v).toBeGreaterThan(0);
        expect(v).toBeLessThan(1);
      }
    }
  });

  it('Q4e: float64 saturation — F(8.3) === 1 and F(-8.4) === 0 exactly', () => {
    // Beyond |x| ~ 8.3 the exp(-ax^2) term underflows and erf rounds to 1,
    // so the CDF saturates to EXACTLY 1/0 (not merely < 1e-16 away).
    expect(normCdf(8.3)).toBe(1);
    expect(normCdf(8.4)).toBe(1);
    expect(normCdf(10)).toBe(1);
    // The negative side saturates one notch later (asymmetry of the erf tail):
    // F(-8.3) is tiny but NOT exactly 0; F(-8.4) is.
    expect(normCdf(-8.3)).toBeGreaterThan(0);
    expect(normCdf(-8.3)).toBeLessThan(1e-16);
    expect(normCdf(-8.4)).toBe(0);
    expect(normCdf(-10)).toBe(0);
    // Just below saturation the interior is still strict.
    expect(normCdf(8)).toBeLessThan(1);
    expect(normCdf(-8)).toBeGreaterThan(0);
  });

  it('Q4f: monotone non-strict across [-10, 10] (plateaus only at saturation)', () => {
    let prev = -1;
    for (let x = -10; x <= 10; x += 0.01) {
      const v = normCdf(x);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  it('Q4g: NaN propagates; +/-Infinity saturate to 1/0', () => {
    expect(normCdf(NaN)).toBeNaN();
    expect(normCdf(Number.POSITIVE_INFINITY)).toBe(1);
    expect(normCdf(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

// ─── Q5: parseCryptoBarrierSpec ──────────────────────────────────────────────

describe('Q5: parseCryptoBarrierSpec', () => {
  const parse = (q: string, d = '', endMs: number | null = T0 + 48 * HOUR_MS, nowMs = T0) =>
    parseCryptoBarrierSpec(q, d, endMs === null ? null : iso(endMs), nowMs);

  it('Q5a: null endDateIso yields null', () => {
    expect(parse('Will BTC be above $100,000?', '', null)).toBeNull();
  });

  it('Q5b: unparseable endDateIso yields null', () => {
    expect(parseCryptoBarrierSpec('Will BTC be above $100,000?', '', 'not-a-date', T0)).toBeNull();
  });

  it('Q5c: minimum tenor — end <= now + 15min is rejected (inclusive boundary)', () => {
    expect(parse('Will BTC be above $100,000?', '', T0 + 14 * 60_000)).toBeNull();
    // Exactly now + 15min: `endMs <= nowMs + 15*60_000` is TRUE -> rejected.
    expect(parse('Will BTC be above $100,000?', '', T0 + 15 * 60_000)).toBeNull();
    const ok = parse('Will BTC be above $100,000?', '', T0 + 16 * 60_000);
    expect(ok).not.toBeNull();
    expect(ok?.hoursLeft).toBeCloseTo(16 / 60, 10);
  });

  it('Q5d: maximum tenor — hoursLeft > 1080h (45d) rejected, exactly 1080h accepted', () => {
    expect(parse('Will BTC be above $100,000?', '', T0 + 1081 * HOUR_MS)).toBeNull();
    expect(parse('Will BTC be above $100,000?', '', T0 + 1080 * HOUR_MS)).not.toBeNull();
  });

  it('Q5e: exclusion keywords (ETF/market cap/ATH/...) reject the market', () => {
    expect(parse('Will the BTC ETF be approved above $100,000?')).toBeNull();
    expect(parse('Will BTC market cap exceed $100,000?')).toBeNull();
    expect(parse('Will BTC hit a new ATH above $100,000?')).toBeNull();
    expect(parse('Will MSTR buy BTC above $100,000?')).toBeNull();
    expect(parse('Will BTC dominance exceed 60% above $100,000?')).toBeNull();
  });

  it('Q5f: asset uniqueness — zero or multiple assets reject', () => {
    expect(parse('Will it be above $100,000?')).toBeNull();
    expect(parse('Will BTC and ETH be above $100,000?')).toBeNull();
    expect(parse('Will ETH or BTC be above $100,000?')).toBeNull();
  });

  it('Q5g: asset matching respects word boundaries (no substring leakage)', () => {
    // 'abtc' contains 'btc' but \bbtc\b must NOT match; 'whether' contains
    // 'eth'; 'console' contains 'sol'.
    expect(parse('Will abtc be above $100,000?')).toBeNull();
    expect(parse('Will whether be above $100,000?')).toBeNull();
    expect(parse('Will console be above $100,000?')).toBeNull();
    expect(parse('Will Bitcoin be above $100,000?')?.asset).toBe('BTC');
    expect(parse('Will Ethereum be above $3,500?')?.asset).toBe('ETH');
    expect(parse('Will Solana be above $200?')?.asset).toBe('SOL');
  });

  it('Q5h: price regex requires $ prefix; missing/$0/negative reject', () => {
    expect(parse('Will BTC be above 100000?')).toBeNull();
    expect(parse('Will BTC be above $0?')).toBeNull();
    expect(parse('Will BTC be above $-5?')).toBeNull();
  });

  it('Q5i: comma thousands and k/K suffix parse correctly', () => {
    expect(parse('Will BTC be above $150,000?')?.strike).toBe(150_000);
    expect(parse('Will BTC be above $150k?')?.strike).toBe(150_000);
    expect(parse('Will BTC be above $150K?')?.strike).toBe(150_000);
    expect(parse('Will ETH be above $3,500.5?')?.strike).toBe(3_500.5);
    expect(parse('Will BTC be above $ 100,000?')?.strike).toBe(100_000);
  });

  it('Q5j: per-asset sanity bounds are INCLUSIVE (min and max accepted)', () => {
    expect(parse('Will BTC be above $4,999?')).toBeNull();
    expect(parse('Will BTC be above $5,000?')).not.toBeNull();
    expect(parse('Will BTC be above $500,000?')).not.toBeNull();
    expect(parse('Will BTC be above $500,001?')).toBeNull();
    expect(parse('Will ETH be above $199?')).toBeNull();
    expect(parse('Will ETH be above $200?')).not.toBeNull();
    expect(parse('Will ETH be above $30,000?')).not.toBeNull();
    expect(parse('Will ETH be above $30,001?')).toBeNull();
    expect(parse('Will SOL be above $4.99?')).toBeNull();
    expect(parse('Will SOL be above $5?')).not.toBeNull();
    expect(parse('Will SOL be above $2,500?')).not.toBeNull();
    expect(parse('Will SOL be above $2,501?')).toBeNull();
  });

  it('Q5k: direction exclusivity — both or neither direction rejects', () => {
    expect(parse('Will BTC be above or below $100,000?')).toBeNull();
    expect(parse('Will BTC be $100,000?')).toBeNull();
    expect(parse('Will BTC be above $100,000?')?.direction).toBe('ABOVE');
    expect(parse('Will BTC be below $100,000?')?.direction).toBe('BELOW');
  });

  it('Q5l: DEAD symbol alternatives — < > <= >= never match (\\b anchor quirk)', () => {
    // The direction regexes anchor with \b on both sides, which can never match
    // around non-word symbols, so '<', '>', '<=', '>=' are dead alternatives:
    // a symbol-only direction yields isBelow === isAbove === false -> null.
    expect(parse('Will BTC be < $100,000?')).toBeNull();
    expect(parse('Will BTC be > $100,000?')).toBeNull();
    expect(parse('Will BTC be <= $100,000?')).toBeNull();
    expect(parse('Will BTC be >= $100,000?')).toBeNull();
    // Word forms still work.
    expect(parse('Will BTC be under $100,000?')?.direction).toBe('BELOW');
    expect(parse('Will BTC be over $100,000?')?.direction).toBe('ABOVE');
    expect(parse('Will BTC be greater than $100,000?')?.direction).toBe('ABOVE');
    expect(parse('Will BTC be less than $100,000?')?.direction).toBe('BELOW');
    expect(parse('Will BTC be at least $100,000?')?.direction).toBe('ABOVE');
    expect(parse('Will BTC fall below $100,000?')?.direction).toBe('BELOW');
  });

  it('Q5m: touch detection is EXACT-WORD only (inflected forms do NOT match)', () => {
    // \b(reach|hit|dip to|drop to|...)\b — 'reaches'/'hits'/'dips to' fail the
    // trailing \b (or the literal), so they do NOT flag a touch barrier. They
    // also fail the DIRECTION regexes (same exact-word anchoring), so an
    // inflected-only question yields isBelow === isAbove === false -> null.
    expect(parse('Will BTC reach $100,000?')).toMatchObject({ direction: 'ABOVE', isTouchBarrier: true });
    expect(parse('Will BTC reaches $100,000?')).toBeNull();
    expect(parse('Will BTC hit $100,000?')).toMatchObject({ direction: 'ABOVE', isTouchBarrier: true });
    expect(parse('Will BTC hits $100,000?')).toBeNull();
    expect(parse('Will BTC dip to $90,000?')).toMatchObject({ direction: 'BELOW', isTouchBarrier: true });
    expect(parse('Will BTC dips to $90,000?')).toBeNull();
  });

  it('Q5n: touch detection scans question + description combined', () => {
    expect(parse('Will BTC be above $100,000?', 'Settled on any 1m candle')?.isTouchBarrier).toBe(true);
    expect(parse('Will BTC be above $100,000?', 'Settled on a 1-minute candle')?.isTouchBarrier).toBe(true);
    expect(parse('Will BTC be above $100,000?', 'Settled on a 1 minute candle')?.isTouchBarrier).toBe(true);
    expect(parse('Will BTC be above $100,000?', 'Settled on any candle')?.isTouchBarrier).toBe(true);
    expect(parse('Will BTC be above $100,000?', 'Resolves if price reach $100,000')?.isTouchBarrier).toBe(true);
    // 'reaches' in desc only -> still false (exact-word quirk applies to desc too).
    expect(parse('Will BTC be above $100,000?', 'Resolves if price reaches $100,000')?.isTouchBarrier).toBe(false);
    expect(parse('Will BTC be above $100,000?', 'Plain expiry settlement')?.isTouchBarrier).toBe(false);
  });

  it('Q5o: touch keyword also implies direction (reach/hit => ABOVE)', () => {
    // 'reach'/'hit' are in the isAbove alternation, so a touch market without
    // an explicit below-word resolves as ABOVE.
    const s = parse('Will BTC reach $100,000?');
    expect(s?.direction).toBe('ABOVE');
    expect(s?.isTouchBarrier).toBe(true);
  });

  it('Q5p: hoursLeft in the spec is the exact (endMs - nowMs) conversion', () => {
    expect(parse('Will BTC be above $100,000?')?.hoursLeft).toBe(48);
    expect(parse('Will BTC be above $100,000?', '', T0 + 90 * 60_000)?.hoursLeft).toBe(1.5);
  });

  it('Q5q: default nowMs falls back to Date.now()', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const s = parseCryptoBarrierSpec('Will BTC be above $100,000?', '', iso(T0 + 48 * HOUR_MS));
    expect(s).not.toBeNull();
    expect(s?.hoursLeft).toBe(48);
  });
});

// ─── Q6: computeCryptoBarrierProbYes ─────────────────────────────────────────

describe('Q6: computeCryptoBarrierProbYes', () => {
  it('Q6a: fail-closed on non-positive/NaN spot, strike, sigma1m, hoursLeft', () => {
    // The `!(x > 0)` idiom catches 0, negatives AND NaN in one guard.
    expect(computeCryptoBarrierProbYes(spec(), 0, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec(), -1, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec(), NaN, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ strike: 0 }), 99_000, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ strike: NaN }), 99_000, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec(), 99_000, 0)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec(), 99_000, -0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec(), 99_000, NaN)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ hoursLeft: 0 }), 99_000, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ hoursLeft: -1 }), 99_000, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ hoursLeft: NaN }), 99_000, 0.0005)).toBeNull();
  });

  it('Q6b: valid inputs produce a finite probability in [0.05, 0.95]', () => {
    const p = computeCryptoBarrierProbYes(spec(), 99_000, 0.0005);
    expect(p).not.toBeNull();
    expect(p!).toBeGreaterThanOrEqual(0.05);
    expect(p!).toBeLessThanOrEqual(0.95);
    expect(Number.isFinite(p!)).toBe(true);
  });

  it('Q6c: output is rounded to exactly 4 decimal places', () => {
    for (const spot of [99_000, 95_000, 105_000, 120_000]) {
      const p = computeCryptoBarrierProbYes(spec(), spot, 0.0005)!;
      // toFixed round-trip (NOT `p * 10000 % 1`, which is float-flawed:
      // 0.349 * 10000 = 3489.9999999999995).
      expect(p).toBe(Number(p.toFixed(4)));
    }
  });

  it('Q6d: sigmaT floor — tiny hoursLeft returns null; 0.35 annual-vol floor is load-bearing', () => {
    // Regime A — floor INACTIVE (sigma1m=0.0005 -> raw annualVol 0.3625 > 0.35):
    // cutoff h* = 8760*(0.002/0.3625)^2 ~= 0.267h. h=0.2 -> sigmaT 0.00173 <= 0.002
    // -> null; h=0.3 -> sigmaT 0.00212 > 0.002 -> passes the floor.
    expect(computeCryptoBarrierProbYes(spec({ hoursLeft: 0.2 }), 99_000, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ hoursLeft: 0.3 }), 99_000, 0.0005)).not.toBeNull();
    // Regime B — floor ACTIVE (sigma1m=0.0001 -> raw annualVol 0.0725 << 0.35, so
    // Math.max(0.35, ...) lifts it to 0.35). At h=1: floored sigmaT = 0.35*sqrt(1/8760)
    // = 0.00374 > 0.002 -> non-null; WITHOUT the floor sigmaT = 0.0725*0.010684 =
    // 0.00077 <= 0.002 -> null. Deleting the floor makes this assertion fail, so the
    // 0.35 minimum is locked (reviewer M-1).
    expect(computeCryptoBarrierProbYes(spec({ hoursLeft: 1 }), 99_000, 0.0001)).not.toBeNull();
  });

  it('Q6e: probability clamps to [0.05, 0.95] at both extremes', () => {
    // Deep ITM ABOVE (spot far above strike, long horizon) -> pYes ~ 1 -> 0.95.
    expect(computeCryptoBarrierProbYes(spec({ hoursLeft: 720 }), 200_000, 0.0005)).toBe(0.95);
    // Deep OTM ABOVE -> pYes ~ 0 -> 0.05.
    expect(computeCryptoBarrierProbYes(spec({ hoursLeft: 720 }), 50_000, 0.0005)).toBe(0.05);
  });

  it('Q6f: touched barrier (spot already across strike) returns null', () => {
    // ABOVE touched when spot >= strike; BELOW touched when spot <= strike.
    expect(computeCryptoBarrierProbYes(spec({ isTouchBarrier: true }), 100_001, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ isTouchBarrier: true, direction: 'BELOW' }), 99_999, 0.0005)).toBeNull();
  });

  it('Q6g: spot === strike is the TOUCHED boundary (inclusive >= / <=)', () => {
    expect(computeCryptoBarrierProbYes(spec({ isTouchBarrier: true }), 100_000, 0.0005)).toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ isTouchBarrier: true, direction: 'BELOW' }), 100_000, 0.0005)).toBeNull();
    // One tick away is NOT touched.
    expect(computeCryptoBarrierProbYes(spec({ isTouchBarrier: true }), 99_999, 0.0005)).not.toBeNull();
    expect(computeCryptoBarrierProbYes(spec({ isTouchBarrier: true, direction: 'BELOW' }), 100_001, 0.0005)).not.toBeNull();
  });

  it('Q6h: ABOVE/BELOW expiry duality — pYes(ABOVE) + pYes(BELOW) = 1 after clamp', () => {
    for (const [spot, hl] of [[99_000, 48], [105_000, 48], [200_000, 720], [50_000, 720], [100_000, 24]] as const) {
      const above = computeCryptoBarrierProbYes(spec({ direction: 'ABOVE', hoursLeft: hl }), spot, 0.0005)!;
      const below = computeCryptoBarrierProbYes(spec({ direction: 'BELOW', hoursLeft: hl }), spot, 0.0005)!;
      // Clamp is symmetric around the duality, so the sum stays exactly 1.
      expect(above + below, `spot=${spot} hl=${hl}`).toBeCloseTo(1, 10);
    }
  });

  it('Q6i: touch probability is symmetric in spot/strike distance (log-distance)', () => {
    // pTouch uses |log(spot/strike)| — mirroring the spot around the strike in
    // log-space yields the same touch probability.
    const pAbove = computeCryptoBarrierProbYes(spec({ isTouchBarrier: true }), 90_000, 0.0005)!;
    const pBelow = computeCryptoBarrierProbYes(
      spec({ isTouchBarrier: true, direction: 'BELOW' }),
      100_000 * 100_000 / 90_000, // log-mirror of 90k around 100k
      0.0005,
    )!;
    expect(pAbove).toBe(pBelow);
  });

  it('Q6j: volAnchor changes the probability (anchor is consumed, not ignored)', () => {
    const noAnchor = computeCryptoBarrierProbYes(spec(), 99_000, 0.0005);
    const withAnchor = computeCryptoBarrierProbYes(spec(), 99_000, 0.0005, {
      high24h: 101_000,
      low24h: 98_000,
    });
    expect(withAnchor).not.toBeNull();
    expect(withAnchor).not.toBe(noAnchor);
  });

  it('Q6k: higher sigma1m raises ABOVE touch probability (monotone in vol)', () => {
    const lo = computeCryptoBarrierProbYes(spec({ isTouchBarrier: true }), 95_000, 0.0003)!;
    const hi = computeCryptoBarrierProbYes(spec({ isTouchBarrier: true }), 95_000, 0.003)!;
    expect(hi).toBeGreaterThan(lo);
  });

  it('Q6l: longer horizon raises ABOVE touch probability (monotone in time)', () => {
    const near = computeCryptoBarrierProbYes(spec({ isTouchBarrier: true, hoursLeft: 6 }), 95_000, 0.0005)!;
    const far = computeCryptoBarrierProbYes(spec({ isTouchBarrier: true, hoursLeft: 96 }), 95_000, 0.0005)!;
    expect(far).toBeGreaterThan(near);
  });
});

// ─── Q7: clamp / round2 / round4 ─────────────────────────────────────────────

describe('Q7: clamp / round2 / round4', () => {
  it('Q7a: clamp bounds a value into [min, max]', () => {
    expect(clamp(0, 1, 0.5)).toBe(0.5);
    expect(clamp(0, 1, -5)).toBe(0);
    expect(clamp(0, 1, 5)).toBe(1);
    expect(clamp(0, 1, 0)).toBe(0);
    expect(clamp(0, 1, 1)).toBe(1);
  });

  it('Q7b: clamp with min > max returns maxVal (Math.min-first ordering)', () => {
    // Math.min(max, Math.max(min, val)): the inner max wins, then min collapses
    // to maxVal — an inverted range degenerates to maxVal, NOT minVal.
    expect(clamp(2, 1, 1.5)).toBe(1);
    expect(clamp(2, 1, 100)).toBe(1);
    expect(clamp(2, 1, -100)).toBe(1);
  });

  it('Q7c: clamp propagates NaN from ANY argument', () => {
    expect(clamp(0, 1, NaN)).toBeNaN();
    // Math.max(NaN, x) = NaN and Math.min(x, NaN) = NaN — NaN poisons both
    // layers regardless of which argument carries it.
    expect(clamp(NaN, 1, 0.5)).toBeNaN();
    expect(clamp(0, NaN, 0.5)).toBeNaN();
  });

  it('Q7d: round2 follows Math.round(n*100)/100 on the float64 product', () => {
    // 1.005*100 = 100.49999999999999 (float64 artifact) -> rounds DOWN to 1.00;
    // 2.675*100 = 267.5 EXACTLY (the product rounds up to a clean .5) ->
    // Math.round(267.5) = 268 (half toward +inf) -> 2.68.
    expect(round2(1.005)).toBe(1);
    expect(round2(2.675)).toBe(2.68);
    expect(round2(-1.005)).toBe(-1);
    expect(round2(1.2345)).toBe(1.23);
    expect(round2(1.235)).toBe(1.24);
  });

  it('Q7e: round4 follows Math.round half-toward-+inf semantics (NOT half-away-from-zero)', () => {
    // 0.12345*10000 = 1234.5 -> Math.round -> 1235 -> 0.1235; but
    // -0.12345*10000 = -1234.5 -> Math.round(-1234.5) = -1234 (half toward +inf,
    // i.e. TOWARD zero for negatives) -> -0.1234. Asymmetric by design.
    expect(round4(0.12345)).toBe(0.1235);
    expect(round4(-0.12345)).toBe(-0.1234);
    expect(round4(0.12344)).toBe(0.1234);
    // 0.1 + 0.2 = 0.30000000000000004 -> round4 recovers the exact 0.3.
    expect(round4(0.1 + 0.2)).toBe(0.3);
  });

  it('Q7f: round2/round4 propagate NaN and preserve +/-Infinity', () => {
    expect(round2(NaN)).toBeNaN();
    expect(round4(NaN)).toBeNaN();
    expect(round2(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(round4(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('Q7g: round2/round4 outputs are exact at their decimal place', () => {
    for (const n of [0.123456, 12.3456, -0.987654, 1234.5678]) {
      const r2 = round2(n);
      const r4 = round4(n);
      // toFixed round-trip (NOT `r * 10000 % 1`, which is float-flawed:
      // 0.1235 * 10000 = 1234.9999999999998).
      expect(r2).toBe(Number(r2.toFixed(2)));
      expect(r4).toBe(Number(r4.toFixed(4)));
    }
  });
});
