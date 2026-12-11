import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchGdeltNewsVelocity } from '../poly-intel-gdelt';
import { loadKalshiOpenMarkets, matchKalshiMarket } from '../poly-intel-kalshi';
import { alignedGapBps, fetchCrossVenueIntel, formatIntelLine } from '../poly-intel';

describe('poly-intel free Kalshi & GDELT cross-venue layer', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-intel-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('paginates Kalshi via cursor, skips Sports/KXESOCCER, caches, and falls back to stale cache', async () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    let calls = 0;
    const page1 = {
      cursor: 'c2',
      events: [
        { category: 'Sports', event_ticker: 'KXNBA-1', title: 'Lakers win', markets: [{ ticker: 'M-S', title: 'Yes', yes_bid_dollars: '0.50', yes_ask_dollars: '0.52' }] },
        { category: 'Crypto', event_ticker: 'KXESOCCER-1', title: 'eSoccer', markets: [{ ticker: 'M-E', title: 'Tie', yes_bid_dollars: '0.30', yes_ask_dollars: '0.34' }] },
        { category: 'Economics', event_ticker: 'KXFED', title: 'Federal Reserve cut rate', markets: [{ ticker: 'KXFED-26DEC', title: 'in December 2026?', yes_bid_dollars: '0.40', yes_ask_dollars: '0.44', close_time: '2026-12-31T00:00:00Z' }] },
      ],
    };
    const page2 = {
      cursor: '',
      events: [
        { category: 'Crypto', event_ticker: 'KXBTC', title: 'Bitcoin hit 120k', markets: [{ ticker: 'KXBTC-120K', title: 'by Jan 2027?', yes_bid_dollars: '0.58', yes_ask_dollars: '0.62' }] },
      ],
    };
    const fetchMock = (async (url: string | URL) => {
      calls += 1;
      const body = String(url).includes('cursor=c2') ? page2 : page1;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const first = await loadKalshiOpenMarkets({ fetchImpl: fetchMock, cacheDir: tmpDir, nowMs: now });
    expect(calls).toBe(2);
    expect(first.map((m) => m.ticker)).toEqual(['KXFED-26DEC', 'KXBTC-120K']);
    expect(first[0].yesMid).toBeCloseTo(0.42, 4);

    const cached = await loadKalshiOpenMarkets({ fetchImpl: fetchMock, cacheDir: tmpDir, nowMs: now + 60_000 });
    expect(calls).toBe(2);
    expect(cached.length).toBe(2);

    const staleFallback = await loadKalshiOpenMarkets({
      cacheDir: tmpDir,
      nowMs: now + 31 * 60_000,
      ttlMs: 30 * 60_000,
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as typeof fetch,
    });
    expect(staleFallback.map((m) => m.ticker)).toEqual(['KXFED-26DEC', 'KXBTC-120K']);

    const hit = matchKalshiMarket('Will Federal Reserve cut rate in December 2026?', first, 0.5);
    expect(hit?.market.ticker).toBe('KXFED-26DEC');
    expect(matchKalshiMarket('Completely unrelated mars colony question?', first, 0.5)).toBeNull();
  });

  it('computes GDELT 6h/24h velocity, handles non-JSON safely, and formats YES/NO gaps', async () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const gdeltFetch = (async () =>
      new Response(
        JSON.stringify({
          articles: [
            { title: 'Fed signals cut in December', seendate: '20261211T103000Z', domain: 'reuters.com' },
            { title: 'Inflation cools further', seendate: '20261211T080000Z', domain: 'ap.org' },
            { title: 'Yesterday rate outlook', seendate: '20261210T200000Z', domain: 'wsj.com' },
          ],
        }),
        { status: 200 },
      )) as typeof fetch;

    const vel = await fetchGdeltNewsVelocity('Federal Reserve cut rate', { fetchImpl: gdeltFetch, nowMs: now });
    expect(vel).toEqual({
      count24h: 3,
      count6h: 2,
      titles: ['Fed signals cut in December', 'Inflation cools further'],
    });

    const bad = await fetchGdeltNewsVelocity('Fed rate', {
      fetchImpl: (async () => new Response('Rate limit exceeded', { status: 200 })) as typeof fetch,
      nowMs: now,
    });
    expect(bad).toBeNull();

    const cachePath = path.join(tmpDir, 'kalshi-open-markets.json');
    fs.writeFileSync(
      cachePath,
      JSON.stringify([
        {
          ticker: 'KXFED-26DEC',
          eventTicker: 'KXFED',
          title: 'Federal Reserve cut rate in December 2026?',
          yesBid: 0.48,
          yesAsk: 0.52,
          yesMid: 0.5,
          closeTime: null,
        },
      ]),
      'utf8',
    );
    fs.utimesSync(cachePath, new Date(now), new Date(now));

    const intel = await fetchCrossVenueIntel('Will Federal Reserve cut rate in December 2026?', {
      cacheDir: tmpDir,
      nowMs: now + 1000,
      fetchImpl: gdeltFetch,
    });
    expect(alignedGapBps(intel, 0.45, 'YES')).toBe(500);
    expect(alignedGapBps(intel, 0.45, 'NO')).toBe(-500);
    expect(formatIntelLine(intel, 0.45, 'YES')).toContain('Intel: Kalshi KXFED-26DEC mid=0.500 gap=+500bps');

    const emptyLine = formatIntelLine({ kalshi: null, gdelt: null }, 0.45, 'YES');
    expect(emptyLine).toBe('Intel: Kalshi=no-match | GDELT=unavailable');
  });
});
