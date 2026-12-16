import { describe, expect, it } from 'vitest';
import {
  enumerateAxisValues,
  evaluateConstraint,
  GridSearchOptimizer,
  parameterSetKey,
  satisfiesAllConstraints,
  validateStepParameter,
} from '../index';
import type { EvaluationOutcome, OptimizationConstraint } from '../optimizer-types';

function makeSyntheticReturns(mean: number, length = 60): number[] {
  const returns: number[] = [];
  for (let i = 0; i < length; i++) {
    returns.push(mean + ((i % 5) - 2) * 0.002);
  }
  return returns;
}

describe('constraint-pruner', () => {
  it('evaluates all 6 constraint operators and rejects missing/non-finite metrics', () => {
    const metrics = { trades: 30, drawdown: 0.15, regime: 1, nanMetric: Number.NaN, infMetric: Number.POSITIVE_INFINITY };
    expect(evaluateConstraint({ metric: 'trades', operator: '>=', value: 30 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'trades', operator: '>', value: 30 }, metrics)).toBe(false);
    expect(evaluateConstraint({ metric: 'trades', operator: '>', value: 29 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'drawdown', operator: '<=', value: 0.15 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'drawdown', operator: '<', value: 0.15 }, metrics)).toBe(false);
    expect(evaluateConstraint({ metric: 'regime', operator: '==', value: 1 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'regime', operator: '!=', value: 2 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'regime', operator: '!=', value: 1 }, metrics)).toBe(false);
    expect(evaluateConstraint({ metric: 'missing', operator: '>=', value: 0 }, metrics)).toBe(false);
    expect(evaluateConstraint({ metric: 'nanMetric', operator: '>=', value: 0 }, metrics)).toBe(false);
    expect(evaluateConstraint({ metric: 'infMetric', operator: '<=', value: 100 }, metrics)).toBe(false);
  });

  it('enumerates floating-point axes without IEEE-754 drift and validates step/bounds', () => {
    expect(enumerateAxisValues({ name: 'alpha', min: 0.1, max: 0.3, step: 0.1 })).toEqual([0.1, 0.2, 0.3]);
    expect(() => validateStepParameter({ name: '', min: 0, max: 1, step: 0.5 })).toThrow(RangeError);
    expect(() => validateStepParameter({ name: 'x', min: 5, max: 1, step: 1 })).toThrow(RangeError);
    expect(() => validateStepParameter({ name: 'x', min: 0, max: 1, step: 0 })).toThrow(RangeError);
    expect(() => validateStepParameter({ name: 'x', min: 0, max: 1, step: -0.1 })).toThrow(RangeError);
    expect(() => validateStepParameter({ name: 'x', min: 0, max: 1, step: 0.5, minStep: 0 })).toThrow(RangeError);
    expect(parameterSetKey({ b: 0.3, a: 1 })).toBe(parameterSetKey({ a: 1, b: 0.1 + 0.2 }));
  });

  it('checks all constraints via satisfiesAllConstraints', () => {
    const constraints: OptimizationConstraint[] = [
      { metric: 'minTrades', operator: '>=', value: 30 },
      { metric: 'maxDrawdown', operator: '<=', value: 0.15 },
    ];
    expect(satisfiesAllConstraints(constraints, { minTrades: 35, maxDrawdown: 0.12 })).toBe(true);
    expect(satisfiesAllConstraints(constraints, { minTrades: 25, maxDrawdown: 0.12 })).toBe(false);
    expect(satisfiesAllConstraints(constraints, { minTrades: 35, maxDrawdown: 0.2 })).toBe(false);
  });
});

describe('GridSearchOptimizer', () => {
  it('executes exact Cartesian sweep, prunes infeasible points, and populates DSR with exact nTrials', async () => {
    const optimizer = new GridSearchOptimizer({
      parameters: [
        { name: 'fast', min: 5, max: 15, step: 5 },
        { name: 'slow', min: 20, max: 40, step: 10 },
      ],
      constraints: [
        { metric: 'minTrades', operator: '>=', value: 30 },
        { metric: 'maxDrawdown', operator: '<=', value: 0.15 },
      ],
      extremum: 'max',
    });

    const summary = await optimizer.run((params): EvaluationOutcome => {
      if (params.fast === 15 && params.slow === 40) {
        return { params, objectiveValue: 9.9, metrics: { minTrades: 50, maxDrawdown: 0.25 }, returns: makeSyntheticReturns(0.01) };
      }
      if (params.fast === 5 && params.slow === 20) {
        return { params, objectiveValue: 5.0, metrics: { minTrades: 12, maxDrawdown: 0.05 }, returns: makeSyntheticReturns(0.005) };
      }
      const score = params.fast * 0.2 + params.slow * 0.05;
      return {
        params,
        objectiveValue: score,
        metrics: { minTrades: 45, maxDrawdown: 0.1 },
        returns: makeSyntheticReturns(0.004 + score * 0.0005),
      };
    });

    expect(summary.totalEvaluations).toBe(9);
    expect(summary.prunedCount).toBe(2);
    expect(summary.feasibleCount).toBe(7);
    expect(summary.best?.params).toEqual({ fast: 15, slow: 30 });
    expect(summary.deflatedSharpe?.nTrials).toBe(9);
  });

  it('supports min extremum, maxEvaluations cap, pinned rational bounds, and all-infeasible runs', async () => {
    const optimizer = new GridSearchOptimizer({
      parameters: [
        { name: 'x', min: 1, max: 10, step: 1 },
        { name: 'y', min: 1, max: 10, step: 1 },
      ],
      extremum: 'min',
      maxEvaluations: 12,
    });
    const minSummary = await optimizer.run((params) => ({ params, objectiveValue: params.x + params.y, metrics: {} }));
    expect(minSummary.totalEvaluations).toBe(12);
    expect(minSummary.best?.params).toEqual({ x: 1, y: 1 });
    expect(minSummary.deflatedSharpe).toBeNull();

    const pinned = enumerateAxisValues({ name: 'ratio', min: 2 / 3, max: 2 / 3, step: 0.1 });
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toBeCloseTo(2 / 3, 9);

    const infeasible = await new GridSearchOptimizer({
      parameters: [{ name: 'ratio', min: 2 / 3, max: 2 / 3, step: 0.1 }],
      constraints: [{ metric: 'minTrades', operator: '>=', value: 100 }],
    }).run((params) => ({ params, objectiveValue: 1, metrics: { minTrades: 5 } }));
    expect(infeasible.feasibleCount).toBe(0);
    expect(infeasible.best).toBeNull();
  });
});
