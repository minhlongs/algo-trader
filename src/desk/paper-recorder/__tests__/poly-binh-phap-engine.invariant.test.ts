/**
 * poly-binh-phap-engine.invariant.test.ts — Invariant & Property Tests for the
 * Deterministic Zero-Token Sun Tzu Strategic Core (poly-binh-phap-engine.ts).
 *
 * EVERGREEN-INVARIANT-POLY-BINH-PHAP-ENGINE: Hunt implicit invariants & counterexamples.
 *
 * Locks down (see poly-binh-phap-engine.ts for code loci):
 *  I1  extractUmaFlagCodes trims, drops empties, tolerates mixed string/{code} shapes, never throws
 *  I2  resolveEffectiveBankrollUsd always finite and >= MIN_EFFECTIVE_BANKROLL_USD (200)
 *  I3  resolveEffectiveBankrollUsd ignores non-finite explicit bankroll (NaN/Infinity) and falls back to PnL
 *  I4  computeWarPosture drawdownBufferUsd is always >= 0 (clamped) even when buffer goes negative
 *  I5  computeWarPosture mode precedence: AN_BINH > PHONG_NGU > TONG_CONG > CHINH_CHIEN (never falls through)
 *  I6  computeWarPosture maxStakeUsd monotonic with posture severity: 0 (AN_BINH) < 15 (PHONG_NGU) < 40 (CHINH) < 50 (TONG_CONG)
 *  I7  computeWarPosture minNetEdge monotonic inverse: 1.0 (AN_BINH) > 0.08 (PHONG_NGU) = 0.05 (CHINH/TONG_CONG)
 *  I8  computeWarPosture TONG_CONG gate requires daily>=15 AND finite brier in [0,0.18]; any breach downgrades
 *  I9  computeWarPosture AN_BINH freezes: maxStakeUsd=0, allowMediumUma=false, allowTakerCrossing=false, trimUrgency=CRITICAL
 *  I10 classifyMarketTerrain veto precedence: TUYET_DIA (UMA HIGH / blocked MEDIUM / SUBJECTIVE / <1h) beats all
 *  I11 classifyMarketTerrain allowTaker only true on THONG_DIA or non-thin TRANH_DIA; false on AI/QUAI/TUYET
 *  I12 classifyMarketTerrain velocityBpsPerDay is always an integer (Math.round applied)
 *  I13 evaluateFiveSpies fires the correct named spy per trigger (velocity/source/obi/news/gap/UMA),
 *      all-five order locked; score === spiesAligned.length is a derived consequence, not the assertion
 *  I14 evaluateFiveSpies decoyTrapDetected requires SMART_MONEY source AND tape/obI opposition; else false
 *  I15 evaluateFiveSpies oppSide always flips YES<->NO (no self-reference leakage)
 */

import { describe, it, expect } from 'vitest';
import {
  extractUmaFlagCodes,
  resolveEffectiveBankrollUsd,
  computeWarPosture,
  classifyMarketTerrain,
  evaluateFiveSpies,
} from '../poly-binh-phap-engine';
import type {
  FiveSpiesInput,
  TerrainClassifyInput,
  WarPostureInput,
} from '../poly-binh-phap-types';

const MIN_BANKROLL = 200;

/** Build a benign, fully-permissive posture input (healthy daily, no zombies, clean Brier). */
function healthyPosture(overrides: Partial<WarPostureInput> = {}): WarPostureInput {
  return {
    dailyRealizedPnl: 5,
    openMtmPnl: 0,
    maxDailyDrawdownUsd: 50,
    brierScore: 0.10,
    untaggedZombieCount: 0,
    ...overrides,
  };
}

/** Build a permissive terrain input (open, liquid, low-UMA, ample horizon). */
function openTerrain(overrides: Partial<TerrainClassifyInput> = {}): TerrainClassifyInput {
  return {
    umaRiskLevel: 'LOW',
    umaFlags: [],
    hoursToExpiry: 96,
    spread: 0.005,
    sufficientDepth: true,
    executionRegime: 'NORMAL',
    velocityBpsPerDay: 60,
    isStructuralOrNegRisk: false,
    allowMediumUma: true,
    ...overrides,
  };
}

