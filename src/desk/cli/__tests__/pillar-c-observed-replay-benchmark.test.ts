import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLOB_V2_FEE_SCHEDULE,
  evaluateArbViabilityReplay,
  walkAskLevelsVwap,
  type ArbViabilitySnapshot,
} from '../kpi-poly-arb-viability-benchmark';
import { runObservedQuantAlphaReplay } from '../kpi-poly-observed-replay';
import { calcRoundedTakerFeePusd } from '../../polymarket/polymarket-fee-calculator';
import type { FeeScheduleResolver } from '../../polymarket/fee-schedule-resolver';
import type { GammaEvent } from '../../polymarket/gamma-client';
import type { HistoricalSnapshot } from '../../backtesting/types';
import type { ReplayedBookStep } from '../../polymarket/l2/l2-replay';

describe('evaluateArbViabilityReplay (2026 Polymarket Edge-Viability Benchmark)', () => {
  it('walks multi-level asks for exact VWAP and returns null when depth is insufficient', () => {
    const asks = [
      { price: 0.40, size: 10 },
      { price: 0.44, size: 20 },
    ];
    expect(walkAskLevelsVwap(asks, 10)).toBeCloseTo(0.40, 8);
    expect(walkAskLevelsVwap(asks, 20)).toBeCloseTo(0.42, 8);
    expect(walkAskLevelsVwap(asks, 30)).toBeCloseTo((10 * 0.40 + 20 * 0.44) / 30, 8);
    expect(walkAskLevelsVwap(asks, 31)).toBeNull();
    expect(walkAskLevelsVwap(asks, 0)).toBeNull();
  });

  it('detects Binary YES+NO < 1 arb with multi-level VWAP, CLOB V2 parabolic fees, and maker-hybrid net', () => {
    const snapshot: ArbViabilitySnapshot = {
      timestampMs: 1_770_000_000_000,
      binaryMarkets: [
        {
          conditionId: 'cond-bin-1',
          yesTokenId: 'yes-1',
          noTokenId: 'no-1',
          yesAsks: [
            { price: '0.42', size: '50' },
            { price: '0.46', size: '50' },
          ],
          noAsks: [
            { price: '0.44', size: '80' },
          ],
        },
      ],
      negRiskEvents: [],
    };

    const report = evaluateArbViabilityReplay([snapshot]);
    expect(report.snapshotsEvaluated).toBe(1);
    expect(report.minNetProfitUsd).toBe(0.05);

    // minDepth = min(100, 80) = 80 shares
    // yesVwap = (50*0.42 + 30*0.46) / 80 = 34.8 / 80 = 0.435
    // noVwap = 0.44 -> sumVwap = 0.875 -> grossDeviation = 0.125 -> grossProfit = 10.0
    const yesVwap = (50 * 0.42 + 30 * 0.46) / 80;
    const noVwap = 0.44;
    const expectedFee =
      calcRoundedTakerFeePusd(DEFAULT_CLOB_V2_FEE_SCHEDULE, yesVwap, 80) +
      calcRoundedTakerFeePusd(DEFAULT_CLOB_V2_FEE_SCHEDULE, noVwap, 80);
    const expectedNet = (1 - (yesVwap + noVwap)) * 80 - expectedFee;

    expect(report.binary.detectedCount).toBe(1);
    expect(report.binary.actionableCount).toBe(1);
    expect(report.binary.rejectedByFeeOrFloorCount).toBe(0);
    expect(report.binary.medianGrossDeviation).toBeCloseTo(0.125, 6);
    expect(report.binary.totalNetProfitUsd).toBeCloseTo(expectedNet, 5);
    expect(report.binary.makerHybridActionableCount).toBe(1);
    expect(report.binary.totalMakerHybridNetProfitUsd).toBeCloseTo(10.0, 5);
    expect(report.binary.avgEdgeBps).toBeGreaterThan(0);
  });

  it('rejects candidates wiped out by CLOB V2 parabolic fees or below $0.05 net profit floor', () => {
    const snapshot: ArbViabilitySnapshot = {
      timestampMs: 1_770_000_000_000,
      binaryMarkets: [
        {
          // Gross deviation = 0.015 on 10 shares = $0.15 gross,
          // but CLOB V2 fee at p=0.49 is ~0.04 * 0.25 = 0.01/share per leg = $0.20 total fee -> negative net!
          conditionId: 'cond-fee-killed',
          yesTokenId: 'y-fk',
          noTokenId: 'n-fk',
          yesAsks: [{ price: 0.49, size: 10 }],
          noAsks: [{ price: 0.495, size: 10 }],
        },
        {
          // Gross deviation = 0.04 on 1 share = $0.04 gross -> below $0.05 floor even at 0% fee
          conditionId: 'cond-floor-killed',
          yesTokenId: 'y-fl',
          noTokenId: 'n-fl',
          yesAsks: [{ price: 0.48, size: 1 }],
          noAsks: [{ price: 0.48, size: 1 }],
        },
      ],
      negRiskEvents: [],
    };

    const report = evaluateArbViabilityReplay([snapshot]);
    expect(report.binary.detectedCount).toBe(2);
    expect(report.binary.actionableCount).toBe(0);
    expect(report.binary.rejectedByFeeOrFloorCount).toBe(2);
    expect(report.binary.totalNetProfitUsd).toBe(0);
    // Maker-hybrid (0% fee) passes for cond-fee-killed ($0.15 >= $0.05) but not cond-floor-killed ($0.04 < $0.05)
    expect(report.binary.makerHybridActionableCount).toBe(1);
    expect(report.binary.totalMakerHybridNetProfitUsd).toBeCloseTo(0.15, 6);
  });

  it('evaluates NegRisk Buy-All-YES (sum < 1) and Buy-All-NO (sum < N - 1) independently', () => {
    const snapshot: ArbViabilitySnapshot = {
      timestampMs: 1_770_000_000_000,
      binaryMarkets: [],
      negRiskEvents: [
        {
          eventId: 'ev-negrisk-3way',
          legs: [
            {
              conditionId: 'c1',
              yesTokenId: 'y1',
              noTokenId: 'n1',
              yesAsks: [{ price: 0.25, size: 40 }],
              noAsks: [{ price: 0.60, size: 30 }],
            },
            {
              conditionId: 'c2',
              yesTokenId: 'y2',
              noTokenId: 'n2',
              yesAsks: [{ price: 0.30, size: 25 }],
              noAsks: [{ price: 0.62, size: 50 }],
            },
            {
              conditionId: 'c3',
              yesTokenId: 'y3',
              noTokenId: 'n3',
              yesAsks: [{ price: 0.32, size: 60 }],
              noAsks: [{ price: 0.63, size: 35 }],
            },
          ],
        },
      ],
    };

    const report = evaluateArbViabilityReplay([snapshot]);
    // Buy-All-YES: sum = 0.25 + 0.30 + 0.32 = 0.87 < 1.0 (dev = 0.13), minDepth = 25 -> gross = 3.25
    expect(report.negRiskBuyAllYes.detectedCount).toBe(1);
    expect(report.negRiskBuyAllYes.actionableCount).toBe(1);
    expect(report.negRiskBuyAllYes.medianGrossDeviation).toBeCloseTo(0.13, 6);
    expect(report.negRiskBuyAllYes.totalMakerHybridNetProfitUsd).toBeCloseTo(3.25, 5);
    expect(report.negRiskBuyAllYes.totalNetProfitUsd).toBeGreaterThan(0.05);
    expect(report.negRiskBuyAllYes.totalNetProfitUsd).toBeLessThan(3.25);

    // Buy-All-NO: N = 3 -> payout = 2.0; sum = 0.60 + 0.62 + 0.63 = 1.85 < 2.0 (dev = 0.15), minDepth = 30 -> gross = 4.50
    expect(report.negRiskBuyAllNo.detectedCount).toBe(1);
    expect(report.negRiskBuyAllNo.actionableCount).toBe(1);
    expect(report.negRiskBuyAllNo.medianGrossDeviation).toBeCloseTo(0.15, 6);
    expect(report.negRiskBuyAllNo.totalMakerHybridNetProfitUsd).toBeCloseTo(4.50, 5);
    expect(report.negRiskBuyAllNo.totalNetProfitUsd).toBeGreaterThan(0.05);
    expect(report.negRiskBuyAllNo.totalNetProfitUsd).toBeLessThan(4.50);
  });
});

