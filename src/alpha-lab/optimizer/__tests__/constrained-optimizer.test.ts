import { describe, expect, it } from 'vitest';
import {
  enumerateAxisValues,
  EulerSearchOptimizer,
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
    const wave = ((i % 5) - 2) * 0.002;
    returns.push(mean + wave);
  }
  return returns;
}

describe('constraint-pruner', () => {
  it('evaluates all 6 constraint operators accurately', () => {
    const metrics = { trades: 30, drawdown: 0.15, regime: 1 };

    expect(evaluateConstraint({ metric: 'trades', operator: '>=', value: 30 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'trades', operator: '>', value: 30 }, metrics)).toBe(false);
    expect(evaluateConstraint({ metric: 'trades', operator: '>', value: 29 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'drawdown', operator: '<=', value: 0.15 }, metrics)).toBe(
      true,
    );
    expect(evaluateConstraint({ metric: 'drawdown', operator: '<', value: 0.15 }, metrics)).toBe(
      false,
    );
    expect(evaluateConstraint({ metric: 'regime', operator: '==', value: 1 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'regime', operator: '!=', value: 2 }, metrics)).toBe(true);
    expect(evaluateConstraint({ metric: 'regime', operator: '!=', value: 1 }, metrics)).toBe(false);
  });

  it('rejects missing, NaN, and infinite metrics cleanly', () => {
    const metrics = { nanMetric: Number.NaN, infMetric: Number.POSITIVE_INFINITY };

    expect(evaluateConstraint({ metric: 'missing', operator: '>=', value: 0 }, metrics)).toBe(
      false,
    );
    expect(evaluateConstraint({ metric: 'nanMetric', operator: '>=', value: 0 }, metrics)).toBe(
      false,
    );
    expect(evaluateConstraint({ metric: 'infMetric', operator: '<=', value: 100 }, metrics)).toBe(
      false,
    );
  });

  it('enumerates floating-point axes without IEEE-754 drift', () => {
    const values = enumerateAxisValues({ name: 'alpha', min: 0.1, max: 0.3, step: 0.1 });
    expect(values).toEqual([0.1, 0.2, 0.3]);
  });

  it('throws on invalid step or bounds', () => {
    expect(() => validateStepParameter({ name: '', min: 0, max: 1, step: 0.5 })).toThrow(
      RangeError,
    );
    expect(() => validateStepParameter({ name: 'x', min: 5, max: 1, step: 1 })).toThrow(RangeError);
    expect(() => validateStepParameter({ name: 'x', min: 0, max: 1, step: 0 })).toThrow(RangeError);
    expect(() => validateStepParameter({ name: 'x', min: 0, max: 1, step: -0.1 })).toThrow(
      RangeError,
    );
    expect(() =>
      validateStepParameter({ name: 'x', min: 0, max: 1, step: 0.5, minStep: 0 }),
    ).toThrow(RangeError);
  });

  it('produces deterministic canonical parameterSetKey regardless of key order', () => {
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
        { name: 'fast', min: 5, max: 15, step: 5 }, // 3 values: 5, 10, 15
        { name: 'slow', min: 20, max: 40, step: 10 }, // 3 values: 20, 30, 40
      ],
      constraints: [
        { metric: 'minTrades', operator: '>=', value: 30 },
        { metric: 'maxDrawdown', operator: '<=', value: 0.15 },
      ],
      extremum: 'max',
    });

    const summary = await optimizer.run((params): EvaluationOutcome => {
      // (15, 40) has highest raw objective but violates maxDrawdown
      if (params.fast === 15 && params.slow === 40) {
        return {
          params,
          objectiveValue: 9.9,
          metrics: { minTrades: 50, maxDrawdown: 0.25 },
          returns: makeSyntheticReturns(0.01),
        };
      }
      // (5, 20) violates minTrades
      if (params.fast === 5 && params.slow === 20) {
        return {
          params,
          objectiveValue: 5.0,
          metrics: { minTrades: 12, maxDrawdown: 0.05 },
          returns: makeSyntheticReturns(0.005),
        };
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
    expect(summary.deflatedSharpe).not.toBeNull();
    expect(summary.deflatedSharpe?.nTrials).toBe(9);
  });

  it('supports min extremum and respects maxEvaluations cap', async () => {
    const optimizer = new GridSearchOptimizer({
      parameters: [
        { name: 'x', min: 1, max: 10, step: 1 },
        { name: 'y', min: 1, max: 10, step: 1 },
      ],
      extremum: 'min',
      maxEvaluations: 12,
    });

    const summary = await optimizer.run((params) => ({
      params,
      objectiveValue: params.x + params.y,
      metrics: {},
    }));

    expect(summary.totalEvaluations).toBe(12);
    expect(summary.best?.params).toEqual({ x: 1, y: 1 });
    expect(summary.best?.objectiveValue).toBe(2);
    expect(summary.deflatedSharpe).toBeNull();
  });
});

