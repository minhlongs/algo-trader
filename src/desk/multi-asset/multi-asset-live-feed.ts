/**
 * multi-asset-live-feed.ts — Public Read-Only Multi-Venue Market Feed Fetcher (< 195 LOC).
 *
 * Fetches strictly public, unauthenticated market data (zero API keys, zero order placement):
 *  - Hyperliquid 1h perpetual funding + mark price (`POST https://api.hyperliquid.xyz/info`)
 *  - Binance 8h perpetual funding + mark price (`GET https://fapi.binance.com/fapi/v1/premiumIndex`)
 *  - Binance 24h hourly closes for BTCUSDT & ETHUSDT (openTime-aligned ETH/BTC pair + BTC returns)
 *
 * Fail-closed: never fabricates prices or coerces empty/null funding rates to 0.
 */

import type { VenueFundingQuoteInput } from './tradebot-quantlib-adapter';

export interface LiveMultiAssetFeedResult {
  readonly ok: boolean;
  readonly fetchedAtIso: string;
  readonly venuesLoaded: readonly string[];
  readonly warnings: readonly string[];
  readonly fundingQuotes: readonly VenueFundingQuoteInput[];
  readonly recentMarketReturns: readonly number[];
  readonly pairLabel: string;
  readonly pairSeries: readonly { priceY: number; priceX: number }[];
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const HL_TAKER_FEE = 0.00035;
const BINANCE_TAKER_FEE = 0.0004;
const DEFAULT_TIMEOUT_MS = 6000;

async function fetchWithRetry429(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status !== 429) return res;
  await res.body?.cancel().catch(() => {});
  const rawRetry = res.headers.get('retry-after');
  let baseMs = 1000;
  if (rawRetry !== null && rawRetry.trim() !== '') {
    const sec = Number(rawRetry);
    if (Number.isFinite(sec) && sec >= 0) {
      baseMs = Math.min(sec * 1000, 4000);
    } else {
      const dateMs = Date.parse(rawRetry);
      if (Number.isFinite(dateMs)) baseMs = Math.max(0, Math.min(dateMs - Date.now(), 4000));
    }
  }
  const jitterMs = baseMs === 0 ? 0 : Math.floor(Math.random() * 400);
  if (baseMs + jitterMs > 0) {
    await new Promise((r) => setTimeout(r, Math.min(baseMs + jitterMs, 4500)));
  }
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

function parseStrictFinite(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

async function fetchHyperliquidFunding(
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<VenueFundingQuoteInput[]> {
  const res = await fetchWithRetry429(
    fetchImpl,
    'https://api.hyperliquid.xyz/info',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }) },
    timeoutMs,
  );
  if (!res.ok) throw new Error(`hyperliquid HTTP ${res.status}`);
  const payload = (await res.json()) as unknown;
  if (!Array.isArray(payload) || payload.length < 2) return [];
  const meta = payload[0] as { universe?: unknown };
  const ctxs = payload[1] as unknown;
  if (!Array.isArray(meta?.universe) || !Array.isArray(ctxs)) return [];
  const wanted = new Set(['BTC', 'ETH', 'SOL']);
  const out: VenueFundingQuoteInput[] = [];
  for (let i = 0; i < Math.min(meta.universe.length, ctxs.length); i++) {
    const u = meta.universe[i] as { name?: unknown } | null;
    const c = ctxs[i] as { funding?: unknown; markPx?: unknown } | null;
    const coin = String(u?.name ?? '').toUpperCase();
    if (!wanted.has(coin)) continue;
    const fundingRate = parseStrictFinite(c?.funding);
    const markPrice = parseStrictFinite(c?.markPx);
    if (fundingRate === null || markPrice === null || markPrice <= 0) continue;
    out.push({
      venueId: 'hyperliquid',
      symbol: `${coin}-PERP`,
      fundingRate,
      fundingIntervalHours: 1,
      markPrice,
      takerFeeRate: HL_TAKER_FEE,
    });
  }
  return out;
}