/** Build a neutral five-spies input (no spy triggers, no decoy). */
function neutralSpies(overrides: Partial<FiveSpiesInput> = {}): FiveSpiesInput {
  return {
    side: 'YES',
    sourceKind: 'PLAIN',
    velocityBpsPerDay: 0,
    sideObi4c: 0,
    sideMicroLeadBps: 0,
    tapeImbalance: null,
    tapeDominantSide: null,
    newsCount: 0,
    umaRiskLevel: 'HIGH',
    umaCodes: ['SOME_FLAG'],
    crossVenueGapBps: 0,
    ...overrides,
  };
}

describe('I1 — extractUmaFlagCodes normalization', () => {
  it('trims strings, drops empty/whitespace-only, tolerates {code} objects', () => {
    expect(
      extractUmaFlagCodes(['  A  ', '', '   ', { code: ' B ' }, { code: '' }, { code: 'C', detail: 'x' }]),
    ).toEqual(['A', 'B', 'C']);
  });

  it('returns empty array for empty or all-empty input and never throws on odd shapes', () => {
    expect(extractUmaFlagCodes([])).toEqual([]);
    expect(extractUmaFlagCodes(['', '  ', { code: '' }])).toEqual([]);
    // @ts-expect-error deliberately malformed to prove defensive handling
    expect(() => extractUmaFlagCodes([undefined, null, { code: 123 }])).not.toThrow();
    // Numeric code coerces via String() and survives filter(Boolean) — pin the coercion, not just no-throw.
    // @ts-expect-error numeric code is intentionally malformed
    expect(extractUmaFlagCodes([undefined, null, { code: 123 }])).toEqual(['123']);
  });
});

describe('I2/I3 — resolveEffectiveBankrollUsd floor & finiteness', () => {
  it('never returns below the 200 floor for any explicit or PnL input', () => {
    const cases = [0, -1000, -1e9, 1, 50, 1000, 1e9];
    for (const v of cases) {
      expect(resolveEffectiveBankrollUsd(v)).toBeGreaterThanOrEqual(MIN_BANKROLL);
    }
    // PnL path: base 1000 + heavy loss still floors at 200
    for (const pnl of [-1e9, -5000, -801, 0, 5000]) {
      expect(resolveEffectiveBankrollUsd(undefined, pnl)).toBeGreaterThanOrEqual(MIN_BANKROLL);
    }
  });

  it('ignores non-finite explicit bankroll (NaN/Infinity) and falls back to PnL path', () => {
    expect(resolveEffectiveBankrollUsd(NaN, 0)).toBe(1000);
    expect(resolveEffectiveBankrollUsd(Infinity, 0)).toBe(1000);
    expect(resolveEffectiveBankrollUsd(-Infinity, 0)).toBe(1000);
    // NaN explicit -> PnL path: base 1000 + (-500) = 500 (above floor)
    expect(resolveEffectiveBankrollUsd(NaN, -500)).toBe(500);
    // NaN explicit + heavy loss -> PnL path floors at MIN_BANKROLL
    expect(resolveEffectiveBankrollUsd(NaN, -900)).toBe(MIN_BANKROLL);
    // Non-finite PnL (undefined explicit) -> pnl coerced to 0 -> base 1000
    expect(resolveEffectiveBankrollUsd(undefined, NaN)).toBe(1000);
    expect(resolveEffectiveBankrollUsd(undefined, Infinity)).toBe(1000);
  });

  it('is always finite and 2-decimal rounded (above the floor so r2 is actually exercised)', () => {
    // Inputs chosen above the 200 floor so the r2() rounding path runs (not the constant floor).
    const cases: Array<[number, number]> = [
      [333.337, 333.34],
      [1234.567, 1234.57],
      [1e6, 1000000],
    ];
    for (const [input, expected] of cases) {
      const out = resolveEffectiveBankrollUsd(input);
      expect(Number.isFinite(out)).toBe(true);
      // Valid 2-decimal check: out === round(out*100)/100 (avoids float-equality fragility of out*100).
      expect(out).toBe(Math.round(out * 100) / 100);
      expect(out).toBe(expected);
    }
  });
});

