import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ClobClient } from '../../polymarket/clob-client';
type OrderBook = Awaited<ReturnType<ClobClient['getOrderBook']>>;
import type { GammaEvent, GammaMarket } from '../../polymarket/gamma-client';
import type { FeeScheduleResolver } from '../../polymarket/fee-schedule-resolver';
import {
  frankWolfeProjection,
  guardProbability,
  klDivergence,
} from '../../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-solver';
import {
  noImplications,
  priceEvent,
} from '../../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-event-pricer';
import { DEFAULT_CONFIG } from '../../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-types';
import { BundleBook } from '../../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-state';
import {
  computeDisplayedDepthUsd,
  walkBookVwap,
} from '../poly-vwap-book-walker';
import {
  applyExecutionRiskKellySizing,
  attemptMakerOnlyDaemonEntry,
  estimateExecutionFillProb,
} from '../poly-quant-daemon-maker-router';
import {
  createNegRiskBundleFillTracker,
  runDaemonAnchorScanners,
  runNegRiskBundleShadowScan,
  type ExternalFairEntry,
} from '../poly-quant-daemon-anchor-scanners';
import { SqlitePaperStore } from '../sqlite-paper-store';
import type { EntryCandidate, EntryOutcome, TrackedMarket } from '../poly-realtime-streamer-types';

function makeMarket(idx: number, yesPrice: number): GammaMarket {
  return {
    id: `m-${idx}`,
    conditionId: `0xcond-${idx}`,
    question: `Outcome ${idx} wins?`,
    slug: `outcome-${idx}`,
    outcomes: ['Yes', 'No'],
    outcomePrices: [String(yesPrice), String(1 - yesPrice)],
    yesPrice,
    noPrice: 1 - yesPrice,
    yesTokenId: `yes-tok-${idx}`,
    noTokenId: `no-tok-${idx}`,
    volume: 10_000,
    volume24hr: 5_000,
    liquidity: 5_000,
    endDate: '2026-12-30T23:59:59Z',
    closed: false,
    resolved: false,
    negRisk: true,
    groupItemTitle: `Candidate ${idx}`,
  } as unknown as GammaMarket;
}

function makeEvent(id: string, yesPrices: number[]): GammaEvent {
  return {
    id,
    title: `NegRisk Event ${id}`,
    slug: `negrisk-${id}`,
    markets: yesPrices.map((p, i) => makeMarket(i, p)),
  } as unknown as GammaEvent;
}

function makeMockClob(books: Record<string, OrderBook>): ClobClient {
  return {
    getOrderBook: async (tokenId: string): Promise<OrderBook> => {
      const b = books[tokenId];
      if (!b) return { bids: [], asks: [] } as unknown as OrderBook;
      return b;
    },
  } as unknown as ClobClient;
}

function makeZeroFeeResolver(): FeeScheduleResolver {
  return {
    resolve: async () => ({
      rate: 0,
      exponent: 2,
      takerOnly: true,
      makerRebateFraction: 0,
    }),
  } as unknown as FeeScheduleResolver;
}

function makeParabolicFeeResolver(rate = 0.04): FeeScheduleResolver {
  return {
    resolve: async () => ({
      rate,
      exponent: 2,
      takerOnly: true,
      makerRebateFraction: 0,
    }),
  } as unknown as FeeScheduleResolver;
}

