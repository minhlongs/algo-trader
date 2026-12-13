/**
 * poly-binh-phap-tactics.invariant.test.ts — Invariant & Property Tests for
 * Tactical Maneuver, Preemptive Swap & Weapon Selection (poly-binh-phap-tactics.ts).
 *
 * EVERGREEN-INVARIANT-POLY-BINH-PHAP-TACTICS: Hunt implicit invariants & counterexamples.
 *
 * Locks down (see poly-binh-phap-tactics.ts for code loci):
 *  I1  identifyZombieTrimTargets: only open + active trades considered (skip closed/shadow)
 *  I2  identifyZombieTrimTargets: zero-size trades (size_usd <= 0) never flagged (pct=0)
 *  I3  identifyZombieTrimTargets: untagged + negative MTM is zombie; tagged only if pct <= -0.25
 *  I4  planPreemptiveThemeSwaps: signal gates (themeCapped, !onCooldown, !alreadyOpen, edge >= 0.06)
 *  I5  planPreemptiveThemeSwaps: need >= 2 held trades in theme to consider swap
 *  I6  planPreemptiveThemeSwaps: one plan per theme (dedup via plans.some check)
 *  I7  planPreemptiveThemeSwaps: velocity uses Math.max(0.5, estDaysLeft) to avoid div-by-zero
 *  I8  planPreemptiveThemeSwaps: remEdgeBps floored at 40 bps minimum
 *  I9  planPreemptiveThemeSwaps: swap only if sig.velocityBpsPerDay >= 120 AND ratio >= 2.5
 *  I10 prescribeTacticalOrder: bankroll always >= $200 (resolveEffectiveBankrollUsd invariant)
 *  I11 prescribeTacticalOrder: terrain.tradeable=false OR spies.decoyTrapDetected => BAT_CHIEN 0-stake
 *  I12 prescribeTacticalOrder: AN_BINH mode only allows SHADOW_PROBE if netTakerEdge >= 0.05 - 1e-6
 *  I13 prescribeTacticalOrder: Kelly denominator uses Math.max(0.05, 1 - price) to avoid div-by-zero
 *  I14 prescribeTacticalOrder: stake is Math.min(maxStakeUsd, Math.max(10, rawKellyUsd || 10)) — always >= $10
 *  I15 prescribeTacticalOrder: maker limit price clamped to [0.02, 0.96] range
 *  I16 prescribeTacticalOrder: maker edge Kelly uses Math.max(0.05, 1 - limitPrice)
 *  I17 formatBinhPhapDirectiveLines: pure formatting, slices arrays (4 zombies/ambushes, 2 swaps)
 */

import { describe, it, expect } from 'vitest';
import {
  identifyZombieTrimTargets,
  planPreemptiveThemeSwaps,
  prescribeTacticalOrder,
  formatBinhPhapDirectiveLines,
} from '../poly-binh-phap-tactics';
import type { PaperTradeRow } from '../sqlite-paper-store-types';
import type { WesternAlphaSignal } from '../poly-western-alpha-types';
import type {
  FiveSpiesReport,
  MakerAmbushRow,
  TerrainVerdict,
  WarPostureState,
} from '../poly-binh-phap-types';

const MIN_BANKROLL = 200;

/** Build a minimal open active trade with defaults. */
function openTrade(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return {
    id: 'trade-1',
    market_id: 'market-1',
    side: 'YES',
    size_usd: 100,
    entry_price: 0.5,
    exit_price: null,
    pnl: null,
    strategy: 'test',
    source: 'test',
    confidence: 0.5,
    status: 'open',
    created_at: Date.now() - 86_400_000, // 1 day ago
    closed_at: null,
    resolution_source: null,
    resolved_outcome: null,
    est_prob: 0.55,
    thesis: 'test thesis 48h',
    theme: 'test-theme',
    taker_fee: null,
    slippage_bps: null,
    venue: 'polymarket',
    mode: 'active',
    mtm_price: 0.52,
    mtm_pnl: 2,
    clv_bps: 10,
    mtm_updated_at: Date.now(),
    exit_reason: null,
    ...overrides,
  };
}