describe('I4 — computeWarPosture buffer clamping', () => {
  it('clamps drawdownBufferUsd >= 0 even when maxLoss+daily goes negative', () => {
    // daily = -60 with maxLoss 50 -> buffer = -10 -> AN_BINH, clamped to 0
    const st = computeWarPosture({ dailyRealizedPnl: -60, openMtmPnl: 0, maxDailyDrawdownUsd: 50 });
    expect(st.mode).toBe('AN_BINH');
    expect(st.drawdownBufferUsd).toBe(0);
  });

  it('uses absolute maxDailyDrawdownUsd (negative input treated as positive magnitude)', () => {
    const st = computeWarPosture({ dailyRealizedPnl: 5, openMtmPnl: 0, maxDailyDrawdownUsd: -50 });
    // Math.abs(-50)=50 -> buffer=55 -> standard CHINH_CHIEN posture (daily=5 < 15 TONG_CONG gate)
    expect(st.mode).toBe('CHINH_CHIEN');
    expect(st.drawdownBufferUsd).toBe(55);
  });
});

describe('I5 — computeWarPosture mode precedence (no fall-through)', () => {
  it('AN_BINH halt floor wins even with a perfect Brier score', () => {
    // daily=-60/maxLoss=50 -> buffer=-10 <= 5 fires AN_BINH first (the daily <= -maxLoss clause is
    // redundant: it implies buffer <= 0 <= 5); perfect Brier cannot rescue it
    const st = computeWarPosture({ dailyRealizedPnl: -60, openMtmPnl: 0, brierScore: 0.0 });
    expect(st.mode).toBe('AN_BINH');
  });

  it('PHONG_NGU defensive gate wins over the standard CHINH_CHIEN fallback', () => {
    // daily=-25 fires the defensive gate; must not fall through to CHINH_CHIEN
    const st = computeWarPosture({ dailyRealizedPnl: -25, openMtmPnl: 0, brierScore: 0.05 });
    expect(st.mode).toBe('PHONG_NGU');
  });

  it('buffer<=5 halt takes precedence over healthy daily', () => {
    // maxLoss 0 + daily 5 -> buffer 5 -> halt floor
    const st = computeWarPosture({ dailyRealizedPnl: 5, openMtmPnl: 0, maxDailyDrawdownUsd: 0 });
    expect(st.mode).toBe('AN_BINH');
  });

  it('third PHONG_NGU trigger fires on open-MTM drawdown alone (daily + min(0, openMtm*0.4) <= -32)', () => {
    // daily=0 (no daily breach), but openMtm=-100 -> 0 + min(0,-40) = -40 <= -32 -> defensive
    const st = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: -100, maxDailyDrawdownUsd: 50 });
    expect(st.mode).toBe('PHONG_NGU');
  });

  it('open-MTM trigger boundary is inclusive: ==-32 fires, just above does not', () => {
    // openMtm=-80 -> 0 + min(0,-32) = -32 <= -32 -> PHONG_NGU (inclusive)
    expect(computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: -80, maxDailyDrawdownUsd: 50 }).mode).toBe('PHONG_NGU');
    // openMtm=-79.9 -> -31.96 > -32 -> not via this trigger; falls to CHINH_CHIEN
    expect(computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: -79.9, maxDailyDrawdownUsd: 50 }).mode).toBe('CHINH_CHIEN');
  });

  it('buffer<=20 defensive floor fires SOLELY via buffer (daily > -25, openMtm 0)', () => {
    // daily=-5 (> -25 daily trigger), openMtm=0, maxLoss=20 -> buffer=15 <= 20 -> PHONG_NGU via buffer only
    const st = computeWarPosture({ dailyRealizedPnl: -5, openMtmPnl: 0, maxDailyDrawdownUsd: 20 });
    expect(st.mode).toBe('PHONG_NGU');
    expect(st.drawdownBufferUsd).toBe(15);
  });

  it('buffer defensive floor boundary is inclusive: ==20 fires, 20.01 does not', () => {
    // daily=-5, maxLoss=25 -> buffer=20 <= 20 -> PHONG_NGU (inclusive)
    expect(computeWarPosture({ dailyRealizedPnl: -5, openMtmPnl: 0, maxDailyDrawdownUsd: 25 }).mode).toBe('PHONG_NGU');
    // daily=-4.99, maxLoss=25 -> buffer=20.01 > 20 -> CHINH_CHIEN
    expect(computeWarPosture({ dailyRealizedPnl: -4.99, openMtmPnl: 0, maxDailyDrawdownUsd: 25 }).mode).toBe('CHINH_CHIEN');
  });
});