describe('EulerSearchOptimizer', () => {
  it('converges to global optimum on 3D concave quadratic with far fewer evaluations than full grid', async () => {
    // Full grid would be 11 * 11 * 11 = 1331 evaluations
    const optimizer = new EulerSearchOptimizer({
      parameters: [
        { name: 'x', min: 0, max: 10, step: 1, minStep: 1 },
        { name: 'y', min: 0, max: 10, step: 1, minStep: 1 },
        { name: 'z', min: 0, max: 10, step: 1, minStep: 1 },
      ],
      extremum: 'max',
      maxPasses: 3,
    });

    const seenKeys = new Set<string>();
    let duplicateCalls = 0;

    const summary = await optimizer.run((params) => {
      const key = parameterSetKey(params);
      if (seenKeys.has(key)) duplicateCalls++;
      seenKeys.add(key);

      const score = -((params.x - 3) ** 2 + (params.y - 7) ** 2 + (params.z - 2) ** 2);
      return {
        params,
        objectiveValue: score,
        metrics: { trades: 40 },
        returns: makeSyntheticReturns(0.005 + score * 0.00001),
      };
    });

    expect(duplicateCalls).toBe(0);
    expect(summary.best?.params).toEqual({ x: 3, y: 7, z: 2 });
    expect(summary.best?.objectiveValue).toBeCloseTo(0, 10);
    expect(summary.totalEvaluations).toBeLessThan(100);
    expect(summary.deflatedSharpe).not.toBeNull();
    expect(summary.deflatedSharpe?.nTrials).toBe(summary.totalEvaluations);
  });

  it('respects hard constraints and refines step size across passes', async () => {
    const optimizer = new EulerSearchOptimizer({
      parameters: [
        { name: 'a', min: 0, max: 4, step: 1, minStep: 0.5 },
        { name: 'b', min: 0, max: 4, step: 1, minStep: 0.5 },
      ],
      constraints: [{ metric: 'maxDrawdown', operator: '<=', value: 0.15 }],
      stepShrinkFactor: 0.5,
      maxPasses: 3,
    });

    const summary = await optimizer.run((params) => {
      // Optimum is at (2.5, 1.5), but anything with a >= 3 violates drawdown
      const drawdown = params.a >= 3 ? 0.25 : 0.1;
      const score = -((params.a - 2.5) ** 2 + (params.b - 1.5) ** 2);
      return {
        params,
        objectiveValue: score,
        metrics: { maxDrawdown: drawdown },
        returns: makeSyntheticReturns(0.004),
      };
    });

    expect(summary.prunedCount).toBeGreaterThan(0);
    expect(summary.best?.params).toEqual({ a: 2.5, b: 1.5 });
    expect(summary.best?.objectiveValue).toBeCloseTo(0, 10);
    expect(summary.deflatedSharpe?.nTrials).toBe(summary.totalEvaluations);
  });

  it('handles pinned rational bounds (2/3) and all-infeasible runs safely', async () => {
    const pinned = enumerateAxisValues({ name: 'ratio', min: 2 / 3, max: 2 / 3, step: 0.1 });
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toBeCloseTo(2 / 3, 9);

    const grid = new GridSearchOptimizer({
      parameters: [{ name: 'ratio', min: 2 / 3, max: 2 / 3, step: 0.1 }],
      constraints: [{ metric: 'minTrades', operator: '>=', value: 100 }],
    });
    const summary = await grid.run((params) => ({
      params,
      objectiveValue: 1,
      metrics: { minTrades: 5 },
    }));
    expect(summary.totalEvaluations).toBe(1);
    expect(summary.feasibleCount).toBe(0);
    expect(summary.best).toBeNull();
    expect(summary.deflatedSharpe).toBeNull();
  });

  it('refines locally within [anchor - prevStep, anchor + prevStep] with far fewer evaluations than global fine grid', async () => {
    // Global fine grid at step 0.25 over [0, 20]^2 would be 81 * 81 = 6,561 points;
    // even a single global axis sweep at step 0.25 would be 81 points per axis.
    const optimizer = new EulerSearchOptimizer({
      parameters: [
        { name: 'x', min: 0, max: 20, step: 2, minStep: 0.25 },
        { name: 'y', min: 0, max: 20, step: 2, minStep: 0.25 },
      ],
      extremum: 'max',
      stepShrinkFactor: 0.5,
      maxPasses: 4,
    });

    const summary = await optimizer.run((params) => ({
      params,
      objectiveValue: -((params.x - 13.25) ** 2 + (params.y - 6.75) ** 2),
      metrics: {},
    }));

    expect(summary.best?.params).toEqual({ x: 13.25, y: 6.75 });
    expect(summary.best?.objectiveValue).toBeCloseTo(0, 10);
    // Pass 0 sweeps 11 + 11 (~21 unique); passes 1..3 each sweep only local ±prevStep (~4-5 pts/axis)
    expect(summary.totalEvaluations).toBeLessThan(60);
  });
});
