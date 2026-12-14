/**
 * qwen-batch-runner-news.invariant.test.ts — Invariant & Property Tests
 * for the breaking-news enrichment companion
 * (qwen-batch-runner-news.ts → extractSearchKeywords /
 *  fetchMarketNewsHeadlines / enrichMarketsWithNews).
 *
 * EVERGREEN-INVARIANT-QWEN-BATCH-RUNNER-NEWS: hunt implicit invariants &
 * counterexamples. qwen-batch-runner-radar.ts and qwen-batch-runner-cycle.ts
 * wire fetchMarketNewsHeadlines as the DEFAULT newsFetcher and
 * enrichMarketsWithNews as the batch enricher — a silent keyword, cache,
 * parse, or concurrency change here silently changes which markets carry
 * news context into triage/calibration, so the invariants below are locked
 * with deterministic tests (offline: fetch is always stubbed).
 *
 * All expectations below were empirically verified against the live
 * implementation (probe ground-truth capture, 2026-12-14, wave-227 probe)
 * BEFORE being locked — every probe isolates exactly one behavior.
 *
 * Locks down (code loci in qwen-batch-runner-news.ts):
 *  NI1  Keyword tokenization: punctuation whitelist [a-zA-Z0-9\s$%-] —
 *       dash KEPT inside tokens ('well-known', 'a-b'), underscore STRIPPED
 *       ('foo_bar' -> 'foo bar'), non-ASCII letters STRIPPED ('Liệu Việt
 *       Nam có' -> 'Li Vi Nam'), '$'/'%' kept inside tokens ('$150', '50%'),
 *       comma splits ('150,000' -> '150 000'), length>1 filter ('$'/'-'/'1'
 *       alone dropped), stop words removed case-insensitively, dedupe
 *       case-insensitive keeping FIRST casing, first-occurrence order,
 *       hard cap 7, '' for empty/whitespace/all-stop-word input, and
 *       NON-STRING input THROWS TypeError ('question.replace is not a
 *       function') — thrown BEFORE any fetch.
 *  NI2  Entity decoding is a SEQUENTIAL single-pass chain, NOT idempotent:
 *       '&amp;lt;' DOUBLE-decodes to '<' (&amp; pass then &lt; pass) while
 *       '&amp;amp;' stays '&amp;' (no second &amp; pass) — asymmetric;
 *       numeric refs ('&#60;') and unknown entities ('&nbsp;') pass through
 *       verbatim; CDATA is non-greedy ('<![CDATA[a]]>b]]>' -> 'ab]]>');
 *       '&#39;'/'&apos;' -> "'".
 *  NI3  RSS parse shape: <item>/<title>/<pubDate>/<source> matched
 *       case-insensitively; title regex non-greedy ('<title>a</title>b' ->
 *       'a'); missing pubDate -> '' (empty string, never undefined);
 *       ABSENT <source> -> 'Google News' but EMPTY <source></source> -> ''
 *       (fallback fires only when the tag is missing, not when empty);
 *       whitespace-only title decodes to '' -> block SKIPPED (and the skip
 *       consumes one of the 4 slots); cap = first 4 <item> blocks in
 *       document order; feed with zero items -> [] (and cached).
 *  NI4  Cache semantics: keyed by EXTRACTED KEYWORDS, not the question —
 *       two different questions with identical keywords SHARE one cache
 *       entry (cross-question collision); a cache hit returns the SAME
 *       array reference, so mutating the returned array LEAKS into the
 *       cache; empty-but-ok results ARE cached (1 fetch for 2 calls);
 *       non-ok responses and thrown fetches are NOT cached (2 fetches);
 *       expiry is strict (expiresAt > now): a call at exactly now+TTL
 *       re-fetches, and CLOCK REWIND (earlier now) still HITS the cache.
 *  NI5  Request contract: URL = Google News RSS search with
 *       encodeURIComponent(keywords + ' when:3d') — '$' -> %24, ' ' -> %20,
 *       ':' -> %3A inside q, while the trailing 'ceid=US:en' colon stays
 *       LITERAL; headers {'User-Agent': 'Mozilla/5.0'}; signal is a real
 *       AbortSignal (AbortSignal.timeout(4500)); missing question THROWS
 *       TypeError BEFORE fetch (0 calls); resp.text() throwing -> [].
 *  NI6  enrichMarketsWithNews: mutates markets IN PLACE (same object refs,
 *       input order preserved); concurrency=0 or negative -> ZERO workers,
 *       fetcher never called, headlines property left ABSENT, returns 0;
 *       concurrency=Infinity -> one worker per market; concurrency > length
 *       -> capped at length; fetcher returning null/undefined -> the
 *       assignment happens, then '.length' throws -> caught -> headlines
 *       reset to [] and NOT counted; fetcher returning a STRING -> counted
 *       as enriched and headlines stays a non-array string (no type
 *       validation); all-fail -> 0 with every headlines []; every market
 *       visited exactly once.
 *  NI7  Export contract: module exports EXACTLY
 *       [enrichMarketsWithNews, extractSearchKeywords,
 *       fetchMarketNewsHeadlines] (no default); barrel re-export in
 *       qwen-batch-runner.ts is REFERENCE-IDENTICAL.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  extractSearchKeywords,
  fetchMarketNewsHeadlines,
  enrichMarketsWithNews,
} from '../qwen-batch-runner-news';
import * as barrel from '../qwen-batch-runner';
import type {
  GammaBinaryMarket,
  NewsHeadline,
} from '../qwen-batch-runner-types';

const NOW = 1_700_000_000_000; // fixed clock for determinism
const TTL = 15 * 60_000;

let uid = 0;

/** Market with a unique question so the module-level news cache never collides. */
function mk(question?: string): GammaBinaryMarket {
  uid += 1;
  return {
    conditionId: `cid-inv-${uid}`,
    question: question ?? `Will unique-inv-${uid} happen by Friday?`,
    description: 'Resolves YES if it happens.',
    yesPrice: 0.5,
    noPrice: 0.5,
    volume24hr: 50_000,
    liquidity: 20_000,
    endDateIso: null,
  };
}

