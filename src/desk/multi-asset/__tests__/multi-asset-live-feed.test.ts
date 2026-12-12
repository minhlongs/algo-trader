import { describe, expect, it } from 'vitest';
import { fetchLiveMultiAssetFeed } from '../multi-asset-live-feed';
import {
  formatCompactMultiAssetPacket,
  runMultiAssetSleeveScan,
} from '../multi-asset-sleeve-router';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function buildHourlyKlines(basePrice: number, count: number, step: number, startTs = 1700000000000): unknown[][] {
  return Array.from({ length: count }, (_, i) => [
    startTs + i * 3600000,
    String(basePrice + i * step),
    String(basePrice + i * step + 5),
    String(basePrice + i * step - 5),
    String(basePrice + i * step),
    '100.0',
  ]);
}

describe('multi-asset-live-feed (100% read-only public endpoints, offline deterministic)', () => {
  it('parses Hyperliquid + Binance funding and ETH/BTC hourly klines into a LIVE_PUBLIC_FEED scan', async () => {
    const mockFetch = async (url: string): Promise<Response> => {
      if (url.includes('api.hyperliquid.xyz/info')) {
        return jsonResponse([
          { universe: [{ name: 'BTC' }, { name: 'ETH' }, { name: 'DOGE' }, { name: 'SOL' }] },
          [
            { funding: '0.00018', markPx: '92000.5' },
            { funding: '0.00012', markPx: '3200.0' },
            { funding: '0.00050', markPx: '0.25' },
            { funding: '', markPx: '180.0' }, // empty string funding must NOT coerce to 0
          ],
        ]);
      }
      if (url.includes('fapi.binance.com/fapi/v1/premiumIndex')) {
        return jsonResponse([
          { symbol: 'BTCUSDT', lastFundingRate: '0.00010', markPrice: '92010.0' },
          { symbol: 'ETHUSDT', lastFundingRate: '0.00008', markPrice: '3201.5' },
          { symbol: 'SOLUSDT', lastFundingRate: null, markPrice: '180.0' }, // null funding must NOT coerce to 0
          { symbol: 'XRPUSDT', lastFundingRate: '0.00005', markPrice: '2.1' },
        ]);
      }
      if (url.includes('symbol=BTCUSDT')) return jsonResponse(buildHourlyKlines(91800, 24, 15));
      if (url.includes('symbol=ETHUSDT')) return jsonResponse(buildHourlyKlines(3180, 24, 2));
      return jsonResponse({ error: 'unexpected url' }, 404);
    };

    const feed = await fetchLiveMultiAssetFeed({ fetchImpl: mockFetch, timeoutMs: 2000 });
    expect(feed.ok).toBe(true);
    expect(feed.warnings).toEqual([]);
    expect(feed.venuesLoaded).toEqual(['hyperliquid', 'binance-fapi', 'binance-spot']);
    // Empty/null SOL funding filtered out; only BTC + ETH from each venue remain
    expect(feed.fundingQuotes).toHaveLength(4);
    expect(feed.fundingQuotes.some((q) => q.symbol === 'SOL-PERP')).toBe(false);
    expect(feed.recentMarketReturns).toHaveLength(23);
    expect(feed.pairSeries).toHaveLength(24);

    const scan = await runMultiAssetSleeveScan({
      dataMode: 'LIVE_PUBLIC_FEED',
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: 5,
      postureMode: 'CHINH_CHIEN',
      recentMarketReturns: feed.recentMarketReturns,
      fundingQuotes: feed.fundingQuotes,
      pairLabel: feed.pairLabel,
      pairSeries: feed.pairSeries,
    });
    expect(scan.liveTradingEnabled).toBe(false);
    expect(scan.dataMode).toBe('LIVE_PUBLIC_FEED');
    expect(scan.makerQuote).toBeNull();
    expect(scan.fundingBasis?.symbol).toBe('BTC-PERP');
    const packet = formatCompactMultiAssetPacket(scan);
    expect(packet).toContain('LIVE_PUBLIC_FEED');
    expect(packet).toContain('SleeveA[AS-MM] n/a');
    expect(packet.length).toBeLessThan(600);
  });

  it('aligns ETH/BTC pairSeries strictly by openTime and handles malformed HL/non-JSON payloads', async () => {
    const baseTs = 1700000000000;
    const mockFetch = async (url: string): Promise<Response> => {
      if (url.includes('api.hyperliquid.xyz/info')) {
        // Malformed [meta, null] must not throw
        return jsonResponse([{ universe: [{ name: 'BTC' }] }, null]);
      }
      if (url.includes('fapi.binance.com')) {
        // HTTP 200 non-JSON body
        return new Response('<html>bad gateway</html>', { status: 200 });
      }
      if (url.includes('symbol=BTCUSDT')) {
        // 5 bars starting at baseTs
        return jsonResponse([...buildHourlyKlines(90000, 5, 100, baseTs), null]);
      }
      if (url.includes('symbol=ETHUSDT')) {
        // Shifted by +2 hours: only 3 timestamps overlap with BTC
        return jsonResponse(buildHourlyKlines(3000, 5, 10, baseTs + 2 * 3600000));
      }
      return jsonResponse({}, 404);
    };

    const feed = await fetchLiveMultiAssetFeed({ fetchImpl: mockFetch, timeoutMs: 2000 });
    expect(feed.ok).toBe(true);
    expect(feed.venuesLoaded).toEqual(['binance-spot']);
    expect(feed.warnings.some((w) => w.startsWith('hyperliquid:'))).toBe(true);
    expect(feed.warnings.some((w) => w.startsWith('binance-fapi:'))).toBe(true);
    // Exact openTime intersection: 3 overlapping bars (BTC 90200..90400 with ETH 3000..3020)
    expect(feed.pairSeries).toEqual([
      { priceY: 3000, priceX: 90200 },
      { priceY: 3010, priceX: 90300 },
      { priceY: 3020, priceX: 90400 },
    ]);
  });

  it('records empty warnings for binance-spot and fails closed when all venues fail or return empty', async () => {
    const emptyFetch = async (url: string): Promise<Response> => {
      if (url.includes('binance.com/api/v3/klines')) return jsonResponse([]);
      throw new Error('ECONNREFUSED');
    };

    const feed = await fetchLiveMultiAssetFeed({ fetchImpl: emptyFetch, timeoutMs: 2000 });
    expect(feed.ok).toBe(false);
    expect(feed.venuesLoaded).toEqual([]);
    expect(feed.fundingQuotes).toEqual([]);
    expect(feed.pairSeries).toEqual([]);
    expect(feed.warnings).toContain('binance-spot-btc: empty');
    expect(feed.warnings).toContain('binance-spot-eth: empty');
  });

  it('retries once on HTTP 429 with Retry-After and recovers cleanly', async () => {
    let hlCalls = 0;
    const retryFetch = async (url: string): Promise<Response> => {
      if (url.includes('api.hyperliquid.xyz/info')) {
        hlCalls += 1;
        if (hlCalls === 1) return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
        return jsonResponse([
          { universe: [{ name: 'BTC' }] },
          [{ funding: '0.00018', markPx: '92000' }],
        ]);
      }
      return jsonResponse([], 200);
    };
    const feed = await fetchLiveMultiAssetFeed({ fetchImpl: retryFetch, timeoutMs: 3000 });
    expect(hlCalls).toBe(2);
    expect(feed.ok).toBe(true);
    expect(feed.venuesLoaded).toContain('hyperliquid');
  });
});
