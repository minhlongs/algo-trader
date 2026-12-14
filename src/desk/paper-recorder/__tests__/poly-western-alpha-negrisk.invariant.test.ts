/**
 * poly-western-alpha-negrisk — EVERGREEN invariant lock (NR1–NR13).
 *
 * Deterministic invariant tests for the NegRisk Overround Fade engine
 * (`scanNegRiskOverroundFade`) and its orchestrator (`scanNegRiskAndMonotonicity`).
 * Every asserted value below was captured empirically against the LIVE implementation
 * via probe1–probe21 ground-truth runs (`node --import tsx`, 2026-12-14) BEFORE being
 * locked, so these tests pin actual behaviour (including float/rounding quirks and
 * gate-interaction surprises) rather than an idealized reading of the source.
 *
 * Loci (src/desk/paper-recorder/poly-western-alpha-negrisk.ts):
 *   NR1  gating            L34   !enabled || len<3 -> {checked:false}
 *   NR2  median gate       L36-38 sortedExp[floor(len/2)] (UPPER-middle even, NR2f index locked), /24>maxDays DROP
 *   NR3  sum gate          L40-41 round4(sum)<1.045 DROP; sum includes eligibility-dropped legs
 *   NR4  eligibility       L43-57 liq>=minLiquidity, h/24<=maxDays (NR4f per-leg inclusive), yesMid in [0.12,0.88], !open
 *   NR5  rank sort         L49-56 yesMid*log10(liq+10)*dailyBoost desc; boost 1.3 iff h in [24,72]
 *   NR6  primary loop      L63-70 edge=min(0.14,round4((sum-1)*(yes/sum)*1.35))>=0.03 (NR6c inclusive), CONTINUE past <0.03
 *   NR7  starvation        L76-90 only when no primary; daily [24,72] incl; single highest-liq; NO rescue; edge>=0.015 (NR7d inclusive)
 *   NR8  signal fields     L94-120 overroundBps, velocity, days floor 0.25 (NR8e h4 engages), rankScore capped/cd 0.25 + min(400,..)
 *   NR9  orchestrator      L125-157 title trim, Boolean(negRisk||enableNegRisk), monotonicity interference
 *   NR10 export contract   module EXACTLY 2 fns; barrel re-exports orchestrator only
 *   NR11 purity            frozen inputs, order preserved, byte-identical repeats
 *   NR12 alphaSummary      exact `sumYes=... (+...bps vig, N legs); fade hype YES=... via NO` format
 *   NR13 starvationMode    NO-OP (identical output with/without ctx.starvationMode)
 */
import { describe, expect, it } from 'vitest';
import {
  scanNegRiskAndMonotonicity,
  scanNegRiskOverroundFade,
} from '../poly-western-alpha-negrisk';
import * as negriskModule from '../poly-western-alpha-negrisk';
import * as barrel from '../poly-western-alpha';
import type { ParsedBinaryMarket } from '../poly-western-alpha-parse';
import type { RawGammaMarket, ScanContext, WesternAlphaSignal } from '../poly-western-alpha-types';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const H = 3_600_000;

