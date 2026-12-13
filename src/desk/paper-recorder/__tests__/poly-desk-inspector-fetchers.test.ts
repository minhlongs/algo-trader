/**
 * Deterministic unit coverage for poly-desk-inspector-fetchers.ts.
 *
 * All network access is stubbed via `vi.stubGlobal('fetch', ...)` or the
 * injectable `rssFetcher` — zero live HTTP, zero paper-DB mutation, fully
 * deterministic. Covers: URL construction, non-ok/network-failure fallbacks,
 * tape condition-id filtering, Gamma array edge cases, and the news digest
 * parser (CDATA/entity decoding, dedup, maxItems cap, query time-window).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  defaultClobMarketFetcher,
  defaultGammaDescFetcher,
  defaultClobBookFetcher,
  defaultTapeFetcher,
  fetchCleanNewsDigest,
} from '../poly-desk-inspector-fetchers';

/** Stub global fetch; records the URL it was called with. */
function stubFetch(body: unknown, ok = true): { urls: string[] } {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(String(url));
    return { ok, json: async () => body, text: async () => String(body) };
  });
  return { urls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('defaultClobMarketFetcher', () => {
  it('GETs the encoded condition id and returns parsed ClobMarketMeta', async () => {
    const meta = { condition_id: '0xabc', question: 'Will BTC close above 100k?', closed: true };
    const { urls } = stubFetch(meta);
    const res = await defaultClobMarketFetcher('0xabc');
    expect(res).toEqual(meta);
    expect(urls[0]).toBe('https://clob.polymarket.com/markets/0xabc');
  });

  it('URL-encodes condition ids containing slashes and query chars', async () => {
    const { urls } = stubFetch({});
    await defaultClobMarketFetcher('0x a/b?c');
    expect(urls[0]).toBe('https://clob.polymarket.com/markets/0x%20a%2Fb%3Fc');
  });

  it('returns null on non-ok response', async () => {
    stubFetch({ error: 'not found' }, false);
    expect(await defaultClobMarketFetcher('0xabc')).toBeNull();
  });

  it('returns null on network throw and never propagates', async () => {
    vi.stubGlobal('fetch', async () => { throw new Error('network down'); });
    expect(await defaultClobMarketFetcher('0xabc')).toBeNull();
  });
});

describe('defaultGammaDescFetcher', () => {
  it('queries gamma-api with condition_ids and extracts question/description/endDate', async () => {
    const { urls } = stubFetch([
      { question: 'Fed cut in March?', description: 'Resolves on FOMC statement.', endDate: '2026-03-20' },
    ]);
    const res = await defaultGammaDescFetcher('0xabc');
    expect(res).toEqual({
      question: 'Fed cut in March?',
      description: 'Resolves on FOMC statement.',
      endDate: '2026-03-20',
    });
    expect(urls[0]).toBe('https://gamma-api.polymarket.com/markets?condition_ids=0xabc');
  });

  it('returns null when the array is empty', async () => {
    stubFetch([]);
    expect(await defaultGammaDescFetcher('0xabc')).toBeNull();
  });

  it('returns null when the body is not an array', async () => {
    stubFetch({ error: 'bad shape' });
    expect(await defaultGammaDescFetcher('0xabc')).toBeNull();
  });

  it('coerces non-string fields to undefined instead of leaking wrong types', async () => {
    stubFetch([{ question: 42, description: null, endDate: '2026-01-01' }]);
    const res = await defaultGammaDescFetcher('0xabc');
    // toStrictEqual: keys must be present-with-undefined, not omitted
    expect(res).toStrictEqual({ question: undefined, description: undefined, endDate: '2026-01-01' });
  });

  it('returns null on non-ok response and network throw', async () => {
    stubFetch({}, false);
    expect(await defaultGammaDescFetcher('0xabc')).toBeNull();
    vi.stubGlobal('fetch', async () => { throw new Error('timeout'); });
    expect(await defaultGammaDescFetcher('0xabc')).toBeNull();
  });
});

describe('defaultClobBookFetcher', () => {
  it('GETs /book?token_id=... and returns raw bids/asks', async () => {
    const book = { bids: [{ price: '0.19', size: '25' }], asks: [{ price: '0.21', size: '50' }] };
    const { urls } = stubFetch(book);
    const res = await defaultClobBookFetcher('tok/1');
    expect(res).toEqual(book);
    expect(urls[0]).toBe('https://clob.polymarket.com/book?token_id=tok%2F1');
  });

  it('returns null on non-ok response and network throw', async () => {
    stubFetch({}, false);
    expect(await defaultClobBookFetcher('tok1')).toBeNull();
    vi.stubGlobal('fetch', async () => { throw new Error('network down'); });
    expect(await defaultClobBookFetcher('tok1')).toBeNull();
  });
});

describe('defaultTapeFetcher', () => {
  it('GETs data-api v2 trades with limit=40 and returns the list', async () => {
    const trades = [{ condition_id: '0xabc', side: 'BUY', price: '0.55' }];
    const { urls } = stubFetch(trades);
    const res = await defaultTapeFetcher('0xabc');
    expect(res).toEqual(trades);
    expect(urls[0]).toBe('https://data-api.polymarket.com/v2/trades?condition=0xabc&limit=40');
  });

  it('unwraps the { data: [...] } envelope shape', async () => {
    const trades = [{ condition_id: '0xabc', size: '10' }];
    stubFetch({ data: trades });
    expect(await defaultTapeFetcher('0xabc')).toEqual(trades);
  });

  it('returns [] when neither array nor data array is present', async () => {
    stubFetch({ error: 'nope' });
    expect(await defaultTapeFetcher('0xabc')).toEqual([]);
  });

  it('filters out trades whose condition_id mismatches (case/space-insensitive)', async () => {
    stubFetch([
      { condition_id: '0xABC', side: 'BUY' },   // matches after trim+lowercase
      { condition_id: ' 0xabc ', side: 'BUY' }, // matches after trim+lowercase
      { condition_id: '0xother', side: 'SELL' },// dropped
      { side: 'BUY' },                          // no condition_id -> kept
    ]);
    const res = await defaultTapeFetcher(' 0XaBc ');
    expect(res).toHaveLength(3);
    expect(res.map((t) => t.side)).toEqual(['BUY', 'BUY', 'BUY']);
  });

  it('returns [] on non-ok response and network throw', async () => {
    stubFetch([], false);
    expect(await defaultTapeFetcher('0xabc')).toEqual([]);
    vi.stubGlobal('fetch', async () => { throw new Error('network down'); });
    expect(await defaultTapeFetcher('0xabc')).toEqual([]);
  });
});

describe('fetchCleanNewsDigest', () => {
  /** Build a minimal Google News RSS XML body from item entries. */
  function rss(items: Array<{ title: string; pubDate?: string; source?: string }>): string {
    const blocks = items.map((it) => {
      const src = it.source ? `<source>${it.source}</source>` : '';
      const pub = it.pubDate ? `<pubDate>${it.pubDate}</pubDate>` : '';
      return `<item><title>${it.title}</title>${pub}${src}</item>`;
    });
    return `<?xml version="1.0"?><rss><channel>${blocks.join('')}</channel></rss>`;
  }

  it('returns [] for empty or whitespace-only query without fetching', async () => {
    const fetcher = vi.fn(async () => rss([]));
    expect(await fetchCleanNewsDigest('', { rssFetcher: fetcher })).toEqual([]);
    expect(await fetchCleanNewsDigest('   ', { rssFetcher: fetcher })).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('parses title/pubDate/source and decodes CDATA + XML entities', async () => {
    const xml = rss([
      {
        title: '<![CDATA[Fed cuts rates &amp; holds <b>outlook</b>]]>',
        pubDate: 'Fri, 11 Dec 2026 12:00:00 GMT',
        source: 'Reuters',
      },
    ]);
    const res = await fetchCleanNewsDigest('fed', { rssFetcher: async () => xml });
    expect(res).toEqual([
      { title: 'Fed cuts rates & holds <b>outlook</b>', pubDate: 'Fri, 11 Dec 2026 12:00:00 GMT', source: 'Reuters' },
    ]);
  });

  it('decodes &quot; and &#39;/&apos; in titles', async () => {
    const xml = rss([{ title: '&quot;AI&quot; says &#39;no&apos; &apos;more&apos;' }]);
    const res = await fetchCleanNewsDigest('ai', { rssFetcher: async () => xml });
    expect(res[0].title).toBe('"AI" says \'no\' \'more\'');
  });

  it('skips items with empty or missing titles', async () => {
    const xml =
      '<item><title></title><pubDate>x</pubDate></item>' +
      '<item><pubDate>x</pubDate></item>' +
      '<item><title>Real headline</title></item>';
    const res = await fetchCleanNewsDigest('q', { rssFetcher: async () => xml });
    expect(res).toEqual([{ title: 'Real headline', pubDate: '', source: 'Google News' }]);
  });

  it('deduplicates case-insensitively by title', async () => {
    const xml = rss([
      { title: 'BTC breaks $100k' },
      { title: 'btc breaks $100K' }, // dupe -> dropped
      { title: 'ETH rallies' },
    ]);
    const res = await fetchCleanNewsDigest('crypto', { rssFetcher: async () => xml });
    expect(res.map((h) => h.title)).toEqual(['BTC breaks $100k', 'ETH rallies']);
  });

  it('respects maxItems cap (clamped to [1, 20])', async () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ title: `Headline ${i}` }));
    const xml = rss(items);
    const capped = await fetchCleanNewsDigest('q', { maxItems: 3, rssFetcher: async () => xml });
    expect(capped).toHaveLength(3);
    expect(capped[0].title).toBe('Headline 0');
    // maxItems below 1 clamps to 1; above 20 clamps to 20
    expect(await fetchCleanNewsDigest('q', { maxItems: 0, rssFetcher: async () => xml })).toHaveLength(1);
    expect(await fetchCleanNewsDigest('q', { maxItems: 99, rssFetcher: async () => xml })).toHaveLength(20);
  });

  it('defaults to 8 items when maxItems is omitted', async () => {
    const xml = rss(Array.from({ length: 12 }, (_, i) => ({ title: `H${i}` })));
    expect(await fetchCleanNewsDigest('q', { rssFetcher: async () => xml })).toHaveLength(8);
  });

  it('appends "when:3d" to the query and URL-encodes it', async () => {
    const fetcher = vi.fn(async () => rss([]));
    await fetchCleanNewsDigest('fed rate cut', { rssFetcher: fetcher });
    const url = fetcher.mock.calls[0][0];
    expect(url).toContain('q=fed%20rate%20cut%20when%3A3d');
    expect(url.startsWith('https://news.google.com/rss/search?')).toBe(true);
  });

  it('preserves an explicit when:Nx window instead of appending when:3d', async () => {
    const fetcher = vi.fn(async () => rss([]));
    await fetchCleanNewsDigest('oil when:7d', { rssFetcher: fetcher });
    const url = fetcher.mock.calls[0][0];
    expect(url).toContain('q=oil%20when%3A7d');
    expect(url).not.toContain('when%3A3d');
  });

  it('returns [] when the fetcher yields null (network failure)', async () => {
    expect(await fetchCleanNewsDigest('q', { rssFetcher: async () => null })).toEqual([]);
  });

  it('returns [] for XML with no <item> blocks', async () => {
    const xml = '<?xml version="1.0"?><rss><channel></channel></rss>';
    expect(await fetchCleanNewsDigest('q', { rssFetcher: async () => xml })).toEqual([]);
  });

  it('default rssFetcher parses real fetch text() responses', async () => {
    const xml = rss([{ title: 'Default fetcher headline', source: 'AP' }]);
    stubFetch(xml);
    const res = await fetchCleanNewsDigest('q');
    expect(res).toEqual([{ title: 'Default fetcher headline', pubDate: '', source: 'AP' }]);
  });

  it('default rssFetcher returns [] on non-ok response and network throw', async () => {
    stubFetch('error body', false);
    expect(await fetchCleanNewsDigest('q')).toEqual([]);
    vi.stubGlobal('fetch', async () => { throw new Error('network down'); });
    expect(await fetchCleanNewsDigest('q')).toEqual([]);
  });
});