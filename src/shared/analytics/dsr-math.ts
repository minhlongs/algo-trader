/**
 * Deflated Sharpe Ratio Math (Bailey & López de Prado, 2014)
 *
 * Pure TypeScript Gumbel extreme-value DSR and sample moment helpers shared
 * across analytics modules with zero external or desk/platform dependencies.
 */

export const EULER_MASCHERONI = 0.5772156649015329;

export interface DeflatedSharpeEvaluatorInput {
  observedSharpe: number;
  nTrials: number;
  sampleLength: number;
  skewness?: number;
  kurtosis?: number;
}

export type DeflatedSharpeEvaluator = (input: DeflatedSharpeEvaluatorInput) => { probability: number };

/** Abramowitz & Stegun 7.1.26 error function (max abs error 1.5e-7). */
export function erf(x: number): number {
  if (x === 0) return 0;
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x);
  const p = 0.3275911;
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const t = 1 / (1 + p * absX);
  const poly = ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t;
  return sign * (1 - poly * Math.exp(-absX * absX));
}

/** Standard normal cumulative distribution function. */
export function normalCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/** Inverse standard normal CDF via 100-step bisection over normalCdf. */
export function inverseNormalCdf(p: number): number {
  if (!(p > 0 && p < 1)) {
    throw new RangeError(`inverseNormalCdf requires p in (0, 1); got ${p}`);
  }
  let low = -40;
  let high = 40;
  for (let i = 0; i < 100; i++) {
    const mid = (low + high) / 2;
    if (normalCdf(mid) < p) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

/** Gumbel expected maximum Sharpe under the null across nTrials independent trials. */
export function expectedMaxSharpe(nTrials: number, trialSharpeStdDev: number): number {
  if (!(nTrials > 1)) return 0;
  const clamp = (p: number): number => Math.min(1 - 1e-12, Math.max(1e-12, p));
  const lowerQ = inverseNormalCdf(clamp(1 - 1 / nTrials));
  const upperQ = inverseNormalCdf(clamp(1 - 1 / (nTrials * Math.E)));
  return trialSharpeStdDev * ((1 - EULER_MASCHERONI) * lowerQ + EULER_MASCHERONI * upperQ);
}

/** Probabilistic Sharpe Ratio with non-normality (skewness & non-excess kurtosis). */
export function probabilisticSharpeRatio(
  sharpePerPeriod: number,
  benchmark: number,
  sampleLength: number,
  skewness: number,
  kurtosis: number,
): number {
  const varianceFactor =
    1 - skewness * sharpePerPeriod + ((kurtosis - 1) / 4) * sharpePerPeriod * sharpePerPeriod;
  if (!(varianceFactor > 0)) {
    throw new RangeError(`Non-normality terms make Sharpe SE undefined (varianceFactor=${varianceFactor})`);
  }
  const z = ((sharpePerPeriod - benchmark) * Math.sqrt(sampleLength - 1)) / Math.sqrt(varianceFactor);
  return normalCdf(z);
}

function sampleMeanAndStd(returns: readonly number[]): { mean: number; std: number } | null {
  const n = returns.length;
  if (n < 2) return null;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += returns[i];
  const mean = sum / n;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = returns[i] - mean;
    sumSq += d * d;
  }
  const variance = sumSq / (n - 1);
  if (!(variance > 0) || !Number.isFinite(variance)) return null;
  return { mean, std: Math.sqrt(variance) };
}

/** Sample skewness of a return series (0 when undefined). */
export function computeSampleSkewness(returns: readonly number[]): number {
  const stats = sampleMeanAndStd(returns);
  if (!stats) return 0;
  let m3 = 0;
  for (let i = 0; i < returns.length; i++) {
    const z = (returns[i] - stats.mean) / stats.std;
    m3 += z * z * z;
  }
  return m3 / returns.length;
}

/** Non-excess sample kurtosis of a return series (normal = 3; 3 when undefined). */
export function computeSampleKurtosis(returns: readonly number[]): number {
  const stats = sampleMeanAndStd(returns);
  if (!stats) return 3;
  let m4 = 0;
  for (let i = 0; i < returns.length; i++) {
    const z = (returns[i] - stats.mean) / stats.std;
    const z2 = z * z;
    m4 += z2 * z2;
  }
  return m4 / returns.length;
}

/** Compute Deflated Sharpe Ratio p-value (1 - probability) from returns and per-period Sharpe. */
export function computeDeflatedSharpePValue(
  returns: readonly number[],
  sharpePerPeriod: number,
  nTrials: number,
  deflatedSharpeFn?: DeflatedSharpeEvaluator,
): number | null {
  if (returns.length < 3 || !Number.isFinite(sharpePerPeriod)) return null;
  try {
    const trials = Number.isFinite(nTrials) ? Math.max(1, Math.floor(nTrials)) : 1;
    const skewness = computeSampleSkewness(returns);
    const kurtosis = computeSampleKurtosis(returns);
    const prob = deflatedSharpeFn
      ? deflatedSharpeFn({
          observedSharpe: sharpePerPeriod,
          nTrials: trials,
          sampleLength: returns.length,
          skewness,
          kurtosis,
        }).probability
      : probabilisticSharpeRatio(
          sharpePerPeriod,
          expectedMaxSharpe(trials, 1 / Math.sqrt(returns.length)),
          returns.length,
          skewness,
          kurtosis,
        );
    return Math.min(1, Math.max(0, 1 - prob));
  } catch {
    return null;
  }
}