describe('Pillar A: Barrier KL/Bregman Frank-Wolfe, Buy-All-NO + VWAP + $0.05 Floor, Execution-Risk Kelly & Daemon Shadow Wiring', () => {
  describe('1. Barrier KL/Bregman Frank-Wolfe Solver', () => {
    it('converges in < 10ms for n=10 outcomes with zero NaN/-Infinity at boundary probabilities (0.01, 0.99, 0, 1)', () => {
      const ref = [0.01, 0.99, 0.0, 1.0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.01];
      const t0 = performance.now();
      const res = frankWolfeProjection(ref, [], {
        maxIterations: 200,
        tolerance: 1e-6,
        timeBudgetMs: 25,
      });
      const elapsed = performance.now() - t0;

      expect(elapsed).toBeLessThan(10);
      expect(res.converged).toBe(true);
      expect(res.probabilities).toHaveLength(10);
      for (const p of res.probabilities) {
        expect(Number.isFinite(p)).toBe(true);
        expect(p).toBeGreaterThan(0);
        expect(p).toBeLessThanOrEqual(1);
      }
      const sum = res.probabilities.reduce((a, b) => a + b, 0);
      expect(sum).toBeCloseTo(1, 5);
      expect(guardProbability(0)).toBe(0.001);
      expect(guardProbability(1)).toBe(0.999);
    });

    it('weights extreme probabilities proportionally under KL vs additively under Euclidean', () => {
      // Reference sums to 1.20 with one extreme small prob (0.02) and one large prob (0.98)
      const ref = [0.02, 0.20, 0.98];
      const klRes = frankWolfeProjection(ref, [], {
        maxIterations: 300,
        tolerance: 1e-7,
        timeBudgetMs: 50,
        divergence: 'bregman-kl',
      });
      const eucRes = frankWolfeProjection(ref, [], {
        maxIterations: 300,
        tolerance: 1e-9,
        timeBudgetMs: 50,
        divergence: 'euclidean',
      });

      expect(klRes.converged).toBe(true);
      expect(eucRes.converged).toBe(true);
      // Under Euclidean projection onto simplex, 0.02 is shifted down by ~0.066 -> hits 0!
      // Under KL projection, 0.02 is scaled multiplicatively -> ~0.02 / 1.20 = 0.0167 > 0.01!
      expect(klRes.probabilities[0]).toBeGreaterThan(0.01);
      expect(eucRes.probabilities[0]).toBeLessThan(0.005);
      expect(klDivergence(klRes.probabilities, ref)).toBeLessThan(
        klDivergence(eucRes.probabilities.map((p) => Math.max(1e-6, p)), ref),
      );
    });
  });

  describe('2. Multi-Level VWAP Book Walker & Buy-All-YES / Buy-All-NO Event Pricer', () => {
    it('walks multi-level ask ladders and single-level books deterministically', () => {
      const walk = walkBookVwap(
        [
          { price: '0.20', size: '50' },
          { price: '0.24', size: '50' },
        ],
        100,
      );
      expect(walk.sufficientDepth).toBe(true);
      expect(walk.filledShares).toBeCloseTo(100, 6);
      expect(walk.vwap).toBeCloseTo(0.22, 6);
      expect(walk.filledUsd).toBeCloseTo(22, 6);
      expect(walk.slippageBps).toBe(200);
      expect(walk.totalAvailableShares).toBe(100);

      // Single-level backwards compatibility
      const single = walkBookVwap([{ price: '0.30', size: '40' }], 25);
      expect(single.sufficientDepth).toBe(true);
      expect(single.vwap).toBeCloseTo(0.30, 6);
      expect(single.slippageBps).toBe(0);
    });

    it('prices BUY_ALL_YES with multi-level VWAP slippage and min(depth) cap', async () => {
      const event = makeEvent('ev-yes', [0.22, 0.22, 0.22, 0.22]);
      const books: Record<string, OrderBook> = {
        'yes-tok-0': { bids: [], asks: [{ price: '0.20', size: '50' }, { price: '0.24', size: '50' }] } as unknown as OrderBook,
        'yes-tok-1': { bids: [], asks: [{ price: '0.22', size: '80' }] } as unknown as OrderBook,
        'yes-tok-2': { bids: [], asks: [{ price: '0.22', size: '200' }] } as unknown as OrderBook,
        'yes-tok-3': { bids: [], asks: [{ price: '0.22', size: '120' }] } as unknown as OrderBook,
      };

      const priced = await priceEvent(event, {
        clob: makeMockClob(books),
        feeResolver: makeZeroFeeResolver(),
        strategyName: 'negrisk-bundle-arbitrage',
        config: { ...DEFAULT_CONFIG, minNetProfitUsd: 0.05 },
        implications: noImplications,
      });

      expect(priced).not.toBeNull();
      expect(priced!.quote.direction).toBe('BUY_ALL_YES');
      // Capped at min(100, 80, 200, 120) = 80 shares
      expect(priced!.quote.bundleShares).toBe(80);
      // Leg 0 VWAP for 80 shares: (50*0.20 + 30*0.24)/80 = 0.215
      expect(priced!.quote.legs[0].vwapPrice).toBeCloseTo(0.215, 6);
      expect(priced!.quote.totalCostPusd).toBeCloseTo(0.215 + 0.22 * 3, 6);
      expect(priced!.quote.guaranteedNetProfitUsd).toBeGreaterThan(0.05);
    });

    it('prices BUY_ALL_NO when sum(noVwap) < N - 1 (payout = N - 1)', async () => {
      const event = makeEvent('ev-no', [0.30, 0.30, 0.30, 0.30]);
      // YES asks sum to 1.20 (no BUY_ALL_YES arb), but NO asks sum to 2.80 < 3.00 (N - 1 = 3)!
      const books: Record<string, OrderBook> = {
        'yes-tok-0': { bids: [], asks: [{ price: '0.30', size: '100' }] } as unknown as OrderBook,
        'yes-tok-1': { bids: [], asks: [{ price: '0.30', size: '100' }] } as unknown as OrderBook,
        'yes-tok-2': { bids: [], asks: [{ price: '0.30', size: '100' }] } as unknown as OrderBook,
        'yes-tok-3': { bids: [], asks: [{ price: '0.30', size: '100' }] } as unknown as OrderBook,
        'no-tok-0': { bids: [], asks: [{ price: '0.70', size: '60' }] } as unknown as OrderBook,
        'no-tok-1': { bids: [], asks: [{ price: '0.70', size: '40' }] } as unknown as OrderBook,
        'no-tok-2': { bids: [], asks: [{ price: '0.70', size: '90' }] } as unknown as OrderBook,
        'no-tok-3': { bids: [], asks: [{ price: '0.70', size: '50' }] } as unknown as OrderBook,
      };

      const priced = await priceEvent(event, {
        clob: makeMockClob(books),
        feeResolver: makeParabolicFeeResolver(0.02),
        strategyName: 'negrisk-bundle-arbitrage',
        config: { ...DEFAULT_CONFIG, minNetProfitUsd: 0.05 },
        implications: noImplications,
      });

      expect(priced).not.toBeNull();
      expect(priced!.quote.direction).toBe('BUY_ALL_NO');
      expect(priced!.quote.guaranteedPayoutPusd).toBe(3);
      expect(priced!.quote.bundleShares).toBe(40);
      expect(priced!.quote.totalCostPusd).toBeCloseTo(2.80, 6);
      expect(priced!.quote.netEdgePusd).toBeGreaterThan(0.15);
      expect(priced!.quote.guaranteedNetProfitUsd).toBeGreaterThan(6);
    });

    it('rejects bundles whose guaranteed net profit falls below the $0.05 floor', async () => {
      const event = makeEvent('ev-tiny', [0.24, 0.24, 0.24, 0.24]);
      // Edge is 0.04/share, but min(depth) is only 1 share -> $0.04 < $0.05 floor!
      const books: Record<string, OrderBook> = {
        'yes-tok-0': { bids: [], asks: [{ price: '0.24', size: '1' }] } as unknown as OrderBook,
        'yes-tok-1': { bids: [], asks: [{ price: '0.24', size: '100' }] } as unknown as OrderBook,
        'yes-tok-2': { bids: [], asks: [{ price: '0.24', size: '100' }] } as unknown as OrderBook,
        'yes-tok-3': { bids: [], asks: [{ price: '0.24', size: '100' }] } as unknown as OrderBook,
      };

      const rejected = await priceEvent(event, {
        clob: makeMockClob(books),
        feeResolver: makeZeroFeeResolver(),
        strategyName: 'negrisk-bundle-arbitrage',
        config: { ...DEFAULT_CONFIG, minNetProfitUsd: 0.05 },
        implications: noImplications,
      });
      expect(rejected).toBeNull();
    });
  });

  describe('3. Modified Execution-Risk Kelly (sqrt(p_exec)) & 50% Book-Depth Cap', () => {
    let tmpDir: string;
    let store: SqlitePaperStore;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-pillar-a-'));
      store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    });

    afterEach(() => {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('scales Kelly stake by sqrt(p_exec) and enforces <= 50% displayed book-depth cap', () => {
      // p_exec = 0.25 -> sqrt(p_exec) = 0.50 -> $100 * 0.50 = $50
      const scaled = applyExecutionRiskKellySizing({
        kellyRawUsd: 100,
        maxStakeUsd: 200,
        pExec: 0.25,
        displayedDepthUsd: 500,
      });
      expect(scaled.kellyMultiplier).toBeCloseTo(0.5, 6);
      expect(scaled.sizeUsd).toBeCloseTo(50, 2);

      // Displayed depth = $30 -> hard cap at 50% = $15 even when scaled Kelly is $50
      const capped = applyExecutionRiskKellySizing({
        kellyRawUsd: 100,
        maxStakeUsd: 200,
        pExec: 0.25,
        displayedDepthUsd: 30,
      });
      expect(capped.depthCapUsd).toBe(15);
      expect(capped.sizeUsd).toBe(15);

      // p_exec clamped to [0.05, 1.0]
      const lowP = estimateExecutionFillProb(0.20, 1, 100);
      expect(lowP).toBeGreaterThanOrEqual(0.05);
      expect(lowP).toBeLessThanOrEqual(1.0);
      expect(computeDisplayedDepthUsd([{ price: '0.50', size: '40' }])).toBeCloseTo(20, 6);
    });

    it('enforces 50% displayed depth cap inside attemptMakerOnlyDaemonEntry', async () => {
      const now = Date.parse('2026-12-16T12:00:00Z');
      // Displayed YES ask depth = 0.50 * 60 = $30 -> 50% cap = $15
      const outcome = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xcond-depth-cap',
          question: 'Will NYC temp exceed 70F on Dec 20?',
          description:
            'This market resolves to YES if the official NOAA National Weather Service daily maximum temperature recorded at New York Central Park (KNYC) on December 20, 2026 is strictly above 70 degrees Fahrenheit, per the final published climate report.',
          endDateIso: '2026-12-20T23:59:59Z',
          yesTokenId: 'tok-yes-cap',
          noTokenId: 'tok-no-cap',
          pYes: 0.72,
          confidence: 0.85,
          strategyArm: 'weather-metar',
          thesis: 'METAR/Ensemble high confidence YES above 70F.',
          triggerSource: 'anchor-weather-metar',
          hasPrimarySourceOracle: true,
        },
        {
          now,
          bankrollUsd: 1000,
          devilReviewer: async () => ({
            row: { verdict: 'PROCEED', reason: 'mock ok', adj_p_yes: null },
          } as never),
          batchBooksFetcher: async () =>
            new Map([
              [
                'tok-yes-cap',
                {
                  bids: [{ price: '0.48', size: '60' }],
                  asks: [{ price: '0.50', size: '60' }],
                },
              ],
              [
                'tok-no-cap',
                {
                  bids: [{ price: '0.48', size: '60' }],
                  asks: [{ price: '0.52', size: '60' }],
                },
              ],
            ]),
        },
      );

      expect(outcome, JSON.stringify(outcome)).toMatchObject({ entered: true });
      expect(outcome.sizeUsd).toBeLessThanOrEqual(15);
    });
  });

  describe('4. Daemon NegRisk Bundle Shadow Wiring & <30% Fill-Rate Alert', () => {
    let tmpDir: string;
    let store: SqlitePaperStore;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-pillar-a-daemon-'));
      store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    });

    afterEach(() => {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('emits structured alert when multi-leg bundle fill rate drops below 30% after >= 5 attempts', async () => {
      const now = Date.parse('2026-12-16T12:00:00Z');
      const tracker = createNegRiskBundleFillTracker();
      const event = makeEvent('ev-shadow', [0.22, 0.22, 0.22, 0.22]);
      const books: Record<string, OrderBook> = {
        'yes-tok-0': { bids: [], asks: [{ price: '0.20', size: '100' }] } as unknown as OrderBook,
        'yes-tok-1': { bids: [], asks: [{ price: '0.20', size: '100' }] } as unknown as OrderBook,
        'yes-tok-2': { bids: [], asks: [{ price: '0.20', size: '100' }] } as unknown as OrderBook,
        'yes-tok-3': { bids: [], asks: [{ price: '0.20', size: '100' }] } as unknown as OrderBook,
      };
      const externalFair = new Map<string, ExternalFairEntry>();

      // Simulate 5 bundle attempts: 1 full completion, 4 partial failures -> 20% < 30%
      let attemptIdx = 0;
      const fireEntry = async (_c: EntryCandidate, _now: number): Promise<EntryOutcome> => {
        if (attemptIdx === 0) return { entered: true, mode: 'shadow' };
        return { entered: false, reason: 'partial leg miss' };
      };

      for (attemptIdx = 0; attemptIdx < 5; attemptIdx += 1) {
        await runNegRiskBundleShadowScan(
          {
            eventsLoader: async () => [event],
            clob: makeMockClob(books),
            feeResolver: makeZeroFeeResolver(),
            fillTracker: tracker,
          },
          externalFair,
          fireEntry,
          now + attemptIdx * 1000,
        );
      }

      expect(tracker.attempts).toBe(5);
      expect(tracker.fullCompletions).toBe(1);
      expect(tracker.getFillRate()).toBeCloseTo(0.2, 6);
      expect(tracker.alerts).toHaveLength(1);
      expect(tracker.alerts[0].code).toBe('NEGRISK_BUNDLE_LOW_FILL_RATE');
      expect(tracker.alerts[0].fillRate).toBeLessThan(0.3);

      // Verify integration through runDaemonAnchorScanners
      const summary = await runDaemonAnchorScanners(
        store,
        new Map<string, TrackedMarket>(),
        externalFair,
        async () => ({ entered: true, mode: 'shadow' }),
        {
          nowMs: now,
          deps: {
            weatherScanner: async () => ({ signals: [], scannedMarkets: 0, scannedCities: 0, generatedAt: now } as never),
            westernScanner: async () => ({ signals: [], generatedAt: now } as never),
            kalshiLoader: async () => [],
            negriskBundleShadow: {
              eventsLoader: async () => [event],
              clob: makeMockClob(books),
              feeResolver: makeZeroFeeResolver(),
            },
          },
        },
      );
      expect(summary.negriskBundleSubmitted).toBe(1);
    });

    it('prices profitable top-of-book prefix without sweeping deep 0.95+ tail asks', async () => {
      const event = makeEvent('ev-tail', [0.20, 0.20, 0.20, 0.20]);
      const books: Record<string, OrderBook> = {};
      for (const m of event.markets) {
        books[m.yesTokenId] = {
          market: m.conditionId,
          asset_id: m.yesTokenId,
          bids: [{ price: '0.18', size: '500' }],
          asks: [
            { price: '0.20', size: '500' },
            { price: '0.95', size: '5000' },
          ],
          timestamp: '2026-12-16T00:00:00Z',
          hash: 'h-tail',
        };
        books[m.noTokenId] = {
          market: m.conditionId,
          asset_id: m.noTokenId,
          bids: [{ price: '0.80', size: '500' }],
          asks: [{ price: '0.85', size: '500' }],
          timestamp: '2026-12-16T00:00:00Z',
          hash: 'h-tail-no',
        };
      }

      const priced = await priceEvent(event, {
        clob: makeMockClob(books),
        feeResolver: makeZeroFeeResolver(),
        strategyName: 'negrisk-bundle-arbitrage',
        config: DEFAULT_CONFIG,
        implications: noImplications,
      });

      expect(priced).not.toBeNull();
      expect(priced!.quote.direction).toBe('BUY_ALL_YES');
      expect(priced!.quote.bundleShares).toBeCloseTo(500, 4);
      expect(priced!.quote.totalCostPusd).toBeCloseTo(0.80, 4);
      expect(priced!.quote.guaranteedNetProfitUsd).toBeGreaterThan(90);
    });

    it('P1-2: stops before 0.999 tail asks so 100-share level at sum 0.90 still prices non-null', async () => {
      const event = makeEvent('ev-prefix-stop', [0.225, 0.225, 0.225, 0.225]);
      const books: Record<string, OrderBook> = {};
      for (const m of event.markets) {
        books[m.yesTokenId] = {
          market: m.conditionId,
          asset_id: m.yesTokenId,
          bids: [{ price: '0.20', size: '100' }],
          asks: [
            { price: '0.225', size: '100' },
            { price: '0.24975', size: '10000' },
          ],
          timestamp: '2026-12-16T00:00:00Z',
          hash: 'h-prefix',
        };
        books[m.noTokenId] = {
          market: m.conditionId,
          asset_id: m.noTokenId,
          bids: [{ price: '0.75', size: '100' }],
          asks: [{ price: '0.80', size: '100' }],
          timestamp: '2026-12-16T00:00:00Z',
          hash: 'h-prefix-no',
        };
      }

      const priced = await priceEvent(event, {
        clob: makeMockClob(books),
        feeResolver: makeZeroFeeResolver(),
        strategyName: 'negrisk-bundle-arbitrage',
        config: { ...DEFAULT_CONFIG, maxBundleCostPusd: 0.98, minEdgePusd: 0.02 },
        implications: noImplications,
      });

      expect(priced).not.toBeNull();
      expect(priced!.quote.bundleShares).toBeCloseTo(100, 4);
      expect(priced!.quote.totalCostPusd).toBeCloseTo(0.90, 4);
    });

    it('P0-1: BUY_ALL_NO 4-outcome settlement releases N-1 ($3.00) per share with positive realized PnL', () => {
      const book = new BundleBook();
      const quote = {
        eventId: 'ev-buy-all-no-4',
        eventTitle: '4-outcome NegRisk',
        direction: 'BUY_ALL_NO' as const,
        guaranteedPayoutPusd: 3,
        legs: [0, 1, 2, 3].map((i) => ({
          tokenId: `no-${i}`,
          conditionId: `cond-${i}`,
          outcome: `Outcome ${i}`,
          side: 'NO' as const,
          askPrice: 0.725,
          displayedShares: 10,
        })),
        totalCostPusd: 2.90,
        takerFeePusd: 0,
        netEdgePusd: 0.10,
        makerOptimisationApplies: false,
      };

      book.open(quote, 1_000);
      for (const leg of quote.legs) {
        book.recordFill(quote.eventId, {
          orderId: `ord-${leg.tokenId}`,
          tokenId: leg.tokenId,
          conditionId: leg.conditionId,
          price: 0.725,
          quantity: 10,
          aggressive: true,
          atMs: 1_000,
        });
      }

      const cfg = { ...DEFAULT_CONFIG, conversionVaultFeePusd: 0 };
      const payoutPerShare = book.payoutPerBundlePusd(quote.eventId, cfg);
      expect(payoutPerShare).toBeCloseTo(3.0, 6);

      const released = book.convert(quote.eventId, cfg);
      const totalCost = 10 * 2.90;
      expect(released).toBeCloseTo(30.0, 6);
      expect(released - totalCost).toBeCloseTo(1.0, 6);
    });

    it('P1-3: near-touch depth scoping ignores $50,000 tail at 0.98 and caps at 50% of $20 ($10)', () => {
      const asks = [
        { price: '0.50', size: '40' }, // $20 near touch
        { price: '0.98', size: '51020.4' }, // ~$50,000 deep tail
      ];
      const nearTouchDepth = computeDisplayedDepthUsd(asks, 0.05);
      expect(nearTouchDepth).toBeCloseTo(20, 4);

      const sized = applyExecutionRiskKellySizing({
        kellyRawUsd: 500,
        maxStakeUsd: 500,
        pExec: 1.0,
        displayedDepthUsd: nearTouchDepth,
      });
      expect(sized.depthCapUsd).toBeCloseTo(10, 4);
      expect(sized.sizeUsd).toBeCloseTo(10, 4);
    });

    it('P0-3: sharded runNegRiskBundleShadowScan partitions events across shards without duplication', async () => {
      const events = ['ev-shard-a', 'ev-shard-b', 'ev-shard-c', 'ev-shard-d'].map((id) =>
        makeEvent(id, [0.20, 0.20, 0.20, 0.20]),
      );
      const books: Record<string, OrderBook> = {};
      for (const ev of events) {
        for (const m of ev.markets) {
          books[m.yesTokenId] = {
            market: m.conditionId,
            asset_id: m.yesTokenId,
            bids: [{ price: '0.18', size: '100' }],
            asks: [{ price: '0.20', size: '100' }],
            timestamp: '2026-12-16T00:00:00Z',
            hash: `h-${m.yesTokenId}`,
          };
          books[m.noTokenId] = {
            market: m.conditionId,
            asset_id: m.noTokenId,
            bids: [{ price: '0.78', size: '100' }],
            asks: [{ price: '0.82', size: '100' }],
            timestamp: '2026-12-16T00:00:00Z',
            hash: `h-${m.noTokenId}`,
          };
        }
      }

      const firedShard0: string[] = [];
      const firedShard1: string[] = [];
      const res0 = await runNegRiskBundleShadowScan(
        { eventsLoader: async () => events, clob: makeMockClob(books), feeResolver: makeZeroFeeResolver() },
        new Map<string, ExternalFairEntry>(),
        async (c: EntryCandidate): Promise<EntryOutcome> => {
          firedShard0.push(c.description);
          return { entered: true };
        },
        Date.now(),
        { shardIndex: 0, shardTotal: 2 },
      );
      const res1 = await runNegRiskBundleShadowScan(
        { eventsLoader: async () => events, clob: makeMockClob(books), feeResolver: makeZeroFeeResolver() },
        new Map<string, ExternalFairEntry>(),
        async (c: EntryCandidate): Promise<EntryOutcome> => {
          firedShard1.push(c.description);
          return { entered: true };
        },
        Date.now(),
        { shardIndex: 1, shardTotal: 2 },
      );

      expect(res0.submitted + res1.submitted).toBe(events.length);
      const overlap = firedShard0.filter((id) => firedShard1.includes(id));
      expect(overlap).toHaveLength(0);
    });
  });
});
