/**
 * poly-desk-inspector-fetchers.invariant.test.ts — Invariant & Property Tests for
 * the PolyKit Desk Inspector I/O boundary (poly-desk-inspector-fetchers.ts).
 *
 * EVERGREEN-INVARIANT-POLY-DESK-INSPECTOR-FETCHERS: hunt implicit invariants &
 * counterexamples beyond the happy-path coverage in poly-desk-inspector-fetchers.test.ts.
 *
 * Locks down (code loci in poly-desk-inspector-fetchers.ts):
 *  I1  Never-throws contract: every fetcher resolves (never rejects) on network
 *      throw, non-ok status, malformed JSON body, or hostile payload shape —
 *      returning null (metadata/book/desc fetchers) or [] (tape/news fetchers).
 *  I2  URL-encoding invariant: conditionId/tokenId/query are percent-encoded into
 *      the request URL, so embedded slashes, '?' or '&' cannot inject path or
 *      query segments (no SSRF-style URL breakout).
 *  I3  Timeout invariant: every default fetcher passes an AbortSignal.timeout(...)
 *      signal so a hung network can never block the 1-slot Colab agent.
 *  I4  Tape cross-market leakage: defaultTapeFetcher keeps only trades whose
 *      condition_id matches the requested one (trim + case-insensitive); entries
 *      with an ABSENT condition_id are kept (legacy shape), but null/undefined
 *      condition_id and non-object entries are DROPPED instead of poisoning the
 *      tape (String(null)='null' must never masquerade as a match).
 *  I5  Tape envelope tolerance: both raw-array and { data: [...] } response
 *      shapes are unwrapped; anything else yields [].
 *  I6  Gamma shape coercion: non-array or empty body => null; non-string
 *      question/description/endDate fields coerce to undefined (keys present),
 *      never leak wrong types into the inspector.
 *  I7  News digest query safety: empty/whitespace query short-circuits to []
 *      WITHOUT calling the fetcher; a default "when:3d" window is appended only
 *      when the query lacks an explicit when:N{h,d,m,y} token.
 *  I8  News digest cap invariant: maxItems is clamped to [1, 20] and FLOORed —
 *      fractional caps (2.5) never emit a partial extra item, NaN caps never
 *      produce an unbounded or empty result.
 *  I9  News digest dedup: titles are deduplicated case-insensitively AFTER
 *      entity decoding, so CDATA/entity variants of the same headline collapse.
 *  I10 News digest hygiene: every emitted NewsHeadline has a non-empty title
 *      (trimmed), a string pubDate (empty when absent), and a string source
 *      defaulting to 'Google News'.
 *  I11 Book passthrough: defaultClobBookFetcher returns the raw bids/asks body
 *      verbatim (string-or-number price/size preserved — no numeric coercion at
 *      the I/O boundary; coercion belongs to computeOrderbookVwap).
 *
 * All network access is stubbed via vi.stubGlobal('fetch', ...) or the
 * injectable rssFetcher — zero live HTTP, zero paper-DB mutation, deterministic.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultClobBookFetcher,
  defaultClobMarketFetcher,
  defaultGammaDescFetcher,
  defaultTapeFetcher,
  fetchCleanNewsDigest,
} from '../poly-desk-inspector-fetchers';

/** Capture the init options (signal, headers) each stubbed fetch call receives. */
interface CapturedCall {
  url: string;
  init?: RequestInit;
}