/** Build a permissive signal with all gates passing. */
function permissiveSignal(overrides: Partial<WesternAlphaSignal> = {}): WesternAlphaSignal {
  return {
    kind: 'momentum',
    strategyArm: 'test-arm',
    conditionId: 'cond-1',
    question: 'Test question?',
    eventTitle: 'Test event',
    theme: 'test-theme',
    themeCapped: true,
    alreadyOpen: false,
    onCooldown: false,
    recommendedSide: 'YES',
    marketMidPrice: 0.5,
    estimatedEdge: 0.08,
    hoursToExpiry: 48,
    velocityBpsPerDay: 150,
    liquidityUsd: 10000,
    volume24hr: 5000,
    alphaSummary: 'test summary',
    rankScore: 0.8,
    ...overrides,
  };
}

/** Build a permissive posture (CHINH_CHIEN mode, allows taker crossing). */
function permissivePosture(overrides: Partial<WarPostureState> = {}): WarPostureState {
  return {
    mode: 'CHINH_CHIEN',
    dailyRealizedPnl: 10,
    openMtmPnl: 5,
    drawdownBufferUsd: 50,
    minNetEdge: 0.05,
    maxStakeUsd: 40,
    allowMediumUma: true,
    allowTakerCrossing: true,
    trimUrgency: 'NORMAL',
    rationale: 'test posture',
    ...overrides,
  };
}

/** Build a permissive terrain (tradeable, allows taker). */
function permissiveTerrain(overrides: Partial<TerrainVerdict> = {}): TerrainVerdict {
  return {
    terrain: 'THONG_DIA',
    tradeable: true,
    allowTaker: true,
    umaCodes: [],
    velocityBpsPerDay: 60,
    reason: 'test terrain',
    ...overrides,
  };
}

/** Build a neutral five-spies report (score=3, no decoy). */
function neutralSpies(overrides: Partial<FiveSpiesReport> = {}): FiveSpiesReport {
  return {
    score: 3,
    spiesAligned: ['velocity', 'obi', 'micro'],
    decoyTrapDetected: false,
    decoyReason: null,
    ...overrides,
  };
}

describe('identifyZombieTrimTargets — Invariants', () => {
  it('I1: skips closed trades', () => {
    const closed = openTrade({ status: 'closed' });
    const result = identifyZombieTrimTargets([closed]);
    expect(result).toHaveLength(0);
  });

  it('I1: skips shadow-mode trades', () => {
    const shadow = openTrade({ mode: 'shadow' });
    const result = identifyZombieTrimTargets([shadow]);
    expect(result).toHaveLength(0);
  });

  it('I2: zero-size trades never flagged (pct=0)', () => {
    const zeroSize = openTrade({ size_usd: 0, mtm_pnl: -50 });
    const result = identifyZombieTrimTargets([zeroSize]);
    expect(result).toHaveLength(0);
  });

  it('I2: negative-size trades never flagged (pct=0)', () => {
    const negSize = openTrade({ size_usd: -100, mtm_pnl: -50 });
    const result = identifyZombieTrimTargets([negSize]);
    expect(result).toHaveLength(0);
  });

  it('I3: untagged + negative MTM is zombie', () => {
    const untagged = openTrade({ theme: null, mtm_pnl: -5 });
    const result = identifyZombieTrimTargets([untagged]);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('trade-1');
  });

  it('I3: tagged + pct <= -0.25 is zombie', () => {
    const taggedDeepLoss = openTrade({ theme: 'test', size_usd: 100, mtm_pnl: -30 });
    const result = identifyZombieTrimTargets([taggedDeepLoss]);
    expect(result).toHaveLength(1);
  });

  it('I3: tagged + pct > -0.25 is NOT zombie', () => {
    const taggedShallowLoss = openTrade({ theme: 'test', size_usd: 100, mtm_pnl: -10 });
    const result = identifyZombieTrimTargets([taggedShallowLoss]);
    expect(result).toHaveLength(0);
  });

  it('I3: untagged + positive MTM is NOT zombie', () => {
    const untaggedProfit = openTrade({ theme: null, mtm_pnl: 10 });
    const result = identifyZombieTrimTargets([untaggedProfit]);
    expect(result).toHaveLength(0);
  });

  it('I3: untagged (empty string) + negative MTM is zombie', () => {
    const emptyTheme = openTrade({ theme: '', mtm_pnl: -5 });
    const result = identifyZombieTrimTargets([emptyTheme]);
    expect(result).toHaveLength(1);
  });

  it('I3: untagged (literal "untagged") + negative MTM is zombie', () => {
    const literalUntagged = openTrade({ theme: 'untagged', mtm_pnl: -5 });
    const result = identifyZombieTrimTargets([literalUntagged]);
    expect(result).toHaveLength(1);
  });
});