describe('runObservedQuantAlphaReplay integration with arbViability2026', () => {
  it('attaches arbViability2026 report without breaking existing replay fields', async () => {
    const t0 = 1_770_000_000_000;
    const snapshots: HistoricalSnapshot[] = [
      {
        timestamp: new Date(t0).toISOString(),
        source: 'recorded-l2',
        markets: [
          {
            conditionId: 'cond-int-1',
            question: 'Will test binary arb be observed?',
            yesTokenId: 'tok-yes-1',
            noTokenId: 'tok-no-1',
            yesPrice: 0.42,
            volume: 50_000,
            liquidity: 10_000,
            closed: false,
            endDate: new Date(t0 + 86_400_000).toISOString(),
          },
        ],
      },
    ];

    const l2Steps: ReplayedBookStep[] = [
      {
        t: t0,
        assetId: 'tok-yes-1',
        bids: [{ price: '0.40', size: '50' }],
        asks: [{ price: '0.42', size: '50' }],
      },
      {
        t: t0 + 1_000,
        assetId: 'tok-no-1',
        bids: [{ price: '0.42', size: '50' }],
        asks: [{ price: '0.44', size: '50' }],
      },
    ];

    const liveEvents: GammaEvent[] = [];
    const feeResolver: FeeScheduleResolver = {
      resolve: async () => DEFAULT_CLOB_V2_FEE_SCHEDULE,
    };

    const output = await runObservedQuantAlphaReplay({
      snapshots,
      l2Steps,
      liveEvents,
      feeResolver,
      capitalUsdc: 1_000,
      tokenToCluster: new Map([
        ['tok-yes-1', 'cluster-1'],
        ['tok-no-1', 'cluster-1'],
      ]),
    });

    expect(Array.isArray(output.allTrades)).toBe(true);
    expect(Array.isArray(output.equityCurve)).toBe(true);
    expect(output.arbViability2026).toBeDefined();
    expect(output.arbViability2026.snapshotsEvaluated).toBeGreaterThanOrEqual(1);
    expect(output.arbViability2026.binary.detectedCount).toBeGreaterThanOrEqual(1);
    expect(output.arbViability2026.binary.actionableCount).toBeGreaterThanOrEqual(1);
    expect(output.arbViability2026.binary.totalNetProfitUsd).toBeGreaterThan(0.05);
  });

  it('captures profitable top-of-book prefix without sweeping unprofitable 0.95+ tail asks', () => {
    const report = evaluateArbViabilityReplay([
      {
        timestampMs: 1_700_000_000_000,
        binaryMarkets: [],
        negRiskEvents: [
          {
            eventId: 'ev-tail-asks',
            legs: [0, 1, 2, 3].map((i) => ({
              conditionId: `c-${i}`,
              yesTokenId: `y-${i}`,
              noTokenId: `n-${i}`,
              yesAsks: [
                { price: 0.20, size: 500 },
                { price: 0.95, size: 5000 },
              ],
              noAsks: [{ price: 0.85, size: 500 }],
            })),
          },
        ],
      },
    ]);

    expect(report.negRiskBuyAllYes.detectedCount).toBe(1);
    expect(report.negRiskBuyAllYes.actionableCount).toBe(1);
    expect(report.negRiskBuyAllYes.totalMakerHybridNetProfitUsd).toBeCloseTo(100, 1);
  });

  it('ignores non-NegRisk and closed multi-market events in buildArbViabilitySnapshot', async () => {
    const t0 = 1_700_000_000_000;
    const nonNegRiskEvent: GammaEvent = {
      id: 'ev-thresholds',
      title: 'BTC thresholds (non-NegRisk)',
      slug: 'btc-thresholds',
      markets: [
        {
          id: 'm1',
          conditionId: 'cond-t1',
          question: 'BTC > $90k?',
          slug: 'btc-90k',
          yesTokenId: 'ty-1',
          noTokenId: 'tn-1',
          outcomes: ['Yes', 'No'],
          outcomePrices: [0.30, 0.70],
          volume: 1000,
          liquidity: 500,
          active: true,
          closed: false,
          negRisk: false,
          endDate: '2026-12-31T00:00:00Z',
        },
        {
          id: 'm2',
          conditionId: 'cond-t2',
          question: 'BTC > $95k?',
          slug: 'btc-95k',
          yesTokenId: 'ty-2',
          noTokenId: 'tn-2',
          outcomes: ['Yes', 'No'],
          outcomePrices: [0.20, 0.80],
          volume: 1000,
          liquidity: 500,
          active: true,
          closed: false,
          negRisk: false,
          endDate: '2026-12-31T00:00:00Z',
        },
      ],
    };

    const output = await runObservedQuantAlphaReplay({
      snapshots: [],
      l2Steps: [
        { t: t0, assetId: 'ty-1', bids: [{ price: '0.28', size: '50' }], asks: [{ price: '0.30', size: '50' }] },
        { t: t0, assetId: 'tn-1', bids: [{ price: '0.68', size: '50' }], asks: [{ price: '0.70', size: '50' }] },
        { t: t0, assetId: 'ty-2', bids: [{ price: '0.18', size: '50' }], asks: [{ price: '0.20', size: '50' }] },
        { t: t0, assetId: 'tn-2', bids: [{ price: '0.78', size: '50' }], asks: [{ price: '0.80', size: '50' }] },
      ],
      liveEvents: [nonNegRiskEvent],
      feeResolver: { resolve: async () => DEFAULT_CLOB_V2_FEE_SCHEDULE },
      capitalUsdc: 1_000,
      tokenToCluster: new Map(),
    });

    expect(output.arbViability2026.negRiskBuyAllYes.detectedCount).toBe(0);
    expect(output.arbViability2026.negRiskBuyAllNo.detectedCount).toBe(0);
  });
});
