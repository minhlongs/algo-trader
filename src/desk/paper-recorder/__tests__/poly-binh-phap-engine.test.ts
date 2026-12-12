import { describe, it, expect } from 'vitest';
import {
  classifyMarketTerrain,
  computeWarPosture,
  evaluateFiveSpies,
  extractUmaFlagCodes,
  resolveEffectiveBankrollUsd,
} from '../poly-binh-phap-engine';
import {
  identifyZombieTrimTargets,
  planPreemptiveThemeSwaps,
  prescribeTacticalOrder,
} from '../poly-binh-phap-tactics';
import type { PaperTradeRow } from '../sqlite-paper-store';
import type { WesternAlphaSignal } from '../poly-western-alpha';

describe('PolyKit v4 Sun Tzu Quant Warfare Engine (poly-binh-phap-engine & tactics)', () => {
  it('transitions WarPosture across TONG_CONG, CHINH_CHIEN, PHONG_NGU, and AN_BINH', () => {
    const def = computeWarPosture({ dailyRealizedPnl: -42.24, openMtmPnl: -15 });
    expect(def.mode).toBe('PHONG_NGU');
    expect(def.minNetEdge).toBe(0.08);
    expect(def.maxStakeUsd).toBe(15);
    expect(def.allowMediumUma).toBe(false);

    const freeze = computeWarPosture({ dailyRealizedPnl: -46.5, openMtmPnl: 0 });
    expect(freeze.mode).toBe('AN_BINH');
    expect(freeze.maxStakeUsd).toBe(0);
    expect(freeze.allowTakerCrossing).toBe(false);

    const std = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0 });
    expect(std.mode).toBe('CHINH_CHIEN');
    expect(std.minNetEdge).toBe(0.05);
    expect(std.maxStakeUsd).toBe(40);

    const off = computeWarPosture({ dailyRealizedPnl: 22, openMtmPnl: 4, brierScore: 0.14 });
    expect(off.mode).toBe('TONG_CONG');
    expect(off.maxStakeUsd).toBe(50);

    // Cold-start (brierScore=null/undefined) or out-of-range (<0 or >0.18) must NOT unlock TONG_CONG ($50 cap)
    expect(computeWarPosture({ dailyRealizedPnl: 22, openMtmPnl: 4, brierScore: null }).mode).toBe('CHINH_CHIEN');
    expect(computeWarPosture({ dailyRealizedPnl: 22, openMtmPnl: 4 }).mode).toBe('CHINH_CHIEN');
    expect(computeWarPosture({ dailyRealizedPnl: 22, openMtmPnl: 4, brierScore: -0.05 }).mode).toBe('CHINH_CHIEN');
    expect(computeWarPosture({ dailyRealizedPnl: 22, openMtmPnl: 4, brierScore: 0.181 }).mode).toBe('CHINH_CHIEN');
    expect(computeWarPosture({ dailyRealizedPnl: 22, openMtmPnl: 4, brierScore: 0.18 }).mode).toBe('TONG_CONG');

    // resolveEffectiveBankrollUsd monotonic clamping & PnL scaling
    expect(resolveEffectiveBankrollUsd(undefined, 0)).toBe(1000);
    expect(resolveEffectiveBankrollUsd(undefined, -350)).toBe(650);
    expect(resolveEffectiveBankrollUsd(undefined, -950)).toBe(200);
    expect(resolveEffectiveBankrollUsd(0)).toBe(200);
    expect(resolveEffectiveBankrollUsd(-50)).toBe(200);
    expect(resolveEffectiveBankrollUsd(Number.NaN, 120)).toBe(1120);
  });

  it('extracts clean UMA flag codes (zero [object Object]) and vetoes TUYET_DIA / QUAI_DIA swamps', () => {
    const codes = extractUmaFlagCodes([{ code: 'SUBJECTIVE_WORDING', detail: '3 of N' }, 'TIMEZONE_CUTOFF']);
    expect(codes).toEqual(['SUBJECTIVE_WORDING', 'TIMEZONE_CUTOFF']);
    expect(codes.join(',')).not.toContain('object Object');

    const swamp = classifyMarketTerrain({
      umaRiskLevel: 'HIGH',
      umaFlags: [{ code: 'SUBJECTIVE_WORDING' }],
      hoursToExpiry: 499,
      spread: 0.01,
      sufficientDepth: true,
      velocityBpsPerDay: 25,
    });
    expect(swamp.terrain).toBe('TUYET_DIA');
    expect(swamp.tradeable).toBe(false);

    const quai = classifyMarketTerrain({
      umaRiskLevel: 'LOW',
      umaFlags: [],
      hoursToExpiry: 480,
      spread: 0.01,
      sufficientDepth: true,
      velocityBpsPerDay: 20,
    });
    expect(quai.terrain).toBe('QUAI_DIA');
    expect(quai.tradeable).toBe(false);

    const defile = classifyMarketTerrain({
      umaRiskLevel: 'LOW',
      umaFlags: [],
      hoursToExpiry: 18,
      spread: 0.032,
      sufficientDepth: false,
      executionRegime: 'PASSIVE_SNIPER_ONLY',
      velocityBpsPerDay: 180,
    });
    expect(defile.terrain).toBe('AI_DIA');
    expect(defile.tradeable).toBe(true);
    expect(defile.allowTaker).toBe(false);
  });

  it('detects TỬ_GIÁN whale distribution decoy traps and routes AI_DIA to 0%-fee PHUC_KICH_MAKER', () => {
    const decoy = evaluateFiveSpies({
      side: 'YES',
      sourceKind: 'SMART_MONEY',
      velocityBpsPerDay: 140,
      sideObi4c: -0.55,
      sideMicroLeadBps: -20,
      tapeImbalance: -0.48,
      tapeDominantSide: 'NO',
      newsCount: 1,
      umaRiskLevel: 'LOW',
      umaCodes: [],
    });
    expect(decoy.decoyTrapDetected).toBe(true);
    expect(decoy.decoyReason).toContain('tape=NO:-0.48');

    const posture = computeWarPosture({ dailyRealizedPnl: -42.24, openMtmPnl: 0 });
    const aiTerrain = classifyMarketTerrain({
      umaRiskLevel: 'LOW',
      umaFlags: [],
      hoursToExpiry: 12,
      spread: 0.03,
      sufficientDepth: false,
      velocityBpsPerDay: 160,
    });
    const cleanSpies = evaluateFiveSpies({
      side: 'NO',
      sourceKind: 'ENDGAME_VEL',
      velocityBpsPerDay: 160,
      sideObi4c: 0.2,
      sideMicroLeadBps: 15,
      tapeImbalance: 0,
      tapeDominantSide: 'NEUTRAL',
      newsCount: 1,
      umaRiskLevel: 'LOW',
      umaCodes: [],
    });

    const makerOrder = prescribeTacticalOrder({
      posture,
      terrain: aiTerrain,
      spies: cleanSpies,
      side: 'NO',
      pWin: 0.96,
      effPrice: 0.895,
      bestBid: 0.87,
      bestAsk: 0.89,
    });
    expect(makerOrder.weapon).toBe('PHUC_KICH_MAKER');
    expect(makerOrder.recommendedStakeUsd).toBeLessThanOrEqual(15);
    expect(makerOrder.makerLimitPrice).toBeLessThan(0.89);
  });

  it('plans QUÂN_TRANH preemptive swaps on 2/2 capped themes when candidate velocity >= 2.5x', () => {
    const now = Date.now();
    const open = [
      { id: 'slow-1', market_id: '0xm1', side: 'YES', size_usd: 20, entry_price: 0.35, status: 'open', mode: 'active', theme: 'btc', est_prob: 0.43, mtm_price: 0.36, mtm_pnl: 0.5, clv_bps: 50, thesis: '21d left', created_at: now - 3600_000 },
      { id: 'slow-2', market_id: '0xm2', side: 'YES', size_usd: 20, entry_price: 0.35, status: 'open', mode: 'active', theme: 'btc', est_prob: 0.41, mtm_price: 0.35, mtm_pnl: -0.2, clv_bps: -10, thesis: '21d left', created_at: now - 3600_000 },
      { id: 'zomb-1', market_id: '0xz1', side: 'NO', size_usd: 50, entry_price: 0.2, status: 'open', mode: 'active', theme: null, est_prob: null, mtm_pnl: -17.75, created_at: now - 86_400_000 },
    ] as unknown as PaperTradeRow[];

    expect(identifyZombieTrimTargets(open).map((z) => z.id)).toEqual(['zomb-1']);

    const sigs = [
      {
        kind: 'ENDGAME_VEL',
        strategyArm: 'endgame-bond',
        conditionId: '0xfast-btc',
        question: 'Will BTC stay above 42k in next 8h?',
        theme: 'btc',
        themeCapped: true,
        alreadyOpen: false,
        onCooldown: false,
        recommendedSide: 'YES',
        marketMidPrice: 0.88,
        estimatedEdge: 0.085,
        hoursToExpiry: 8,
        velocityBpsPerDay: 255,
      },
    ] as unknown as WesternAlphaSignal[];

    const swaps = planPreemptiveThemeSwaps(open, sigs, now);
    expect(swaps.length).toBe(1);
    expect(swaps[0].weakTradeId).toBe('slow-2');
    expect(swaps[0].candidateId).toBe('0xfast-btc');
    expect(swaps[0].velocityRatio).toBeGreaterThanOrEqual(2.5);
  });

  it('routes AN_BINH to SHADOW_PROBE when edge >= 5%, keeps BAT_CHIEN on decoy/thin edge, and credits Kalshi >=300bps to SANH_GIAN', () => {
    const freeze = computeWarPosture({ dailyRealizedPnl: -55, openMtmPnl: 0, maxDailyDrawdownUsd: 50 });
    const terrain = classifyMarketTerrain({
      umaRiskLevel: 'LOW', umaFlags: [], hoursToExpiry: 48, spread: 0.01,
      sufficientDepth: true, executionRegime: 'TIGHT', velocityBpsPerDay: 150, allowMediumUma: false,
    });
    const gapSpies = evaluateFiveSpies({
      side: 'YES', velocityBpsPerDay: 80, sideObi4c: 0, sideMicroLeadBps: 0,
      tapeImbalance: 0, tapeDominantSide: 'NEUTRAL', newsCount: 0, umaRiskLevel: 'LOW', umaCodes: [],
      crossVenueGapBps: 350,
    });
    expect(gapSpies.spiesAligned).toContain('SANH_GIAN');

    const shadow = prescribeTacticalOrder({
      posture: freeze, terrain, spies: gapSpies, side: 'YES', pWin: 0.62, effPrice: 0.55, bestBid: 0.53, bestAsk: 0.55,
    });
    expect(shadow.weapon).toBe('SHADOW_PROBE');
    expect(shadow.recommendedStakeUsd).toBe(25);

    const lowEdge = prescribeTacticalOrder({
      posture: freeze, terrain, spies: gapSpies, side: 'YES', pWin: 0.57, effPrice: 0.55, bestBid: 0.53, bestAsk: 0.55,
    });
    expect(lowEdge.weapon).toBe('BAT_CHIEN');

    const decoy = prescribeTacticalOrder({
      posture: freeze, terrain, spies: { ...gapSpies, decoyTrapDetected: true, decoyReason: 'TỬ_GIÁN' },
      side: 'YES', pWin: 0.70, effPrice: 0.55, bestBid: 0.53, bestAsk: 0.55,
    });
    expect(decoy.weapon).toBe('BAT_CHIEN');

    // Dynamic bankrollUsd scales Quarter-Kelly sizing (anti-martingale) instead of hardcoding $1000
    const stdPosture = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0 });
    const fullSpies = { ...gapSpies, score: 4, spiesAligned: ['NHAN_GIAN', 'NOI_GIAN', 'PHAN_GIAN', 'SANH_GIAN'] };
    const fullBank = prescribeTacticalOrder({
      posture: stdPosture, terrain, spies: fullSpies, side: 'YES', pWin: 0.57, effPrice: 0.50, bestBid: 0.49, bestAsk: 0.50, bankrollUsd: 1000,
    });
    const halfBank = prescribeTacticalOrder({
      posture: stdPosture, terrain, spies: fullSpies, side: 'YES', pWin: 0.57, effPrice: 0.50, bestBid: 0.49, bestAsk: 0.50, bankrollUsd: 500,
    });
    expect(fullBank.recommendedStakeUsd).toBeGreaterThan(halfBank.recommendedStakeUsd);
  });
});