describe('I-posture trimUrgency escalation', () => {
  it('PHONG_NGU escalates to HIGH on zombies>0 OR openMtm<=-15; else NORMAL', () => {
    expect(computeWarPosture({ dailyRealizedPnl: -25, openMtmPnl: 0, untaggedZombieCount: 1 }).trimUrgency).toBe('HIGH');
    expect(computeWarPosture({ dailyRealizedPnl: -25, openMtmPnl: -15 }).trimUrgency).toBe('HIGH');
    expect(computeWarPosture({ dailyRealizedPnl: -25, openMtmPnl: 0 }).trimUrgency).toBe('NORMAL');
  });

  it('CHINH_CHIEN escalates to HIGH on zombies>0; TONG_CONG is NORMAL (zombies>0) or LOW (zombies=0)', () => {
    expect(computeWarPosture({ dailyRealizedPnl: 5, openMtmPnl: 0, untaggedZombieCount: 1 }).trimUrgency).toBe('HIGH');
    expect(computeWarPosture({ dailyRealizedPnl: 20, openMtmPnl: 0, brierScore: 0.1, untaggedZombieCount: 1 }).trimUrgency).toBe('NORMAL');
    // TONG_CONG with a clean book (zombies=0) relaxes to LOW urgency
    expect(computeWarPosture({ dailyRealizedPnl: 20, openMtmPnl: 0, brierScore: 0.1, untaggedZombieCount: 0 }).trimUrgency).toBe('LOW');
  });
});

describe('I6/I7 — computeWarPosture stake & edge monotonicity', () => {
  it('maxStakeUsd strictly ordered by posture severity', () => {
    const anBinH = computeWarPosture({ dailyRealizedPnl: -60, openMtmPnl: 0 });
    const phongNgu = computeWarPosture({ dailyRealizedPnl: -25, openMtmPnl: 0 });
    const chinh = computeWarPosture(healthyPosture());
    const tongCong = computeWarPosture({ dailyRealizedPnl: 20, openMtmPnl: 0, brierScore: 0.10 });
    expect(anBinH.mode).toBe('AN_BINH');
    expect(phongNgu.mode).toBe('PHONG_NGU');
    expect(chinh.mode).toBe('CHINH_CHIEN');
    expect(tongCong.mode).toBe('TONG_CONG');
    expect(anBinH.maxStakeUsd).toBe(0);
    expect(phongNgu.maxStakeUsd).toBe(15);
    expect(chinh.maxStakeUsd).toBe(40);
    expect(tongCong.maxStakeUsd).toBe(50);
    expect(anBinH.maxStakeUsd).toBeLessThan(phongNgu.maxStakeUsd);
    expect(phongNgu.maxStakeUsd).toBeLessThan(chinh.maxStakeUsd);
    expect(chinh.maxStakeUsd).toBeLessThan(tongCong.maxStakeUsd);
  });

  it('minNetEdge inversely ordered: halt > defensive >= standard/offensive', () => {
    const anBinH = computeWarPosture({ dailyRealizedPnl: -60, openMtmPnl: 0 });
    const phongNgu = computeWarPosture({ dailyRealizedPnl: -25, openMtmPnl: 0 });
    const chinh = computeWarPosture(healthyPosture());
    const tongCong = computeWarPosture({ dailyRealizedPnl: 20, openMtmPnl: 0, brierScore: 0.10 });
    expect(anBinH.minNetEdge).toBe(1.0);
    expect(phongNgu.minNetEdge).toBe(0.08);
    expect(chinh.minNetEdge).toBe(0.05);
    expect(tongCong.minNetEdge).toBe(0.05);
    expect(anBinH.minNetEdge).toBeGreaterThan(phongNgu.minNetEdge);
    expect(phongNgu.minNetEdge).toBeGreaterThanOrEqual(chinh.minNetEdge);
  });
});

