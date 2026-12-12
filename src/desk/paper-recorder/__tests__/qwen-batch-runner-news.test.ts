/**
 * EVERGREEN-TEST-QWEN-BATCH-RUNNER-NEWS
 *
 * Deterministic unit coverage for the breaking-news enrichment companion
 * `qwen-batch-runner-news.ts` (extractSearchKeywords +
 * fetchMarketNewsHeadlines + enrichMarketsWithNews).
 *
 * fetchMarketNewsHeadlines is exercised with `vi.stubGlobal('fetch', ...)` so
 * every test is offline and deterministic. The module-level news cache is
 * bypassed by giving each test a unique question (cache is keyed by extracted
 * keywords), so tests never collide with each other or with the live
 * `data/paper-trades.db`, the Google News RSS feed, or frozen OOS fixtures.
 *
 * Coverage:
 *   - extractSearchKeywords: punctuation strip, stop-word removal, length>1
 *     filter, case-insensitive dedupe, 7-keyword cap, empty/all-stop-word input
 *   - fetchMarketNewsHeadlines: empty-keyword short-circuit (no fetch), RSS
 *     <item> parsing (title/pubDate/source), CDATA + XML entity decoding,
 *     default source fallback, skip blocks without title, 4-item cap,
 *     non-ok response, throwing fetch, cache hit (single fetch for two calls),
 *     cache expiry re-fetch via injected `now`
 *   - enrichMarketsWithNews: empty input, enriched count, per-market fetcher
 *     failure isolation (headlines reset to []), concurrency cap respected,
 *     all markets visited exactly once despite parallel workers
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  extractSearchKeywords,
  fetchMarketNewsHeadlines,
  enrichMarketsWithNews,
} from '../qwen-batch-runner-news';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

const NOW = 1_700_000_000_000; // fixed clock for determinism
const CACHE_TTL_MS = 15 * 60_000;

let uid = 0;

/** Build a market with a unique question so the module news cache never collides. */
function makeMarket(overrides: Partial<GammaBinaryMarket> = {}): GammaBinaryMarket {
  uid += 1;
  return {
    conditionId: `cid-news-${uid}`,
    question: `Will unique-topic-${uid} happen by Friday?`,
    description: 'Resolves YES if it happens.',
    yesPrice: 0.5,
    noPrice: 0.5,
    volume24hr: 50_000,
    liquidity: 20_000,
    endDateIso: null,
    ...overrides,
  };
}

/** Minimal RSS document with `count` well-formed <item> blocks. */
function rssXml(count: number): string {
  const items = Array.from(
    { length: count },
    (_, i) =>
      `<item><title>Headline ${i} &amp; more</title>` +
      `<pubDate>Fri, ${i} Dec 2026 00:00:00 GMT</pubDate>` +
      `<source url="https://x.example">Source ${i}</source></item>`,
  ).join('');
  return `<?xml version="1.0"?><rss><channel>${items}</channel></rss>`;
}

