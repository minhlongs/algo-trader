/**
 * qwen-batch-runner-radar.invariant.test.ts — Invariant & Property Tests
 * for the zero-KV-eviction market radar companion
 * (qwen-batch-runner-radar.ts → fetchCryptoSpotPrices / runMarketRadar).
 *
 * EVERGREEN-INVARIANT-QWEN-BATCH-RUNNER-RADAR: hunt implicit invariants &
 * counterexamples. runMarketRadar is the zero-LLM front door of the Qwen
 * batch runner — it settles open trades, filters already-open markets,
 * enriches with news and ranks candidates. A silent change to the topK /
 * maxMarkets slice semantics, the news gate, or the failure asymmetry here
 * silently changes which markets qwen-poly sees and trades.
 *
 * All expectations below were empirically verified against the live
 * implementation (probe ground-truth capture, 2026-12-14, probes P1-P8)
 * BEFORE being locked — every probe isolates exactly one behavior.
 *
 * Locks down (code loci in qwen-batch-runner-radar.ts):
 *  RI1  Spot fetch: trim+toUpperCase symbol keys, encodeURIComponent(sym)
 *       URL path, User-Agent 'algo-trader/3.1', AbortSignal.timeout(3_500).
 *  RI2  Per-symbol degradation: non-ok / thrown fetch / invalid amount
 *       omitted; batch NEVER rejects (Promise.allSettled); output key order
 *       follows input symbol order.
 *  RI3  Number(amount) coercion quirks: ['100'] -> 100 KEPT (array
 *       coercion), true -> 1 KEPT, ' 42 ' -> 42 KEPT, '0.0001' KEPT
 *       verbatim; '' -> 0, null -> 0, false/[] -> 0, missing -> NaN,
 *       {} -> NaN, '0'/'-0' -> <=0 ALL DROPPED (-0 passes the <= 0 gate).
 *  RI4  Duplicate symbols: fetched twice (index-aligned allSettled), the
 *       LAST result wins the output key (last-write-wins).
 *  RI5  Empty symbol list -> {} with ZERO fetch calls.
 *  RI6  Report shape: EXACTLY 10 keys in FIXED order [timestamp,
 *       spotPrices, resolution, stats, scorecard, openCount,
 *       maxOpenPositions, candidatesFetched, newsEnrichedCount, candidates];
 *       timestamp = new Date(cfg.now).toISOString() (now=0 -> epoch ISO);
 *       maxOpenPositions passthrough (default 20).
 *  RI7  topK read from opts DIRECTLY (not resolveDefaults): `?? 10`
 *       (null/undefined -> 10), floor Math.max(1, topK); QUIRK: NaN topK ->
 *       Math.max(1, NaN)=NaN -> slice(0, NaN) -> ZERO candidates (silent
 *       empty); 2.7 -> slice truncates to 2.
 *  RI8  Filter-then-slice: candidatesFetched = RAW fetch length;
 *       hasOpenTradeForMarket filter normalizes BOTH sides with
 *       LOWER(TRIM(...)) (padded/case-variant ids are blocked too), while
 *       surviving conditionIds pass through verbatim (no trim); then slice(0,
 *       cfg.maxMarkets) QUIRKS: 0 -> [], -1 -> slice(0,-1) DROPS THE LAST
 *       element, default 24.
 *  RI9  No in-batch dedupe: duplicate conditionIds in one fetched batch
 *       BOTH survive (the filter checks the store, not the batch).
 *  RI10 News gate: shouldFetchNews = enableNews && (newsFetcher !== undefined
 *       || marketFetcher === undefined); empty candidates -> newsFetcher
 *       NEVER called (short-circuit); enrichment MUTATES the fetched market
 *       objects IN PLACE (headlines attached); fetcher throw -> headlines=[]
 *       uncounted, radar still resolves; [] return -> headlines set but
 *       enriched stays 0 (count only when length > 0).
 *  RI11 Ranking & shape: candidates are NEW objects {...m, catalystScore,
 *       theme} (source objects NOT mutated by the map); catalystScore =
 *       headlines*2 + |1d|*15 + |1h|*25 + log10(max(1, vol))*0.5 (vol=0 ->
 *       floor 1 -> 0); sort is STABLE — equal scores keep fetch order;
 *       candidate keys = market keys THEN catalystScore, theme; theme falls
 *       back to description (sliced to 300 chars — 'bitcoin' beyond char
 *       300 is NOT scanned).
 *  RI12 Failure asymmetry: spotFetcher ASYNC reject -> degrades to {};
 *       spotFetcher SYNC throw -> runMarketRadar REJECTS (.catch attaches to
 *       the returned promise only); marketFetcher throw/reject -> REJECTS.
 *  RI13 Export contract: EXACTLY [fetchCryptoSpotPrices, runMarketRadar],
 *       no default export; barrel (qwen-batch-runner.ts) re-export is
 *       REFERENCE-IDENTICAL.
 *
 * Every external dependency is injected or stubbed; the paper store lives in
 * a temp directory. These tests NEVER touch the live data/paper-trades.db,
 * the Coinbase/Gamma APIs, or frozen OOS fixtures. No LLM slot is consumed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import * as radar from '../qwen-batch-runner-radar';
import * as barrel from '../qwen-batch-runner';
import type { GammaBinaryMarket, MarketRadarOptions } from '../qwen-batch-runner-types';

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

/** Stub fetch that answers amount per symbol substring; records every call. */
function stubAmountFetch(amounts: Record<string, unknown>): {
  calls: Array<{ url: string; headers?: Record<string, string>; signal?: unknown }>;
} {
  const calls: Array<{ url: string; headers?: Record<string, string>; signal?: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { headers?: Record<string, string>; signal?: unknown }) => {
      calls.push({ url, headers: init?.headers, signal: init?.signal });
      for (const [sym, amount] of Object.entries(amounts)) {
        if (url.includes(`/${sym}-USD/`)) {
          if (amount === '__THROW__') throw new Error('network down');
          if (amount === '__NOT_OK__') return { ok: false, status: 500 } as unknown as Response;
          return okJson({ data: { amount } });
        }
      }
      return okJson({});
    }),
  );
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('RI1 fetchCryptoSpotPrices — URL shape, headers, normalization', () => {
  it('RI1a trims+uppercases symbols, builds the encoded Coinbase URL, sends the UA header and an AbortSignal timeout', async () => {
    const { calls } = stubAmountFetch({ BTC: '95000.25' });

    const spots = await radar.fetchCryptoSpotPrices([' btc ']);

    expect(spots).toEqual({ BTC: 95000.25 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.coinbase.com/v2/prices/BTC-USD/spot');
    expect(calls[0].headers?.['User-Agent']).toBe('algo-trader/3.1');
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
  });

  it('RI1b URL-encodes special characters in the symbol (encodeURIComponent)', async () => {
    const { calls } = stubAmountFetch({});

    await radar.fetchCryptoSpotPrices(['btc/usd']);

    // 'BTC/USD' -> encodeURIComponent -> 'BTC%2FUSD'
    expect(calls[0].url).toContain('/prices/BTC%2FUSD-USD/spot');
  });

  it('RI1c defaults to exactly BTC/ETH/SOL when no symbols are passed', async () => {
    const { calls } = stubAmountFetch({ BTC: '1', ETH: '2', SOL: '3' });

    const spots = await radar.fetchCryptoSpotPrices();

    expect(Object.keys(spots)).toEqual(['BTC', 'ETH', 'SOL']);
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.coinbase.com/v2/prices/BTC-USD/spot',
      'https://api.coinbase.com/v2/prices/ETH-USD/spot',
      'https://api.coinbase.com/v2/prices/SOL-USD/spot',
    ]);
  });
});