describe('I8 — computeWarPosture TONG_CONG Brier/daily gate', () => {
  it('requires daily>=15 AND finite brier in [0,0.18]; each breach downgrades to CHINH_CHIEN', () => {
    const breaches: Partial<WarPostureInput>[] = [
      { dailyRealizedPnl: 14, brierScore: 0.05 }, // daily < 15
      { dailyRealizedPnl: 20, brierScore: 0.19 }, // brier > 0.18
      { dailyRealizedPnl: 20, brierScore: -0.01 }, // brier < 0
      { dailyRealizedPnl: 20, brierScore: NaN }, // non-finite
      { dailyRealizedPnl: 20, brierScore: undefined }, // missing
    ];
    for (const b of breaches) {
      const st = computeWarPosture(healthyPosture(b));
      expect(st.mode).toBe('CHINH_CHIEN');
      expect(st.maxStakeUsd).toBe(40);
    }
  });

  it('admits TONG_CONG at the exact boundary daily=15, brier=0.18', () => {
    const st = computeWarPosture({ dailyRealizedPnl: 15, openMtmPnl: 0, brierScore: 0.18 });
    expect(st.mode).toBe('TONG_CONG');
  });

  it('brier lower bound is inclusive: brier=0 admits TONG_CONG (daily>=15)', () => {
    // brier=0 is the inclusive floor (>= 0); must not be rejected like -0.01
    expect(computeWarPosture({ dailyRealizedPnl: 20, openMtmPnl: 0, brierScore: 0 }).mode).toBe('TONG_CONG');
  });
});

describe('I9 — computeWarPosture AN_BINH freeze contract', () => {
  it('freezes all active-entry affordances', () => {
    const st = computeWarPosture({ dailyRealizedPnl: -60, openMtmPnl: 0 });
    expect(st.maxStakeUsd).toBe(0);
    expect(st.allowMediumUma).toBe(false);
    expect(st.allowTakerCrossing).toBe(false);
    expect(st.trimUrgency).toBe('CRITICAL');
    expect(st.minNetEdge).toBe(1.0);
  });
});

describe('I10 — classifyMarketTerrain veto precedence', () => {
  it('UMA HIGH vetoes even a perfectly open, liquid, long-horizon market', () => {
    const v = classifyMarketTerrain(openTerrain({ umaRiskLevel: 'HIGH' }));
    expect(v.terrain).toBe('TUYET_DIA');
    expect(v.tradeable).toBe(false);
    expect(v.allowTaker).toBe(false);
  });

  it('SUBJECTIVE_WORDING flag vetoes regardless of otherwise-good terrain', () => {
    const v = classifyMarketTerrain(openTerrain({ umaFlags: ['SUBJECTIVE_WORDING'] }));
    expect(v.terrain).toBe('TUYET_DIA');
    expect(v.tradeable).toBe(false);
  });

  it('blocked MEDIUM (allowMediumUma=false) vetoes; allowed MEDIUM does not', () => {
    const blocked = classifyMarketTerrain(openTerrain({ umaRiskLevel: 'MEDIUM', allowMediumUma: false }));
    expect(blocked.terrain).toBe('TUYET_DIA');
    const allowed = classifyMarketTerrain(openTerrain({ umaRiskLevel: 'MEDIUM', allowMediumUma: true }));
    expect(allowed.terrain).toBe('THONG_DIA');
  });

  it('imminent expiry (<1h) vetoes even with high velocity', () => {
    const v = classifyMarketTerrain(openTerrain({ hoursToExpiry: 0.5, velocityBpsPerDay: 500 }));
    expect(v.terrain).toBe('TUYET_DIA');
  });

  it('QUAI_DIA: >14d (336h) low-velocity (<45bps/d) ground is untradeable', () => {
    const v = classifyMarketTerrain(openTerrain({ hoursToExpiry: 400, velocityBpsPerDay: 40 }));
    expect(v.terrain).toBe('QUAI_DIA');
    expect(v.tradeable).toBe(false);
    expect(v.allowTaker).toBe(false);
  });

  it('QUAI_DIA boundaries are exclusive: hours==336 or vel==45 escape the veto', () => {
    // hours=336 is NOT >336 -> no QUAI veto (falls to open ground)
    expect(classifyMarketTerrain(openTerrain({ hoursToExpiry: 336, velocityBpsPerDay: 40 })).terrain).toBe('THONG_DIA');
    // vel=45 is NOT <45 -> no QUAI veto even at 400h
    expect(classifyMarketTerrain(openTerrain({ hoursToExpiry: 400, velocityBpsPerDay: 45 })).terrain).toBe('THONG_DIA');
    // vel is Math.round'ed BEFORE the <45 comparison: 44.6 rounds to 45 -> escapes the veto
    // (a raw-velocity mutant comparing input.velocityBpsPerDay < 45 would wrongly veto this)
    expect(classifyMarketTerrain(openTerrain({ hoursToExpiry: 400, velocityBpsPerDay: 44.6 })).terrain).toBe('THONG_DIA');
    // 44.4 rounds to 44 (<45) -> still vetoed at 400h
    expect(classifyMarketTerrain(openTerrain({ hoursToExpiry: 400, velocityBpsPerDay: 44.4 })).terrain).toBe('QUAI_DIA');
  });

  it('imminent-expiry boundary is exclusive: hours==1.0 is NOT vetoed (<1.0 only)', () => {
    // hours=1.0 is not < 1.0 -> no TUYET_DIA veto; open ground
    expect(classifyMarketTerrain(openTerrain({ hoursToExpiry: 1.0, velocityBpsPerDay: 60 })).terrain).toBe('THONG_DIA');
  });

  it('null hoursToExpiry is tolerated (no imminent/QUAI veto, falls through to open ground)', () => {
    const v = classifyMarketTerrain(openTerrain({ hoursToExpiry: null }));
    expect(v.terrain).toBe('THONG_DIA');
    expect(v.tradeable).toBe(true);
  });

  it('null spread is tolerated (not treated as thin/wide)', () => {
    const v = classifyMarketTerrain(openTerrain({ spread: null }));
    expect(v.terrain).toBe('THONG_DIA');
    expect(v.allowTaker).toBe(true);
  });

  it('PASSIVE_SNIPER_ONLY execution regime forces thin/wide (AI_DIA, Maker-only)', () => {
    const v = classifyMarketTerrain(openTerrain({ executionRegime: 'PASSIVE_SNIPER_ONLY' }));
    expect(v.terrain).toBe('AI_DIA');
    expect(v.allowTaker).toBe(false);
  });

  it('spread boundary is exclusive: 0.022 stays THONG_DIA, 0.023 becomes AI_DIA', () => {
    expect(classifyMarketTerrain(openTerrain({ spread: 0.022 })).terrain).toBe('THONG_DIA');
    expect(classifyMarketTerrain(openTerrain({ spread: 0.023 })).terrain).toBe('AI_DIA');
  });
});

