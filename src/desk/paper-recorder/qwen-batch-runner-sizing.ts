/**
 * Qwen Batch Runner — spread-aware executable pricing & Quarter-Kelly sizing
 * companion (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts.
 */

import type { GammaBinaryMarket } from './qwen-batch-runner-types';

export function computeExecutableEntry(
  market: GammaBinaryMarket,
  estProbability: number,
): { side: 'YES' | 'NO'; entryPrice: number; pWin: number; netEdge: number } {
  const side: 'YES' | 'NO' = estProbability > market.yesPrice ? 'YES' : 'NO';

  if (side === 'YES') {
    const execPrice =
      market.bestAsk != null &&
      market.bestAsk >= market.yesPrice &&
      market.bestAsk - market.yesPrice <= 0.04 &&
      market.bestAsk < 0.96
        ? market.bestAsk
        : market.yesPrice;
    const pWin = estProbability;
    return { side, entryPrice: execPrice, pWin, netEdge: pWin - execPrice };
  }

  const noAsk =
    market.bestBid != null &&
    market.bestBid <= market.yesPrice &&
    market.yesPrice - market.bestBid <= 0.04
      ? Number((1 - market.bestBid).toFixed(4))
      : market.noPrice;
  const execPrice = noAsk > 0.04 && noAsk < 0.96 ? noAsk : market.noPrice;
  const pWin = 1 - estProbability;
  return { side, entryPrice: execPrice, pWin, netEdge: pWin - execPrice };
}

/**
 * Compute Quarter-Kelly stake in USD for buying YES or NO at `entryPrice` with
 * estimated win probability `pWin`. Returns 0 if expected value is non-positive.
 */
export function computeQuarterKellySize(
  pWin: number,
  entryPrice: number,
  bankrollUsd: number,
  minTradeUsd = 10,
  maxTradeUsd = 50,
): number {
  if (!(pWin > 0 && pWin < 1) || !(entryPrice > 0 && entryPrice < 1) || !(bankrollUsd > 0)) {
    return 0;
  }
  const fullKelly = (pWin - entryPrice) / (1 - entryPrice);
  if (!(fullKelly > 0)) return 0;
  const rawSize = bankrollUsd * 0.25 * fullKelly;
  const clamped = Math.min(maxTradeUsd, Math.max(minTradeUsd, rawSize));
  return Math.round(clamped * 100) / 100;
}