async function fetchBinanceFunding(
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<VenueFundingQuoteInput[]> {
  const res = await fetchWithRetry429(fetchImpl, 'https://fapi.binance.com/fapi/v1/premiumIndex', undefined, timeoutMs);
  if (!res.ok) throw new Error(`binance-fapi HTTP ${res.status}`);
  const rows = (await res.json()) as unknown;
  if (!Array.isArray(rows)) return [];
  const map: Record<string, string> = { BTCUSDT: 'BTC-PERP', ETHUSDT: 'ETH-PERP', SOLUSDT: 'SOL-PERP' };
  const out: VenueFundingQuoteInput[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as { symbol?: unknown; lastFundingRate?: unknown; markPrice?: unknown };
    const sym = map[String(r.symbol ?? '').toUpperCase()];
    if (!sym) continue;
    const fundingRate = parseStrictFinite(r.lastFundingRate);
    const markPrice = parseStrictFinite(r.markPrice);
    if (fundingRate === null || markPrice === null || markPrice <= 0) continue;
    out.push({
      venueId: 'binance',
      symbol: sym,
      fundingRate,
      fundingIntervalHours: 8,
      markPrice,
      takerFeeRate: BINANCE_TAKER_FEE,
    });
  }
  return out;
}

async function fetchBinanceCloseMap(
  fetchImpl: FetchLike,
  symbol: string,
  limit: number,
  timeoutMs: number,
): Promise<Map<number, number>> {
  const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=${limit}`;
  const res = await fetchWithRetry429(fetchImpl, url, undefined, timeoutMs);
  if (!res.ok) throw new Error(`binance-spot ${symbol} HTTP ${res.status}`);
  const rows = (await res.json()) as unknown;
  const out = new Map<number, number>();
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 5) continue;
    const openTime = parseStrictFinite(r[0]);
    const close = parseStrictFinite(r[4]);
    if (openTime !== null && close !== null && close > 0) out.set(openTime, close);
  }
  return out;
}

export async function fetchLiveMultiAssetFeed(opts?: {
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}): Promise<LiveMultiAssetFeedResult> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1000, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const venuesLoaded: string[] = [];
  const warnings: string[] = [];
  const fundingQuotes: VenueFundingQuoteInput[] = [];

  const [hlRes, bnRes, btcRes, ethRes] = await Promise.allSettled([
    fetchHyperliquidFunding(fetchImpl, timeoutMs),
    fetchBinanceFunding(fetchImpl, timeoutMs),
    fetchBinanceCloseMap(fetchImpl, 'BTCUSDT', 24, timeoutMs),
    fetchBinanceCloseMap(fetchImpl, 'ETHUSDT', 24, timeoutMs),
  ]);

  if (hlRes.status === 'fulfilled' && hlRes.value.length > 0) {
    fundingQuotes.push(...hlRes.value);
    venuesLoaded.push('hyperliquid');
  } else {
    warnings.push(`hyperliquid: ${hlRes.status === 'rejected' ? String(hlRes.reason) : 'empty'}`);
  }

  if (bnRes.status === 'fulfilled' && bnRes.value.length > 0) {
    fundingQuotes.push(...bnRes.value);
    venuesLoaded.push('binance-fapi');
  } else {
    warnings.push(`binance-fapi: ${bnRes.status === 'rejected' ? String(bnRes.reason) : 'empty'}`);
  }

  const btcMap = btcRes.status === 'fulfilled' ? btcRes.value : new Map<number, number>();
  const ethMap = ethRes.status === 'fulfilled' ? ethRes.value : new Map<number, number>();
  if (btcMap.size > 0 && ethMap.size > 0) {
    venuesLoaded.push('binance-spot');
  } else {
    if (btcRes.status === 'rejected') warnings.push(`binance-spot-btc: ${String(btcRes.reason)}`);
    else if (btcMap.size === 0) warnings.push('binance-spot-btc: empty');
    if (ethRes.status === 'rejected') warnings.push(`binance-spot-eth: ${String(ethRes.reason)}`);
    else if (ethMap.size === 0) warnings.push('binance-spot-eth: empty');
  }

  const btcTimes = [...btcMap.keys()].sort((a, b) => a - b);
  const recentMarketReturns: number[] = [];
  for (let i = 1; i < btcTimes.length; i++) {
    const prev = btcMap.get(btcTimes[i - 1]!)!;
    const curr = btcMap.get(btcTimes[i]!)!;
    recentMarketReturns.push(Number(Math.log(curr / prev).toFixed(6)));
  }

  const pairSeries: Array<{ priceY: number; priceX: number }> = [];
  for (const ts of btcTimes) {
    const ethClose = ethMap.get(ts);
    if (ethClose !== undefined) {
      pairSeries.push({ priceY: ethClose, priceX: btcMap.get(ts)! });
    }
  }

  return {
    ok: venuesLoaded.length > 0,
    fetchedAtIso: new Date().toISOString(),
    venuesLoaded,
    warnings,
    fundingQuotes,
    recentMarketReturns,
    pairLabel: 'ETH/BTC',
    pairSeries,
  };
}
