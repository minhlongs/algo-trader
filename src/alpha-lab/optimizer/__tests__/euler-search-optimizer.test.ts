import { describe, expect, it } from 'vitest';
import { EulerSearchOptimizer, parameterSetKey } from '../index';

function makeSyntheticReturns(mean: number, length = 60): number[] {
  const returns: number[] = [];
  for (let i = 0; i < length; i++) {
    returns.push(mean + ((i % 5) - 2) * 0.002);
  }
  return returns;
}

describe('EulerSearchOptimizer', () => {
  it('converges to global optimum on 3D concave quadratic with far fewer evaluations than full grid', async () => {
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

  it('refines locally within [anchor - prevStep, anchor + prevStep] with far fewer evaluations', async () => {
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
    expect(summary.totalEvaluations).toBeLessThan(60);
  });
});