/** Stub global fetch; records URL + init of every call. */
function stubFetchCapture(body: unknown, ok = true): CapturedCall[] {
  const calls: CapturedCall[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return { ok, json: async () => body, text: async () => String(body) };
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('I1 — never-throws contract (all fetchers resolve on hostile input)', () => {
  const hostileBodies: Array<[string, unknown]> = [
    ['null', null],
    ['undefined-ish (string body)', 'not json'],
    ['number', 42],
    ['boolean', true],
    ['nested object', { data: { nested: true } }],
  ];

  it('defaultClobMarketFetcher never rejects on malformed bodies', async () => {
    for (const [, body] of hostileBodies) {
      vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => body }));
      await expect(defaultClobMarketFetcher('0xabc')).resolves.not.toThrow();
    }
  });

  it('defaultClobMarketFetcher resolves null (or passthrough object) — never throws', async () => {
    // json() returning null is cast to ClobMarketMeta | null by the `as` cast;
    // the invariant is: the promise RESOLVES, the inspector handles null.
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => null }));
    const res = await defaultClobMarketFetcher('0xabc');
    expect(res === null || typeof res === 'object').toBe(true);
  });

  it('defaultClobBookFetcher never rejects on malformed bodies', async () => {
    for (const [, body] of hostileBodies) {
      vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => body }));
      await expect(defaultClobBookFetcher('tok1')).resolves.not.toThrow();
    }
  });

  it('defaultGammaDescFetcher never rejects on malformed bodies', async () => {
    for (const [, body] of hostileBodies) {
      vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => body }));
      await expect(defaultGammaDescFetcher('0xabc')).resolves.not.toThrow();
    }
  });

  it('defaultTapeFetcher never rejects on malformed bodies (always resolves array)', async () => {
    for (const [, body] of hostileBodies) {
      vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => body }));
      const res = await defaultTapeFetcher('0xabc');
      expect(Array.isArray(res)).toBe(true);
    }
  });

  it('defaultTapeFetcher drops null/non-object entries instead of crashing the whole tape', async () => {
    // Counterexample: a single null entry in the array must not take down the
    // fetch (t.condition_id access on null would throw inside .filter).
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => [null, undefined, 42, 'str', { condition_id: '0xabc', side: 'BUY' }],
    }));
    const res = await defaultTapeFetcher('0xabc');
    expect(Array.isArray(res)).toBe(true);
    // The valid trade survives; hostile entries are dropped — no TypeError escapes.
    expect(res).toEqual([{ condition_id: '0xabc', side: 'BUY' }]);
  });

  it('fetchCleanNewsDigest never rejects when the injected fetcher throws', async () => {
    // The default rssFetcher swallows throws; an injected one that throws is the
    // caller's contract — but the DEFAULT path must never reject.
    vi.stubGlobal('fetch', async () => {
      throw new Error('socket hang up');
    });
    await expect(fetchCleanNewsDigest('q')).resolves.toEqual([]);
  });
});

describe('I2 — URL-encoding invariant (no path/query injection)', () => {
  it('defaultClobMarketFetcher encodes slashes, ?, # and & in conditionId', async () => {
    const calls = stubFetchCapture({});
    await defaultClobMarketFetcher('0x a/b?c#d&e');
    const url = new URL(calls[0].url);
    // Encoded payload must land entirely in the path segment, never split.
    expect(url.pathname).toBe('/markets/0x%20a%2Fb%3Fc%23d%26e');
    expect(url.search).toBe('');
  });

  it('defaultGammaDescFetcher encodes conditionId into the query param only', async () => {
    const calls = stubFetchCapture([]);
    await defaultGammaDescFetcher('0xabc&evil=1');
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe('https://gamma-api.polymarket.com/markets');
    expect(url.searchParams.get('condition_ids')).toBe('0xabc&evil=1');
    // No injected second parameter.
    expect(url.searchParams.getAll('evil')).toEqual([]);
  });

  it('defaultClobBookFetcher encodes tokenId into token_id only', async () => {
    const calls = stubFetchCapture({});
    await defaultClobBookFetcher('tok?x=1#y');
    const url = new URL(calls[0].url);
    expect(url.searchParams.get('token_id')).toBe('tok?x=1#y');
    expect(url.searchParams.getAll('x')).toEqual([]);
  });

  it('defaultTapeFetcher encodes conditionId into the condition param only', async () => {
    const calls = stubFetchCapture([]);
    await defaultTapeFetcher('0xabc&limit=9999');
    const url = new URL(calls[0].url);
    expect(url.searchParams.get('condition')).toBe('0xabc&limit=9999');
    expect(url.searchParams.get('limit')).toBe('40'); // hardcoded limit survives
  });

  it('fetchCleanNewsDigest URL-encodes the full query (spaces, &, #)', async () => {
    const fetcher = vi.fn(async () => '');
    await fetchCleanNewsDigest('fed & oil #cut when:7d', { rssFetcher: fetcher });
    const url = new URL(fetcher.mock.calls[0][0]);
    expect(url.searchParams.get('q')).toBe('fed & oil #cut when:7d');
    expect(url.origin + url.pathname).toBe('https://news.google.com/rss/search');
  });
});