function okResponse(body: string): Response {
  return { ok: true, status: 200, text: async () => body } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('extractSearchKeywords', () => {
  it('strips punctuation, removes stop words, and joins tokens with spaces', () => {
    const out = extractSearchKeywords('Will the Fed cut rates?');
    expect(out).toBe('Fed cut rates');
  });

  it('keeps $, % and digits inside tokens', () => {
    const out = extractSearchKeywords('Will BTC hit $150,000 or 50% odds in 2026?');
    expect(out).toContain('$150');
    expect(out).toContain('50%');
    expect(out).toContain('2026');
  });

  it('drops single-character tokens and stop words (case-insensitive)', () => {
    expect(extractSearchKeywords('a I win THE any of Bitcoin')).toBe('Bitcoin');
  });

  it('dedupes case-insensitively keeping first casing', () => {
    expect(extractSearchKeywords('Bitcoin bitcoin BITCOIN')).toBe('Bitcoin');
  });

  it('caps output at 7 unique keywords', () => {
    const out = extractSearchKeywords('alpha beta gamma delta epsilon zeta eta theta iota');
    expect(out.split(' ')).toHaveLength(7);
    expect(out).toBe('alpha beta gamma delta epsilon zeta eta');
  });

  it('returns empty string for empty or all-stop-word input', () => {
    expect(extractSearchKeywords('')).toBe('');
    expect(extractSearchKeywords('the a or and')).toBe('');
  });
});

describe('fetchMarketNewsHeadlines', () => {
  it('returns [] without fetching when the question yields no keywords', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const out = await fetchMarketNewsHeadlines(makeMarket({ question: 'the a or and' }), NOW);
    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parses RSS items with entity decoding and source tags', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(rssXml(2))));
    const out = await fetchMarketNewsHeadlines(makeMarket(), NOW);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({
      title: 'Headline 0 & more',
      pubDate: 'Fri, 0 Dec 2026 00:00:00 GMT',
      source: 'Source 0',
    });
  });

  it('decodes CDATA titles and falls back to "Google News" source', async () => {
    const xml =
      '<item><title><![CDATA[Big & Bold News]]></title>' +
      '<pubDate>Fri, 1 Dec 2026 00:00:00 GMT</pubDate></item>';
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(xml)));
    const out = await fetchMarketNewsHeadlines(makeMarket(), NOW);
    expect(out).toEqual([
      { title: 'Big & Bold News', pubDate: 'Fri, 1 Dec 2026 00:00:00 GMT', source: 'Google News' },
    ]);
  });

  it('skips <item> blocks without a title (guard inside the first 4 matches)', async () => {
    // Title-less block sits INSIDE the first 4 <item> matches so the
    // empty-title guard (`if (!title) continue`) is genuinely exercised:
    // 3 good + 1 title-less + 1 good → 3 headlines (skip proven, cap not hit).
    const titleless = '<item><pubDate>x</pubDate><source>S</source></item>';
    const xml = rssXml(3) + titleless + rssXml(1);
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(xml)));
    const out = await fetchMarketNewsHeadlines(makeMarket(), NOW);
    expect(out).toHaveLength(3);
    expect(out.map((h) => h.title)).toEqual([
      'Headline 0 & more',
      'Headline 1 & more',
      'Headline 2 & more',
    ]);
  });

  it('caps at 4 headlines when the feed has more items', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(rssXml(6))));
    const out = await fetchMarketNewsHeadlines(makeMarket(), NOW);
    expect(out).toHaveLength(4);
    expect(out[0].title).toBe('Headline 0 & more');
    expect(out[3].title).toBe('Headline 3 & more');
  });

  it('returns [] on non-ok HTTP response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 429 }) as unknown as Response),
    );
    expect(await fetchMarketNewsHeadlines(makeMarket(), NOW)).toEqual([]);
  });

  it('returns [] when fetch throws (network down / timeout)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    expect(await fetchMarketNewsHeadlines(makeMarket(), NOW)).toEqual([]);
  });

  it('serves a second call from cache without re-fetching', async () => {
    const fetchMock = vi.fn(async () => okResponse(rssXml(1)));
    vi.stubGlobal('fetch', fetchMock);
    const market = makeMarket();
    const first = await fetchMarketNewsHeadlines(market, NOW);
    const second = await fetchMarketNewsHeadlines(market, NOW + 1_000);
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-fetches after the 15-minute cache TTL expires', async () => {
    const fetchMock = vi.fn(async () => okResponse(rssXml(1)));
    vi.stubGlobal('fetch', fetchMock);
    const market = makeMarket();
    await fetchMarketNewsHeadlines(market, NOW);
    await fetchMarketNewsHeadlines(market, NOW + CACHE_TTL_MS); // exactly at expiry
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('requests the Google News RSS endpoint with the encoded keywords', async () => {
    const fetchMock = vi.fn(async () => okResponse(rssXml(0)));
    vi.stubGlobal('fetch', fetchMock);
    await fetchMarketNewsHeadlines(makeMarket({ question: 'Will BTC hit $150,000?' }), NOW);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('https://news.google.com/rss/search?q=');
    expect(url).toContain('when%3A3d');
    expect(url).toContain('hl=en-US');
  });
});

describe('enrichMarketsWithNews', () => {
  it('returns 0 for an empty market list without calling the fetcher', async () => {
    const fetcher = vi.fn();
    expect(await enrichMarketsWithNews([], fetcher)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('counts only markets that received headlines', async () => {
    const markets = [makeMarket(), makeMarket(), makeMarket()];
    const fetcher = vi.fn(async (m: GammaBinaryMarket) =>
      m.question.includes('unique-topic-') ? [] : [{ title: 't', pubDate: '', source: 's' }],
    );
    // Only the market whose question lacks the marker gets headlines.
    markets[1].question = 'Will a totally different topic happen?';
    const enriched = await enrichMarketsWithNews(markets, fetcher);
    expect(enriched).toBe(1);
    expect(markets[0].headlines).toEqual([]);
    expect(markets[1].headlines).toHaveLength(1);
  });

  it('isolates per-market fetcher failures (headlines reset to [])', async () => {
    const markets = [makeMarket(), makeMarket()];
    markets[0].question = 'Will a failing topic happen?';
    const fetcher = vi.fn(async (m: GammaBinaryMarket) => {
      if (m.question.includes('failing')) throw new Error('boom');
      return [{ title: 'ok', pubDate: '', source: 's' }];
    });
    const enriched = await enrichMarketsWithNews(markets, fetcher);
    expect(enriched).toBe(1);
    expect(markets[0].headlines).toEqual([]);
    expect(markets[1].headlines).toHaveLength(1);
  });

  it('visits every market exactly once even with parallel workers', async () => {
    const markets = Array.from({ length: 10 }, () => makeMarket());
    const seen = new Set<string>();
    const fetcher = vi.fn(async (m: GammaBinaryMarket) => {
      expect(seen.has(m.conditionId)).toBe(false);
      seen.add(m.conditionId);
      return [{ title: 't', pubDate: '', source: 's' }];
    });
    const enriched = await enrichMarketsWithNews(markets, fetcher, 4);
    expect(enriched).toBe(10);
    expect(seen.size).toBe(10);
    expect(fetcher).toHaveBeenCalledTimes(10);
  });

  it('caps concurrent workers at min(concurrency, markets.length)', async () => {
    const markets = Array.from({ length: 8 }, () => makeMarket());
    let inFlight = 0;
    let maxInFlight = 0;
    const fetcher = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return [{ title: 't', pubDate: '', source: 's' }];
    });
    await enrichMarketsWithNews(markets, fetcher, 3);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(0);
  });
});