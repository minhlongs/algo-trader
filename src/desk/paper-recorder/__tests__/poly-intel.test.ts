import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fetchNewsVelocity } from '../poly-intel-news';
import {
  loadKalshiOpenMarkets,
  matchKalshiMarket,
  toKalshiVenueL2Quote,
  type KalshiMarketLite,
} from '../poly-intel-kalshi';
import { alignedGapBps, fetchCrossVenueIntel, formatIntelLine } from '../poly-intel';

describe('poly-intel free Kalshi & News RSS cross-venue layer', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-intel-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('paginates Kalshi via cursor, skips Sports/KXESOCCER, caches, and enforces numeric strike gate', async () => {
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
        { category: 'Crypto', event_ticker: 'KXBTC', title: 'Bitcoin below $55,000.00', markets: [{ ticker: 'KXBTC-55K', title: 'by Jan 1, 2027?', yes_bid_dollars: '0.58', yes_ask_dollars: '0.62' }] },
      ],
    };
    const fetchMock = (async (url: string | URL) => {
      calls += 1;
      const body = String(url).includes('cursor=c2') ? page2 : page1;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const first = await loadKalshiOpenMarkets({ fetchImpl: fetchMock, cacheDir: tmpDir, nowMs: now });
    expect(calls).toBe(2);
    expect(first.map((m) => m.ticker)).toEqual(['KXFED-26DEC', 'KXBTC-55K']);
    expect(first[0].yesMid).toBeCloseTo(0.42, 4);

    const cached = await loadKalshiOpenMarkets({ fetchImpl: fetchMock, cacheDir: tmpDir, nowMs: now + 60_000 });
    expect(calls).toBe(2);
    expect(cached.length).toBe(2);

    const staleFallback = await loadKalshiOpenMarkets({
      cacheDir: tmpDir,
      nowMs: now + 61 * 60_000,
      ttlMs: 60 * 60_000,
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as typeof fetch,
    });
    expect(staleFallback.map((m) => m.ticker)).toEqual(['KXFED-26DEC', 'KXBTC-55K']);

    const btcMarkets: KalshiMarketLite[] = [first[1]];
    expect(matchKalshiMarket('Will Bitcoin dip to $35,000 in December?', btcMarkets, 0.4)).toBeNull();
    expect(matchKalshiMarket('Will Bitcoin be below $55,000 by Jan 1, 2027?', btcMarkets, 0.4)?.market.ticker).toBe('KXBTC-55K');
  });

  it('computes News 6h/24h velocity with cap flag, handles errors safely, and formats YES/NO gaps', async () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const items20 = [
      { title: 'Fed signals cut in December', pubDate: 'Fri, 11 Dec 2026 10:30:00 GMT', source: 'Reuters' },
      { title: 'Inflation cools further', pubDate: 'Fri, 11 Dec 2026 08:00:00 GMT', source: 'AP' },
      { title: 'Yesterday rate outlook', pubDate: 'Thu, 10 Dec 2026 20:00:00 GMT', source: 'WSJ' },
      ...Array.from({ length: 17 }, (_, i) => ({
        title: `Headline ${i + 4}`,
        pubDate: 'Thu, 10 Dec 2026 18:00:00 GMT',
        source: 'Wire',
      })),
    ];
    const vel = await fetchNewsVelocity('Federal Reserve cut rate', { nowMs: now, newsFn: async () => items20 });
    expect(vel).toEqual({
      count24h: 20,
      count6h: 2,
      capped: true,
      titles: ['Fed signals cut in December', 'Inflation cools further'],
    });

    const errVel = await fetchNewsVelocity('Fed rate', {
      nowMs: now,
      newsFn: async () => { throw new Error('rss error'); },
    });
    expect(errVel).toBeNull();

    const cachePath = path.join(tmpDir, 'kalshi-open-markets.json');
    fs.writeFileSync(
      cachePath,
      JSON.stringify([
        { ticker: 'KXFED-26DEC', eventTicker: 'KXFED', title: 'Federal Reserve cut rate in December 2026?', yesBid: 0.48, yesAsk: 0.52, yesMid: 0.5, closeTime: null },
      ]),
      'utf8',
    );
    fs.utimesSync(cachePath, new Date(now), new Date(now));

    const intel = await fetchCrossVenueIntel('Will Federal Reserve cut rate in December 2026?', {
      cacheDir: tmpDir,
      nowMs: now + 1000,
      newsFn: async () => items20.slice(0, 3),
    });
    expect(alignedGapBps(intel, 0.45, 'YES')).toBe(500);
    expect(alignedGapBps(intel, 0.45, 'NO')).toBe(-500);
    expect(formatIntelLine(intel, 0.45, 'YES')).toContain('Intel: Kalshi KXFED-26DEC mid=0.500 gap=+500bps');
    expect(formatIntelLine({ kalshi: null, news: null }, 0.45, 'YES')).toBe('Intel: Kalshi=no-match | News=unavailable');

    const l2 = toKalshiVenueL2Quote(
      { ticker: 'KXFED-26DEC', eventTicker: 'KXFED', title: 'Fed cut', yesBid: 0.48, yesAsk: 0.52, yesMid: 0.5, closeTime: null, observedAtMs: now },
      now + 5000,
    );
    expect(l2).toEqual({
      venue: 'kalshi',
      contractId: 'KXFED-26DEC',
      title: 'Fed cut',
      yesBid: 0.48,
      yesAsk: 0.52,
      observedAtMs: now,
      closeTimeMs: null,
      oracleClass: 'CFTC_REGULATED',
      reliability: 0.95,
    });
    expect(
      toKalshiVenueL2Quote({ ticker: 'BAD', eventTicker: 'BAD', title: 'Bad', yesBid: 0.6, yesAsk: 0.5, yesMid: 0.55, closeTime: null }),
    ).toBeNull();
  });
});