describe('I11 — classifyMarketTerrain allowTaker gating', () => {
  it('allowTaker true on THONG_DIA open ground', () => {
    const v = classifyMarketTerrain(openTerrain());
    expect(v.terrain).toBe('THONG_DIA');
    expect(v.allowTaker).toBe(true);
  });

  it('TRANH_DIA contested-ground boundary: hours<=48 AND vel>=100 (rounded) both required', () => {
    // hours=48 (<=48) + vel=100 (>=100), deep, non-structural -> TRANH_DIA (contested)
    expect(
      classifyMarketTerrain(openTerrain({ hoursToExpiry: 48, velocityBpsPerDay: 100 })).terrain,
    ).toBe('TRANH_DIA');
    // hours=48.1 (>48) -> not via this branch; deep open ground -> THONG_DIA
    expect(
      classifyMarketTerrain(openTerrain({ hoursToExpiry: 48.1, velocityBpsPerDay: 100 })).terrain,
    ).toBe('THONG_DIA');
    // vel=99.4 rounds to 99 (<100) -> not via this branch -> THONG_DIA
    expect(
      classifyMarketTerrain(openTerrain({ hoursToExpiry: 48, velocityBpsPerDay: 99.4 })).terrain,
    ).toBe('THONG_DIA');
    // vel=99.5 rounds to 100 (>=100) -> TRANH_DIA (velocity is rounded BEFORE the >=100 comparison)
    expect(
      classifyMarketTerrain(openTerrain({ hoursToExpiry: 48, velocityBpsPerDay: 99.5 })).terrain,
    ).toBe('TRANH_DIA');
  });

  it('allowTaker false on AI_DIA (thin book, not structural)', () => {
    const v = classifyMarketTerrain(openTerrain({ spread: 0.05 }));
    expect(v.terrain).toBe('AI_DIA');
    expect(v.allowTaker).toBe(false);
    expect(v.tradeable).toBe(true);
  });

  it('allowTaker false on TRANH_DIA when thin/wide', () => {
    const v = classifyMarketTerrain(
      openTerrain({ isStructuralOrNegRisk: true, spread: 0.05, hoursToExpiry: 24, velocityBpsPerDay: 120 }),
    );
    expect(v.terrain).toBe('TRANH_DIA');
    expect(v.allowTaker).toBe(false);
  });

  it('allowTaker true on TRANH_DIA when deep and contested', () => {
    const v = classifyMarketTerrain(
      openTerrain({ isStructuralOrNegRisk: true, hoursToExpiry: 24, velocityBpsPerDay: 120, spread: 0.005 }),
    );
    expect(v.terrain).toBe('TRANH_DIA');
    expect(v.allowTaker).toBe(true);
  });
});

