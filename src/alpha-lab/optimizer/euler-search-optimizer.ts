/**
 * Euler Search Optimizer (Coordinate Descent / Axis-by-Axis Refinement)
 *
 * Ported from QuantConnect/Lean (`EulerSearchOptimizationStrategy`) under Apache-2.0 License.
 * Sweeps one parameter axis at a time around the best feasible incumbent, deduplicating
 * already-evaluated points and refining step sizes across passes.
 */
import {
  computeDeflatedSharpeFromReturns,
  enumerateAxisValues,
  isBetterObjective,
  parameterSetKey,
  roundFloat,
  satisfiesAllConstraints,
  validateStepParameter,
} from './constraint-pruner';
import type {
  EulerSearchOptions,
  EvaluationOutcome,
  OptimizationConstraint,
  OptimizationExtremum,
  OptimizationStepParameter,
  OptimizationSummary,
  OptimizerObjectiveEvaluator,
  ParameterSet,
} from './optimizer-types';

const DEFAULT_MAX_EVALUATIONS = 5_000;
const DEFAULT_MAX_PASSES = 4;
const DEFAULT_STEP_SHRINK = 0.5;

export class EulerSearchOptimizer {
  private readonly parameters: OptimizationStepParameter[];
  private readonly constraints: OptimizationConstraint[];
  private readonly extremum: OptimizationExtremum;
  private readonly initialParams?: ParameterSet;
  private readonly stepShrinkFactor: number;
  private readonly maxPasses: number;
  private readonly maxEvaluations: number;

  constructor(options: EulerSearchOptions) {
    if (options.parameters.length === 0) {
      throw new RangeError('EulerSearchOptimizer requires at least one parameter');
    }
    const seen = new Set<string>();
    for (const p of options.parameters) {
      validateStepParameter(p);
      if (seen.has(p.name)) {
        throw new RangeError(`Duplicate parameter name: "${p.name}"`);
      }
      seen.add(p.name);
    }

    const shrink = options.stepShrinkFactor ?? DEFAULT_STEP_SHRINK;
    if (!Number.isFinite(shrink) || shrink <= 0 || shrink >= 1) {
      throw new RangeError(`stepShrinkFactor must be in (0, 1); got ${shrink}`);
    }
    const passes = options.maxPasses ?? DEFAULT_MAX_PASSES;
    if (!Number.isInteger(passes) || passes < 1) {
      throw new RangeError(`maxPasses must be an integer >= 1; got ${passes}`);
    }
    const maxEval = options.maxEvaluations ?? DEFAULT_MAX_EVALUATIONS;
    if (!Number.isInteger(maxEval) || maxEval < 1) {
      throw new RangeError(`maxEvaluations must be an integer >= 1; got ${maxEval}`);
    }

    this.parameters = options.parameters;
    this.constraints = options.constraints ?? [];
    this.extremum = options.extremum ?? 'max';
    this.initialParams = options.initialParams;
    this.stepShrinkFactor = shrink;
    this.maxPasses = passes;
    this.maxEvaluations = maxEval;
  }

  private buildInitialAnchor(): ParameterSet {
    const anchor: ParameterSet = {};
    for (const p of this.parameters) {
      const provided = this.initialParams?.[p.name];
      if (typeof provided === 'number' && Number.isFinite(provided)) {
        anchor[p.name] = roundFloat(Math.min(p.max, Math.max(p.min, provided)));
      } else {
        const axis = enumerateAxisValues(p);
        anchor[p.name] = axis[Math.floor(axis.length / 2)];
      }
    }
    return anchor;
  }

  /** Execute coordinate-descent search with multi-pass step refinement. */
  async run(evaluator: OptimizerObjectiveEvaluator): Promise<OptimizationSummary> {
    const visited = new Set<string>();
    const history: EvaluationOutcome[] = [];
    const state: { best: EvaluationOutcome | null; feasibleCount: number; prunedCount: number } = {
      best: null,
      feasibleCount: 0,
      prunedCount: 0,
    };

    const evaluateIfNew = async (candidate: ParameterSet): Promise<boolean> => {
      if (history.length >= this.maxEvaluations) return false;
      const key = parameterSetKey(candidate);
      if (visited.has(key)) return false;
      visited.add(key);

      const outcome = await evaluator({ ...candidate });
      history.push(outcome);

      if (satisfiesAllConstraints(this.constraints, outcome.metrics)) {
        state.feasibleCount++;
        const incumbent = state.best ? state.best.objectiveValue : null;
        if (isBetterObjective(outcome.objectiveValue, incumbent, this.extremum)) {
          state.best = outcome;
          return true;
        }
      } else {
        state.prunedCount++;
      }
      return false;
    };

    let anchor = this.buildInitialAnchor();
    await evaluateIfNew(anchor);
    if (state.best !== null) {
      anchor = { ...state.best.params };
    }

    const currentSteps = this.parameters.map((p) => p.step);
    let prevSteps = [...currentSteps];

    for (let pass = 0; pass < this.maxPasses; pass++) {
      if (history.length >= this.maxEvaluations) break;

      let improvedInPass = false;

      for (let i = 0; i < this.parameters.length; i++) {
        if (history.length >= this.maxEvaluations) break;
        const param = this.parameters[i];
        const step = currentSteps[i];
        const min =
          pass >= 1
            ? roundFloat(Math.max(param.min, anchor[param.name] - prevSteps[i]))
            : param.min;
        const max =
          pass >= 1
            ? roundFloat(Math.min(param.max, anchor[param.name] + prevSteps[i]))
            : param.max;
        const axisValues = enumerateAxisValues({
          ...param,
          min,
          max,
          step,
        });

        for (const value of axisValues) {
          if (history.length >= this.maxEvaluations) break;
          const candidate: ParameterSet = { ...anchor, [param.name]: value };
          const improved = await evaluateIfNew(candidate);
          if (improved && state.best !== null) {
            anchor = { ...state.best.params };
            improvedInPass = true;
          }
        }
      }

      // Shrink steps for next pass; stop if all axes hit minStep with no improvement
      prevSteps = [...currentSteps];
      let anyStepShrunk = false;
      for (let i = 0; i < this.parameters.length; i++) {
        const minStep = this.parameters[i].minStep ?? this.parameters[i].step * 1e-3;
        const nextStep = roundFloat(Math.max(minStep, currentSteps[i] * this.stepShrinkFactor));
        if (nextStep > 0 && nextStep < currentSteps[i]) {
          currentSteps[i] = nextStep;
          anyStepShrunk = true;
        }
      }
      if (!improvedInPass && !anyStepShrunk) break;
    }

    const totalEvaluations = history.length;
    const deflatedSharpe = computeDeflatedSharpeFromReturns(state.best?.returns, totalEvaluations);

    return {
      best: state.best,
      feasibleCount: state.feasibleCount,
      prunedCount: state.prunedCount,
      totalEvaluations,
      deflatedSharpe,
      history,
    };
  }
}