function mkt(over: Partial<ParsedBinaryMarket> = {}): ParsedBinaryMarket {
  return {
    conditionId: 'cid-x',
    question: 'Q',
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

// 3-leg fixture whose primary fires on the yes0.40 leg (sum 1.10, edge 0.0491 >= 0.03).
const fadeLegs = (): ParsedBinaryMarket[] => [
  mkt({ conditionId: 'A', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
  mkt({ conditionId: 'B', yesMid: 0.4, noMid: 0.6, hoursToExpiry: 48 }),
  mkt({ conditionId: 'C', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
];

describe('NR1 — gating: enabled flag + minimum 3 legs', () => {
  it('NR1a disabled short-circuits even a would-fire fixture -> {checked:false, signal:null}', () => {
    expect(scanNegRiskOverroundFade(false, fadeLegs(), 'Ev', ctxOf())).toEqual({
      checked: false,
      signal: null,
    });
  });

  it('NR1b enabled + empty legs -> {checked:false, signal:null}', () => {
    expect(scanNegRiskOverroundFade(true, [], 'Ev', ctxOf())).toEqual({
      checked: false,
      signal: null,
    });
  });

  it('NR1c enabled + 2 legs (below the 3-leg floor) -> {checked:false, signal:null}', () => {
    const two = [
      mkt({ conditionId: 'A', yesMid: 0.35, noMid: 0.65 }),
      mkt({ conditionId: 'B', yesMid: 0.4, noMid: 0.6 }),
    ];
    expect(scanNegRiskOverroundFade(true, two, 'Ev', ctxOf())).toEqual({
      checked: false,
      signal: null,
    });
  });

  it('NR1d enabled + 3 legs -> checked:true and the primary fires on yes0.40', () => {
    const r = scanNegRiskOverroundFade(true, fadeLegs(), 'Ev', ctxOf());
    expect(r.checked).toBe(true);
    expect(r.signal?.conditionId).toBe('B');
    expect(r.signal?.estimatedEdge).toBe(0.0491);
  });
});

describe('NR2 — median expiry gate (upper-middle, inclusive boundary)', () => {
  // hours [24,48,720], yes0.35*3 sum 1.05. sortedExp[floor(3/2)=1]=48 -> 48/24=2.0.
  const medLegs = (): ParsedBinaryMarket[] => [
    mkt({ conditionId: 'm1', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 24 }),
    mkt({ conditionId: 'm2', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
    mkt({ conditionId: 'm3', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 720 }),
  ];

  it('NR2a odd-length median 48h, maxDays1.0 -> 2>1 median DROP {checked:true, signal:null}', () => {
    expect(scanNegRiskOverroundFade(true, medLegs(), 'Ev', ctxOf({ maxDaysToExpiry: 1.0 }))).toEqual(
      { checked: true, signal: null },
    );
  });

  it('NR2b maxDays2.0 -> 2>2 false PASS; m3(h720) eligibility-dropped; starvation on m1', () => {
    const r = scanNegRiskOverroundFade(true, medLegs(), 'Ev', ctxOf({ maxDaysToExpiry: 2.0 }));
    expect(r.checked).toBe(true);
    expect(r.signal?.conditionId).toBe('m1');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
  });

  // even length 4 -> floor(4/2)=2 -> UPPER-middle (index 2 = 30h). yes0.2625*4 sum 1.05.
  const evenLegs = (): ParsedBinaryMarket[] => [
    mkt({ conditionId: 'e1', yesMid: 0.2625, noMid: 0.7375, hoursToExpiry: 10 }),
    mkt({ conditionId: 'e2', yesMid: 0.2625, noMid: 0.7375, hoursToExpiry: 20 }),
    mkt({ conditionId: 'e3', yesMid: 0.2625, noMid: 0.7375, hoursToExpiry: 30 }),
    mkt({ conditionId: 'e4', yesMid: 0.2625, noMid: 0.7375, hoursToExpiry: 400 }),
  ];

  it('NR2c even-length uses UPPER-middle (30h), maxDays1.0 -> 1.25>1 median DROP', () => {
    expect(scanNegRiskOverroundFade(true, evenLegs(), 'Ev', ctxOf({ maxDaysToExpiry: 1.0 }))).toEqual(
      { checked: true, signal: null },
    );
  });

  it('NR2d even-length maxDays1.25 -> 1.25>1.25 false PASS; only e3(h30) daily -> starvation e3', () => {
    const r = scanNegRiskOverroundFade(true, evenLegs(), 'Ev', ctxOf({ maxDaysToExpiry: 1.25 }));
    expect(r.checked).toBe(true);
    expect(r.signal?.conditionId).toBe('e3');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
  });

  it('NR2e even-length maxDays1.24 -> 1.25>1.24 true median DROP (boundary is inclusive)', () => {
    expect(scanNegRiskOverroundFade(true, evenLegs(), 'Ev', ctxOf({ maxDaysToExpiry: 1.24 }))).toEqual(
      { checked: true, signal: null },
    );
  });

  it('NR2f even-length UPPER-middle INDEX locked: [10,26,30,400]@maxDays1.2 -> upper-mid 30h DROP (lower-mid 26h would PASS->u2 starvation)', () => {
    // hours [10,26,30,400], yes0.2625*4 sum1.05. sortedExp idx floor(4/2)=2 -> UPPER-middle 30h ->
    // 30/24=1.25 > 1.2 -> median DROP -> null. TRUE index discriminator: the LOWER-middle (idx1=26h)
    // would give 26/24=1.083 <= 1.2 PASS -> per-leg drops h30(1.25)/h400 -> eligible [h10,h26] -> the
    // only daily leg h26 fires starvation (edge 0.0169 >= 0.015). So null vs u2-starvation pins the
    // UPPER-middle index. (probe18/20: 4-leg@1.2 -> null; 3-leg [10,26,30] median-26h PASS -> u2 starvation.)
    // NR2c/d/e cannot distinguish upper (idx2=30h) from lower (idx1=20h) middle — this fixture can.
    const upperMid = (): ParsedBinaryMarket[] => [
      mkt({ conditionId: 'u1', yesMid: 0.2625, noMid: 0.7375, hoursToExpiry: 10 }),
      mkt({ conditionId: 'u2', yesMid: 0.2625, noMid: 0.7375, hoursToExpiry: 26 }),
      mkt({ conditionId: 'u3', yesMid: 0.2625, noMid: 0.7375, hoursToExpiry: 30 }),
      mkt({ conditionId: 'u4', yesMid: 0.2625, noMid: 0.7375, hoursToExpiry: 400 }),
    ];
    expect(scanNegRiskOverroundFade(true, upperMid(), 'Ev', ctxOf({ maxDaysToExpiry: 1.2 }))).toEqual({
      checked: true,
      signal: null,
    });
  });
});

describe('NR3 — overround sum gate (round4, includes eligibility-dropped legs)', () => {
  it('NR3a raw sum 1.04496 (0.34832*3) normalizes UP to 1.045 through the engine -> KEEP, starvation a', () => {
    // The raw Yes-mid sum is BELOW the 1.045 threshold (1.04496 < 1.045), but the engine applies
    // round4 to the sum before the gate test: round4(1.04496)=1.045 -> 1.045<1.045 false -> KEEP.
    // Without the round4 normalizer this would DROP. edge round4(0.045*(1/3)*1.35)=0.0202 (daily tie -> a).
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'a', yesMid: 0.34832, noMid: 0.65168, hoursToExpiry: 48 }),
        mkt({ conditionId: 'b', yesMid: 0.34832, noMid: 0.65168, hoursToExpiry: 48 }),
        mkt({ conditionId: 'c', yesMid: 0.34832, noMid: 0.65168, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.checked).toBe(true);
    expect(r.signal?.conditionId).toBe('a');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
    expect(r.signal?.estimatedEdge).toBe(0.0202);
  });

  it('NR3b raw sum 1.04494 (0.34831*2+0.34832) normalizes to 1.0449 -> < 1.045 DROP {checked:true, signal:null}', () => {
    // Contrast to NR3a: raw sum 1.04494 -> round4=1.0449 (still below 1.045) -> DROP.
    expect(
      scanNegRiskOverroundFade(
        true,
        [
          mkt({ conditionId: 'a', yesMid: 0.34831, noMid: 0.65169, hoursToExpiry: 48 }),
          mkt({ conditionId: 'b', yesMid: 0.34831, noMid: 0.65169, hoursToExpiry: 48 }),
          mkt({ conditionId: 'c', yesMid: 0.34832, noMid: 0.65168, hoursToExpiry: 48 }),
        ],
        'Ev',
        ctxOf(),
      ),
    ).toEqual({ checked: true, signal: null });
  });

  it('NR3c sum exactly 1.045 (0.3483+0.3484+0.3483) -> KEEP, starvation fires k2', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'k1', yesMid: 0.3483, noMid: 0.6517, hoursToExpiry: 48 }),
        mkt({ conditionId: 'k2', yesMid: 0.3484, noMid: 0.6516, hoursToExpiry: 48 }),
        mkt({ conditionId: 'k3', yesMid: 0.3483, noMid: 0.6517, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.checked).toBe(true);
    expect(r.signal?.conditionId).toBe('k2');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
  });

  it('NR3d sum 1.0449 (0.3483*3) -> round4 1.0449 < 1.045 DROP {checked:true, signal:null}', () => {
    expect(
      scanNegRiskOverroundFade(
        true,
        [
          mkt({ conditionId: 'd1', yesMid: 0.3483, noMid: 0.6517, hoursToExpiry: 48 }),
          mkt({ conditionId: 'd2', yesMid: 0.3483, noMid: 0.6517, hoursToExpiry: 48 }),
          mkt({ conditionId: 'd3', yesMid: 0.3483, noMid: 0.6517, hoursToExpiry: 48 }),
        ],
        'Ev',
        ctxOf(),
      ),
    ).toEqual({ checked: true, signal: null });
  });

  it('NR3e sum counts eligibility-dropped legs (C liq500) but C is not fadeable -> A fires', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'A', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'B', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'C', yesMid: 0.35, noMid: 0.65, liquidity: 500, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.checked).toBe(true);
    expect(r.signal?.conditionId).toBe('A');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
    // alphaSummary leg count = parsedAll.length (3), NOT eligible.length (2). C (liq500) is
    // eligibility-dropped but still counted in the sum (1.05) and the leg count. (probe14 LOW2.)
    expect(r.signal?.alphaSummary).toBe('sumYes=1.050 (+500bps vig, 3 legs); fade hype YES=0.35 via NO');
  });
});
describe('NR4 — eligibility filter (liq, yesMid band, openMarketIds; all inclusive)', () => {
  it('NR4a liquidity 999 DROP / 1000 KEEP -> A excluded, starvation on B', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'A', yesMid: 0.35, noMid: 0.65, liquidity: 999, hoursToExpiry: 48 }),
        mkt({ conditionId: 'B', yesMid: 0.35, noMid: 0.65, liquidity: 1000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'C', yesMid: 0.35, noMid: 0.65, liquidity: 1000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.conditionId).toBe('B');
  });

  it('NR4b yesMid 0.119 DROP (even as highest-liq) -> lo119 never a target, x fires', () => {
    // x and y tie on rank (yes0.4655, liq1000); V8 stable sort keeps input order -> x (first) wins.
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'lo119', yesMid: 0.119, noMid: 0.881, liquidity: 999999, hoursToExpiry: 48 }),
        mkt({ conditionId: 'x', yesMid: 0.4655, noMid: 0.5345, liquidity: 1000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'y', yesMid: 0.4655, noMid: 0.5345, liquidity: 1000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.conditionId).toBe('x');
  });

  it('NR4c yesMid 0.88 KEEP (upper band inclusive) -> hi88 fires primary edge 0.0566', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'hi88', yesMid: 0.88, noMid: 0.12, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'x', yesMid: 0.085, noMid: 0.915, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'y', yesMid: 0.085, noMid: 0.915, liquidity: 10000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.conditionId).toBe('hi88');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb');
    expect(r.signal?.estimatedEdge).toBe(0.0566);
  });

  it('NR4d yesMid 0.881 DROP (upper band exclusive) -> A excluded, B fires capped 0.14', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'A', yesMid: 0.881, noMid: 0.119, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'B', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'C', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.conditionId).toBe('B');
    expect(r.signal?.estimatedEdge).toBe(0.14);
    expect(r.signal?.velocityBpsPerDay).toBe(700);
  });

  it('NR4e openMarketIds skip removes the only fadeable leg -> {checked:true, signal:null}', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'hi88', yesMid: 0.88, noMid: 0.12, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'x', yesMid: 0.085, noMid: 0.915, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'y', yesMid: 0.085, noMid: 0.915, liquidity: 10000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf({ openMarketIds: new Set(['hi88']) }),
    );
    expect(r).toEqual({ checked: true, signal: null });
  });

  // Mixed-hours fixture: t(h48,liq999999) + x(h24,liq1000) + y(h24,liq1000), all yes0.35, sum 1.05.
  // Median = sortedExp[floor(3/2)=1] = 24h -> 1.0, STRICTLY below maxDays 2.0 (so the median gate is
  // NOT at its boundary), while t's per-leg 48/24=2 sits exactly at the maxDays 2.0 boundary. This
  // isolates the PER-LEG hours filter from the event-level median gate (reviewer MEDIUM-1 fix).
  const mixed = (): ParsedBinaryMarket[] => [
    mkt({ conditionId: 't', yesMid: 0.35, noMid: 0.65, liquidity: 999999, hoursToExpiry: 48 }),
    mkt({ conditionId: 'x', yesMid: 0.35, noMid: 0.65, liquidity: 1000, hoursToExpiry: 24 }),
    mkt({ conditionId: 'y', yesMid: 0.35, noMid: 0.65, liquidity: 1000, hoursToExpiry: 24 }),
  ];

  it('NR4f per-leg h/24 === maxDaysToExpiry is KEPT -> t fires (median 1.0 strictly below maxDays isolates the per-leg filter)', () => {
    // maxDays 2.0: median 24h -> 1.0 > 2.0 false -> PASS (with margin, NOT at boundary). Per-leg:
    // t 48/24=2 <= 2.0 -> KEPT at boundary; x,y 1<=2 kept. sum 1.05. No primary (edge 0.0225<0.03).
    // Fallback daily [t,x,y] liq desc -> t(999999) -> starvation t. If the per-leg filter were `<`,
    // t (the only h48 leg) would DROP (2<2 false) -> the fallback would pick x instead. (probe17.)
    const r = scanNegRiskOverroundFade(true, mixed(), 'Ev', ctxOf({ maxDaysToExpiry: 2.0 }));
    expect(r.signal?.conditionId).toBe('t');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
    expect(r.signal?.estimatedEdge).toBe(0.0225);
  });

  it('NR4f2 maxDays1.0 -> t per-leg-DROPPED (2<=1 false) -> x fires (natural discriminator, no operator flip)', () => {
    // Median 24h -> 1.0 > 1.0 false -> PASS. Per-leg: t 48/24=2 <= 1.0 FALSE -> t DROPPED; x,y
    // 24/24=1 <= 1.0 kept. Fallback daily [x,y] liq tie -> x (input order) -> starvation x. Proves
    // t's eligibility is governed by the per-leg h/24<=maxDays filter (probe17: cid x, edge 0.0225).
    const r = scanNegRiskOverroundFade(true, mixed(), 'Ev', ctxOf({ maxDaysToExpiry: 1.0 }));
    expect(r.signal?.conditionId).toBe('x');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
    expect(r.signal?.estimatedEdge).toBe(0.0225);
  });

  it('NR4f3 contrast: median 720h >> maxDays2.0 -> EVENT-level median gate DROP while m1(h24) passes per-leg (isolates median from per-leg)', () => {
    // hours [24,720,720]: sortedExp idx floor(3/2)=1 = 720h -> 720/24=30 > 2.0 -> the event-level
    // median gate drops the whole event BEFORE per-leg eligibility. cid null. TRUE median-gate
    // discriminator: m1(h24) WOULD pass the per-leg filter (24/24=1 <= 2.0) and is the only daily leg,
    // so if the median gate were removed m1 fires starvation (edge 0.0225) — the null therefore proves
    // the MEDIAN gate (not the per-leg filter) dropped the event. (probe21: @maxDays30 median-PASS ->
    // m1 starvation; @maxDays2.0 median-DROP -> null.) The old mixed()@0.9 fixture was confounded: at
    // maxDays 0.9 EVERY leg also fails per-leg (t 2>0.9, x/y 1>0.9), so null was not median-attributable.
    const medHi = (): ParsedBinaryMarket[] => [
      mkt({ conditionId: 'm1', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 24 }),
      mkt({ conditionId: 'm2', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 720 }),
      mkt({ conditionId: 'm3', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 720 }),
    ];
    expect(scanNegRiskOverroundFade(true, medHi(), 'Ev', ctxOf({ maxDaysToExpiry: 2.0 }))).toEqual({
      checked: true,
      signal: null,
    });
  });
});

