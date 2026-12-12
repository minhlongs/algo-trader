import { describe, expect, it } from 'vitest';
import {
  evaluateAvellanedaMakerQuote,
  evaluateFundingBasisSleeve,
  evaluateHamiltonRegime,
  evaluateKalmanPairSleeve,
} from '../tradebot-quantlib-adapter';
import { allocateMultiAssetSleeves } from '../multi-asset-hrp-allocator';
import {
  formatCompactMultiAssetPacket,
  runMultiAssetSleeveScan,
} from '../multi-asset-sleeve-router';

describe('PolyKit v4 x trade-bot QuantLib Multi-Asset 4-Sleeve Integration (100% Paper)', () => {
  it('evaluates Funding Basis, Kalman Stat-Arb, Avellaneda-Stoikov MM, and Hamilton Regime cleanly', async () => {
    const funding = await evaluateFundingBasisSleeve([
      { venueId: 'hyperliquid', symbol: 'BTC-PERP', fundingRate: 0.0002, fundingIntervalHours: 1, markPrice: 92000, takerFeeRate: 0.00035 },
      { venueId: 'binance', symbol: 'BTC-PERP', fundingRate: 0.0001, fundingIntervalHours: 8, markPrice: 92010, takerFeeRate: 0.0004 },
    ]);
    expect(funding).not.toBeNull();
    expect(funding?.status).toBe('EXECUTE');
    expect(funding?.netAnnualYield).toBeGreaterThan(0.08);

    const pair = await evaluateKalmanPairSleeve('ETH/BTC', [
      { priceY: 3200, priceX: 92000 },
      { priceY: 3202, priceX: 92050 },
      { priceY: 3199, priceX: 91980 },
      { priceY: 3201, priceX: 92020 },
      { priceY: 3200, priceX: 92000 },
      { priceY: 3201, priceX: 92010 },
      { priceY: 3199, priceX: 91990 },
      { priceY: 3200, priceX: 92000 },
      { priceY: 3202, priceX: 92030 },
      { priceY: 3420, priceX: 92000 },
    ]);
    expect(pair.pair).toBe('ETH/BTC');
    expect(Number.isFinite(pair.zScore)).toBe(true);
    expect(pair.signal).toBe('SHORT_SPREAD');

    const quote = await evaluateAvellanedaMakerQuote(0.55, 0, 0.04);
    expect(quote.bidPrice).toBeLessThan(quote.askPrice);
    expect(quote.optimalSpread).toBeGreaterThan(0);

    const calm = await evaluateHamiltonRegime([0.002, -0.001, 0.003, 0.001, -0.002, 0.002]);
    expect(calm.state).toBe('LOW_VOL_BULL');
    expect(calm.sizingMultiplier).toBeGreaterThan(0.5);
  });

  it('enforces HRP weight sum = 1.0, global -$50 AN_BINH halt, and HIGH_VOL_CRISIS Vol-DCA halt', () => {
    const activePlan = allocateMultiAssetSleeves({
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: 12,
      postureMode: 'CHINH_CHIEN',
      regimeState: 'LOW_VOL_BULL',
      regimeSizingMultiplier: 1.0,
    });
    expect(activePlan.liveTradingEnabled).toBe(false);
    expect(activePlan.totalWeight).toBeCloseTo(1.0, 3);
    expect(activePlan.sleeves.every((s) => s.mode === 'ACTIVE' && s.maxPaperStakeUsd > 0)).toBe(true);

    const crisisPlan = allocateMultiAssetSleeves({
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: 5,
      postureMode: 'CHINH_CHIEN',
      regimeState: 'HIGH_VOL_CRISIS',
      regimeSizingMultiplier: 0.25,
    });
    const volDca = crisisPlan.sleeves.find((s) => s.sleeve === 'CEX_REGIME_VOLDCA');
    expect(volDca?.mode).toBe('HALTED');
    expect(volDca?.maxPaperStakeUsd).toBe(0);

    const haltedPlan = allocateMultiAssetSleeves({
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: -55,
      postureMode: 'AN_BINH',
      regimeState: 'LOW_VOL_BULL',
      regimeSizingMultiplier: 1.0,
    });
    expect(haltedPlan.sleeves.every((s) => s.maxPaperStakeUsd === 0)).toBe(true);
    expect(haltedPlan.sleeves.find((s) => s.sleeve === 'POLYMARKET_PREDICTION')?.mode).toBe('HALTED');
    expect(haltedPlan.sleeves.find((s) => s.sleeve === 'CEX_PERP_FUNDING')?.mode).toBe('SHADOW_ONLY');

    // Non-finite PnL must fail-closed (never allow active trading on NaN PnL)
    const nanPlan = allocateMultiAssetSleeves({
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: Number.NaN,
      postureMode: 'CHINH_CHIEN',
      regimeState: 'LOW_VOL_BULL',
      regimeSizingMultiplier: 1.0,
    });
    expect(nanPlan.sleeves.every((s) => s.maxPaperStakeUsd === 0)).toBe(true);
  });

  it('formats a lean < 600 char qwen-poly multi-asset packet safely', async () => {
    const scan = await runMultiAssetSleeveScan({
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: 10,
      postureMode: 'CHINH_CHIEN',
      recentMarketReturns: [0.002, -0.001, 0.003, 0.002, -0.001],
      fundingQuotes: [
        { venueId: 'hyperliquid', symbol: 'BTC-PERP', fundingRate: 0.0002, fundingIntervalHours: 1, markPrice: 92000, takerFeeRate: 0.00035 },
        { venueId: 'binance', symbol: 'BTC-PERP', fundingRate: 0.0001, fundingIntervalHours: 8, markPrice: 92005, takerFeeRate: 0.0004 },
      ],
      pairLabel: 'ETH/BTC',
      pairSeries: [
        { priceY: 3200, priceX: 92000 }, { priceY: 3202, priceX: 92050 }, { priceY: 3199, priceX: 91980 },
        { priceY: 3201, priceX: 92020 }, { priceY: 3200, priceX: 92000 }, { priceY: 3340, priceX: 92000 },
      ],
      polymarketMidPrice: 0.54,
      polymarketInventory: 0,
    });
    const packet = formatCompactMultiAssetPacket(scan);
    expect(packet.length).toBeLessThan(600);
    expect(packet).toContain('MULTI-ASSET 4-SLEEVE SCAN');
    expect(scan.actionableCount).toBeGreaterThanOrEqual(1);
  });

  it('rejects same-venue duplicate funding quotes instead of emitting SHORT_X_LONG_X', async () => {
    const verdict = await evaluateFundingBasisSleeve([
      { venueId: 'hyperliquid', symbol: 'SOL-PERP', fundingRate: 0.0005, fundingIntervalHours: 1, markPrice: 180, takerFeeRate: 0.00035 },
      { venueId: 'hyperliquid', symbol: 'SOL-PERP', fundingRate: -0.0001, fundingIntervalHours: 1, markPrice: 180, takerFeeRate: 0.00035 },
    ]);
    expect(verdict).toBeNull();
  });
});
