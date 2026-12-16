/**
 * Cross-Market Arbitrage Detector
 *
 * Orchestrates the full pipeline:
 *   1. Accept live market prices + dependency graph from Phase 02
 *   2. Compute per-market edge (YES + NO price gap after 2026 CLOB V2 parabolic fees)
 *   3. Build and solve matched-leg ILP model
 *   4. Validate and return a MultiLegBasket ready for execution
 */

import { logger } from '../../shared/utils/logger';
import type { DependencyGraph, MarketRelationship } from '../../shared/types/semantic-relationships';
import { RelationType } from '../../shared/types/semantic-relationships';
import type { MarketOpportunity, ILPSolverConfig, MultiLegBasket } from '../../shared/types/ilp-types';
import {
  calcTakerFeePerShare,
  type PolymarketFeeSchedule,
} from '../polymarket/polymarket-fee-calculator';
import { solveILP } from './integer-programming-solver';
import { buildValidatedBasket, formatBasketSummary } from './multi-leg-basket';
import { buildSolverConfig } from './ilp-constraint-builder';

// ── Raw price input ───────────────────────────────────────────────────────

/** Raw Polymarket price data for a single market */
export interface MarketPrice {
  marketId: string;
  question: string;
  yesPrice: number;
  noPrice: number;
  /** Available liquidity in USDC */
  liquidity: number;
  /** Optional market-specific CLOB V2 fee schedule (defaults to standard 2026 parabolic curve) */
  feeSchedule?: PolymarketFeeSchedule;
}

// ── Edge computation (2026 CLOB V2 Parabolic Fee Model) ───────────────────

/**
 * Default 2026 CLOB V2 parabolic fee schedule (rate=0.04, exponent=1).
 * At p=0.50: 0.04 * 0.25 = $0.01/share per leg; near extremes (p=0.05): $0.0019/share.
 */
export const DEFAULT_CLOB_V2_FEE_SCHEDULE: PolymarketFeeSchedule = Object.freeze({
  exponent: 1,
  rate: 0.04,
  takerOnly: true,
  rebateRate: 0.20,
}) as PolymarketFeeSchedule;

/**
 * Compute combined CLOB V2 taker fee per matched YES+NO share pair.
 */
export function computeClobV2BinaryFee(
  yesPrice: number,
  noPrice: number,
  schedule: PolymarketFeeSchedule = DEFAULT_CLOB_V2_FEE_SCHEDULE,
): number {
  return (
    calcTakerFeePerShare(schedule, yesPrice) +
    calcTakerFeePerShare(schedule, noPrice)
  );
}

/**
 * Compute expected net edge for a binary market using the 2026 CLOB V2 parabolic fee model.
 * Edge = (1 - yesPrice - noPrice) - (takerFee(yesPrice) + takerFee(noPrice)).
 * Positive edge = YES+NO < 1.0 after parabolic taker fees.
 */
export function computeEdge(price: MarketPrice): number {
  const schedule = price.feeSchedule ?? DEFAULT_CLOB_V2_FEE_SCHEDULE;
  const totalFee = computeClobV2BinaryFee(price.yesPrice, price.noPrice, schedule);
  return 1.0 - price.yesPrice - price.noPrice - totalFee;
}

/** Convert raw prices to MarketOpportunity objects with computed edge */
function pricesToOpportunities(prices: MarketPrice[]): MarketOpportunity[] {
  return prices.map(p => ({
    marketId: p.marketId,
    question: p.question,
    yesPrice: p.yesPrice,
    noPrice: p.noPrice,
    expectedEdge: computeEdge(p),
    liquidity: p.liquidity,
  }));
}

// ── Correlation penalty ───────────────────────────────────────────────────

/**
 * Apply a conservative liquidity penalty to mutually exclusive markets.
 * MUTUAL_EXCLUSION pairs cannot both pay out, so reduce effective liquidity
 * to avoid over-allocating to correlated bets.
 */
function applyCorrelationPenalties(
  opportunities: MarketOpportunity[],
  graph: DependencyGraph,
): MarketOpportunity[] {
  const mutualExclusionPairs = new Set<string>();
  const exclusions = graph.relationships.filter(
    (r: MarketRelationship) => r.type === RelationType.MUTUAL_EXCLUSION && r.confidence > 0.7,
  );

  for (const rel of exclusions) {
    mutualExclusionPairs.add(rel.marketA);
    mutualExclusionPairs.add(rel.marketB);
  }

  return opportunities.map(op => {
    if (mutualExclusionPairs.has(op.marketId)) {
      return { ...op, liquidity: op.liquidity * 0.5 };
    }
    return op;
  });
}

// ── Main detector ─────────────────────────────────────────────────────────

export interface DetectorResult {
  basket: MultiLegBasket | null;
  opportunitiesScanned: number;
  solveTimeMs: number;
}

/**
 * Detect and solve cross-market arbitrage opportunities.
 *
 * @param prices - Live YES/NO prices for all markets to consider
 * @param graph  - Dependency graph from Phase 02 (used for correlation penalty)
 * @param configOverrides - Optional config overrides (budget, thresholds, etc.)
 */
export function detectCrossMarketArbitrage(
  prices: MarketPrice[],
  graph: DependencyGraph,
  configOverrides: Partial<ILPSolverConfig> = {},
): DetectorResult {
  // Fees are already deducted via 2026 CLOB V2 parabolic fee model in computeEdge(),
  // so default solver feeRate to 0 unless explicitly overridden by caller.
  const config = buildSolverConfig({
    feeRate: 0,
    ...configOverrides,
  });

  logger.info('[CrossMarketDetector] Starting detection', {
    markets: prices.length,
    graphRelationships: graph.relationships.length,
    budget: config.budgetUsdc,
  });

  // Step 1: Compute edge for all markets using CLOB V2 parabolic fees
  const opportunities = pricesToOpportunities(prices);

  // Step 2: Apply correlation penalties from dependency graph
  const adjusted = applyCorrelationPenalties(opportunities, graph);

  // Step 3: Solve matched-leg ILP
  const result = solveILP(adjusted, config);

  // Step 4: Validate and build basket
  const basket = buildValidatedBasket(result, config);

  if (basket) {
    logger.info('[CrossMarketDetector] Basket ready', { summary: formatBasketSummary(basket) });
  } else {
    logger.info('[CrossMarketDetector] No valid basket — no actionable arbitrage found');
  }

  return {
    basket,
    opportunitiesScanned: adjusted.length,
    solveTimeMs: result.solveTimeMs,
  };
}
