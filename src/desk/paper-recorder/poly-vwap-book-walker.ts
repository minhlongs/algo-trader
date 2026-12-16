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

/** Compute total displayed USD depth across valid levels (`sum(price * size)`). */
export function computeDisplayedDepthUsd(levels: ReadonlyArray<BookLevelInput>): number {
  let depthUsd = 0;
  for (const lv of levels) {
    const price = typeof lv.price === 'number' ? lv.price : parseFloat(lv.price);
    const size = typeof lv.size === 'number' ? lv.size : parseFloat(lv.size);
    if (Number.isFinite(price) && price > 0 && price < 1 && Number.isFinite(size) && size > 0) {
      depthUsd += price * size;
    }
  }
  return depthUsd;
}