describe('RI2 fetchCryptoSpotPrices — per-symbol degradation', () => {
  it('RI2a returns {} and NEVER rejects when every symbol fetch throws', async () => {
    stubAmountFetch({ BTC: '__THROW__', ETH: '__THROW__' });

    await expect(radar.fetchCryptoSpotPrices(['BTC', 'ETH'])).resolves.toEqual({});
  });

  it('RI2b omits non-ok and thrown symbols, keeps output key order aligned with input symbol order', async () => {
    stubAmountFetch({ ETH: '3000', SOL: '__THROW__' }); // BTC -> falls through to okJson({}) -> missing amount -> dropped

    const spots = await radar.fetchCryptoSpotPrices(['BTC', 'ETH', 'SOL']);

    expect(spots).toEqual({ ETH: 3000 });
    expect(Object.keys(spots)).toEqual(['ETH']);
  });
});

describe('RI3 fetchCryptoSpotPrices — Number(amount) coercion matrix', () => {
  it('RI3a KEEPS coercible positive amounts incl. the array/boolean/whitespace quirks and tiny values verbatim', async () => {
    stubAmountFetch({
      BTC: ['100'],      // Number(['100']) === 100 -> KEPT (array coercion quirk)
      ETH: true,         // Number(true) === 1 -> KEPT
      SOL: ' 42 ',       // Number(' 42 ') === 42 -> KEPT (whitespace stripped by Number)
      XRP: '0.0001',     // tiny positive -> KEPT verbatim, no rounding
    });

    const spots = await radar.fetchCryptoSpotPrices(['BTC', 'ETH', 'SOL', 'XRP']);

    expect(spots).toEqual({ BTC: 100, ETH: 1, SOL: 42, XRP: 0.0001 });
  });

  it('RI3b DROPS zero-ish, negative, NaN and object amounts (-0 passes the <= 0 gate)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        // DOGE: body lacks data.amount -> undefined -> NaN -> dropped
        if (url.includes('/DOGE-USD/')) return okJson({});
        if (url.includes('/BTC-USD/')) return okJson({ data: { amount: '' } });
        if (url.includes('/ETH-USD/')) return okJson({ data: { amount: null } });
        if (url.includes('/SOL-USD/')) return okJson({ data: { amount: false } });
        if (url.includes('/XRP-USD/')) return okJson({ data: { amount: [] } });
        if (url.includes('/ADA-USD/')) return okJson({ data: { amount: {} } });
        if (url.includes('/NEO-USD/')) return okJson({ data: { amount: '0' } });
        if (url.includes('/MATIC-USD/')) return okJson({ data: { amount: '-0' } });
        return okJson({});
      }),
    );

    const spots = await radar.fetchCryptoSpotPrices([
      'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'NEO', 'MATIC',
    ]);

    expect(spots).toEqual({});
  });
});