describe('I3 — timeout invariant (AbortSignal.timeout on every default fetcher)', () => {
  it('every default fetcher passes a finite timeout signal to fetch', async () => {
    const marketCalls = stubFetchCapture({});
    await defaultClobMarketFetcher('0xabc');
    const gammaCalls = stubFetchCapture([]);
    await defaultGammaDescFetcher('0xabc');
    const bookCalls = stubFetchCapture({});
    await defaultClobBookFetcher('tok1');
    const tapeCalls = stubFetchCapture([]);
    await defaultTapeFetcher('0xabc');
    const newsCalls = stubFetchCapture('<rss></rss>');
    await fetchCleanNewsDigest('q');

    for (const [name, calls] of [
      ['clobMarket', marketCalls],
      ['gamma', gammaCalls],
      ['clobBook', bookCalls],
      ['tape', tapeCalls],
      ['news', newsCalls],
    ] as const) {
      const signal = calls[0]?.init?.signal;
      expect(signal, `${name} must pass a signal`).toBeDefined();
      expect(signal!.aborted, `${name} signal must not start aborted`).toBe(false);
      // TimeoutSignal exposes no public ms, but it is an AbortSignal instance.
      expect(signal).toBeInstanceOf(AbortSignal);
    }
  });
});

describe('I4 — tape cross-market leakage & entry hygiene', () => {
  it('keeps only matching condition_id (trim + case-insensitive), drops others', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => [
        { condition_id: '0XABC ', side: 'BUY' },  // matches
        { condition_id: ' 0xabc', side: 'SELL' }, // matches
        { condition_id: '0xother', side: 'BUY' }, // dropped
      ],
    }));
    const res = await defaultTapeFetcher(' 0XaBc ');
    expect(res).toHaveLength(2);
    expect(res.map((t) => t.side)).toEqual(['BUY', 'SELL']);
  });

  it('keeps entries with a missing condition_id (legacy tape shape)', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => [{ side: 'BUY', size: '10' }, { condition_id: '0xother' }],
    }));
    const res = await defaultTapeFetcher('0xabc');
    expect(res).toHaveLength(1);
    expect(res[0].side).toBe('BUY');
  });

  it('null condition_id entries are DROPPED (String(null) must not match)', async () => {
    // Counterexample: `!t.condition_id` is falsy for null, so the old filter
    // fell through to String(null)='null' !== '0xabc' — yet null entries were
    // still KEPT (falsy => kept). They must be dropped; only a truly ABSENT
    // (undefined) condition_id survives as the legacy shape.
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => [
        { condition_id: null, side: 'BUY' },
        { condition_id: undefined, side: 'BUY' },
        { condition_id: '0xabc', side: 'SELL' },
      ],
    }));
    const res = await defaultTapeFetcher('0xabc');
    expect(res).toHaveLength(2);
    expect(res.map((t) => t.condition_id)).toEqual([undefined, '0xabc']);
  });

  it('non-object truthy entries (strings/numbers) never crash the filter', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ['garbage', 7, { condition_id: '0xabc' }],
    }));
    await expect(defaultTapeFetcher('0xabc')).resolves.toBeInstanceOf(Array);
  });
});

