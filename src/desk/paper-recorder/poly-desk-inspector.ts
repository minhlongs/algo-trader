/**
 * PolyKit Deterministic Desk Inspector — zero-LLM market microstructure,
 * dynamic fee, UMA resolution trap, theme classification, and clean news digest.
 * Keeps all HTTP data extraction deterministic (<1.5KB output).
 */

import {
  calcTakerFee,
  classifyMarketCategory,
  type PolymarketCategory,
} from '../polymarket/polymarket-fee-calculator';
import {
  defaultClobMarketFetcher,
  defaultGammaDescFetcher,
  defaultClobBookFetcher,
  defaultTapeFetcher,
} from './poly-desk-inspector-fetchers';
import type {
  RawBookLevel, VwapSideSummary, RawDataApiTrade, MarketTapeSummary,
  UmaTrapFlag, UmaResolutionScan, MarketInspectionReport, ClobMarketMeta, InspectMarketOptions,
} from './poly-desk-inspector-types';
import { inferMarketTheme, scanUmaResolutionTraps } from './poly-desk-inspector-types';

// Re-export types, analysis functions, and news digest API for backward compatibility
export type {
  RawBookLevel, VwapSideSummary, RawDataApiTrade, MarketTapeSummary,
  UmaTrapFlag, UmaResolutionScan, MarketInspectionReport, ClobMarketMeta, InspectMarketOptions,
};
export { inferMarketTheme, scanUmaResolutionTraps };
export { fetchCleanNewsDigest } from './poly-desk-inspector-fetchers';

/** Sort bids descending by numeric price (live CLOB returns ascending). */
export function computeBestBid(rawBids: RawBookLevel[] = []): number | null {
  const valid = rawBids
    .map((b) => ({ price: Number(b.price), size: Number(b.size) }))
    .filter((b) => Number.isFinite(b.price) && b.price > 0 && b.price < 1 && Number.isFinite(b.size) && b.size > 0)
    .sort((a, b) => b.price - a.price);
  return valid.length > 0 ? Number(valid[0].price.toFixed(4)) : null;
}

/**
 * Coerce a caller-supplied USD target to a finite, non-negative number.
 * NaN/Infinity/negative/absent inputs (hostile CLI flags, corrupted sizing
 * output) must never leak non-finite values into unfilledUsd/filledUsd —
 * they collapse to 0, which routes into the empty-book branch below.
 */
