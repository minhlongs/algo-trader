/**
 * Integer Programming Solver — Core ILP & Combinatorial MILP Formulation
 *
 * Wraps javascript-lp-solver (JSON model format) to solve:
 *   1. Matched-leg multi-market binary arbitrage LP (`solveILP`)
 *      with `size_YES == size_NO`, per-market liquidity caps, and global budget.
 *   2. Combinatorial MILP (`solveCombinatorialMilp`) with binary outcome
 *      indicators `z_i in {0, 1}`, per-market simplex `sum(z_m) = 1`,
 *      implications `z_child <= z_parent`, mutual exclusion `sum(z_group) <= 1`,
 *      and arbitrary linear constraints `A^T z >= b`.
 */

import solver from 'javascript-lp-solver';
import { logger } from '../../shared/utils/logger';
import type { ILPResult, ILPSolverConfig, MarketOpportunity } from '../../shared/types/ilp-types';
import { filterEligibleMarkets } from './ilp-constraint-builder';
import {
  buildModel,
  buildCombinatorialMilpModel,
  parseResult,
  yesKey,
  noKey,
  type CombinatorialMilpProblem,
  type CombinatorialMilpResult,
  type LinearInequalityConstraint,
  type LogicalConstraint,
  type OutcomeOracleMarket,
} from './integer-programming-model';

export {
  buildModel,
  buildCombinatorialMilpModel,
  parseResult,
  yesKey,
  noKey,
  type CombinatorialMilpProblem,
  type CombinatorialMilpResult,
  type LinearInequalityConstraint,
  type LogicalConstraint,
  type OutcomeOracleMarket,
};

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Solve the multi-market matched-leg arbitrage LP.
 *
 * Returns an ILPResult with optimal position allocations.
 * Returns feasible=false if no profitable allocation exists within constraints.
 */
export function solveILP(
  markets: MarketOpportunity[],
  config: ILPSolverConfig,
): ILPResult {
  const startMs = Date.now();

  const eligible = filterEligibleMarkets(markets, config);

  if (eligible.length === 0) {
    logger.info('[ILPSolver] No eligible markets — all below min edge threshold');
    return { positions: [], totalExpectedProfit: 0, totalCost: 0, feasible: false, solveTimeMs: 0 };
  }

  logger.debug('[ILPSolver] Solving ILP', { markets: eligible.length, budget: config.budgetUsdc });

  try {
    const model = buildModel(eligible, config);
    const rawResult = solver.Solve(model) as Record<string, number | boolean | undefined>;

    const result = parseResult(rawResult, eligible, config, startMs);

    logger.info('[ILPSolver] Solve complete', {
      feasible: result.feasible,
      positions: result.positions.length,
      profit: result.totalExpectedProfit.toFixed(4),
      cost: result.totalCost.toFixed(2),
      solveTimeMs: result.solveTimeMs,
    });

    return result;
  } catch (err) {
    logger.error('[ILPSolver] Solver error', { error: err instanceof Error ? err.message : String(err) });
    return { positions: [], totalExpectedProfit: 0, totalCost: 0, feasible: false, solveTimeMs: Date.now() - startMs };
  }
}

/**
 * Solve a combinatorial binary MILP (`A^T z >= b`, `z_i in {0, 1}`).
 *
 * Used for outcome-validity oracle checks, implication/mutual-exclusion
 * arbitrage detection, and Frank-Wolfe / combinatorial marginal polytope queries.
 */
export function solveCombinatorialMilp(
  problem: CombinatorialMilpProblem,
): CombinatorialMilpResult {
  const startMs = Date.now();

  if (problem.markets.length === 0) {
    return {
      feasible: false,
      objectiveValue: 0,
      assignment: {},
      solveTimeMs: Date.now() - startMs,
    };
  }

  try {
    const model = buildCombinatorialMilpModel(problem);
    const rawResult = solver.Solve(model) as Record<string, number | boolean | undefined>;
    const feasible = Boolean(rawResult.feasible) && rawResult.isIntegral !== false;

    const assignment: Record<string, 0 | 1> = {};
    if (feasible) {
      for (const market of problem.markets) {
        for (const condId of market.conditionIds) {
          const val = Number(rawResult[condId] ?? 0);
          assignment[condId] = val >= 0.5 ? 1 : 0;
        }
      }
    }

    const objectiveValue = feasible ? Number(rawResult.result ?? 0) : 0;

    return {
      feasible,
      objectiveValue,
      assignment,
      solveTimeMs: Date.now() - startMs,
    };
  } catch (err) {
    logger.error('[ILPSolver] Combinatorial MILP error', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      feasible: false,
      objectiveValue: 0,
      assignment: {},
      solveTimeMs: Date.now() - startMs,
    };
  }
}