describe('I5 — tape envelope tolerance', () => {
  it('unwraps { data: [...] } and raw [...] identically', async () => {
    const trades = [{ condition_id: '0xabc', size: '5' }];
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ data: trades }) }));
    expect(await defaultTapeFetcher('0xabc')).toEqual(trades);
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => trades }));
    expect(await defaultTapeFetcher('0xabc')).toEqual(trades);
  });

  it('{ data: not-an-array } and other shapes yield []', async () => {
    for (const body of [{ data: 'nope' }, { data: null }, {}, 42, null]) {
      vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => body }));
      expect(await defaultTapeFetcher('0xabc')).toEqual([]);
    }
  });
});

describe('I6 — Gamma shape coercion (no wrong-type leakage)', () => {
  it('non-string fields coerce to undefined while keys stay present', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => [{ question: 42, description: null, endDate: { iso: 'x' } }],
    }));
    const res = await defaultGammaDescFetcher('0xabc');
    expect(res).toStrictEqual({ question: undefined, description: undefined, endDate: undefined });
  });

  it('empty array, non-array body => null', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => [] }));
    expect(await defaultGammaDescFetcher('0xabc')).toBeNull();
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ markets: [] }) }));
    expect(await defaultGammaDescFetcher('0xabc')).toBeNull();
  });

  it('only the FIRST market entry is used (deterministic single-market contract)', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => [
        { question: 'First?', description: 'd1', endDate: 'e1' },
        { question: 'Second?', description: 'd2', endDate: 'e2' },
      ],
    }));
    const res = await defaultGammaDescFetcher('0xabc');
    expect(res?.question).toBe('First?');
  });
});