function sanitizeTargetUsd(targetUsd: number): number {
  const n = Number(targetUsd);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Coerce a caller-supplied minimum edge to a finite, non-negative fraction.
 * A NaN/negative minEdge must never produce a NaN or negative
 * minRequiredWinProb (the CLI prints it as the pWin hurdle — a negative
 * hurdle would green-light any price).
 */
function sanitizeMinEdge(minEdge: number): number {
  const n = Number(minEdge);
  if (!Number.isFinite(n)) return n > 0 ? 1 : 0; // Infinity -> conservative cap; NaN/negative -> 0
  return n > 0 ? n : 0;
}

/** Walk ask levels sorted ASCENDING by price (live CLOB returns descending). */
export function computeOrderbookVwap(
  rawAsks: RawBookLevel[] = [],
  targetUsd = 50,
  opts: { rawBids?: RawBookLevel[]; category?: PolymarketCategory; minEdge?: number } = {},
): VwapSideSummary {
  const bids = (opts.rawBids ?? [])
    .map((b) => ({ price: Number(b.price), size: Number(b.size) }))
    .filter((b) => Number.isFinite(b.price) && b.price > 0 && b.price < 1 && Number.isFinite(b.size) && b.size > 0)
    .sort((a, b) => b.price - a.price);
  const bestBid = bids.length > 0 ? Number(bids[0].price.toFixed(4)) : null;
  const bidDepthWithin4cUsd =
    bids.length > 0
      ? Number(
          bids
            .filter((b) => b.price >= bids[0].price - 0.040001)
            .reduce((sum, b) => sum + b.price * b.size, 0)
            .toFixed(2),
        )
      : 0;
  const category = opts.category ?? 'politics';
  const minEdge = sanitizeMinEdge(opts.minEdge ?? 0.05);

  const asks = rawAsks
    .map((a) => ({ price: Number(a.price), size: Number(a.size) }))
    .filter((a) => Number.isFinite(a.price) && a.price > 0 && a.price < 1 && Number.isFinite(a.size) && a.size > 0)
    .sort((a, b) => a.price - b.price);

  const target = sanitizeTargetUsd(targetUsd);
  if (asks.length === 0 || !(target > 0)) {
    const emptyObi = bidDepthWithin4cUsd > 0 ? 1 : 0;
    return {
      bestBid,
      bestAsk: null,
      spread: null,
      vwapPrice: null,
      filledUsd: 0,
      filledShares: 0,
      unfilledUsd: target,
      sufficientDepth: false,
      depthWithin4cUsd: 0,
      bidDepthWithin4cUsd,
      obi4c: emptyObi,
      microPrice: null,
      microLeadBps: 0,
      executionRegime: 'PASSIVE_SNIPER_ONLY',
      slippageBps: 0,
      takerFeeRate: 0,
      effectiveCostWithFee: null,
      minRequiredWinProb: null,
    };
  }

  const bestAsk = Number(asks[0].price.toFixed(4));
  const spread = bestBid !== null ? Number(Math.max(0, bestAsk - bestBid).toFixed(4)) : null;
  const depthWithin4cUsd = Number(
    asks
      .filter((a) => a.price <= bestAsk + 0.040001)
      .reduce((sum, a) => sum + a.price * a.size, 0)
      .toFixed(2),
  );
  const obiDenom = bidDepthWithin4cUsd + depthWithin4cUsd;
  const obi4c = obiDenom > 0 ? Number(((bidDepthWithin4cUsd - depthWithin4cUsd) / obiDenom).toFixed(3)) : 0;

  let microPrice: number | null = null;
  let microLeadBps = 0;
  if (bids.length > 0) {
    const bidSz = bids[0].size;
    const askSz = asks[0].size;
    if (bidSz + askSz > 0) {
      microPrice = Number(((bids[0].price * askSz + asks[0].price * bidSz) / (bidSz + askSz)).toFixed(4));
      microLeadBps = Math.round((microPrice - (bids[0].price + asks[0].price) / 2) * 10_000);
    }
  }

  let remainingUsd = target;
  let filledUsd = 0;
  let filledShares = 0;
  for (const lvl of asks) {
    if (remainingUsd <= 1e-6) break;
    const lvlMaxUsd = lvl.price * lvl.size;
    if (lvlMaxUsd <= remainingUsd + 1e-9) {
      filledUsd += lvlMaxUsd;
      filledShares += lvl.size;
      remainingUsd -= lvlMaxUsd;
    } else {
      const shares = remainingUsd / lvl.price;
      filledUsd += remainingUsd;
      filledShares += shares;
      remainingUsd = 0;
    }
  }

  const vwapRaw = filledShares > 0 ? filledUsd / filledShares : null;
  const vwapPrice = vwapRaw !== null ? Number(vwapRaw.toFixed(4)) : null;
  const slippageBps =
    vwapRaw !== null ? Math.max(0, Math.round((vwapRaw - asks[0].price) * 10_000)) : 0;
  const takerFeeRate = vwapPrice !== null ? Number(calcTakerFee(category, vwapPrice).toFixed(4)) : 0;
  const effectiveCostWithFee =
    vwapRaw !== null
      ? Math.min(0.999, Number((vwapRaw * (1 + takerFeeRate)).toFixed(4)))
      : null;
  const minRequiredWinProb =
    effectiveCostWithFee !== null
      ? Math.min(0.995, Number((effectiveCostWithFee + minEdge).toFixed(4)))
      : null;
  const sufficientDepth = remainingUsd <= 0.05;
  const executionRegime: VwapSideSummary['executionRegime'] =
    sufficientDepth && slippageBps <= 120 && (spread === null || spread <= 0.035)
      ? 'TAKER_OK'
      : 'PASSIVE_SNIPER_ONLY';

  return {
    bestBid,
    bestAsk,
    spread,
    vwapPrice,
    filledUsd: Number(filledUsd.toFixed(2)),
    filledShares: Number(filledShares.toFixed(2)),
    unfilledUsd: Number(Math.max(0, remainingUsd).toFixed(2)),
    sufficientDepth,
    depthWithin4cUsd,
    bidDepthWithin4cUsd,
    obi4c,
    microPrice,
    microLeadBps,
    executionRegime,
    slippageBps,
    takerFeeRate,
    effectiveCostWithFee,
    minRequiredWinProb,
  };
}

/** Summarize recent taker/maker trade flow from Data API v2. */
export async function fetchMarketTapeSummary(
  conditionId: string,
  opts: { now?: number; tapeFetcher?: (conditionId: string) => Promise<RawDataApiTrade[]> } = {},
): Promise<MarketTapeSummary> {
  const now = opts.now ?? Date.now();
  const fetcher = opts.tapeFetcher ?? defaultTapeFetcher;
  const trades = await fetcher(conditionId);

  let yesAggressiveUsd = 0;
  let noAggressiveUsd = 0;
  let whalePrints500Count = 0;
  let largestPrintUsd = 0;
  let latestTsMs = 0;
  let tradeCount = 0;

  for (const t of trades) {
    const size = Number(t.size);
    const price = Number(t.price);
    if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(price) || price <= 0 || price >= 1) {
      continue;
    }
    tradeCount++;
    const notional = size * price;
    if (notional > largestPrintUsd) largestPrintUsd = notional;
    if (notional >= 500) whalePrints500Count++;

    const rawTs = Number(t.timestamp);
    if (Number.isFinite(rawTs) && rawTs > 0) {
      const tsMs = rawTs < 1e12 ? rawTs * 1000 : rawTs;
      if (tsMs > latestTsMs) latestTsMs = tsMs;
    }

    const side = String(t.side ?? '').trim().toUpperCase();
    const outcome = String(t.outcome ?? '').trim().toLowerCase();
    if (outcome === 'yes') {
      if (side === 'BUY') yesAggressiveUsd += notional;
      else if (side === 'SELL') noAggressiveUsd += notional;
    } else if (outcome === 'no') {
      if (side === 'BUY') noAggressiveUsd += notional;
      else if (side === 'SELL') yesAggressiveUsd += notional;
    }
  }

  const totalFlow = yesAggressiveUsd + noAggressiveUsd;
  const tapeImbalance =
    totalFlow > 0 ? Number(((yesAggressiveUsd - noAggressiveUsd) / totalFlow).toFixed(3)) : 0;
  const dominantSide: MarketTapeSummary['dominantSide'] =
    tapeImbalance >= 0.15 ? 'YES' : tapeImbalance <= -0.15 ? 'NO' : 'NEUTRAL';
  const lastTradeAgeSec =
    latestTsMs > 0 ? Math.max(0, Math.round((now - latestTsMs) / 1000)) : null;

  return {
    tradeCount,
    yesAggressiveUsd: Number(yesAggressiveUsd.toFixed(2)),
    noAggressiveUsd: Number(noAggressiveUsd.toFixed(2)),
    tapeImbalance,
    whalePrints500Count,
    largestPrintUsd: Number(largestPrintUsd.toFixed(2)),
    dominantSide,
    lastTradeAgeSec,
  };
}

