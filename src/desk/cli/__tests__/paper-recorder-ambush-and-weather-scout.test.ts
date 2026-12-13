import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../../paper-recorder/sqlite-paper-store';
import {
  listMakerAmbushes,
  makeAmbushMaintenanceProbe,
  placeMakerAmbush,
  sweepAndFillMakerAmbushes,
} from '../../paper-recorder/poly-binh-phap-ambush';
import type { MarketInspectionReport, VwapSideSummary } from '../../paper-recorder/poly-desk-inspector';
import type { WeatherOracleScanReport, WeatherOracleSignal } from '../../paper-recorder/poly-weather-oracle-types';
import {
  appendWeatherCandidatesToSelectedMap,
  probeLiveAmbushQuote,
  type ScoutSelectedCandidate,
} from '../paper-recorder-commands';

function sideSummary(over: Partial<VwapSideSummary> = {}): VwapSideSummary {
  return {
    bestBid: 0.49, bestAsk: 0.51, spread: 0.02, vwapPrice: 0.5, filledUsd: 0, filledShares: 0,
    unfilledUsd: 0, sufficientDepth: true, depthWithin4cUsd: 300, bidDepthWithin4cUsd: 300,
    obi4c: 0, microPrice: 0.5, microLeadBps: 0, executionRegime: 'TAKER_OK', slippageBps: 0,
    takerFeeRate: 0, effectiveCostWithFee: null, minRequiredWinProb: null, ...over,
  };
}

function makeInspectReport(
  conditionId: string,
  over: { yes?: Partial<VwapSideSummary>; no?: Partial<VwapSideSummary> } = {},
): MarketInspectionReport {
  return {
    conditionId, question: 'Will BTC stay below target?', description: 'Test market', endDateIso: null,
    hoursToExpiry: 24, velocityDays: 1, category: 'crypto', theme: 'btc', targetSizeUsd: 20,
    yes: sideSummary(over.yes), no: sideSummary(over.no),
    uma: { riskLevel: 'LOW', flags: [], theme: 'btc' }, tape: null,
  };
}

function makeWeatherSignal(id: string, edgeBps: number): WeatherOracleSignal {
  return {
    conditionId: id, eventSlug: `nyc-temp-${id}`, city: 'New York', icao: 'KLGA',
    targetDateIso: '2026-12-14', unit: 'F', bucketLabel: '40-41F',
    question: `Will NYC high temp be 40-41F (${id})?`, recommendedSide: 'YES',
    marketYesPrice: 0.28, modelProbYes: 0.65, edgeBps, edgeKind: 'ENSEMBLE_CDF',
    obsMaxInUnit: 37, ensembleMean: 40.5, ensembleSigma: 1.2, modelCount: 5,
    liquidityUsd: 4000, volume24hr: 1800, yesTokenId: `yes-${id}`, noTokenId: `no-${id}`,
  };
}

