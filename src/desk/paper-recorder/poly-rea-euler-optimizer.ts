/**
 * poly-rea-euler-optimizer.ts — Overfit-Locked REA Parameter Sweep Harness.
 *
 * Wires QuantConnect/Lean `EulerSearchOptimizer` + `ConstraintPruner` +
 * `DeflatedSharpe` (`totalEvaluations -> deflatedSharpeRatio`) onto PolyKit REA
 * closed-trade replay samples so every parameter search respects the >= 0.50
 * favorite floor, minimum sample size, max drawdown cap, and DSR trial penalty.
 */

import {
  EulerSearchOptimizer,
  type EvaluationOutcome,
  type OptimizationConstraint,
  type OptimizationStepParameter,
  type OptimizationSummary,
  type ParameterSet,
} from '../../alpha-lab/optimizer';
import { FAVORITE_ONLY_MIN_ENTRY_PRICE } from './poly-rea-fast-fail';
import type { PaperTradeRow } from './sqlite-paper-store-types';

export interface PolyReaOptimizeOptions {
  /** Minimum unique closed trades required for a parameter set to be feasible (default: 30). */
  minTrades?: number;
  /** Maximum drawdown ratio in [0, 1] allowed (default: 0.15 = 15%). */
  maxDrawdown?: number;
  /** Minimum win rate in [0, 1] required (default: 0.55). */
  minWinRate?: number;
  /** Starting bankroll USD used for return & drawdown normalization (default: 1000). */
  initialBankrollUsd?: number;
  /** Optional custom search space; defaults enforce >= FAVORITE_ONLY_MIN_ENTRY_PRICE. */
  parameters?: OptimizationStepParameter[];
  /** Maximum refinement passes (default: 3). */
  maxPasses?: number;
  /** Hard evaluation cap (default: 250). */
  maxEvaluations?: number;
}

export interface PolyReaOptimizationResult {
  summary: OptimizationSummary;
  bestParams: ParameterSet | null;
  deflatedSharpePass: boolean;
}

const DEFAULT_REA_PARAMETERS: OptimizationStepParameter[] = [
  { name: 'minEntryPrice', min: FAVORITE_ONLY_MIN_ENTRY_PRICE, max: 0.72, step: 0.04, minStep: 0.01 },
  { name: 'maxEntryPrice', min: 0.78, max: 0.94, step: 0.04, minStep: 0.01 },
  { name: 'minConfidence', min: 0.0, max: 0.8, step: 0.2, minStep: 0.05 },
];

function evaluateReaParams(
  closedRows: readonly PaperTradeRow[],
  params: ParameterSet,
  initialBankrollUsd: number,
): EvaluationOutcome {
  const minPrice = Math.max(FAVORITE_ONLY_MIN_ENTRY_PRICE, params.minEntryPrice ?? FAVORITE_ONLY_MIN_ENTRY_PRICE);
  const maxPrice = params.maxEntryPrice ?? 0.95;
  const minConf = params.minConfidence ?? 0;

  if (minPrice >= maxPrice) {
    return { params, objectiveValue: -Infinity, metrics: { trades: 0, maxDrawdown: 1, winRate: 0, netPnlUsd: 0 }, returns: [] };
  }

  const matched = closedRows.filter(
    (r) => r.entry_price >= minPrice && r.entry_price <= maxPrice && (r.confidence ?? 0) >= minConf,
  );
  if (matched.length === 0) {
    return { params, objectiveValue: -Infinity, metrics: { trades: 0, maxDrawdown: 1, winRate: 0, netPnlUsd: 0 }, returns: [] };
  }

  let equity = initialBankrollUsd;
  let peak = initialBankrollUsd;
  let maxDd = 0;
  let wins = 0;
  let netPnlUsd = 0;
  const returns: number[] = [];

  for (const r of matched) {
    const pnl = Number.isFinite(r.pnl) ? Number(r.pnl) : 0;
    const ret = equity > 0 ? pnl / equity : 0;
    returns.push(ret);
    equity += pnl;
    netPnlUsd += pnl;
    if (pnl > 0) wins += 1;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? (peak - equity) / peak : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const mean = returns.reduce((s, x) => s + x, 0) / returns.length;
  const variance = returns.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, returns.length - 1);
  const std = Math.sqrt(Math.max(0, variance));
  const sharpe = std > 1e-9 ? (mean / std) * Math.sqrt(returns.length) : mean > 0 ? 1 : -1;
  const winRate = wins / matched.length;

  return {
    params,
    objectiveValue: sharpe,
    metrics: { trades: matched.length, maxDrawdown: maxDd, winRate, netPnlUsd },
    returns,
  };
}

/**
 * Run a constrained, DSR-penalized Euler parameter search over settled PolyKit REA rows.
 * Enforces the >= 0.50 favorite-only floor and hard sample/drawdown/win-rate gates.
 */
export async function optimizePolyReaParameters(
  rows: readonly PaperTradeRow[],
  options: PolyReaOptimizeOptions = {},
): Promise<PolyReaOptimizationResult> {
  const closedRows = rows
    .filter((r) => r.status === 'closed' && r.pnl !== null && Number.isFinite(r.pnl))
    .sort((a, b) => (a.closed_at ?? a.created_at) - (b.closed_at ?? b.created_at));

  const initialBankrollUsd = options.initialBankrollUsd ?? 1000;
  const parameters = (options.parameters ?? DEFAULT_REA_PARAMETERS).map((p) =>
    p.name === 'minEntryPrice'
      ? { ...p, min: Math.max(FAVORITE_ONLY_MIN_ENTRY_PRICE, p.min) }
      : p,
  );
  const constraints: OptimizationConstraint[] = [
    { metric: 'trades', operator: '>=', value: options.minTrades ?? 30 },
    { metric: 'maxDrawdown', operator: '<=', value: options.maxDrawdown ?? 0.15 },
    { metric: 'winRate', operator: '>=', value: options.minWinRate ?? 0.55 },
  ];

  const optimizer = new EulerSearchOptimizer({
    parameters,
    constraints,
    extremum: 'max',
    maxPasses: options.maxPasses ?? 3,
    maxEvaluations: options.maxEvaluations ?? 250,
  });

  const summary = await optimizer.run((params: ParameterSet) =>
    evaluateReaParams(closedRows, params, initialBankrollUsd),
  );
  const deflatedSharpePass = Boolean(summary.deflatedSharpe && summary.deflatedSharpe.probability >= 0.95);

  return {
    summary,
    bestParams: summary.best?.params ?? null,
    deflatedSharpePass,
  };
}