/** Inspect live CLOB orderbook VWAP, dynamic fee, and UMA resolution traps. */
export async function inspectMarketLive(
  conditionId: string,
  opts: InspectMarketOptions = {},
): Promise<MarketInspectionReport> {
  const sizeUsd = opts.sizeUsd ?? 50;
  const now = opts.now ?? Date.now();
  const minEdge = opts.minEdge ?? 0.05;
  const fetchMarket = opts.clobMarketFetcher ?? defaultClobMarketFetcher;
  const fetchGamma = opts.gammaDescriptionFetcher ?? defaultGammaDescFetcher;
  const fetchBook = opts.clobBookFetcher ?? defaultClobBookFetcher;
  const shouldFetchTape = Boolean(opts.includeTape || opts.tapeFetcher);

  const [clobMeta, gammaMeta] = await Promise.all([
    fetchMarket(conditionId),
    fetchGamma(conditionId),
  ]);

  if (!clobMeta) {
    throw new Error(`CLOB market not found or unreachable for conditionId=${conditionId}`);
  }

  const question = (clobMeta.question || gammaMeta?.question || '').trim();
  const description = (clobMeta.description || gammaMeta?.description || '').trim();
  const endDateIso = gammaMeta?.endDate || clobMeta.end_date_iso || null;
  const endMs = endDateIso ? Date.parse(endDateIso) : NaN;
  const hoursToExpiry =
    Number.isFinite(endMs) ? Number(((endMs - now) / 3_600_000).toFixed(1)) : null;
  const velocityDays =
    hoursToExpiry !== null ? Number(Math.max(0.25, hoursToExpiry / 24).toFixed(2)) : null;

  const tokens = clobMeta.tokens ?? [];
  const yesTok = tokens.find((t) => t.outcome.trim().toLowerCase() === 'yes');
  const noTok = tokens.find((t) => t.outcome.trim().toLowerCase() === 'no');
  if (!yesTok || !noTok) {
    throw new Error(`Market ${conditionId} is not a standard Yes/No binary market`);
  }

  const [yesBook, noBook, tape] = await Promise.all([
    fetchBook(yesTok.token_id),
    fetchBook(noTok.token_id),
    shouldFetchTape
      ? fetchMarketTapeSummary(conditionId, { now, tapeFetcher: opts.tapeFetcher })
      : Promise.resolve(null),
  ]);

  const category = classifyMarketCategory(`${question} ${description}`);
  const yes = computeOrderbookVwap(yesBook?.asks ?? [], sizeUsd, {
    rawBids: yesBook?.bids ?? [],
    category,
    minEdge,
  });
  const no = computeOrderbookVwap(noBook?.asks ?? [], sizeUsd, {
    rawBids: noBook?.bids ?? [],
    category,
    minEdge,
  });
  const uma = scanUmaResolutionTraps(question, description, endDateIso, now);

  return {
    conditionId,
    question,
    description,
    endDateIso,
    hoursToExpiry,
    velocityDays,
    category,
    theme: uma.theme,
    targetSizeUsd: sizeUsd,
    yesTokenId: yesTok.token_id,
    noTokenId: noTok.token_id,
    yes,
    no,
    uma,
    tape,
  };
}