describe('I7 — news digest query safety', () => {
  it('empty/whitespace query short-circuits WITHOUT invoking the fetcher', async () => {
    const fetcher = vi.fn(async () => '');
    for (const q of ['', '   ', '\t\n']) {
      expect(await fetchCleanNewsDigest(q, { rssFetcher: fetcher })).toEqual([]);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('appends when:3d only when no explicit when:N{h,d,m,y} token exists', async () => {
    const fetcher = vi.fn(async () => '');
    await fetchCleanNewsDigest('fed', { rssFetcher: fetcher });
    expect(fetcher.mock.calls[0][0]).toContain('when%3A3d');

    for (const explicit of ['oil when:7d', 'gas when:12h', 'debt when:2m', 'bond when:1y']) {
      await fetchCleanNewsDigest(explicit, { rssFetcher: fetcher });
      const url = fetcher.mock.calls[fetcher.mock.calls.length - 1][0];
      expect(url).not.toContain('when%3A3d');
      // The explicit window survives verbatim in the q param.
      expect(url).toMatch(/when%3A\d+[hdmy]/);
    }
  });

  it('query is trimmed before the when-window check (leading/trailing spaces)', async () => {
    const fetcher = vi.fn(async () => '');
    await fetchCleanNewsDigest('  fed  ', { rssFetcher: fetcher });
    const url = new URL(fetcher.mock.calls[0][0]);
    expect(url.searchParams.get('q')).toBe('fed when:3d');
  });
});

describe('I8 — news digest cap invariant (clamp + floor)', () => {
  const xmlOf = (n: number) =>
    Array.from({ length: n }, (_, i) => `<item><title>H${i}</title></item>`).join('');

  it('maxItems clamped to [1, 20]: 0 => 1, 99 => 20, omitted => 8', async () => {
    const xml = xmlOf(30);
    expect(await fetchCleanNewsDigest('q', { maxItems: 0, rssFetcher: async () => xml })).toHaveLength(1);
    expect(await fetchCleanNewsDigest('q', { maxItems: 99, rssFetcher: async () => xml })).toHaveLength(20);
    expect(await fetchCleanNewsDigest('q', { rssFetcher: async () => xml })).toHaveLength(8);
  });

  it('fractional maxItems FLOORs — 2.5 emits exactly 2, never a partial 3rd', async () => {
    // Counterexample: `out.length >= maxItems` with maxItems=2.5 lets a 3rd item
    // through (2 >= 2.5 is false). The cap must floor to whole items.
    const xml = xmlOf(5);
    const res = await fetchCleanNewsDigest('q', { maxItems: 2.5, rssFetcher: async () => xml });
    expect(res).toHaveLength(2);
  });

  it('NaN maxItems never yields an unbounded or empty result', async () => {
    // Math.min(20, NaN) = NaN; Math.max(1, NaN) = NaN; `len >= NaN` is always
    // false => unbounded. The cap must sanitize NaN to the default 8.
    const xml = xmlOf(30);
    const res = await fetchCleanNewsDigest('q', { maxItems: NaN, rssFetcher: async () => xml });
    expect(res.length).toBeGreaterThan(0);
    expect(res.length).toBeLessThanOrEqual(8);
  });

  it('negative maxItems clamps to 1', async () => {
    const xml = xmlOf(5);
    expect(await fetchCleanNewsDigest('q', { maxItems: -5, rssFetcher: async () => xml })).toHaveLength(1);
  });
});

describe('I9/I10 — news digest dedup & headline hygiene', () => {
  it('dedup happens AFTER entity decoding (encoded vs raw dupe collapses)', async () => {
    const xml =
      '<item><title>BTC &amp; ETH rally</title></item>' +
      '<item><title>btc &amp; eth rally</title></item>' + // case dupe
      '<item><title>BTC &amp; ETH rally</title></item>'; // exact dupe
    const res = await fetchCleanNewsDigest('q', { rssFetcher: async () => xml });
    expect(res).toHaveLength(1);
    expect(res[0].title).toBe('BTC & ETH rally');
  });

  it('CDATA-wrapped title dedups against its plain-text twin', async () => {
    const xml =
      '<item><title><![CDATA[Same headline]]></title></item>' +
      '<item><title>Same headline</title></item>';
    const res = await fetchCleanNewsDigest('q', { rssFetcher: async () => xml });
    expect(res).toHaveLength(1);
  });

  it('every headline: non-empty trimmed title, string pubDate, string source', async () => {
    const xml =
      '<item><title>  Spaced title  </title></item>' +
      '<item><title><![CDATA[  ]]></title></item>' + // whitespace-only after decode => skipped
      '<item><title>With source</title><source>Reuters</source></item>';
    const res = await fetchCleanNewsDigest('q', { rssFetcher: async () => xml });
    expect(res).toHaveLength(2);
    for (const h of res) {
      expect(typeof h.title).toBe('string');
      expect(h.title.trim().length).toBeGreaterThan(0);
      expect(h.title).toBe(h.title.trim());
      expect(typeof h.pubDate).toBe('string');
      expect(typeof h.source).toBe('string');
      expect(h.source.length).toBeGreaterThan(0);
    }
    expect(res[0].title).toBe('Spaced title');
    expect(res[0].source).toBe('Google News');
    expect(res[1].source).toBe('Reuters');
  });

  it('malformed XML (unclosed tags, no items) yields [] without throwing', async () => {
    for (const xml of ['', '<item><title>unclosed', 'not xml at all', '<rss><channel/></rss>']) {
      expect(await fetchCleanNewsDigest('q', { rssFetcher: async () => xml })).toEqual([]);
    }
  });
});

describe('I11 — book passthrough (no numeric coercion at the I/O boundary)', () => {
  it('string-or-number price/size preserved verbatim', async () => {
    const book = {
      bids: [
        { price: '0.19', size: '25' },
        { price: 0.2, size: 30 },
      ],
      asks: [{ price: '0.21', size: 50 }],
    };
    stubFetchCapture(book);
    const res = await defaultClobBookFetcher('tok1');
    expect(res).toEqual(book);
    expect(res?.bids?.[0].price).toBe('0.19'); // still a string
    expect(res?.bids?.[1].price).toBe(0.2);    // still a number
  });

  it('body without bids/asks keys passes through as-is (inspector guards)', async () => {
    stubFetchCapture({});
    const res = await defaultClobBookFetcher('tok1');
    expect(res).toEqual({});
  });
});