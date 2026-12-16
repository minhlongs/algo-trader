/**
 * Grid Search Optimizer
 *
 * Ported from QuantConnect/Lean (`GridSearchOptimizationStrategy`) under Apache-2.0 License.
 * Performs a deterministic Cartesian sweep across parameter axes with hard-constraint
 * pruning, combinatorial safety cap, and Deflated Sharpe Ratio accounting for `nTrials`.
 */
import {
  computeDeflatedSharpeFromReturns,
  enumerateAxisValues,
  isBetterObjective,
  satisfiesAllConstraints,
  validateStepParameter,
} from './constraint-pruner';
import type {
  EvaluationOutcome,
  GridSearchOptions,
  OptimizationConstraint,
  OptimizationExtremum,
  OptimizationStepParameter,
  OptimizationSummary,
  OptimizerObjectiveEvaluator,
  ParameterSet,
} from './optimizer-types';

const DEFAULT_MAX_EVALUATIONS = 5_000;

export class GridSearchOptimizer {
  private readonly parameters: OptimizationStepParameter[];
  private readonly constraints: OptimizationConstraint[];
  private readonly extremum: OptimizationExtremum;
  private readonly maxEvaluations: number;

  constructor(options: GridSearchOptions) {
    if (options.parameters.length === 0) {
      throw new RangeError('GridSearchOptimizer requires at least one parameter');
    }
    const seen = new Set<string>();
    for (const p of options.parameters) {
      validateStepParameter(p);
      if (seen.has(p.name)) {
        throw new RangeError(`Duplicate parameter name: "${p.name}"`);
      }
      seen.add(p.name);
    }
    const maxEval = options.maxEvaluations ?? DEFAULT_MAX_EVALUATIONS;
    if (!Number.isInteger(maxEval) || maxEval < 1) {
      throw new RangeError(`maxEvaluations must be an integer >= 1; got ${maxEval}`);
    }

    this.parameters = options.parameters;
    this.constraints = options.constraints ?? [];
    this.extremum = options.extremum ?? 'max';
    this.maxEvaluations = maxEval;
  }

  /** Execute deterministic Cartesian sweep and return optimization summary. */
  async run(evaluator: OptimizerObjectiveEvaluator): Promise<OptimizationSummary> {
    const axes = this.parameters.map((p) => ({
      name: p.name,
      values: enumerateAxisValues(p),
    }));

    const indices = new Array<number>(axes.length).fill(0);
    const history: EvaluationOutcome[] = [];
    let best: EvaluationOutcome | null = null;
    let feasibleCount = 0;
    let prunedCount = 0;

    while (history.length < this.maxEvaluations) {
      const params: ParameterSet = {};
      for (let i = 0; i < axes.length; i++) {
        params[axes[i].name] = axes[i].values[indices[i]];
      }

      const outcome = await evaluator(params);
      history.push(outcome);

      if (satisfiesAllConstraints(this.constraints, outcome.metrics)) {
        feasibleCount++;
        const incumbent = best ? best.objectiveValue : null;
        if (isBetterObjective(outcome.objectiveValue, incumbent, this.extremum)) {
          best = outcome;
        }
      } else {
        prunedCount++;
      }

      // Advance odometer from rightmost axis
      let axisIdx = axes.length - 1;
      while (axisIdx >= 0) {
        indices[axisIdx]++;
        if (indices[axisIdx] < axes[axisIdx].values.length) {
          break;
        }
        indices[axisIdx] = 0;
        axisIdx--;
      }
      if (axisIdx < 0) break;
    }

    const totalEvaluations = history.length;
    const deflatedSharpe = computeDeflatedSharpeFromReturns(best?.returns, totalEvaluations);

    return {
      best,
      feasibleCount,
      prunedCount,
      totalEvaluations,
      deflatedSharpe,
      history,
    };
  }
}
