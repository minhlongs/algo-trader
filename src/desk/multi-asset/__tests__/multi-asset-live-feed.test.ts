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

function buildHourlyKlines(basePrice: number, count: number, step: number): unknown[][] {
  return Array.from({ length: count }, (_, i) => [
    1700000000000 + i * 3600000,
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
            { funding: 'NaN', markPx: '0' },
          ],
        ]);
      }
      if (url.includes('fapi.binance.com/fapi/v1/premiumIndex')) {
        return jsonResponse([
          { symbol: 'BTCUSDT', lastFundingRate: '0.00010', markPrice: '92010.0' },
          { symbol: 'ETHUSDT', lastFundingRate: '0.00008', markPrice: '3201.5' },
          { symbol: 'XRPUSDT', lastFundingRate: '0.00005', markPrice: '2.1' },
        ]);
      }
      if (url.includes('symbol=BTCUSDT')) {
        return jsonResponse(buildHourlyKlines(91800, 24, 15));
      }
      if (url.includes('symbol=ETHUSDT')) {
        return jsonResponse(buildHourlyKlines(3180, 24, 2));
      }
      return jsonResponse({ error: 'unexpected url' }, 404);
    };

    const feed = await fetchLiveMultiAssetFeed({ fetchImpl: mockFetch, timeoutMs: 2000 });
    expect(feed.ok).toBe(true);
    expect(feed.warnings).toEqual([]);
    expect(feed.venuesLoaded).toEqual(['hyperliquid', 'binance-fapi', 'binance-spot']);
    // BTC + ETH from HL (DOGE ignored, SOL NaN/0 filtered) + BTC + ETH from Binance
    expect(feed.fundingQuotes).toHaveLength(4);
    expect(feed.fundingQuotes.find((q) => q.venueId === 'hyperliquid' && q.symbol === 'BTC-PERP')?.fundingIntervalHours).toBe(1);
    expect(feed.fundingQuotes.find((q) => q.venueId === 'binance' && q.symbol === 'BTC-PERP')?.fundingIntervalHours).toBe(8);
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
      polymarketMidPrice: 0.5,
      polymarketInventory: 0,
    });
    expect(scan.liveTradingEnabled).toBe(false);
    expect(scan.dataMode).toBe('LIVE_PUBLIC_FEED');
    expect(scan.fundingBasis?.symbol).toBe('BTC-PERP');
    const packet = formatCompactMultiAssetPacket(scan);
    expect(packet).toContain('LIVE_PUBLIC_FEED');
    expect(packet.length).toBeLessThan(600);
  });

  it('degrades gracefully on partial venue outage without fabricating missing venue quotes', async () => {
    const mockFetch = async (url: string): Promise<Response> => {
      if (url.includes('api.hyperliquid.xyz')) return jsonResponse({ error: '503' }, 503);
      if (url.includes('fapi.binance.com')) {
        return jsonResponse([{ symbol: 'BTCUSDT', lastFundingRate: '0.00010', markPrice: '92010' }]);
      }
      if (url.includes('symbol=BTCUSDT')) return jsonResponse(buildHourlyKlines(92000, 10, 5));
      if (url.includes('symbol=ETHUSDT')) return jsonResponse(buildHourlyKlines(3200, 10, 1));
      return jsonResponse({}, 404);
    };

    const feed = await fetchLiveMultiAssetFeed({ fetchImpl: mockFetch, timeoutMs: 2000 });
    expect(feed.ok).toBe(true);
    expect(feed.venuesLoaded).toEqual(['binance-fapi', 'binance-spot']);
    expect(feed.warnings.some((w) => w.startsWith('hyperliquid:'))).toBe(true);
    expect(feed.fundingQuotes.every((q) => q.venueId === 'binance')).toBe(true);
  });

  it('fails closed (ok: false, zero synthetic data) when all public endpoints fail', async () => {
    const failingFetch = async (): Promise<Response> => {
      throw new Error('ECONNREFUSED');
    };

    const feed = await fetchLiveMultiAssetFeed({ fetchImpl: failingFetch, timeoutMs: 2000 });
    expect(feed.ok).toBe(false);
    expect(feed.venuesLoaded).toEqual([]);
    expect(feed.fundingQuotes).toEqual([]);
    expect(feed.recentMarketReturns).toEqual([]);
    expect(feed.pairSeries).toEqual([]);
    expect(feed.warnings.length).toBeGreaterThanOrEqual(4);
  });
});