describe('NR5 — eligible rank sort (yesMid*log10(liq+10)*dailyBoost desc)', () => {
  it('NR5a daily boost (h24) ranks above equal-yes non-daily (h200) -> d24 fires', () => {
    // d24 0.40*4.0004*1.3=2.080 > nd 0.40*4.0004*1.0=1.600 > third 0.30*4.0004=1.200.
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'd24', yesMid: 0.4, noMid: 0.6, liquidity: 10000, hoursToExpiry: 24 }),
        mkt({ conditionId: 'nd', yesMid: 0.4, noMid: 0.6, liquidity: 10000, hoursToExpiry: 200 }),
        mkt({ conditionId: 'third', yesMid: 0.3, noMid: 0.7, liquidity: 10000, hoursToExpiry: 200 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.conditionId).toBe('d24');
    expect(r.signal?.estimatedEdge).toBe(0.0491);
    expect(r.signal?.velocityBpsPerDay).toBe(491); // round(491 / max(0.25, 24/24=1))
    expect(r.signal?.rankScore).toBe(891); // 491 + min(400, 1000*0.4=400)
  });

  it('NR5b boost boundary exactly at h72 (daily) beats h73 (non-daily) at equal yes/liq', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'h73', yesMid: 0.4, noMid: 0.6, liquidity: 10000, hoursToExpiry: 73 }),
        mkt({ conditionId: 'h72', yesMid: 0.4, noMid: 0.6, liquidity: 10000, hoursToExpiry: 72 }),
        mkt({ conditionId: 'third', yesMid: 0.3, noMid: 0.7, liquidity: 10000, hoursToExpiry: 200 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.conditionId).toBe('h72');
    expect(r.signal?.estimatedEdge).toBe(0.0491);
    expect(r.signal?.velocityBpsPerDay).toBe(164); // round(491 / (72/24=3))
    expect(r.signal?.rankScore).toBe(564); // 164 + 400
  });
});

