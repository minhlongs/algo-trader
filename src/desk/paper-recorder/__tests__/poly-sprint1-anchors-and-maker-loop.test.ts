import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { placeMakerAmbush, sweepAndFillMakerAmbushes } from '../poly-binh-phap-ambush';
import {
  buildDaemonAmbushProbes,
  EXTERNAL_FAIR_MAX_AGE_MS,
  getFreshExternalFair,
  pruneDaemonMaps,
  runDaemonAnchorScanners,
  type ExternalFairEntry,
} from '../poly-quant-daemon-anchor-scanners';
import { sanitizeBrainStrategyArm } from '../poly-realtime-streamer-engine-brain';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer';
import type { EntryCandidate, TrackedMarket } from '../poly-realtime-streamer-types';

function makeTrackedMarket(overrides: Partial<TrackedMarket> = {}): TrackedMarket {
  return {
    conditionId: '0xcond-btc-46k',
    question: 'Will BTC be above $46,000 on Dec 20?',
    description: 'Resolves YES if BTC > $46,000.',
    endDateIso: '2026-12-20T23:59:00Z',
    theme: 'crypto',
    yesTokenId: 'tok-yes-btc',
    noTokenId: 'tok-no-btc',
    yesBestBid: 0.91,
    yesBestAsk: 0.93,
    noBestBid: 0.07,
    noBestAsk: 0.09,
    lastMid: 0.92,
    midHistory: [],
    volume24hr: 100_000,
    liquidity: 50_000,
    headlines: [],
    ...overrides,
  };
}

