/**
 * poly-vwap-book-walker.ts — Deterministic multi-level VWAP order-book walker.
 *
 * Mirrors `poly-desk-inspector.ts` VWAP math for share-denominated walks
 * (e.g., NegRisk multi-leg bundle pricing) and USD depth aggregation.
 */

export interface BookLevelInput {
  readonly price: string | number;
  readonly size: string | number;
}

export interface VwapWalkResult {
  /** Volume-weighted average execution price across filled levels (0 when unfilled). */
  readonly vwap: number;
  /** Total shares filled up to `targetShares`. */
  readonly filledShares: number;
  /** Total USD spent across filled levels. */
  readonly filledUsd: number;
  /** Probability-space slippage in bps relative to best ask (`(vwap - bestAsk) * 10_000`). */
  readonly slippageBps: number;
  /** True when `filledShares` satisfies `targetShares` within float epsilon. */
  readonly sufficientDepth: boolean;
  /** Total available shares across all valid levels on this side of the book. */
  readonly totalAvailableShares: number;
}

interface ParsedLevel {
  readonly price: number;
  readonly size: number;
}

function parseSortedAskLevels(levels: ReadonlyArray<BookLevelInput>): ParsedLevel[] {
  const parsed: ParsedLevel[] = [];
  for (const lv of levels) {
    const price = typeof lv.price === 'number' ? lv.price : parseFloat(lv.price);
    const size = typeof lv.size === 'number' ? lv.size : parseFloat(lv.size);
    if (Number.isFinite(price) && price > 0 && price < 1 && Number.isFinite(size) && size > 0) {
      parsed.push({ price, size });
    }
  }
  parsed.sort((a, b) => a.price - b.price);
  return parsed;
}

/**
 * Walk an ask ladder ascending by price to fill `targetShares`.
 * Treats a single-level book as a 1-element ladder.
 */
export function walkBookVwap(
  levels: ReadonlyArray<BookLevelInput>,
  targetShares: number,
): VwapWalkResult {
  const sorted = parseSortedAskLevels(levels);
  let totalAvailableShares = 0;
  for (const lv of sorted) {
    totalAvailableShares += lv.size;
  }

  if (sorted.length === 0 || !Number.isFinite(targetShares) || targetShares <= 0) {
    return {
      vwap: 0,
      filledShares: 0,
      filledUsd: 0,
      slippageBps: 0,
      sufficientDepth: false,
      totalAvailableShares,
    };
  }

  let remainingShares = targetShares;
  let filledShares = 0;
  let filledUsd = 0;

  for (const lv of sorted) {
    if (remainingShares <= 1e-9) break;
    const take = Math.min(remainingShares, lv.size);
    filledShares += take;
    filledUsd += take * lv.price;
    remainingShares -= take;
  }

  const vwap = filledShares > 0 ? filledUsd / filledShares : 0;
  const bestAsk = sorted[0].price;
  const slippageBps =
    filledShares > 0 ? Math.max(0, Math.round((vwap - bestAsk) * 10_000)) : 0;
  const sufficientDepth = remainingShares <= 1e-6;

  return {
    vwap,
    filledShares,
    filledUsd,
    slippageBps,
    sufficientDepth,
    totalAvailableShares,
  };
}

/**
 * Compute displayed USD depth across valid levels (`sum(price * size)`).
 * When `maxPriceFromTouch` is provided, only levels within `bestPrice + maxPriceFromTouch`
 * are included so deep resting tail asks do not inflate near-touch liquidity.
 */
export function computeDisplayedDepthUsd(
  levels: ReadonlyArray<BookLevelInput>,
  maxPriceFromTouch?: number,
): number {
  const sorted = parseSortedAskLevels(levels);
  if (sorted.length === 0) return 0;
  const capPrice =
    typeof maxPriceFromTouch === 'number' && Number.isFinite(maxPriceFromTouch) && maxPriceFromTouch >= 0
      ? sorted[0].price + maxPriceFromTouch
      : Number.POSITIVE_INFINITY;
  let depthUsd = 0;
  for (const lv of sorted) {
    if (lv.price <= capPrice + 1e-12) {
      depthUsd += lv.price * lv.size;
    }
  }
  return depthUsd;
}

/**
 * Walk multiple leg ask ladders simultaneously in ascending price slices,
 * stopping before any marginal slice whose total cost (+ optional marginal fees)
 * reaches or exceeds `guaranteedPayoutPusd`. Prevents deep resting tail asks
 * (e.g. 0.95-0.99) from masking or diluting genuine top-of-book arbs.
 */
export function findProfitableBundlePrefixShares(
  legAsks: ReadonlyArray<ReadonlyArray<BookLevelInput>>,
  guaranteedPayoutPusd: number,
  maxShares: number = Number.POSITIVE_INFINITY,
  marginalFeePerShare?: (legIndex: number, price: number) => number,
): number {
  if (legAsks.length === 0 || !Number.isFinite(guaranteedPayoutPusd) || guaranteedPayoutPusd <= 0) {
    return 0;
  }
  if (maxShares <= 0) return 0;

  const sortedLegs = legAsks.map((levels) => parseSortedAskLevels(levels));
  if (sortedLegs.some((lv) => lv.length === 0)) return 0;

  const indices = sortedLegs.map(() => 0);
  const remaining = sortedLegs.map((lv) => lv[0].size);
  let taken = 0;

  while (taken < maxShares - 1e-9) {
    let marginalCost = 0;
    let slice = maxShares - taken;

    for (let i = 0; i < sortedLegs.length; i += 1) {
      const idx = indices[i];
      if (idx >= sortedLegs[i].length) return taken;
      const price = sortedLegs[i][idx].price;
      const fee = marginalFeePerShare ? marginalFeePerShare(i, price) : 0;
      marginalCost += price + fee;
      if (remaining[i] < slice) slice = remaining[i];
    }

    if (marginalCost >= guaranteedPayoutPusd - 1e-12) break;
    if (!(slice > 1e-9)) break;

    taken += slice;
    for (let i = 0; i < sortedLegs.length; i += 1) {
      remaining[i] -= slice;
      if (remaining[i] <= 1e-9) {
        indices[i] += 1;
        if (indices[i] < sortedLegs[i].length) {
          remaining[i] = sortedLegs[i][indices[i]].size;
        } else {
          remaining[i] = 0;
        }
      }
    }
  }

  return taken;
}