describe('NR6 — primary edge loop (cap 0.14, CONTINUE past <0.03, full signal lock)', () => {
  it('NR6a loop CONTINUES past sub-threshold legs -> fires nd1 (not the top-ranked leg)', () => {
    // sum 1.10. Eligible rank order (desc): topLeg 1.56 > nd1 0.991 > nd2 0.961 > midLeg 0.751.
    // topLeg(yes0.20 liq999999 h48, daily boost 1.3) edge0.0245<0.03 -> SKIP (CONTINUE).
    // nd1(yes0.33 liq1000 h200) edge0.0405>=0.03 -> FIRE. midLeg(yes0.25) edge0.0307 WOULD pass
    // but ranks LAST and is never reached once nd1 fires. (Proves both CONTINUE-past-subthreshold
    // and first-match-wins in rank order.)
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'topLeg', yesMid: 0.2, noMid: 0.8, liquidity: 999999, hoursToExpiry: 48 }),
        mkt({ conditionId: 'midLeg', yesMid: 0.25, noMid: 0.75, liquidity: 1000, hoursToExpiry: 200 }),
        mkt({ conditionId: 'nd1', yesMid: 0.33, noMid: 0.67, liquidity: 1000, hoursToExpiry: 200 }),
        mkt({ conditionId: 'nd2', yesMid: 0.32, noMid: 0.68, liquidity: 1000, hoursToExpiry: 200 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.conditionId).toBe('nd1');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb');
    expect(r.signal?.estimatedEdge).toBe(0.0405);
    expect(r.signal?.velocityBpsPerDay).toBe(49); // round(405 / (200/24=8.333))
    expect(r.signal?.rankScore).toBe(449); // 49 + 400
  });

  it('NR6b edge cap 0.14 is REACHABLE (sum 2.64) and rankScore vig term caps at min(400,..)', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'a', yesMid: 0.88, noMid: 0.12, liquidity: 10000, volume24hr: 5000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'b', yesMid: 0.88, noMid: 0.12, liquidity: 10000, volume24hr: 5000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'c', yesMid: 0.88, noMid: 0.12, liquidity: 10000, volume24hr: 5000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal).toEqual({
      kind: 'NEGRISK_OVERROUND_FADE',
      strategyArm: 'negrisk-structural-arb',
      conditionId: 'a',
      question: 'Q',
      eventTitle: 'Ev',
      theme: 'btc',
      themeCapped: false,
      alreadyOpen: false,
      onCooldown: false,
      recommendedSide: 'NO',
      marketMidPrice: 0.12,
      estimatedEdge: 0.14,
      hoursToExpiry: 48,
      velocityBpsPerDay: 700,
      liquidityUsd: 10000,
      volume24hr: 5000,
      alphaSummary: 'sumYes=2.640 (+16400bps vig, 3 legs); fade hype YES=0.88 via NO',
      rankScore: 1100,
    });
  });

  it('NR6c primary edge EXACTLY 0.03 is KEPT (>=0.03 inclusive) -> fires t', () => {
    // Open-drop the high-yesMid leg (open, yes0.6112) so t(yes0.2444) is the highest-ranked ELIGIBLE
    // leg. (Both rank and edge are monotone in yesMid at equal liq/boost, so the boundary leg can
    // only fire if the higher legs are excluded.) sum 1.10 still includes the open-dropped leg.
    // t edge = round4(0.10*(0.2444/1.10)*1.35)=round4(0.03)=0.03 >= 0.03 -> KEEP (inclusive).
    // NOTE: the strategyArm assertion is the true discriminator for `>= 0.03` — a `>` flip would NOT
    // fire the primary, but the starvation fallback would still emit t (0.03 >= 0.015, daily h48), so
    // only the arm changes ('negrisk-structural-arb' -> '...-starvation'). Asserting the arm pins it.
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'open', yesMid: 0.6112, noMid: 0.3888, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 't', yesMid: 0.2444, noMid: 0.7556, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'z', yesMid: 0.2444, noMid: 0.7556, liquidity: 10000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf({ openMarketIds: new Set(['open']) }),
    );
    expect(r.signal?.conditionId).toBe('t');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb');
    expect(r.signal?.estimatedEdge).toBe(0.03);
  });
});
describe('NR7 — starvation fallback (daily [24,72] inclusive, single highest-liq, NO rescue)', () => {
  // Boundary fixture: sum 1.05, no primary clears 0.03; the boundary leg is the highest-liq daily.
  const bnd = (h: number, cid: string): ParsedBinaryMarket[] => [
    mkt({ conditionId: cid, yesMid: 0.35, noMid: 0.65, liquidity: 999999, hoursToExpiry: h }),
    mkt({ conditionId: 'x', yesMid: 0.35, noMid: 0.65, liquidity: 1000, hoursToExpiry: 48 }),
    mkt({ conditionId: 'y', yesMid: 0.35, noMid: 0.65, liquidity: 1000, hoursToExpiry: 48 }),
  ];

  it('NR7a h24 (lower daily bound inclusive) -> starvation t24', () => {
    const r = scanNegRiskOverroundFade(true, bnd(24, 't24'), 'Ev', ctxOf());
    expect(r.signal?.conditionId).toBe('t24');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
  });

  it('NR7a2 h72 (upper daily bound inclusive) -> starvation t72', () => {
    const r = scanNegRiskOverroundFade(true, bnd(72, 't72'), 'Ev', ctxOf());
    expect(r.signal?.conditionId).toBe('t72');
  });

  it('NR7a3 h23.9 (below daily window) excluded -> falls through to x', () => {
    const r = scanNegRiskOverroundFade(true, bnd(23.9, 't239'), 'Ev', ctxOf());
    expect(r.signal?.conditionId).toBe('x');
  });

  it('NR7a4 h72.1 (above daily window) excluded -> falls through to x', () => {
    const r = scanNegRiskOverroundFade(true, bnd(72.1, 't721'), 'Ev', ctxOf());
    expect(r.signal?.conditionId).toBe('x');
  });

  it('NR7b NO rescue: highest-liq daily edge 0.007 < 0.015 -> null even though loLiQ clears 0.015', () => {
    // sum 1.045. hiLiq(yes0.12,liq999999) edge0.007<0.015; loLiQ(yes0.5,liq1000) edge0.0291>=0.015.
    // Fallback is single-target (highest-liq daily) with NO fall-through chain -> null.
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'hiLiq', yesMid: 0.12, noMid: 0.88, liquidity: 999999, hoursToExpiry: 48 }),
        mkt({ conditionId: 'loLiQ', yesMid: 0.5, noMid: 0.5, liquidity: 1000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'mid', yesMid: 0.425, noMid: 0.575, liquidity: 1000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r).toEqual({ checked: true, signal: null });
  });

  it('NR7c liquidity tie -> eligible-rank tiebreak (higher yesMid wins), order-independent', () => {
    // sum 1.045. hiYes(yes0.3484) vs loYes(yes0.3483), equal liq10000 h48.
    // Fallback liq tie -> eligible-rank order (hiYes first by yesMid) -> hiYes.
    const legs = (): ParsedBinaryMarket[] => [
      mkt({ conditionId: 'hiYes', yesMid: 0.3484, noMid: 0.6516, liquidity: 10000, hoursToExpiry: 48 }),
      mkt({ conditionId: 'loYes', yesMid: 0.3483, noMid: 0.6517, liquidity: 10000, hoursToExpiry: 48 }),
      mkt({ conditionId: 'z', yesMid: 0.3483, noMid: 0.6517, liquidity: 10000, hoursToExpiry: 48 }),
    ];
    const fwd = scanNegRiskOverroundFade(true, legs(), 'Ev', ctxOf());
    const rev = scanNegRiskOverroundFade(true, [...legs()].reverse(), 'Ev', ctxOf());
    expect(fwd.signal?.conditionId).toBe('hiYes');
    expect(rev.signal?.conditionId).toBe('hiYes');
  });

  it('NR7d starvation fallbackEdge EXACTLY 0.015 is KEPT (>=0.015 inclusive) -> fires t', () => {
    // Open-drop the two high-yesMid legs (o1,o2 yes0.39349) so t(yes0.25802) is the ONLY eligible
    // leg. sum 1.045 still includes the open-dropped legs. No primary (edge 0.015<0.03). t is daily
    // h48 -> fallback target. t edge = round4(0.045*(0.25802/1.045)*1.35)=round4(0.015)=0.015
    // >= 0.015 -> KEEP (inclusive). A `>` flip would yield null.
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'o1', yesMid: 0.39349, noMid: 0.60651, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'o2', yesMid: 0.39349, noMid: 0.60651, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 't', yesMid: 0.25802, noMid: 0.74198, liquidity: 10000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf({ openMarketIds: new Set(['o1', 'o2']) }),
    );
    expect(r.signal?.conditionId).toBe('t');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
    expect(r.signal?.estimatedEdge).toBe(0.015);
  });
});

