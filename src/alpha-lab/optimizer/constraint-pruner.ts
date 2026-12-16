/**
 * Constraint Pruner & Deterministic Axis Utilities
 *
 * Pure TypeScript hard-constraint evaluator, axis enumerator with floating-point
 * drift mitigation, deterministic parameter-set dedup key, and DSR helper.
 */
import {
  deflatedSharpeRatio,
  type DeflatedSharpeResult,
} from '../../desk/backtesting/deflated-sharpe';
import type {
  OptimizationConstraint,
  OptimizationExtremum,
  OptimizationStepParameter,
  ParameterSet,
} from './optimizer-types';

const FLOAT_PRECISION = 10;
const MAX_AXIS_STEPS = 100_000;

/** Round floating-point values to eliminate IEEE-754 drift (e.g. 0.1 + 0.2). */
export function roundFloat(value: number, precision = FLOAT_PRECISION): number {
  const factor = 10 ** precision;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Validate a single OptimizationStepParameter's bounds and step. */
export function validateStepParameter(param: OptimizationStepParameter): void {
  if (!param.name || param.name.trim().length === 0) {
    throw new RangeError('OptimizationStepParameter name must be non-empty');
  }
  if (!Number.isFinite(param.min) || !Number.isFinite(param.max)) {
    throw new RangeError(`Parameter "${param.name}" min/max must be finite numbers`);
  }
  if (param.min > param.max) {
    throw new RangeError(
      `Parameter "${param.name}" min (${param.min}) must be <= max (${param.max})`,
    );
  }
  if (!Number.isFinite(param.step) || param.step <= 0) {
    throw new RangeError(`Parameter "${param.name}" step must be a finite number > 0`);
  }
  if (param.minStep !== undefined && (!Number.isFinite(param.minStep) || param.minStep <= 0)) {
    throw new RangeError(`Parameter "${param.name}" minStep must be a finite number > 0`);
  }
}

/** Enumerate inclusive axis values from min to max by step with drift rounding. */
export function enumerateAxisValues(param: OptimizationStepParameter): number[] {
  validateStepParameter(param);
  const values: number[] = [];
  const span = param.max - param.min;
  const tol = param.step * 1e-9;
  const steps = Math.floor((span + tol) / param.step);
  if (steps > MAX_AXIS_STEPS) {
    throw new RangeError(
      `Parameter "${param.name}" axis length (${steps + 1}) exceeds safety cap (${MAX_AXIS_STEPS})`,
    );
  }

  for (let i = 0; i <= steps; i++) {
    const raw = param.min + i * param.step;
    if (raw <= param.max + tol) {
      values.push(roundFloat(Math.min(raw, param.max)));
    }
  }
  return values;
}

/** Deterministic canonical key for deduplicating evaluated parameter sets. */
export function parameterSetKey(params: ParameterSet): string {
  const keys = Object.keys(params).sort();
  return keys.map((k) => `${k}=${roundFloat(params[k])}`).join('|');
}

/** Evaluate a single constraint against a metrics map. Missing or non-finite fails. */
export function evaluateConstraint(
  constraint: OptimizationConstraint,
  metrics: Record<string, number>,
): boolean {
  const actual = metrics[constraint.metric];
  if (typeof actual !== 'number' || !Number.isFinite(actual)) {
    return false;
  }
  if (!Number.isFinite(constraint.value)) {
    return false;
  }
  switch (constraint.operator) {
    case '>=':
      return actual >= constraint.value;
    case '>':
      return actual > constraint.value;
    case '<=':
      return actual <= constraint.value;
    case '<':
      return actual < constraint.value;
    case '==':
      return actual === constraint.value;
    case '!=':
      return actual !== constraint.value;
  }
}

/** Returns true iff all hard constraints are satisfied. */
export function satisfiesAllConstraints(
  constraints: readonly OptimizationConstraint[],
  metrics: Record<string, number>,
): boolean {
  for (const constraint of constraints) {
    if (!evaluateConstraint(constraint, metrics)) {
      return false;
    }
  }
  return true;
}

/** Returns true if candidate objective strictly improves on incumbent. */
export function isBetterObjective(
  candidate: number,
  incumbent: number | null,
  extremum: OptimizationExtremum,
): boolean {
  if (!Number.isFinite(candidate)) return false;
  if (incumbent === null) return true;
  return extremum === 'max' ? candidate > incumbent : candidate < incumbent;
}

/** Compute Deflated Sharpe Ratio from a return series and exact trial count. */
export function computeDeflatedSharpeFromReturns(
  returns: readonly number[] | undefined,
  nTrials: number,
): DeflatedSharpeResult | null {
  if (!returns || returns.length < 2 || !Number.isInteger(nTrials) || nTrials < 1) {
    return null;
  }
  const n = returns.length;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const r = returns[i];
    if (!Number.isFinite(r)) return null;
    sum += r;
  }
  const mean = sum / n;

  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = returns[i] - mean;
    sumSq += d * d;
  }
  const variance = sumSq / (n - 1);
  if (!(variance > 0) || !Number.isFinite(variance)) return null;
  const stdDev = Math.sqrt(variance);

  let m3 = 0;
  let m4 = 0;
  for (let i = 0; i < n; i++) {
    const z = (returns[i] - mean) / stdDev;
    const z2 = z * z;
    m3 += z2 * z;
    m4 += z2 * z2;
  }

  try {
    return deflatedSharpeRatio({
      observedSharpe: mean / stdDev,
      nTrials,
      sampleLength: n,
      skewness: m3 / n,
      kurtosis: m4 / n,
    });
  } catch {
    return null;
  }
}