describe('planPreemptiveThemeSwaps — Invariants', () => {
  it('I4: skips signal with themeCapped=false', () => {
    // Use low-velocity held trades so ratio >= 2.5 would pass if gate didn't block
    const held = [
      openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
      openTrade({ id: 'trade-2', thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
    ];
    const sig = permissiveSignal({ themeCapped: false, velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    expect(result).toHaveLength(0);
  });

  it('I4: skips signal with onCooldown=true', () => {
    const held = [
      openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
      openTrade({ id: 'trade-2', thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
    ];
    const sig = permissiveSignal({ onCooldown: true, velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    expect(result).toHaveLength(0);
  });

  it('I4: skips signal with alreadyOpen=true', () => {
    const held = [
      openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
      openTrade({ id: 'trade-2', thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
    ];
    const sig = permissiveSignal({ alreadyOpen: true, velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    expect(result).toHaveLength(0);
  });

  it('I4: skips signal with estimatedEdge < 0.06', () => {
    const held = [
      openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
      openTrade({ id: 'trade-2', thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
    ];
    const sig = permissiveSignal({ estimatedEdge: 0.05, velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    expect(result).toHaveLength(0);
  });

  it('I5: skips theme with < 2 held trades', () => {
    const held = [openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5 })];
    const sig = permissiveSignal({ velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    expect(result).toHaveLength(0);
  });

  it('I6: dedup — one plan per theme even with multiple signals', () => {
    // Create held trades with VERY low velocity (tiny edge, long horizon)
    const held = [
      openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }), // 7 days, tiny edge
      openTrade({ id: 'trade-2', thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
    ];
    // Two signals with high velocity (200 bps/d) but same theme
    // Held velocity: remEdge=100bps, estDays=7, vel=100/7≈14 bps/d
    // Signal velocity=200, ratio=200/14≈14x (>= 2.5 ✓)
    const sig1 = permissiveSignal({ conditionId: 'cond-1', velocityBpsPerDay: 200 });
    const sig2 = permissiveSignal({ conditionId: 'cond-2', velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig1, sig2]);
    expect(result).toHaveLength(1); // only first signal creates plan (dedup check)
  });

  it('I7: velocity uses Math.max(0.5, estDaysLeft) — no div-by-zero', () => {
    // Make zero-days trade the weakest: tiny edge (remEdge floors to 40), 0 days elapsed
    // vel = 40 / Math.max(0.5, 0) = 40 / 0.5 = 80 bps/d
    const tradeWithZeroDays = openTrade({
      thesis: '0h',
      created_at: Date.now(), // 0 days elapsed
      est_prob: 0.501, // tiny edge: remEdge = (0.501 - 0.5) * 10000 = 1 bps, floored to 40
      mtm_price: 0.5,
      mtm_pnl: 0,
      side: 'YES',
    });
    const held = [tradeWithZeroDays, openTrade({ id: 'trade-2', thesis: '48h', est_prob: 0.51, mtm_price: 0.5, side: 'YES' })];
    // Signal velocity = 200, ratio = 200 / 80 = 2.5 (exact boundary)
    const sig = permissiveSignal({ velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    // Plan should be created with the zero-days trade as weakest
    expect(result).toHaveLength(1);
    // Verify velocity is finite (no div-by-zero) and uses the Math.max(0.5, 0) guard
    expect(Number.isFinite(result[0].weakVelocityBpsPerDay)).toBe(true);
    expect(result[0].weakVelocityBpsPerDay).toBeGreaterThan(0);
  });

  it('I8: remEdgeBps floored at 40 bps minimum', () => {
    // Use tiny edge to trigger the floor: remEdge = (0.501 - 0.5) * 10000 = 1 bps, floored to 40
    const tradeWithTinyEdge = openTrade({
      thesis: '48h',
      est_prob: 0.501,
      side: 'YES',
      mtm_price: 0.5,
      mtm_pnl: 0,
    });
    const held = [tradeWithTinyEdge, openTrade({ id: 'trade-2', thesis: '48h', est_prob: 0.501, mtm_price: 0.5 })];
    const sig = permissiveSignal({ velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    // With tiny edge, remEdge=40 (floored), estDays=2, velocity = 40 / 2 = 20 bps/d
    // Ratio = 200 / 20 = 10x (>= 2.5 ✓), so plan is created
    expect(result).toHaveLength(1);
    expect(result[0].weakVelocityBpsPerDay).toBe(20); // 40 bps / 2 days
  });

  it('I9: swap only if sig.velocityBpsPerDay >= 120 AND ratio >= 2.5', () => {
    const held = [
      openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
      openTrade({ id: 'trade-2', thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0 }),
    ];
    // Low velocity signal (100 < 120) should be blocked even though ratio would be high
    const lowVelocitySig = permissiveSignal({ velocityBpsPerDay: 100 });
    const result = planPreemptiveThemeSwaps(held, [lowVelocitySig]);
    expect(result).toHaveLength(0); // velocity < 120 blocks
  });

  it('I9: swap requires ratio >= 2.5', () => {
    // Use held trades with HIGH velocity so ratio < 2.5 even with high signal velocity
    const held = [
      openTrade({ thesis: '24h', est_prob: 0.55, mtm_price: 0.5, mtm_pnl: 0 }), // vel = 500/1 = 500
      openTrade({ id: 'trade-2', thesis: '24h', est_prob: 0.55, mtm_price: 0.5, mtm_pnl: 0 }),
    ];
    // Signal velocity = 200, but ratio = 200 / 500 = 0.4 < 2.5
    const sig = permissiveSignal({ velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    expect(result).toHaveLength(0); // ratio < 2.5 blocks
  });

  it('I4: skips trades without theme', () => {
    const held = [openTrade({ theme: null }), openTrade({ id: 'trade-2', theme: null })];
    const sig = permissiveSignal();
    const result = planPreemptiveThemeSwaps(held, [sig]);
    expect(result).toHaveLength(0);
  });
});

describe('prescribeTacticalOrder — Invariants', () => {
  it('I10: bankroll always >= $200 (resolveEffectiveBankrollUsd)', () => {
    // With bankroll=0 (floored to 200), Kelly = 200 * 0.25 * (0.1 / 0.5) = $10
    // With bankroll=10000, Kelly = 10000 * 0.25 * (0.1 / 0.5) = $500, capped to maxStake=100
    const resultWithZero = prescribeTacticalOrder({
      posture: permissivePosture({ maxStakeUsd: 100 }),
      terrain: permissiveTerrain(),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.6,
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
      bankrollUsd: 0, // should be floored to 200
    });
    const resultWithLarge = prescribeTacticalOrder({
      posture: permissivePosture({ maxStakeUsd: 100 }),
      terrain: permissiveTerrain(),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.6,
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
      bankrollUsd: 10000,
    });
    // bankroll=0 -> stake=$10 (min), bankroll=10000 -> stake=$100 (capped)
    expect(resultWithZero.recommendedStakeUsd).toBe(10);
    expect(resultWithLarge.recommendedStakeUsd).toBe(100);
  });

  it('I11: terrain.tradeable=false => BAT_CHIEN 0-stake', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture(),
      terrain: permissiveTerrain({ tradeable: false, reason: 'not tradeable' }),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.6,
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
    });
    expect(result.weapon).toBe('BAT_CHIEN');
    expect(result.recommendedStakeUsd).toBe(0);
  });

  it('I11: spies.decoyTrapDetected=true => BAT_CHIEN 0-stake', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture(),
      terrain: permissiveTerrain(),
      spies: neutralSpies({ decoyTrapDetected: true, decoyReason: 'decoy detected' }),
      side: 'YES',
      pWin: 0.6,
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
    });
    expect(result.weapon).toBe('BAT_CHIEN');
    expect(result.recommendedStakeUsd).toBe(0);
  });

  it('I12: AN_BINH mode + netTakerEdge >= 0.05 => SHADOW_PROBE $25', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ mode: 'AN_BINH', maxStakeUsd: 0 }),
      terrain: permissiveTerrain(),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.6, // netTakerEdge = 0.6 - 0.5 = 0.1 >= 0.05
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
    });
    expect(result.weapon).toBe('SHADOW_PROBE');
    expect(result.recommendedStakeUsd).toBe(25);
  });

  it('I12: AN_BINH mode + netTakerEdge < 0.05 => BAT_CHIEN', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ mode: 'AN_BINH', maxStakeUsd: 0 }),
      terrain: permissiveTerrain(),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.52, // netTakerEdge = 0.52 - 0.5 = 0.02 < 0.05
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
    });
    expect(result.weapon).toBe('BAT_CHIEN');
    expect(result.recommendedStakeUsd).toBe(0);
  });

  it('I13: Kelly denominator uses Math.max(0.05, 1 - effPrice) — no div-by-zero', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture(),
      terrain: permissiveTerrain(),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.99,
      effPrice: 0.99, // 1 - effPrice = 0.01, but Math.max(0.05, 0.01) = 0.05
      bestBid: null,
      bestAsk: null,
    });
    // Should not throw, calculation completes
    expect(result).toBeDefined();
  });

  it('I14: stake is always >= $10 (Math.max(10, rawKellyUsd || 10))', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ maxStakeUsd: 100 }),
      terrain: permissiveTerrain(),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.51, // tiny edge
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
      bankrollUsd: 200, // minimal bankroll
    });
    // With tiny edge, should reach HOA_CONG_TAKER or PHUC_KICH_MAKER
    expect(['HOA_CONG_TAKER', 'PHUC_KICH_MAKER']).toContain(result.weapon);
    expect(result.recommendedStakeUsd).toBeGreaterThanOrEqual(10);
  });

  it('I14: stake is capped at maxStakeUsd', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ maxStakeUsd: 30 }),
      terrain: permissiveTerrain(),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.9, // huge edge
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
      bankrollUsd: 10000, // huge bankroll
    });
    // With huge edge, should reach HOA_CONG_TAKER
    expect(result.weapon).toBe('HOA_CONG_TAKER');
    expect(result.recommendedStakeUsd).toBeLessThanOrEqual(30);
  });

  it('I15: maker limit price clamped to [0.02, 0.96]', () => {
    // With minNetEdge=0.02 and pWin=0.99, maxBidForEdge=0.97, but bestAsk=0.97 caps ceiling
    // limitPrice = min(0.97, 0.968) = 0.968, which is > 0.96, so maker guard rejects
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ allowTakerCrossing: false, minNetEdge: 0.02 }),
      terrain: permissiveTerrain({ allowTaker: false }),
      spies: neutralSpies({ score: 2 }), // force maker path
      side: 'YES',
      pWin: 0.99,
      effPrice: 0.95,
      bestBid: 0.95,
      bestAsk: 0.99, // bestAsk - 0.002 = 0.988, but min with maxBidForEdge=0.97 gives 0.97
    });
    // The limitPrice will be computed, but if it's > 0.96, the maker guard rejects
    // Check that either BAT_CHIEN (rejected) or PHUC_KICH_MAKER with limitPrice <= 0.96
    if (result.weapon === 'PHUC_KICH_MAKER') {
      expect(result.makerLimitPrice).toBeLessThanOrEqual(0.96);
    }
  });

  it('I16: maker edge Kelly uses Math.max(0.05, 1 - limitPrice) — no div-by-zero', () => {
    // Reach the maker Kelly path with makerEdge >= minNetEdge
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ allowTakerCrossing: false, minNetEdge: 0.05 }),
      terrain: permissiveTerrain({ allowTaker: false }),
      spies: neutralSpies({ score: 2 }),
      side: 'YES',
      pWin: 0.98,
      effPrice: 0.90,
      bestBid: 0.88,
      bestAsk: 0.92,
    });
    // Should reach PHUC_KICH_MAKER and not throw
    expect(result.weapon).toBe('PHUC_KICH_MAKER');
    expect(result.recommendedStakeUsd).toBeGreaterThanOrEqual(10);
  });

  it('I11: KY_CHINH_BASKET requires isMultiLegEvent + allowTaker + netTakerEdge >= minNetEdge', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ minNetEdge: 0.05 }),
      terrain: permissiveTerrain({ allowTaker: true }),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.6,
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
      isMultiLegEvent: true,
    });
    expect(result.weapon).toBe('KY_CHINH_BASKET');
  });

  it('I11: HOA_CONG_TAKER requires allowTaker + spies.score >= 3 + netTakerEdge >= minNetEdge', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ minNetEdge: 0.05 }),
      terrain: permissiveTerrain({ allowTaker: true }),
      spies: neutralSpies({ score: 3 }),
      side: 'YES',
      pWin: 0.6,
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
    });
    expect(result.weapon).toBe('HOA_CONG_TAKER');
  });
});