describe('NR8 — signal field derivation (overroundBps, velocity, days floor, rankScore)', () => {
  // Starvation fixture: sum 1.045, single daily leg 'a' (edge 0.0203 -> starvation).
  const starv = (): ParsedBinaryMarket[] => [
    mkt({ conditionId: 'a', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
    mkt({ conditionId: 'b', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
    mkt({ conditionId: 'c', yesMid: 0.345, noMid: 0.655, liquidity: 10000, hoursToExpiry: 48 }),
  ];

  it('NR8a velocity = round(edge*1e4/days), days = max(0.25, h/24); h48 -> /2', () => {
    const r = scanNegRiskOverroundFade(true, starv(), 'Ev', ctxOf());
    // edge round4(0.045*(0.35/1.045)*1.35)=0.0203; vel round(203/2)=round(101.5)=102 (half-up).
    expect(r.signal?.velocityBpsPerDay).toBe(102);
    expect(r.signal?.estimatedEdge).toBe(0.0203);
  });

  it('NR8b rankScore = vel*(capped||cd?0.25:1) + min(400, overroundBps*0.4); no flags -> vel+180', () => {
    const r = scanNegRiskOverroundFade(true, starv(), 'Ev', ctxOf());
    // overroundBps round((1.045-1)*1e4)=450; min(400,450*0.4=180)=180; 102+180=282.
    expect(r.signal?.rankScore).toBe(282);
  });

  it('NR8c cooldown-only -> single 0.25 factor (102*0.25=25.5 + 180 = 205.5)', () => {
    const r = scanNegRiskOverroundFade(true, starv(), 'Ev', ctxOf({ cooldownIds: new Set(['a']) }));
    expect(r.signal?.onCooldown).toBe(true);
    expect(r.signal?.rankScore).toBe(205.5);
  });

  it('NR8d capped AND cooldown -> still single 0.25 (NOT 0.0625)', () => {
    const r = scanNegRiskOverroundFade(
      true,
      starv(),
      'Ev',
      ctxOf({ saturatedThemes: new Set(['btc']), cooldownIds: new Set(['a']) }),
    );
    expect(r.signal?.themeCapped).toBe(true);
    expect(r.signal?.onCooldown).toBe(true);
    expect(r.signal?.rankScore).toBe(205.5);
  });

  it('NR8e days floor 0.25 ENGAGES for sub-6h legs (h4: velocity divided by 0.25, NOT h/24=0.1667)', () => {
    // h4 legs, sum 1.15 (0.35+0.5+0.3). b(yes0.5) edge round4(0.15*(0.5/1.15)*1.35)=0.088>=0.03 FIRE b
    // (primary, NOT starvation — h4 < 24 is outside the daily window). days = Math.max(0.25, 4/24=0.1667)
    // = 0.25 -> the FLOOR engages (4/24 < 0.25). vel = round((0.088*1e4)/0.25) = round(880/0.25) = 3520.
    // TRUE floor discriminator: WITHOUT the floor days=4/24=0.1667 -> vel=round(880/0.1667)=5280, so the
    // 3520 assertion FAILS if the floor is removed. (probe18: h4 -> vel 3520.) Contrast h6: h/24=0.25
    // EXACTLY, so max(0.25,0.25)=0.25 is indistinguishable from no floor (vel 3520 either way) — which is
    // why h4, not h6, is the load-bearing fixture for the days floor.
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'a', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 4 }),
        mkt({ conditionId: 'b', yesMid: 0.5, noMid: 0.5, hoursToExpiry: 4 }),
        mkt({ conditionId: 'c', yesMid: 0.3, noMid: 0.7, hoursToExpiry: 4 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.conditionId).toBe('b');
    expect(r.signal?.strategyArm).toBe('negrisk-structural-arb');
    expect(r.signal?.estimatedEdge).toBe(0.088);
    expect(r.signal?.velocityBpsPerDay).toBe(3520);
  });

  it('NR8f liquidityUsd/volume24hr are Math.round-ed; marketMidPrice = noMid verbatim', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'a', yesMid: 0.35, noMid: 0.6517, liquidity: 12345.6, volume24hr: 6789.4, hoursToExpiry: 48 }),
        mkt({ conditionId: 'b', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'c', yesMid: 0.345, noMid: 0.655, liquidity: 10000, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.liquidityUsd).toBe(12346); // Math.round(12345.6)
    expect(r.signal?.volume24hr).toBe(6789); // Math.round(6789.4)
    expect(r.signal?.marketMidPrice).toBe(0.6517); // noMid verbatim (target 'a')
  });
});
describe('NR9 — orchestrator scanNegRiskAndMonotonicity (title trim, flag OR, monotonicity interference)', () => {
  const rawMkt = (over: Partial<RawGammaMarket> = {}): RawGammaMarket => ({
    conditionId: 'cid-x',
    question: 'Will Option A resolve yes?',
    description: 'x',
    outcomes: ['yes', 'no'],
    outcomePrices: ['0.5', '0.5'],
    active: true,
    closed: false,
    endDate: new Date(NOW + 48 * H).toISOString(),
    liquidity: 10000,
    volume24hr: 5000,
    ...over,
  });
  // 3-leg fade fixture: yes 0.35/0.40/0.35 sum 1.10, all h48 liq10000. Primary fires on yes0.40.
  const fadeMkts = (): RawGammaMarket[] => [
    rawMkt({ conditionId: 'A', question: 'Will Option A resolve yes?', outcomePrices: ['0.35', '0.65'] }),
    rawMkt({ conditionId: 'B', question: 'Will Option B resolve yes?', outcomePrices: ['0.40', '0.60'] }),
    rawMkt({ conditionId: 'C', question: 'Will Option C resolve yes?', outcomePrices: ['0.35', '0.65'] }),
  ];
  const fades = (r: { signals: WesternAlphaSignal[] }) =>
    r.signals.filter((s) => s.kind === 'NEGRISK_OVERROUND_FADE');
  // Same-question 3-leg fixture (monotonicity-eligible): yes 0.35/0.40/0.35 sum 1.10, all h48 liq10000.
  // Fires BOTH fade (when negRisk on) and MONOTONIC_ARB (always, source L153). Used to prove
  // monotonicity is NOT gated behind the negRisk flag.
  const monoMkts = (): RawGammaMarket[] => [
    rawMkt({ conditionId: 'A', question: 'Will Bitcoin close above 100k?', outcomePrices: ['0.35', '0.65'] }),
    rawMkt({ conditionId: 'B', question: 'Will Bitcoin close above 100k?', outcomePrices: ['0.40', '0.60'] }),
    rawMkt({ conditionId: 'C', question: 'Will Bitcoin close above 100k?', outcomePrices: ['0.35', '0.65'] }),
  ];

  it('NR9a eventTitle is trimmed -> signal eventTitle "Spaced NegRisk"', () => {
    const r = scanNegRiskAndMonotonicity([{ title: '  Spaced NegRisk  ', negRisk: true, markets: fadeMkts() }], ctxOf());
    expect(fades(r)[0]?.eventTitle).toBe('Spaced NegRisk');
  });

  it('NR9b markets not an array -> parsedAll empty -> no signals at all', () => {
    const r = scanNegRiskAndMonotonicity(
      [{ title: 'T', negRisk: true, markets: 'not-an-array' as unknown as RawGammaMarket[] }],
      ctxOf(),
    );
    expect(r.signals).toEqual([]);
    expect(r.negriskEventsChecked).toBe(0);
  });

  it('NR9c all markets fail parse (closed) -> parsedAll 0 -> continue, no signals', () => {
    const r = scanNegRiskAndMonotonicity(
      [{ title: 'T', negRisk: true, markets: [rawMkt({ closed: true }), rawMkt({ closed: true }), rawMkt({ closed: true })] }],
      ctxOf(),
    );
    expect(r.signals).toEqual([]);
    expect(r.negriskEventsChecked).toBe(0);
  });

  it('NR9d1 Boolean(negRisk||enableNegRisk): negRisk false + enableNegRisk true -> checked', () => {
    const r = scanNegRiskAndMonotonicity(
      [{ title: 'T', negRisk: false, enableNegRisk: true, markets: fadeMkts() }],
      ctxOf(),
    );
    expect(r.negriskEventsChecked).toBe(1);
    expect(fades(r)[0]?.conditionId).toBe('B');
  });

  it('NR9d2 both flags false -> negRisk engine gated off (no fade, checked 0) BUT monotonicity STILL runs', () => {
    const r = scanNegRiskAndMonotonicity([{ title: 'T', negRisk: false, markets: monoMkts() }], ctxOf());
    expect(fades(r)).toEqual([]);
    expect(r.negriskEventsChecked).toBe(0);
    // Source L153 pushes monotonicity UNCONDITIONALLY -> a regression that gates it behind the
    // negRisk flag would drop this MONOTONIC_ARB signal. (probe16: negRisk off -> {checked:0, MONOTONIC_ARB}.)
    expect(r.signals.some((s) => s.kind === 'MONOTONIC_ARB')).toBe(true);
  });

  it('NR9d3 both flags undefined -> Boolean(undefined||undefined)=false, no fade, but monotonicity STILL runs', () => {
    const r = scanNegRiskAndMonotonicity([{ title: 'T', markets: monoMkts() }], ctxOf());
    expect(fades(r)).toEqual([]);
    expect(r.negriskEventsChecked).toBe(0);
    expect(r.signals.some((s) => s.kind === 'MONOTONIC_ARB')).toBe(true);
  });

  it('NR9e 3 legs but sum < 1.045 -> fade.checked true (counter++) but no fade signal', () => {
    const r = scanNegRiskAndMonotonicity(
      [{ title: 'T', negRisk: true, markets: [
        rawMkt({ conditionId: 'A', outcomePrices: ['0.30', '0.70'] }),
        rawMkt({ conditionId: 'B', outcomePrices: ['0.30', '0.70'] }),
        rawMkt({ conditionId: 'C', outcomePrices: ['0.30', '0.70'] }),
      ] }],
      ctxOf(),
    );
    expect(r.negriskEventsChecked).toBe(1);
    expect(fades(r)).toEqual([]);
  });

  it('NR9f two fade events -> 2 fade signals, checked counter 2', () => {
    const r = scanNegRiskAndMonotonicity(
      [
        { title: 'E1', negRisk: true, markets: fadeMkts() },
        { title: 'E2', negRisk: true, markets: fadeMkts().map((m) => ({ ...m, conditionId: `${m.conditionId}2` })) },
      ],
      ctxOf(),
    );
    expect(r.negriskEventsChecked).toBe(2);
    expect(fades(r).map((s) => s.conditionId)).toEqual(['B', 'B2']);
  });

  it('NR9g whitespace-only title -> signal eventTitle "" (trimmed, no question fallback at orchestrator level)', () => {
    const r = scanNegRiskAndMonotonicity([{ title: '   ', negRisk: true, markets: fadeMkts() }], ctxOf());
    expect(fades(r)[0]?.eventTitle).toBe('');
  });

  it('NR9h monotonicity interference: fade signal coexists with MONOTONIC_ARB on same legs (filter by kind)', () => {
    const r = scanNegRiskAndMonotonicity(
      [{ title: 'T', negRisk: true, markets: [
        rawMkt({ conditionId: 'A', question: 'Will Bitcoin close above 100k?', outcomePrices: ['0.35', '0.65'] }),
        rawMkt({ conditionId: 'B', question: 'Will Bitcoin close above 100k?', outcomePrices: ['0.40', '0.60'] }),
        rawMkt({ conditionId: 'C', question: 'Will Bitcoin close above 100k?', outcomePrices: ['0.35', '0.65'] }),
      ] }],
      ctxOf(),
    );
    // The orchestrator ALWAYS appends monotonicity output; fade assertions must filter by kind.
    expect(fades(r)[0]?.conditionId).toBe('B');
    expect(r.signals.some((s) => s.kind === 'MONOTONIC_ARB')).toBe(true);
  });
});

describe('NR10 — module & barrel export contract', () => {
  it('NR10a negrisk module exports EXACTLY the 2 engine functions (no default, no helpers)', () => {
    expect(Object.keys(negriskModule).sort()).toEqual(['scanNegRiskAndMonotonicity', 'scanNegRiskOverroundFade']);
  });

  it('NR10b barrel re-exports the orchestrator (reference-identical)', () => {
    expect('scanNegRiskAndMonotonicity' in barrel).toBe(true);
    expect(barrel.scanNegRiskAndMonotonicity).toBe(scanNegRiskAndMonotonicity);
  });

  it('NR10c barrel does NOT re-export scanNegRiskOverroundFade (direct-import contract)', () => {
    expect('scanNegRiskOverroundFade' in barrel).toBe(false);
  });
});

describe('NR11 — purity & determinism', () => {
  it('NR11a frozen inputs never mutated; byte-identical repeats', () => {
    const frozenLegs = (): ParsedBinaryMarket[] => {
      const legs = [
        mkt({ conditionId: 'a', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
        mkt({ conditionId: 'b', yesMid: 0.4, noMid: 0.6, liquidity: 12345.6, volume24hr: 6789.4, hoursToExpiry: 48 }),
        mkt({ conditionId: 'c', yesMid: 0.35, noMid: 0.65, liquidity: 10000, hoursToExpiry: 48 }),
      ];
      for (const l of legs) Object.freeze(l);
      return Object.freeze(legs) as ParsedBinaryMarket[];
    };
    const r1 = scanNegRiskOverroundFade(true, frozenLegs(), 'Ev', ctxOf());
    const r2 = scanNegRiskOverroundFade(true, frozenLegs(), 'Ev', ctxOf());
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    expect(r1.signal?.conditionId).toBe('b');
  });

  it('NR11b input array order preserved (engine sorts copies, not the input)', () => {
    const orderLegs = [
      mkt({ conditionId: 'c', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
      mkt({ conditionId: 'a', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
      mkt({ conditionId: 'b', yesMid: 0.4, noMid: 0.6, hoursToExpiry: 48 }),
    ];
    const before = orderLegs.map((m) => m.conditionId);
    scanNegRiskOverroundFade(true, orderLegs, 'Ev', ctxOf());
    expect(orderLegs.map((m) => m.conditionId)).toEqual(before);
  });

  it('NR11c alreadyOpen is ALWAYS false on every emitted signal', () => {
    const r = scanNegRiskOverroundFade(true, fadeLegs(), 'Ev', ctxOf());
    expect(r.signal?.alreadyOpen).toBe(false);
  });
});

describe('NR12 — alphaSummary exact format', () => {
  it('NR12a primary: sumYes=2.640 (+16400bps vig, 3 legs); fade hype YES=0.88 via NO', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'a', yesMid: 0.88, noMid: 0.12, hoursToExpiry: 48 }),
        mkt({ conditionId: 'b', yesMid: 0.88, noMid: 0.12, hoursToExpiry: 48 }),
        mkt({ conditionId: 'c', yesMid: 0.88, noMid: 0.12, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    expect(r.signal?.alphaSummary).toBe('sumYes=2.640 (+16400bps vig, 3 legs); fade hype YES=0.88 via NO');
  });

  it('NR12b starvation: leg count is parsedAll.length (ALL legs), yesMid toFixed(2), sum toFixed(3)', () => {
    const r = scanNegRiskOverroundFade(
      true,
      [
        mkt({ conditionId: 'a', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
        mkt({ conditionId: 'b', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
        mkt({ conditionId: 'c', yesMid: 0.345, noMid: 0.655, hoursToExpiry: 48 }),
      ],
      'Ev',
      ctxOf(),
    );
    // sum 1.045 -> overroundBps 450; target a yesMid 0.35 -> "0.35".
    expect(r.signal?.alphaSummary).toBe('sumYes=1.045 (+450bps vig, 3 legs); fade hype YES=0.35 via NO');
  });
});

describe('NR13 — starvationMode is a NO-OP for the negrisk engine', () => {
  it('NR13a identical output with and without ctx.starvationMode', () => {
    const legs = (): ParsedBinaryMarket[] => [
      mkt({ conditionId: 'a', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
      mkt({ conditionId: 'b', yesMid: 0.35, noMid: 0.65, hoursToExpiry: 48 }),
      mkt({ conditionId: 'c', yesMid: 0.345, noMid: 0.655, hoursToExpiry: 48 }),
    ];
    const plain = scanNegRiskOverroundFade(true, legs(), 'Ev', ctxOf());
    const starved = scanNegRiskOverroundFade(true, legs(), 'Ev', ctxOf({ starvationMode: true }));
    expect(JSON.stringify(starved)).toBe(JSON.stringify(plain));
  });
});