describe('I12 — classifyMarketTerrain velocity integer rounding', () => {
  it('velocityBpsPerDay is always rounded to an integer', () => {
    const v = classifyMarketTerrain(openTerrain({ velocityBpsPerDay: 60.7 }));
    expect(v.velocityBpsPerDay).toBe(61);
    expect(Number.isInteger(v.velocityBpsPerDay)).toBe(true);
  });
});

describe('I13 — evaluateFiveSpies per-trigger spy sets (not a self-referential count)', () => {
  // Each trigger fires exactly one named spy; assert the actual spy set, not score===length (tautology).
  it('velocity >= 120 fires HUONG_GIAN', () => {
    expect(evaluateFiveSpies(neutralSpies({ velocityBpsPerDay: 120 })).spiesAligned).toEqual(['HUONG_GIAN']);
  });

  it('SMART_MONEY source fires NOI_GIAN', () => {
    expect(evaluateFiveSpies(neutralSpies({ sourceKind: 'SMART_MONEY' })).spiesAligned).toEqual(['NOI_GIAN']);
  });

  it('sideObi4c >= 0.12 OR sideMicroLeadBps >= 12 fires PHAN_GIAN', () => {
    expect(evaluateFiveSpies(neutralSpies({ sideObi4c: 0.12 })).spiesAligned).toEqual(['PHAN_GIAN']);
    expect(evaluateFiveSpies(neutralSpies({ sideMicroLeadBps: 12 })).spiesAligned).toEqual(['PHAN_GIAN']);
  });

  it('newsCount >= 2, crossVenueGapBps >= 300, or aligned tape each fire SANH_GIAN', () => {
    expect(evaluateFiveSpies(neutralSpies({ newsCount: 2 })).spiesAligned).toEqual(['SANH_GIAN']);
    expect(evaluateFiveSpies(neutralSpies({ crossVenueGapBps: 300 })).spiesAligned).toEqual(['SANH_GIAN']);
    expect(
      evaluateFiveSpies(neutralSpies({ side: 'YES', tapeDominantSide: 'YES', tapeImbalance: 0.15 })).spiesAligned,
    ).toEqual(['SANH_GIAN']);
  });

  it('LOW UMA risk + empty codes fires TU_GIAN_CLEAN', () => {
    expect(evaluateFiveSpies(neutralSpies({ umaRiskLevel: 'LOW', umaCodes: [] })).spiesAligned).toEqual([
      'TU_GIAN_CLEAN',
    ]);
  });

  it('all triggers together fire all five spies in engine order, score === 5', () => {
    const r = evaluateFiveSpies(
      neutralSpies({
        sourceKind: 'SMART_MONEY',
        velocityBpsPerDay: 150,
        sideObi4c: 0.2,
        newsCount: 3,
        crossVenueGapBps: 400,
        umaRiskLevel: 'LOW',
        umaCodes: [],
      }),
    );
    expect(r.spiesAligned).toEqual(['HUONG_GIAN', 'NOI_GIAN', 'PHAN_GIAN', 'SANH_GIAN', 'TU_GIAN_CLEAN']);
    expect(r.score).toBe(5);
    expect(r.score).toBe(r.spiesAligned.length);
  });

  it('neutral input yields score 0, no spies, no decoy', () => {
    const r = evaluateFiveSpies(neutralSpies());
    expect(r.score).toBe(0);
    expect(r.spiesAligned).toEqual([]);
    expect(r.decoyTrapDetected).toBe(false);
  });
});

