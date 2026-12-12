/**
 * EVERGREEN-TEST-QWEN-BATCH-RUNNER-RADAR
 *
 * Deterministic unit coverage for the zero-KV-eviction market radar companion
 * `qwen-batch-runner-radar.ts` (fetchCryptoSpotPrices + runMarketRadar).
 *
 * Every external dependency is injected or stubbed:
 *   - `fetchCryptoSpotPrices` is exercised with `vi.stubGlobal('fetch', ...)`
 *   - `runMarketRadar` takes injected `marketFetcher`, `spotFetcher`,
 *     `newsFetcher` and `resolutionFetcher` via MarketRadarOptions
 *   - the paper store lives in a temp directory
 * so these tests NEVER touch the live `data/paper-trades.db`, the Coinbase
 * API, or frozen OOS fixtures. No LLM slot is consumed (radar is zero-LLM).
 *
 * Coverage:
 *   fetchCryptoSpotPrices:
 *   - happy path: per-symbol trim/uppercase keys + numeric prices
 *   - non-ok HTTP responses omitted per symbol (graceful degradation)
 *   - non-finite / non-positive / missing amount omitted
 *   - thrown fetches (network down) omitted without failing the batch
 *   - default symbol list ['BTC','ETH','SOL'] when none passed
 *   runMarketRadar:
 *   - timestamp stamped from cfg.now; stats/openCount/maxOpenPositions passthrough
 *   - already-open markets filtered via hasOpenTradeForMarket, then sliced to maxMarkets
 *   - catalystScore ranking (news boost + price moves) + topK slice with Math.max(1, topK) floor
 *   - theme inference attached to every candidate
 *   - news gating matrix (enableNews × injected fetchers) + enriched count
 *   - injected spotFetcher passthrough; spotFetcher rejection degrades to {}
 *   - resolution settles open trades BEFORE the hasOpenTradeForMarket filter,
 *     so a market resolved in this pass becomes tradeable again in the same pass
 *
 * A throwing global `fetch` stub is installed in runMarketRadar's beforeEach:
 * every fetcher the radar could reach for is injected, so ANY unstubbed network
 * attempt fails the test loudly instead of silently hitting live endpoints.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  fetchCryptoSpotPrices,
  runMarketRadar,
} from '../qwen-batch-runner-radar';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

const NOW = new Date('2026-12-12T03:00:00Z').getTime();
const END_ISO = new Date(NOW + 10 * 86_400_000).toISOString();

function mkMarket(
  conditionId: string,
  overrides: Partial<GammaBinaryMarket> = {},
): GammaBinaryMarket {
  return {
    conditionId,
    question: `Will ${conditionId} resolve YES?`,
    description: '',
    yesPrice: 0.5,
    noPrice: 0.5,
    volume24hr: 50_000,
    liquidity: 20_000,
    endDateIso: END_ISO,
    ...overrides,
  };
}

/** Minimal ok-JSON Response stand-in for stubbed fetch. */
function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchCryptoSpotPrices (radar companion)', () => {
  it('returns trimmed uppercase symbol keys with numeric prices on the happy path', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const sym = url.match(/prices\/([A-Z]+)-USD/)?.[1] ?? '';
        return okJson({ data: { amount: sym === 'BTC' ? '95000.25' : '3000.5' } });
      }),
    );

    const spots = await fetchCryptoSpotPrices([' btc ', 'ETH']);
    expect(spots).toEqual({ BTC: 95000.25, ETH: 3000.5 });
  });

  it('defaults to BTC/ETH/SOL when no symbols are passed', async () => {
    const seenUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seenUrls.push(url);
        return okJson({ data: { amount: '100' } });
      }),
    );

    const spots = await fetchCryptoSpotPrices();
    expect(Object.keys(spots).sort()).toEqual(['BTC', 'ETH', 'SOL']);
    expect(seenUrls).toHaveLength(3);
    expect(seenUrls.every((u) => u.includes('api.coinbase.com/v2/prices/'))).toBe(true);
  });

  it('omits symbols whose HTTP response is not ok', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/BTC-USD/')
          ? ({ ok: false, status: 500 } as unknown as Response)
          : okJson({ data: { amount: '3000' } }),
      ),
    );

    const spots = await fetchCryptoSpotPrices(['BTC', 'ETH']);
    expect(spots).toEqual({ ETH: 3000 });
  });

  it('omits symbols with non-finite, non-positive, or missing amount fields', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/BTC-USD/')) return okJson({ data: { amount: 'not-a-number' } });
        if (url.includes('/ETH-USD/')) return okJson({ data: { amount: '-5' } });
        return okJson({}); // SOL: missing data.amount
      }),
    );

    const spots = await fetchCryptoSpotPrices(['BTC', 'ETH', 'SOL']);
    expect(spots).toEqual({});
  });

  it('omits symbols whose fetch throws without failing the batch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/BTC-USD/')) throw new Error('network down');
        return okJson({ data: { amount: '3000' } });
      }),
    );

    const spots = await fetchCryptoSpotPrices(['BTC', 'ETH']);
    expect(spots).toEqual({ ETH: 3000 });
  });
});