describe('formatBinhPhapDirectiveLines — Invariants', () => {
  it('I17: returns array of strings (pure formatting)', () => {
    const lines = formatBinhPhapDirectiveLines({
      posture: permissivePosture(),
      zombies: [],
      swaps: [],
      restingAmbushes: [],
      filledAmbushIds: [],
    });
    expect(Array.isArray(lines)).toBe(true);
    expect(lines.every((l) => typeof l === 'string')).toBe(true);
  });

  it('I17: slices zombies to max 4', () => {
    const zombies = Array.from({ length: 10 }, (_, i) =>
      openTrade({ id: `zombie-${i}`, theme: 'test', mtm_pnl: -5 }),
    );
    const lines = formatBinhPhapDirectiveLines({
      posture: permissivePosture(),
      zombies,
      swaps: [],
      restingAmbushes: [],
      filledAmbushIds: [],
    });
    const zombieLine = lines.find((l) => l.includes('Thu Quân'));
    if (zombieLine) {
      // Should have at most 4 zombies listed
      const zombieCount = (zombieLine.match(/zombie-\d+/g) || []).length;
      expect(zombieCount).toBeLessThanOrEqual(4);
    }
  });

  it('I17: slices swaps to max 2', () => {
    const swaps = Array.from({ length: 5 }, (_, i) => ({
      theme: `theme-${i}`,
      weakTradeId: `weak-${i}`,
      weakMarketId: `market-${i}`,
      weakMtmPnl: -5,
      weakClvBps: 10,
      weakVelocityBpsPerDay: 50,
      candidateId: `cand-${i}`,
      candidateQuestion: 'Test?',
      candidateSide: 'YES' as const,
      candidateEdge: 0.08,
      candidateVelocityBpsPerDay: 150,
      velocityRatio: 3.0,
    }));
    const lines = formatBinhPhapDirectiveLines({
      posture: permissivePosture(),
      zombies: [],
      swaps,
      restingAmbushes: [],
      filledAmbushIds: [],
    });
    const swapLines = lines.filter((l) => l.includes('Đổi Quân'));
    expect(swapLines.length).toBeLessThanOrEqual(2);
  });

  it('I17: slices restingAmbushes to max 4', () => {
    const ambushes: MakerAmbushRow[] = Array.from({ length: 10 }, (_, i) => ({
      id: `ambush-${i}`,
      condition_id: `cond-${i}`,
      question: 'Test?',
      token_id: `token-${i}`,
      side: 'YES' as const,
      limit_price: 0.5,
      size_usd: 25,
      est_prob_yes: 0.55,
      confidence: 0.8,
      strategy_arm: 'test',
      theme: 'test',
      thesis: 'test',
      status: 'resting' as const,
      created_at: Date.now(),
      expires_at: Date.now() + 86_400_000,
      filled_trade_id: null,
    }));
    const lines = formatBinhPhapDirectiveLines({
      posture: permissivePosture(),
      zombies: [],
      swaps: [],
      restingAmbushes: ambushes,
      filledAmbushIds: [],
    });
    const ambushLine = lines.find((l) => l.includes('Lệnh Chờ'));
    expect(ambushLine).toBeDefined();
    const ambushCount = (ambushLine!.match(/ambush-\d+/g) || []).length;
    expect(ambushCount).toBeLessThanOrEqual(4);
  });
});