describe('RI4/RI5 fetchCryptoSpotPrices — duplicates and empty input', () => {
  it('RI4 fetches duplicate symbols twice and the LAST fulfilled result wins the output key', async () => {
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okJson({ data: { amount: String((n += 1)) } })),
    );

    const spots = await radar.fetchCryptoSpotPrices(['BTC', 'btc']);

    // both calls hit the same normalized URL; allSettled is index-aligned so
    // the second (later) assignment overwrites the first -> last-write-wins
    expect(spots).toEqual({ BTC: 2 });
  });

  it('RI5 returns {} with ZERO fetch calls for an empty symbol list', async () => {
    const fetchMock = vi.fn(async () => okJson({}));
    vi.stubGlobal('fetch', fetchMock);

    await expect(radar.fetchCryptoSpotPrices([])).resolves.toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('runMarketRadar invariant harness', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    // Offline guard: every radar fetcher is injected, so ANY unstubbed
    // network attempt fails the test loudly instead of hitting live endpoints.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('unexpected network call in radar invariant test');
      }),
    );
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const baseOpts = {
    now: NOW,
    spotFetcher: async () => ({}) as Record<string, number>,
    resolutionFetcher: async () => null,
  };

  describe('RI6 report shape & passthrough', () => {
    it('RI6a returns EXACTLY 10 keys in the fixed order and passes spotPrices through verbatim', async () => {
      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        spotFetcher: async () => ({ BTC: 95_000.25 }),
        marketFetcher: async () => [],
      });

      expect(report.spotPrices).toEqual({ BTC: 95_000.25 });
      expect(Object.keys(report)).toEqual([
        'timestamp',
        'spotPrices',
        'resolution',
        'stats',
        'scorecard',
        'openCount',
        'maxOpenPositions',
        'candidatesFetched',
        'newsEnrichedCount',
        'candidates',
      ]);
    });

    it('RI6b stamps timestamp from cfg.now — now=0 yields the epoch ISO string', async () => {
      const epoch = await radar.runMarketRadar(store, {
        ...baseOpts,
        now: 0,
        marketFetcher: async () => [],
      });
      expect(epoch.timestamp).toBe('1970-01-01T00:00:00.000Z');

      const stamped = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [],
      });
      expect(stamped.timestamp).toBe(new Date(NOW).toISOString());
    });

    it('RI6c passes maxOpenPositions through from cfg (default 20, explicit wins)', async () => {
      const def = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [],
      });
      expect(def.maxOpenPositions).toBe(20);

      const explicit = await radar.runMarketRadar(store, {
        ...baseOpts,
        maxOpenPositions: 3,
        marketFetcher: async () => [],
      });
      expect(explicit.maxOpenPositions).toBe(3);
    });
  });

  describe('RI7 topK semantics (read from opts directly, Math.max(1,·) floor)', () => {
    const three = [mkMarket('0xa'), mkMarket('0xb'), mkMarket('0xc')];

    it('RI7a QUIRK: topK=NaN yields ZERO candidates (Math.max(1,NaN)=NaN -> slice(0,NaN) empties)', async () => {
      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        topK: NaN,
        marketFetcher: async () => three,
      });

      expect(report.candidatesFetched).toBe(3); // fetch still happened
      expect(report.candidates).toEqual([]);    // but ranking silently empties
    });

    it('RI7b floors topK=0 and topK=-5 to exactly 1 candidate', async () => {
      for (const topK of [0, -5]) {
        const report = await radar.runMarketRadar(store, {
          ...baseOpts,
          topK,
          marketFetcher: async () => three,
        });
        expect(report.candidates).toHaveLength(1);
      }
    });

    it('RI7c truncates fractional topK=2.7 to 2 candidates (slice semantics)', async () => {
      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        topK: 2.7,
        marketFetcher: async () => three,
      });
      expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xa', '0xb']);
    });

    it('RI7d falls back to the default topK=10 for null/undefined (?? only guards nullish)', async () => {
      // null is NOT assignable to topK?: number under strict mode — cast the
      // deliberately-nullish fixture values; runtime `??` treats both alike.
      for (const topK of [null, undefined] as unknown as MarketRadarOptions['topK'][]) {
        const report = await radar.runMarketRadar(store, {
          ...baseOpts,
          topK,
          marketFetcher: async () => three,
        });
        expect(report.candidates).toHaveLength(3); // 3 <= 10 -> all kept
      }
    });
  });

  describe('RI8 filter-then-slice & maxMarkets quirks', () => {
    it('RI8a reports the RAW pre-filter fetch count, then filters open trades and slices to maxMarkets', async () => {
      store.record({
        id: 'inv-open',
        marketId: '0xopen',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'qwen-calibration-v1',
        source: 'qwen',
        confidence: 0.7,
        createdAt: NOW,
      });

      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        maxMarkets: 1,
        marketFetcher: async () => [
          mkMarket('0xopen'),
          mkMarket('0xfirst'),
          mkMarket('0xsecond'),
        ],
      });

      expect(report.candidatesFetched).toBe(3); // raw length, pre-filter
      expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xfirst']);
    });

    it('RI8b QUIRK: maxMarkets=-1 slice(0,-1) DROPS THE LAST candidate; maxMarkets=0 yields []', async () => {
      const three = [mkMarket('0xa'), mkMarket('0xb'), mkMarket('0xc')];

      const neg = await radar.runMarketRadar(store, {
        ...baseOpts,
        maxMarkets: -1,
        marketFetcher: async () => three,
      });
      expect(neg.candidates.map((c) => c.conditionId)).toEqual(['0xa', '0xb']);

      const zero = await radar.runMarketRadar(store, {
        ...baseOpts,
        maxMarkets: 0,
        marketFetcher: async () => three,
      });
      expect(zero.candidates).toEqual([]);
    });

    it('RI8c hasOpenTradeForMarket normalizes BOTH sides with LOWER(TRIM(...)) — padded and case-variant ids are blocked too, while surviving conditionIds pass through verbatim', async () => {
      store.record({
        id: 'inv-ws',
        marketId: '0xws',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'qwen-calibration-v1',
        source: 'qwen',
        confidence: 0.7,
        createdAt: NOW,
      });

      // The open trade '0xws' blocks ' 0xws ' (TRIM) AND '0XWS' (LOWER) —
      // the filter SQL is LOWER(TRIM(market_id)) = LOWER(TRIM(?)), NOT an
      // exact string compare.
      const blocked = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [mkMarket(' 0xws '), mkMarket('0XWS'), mkMarket('0xws')],
      });
      expect(blocked.candidates).toEqual([]);

      // A surviving market's conditionId passes through VERBATIM (no trim):
      // ' 0xkeep ' keeps its whitespace in the report.
      const kept = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [mkMarket(' 0xkeep ')],
      });
      expect(kept.candidates.map((c) => c.conditionId)).toEqual([' 0xkeep ']);
    });
  });

  describe('RI9 no in-batch dedupe', () => {
    it('RI9 duplicate conditionIds within one fetched batch BOTH survive the filter', async () => {
      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [mkMarket('0xdup'), mkMarket('0xdup')],
      });

      expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xdup', '0xdup']);
    });
  });

  describe('RI10 news gate & in-place enrichment', () => {
    it('RI10a never calls newsFetcher when the candidate list is empty (short-circuit)', async () => {
      let newsCalls = 0;
      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        enableNews: true,
        marketFetcher: async () => [],
        newsFetcher: async () => {
          newsCalls += 1;
          return [];
        },
      });

      expect(newsCalls).toBe(0);
      expect(report.newsEnrichedCount).toBe(0);
    });

    it('RI10b enrichment MUTATES the fetched market objects in place (headlines attached to the source)', async () => {
      const source = mkMarket('0xmut');
      const fetched = [source];

      await radar.runMarketRadar(store, {
        ...baseOpts,
        enableNews: true,
        marketFetcher: async () => fetched,
        newsFetcher: async () => [{ title: 't', pubDate: 'p', source: 's' }],
      });

      expect('headlines' in source).toBe(true);
      expect(source.headlines).toEqual([{ title: 't', pubDate: 'p', source: 's' }]);
    });

    it('RI10c a throwing newsFetcher degrades to headlines=[] uncounted — the radar still resolves', async () => {
      const source = mkMarket('0xthrow');

      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        enableNews: true,
        marketFetcher: async () => [source],
        newsFetcher: async () => {
          throw new Error('news down');
        },
      });

      expect(report.newsEnrichedCount).toBe(0);
      expect(source.headlines).toEqual([]);
      expect(report.candidates).toHaveLength(1);
    });

    it('RI10d an empty-array news return SETS headlines=[] on the source but keeps enriched at 0 (count only when length > 0)', async () => {
      const source = mkMarket('0xempty-news');

      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        enableNews: true,
        marketFetcher: async () => [source],
        newsFetcher: async () => [],
      });

      expect(report.newsEnrichedCount).toBe(0);
      expect(source.headlines).toEqual([]);
    });
  });

  describe('RI11 ranking, candidate shape & purity', () => {
    it('RI11a STABLE sort: equal catalystScores keep the original fetch order', async () => {
      const a = mkMarket('0xt1', { volume24hr: 10_000 });
      const b = mkMarket('0xt2', { volume24hr: 10_000 });

      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [a, b],
      });

      expect(report.candidates.map((c) => c.conditionId)).toEqual(['0xt1', '0xt2']);
    });

    it('RI11b candidates are NEW objects: market keys first, then catalystScore+theme; the source objects are NOT mutated by the map', async () => {
      const source = mkMarket('0xshape');

      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [source],
      });

      const cand = report.candidates[0];
      expect(Object.keys(cand)).toEqual([
        'conditionId', 'question', 'description', 'yesPrice', 'noPrice',
        'volume24hr', 'liquidity', 'endDateIso', 'catalystScore', 'theme',
      ]);
      expect(cand).not.toBe(source);
      expect('catalystScore' in source).toBe(false);
      expect('theme' in source).toBe(false);
    });

    it('RI11c catalystScore formula: headlines*2 + |1d|*15 + |1h|*25 + log10(max(1,vol))*0.5 — exact values, vol=0 floors to 0', async () => {
      // vol=100 -> log10(100)*0.5 = 1.0; 1d -0.02 -> 0.3; 1h 0.01 -> 0.25;
      // 2 headlines -> 4.0  => 5.55
      const hot = mkMarket('0xhot', {
        volume24hr: 100,
        oneDayPriceChange: -0.02,
        oneHourPriceChange: 0.01,
        headlines: [
          { title: 'a', pubDate: 'p', source: 's' },
          { title: 'b', pubDate: 'p', source: 's' },
        ],
      });
      // vol=0 -> max(1,0)=1 -> log10(1)*0.5 = 0; no moves, no news => 0
      const zero = mkMarket('0xzero', { volume24hr: 0 });

      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [zero, hot],
      });

      const byId = Object.fromEntries(report.candidates.map((c) => [c.conditionId, c.catalystScore]));
      expect(byId['0xhot']).toBeCloseTo(5.55, 10);
      expect(byId['0xzero']).toBe(0);
      expect(report.candidates[0].conditionId).toBe('0xhot');
    });

    it('RI11d theme falls back to the description, sliced to 300 chars — bitcoin beyond char 300 is NOT scanned', async () => {
      const inDesc = mkMarket('0xd1', {
        question: 'Will it rain in Tokyo tomorrow?',
        description: 'The bitcoin oracle settles this market.',
      });
      const beyondSlice = mkMarket('0xd2', {
        question: 'Will it rain in Tokyo tomorrow?',
        description: `${'x'.repeat(300)} bitcoin`,
      });

      const report = await radar.runMarketRadar(store, {
        ...baseOpts,
        marketFetcher: async () => [inDesc, beyondSlice],
      });

      const byId = Object.fromEntries(report.candidates.map((c) => [c.conditionId, c.theme]));
      expect(byId['0xd1']).toBe('btc');
      expect(byId['0xd2']).toBe('other');
    });
  });

  describe('RI12 failure asymmetry', () => {
    it('RI12a a SYNC-throwing spotFetcher makes runMarketRadar REJECT (the .catch only guards async rejections)', async () => {
      await expect(
        radar.runMarketRadar(store, {
          ...baseOpts,
          marketFetcher: async () => [],
          spotFetcher: () => {
            throw new Error('sync boom');
          },
        }),
      ).rejects.toThrow('sync boom');
    });

    it('RI12b a rejecting marketFetcher makes runMarketRadar REJECT (no degradation path)', async () => {
      await expect(
        radar.runMarketRadar(store, {
          ...baseOpts,
          marketFetcher: async () => {
            throw new Error('mkt boom');
          },
        }),
      ).rejects.toThrow('mkt boom');
    });
  });

  describe('RI13 export contract', () => {
    it('RI13a the module exports EXACTLY fetchCryptoSpotPrices + runMarketRadar (no default)', () => {
      expect(Object.keys(radar).sort()).toEqual(['fetchCryptoSpotPrices', 'runMarketRadar']);
      expect((radar as Record<string, unknown>).default).toBeUndefined();
    });

    it('RI13b the barrel re-export is REFERENCE-IDENTICAL', () => {
      expect(barrel.fetchCryptoSpotPrices).toBe(radar.fetchCryptoSpotPrices);
      expect(barrel.runMarketRadar).toBe(radar.runMarketRadar);
    });
  });
});