/**
 * Qwen Batch Runner — Zero-KV-Eviction Market Radar companion
 * (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts.
 */

import type { SqlitePaperStore } from './sqlite-paper-store';
import { resolveOpenPaperTrades } from './resolution-tracker';
import { inferMarketTheme } from './poly-desk-inspector';
import type {
  CryptoSpotSnapshot,
  GammaBinaryMarket,
  MarketRadarOptions,
  MarketRadarReport,
} from './qwen-batch-runner-types';
import { resolveDefaults } from './qwen-batch-runner-defaults';
import { fetchLiquidBinaryMarkets } from './qwen-batch-runner-gamma';
import { enrichMarketsWithNews, fetchMarketNewsHeadlines } from './qwen-batch-runner-news';
import { computeCatalystScore } from './qwen-batch-runner-triage';

/**
 * Fetch live crypto USD spot prices from Coinbase public spot endpoint in parallel.
 * Fails gracefully per symbol (omitting unavailable feeds) so offline runs keep going.
 */
export async function fetchCryptoSpotPrices(
  symbols: string[] = ['BTC', 'ETH', 'SOL'],
): Promise<CryptoSpotSnapshot> {
  const results = await Promise.allSettled(
    symbols.map(async (rawSym) => {
      const sym = rawSym.trim().toUpperCase();
      const resp = await fetch(`https://api.coinbase.com/v2/prices/${encodeURIComponent(sym)}-USD/spot`, {
        headers: { 'User-Agent': 'algo-trader/3.1' },
        signal: AbortSignal.timeout(3_500),
      });
      if (!resp.ok) return null;
      const body = (await resp.json()) as { data?: { amount?: string } };
      const price = Number(body?.data?.amount);
      if (!Number.isFinite(price) || price <= 0) return null;
      return { sym, price };
    }),
  );

  const out: CryptoSpotSnapshot = {};
  for (const res of results) {
    if (res.status === 'fulfilled' && res.value) {
      out[res.value.sym] = res.value.price;
    }
  }
  return out;
}

/**
 * Zero-LLM market intelligence briefing: settles resolved positions, fetches
 * live crypto spots + liquid tight-spread Gamma markets + breaking RSS news,
 * ranks by catalyst score, and returns top candidates without touching any LLM slot.
 */
export async function runMarketRadar(
  store: SqlitePaperStore,
  opts: MarketRadarOptions = {},
): Promise<MarketRadarReport> {
  const cfg = resolveDefaults(opts);
  const topK = opts.topK ?? 10;

  const resolution = await resolveOpenPaperTrades(store, {
    fetcher: opts.resolutionFetcher,
    now: cfg.now,
  });

  const [fetched, spotPrices] = await Promise.all([
    opts.marketFetcher ? opts.marketFetcher() : fetchLiquidBinaryMarkets(cfg),
    opts.spotFetcher
      ? opts.spotFetcher().catch(() => ({} as CryptoSpotSnapshot))
      : fetchCryptoSpotPrices(),
  ]);

  const candidates = fetched
    .filter((m) => !store.hasOpenTradeForMarket(m.conditionId))
    .slice(0, cfg.maxMarkets);

  const shouldFetchNews =
    cfg.enableNews &&
    (opts.newsFetcher !== undefined || opts.marketFetcher === undefined);
  const newsEnrichedCount =
    shouldFetchNews && candidates.length > 0
      ? await enrichMarketsWithNews(
          candidates,
          opts.newsFetcher ?? ((m: GammaBinaryMarket) => fetchMarketNewsHeadlines(m, cfg.now)),
        )
      : 0;

  const ranked = candidates
    .map((m) => ({
      ...m,
      catalystScore: computeCatalystScore(m),
      theme: inferMarketTheme(m.question, m.description),
    }))
    .sort((a, b) => b.catalystScore - a.catalystScore)
    .slice(0, Math.max(1, topK));

  const stats = store.stats();
  const scorecard = store.scorecard(cfg.now, 2);
  const openCount = store.countOpen();

  return {
    timestamp: new Date(cfg.now).toISOString(),
    spotPrices,
    resolution,
    stats,
    scorecard,
    openCount,
    maxOpenPositions: cfg.maxOpenPositions,
    candidatesFetched: fetched.length,
    newsEnrichedCount,
    candidates: ranked,
  };
}