describe('I14 — evaluateFiveSpies decoy requires SMART_MONEY + opposition', () => {
  it('decoy false on non-SMART_MONEY source even with strong tape opposition', () => {
    const r = evaluateFiveSpies(
      neutralSpies({
        sourceKind: 'PLAIN',
        side: 'YES',
        tapeDominantSide: 'NO',
        tapeImbalance: -0.5,
        sideObi4c: -0.6,
      }),
    );
    expect(r.decoyTrapDetected).toBe(false);
  });

  it('decoy false on SMART_MONEY with aligned tape (no opposition)', () => {
    const r = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', tapeDominantSide: 'YES', tapeImbalance: 0.5 }),
    );
    expect(r.decoyTrapDetected).toBe(false);
  });

  it('decoy true on SMART_MONEY + opposing tape imbalance >= 0.35', () => {
    const r = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', tapeDominantSide: 'NO', tapeImbalance: -0.4 }),
    );
    expect(r.decoyTrapDetected).toBe(true);
    expect(r.decoyReason).toContain('TỬ_GIÁN');
  });

  it('decoy true on SMART_MONEY + sideObi <= -0.45', () => {
    const r = evaluateFiveSpies(neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', sideObi4c: -0.5 }));
    expect(r.decoyTrapDetected).toBe(true);
  });

  it('decoy tape boundary is inclusive: |tapeImbalance|==0.35 fires, 0.34 does not', () => {
    // side=YES -> oppSide=NO; tape=NO opposing, |imb| exactly 0.35 -> decoy
    const at = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', tapeDominantSide: 'NO', tapeImbalance: -0.35 }),
    );
    expect(at.decoyTrapDetected).toBe(true);
    // |imb| 0.34 (< 0.35) -> no decoy via tape
    const below = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', tapeDominantSide: 'NO', tapeImbalance: -0.34 }),
    );
    expect(below.decoyTrapDetected).toBe(false);
  });

  it('decoy sideObi boundary is inclusive: ==-0.45 fires, -0.44 does not', () => {
    const at = evaluateFiveSpies(neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', sideObi4c: -0.45 }));
    expect(at.decoyTrapDetected).toBe(true);
    const above = evaluateFiveSpies(neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', sideObi4c: -0.44 }));
    expect(above.decoyTrapDetected).toBe(false);
  });
});

describe('I15 — evaluateFiveSpies oppSide always flips', () => {
  it('YES target treats NO tape as opposition, YES tape as aligned (no self-reference)', () => {
    // YES side, NO tape opposing -> decoy candidate
    const yes = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', tapeDominantSide: 'NO', tapeImbalance: -0.4 }),
    );
    // Same tape but YES side (aligned) -> no decoy
    const alignedYes = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'YES', tapeDominantSide: 'YES', tapeImbalance: 0.4 }),
    );
    expect(yes.decoyTrapDetected).toBe(true);
    expect(alignedYes.decoyTrapDetected).toBe(false);
  });

  it('NO target flips oppSide to YES: aligned NO tape is NOT a decoy, opposing YES tape IS', () => {
    // side=NO, tape dominant NO (aligned with target) -> oppSide=YES, tape!=YES -> no decoy
    const alignedNo = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'NO', tapeDominantSide: 'NO', tapeImbalance: -0.4 }),
    );
    // side=NO, tape dominant YES (opposing) -> oppSide=YES, tape===YES, |imb|>=0.35 -> decoy
    const opposedNo = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'NO', tapeDominantSide: 'YES', tapeImbalance: 0.4 }),
    );
    expect(alignedNo.decoyTrapDetected).toBe(false);
    expect(opposedNo.decoyTrapDetected).toBe(true);
  });

  it('a hardcoded oppSide="NO" bug is caught: NO-side aligned tape must NOT be flagged', () => {
    // If oppSide were stuck at "NO", side=NO + tape=NO would wrongly match as opposition.
    // This asserts the flip is real by pinning the aligned NO case to false.
    const r = evaluateFiveSpies(
      neutralSpies({ sourceKind: 'SMART_MONEY', side: 'NO', tapeDominantSide: 'NO', tapeImbalance: -0.4 }),
    );
    expect(r.decoyTrapDetected).toBe(false);
  });
});