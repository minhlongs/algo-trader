/**
 * Integer Programming Model Builder & Result Parser
 * Pure LP/MILP model construction and solution parsing helpers for multi-market
 * and combinatorial arbitrage using javascript-lp-solver (pure JS).
 */

import type { ConstraintBound, Model } from 'javascript-lp-solver';
import type { ILPResult, ILPSolverConfig, MarketOpportunity } from '../../shared/types/ilp-types';
import { buildConstraints } from './ilp-constraint-builder';

export const yesKey = (marketId: string): string => `${marketId}_YES`;
export const noKey = (marketId: string): string => `${marketId}_NO`;

// ── Combinatorial MILP Types (A^T z >= b) ────────────────────────────────────

/** A single market in the binary outcome-validity oracle */
export interface OutcomeOracleMarket {
  marketId: string;
  /** Condition / outcome variable IDs belonging to this market (sum(z_m) = 1) */
  conditionIds: string[];
}

/** General linear constraint row: sum_i (a_i * z_i) {>=, <=, =} rhs */
export interface LinearInequalityConstraint {
  id: string;
  coefficients: Record<string, number>;
  rhs: number;
  sense: '>=' | '<=' | '=';
}

/** Structured logical constraint over binary outcome indicators z_i in {0, 1} */
export type LogicalConstraint =
  | { type: 'IMPLICATION'; child: string; parent: string }
  | { type: 'MUTUAL_EXCLUSION'; conditionIds: string[] }
  | { type: 'LINEAR'; constraint: LinearInequalityConstraint };

/** Full combinatorial MILP specification for javascript-lp-solver */
export interface CombinatorialMilpProblem {
  markets: OutcomeOracleMarket[];
  /** Objective coefficients c_i for each conditionId */
  objective: Record<string, number>;
  opType?: 'max' | 'min';
  logicalConstraints?: LogicalConstraint[];
  /** Additional raw A^T z >= b (or <=, =) rows */
  linearConstraints?: LinearInequalityConstraint[];
  timeoutMs?: number;
}

/** Parsed result of solving a CombinatorialMilpProblem */
export interface CombinatorialMilpResult {
  feasible: boolean;
  objectiveValue: number;
  assignment: Record<string, 0 | 1>;
  solveTimeMs: number;
}

// ── Binary Matched-Leg Arbitrage LP ──────────────────────────────────────────

/**
 * Construct the LP model JSON for javascript-lp-solver from eligible markets.
 * Each market contributes two matched variables (YES and NO position sizes)
 * subject to:
 *   - Matched-leg equality: size_YES - size_NO = 0  (size_YES == size_NO)
 *   - Per-market liquidity & exposure cap: size_YES + size_NO <= min(liquidity, budget * maxFraction)
 *   - Global budget: sum(size_YES + size_NO) <= budgetUsdc
 */
export function buildModel(markets: MarketOpportunity[], config: ILPSolverConfig): Model {
  const baseConstraints = buildConstraints(markets, config) ?? {};
  const constraints: Record<string, ConstraintBound> = { ...baseConstraints };
  const variables: Model['variables'] = {};

  for (const market of markets) {
    const netEdge = market.expectedEdge - config.feeRate;
    const sizeCapUsdc = Math.min(
      market.liquidity,
      config.budgetUsdc * config.maxMarketExposureFraction,
    );
    const priceSum = market.yesPrice + market.noPrice;

    if (
      sizeCapUsdc <= 0 ||
      netEdge <= 0 ||
      !(priceSum > 0) ||
      !(market.yesPrice > 0) ||
      !(market.noPrice > 0)
    ) {
      continue;
    }

    const profitPerUsdc = netEdge / priceSum;
    const matchConstraintKey = `match_${market.marketId}`;
    const capConstraintKey = `cap_${market.marketId}`;

    // Enforce matched share counts: yesSize / yesPrice == noSize / noPrice
    // <=> noPrice * yesSize - yesPrice * noSize = 0
    constraints[matchConstraintKey] = { equal: 0 };
    // Enforce per-market combined liquidity and exposure cap
    constraints[capConstraintKey] = { max: sizeCapUsdc };

    variables[yesKey(market.marketId)] = {
      profit: profitPerUsdc,
      budget: 1,
      [`market_${market.marketId}_max`]: 1,
      [capConstraintKey]: 1,
      [matchConstraintKey]: market.noPrice,
    };

    variables[noKey(market.marketId)] = {
      profit: profitPerUsdc,
      budget: 1,
      [`market_${market.marketId}_max`]: 1,
      [capConstraintKey]: 1,
      [matchConstraintKey]: -market.yesPrice,
    };
  }

  return {
    optimize: 'profit',
    opType: 'max',
    constraints,
    variables,
    timeout: config.timeoutMs,
  };
}

// ── Combinatorial MILP Builder (A^T z >= b) ──────────────────────────────────

function toConstraintBound(sense: '>=' | '<=' | '=', rhs: number): ConstraintBound {
  if (sense === '>=') return { min: rhs };
  if (sense === '<=') return { max: rhs };
  return { equal: rhs };
}