describe('PR #306: probeLiveAmbushQuote P0-1 fix & Weather/METAR scout-packet candidate injection', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const now = Date.UTC(2026, 11, 13, 6, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-pr306-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('probeLiveAmbushQuote omits internal microPrice so healthy ambush survives and fills, while severe OBI toxicity still cancels', async () => {
    const emptyTradesFetch = (async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;

    placeMakerAmbush(store, {
      conditionId: '0xambush1', question: 'Healthy NO ambush?', tokenId: 'tok-no-1', side: 'NO',
      limitPrice: 0.864, sizeUsd: 20, estProbYes: 0.033, confidence: 0.78,
      strategyArm: 'barrier-vol-quant', theme: 'btc',
      thesis: 'Model edge >1000bps against internal CLOB spread', nowMs: now,
    });

    // Sweep 1: bestAsk=0.88 (> limit 0.864), internal microPrice=0.87 (previously self-cancelled!)
    const snapResting = makeInspectReport('0xambush1', {
      yes: { bestBid: 0.12, bestAsk: 0.14, microPrice: 0.13, vwapPrice: 0.13 },
      no: { bestBid: 0.86, bestAsk: 0.88, microPrice: 0.87, vwapPrice: 0.87, obi4c: 0.05 },
    });
    const quote1 = await probeLiveAmbushQuote(
      { condition_id: '0xambush1', token_id: 'tok-no-1', side: 'NO', size_usd: 20, created_at: now },
      { inspectFn: async () => snapResting, fetchImpl: emptyTradesFetch },
    );
    expect('currentFairProbYes' in quote1).toBe(false);
    expect(quote1.bestAsk).toBe(0.88);
    expect(quote1.toxicityScore).toBe(0);

    const filled1 = await sweepAndFillMakerAmbushes(store, {
      nowMs: now + 60_000,
      quoteProbe: (amb) => probeLiveAmbushQuote(amb, { inspectFn: async () => snapResting, fetchImpl: emptyTradesFetch }),
      maintenanceProbe: makeAmbushMaintenanceProbe(async () => snapResting),
    });
    expect(filled1).toHaveLength(0);
    expect(listMakerAmbushes(store, { restingOnly: true, nowMs: now + 60_000 })).toHaveLength(1);

    // Sweep 2: bestAsk crosses down to 0.860 <= limitPrice 0.864 -> MUST FILL
    const snapCrossed = makeInspectReport('0xambush1', {
      yes: { bestBid: 0.13, bestAsk: 0.15, microPrice: 0.14, vwapPrice: 0.14 },
      no: { bestBid: 0.85, bestAsk: 0.86, microPrice: 0.855, vwapPrice: 0.855, obi4c: 0.05 },
    });
    const filled2 = await sweepAndFillMakerAmbushes(store, {
      nowMs: now + 120_000,
      quoteProbe: (amb) => probeLiveAmbushQuote(amb, { inspectFn: async () => snapCrossed, fetchImpl: emptyTradesFetch }),
      maintenanceProbe: makeAmbushMaintenanceProbe(async () => snapCrossed),
    });
    expect(filled2).toHaveLength(1);
    expect(filled2[0].entry_price).toBeCloseTo(0.864, 4);

    // Severe adverse OBI toxicity (obi4c <= -0.75) MUST still cancel resting ambush
    placeMakerAmbush(store, {
      conditionId: '0xtoxic', question: 'Toxic ambush?', tokenId: 'tok-no-2', side: 'NO',
      limitPrice: 0.864, sizeUsd: 20, estProbYes: 0.033, confidence: 0.78,
      strategyArm: 'barrier-vol-quant', theme: 'btc',
      thesis: 'Valid thesis before sudden toxic sell wall appears', nowMs: now + 130_000,
    });
    const snapToxic = makeInspectReport('0xtoxic', {
      no: { bestBid: 0.86, bestAsk: 0.88, microPrice: 0.87, obi4c: -0.82 },
    });
    await sweepAndFillMakerAmbushes(store, {
      nowMs: now + 180_000,
      quoteProbe: (amb) => probeLiveAmbushQuote(amb, { inspectFn: async () => snapToxic, fetchImpl: emptyTradesFetch }),
    });
    expect(listMakerAmbushes(store, { restingOnly: true, nowMs: now + 180_000 })).toHaveLength(0);
  });

  it('appendWeatherCandidatesToSelectedMap injects top Weather/METAR signals into selectedMap while respecting open/skip/theme-cap filters', () => {
    const weatherReport: WeatherOracleScanReport = {
      generatedAtIso: '2026-12-13T06:00:00Z',
      scannedMarkets: 12,
      parsedMarkets: 8,
      signals: [
        makeWeatherSignal('0xW1', 4200),
        makeWeatherSignal('0xW2', 3900),
        makeWeatherSignal('0xW3', 3100),
        makeWeatherSignal('0xW4', 2500),
      ],
      skippedReasons: {},
    };

    const selectedMap = new Map<string, ScoutSelectedCandidate>();
    const added = appendWeatherCandidatesToSelectedMap(selectedMap, weatherReport, {
      inspectTop: 5,
      maxWeather: 3,
      openMarketIds: new Set(['0xw1']),
      restingAmbushIds: new Set<string>(),
      skipSet: new Set(['0xw3']),
      weatherThemeCapped: false,
      nowMs: now,
    });
    expect(added).toBe(2);
    expect(selectedMap.size).toBe(2);
    expect(selectedMap.get('0xW2')?.sourceKind).toBe('WEATHER_METAR');
    expect(selectedMap.get('0xW4')?.sourceKind).toBe('WEATHER_METAR');

    const cappedMap = new Map<string, ScoutSelectedCandidate>();
    expect(
      appendWeatherCandidatesToSelectedMap(cappedMap, weatherReport, {
        inspectTop: 5, maxWeather: 3, openMarketIds: new Set<string>(), skipSet: new Set<string>(),
        weatherThemeCapped: true, nowMs: now,
      }),
    ).toBe(0);
  });
});