function ok(body: string): Response {
  return { ok: true, status: 200, text: async () => body } as unknown as Response;
}

/** Minimal RSS doc with `n` well-formed <item> blocks titled H0..Hn-1. */
function rss(n: number): string {
  const items = Array.from(
    { length: n },
    (_, i) =>
      `<item><title>H${i}</title><pubDate>P${i}</pubDate>` +
      `<source>S${i}</source></item>`,
  ).join('');
  return `<?xml version="1.0"?><rss><channel>${items}</channel></rss>`;
}

/** RSS doc whose single <item> carries a raw (unescaped) title payload. */
function rssOne(rawTitle: string): string {
  return `<rss><channel><item><title>${rawTitle}</title></item></channel></rss>`;
}

type Fetcher = (m: GammaBinaryMarket) => Promise<NewsHeadline[]>;

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// NI1 — extractSearchKeywords tokenization invariants
// ---------------------------------------------------------------------------
describe('NI1 extractSearchKeywords tokenization invariants', () => {
  it('NI1a keeps dashes inside tokens but strips underscores to spaces', () => {
    expect(extractSearchKeywords('well-known a-b foo_bar')).toBe('well-known a-b foo bar');
  });

  it('NI1b strips non-ASCII letters (treats them as punctuation)', () => {
    // 'Liệu Việt Nam có' -> non-ASCII -> spaces -> 'Li u Vi t Nam c '
    expect(extractSearchKeywords('Liệu Việt Nam có')).toBe('Li Vi Nam');
  });

  it('NI1c keeps $ and % inside tokens but drops them when alone (length>1)', () => {
    expect(extractSearchKeywords('50% off 100%')).toBe('50% off 100%');
    expect(extractSearchKeywords('$ %')).toBe('');
  });

  it('NI1d splits on comma inside numbers', () => {
    expect(extractSearchKeywords('$150,000')).toBe('$150 000');
  });

  it('NI1e drops single-character tokens', () => {
    expect(extractSearchKeywords('1 12 123')).toBe('12 123');
  });

  it('NI1f removes stop words case-insensitively, keeps others verbatim', () => {
    expect(extractSearchKeywords('WIN win Win')).toBe('');
    expect(extractSearchKeywords('Fed will cut the rates')).toBe('Fed cut rates');
  });

  it('NI1g dedupes case-insensitively keeping FIRST casing', () => {
    expect(extractSearchKeywords('Bitcoin bitcoin BITCOIN bitcoin')).toBe('Bitcoin');
  });

  it('NI1h preserves first-occurrence order', () => {
    expect(extractSearchKeywords('zeta alpha zeta beta')).toBe('zeta alpha beta');
  });

  it('NI1i caps at exactly 7 unique keywords (8th never emitted)', () => {
    const out = extractSearchKeywords('a1 b2 c3 d4 e5 f6 g7 h8 i9 j10');
    expect(out).toBe('a1 b2 c3 d4 e5 f6 g7');
    expect(out.split(' ')).toHaveLength(7);
  });

  it('NI1j returns empty string for empty, whitespace-only, and all-stop-word input', () => {
    expect(extractSearchKeywords('')).toBe('');
    expect(extractSearchKeywords('   ')).toBe('');
    expect(extractSearchKeywords('\t\n ')).toBe('');
    expect(extractSearchKeywords('the a or and')).toBe('');
  });

  it('NI1k THROWS TypeError on non-string input (before any fetch)', () => {
    expect(() => extractSearchKeywords(42 as unknown as string)).toThrow(TypeError);
    expect(() => extractSearchKeywords(null as unknown as string)).toThrow(TypeError);
    expect(() => extractSearchKeywords(undefined as unknown as string)).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// NI2 — decodeXmlEntities sequential-chain quirks (via fetchMarketNewsHeadlines)
// ---------------------------------------------------------------------------
describe('NI2 entity decoding sequential-chain invariants', () => {
  it('NI2a DOUBLE-decodes &amp;lt; to < (&amp; pass runs before &lt; pass)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rssOne('A &amp;lt; B'))));
    const out = await fetchMarketNewsHeadlines(mk('NI2a double decode probe zzz'), NOW);
    expect(out[0].title).toBe('A < B');
  });

  it('NI2b leaves &amp;amp; as &amp; (NO second &amp; pass — asymmetric with NI2a)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rssOne('A &amp;amp; B'))));
    const out = await fetchMarketNewsHeadlines(mk('NI2b amp chain probe zzz'), NOW);
    expect(out[0].title).toBe('A &amp; B');
  });

  it('NI2c passes numeric refs (&#60;) and unknown entities (&nbsp;) through verbatim', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rssOne('A &#60; B &nbsp; C'))));
    const out = await fetchMarketNewsHeadlines(mk('NI2c verbatim probe zzz'), NOW);
    expect(out[0].title).toBe('A &#60; B &nbsp; C');
  });

  it('NI2d CDATA is non-greedy: <![CDATA[a]]>b]]> -> ab]]>', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rssOne('<![CDATA[a]]>b]]>'))));
    const out = await fetchMarketNewsHeadlines(mk('NI2d cdata probe zzz'), NOW);
    expect(out[0].title).toBe('ab]]>');
  });

  it('NI2e decodes &#39; and &apos; to apostrophe', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rssOne("A &#39;B&apos;"))));
    const out = await fetchMarketNewsHeadlines(mk('NI2e apos probe zzz'), NOW);
    expect(out[0].title).toBe("A 'B'");
  });

  it('NI2f trims the decoded result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rssOne('  padded  '))));
    const out = await fetchMarketNewsHeadlines(mk('NI2f trim probe zzz'), NOW);
    expect(out[0].title).toBe('padded');
  });
});