describe('Sprint 1 (80% -> 90%): P1 Starvation Fix, Real Maker Ambush Sweep, 3 External Anchor Scanners, Arm Anti-Hallucination', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-sprint1-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prevents barrier-already-crossed-verify P1 starvation with 15m cooldown and priority 2', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const streamer = new PolyRealtimeStreamer(store, {
      llmUrl: 'http://127.0.0.1:8090/v1',
      makerOnly: true,
      silentLogs: true,
    });
    const internal = streamer as unknown as {
      spotPrices: Record<'BTC' | 'ETH' | 'SOL', number>;
      sigma1m: Record<'BTC' | 'ETH' | 'SOL', number>;
      brainQueue: Array<{ conditionId: string; priority: number; reason: string }>;
      evaluateBarrierBot(tm: TrackedMarket, nowMs: number): Promise<void>;
    };
    internal.spotPrices.BTC = 90_000;
    internal.sigma1m.BTC = 0.001;

    const tm = makeTrackedMarket({
      endDateIso: new Date(now + 36 * 3_600_000).toISOString(),
      barrierSpec: {
        asset: 'BTC',
        strike: 46_000,
        direction: 'ABOVE',
        hoursLeft: 36,
        isTouchBarrier: true, // already crossed -> computeCryptoBarrierProbYes returns null
      },
    });

    // Fire 10 rapid ticks within 10 seconds -> MUST enqueue only ONCE at priority 2
    for (let i = 0; i < 10; i += 1) {
      await internal.evaluateBarrierBot(tm, now + i * 1_000);
    }
    expect(internal.brainQueue).toHaveLength(1);
    expect(internal.brainQueue[0]!.priority).toBe(2);
    expect(internal.brainQueue[0]!.reason).toBe('barrier-already-crossed-verify');

    // After 15 minutes cooldown expires -> allowed once more
    internal.brainQueue.length = 0;
    await internal.evaluateBarrierBot(tm, now + 15 * 60_000 + 1_000);
    expect(internal.brainQueue).toHaveLength(1);
    expect(internal.brainQueue[0]!.priority).toBe(2);
  });

  it('blocks Qwen4 from hallucinating external-anchor arms or stale-news catalyst-news-lag', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const freshHeadline = [{ title: 'Fed surprises with cut', pubDate: new Date(now - 2 * 3_600_000).toUTCString(), source: 'Reuters' }];
    const staleHeadline = [{ title: 'Old news from yesterday', pubDate: new Date(now - 24 * 3_600_000).toUTCString(), source: 'Reuters' }];

    expect(sanitizeBrainStrategyArm('cross-venue-price-transfer', freshHeadline, now)).toBe('macro-consensus-arb');
    expect(sanitizeBrainStrategyArm('negrisk-structural-arb', freshHeadline, now)).toBe('macro-consensus-arb');
    expect(sanitizeBrainStrategyArm('weather-metar', freshHeadline, now)).toBe('macro-consensus-arb');

    expect(sanitizeBrainStrategyArm('catalyst-news-lag', [], now)).toBe('overreaction-fade');
    expect(sanitizeBrainStrategyArm('catalyst-news-lag', staleHeadline, now)).toBe('overreaction-fade');
    expect(sanitizeBrainStrategyArm('catalyst-news-lag', freshHeadline, now)).toBe('catalyst-news-lag');
    expect(sanitizeBrainStrategyArm('barrier-vol-quant', [], now)).toBe('macro-consensus-arb');
  });

  it('fills resting 0%-fee Maker Ambush when live quoteProbe bestAsk crosses limit_price', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    placeMakerAmbush(store, {
      conditionId: '0xcond-fill-1',
      question: 'Will NOAA NYC temp exceed 60F?',
      tokenId: 'tok-yes-fill',
      side: 'YES',
      limitPrice: 0.55,
      sizeUsd: 20,
      estProbYes: 0.72,
      confidence: 0.85,
      strategyArm: 'weather-metar',
      theme: 'weather',
      thesis: 'METAR KLGA anchor forecast shift confirmed',
      currentBestAsk: 0.58,
      nowMs: now - 60_000,
    });

    const markets = new Map<string, TrackedMarket>([
      [
        '0xcond-fill-1',
        makeTrackedMarket({
          conditionId: '0xcond-fill-1',
          yesTokenId: 'tok-yes-fill',
          yesBestBid: 0.53,
          yesBestAsk: 0.54, // crossed below 0.55 limit!
        }),
      ],
    ]);
    const extFair = new Map<string, ExternalFairEntry>([
      // Anchor updated 60s before sweep (normal 60s maintenance cadence vs 5m scanner cadence)
      ['0xcond-fill-1', { fairYes: 0.72, updatedAt: now - 60_000, source: 'weather-metar' }],
    ]);

    const { quoteProbe } = buildDaemonAmbushProbes(markets, extFair, { nowMs: now });
    const filled = await sweepAndFillMakerAmbushes(store, { nowMs: now, quoteProbe });
    expect(filled).toHaveLength(1);
    expect(filled[0]!.entry_price).toBe(0.55);
    expect(filled[0]!.taker_fee).toBe(0);
    expect(filled[0]!.mode).toBe('active');

    // Stale > 10m external fair is ignored and pruned; cooldown maps are pruned deterministically
    const staleMap = new Map<string, ExternalFairEntry>([
      ['stale', { fairYes: 0.7, updatedAt: now - EXTERNAL_FAIR_MAX_AGE_MS - 1_000, source: 'kalshi' }],
      ['fresh', { fairYes: 0.65, updatedAt: now - 60_000, source: 'kalshi' }],
    ]);
    const cdMap = new Map<string, number>([
      ['old-cd', now - 5 * 3_600_000],
      ['new-cd', now - 60_000],
    ]);
    expect(getFreshExternalFair(staleMap, 'stale', now)).toBeNull();
    expect(getFreshExternalFair(staleMap, 'fresh', now)).toBe(0.65);
    pruneDaemonMaps(staleMap, cdMap, now);
    expect(staleMap.has('stale')).toBe(false);
    expect(staleMap.has('fresh')).toBe(true);
    expect(cdMap.has('old-cd')).toBe(false);
    expect(cdMap.has('new-cd')).toBe(true);
  });

  it('wires weather-metar, negrisk-structural-arb, and cross-venue-price-transfer anchor scanners with hasPrimarySourceOracle=true', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const submitted: EntryCandidate[] = [];
    const extFair = new Map<string, ExternalFairEntry>();
    const markets = new Map<string, TrackedMarket>([
      [
        '0xcond-fed',
        makeTrackedMarket({
          conditionId: '0xcond-fed',
          question: 'Will Federal Reserve cut interest rate in December 2026?',
          description:
            'Resolves YES if the Federal Open Market Committee announces a reduction in the target federal funds rate at its December 2026 meeting per official federalreserve.gov release.',
          endDateIso: '2026-12-20T23:59:00Z',
          yesTokenId: 'tok-yes-fed',
          noTokenId: 'tok-no-fed',
          yesBestBid: 0.50,
          yesBestAsk: 0.52,
          liquidity: 50_000,
        }),
      ],
      [
        '0xcond-negrisk',
        makeTrackedMarket({
          conditionId: '0xcond-negrisk',
          question: 'Will Candidate A win primary?',
          yesTokenId: 'tok-yes-nr',
          noTokenId: 'tok-no-nr',
        }),
      ],
    ]);

    const summary = await runDaemonAnchorScanners(
      store,
      markets,
      extFair,
      async (c) => {
        submitted.push(c);
        return {
          entered: true,
          tradeId: `ambush-${submitted.length}`,
          mode: 'active',
          side: 'YES',
          sizeUsd: 15,
          effPrice: 0.5,
          netEdge: 0.08,
          slippageBps: 0,
          takerFeeRate: 0,
        };
      },
      {
        nowMs: now,
        deps: {
          weatherScanner: async () => ({
            timestamp: new Date(now).toISOString(),
            eventsScanned: 1,
            stationsMatched: 1,
            signals: [
              {
                conditionId: '0xcond-weather',
                eventSlug: 'nyc-temp',
                city: 'New York',
                icao: 'KLGA',
                targetDateIso: '2026-12-15',
                unit: 'F',
                bucketLabel: '60-61F',
                question: 'Will NYC high be 60-61F on Dec 15?',
                recommendedSide: 'YES',
                marketYesPrice: 0.42,
                modelProbYes: 0.64,
                edgeBps: 2200,
                edgeKind: 'ENSEMBLE_CDF',
                obsMaxInUnit: 58,
                ensembleMean: 60.6,
                ensembleSigma: 1.2,
                modelCount: 4,
                liquidityUsd: 5000,
                volume24hr: 3000,
                yesTokenId: 'tok-w-yes',
                noTokenId: 'tok-w-no',
              },
            ],
          }),
          westernScanner: async () => ({
            timestamp: new Date(now).toISOString(),
            deep: false,
            eventsScanned: 1,
            negriskEventsChecked: 1,
            whalesScanned: 0,
            positionsInspected: 0,
            signalsFound: 1,
            saturatedThemes: [],
            signals: [
              {
                kind: 'NEGRISK_OVERROUND_FADE',
                strategyArm: 'negrisk-structural-arb',
                conditionId: '0xcond-negrisk',
                question: 'Will Candidate A win primary?',
                eventTitle: 'Primary Election',
                theme: 'politics',
                themeCapped: false,
                alreadyOpen: false,
                onCooldown: false,
                recommendedSide: 'NO',
                marketMidPrice: 0.45,
                estimatedEdge: 0.07,
                hoursToExpiry: 48,
                velocityBpsPerDay: 350,
                liquidityUsd: 20_000,
                volume24hr: 10_000,
                alphaSummary: 'NegRisk sum=1.12 overround fade',
                rankScore: 95,
              },
            ],
          }),
          kalshiLoader: async () => [
            {
              ticker: 'KXFED-26DEC',
              title: 'Will Federal Reserve cut interest rate in December 2026?',
              yesBid: 0.64,
              yesAsk: 0.66,
              yesMid: 0.65,
              closeTime: '2026-12-20T23:59:00Z',
              observedAtMs: now,
            },
          ],
        },
      },
    );

    expect(summary.weatherSubmitted).toBe(1);
    expect(summary.negriskSubmitted).toBe(1);
    expect(summary.crossVenueSubmitted).toBe(1);
    expect(submitted).toHaveLength(3);
    expect(
      submitted
        .filter((c) => c.strategyArm !== 'negrisk-structural-arb')
        .every((c) => c.hasPrimarySourceOracle === true),
    ).toBe(true);
    expect(submitted.find((c) => c.strategyArm === 'negrisk-structural-arb')?.hasPrimarySourceOracle).toBe(false);
    expect(submitted.map((c) => c.strategyArm).sort()).toEqual([
      'cross-venue-price-transfer',
      'negrisk-structural-arb',
      'weather-metar',
    ]);
    expect(extFair.has('0xcond-weather')).toBe(true);
    expect(extFair.has('0xcond-negrisk')).toBe(true);
    expect(extFair.has('0xcond-fed')).toBe(true);
  });
});
