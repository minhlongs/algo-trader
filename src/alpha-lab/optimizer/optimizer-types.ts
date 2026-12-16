/**
 * Lean Constrained Optimizer Contracts
 *
 * Ported from QuantConnect/Lean (`OptimizationStepParameter`, `IOptimizationStrategy`,
 * `Constraint`) under Apache-2.0 License.
 */
import type { DeflatedSharpeResult } from '../../desk/backtesting/deflated-sharpe';

export interface OptimizationStepParameter {
  /** Unique parameter name (e.g. "fastPeriod", "stopLossPct"). */
  name: string;
  /** Inclusive lower bound. */
  min: number;
  /** Inclusive upper bound. */
  max: number;
  /** Step increment (> 0). */
  step: number;
  /** Optional minimum step size for multi-pass refinement (Euler search). */
  minStep?: number;
}

export type ParameterSet = Record<string, number>;

export type ConstraintOperator = '>=' | '>' | '<=' | '<' | '==' | '!=';

export interface OptimizationConstraint {
  /** Metric key in `EvaluationOutcome.metrics` (e.g. "trades", "maxDrawdown"). */
  metric: string;
  /** Comparison operator. */
  operator: ConstraintOperator;
  /** Threshold value. */
  value: number;
}

export interface EvaluationOutcome {
  params: ParameterSet;
  objectiveValue: number;
  metrics: Record<string, number>;
  /** Optional per-period return series used to compute Deflated Sharpe Ratio. */
  returns?: number[];
}

export type OptimizationExtremum = 'max' | 'min';

export interface OptimizationSummary {
  best: EvaluationOutcome | null;
  feasibleCount: number;
  prunedCount: number;
  totalEvaluations: number;
  deflatedSharpe: DeflatedSharpeResult | null;
  history: EvaluationOutcome[];
}

export type OptimizerObjectiveEvaluator = (
  params: ParameterSet,
) => Promise<EvaluationOutcome> | EvaluationOutcome;

export interface GridSearchOptions {
  parameters: OptimizationStepParameter[];
  constraints?: OptimizationConstraint[];
  extremum?: OptimizationExtremum;
  /** Safety cap on total evaluations to prevent combinatorial explosion. Default 5000. */
  maxEvaluations?: number;
}

export interface EulerSearchOptions {
  parameters: OptimizationStepParameter[];
  constraints?: OptimizationConstraint[];
  extremum?: OptimizationExtremum;
  /** Optional starting point; defaults to parameter midpoints snapped to grid. */
  initialParams?: ParameterSet;
  /** Factor to shrink step size on each refinement pass (0 < f < 1). Default 0.5. */
  stepShrinkFactor?: number;
  /** Maximum refinement passes. Default 4. */
  maxPasses?: number;
  /** Safety cap on total evaluations. Default 5000. */
  maxEvaluations?: number;
}