// ---------------------------------------------------------------------------
// NI3 — RSS parse shape invariants
// ---------------------------------------------------------------------------
describe('NI3 RSS parse shape invariants', () => {
  it('NI3a matches <item>/<title>/<pubDate>/<source> case-insensitively', async () => {
    const xml = '<rss><channel><ITEM><TITLE>T</TITLE><PUBDATE>P</PUBDATE><SOURCE>S</SOURCE></ITEM></channel></rss>';
    vi.stubGlobal('fetch', vi.fn(async () => ok(xml)));
    const out = await fetchMarketNewsHeadlines(mk('NI3a case tags probe zzz'), NOW);
    expect(out).toEqual([{ title: 'T', pubDate: 'P', source: 'S' }]);
  });

  it('NI3b title regex is non-greedy: <title>a</title>b</title> -> a', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rssOne('a</title>b'))));
    const out = await fetchMarketNewsHeadlines(mk('NI3b non greedy probe zzz'), NOW);
    expect(out[0].title).toBe('a');
  });

  it('NI3c missing pubDate -> empty string (never undefined)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok('<rss><channel><item><title>T</title></item></channel></rss>')));
    const out = await fetchMarketNewsHeadlines(mk('NI3c no pubdate probe zzz'), NOW);
    expect(out[0].pubDate).toBe('');
    expect('pubDate' in out[0]).toBe(true);
  });

  it('NI3d ABSENT source -> Google News, but EMPTY <source></source> -> empty string', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok('<rss><channel><item><title>T</title><source></source></item></channel></rss>')));
    const empty = await fetchMarketNewsHeadlines(mk('NI3d empty source probe zzz'), NOW);
    expect(empty[0].source).toBe('');
    vi.stubGlobal('fetch', vi.fn(async () => ok('<rss><channel><item><title>T</title></item></channel></rss>')));
    const absent = await fetchMarketNewsHeadlines(mk('NI3d absent source probe zzz'), NOW);
    expect(absent[0].source).toBe('Google News');
  });

  it('NI3e source tag with attributes keeps inner text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok('<rss><channel><item><title>T</title><source url="https://x">S</source></item></channel></rss>')));
    const out = await fetchMarketNewsHeadlines(mk('NI3e source attr probe zzz'), NOW);
    expect(out[0].source).toBe('S');
  });

  it('NI3f whitespace-only title decodes to empty -> block skipped', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rssOne('   '))));
    const out = await fetchMarketNewsHeadlines(mk('NI3f ws title probe zzz'), NOW);
    expect(out).toEqual([]);
  });

  it('NI3g caps at first 4 <item> blocks in document order', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rss(6))));
    const out = await fetchMarketNewsHeadlines(mk('NI3g cap order probe zzz'), NOW);
    expect(out.map((h) => h.title)).toEqual(['H0', 'H1', 'H2', 'H3']);
  });

  it('NI3h feed with zero items -> [] (and the empty result IS cached)', async () => {
    const fetchMock = vi.fn(async () => ok('<rss><channel></channel></rss>'));
    vi.stubGlobal('fetch', fetchMock);
    const market = mk('NI3h no items probe zzz');
    expect(await fetchMarketNewsHeadlines(market, NOW)).toEqual([]);
    expect(await fetchMarketNewsHeadlines(market, NOW + 1000)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// NI4 — cache semantics invariants
// ---------------------------------------------------------------------------
describe('NI4 cache semantics invariants', () => {
  it('NI4a cache key is the KEYWORDS, not the question: different questions, same keywords -> 1 fetch + same ref', async () => {
    const fetchMock = vi.fn(async () => ok(rss(1)));
    vi.stubGlobal('fetch', fetchMock);
    // 'Will BTC fly to the moon?' and 'BTC will fly to the moon!' both -> 'BTC fly moon'
    const first = await fetchMarketNewsHeadlines(mk('Will BTC fly to the moon?'), NOW);
    const second = await fetchMarketNewsHeadlines(mk('BTC will fly to the moon!'), NOW + 1000);
    expect(extractSearchKeywords('Will BTC fly to the moon?')).toBe('BTC fly moon');
    expect(extractSearchKeywords('BTC will fly to the moon!')).toBe('BTC fly moon');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toBe(first); // SAME array reference
  });

  it('NI4b cache hit returns the cached array itself — mutating the result LEAKS into the cache', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rss(1))));
    const market = mk('NI4b mutation leak probe zzz');
    const first = await fetchMarketNewsHeadlines(market, NOW);
    first.push({ title: 'LEAK', pubDate: '', source: '' });
    const second = await fetchMarketNewsHeadlines(market, NOW + 2000);
    expect(second).toBe(first);
    expect(second).toHaveLength(2);
    expect(second[1].title).toBe('LEAK');
  });

  it('NI4c empty-but-ok result IS cached (1 fetch for 2 calls)', async () => {
    const fetchMock = vi.fn(async () => ok(rss(0)));
    vi.stubGlobal('fetch', fetchMock);
    const market = mk('NI4c empty cached probe zzz');
    await fetchMarketNewsHeadlines(market, NOW);
    await fetchMarketNewsHeadlines(market, NOW + 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('NI4d non-ok response is NOT cached (2 calls -> 2 fetches)', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 429 }) as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    const market = mk('NI4d nonok not cached probe zzz');
    expect(await fetchMarketNewsHeadlines(market, NOW)).toEqual([]);
    expect(await fetchMarketNewsHeadlines(market, NOW + 1000)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('NI4e thrown fetch is NOT cached (2 calls -> 2 fetches)', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network down');
    });
    vi.stubGlobal('fetch', fetchMock);
    const market = mk('NI4e throw not cached probe zzz');
    expect(await fetchMarketNewsHeadlines(market, NOW)).toEqual([]);
    expect(await fetchMarketNewsHeadlines(market, NOW + 1000)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('NI4f expiry is strict (expiresAt > now): TTL-1ms hits, exactly-TTL re-fetches', async () => {
    const fetchMock = vi.fn(async () => ok(rss(1)));
    vi.stubGlobal('fetch', fetchMock);
    const market = mk('NI4f ttl boundary probe zzz');
    await fetchMarketNewsHeadlines(market, NOW); // caches with expiresAt = NOW + TTL
    await fetchMarketNewsHeadlines(market, NOW + TTL - 1); // still fresh -> hit
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await fetchMarketNewsHeadlines(market, NOW + TTL); // exactly at expiry -> miss
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('NI4g CLOCK REWIND (earlier now) still HITS the cache (no monotonic guard)', async () => {
    const fetchMock = vi.fn(async () => ok(rss(1)));
    vi.stubGlobal('fetch', fetchMock);
    const market = mk('NI4g rewind probe zzz');
    await fetchMarketNewsHeadlines(market, NOW + 50_000);
    await fetchMarketNewsHeadlines(market, NOW); // earlier clock -> expiresAt still > now
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// NI5 — fetch request contract invariants
// ---------------------------------------------------------------------------
describe('NI5 fetch request contract invariants', () => {
  it('NI5a builds the exact Google News RSS URL ($ -> %24, space -> %20, : -> %3A in q; literal colon in ceid)', async () => {
    let url = '';
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      url = u;
      return ok(rss(0));
    }));
    await fetchMarketNewsHeadlines(mk('Will BTC hit $150,000?'), NOW);
    expect(url).toBe(
      'https://news.google.com/rss/search?q=BTC%20hit%20%24150%20000%20when%3A3d&hl=en-US&gl=US&ceid=US:en',
    );
  });

  it('NI5b sends User-Agent Mozilla/5.0 and a real AbortSignal (AbortSignal.timeout)', async () => {
    let opts: RequestInit | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_u: string, o: RequestInit) => {
      opts = o;
      return ok(rss(0));
    }));
    await fetchMarketNewsHeadlines(mk('NI5b opts probe zzz'), NOW);
    expect(opts?.headers).toEqual({ 'User-Agent': 'Mozilla/5.0' });
    expect(opts?.signal).toBeInstanceOf(AbortSignal);
  });

  it('NI5c missing question THROWS TypeError BEFORE fetch (0 fetch calls)', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const market = mk();
    delete (market as Partial<GammaBinaryMarket>).question;
    await expect(fetchMarketNewsHeadlines(market, NOW)).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('NI5d resp.text() throwing is caught -> [] (no unhandled rejection)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error('body read failed');
        },
      }) as unknown as Response),
    );
    expect(await fetchMarketNewsHeadlines(mk('NI5d text throws probe zzz'), NOW)).toEqual([]);
  });

  it('NI5e fetchMarketNewsHeadlines does NOT mutate the market (purity)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(rss(1))));
    const market = mk('NI5e purity probe zzz');
    await fetchMarketNewsHeadlines(market, NOW);
    expect('headlines' in market).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// NI6 — enrichMarketsWithNews concurrency & mutation invariants
// ---------------------------------------------------------------------------
describe('NI6 enrichMarketsWithNews invariants', () => {
  it('NI6a empty market list -> 0 without calling the fetcher', async () => {
    const fetcher = vi.fn();
    expect(await enrichMarketsWithNews([], fetcher)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('NI6b concurrency=0 -> ZERO workers: fetcher never called, headlines left ABSENT, returns 0', async () => {
    const markets = [mk('NI6b zero conc one zzz'), mk('NI6b zero conc two zzz')];
    const fetcher = vi.fn(async () => [{ title: 't', pubDate: '', source: 's' }]);
    const n = await enrichMarketsWithNews(markets, fetcher, 0);
    expect(n).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    expect('headlines' in markets[0]).toBe(false);
    expect('headlines' in markets[1]).toBe(false);
  });

  it('NI6c negative concurrency behaves like 0 (Array.from length clamp)', async () => {
    const markets = [mk('NI6c neg conc zzz')];
    const fetcher = vi.fn(async () => [{ title: 't', pubDate: '', source: 's' }]);
    expect(await enrichMarketsWithNews(markets, fetcher, -1)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('NI6d concurrency=Infinity -> one worker per market, all enriched', async () => {
    const markets = [mk('NI6d inf one zzz'), mk('NI6d inf two zzz'), mk('NI6d inf three zzz')];
    let inFlight = 0;
    let maxInFlight = 0;
    const n = await enrichMarketsWithNews(markets, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return [{ title: 't', pubDate: '', source: 's' }];
    }, Infinity);
    expect(n).toBe(3);
    expect(maxInFlight).toBe(3);
  });

  it('NI6e concurrency > markets.length is capped at length', async () => {
    const markets = [mk('NI6e cap one zzz'), mk('NI6e cap two zzz'), mk('NI6e cap three zzz')];
    let inFlight = 0;
    let maxInFlight = 0;
    await enrichMarketsWithNews(markets, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return [{ title: 't', pubDate: '', source: 's' }];
    }, 100);
    expect(maxInFlight).toBe(3);
  });

  it('NI6f fetcher returning null -> headlines reset to [] and NOT counted', async () => {
    const markets = [mk('NI6f null zzz')];
    const badFetcher = (async () => null) as unknown as Fetcher;
    const n = await enrichMarketsWithNews(markets, badFetcher);
    expect(n).toBe(0);
    expect(markets[0].headlines).toEqual([]);
  });

  it('NI6g fetcher returning undefined -> .length throws -> caught -> headlines [] and NOT counted', async () => {
    const markets = [mk('NI6g undefined zzz')];
    const badFetcher = (async () => undefined) as unknown as Fetcher;
    const n = await enrichMarketsWithNews(markets, badFetcher);
    expect(n).toBe(0);
    expect(markets[0].headlines).toEqual([]);
  });

  it('NI6h fetcher returning a STRING -> counted as enriched, headlines stays a non-array string (no type validation)', async () => {
    const markets = [mk('NI6h string zzz')];
    const badFetcher = (async () => 'abc') as unknown as Fetcher;
    const n = await enrichMarketsWithNews(markets, badFetcher);
    expect(n).toBe(1);
    expect(markets[0].headlines as unknown).toBe('abc');
  });

  it('NI6i mutates markets IN PLACE: same object refs, input order preserved', async () => {
    const m1 = mk('NI6i inplace one zzz');
    const m2 = mk('NI6i inplace two zzz');
    const arr = [m1, m2];
    await enrichMarketsWithNews(arr, async (m) => [{ title: m.conditionId, pubDate: '', source: 's' }]);
    expect(arr[0]).toBe(m1);
    expect(arr[1]).toBe(m2);
    expect(arr.map((m) => m.conditionId)).toEqual([m1.conditionId, m2.conditionId]);
    expect(arr.map((m) => m.headlines?.[0]?.title)).toEqual([m1.conditionId, m2.conditionId]);
  });

  it('NI6j all-fail -> 0 enriched with every headlines reset to []', async () => {
    const markets = [mk('NI6j fail one zzz'), mk('NI6j fail two zzz')];
    const n = await enrichMarketsWithNews(markets, async () => {
      throw new Error('boom');
    });
    expect(n).toBe(0);
    expect(markets.map((m) => m.headlines)).toEqual([[], []]);
  });

  it('NI6k visits every market exactly once with parallel workers (no double-visit, no skip)', async () => {
    const markets = Array.from({ length: 20 }, (_, i) => mk(`NI6k once ${i} zzz`));
    const seen = new Set<string>();
    let calls = 0;
    const n = await enrichMarketsWithNews(markets, async (m) => {
      calls += 1;
      expect(seen.has(m.conditionId)).toBe(false);
      seen.add(m.conditionId);
      return [{ title: 't', pubDate: '', source: 's' }];
    }, 6);
    expect(n).toBe(20);
    expect(calls).toBe(20);
    expect(seen.size).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// NI7 — export contract
// ---------------------------------------------------------------------------
describe('NI7 export contract', () => {
  it('NI7a module exports EXACTLY the 3 public functions (no default export)', async () => {
    const ns = await import('../qwen-batch-runner-news');
    expect(Object.keys(ns).sort()).toEqual([
      'enrichMarketsWithNews',
      'extractSearchKeywords',
      'fetchMarketNewsHeadlines',
    ]);
  });

  it('NI7b barrel re-export is REFERENCE-IDENTICAL to the module exports', async () => {
    const ns = await import('../qwen-batch-runner-news');
    expect(barrel.extractSearchKeywords).toBe(ns.extractSearchKeywords);
    expect(barrel.fetchMarketNewsHeadlines).toBe(ns.fetchMarketNewsHeadlines);
    expect(barrel.enrichMarketsWithNews).toBe(ns.enrichMarketsWithNews);
  });
});