describe('runMarketRadar (radar companion)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-radar-test-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    // Offline guard: all radar fetchers are injected, so any unstubbed network
    // attempt (e.g. a regressed news gate reaching fetchMarketNewsHeadlines)
    // throws instead of silently hitting a live endpoint.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('unexpected network call in radar test');
      }),
    );
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stamps the report from cfg.now and passes through store stats, openCount and maxOpenPositions', async () => {
    store.record({
      id: 'radar-1',
      marketId: '0xexisting',
      side: 'YES',
      sizeUsd: 10,
      entryPrice: 0.5,
      strategy: 'qwen-calibration-v1',
      source: 'qwen',
      confidence: 0.7,
      createdAt: NOW,
    });

    const report = await runMarketRadar(store, {
      now: NOW,
      maxOpenPositions: 7,
      marketFetcher: async () => [],
      spotFetcher: async () => ({ BTC: 95000 }),
      resolutionFetcher: async () => null,
    });

    expect(report.timestamp).toBe(new Date(NOW).toISOString());
    expect(report.openCount).toBe(1);
    expect(report.maxOpenPositions).toBe(7);
    expect(report.stats.total).toBe(1);
    expect(report.stats.open).toBe(1);
    expect(report.scorecard.total).toBe(1);
    expect(report.candidatesFetched).toBe(0);
    expect(report.candidates).toEqual([]);
    expect(report.spotPrices).toEqual({ BTC: 95000 });
  });

  it('filters markets with an open trade then slices to maxMarkets, reporting the pre-filter fetch count', async () => {
    store.record({
      id: 'radar-dup',
      marketId: '0xalready-open',
      side: 'NO',
      sizeUsd: 10,
      entryPrice: 0.4,
      strategy: 'qwen-calibration-v1',
      source: 'qwen',
      confidence: 0.7,
      createdAt: NOW,
    });

    const report = await runMarketRadar(store, {
      now: NOW,
      maxMarkets: 2,
      marketFetcher: async () => [
        mkMarket('0xalready-open'),
        mkMarket('0xa'),
        mkMarket('0xb'),
        mkMarket('0xc'),
      ],
      spotFetcher: async () => ({}),
      resolutionFetcher: async () => null,
    });

    // candidatesFetched counts the RAW fetch (4); open-trade filter+slice happen after.
    expect(report.candidatesFetched).toBe(4);
    expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xa', '0xb']);
  });

  it('ranks candidates by catalystScore (news boost + price moves) and slices to topK', async () => {
    // quiet: no catalysts => score = log10(50_000)*0.5 ≈ 2.35
    const quiet = mkMarket('0xquiet');
    // hot: 1 headline (+2), 1h move 0.02 (+0.5), 1d move 0.03 (+0.45) => ≈ 5.30
    const hot = mkMarket('0xhot', {
      oneHourPriceChange: 0.02,
      oneDayPriceChange: 0.03,
      headlines: [{ title: 'Big move', pubDate: 'Fri, 12 Dec 2026', source: 'Reuters' }],
    });
    // mid: 1d move 0.01 => +0.15
    const mid = mkMarket('0xmid', { oneDayPriceChange: 0.01 });

    const report = await runMarketRadar(store, {
      now: NOW,
      topK: 2,
      marketFetcher: async () => [quiet, hot, mid],
      spotFetcher: async () => ({}),
      resolutionFetcher: async () => null,
    });

    expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xhot', '0xmid']);
    expect(report.candidates[0].catalystScore).toBeGreaterThan(
      report.candidates[1].catalystScore,
    );
  });

  it('keeps at least one candidate even when topK is 0 or negative (Math.max floor)', async () => {
    for (const topK of [0, -1]) {
      const report = await runMarketRadar(store, {
        now: NOW,
        topK,
        marketFetcher: async () => [mkMarket('0xonly')],
        spotFetcher: async () => ({}),
        resolutionFetcher: async () => null,
      });
      expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xonly']);
    }
  });

  it('does not filter markets that only have a shadow-mode open trade', async () => {
    store.record({
      id: 'radar-shadow',
      marketId: '0xshadow-only',
      side: 'YES',
      sizeUsd: 10,
      entryPrice: 0.5,
      strategy: 'qwen-calibration-v1',
      source: 'qwen',
      confidence: 0.7,
      createdAt: NOW,
      mode: 'shadow',
    });

    const report = await runMarketRadar(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xshadow-only')],
      spotFetcher: async () => ({}),
      resolutionFetcher: async () => null,
    });

    // hasOpenTradeForMarket only counts mode='active' rows => shadow trades
    // never block a market from re-entering the radar.
    expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xshadow-only']);
    expect(report.openCount).toBe(0);
  });

  it('attaches inferred theme to every candidate', async () => {
    const report = await runMarketRadar(store, {
      now: NOW,
      marketFetcher: async () => [
        mkMarket('0xbtc', {
          question: 'Will Bitcoin close above $100k on December 31?',
        }),
        mkMarket('0xplain', { question: 'Will it rain in Tokyo tomorrow?' }),
      ],
      spotFetcher: async () => ({}),
      resolutionFetcher: async () => null,
    });

    const byId = Object.fromEntries(report.candidates.map((c) => [c.conditionId, c.theme]));
    expect(byId['0xbtc']).toBe('btc');
    expect(byId['0xplain']).toBe('other');
  });

  it('skips news enrichment when marketFetcher is injected without newsFetcher (offline-test guard)', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('unexpected network call in radar test');
    });
    vi.stubGlobal('fetch', fetchMock);

    const report = await runMarketRadar(store, {
      now: NOW,
      enableNews: true,
      marketFetcher: async () => [mkMarket('0xno-news')],
      spotFetcher: async () => ({}),
      resolutionFetcher: async () => null,
    });
    // newsFetcher undefined + marketFetcher injected => shouldFetchNews false;
    // the throwing fetch stub above proves no live news endpoint was reached.
    expect(report.newsEnrichedCount).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips news enrichment entirely when enableNews is false, even with a newsFetcher injected', async () => {
    let newsRan = false;
    const report = await runMarketRadar(store, {
      now: NOW,
      enableNews: false,
      marketFetcher: async () => [mkMarket('0xnews-off')],
      newsFetcher: async () => {
        newsRan = true;
        return [{ title: 'x', pubDate: 'Fri, 12 Dec 2026', source: 'Reuters' }];
      },
      spotFetcher: async () => ({}),
      resolutionFetcher: async () => null,
    });
    expect(newsRan).toBe(false);
    expect(report.newsEnrichedCount).toBe(0);
  });

  it('enriches candidates via injected newsFetcher, counts only markets with headlines, and the headlines feed catalyst ranking', async () => {
    const report = await runMarketRadar(store, {
      now: NOW,
      enableNews: true,
      marketFetcher: async () => [mkMarket('0xwith-news'), mkMarket('0xwithout-news')],
      newsFetcher: async (m) =>
        m.conditionId === '0xwith-news'
          ? [{ title: 'Big move', pubDate: 'Fri, 12 Dec 2026', source: 'Reuters' }]
          : [],
      spotFetcher: async () => ({}),
      resolutionFetcher: async () => null,
    });

    expect(report.newsEnrichedCount).toBe(1);
    // Enrichment is observable, not just counted: headlines land on the
    // candidates and (via computeCatalystScore's news boost) push the enriched
    // market above the plain one in the ranking.
    const withNews = report.candidates.find((c) => c.conditionId === '0xwith-news');
    const withoutNews = report.candidates.find((c) => c.conditionId === '0xwithout-news');
    expect(withNews?.headlines).toHaveLength(1);
    expect(withoutNews?.headlines).toEqual([]);
    expect(report.candidates[0].conditionId).toBe('0xwith-news');
  });

  it('passes through the injected spotFetcher and degrades to {} when it rejects', async () => {
    const ok = await runMarketRadar(store, {
      now: NOW,
      marketFetcher: async () => [],
      spotFetcher: async () => ({ BTC: 1, ETH: 2 }),
      resolutionFetcher: async () => null,
    });
    expect(ok.spotPrices).toEqual({ BTC: 1, ETH: 2 });

    const failing = await runMarketRadar(store, {
      now: NOW,
      marketFetcher: async () => [],
      spotFetcher: async () => {
        throw new Error('spot feed down');
      },
      resolutionFetcher: async () => null,
    });
    expect(failing.spotPrices).toEqual({});
  });

  it('settles open trades before filtering, so a market resolved in this pass becomes tradeable again in the same pass', async () => {
    store.record({
      id: 'radar-res',
      marketId: '0xsettled',
      side: 'YES',
      sizeUsd: 20,
      entryPrice: 0.4,
      strategy: 'qwen-calibration-v1',
      source: 'qwen',
      confidence: 0.7,
      createdAt: NOW - 10_000,
    });

    const report = await runMarketRadar(store, {
      now: NOW,
      // 0xsettled is still in the fetched batch: resolution runs BEFORE the
      // hasOpenTradeForMarket filter, so its trade no longer blocks it.
      marketFetcher: async () => [mkMarket('0xsettled')],
      spotFetcher: async () => ({}),
      resolutionFetcher: async (cid) =>
        cid === '0xsettled' ? { outcome: 'YES', settledAt: NOW } : null,
    });

    expect(report.resolution.checked).toBe(1);
    expect(report.resolution.resolved).toBe(1);
    expect(report.resolution.stillOpen).toBe(0);
    expect(report.openCount).toBe(0);
    expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xsettled']);
  });
});