describe('Boundary & Edge Cases — NaN, NO-side, Exact Thresholds', () => {
  it('M1: NaN in mtm_pnl does not crash identifyZombieTrimTargets', () => {
    const nanTrade = openTrade({ mtm_pnl: NaN, theme: 'test', size_usd: 100 });
    const result = identifyZombieTrimTargets([nanTrade]);
    // NaN <= -0.25 is false, NaN < 0 is false, so not flagged as zombie
    expect(result).toHaveLength(0);
  });

  it('M1: NaN in est_prob does not crash planPreemptiveThemeSwaps', () => {
    const held = [
      openTrade({ thesis: '48h', est_prob: NaN, mtm_price: 0.5, theme: 'test' }),
      openTrade({ id: 'trade-2', thesis: '48h', est_prob: NaN, mtm_price: 0.5, theme: 'test' }),
    ];
    const sig = permissiveSignal({ theme: 'test', velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    // NaN comparisons fail all gates (NaN >= 0.06 is false), so no plan created
    expect(result).toHaveLength(0);
  });

  it('M2: NO-side trade uses pWin = 1 - est_prob (cross-side leakage check)', () => {
    // Use very low velocity held trades to ensure ratio >= 2.5
    const held = [
      openTrade({ thesis: '336h', side: 'NO', est_prob: 0.4, mtm_price: 0.5, mtm_pnl: 0, theme: 'test' }), // 14 days
      openTrade({ id: 'trade-2', thesis: '336h', side: 'NO', est_prob: 0.4, mtm_price: 0.5, mtm_pnl: 0, theme: 'test' }),
    ];
    // For NO side: pWin = 1 - 0.4 = 0.6, remEdge = (0.6 - 0.5) * 10000 = 1000 bps
    // estDays = 14, vel = 1000 / 14 ≈ 71 bps/d
    const sig = permissiveSignal({ theme: 'test', velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    // Should complete without cross-side leakage; verify plan created with signal's side
    expect(result).toHaveLength(1);
    expect(result[0].candidateSide).toBe('YES'); // signal side, not held trade side
  });

  it('M3: boundary — estimatedEdge === 0.06 passes gate', () => {
    const held = [
      openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0, theme: 'test' }),
      openTrade({ id: 'trade-2', thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0, theme: 'test' }),
    ];
    const sig = permissiveSignal({ theme: 'test', estimatedEdge: 0.06, velocityBpsPerDay: 200 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    // Edge >= 0.06 should pass (not blocked by gate)
    expect(result).toHaveLength(1);
  });

  it('M3: boundary — velocityBpsPerDay === 120 passes gate', () => {
    const held = [
      openTrade({ thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0, theme: 'test' }),
      openTrade({ id: 'trade-2', thesis: '168h', est_prob: 0.51, mtm_price: 0.5, mtm_pnl: 0, theme: 'test' }),
    ];
    const sig = permissiveSignal({ theme: 'test', velocityBpsPerDay: 120 });
    const result = planPreemptiveThemeSwaps(held, [sig]);
    // Velocity >= 120 should pass (not blocked by gate)
    expect(result).toHaveLength(1);
  });

  it('M3: boundary — netTakerEdge === 0.05 in AN_BINH passes SHADOW_PROBE gate', () => {
    const result = prescribeTacticalOrder({
      posture: permissivePosture({ mode: 'AN_BINH', maxStakeUsd: 0 }),
      terrain: permissiveTerrain(),
      spies: neutralSpies(),
      side: 'YES',
      pWin: 0.55, // netTakerEdge = 0.55 - 0.5 = 0.05 (exact boundary)
      effPrice: 0.5,
      bestBid: null,
      bestAsk: null,
    });
    expect(result.weapon).toBe('SHADOW_PROBE');
  });
});