/**
 * Construct a pure-JS MILP model for combinatorial outcome-validity and
 * cross-market arbitrage constraints:
 *   - Binary outcome indicators: z_i in {0, 1}
 *   - Per-market simplex: sum(z_m) = 1
 *   - Implication: z_child <= z_parent  (z_child - z_parent <= 0)
 *   - Mutual exclusion: sum(z_group) <= 1
 *   - Arbitrary linear inequalities: A^T z >= b (or <=, =)
 */
export function buildCombinatorialMilpModel(problem: CombinatorialMilpProblem): Model {
  const constraints: Record<string, ConstraintBound> = {};
  const variables: Record<string, Record<string, number>> = {};
  const ints: Record<string, 1> = {};

  // 1. Register all binary variables z_i in {0, 1} and per-market sum(z_m) = 1
  for (const market of problem.markets) {
    const marketSumKey = `market_sum_${market.marketId}`;
    constraints[marketSumKey] = { equal: 1 };

    for (const condId of market.conditionIds) {
      if (!variables[condId]) {
        variables[condId] = {
          obj: problem.objective[condId] ?? 0,
          [`bin_${condId}`]: 1,
        };
        constraints[`bin_${condId}`] = { max: 1 };
        ints[condId] = 1;
      }
      variables[condId][marketSumKey] = (variables[condId][marketSumKey] ?? 0) + 1;
    }
  }

  // Helper to apply a linear constraint row to variables + constraints
  const applyLinearRow = (row: LinearInequalityConstraint): void => {
    constraints[row.id] = toConstraintBound(row.sense, row.rhs);
    for (const [varId, coeff] of Object.entries(row.coefficients)) {
      if (!variables[varId]) {
        variables[varId] = {
          obj: problem.objective[varId] ?? 0,
          [`bin_${varId}`]: 1,
        };
        constraints[`bin_${varId}`] = { max: 1 };
        ints[varId] = 1;
      }
      variables[varId][row.id] = (variables[varId][row.id] ?? 0) + coeff;
    }
  };

  // 2. Apply structured logical constraints
  const logical = problem.logicalConstraints ?? [];
  for (let i = 0; i < logical.length; i++) {
    const item = logical[i];
    if (item.type === 'IMPLICATION') {
      // z_child <= z_parent  <=>  z_parent - z_child >= 0
      applyLinearRow({
        id: `impl_${i}_${item.child}_to_${item.parent}`,
        coefficients: { [item.parent]: 1, [item.child]: -1 },
        rhs: 0,
        sense: '>=',
      });
    } else if (item.type === 'MUTUAL_EXCLUSION') {
      // sum(z_group) <= 1
      const coeffs: Record<string, number> = {};
      for (const cid of item.conditionIds) {
        coeffs[cid] = 1;
      }
      applyLinearRow({
        id: `mutex_${i}`,
        coefficients: coeffs,
        rhs: 1,
        sense: '<=',
      });
    } else if (item.type === 'LINEAR') {
      applyLinearRow(item.constraint);
    }
  }

  // 3. Apply raw linear constraints A^T z >= b
  for (const row of problem.linearConstraints ?? []) {
    applyLinearRow(row);
  }

  return {
    optimize: 'obj',
    opType: problem.opType ?? 'max',
    constraints,
    variables,
    ints,
    timeout: problem.timeoutMs ?? 500,
  };
}

/** Parse solver output into structured ILPResult */
export function parseResult(
  solverOutput: Record<string, number | boolean | undefined>,
  markets: MarketOpportunity[],
  config: ILPSolverConfig,
  startMs: number,
): ILPResult {
  const feasible = Boolean(solverOutput.feasible);
  const positions: ILPResult['positions'] = [];
  let totalCost = 0;
  let totalExpectedProfit = 0;

  if (feasible) {
    const netEdgeMap = new Map(
      markets.map(m => [m.marketId, m.expectedEdge - config.feeRate]),
    );

    for (const market of markets) {
      const netEdge = netEdgeMap.get(market.marketId) ?? 0;
      const priceSum = market.yesPrice + market.noPrice;
      const profitPerUsdc = priceSum > 0 ? netEdge / priceSum : 0;

      const yesSize = Number(solverOutput[yesKey(market.marketId)] ?? 0);
      if (yesSize > 0.001) {
        const profit = yesSize * profitPerUsdc;
        positions.push({ marketId: market.marketId, side: 'YES', size: yesSize, expectedProfit: profit });
        totalCost += yesSize;
        totalExpectedProfit += profit;
      }

      const noSize = Number(solverOutput[noKey(market.marketId)] ?? 0);
      if (noSize > 0.001) {
        const profit = noSize * profitPerUsdc;
        positions.push({ marketId: market.marketId, side: 'NO', size: noSize, expectedProfit: profit });
        totalCost += noSize;
        totalExpectedProfit += profit;
      }
    }
  }

  return {
    positions,
    totalExpectedProfit,
    totalCost,
    feasible,
    solveTimeMs: Date.now() - startMs,
  };
}
