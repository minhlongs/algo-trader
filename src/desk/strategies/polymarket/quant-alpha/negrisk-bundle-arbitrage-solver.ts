/**
 * Barrier KL/Bregman Frank-Wolfe projection behind the NegRisk bundle pricer. Pure maths.
 *
 * The feasible set M is a probability simplex restricted by implication edges:
 * if a market's outcome implies an enclosing market's outcome, its probability
 * can never exceed the enclosing one. Vertices of M are the ancestor-closed
 * subsets carrying uniform mass, so the linear minimisation oracle is exact.
 *
 * To avoid unbounded gradients at the simplex boundary under KL divergence
 * `D_KL(mu || theta) = sum(mu_i * ln(mu_i / theta_i))`, iterates are constrained
 * to the contracted polytope `M' = (1 - eps) * M + eps * u` where `u` is the
 * uniform interior point and `eps` decays adaptively toward `BARRIER_EPS_MIN`.
 */

export const BUNDLE_EPSILON = 1e-9;
export const PROB_FLOOR = 0.001;
export const PROB_CEIL = 0.999;
export const BARRIER_EPS_INIT = 0.1;
export const BARRIER_EPS_MIN = 1e-6;

/** `child` implies `parent`, so `p[child] <= p[parent]`. */
export interface ImplicationEdge {
  child: number;
  parent: number;
}

export type ProjectionDivergence = 'bregman-kl' | 'euclidean';

export interface BundleSolverOptions {
  maxIterations: number;
  tolerance: number;
  timeBudgetMs: number;
  /** Divergence objective; defaults to `'bregman-kl'`. */
  divergence?: ProjectionDivergence;
}

export interface BundleSolverResult {
  probabilities: number[];
  converged: boolean;
  iterations: number;
  elapsedMs: number;
}

/** Every subset of `[0, n)` that is closed under "take the parent too". */
export function ancestorClosedSets(nodeCount: number, edges: ImplicationEdge[]): number[][] {
  const sets: number[][] = [];
  const limit = 1 << nodeCount;
  for (let mask = 1; mask < limit; mask += 1) {
    if (isClosed(mask, edges)) sets.push(members(mask, nodeCount));
  }
  return sets;
}

function isClosed(mask: number, edges: ImplicationEdge[]): boolean {
  for (const edge of edges) {
    const hasChild = (mask & (1 << edge.child)) !== 0;
    const hasParent = (mask & (1 << edge.parent)) !== 0;
    if (hasChild && !hasParent) return false;
  }
  return true;
}

function members(mask: number, nodeCount: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < nodeCount; i += 1) if ((mask & (1 << i)) !== 0) out.push(i);
  return out;
}

/** Uniform vertex on one closed set: 1/|S| where S holds, 0 elsewhere. */
export function vertexFor(set: number[], nodeCount: number): number[] {
  const weight = 1 / Math.max(1, set.length);
  const out = new Array<number>(nodeCount).fill(0);
  for (const index of set) out[index] = weight;
  return out;
}

/** The vertex minimising `cost · v` over the feasible set. Exact, not greedy. */
export function linearMinimisationOracle(cost: number[], edges: ImplicationEdge[]): number[] {
  const nodeCount = cost.length;
  if (nodeCount === 0) return [];
  let bestSet: number[] = Array.from({ length: nodeCount }, (_, index) => index);
  let bestValue = Number.POSITIVE_INFINITY;
  for (const set of ancestorClosedSets(nodeCount, edges)) {
    let sum = 0;
    for (const index of set) sum += cost[index];
    const value = sum / set.length;
    if (value < bestValue - BUNDLE_EPSILON) {
      bestValue = value;
      bestSet = set;
    }
  }
  return vertexFor(bestSet, nodeCount);
}

/** Clamp a probability safely away from 0 and 1 so KL gradients never produce NaN/-Infinity. */
export function guardProbability(value: number): number {
  if (!Number.isFinite(value)) return PROB_FLOOR;
  if (value <= PROB_FLOOR) return PROB_FLOOR;
  if (value >= PROB_CEIL) return PROB_CEIL;
  return value;
}

/** Compute KL divergence `D_KL(mu || theta) = sum(mu_i * ln(mu_i / theta_i))`. */
export function klDivergence(mu: ReadonlyArray<number>, theta: ReadonlyArray<number>): number {
  let total = 0;
  for (let i = 0; i < mu.length; i += 1) {
    const m = mu[i];
    if (m <= 0) continue;
    const t = guardProbability(theta[i]);
    total += m * Math.log(m / t);
  }
  return total;
}

/**
 * Barrier KL/Bregman (default) or Squared-Euclidean Frank-Wolfe projection of
 * `reference` onto the implication-constrained simplex.
 */
export function frankWolfeProjection(
  reference: number[],
  edges: ImplicationEdge[],
  options: BundleSolverOptions,
): BundleSolverResult {
  const started = Date.now();
  const n = reference.length;
  if (n === 0) return { probabilities: [], converged: true, iterations: 0, elapsedMs: 0 };
  if (n === 1) return { probabilities: [1], converged: true, iterations: 0, elapsedMs: 0 };

  if (options.divergence === 'euclidean') {
    return euclideanFrankWolfe(reference, edges, options, started);
  }

  return barrierKlFrankWolfe(reference, edges, options, started);
}

function barrierKlFrankWolfe(
  reference: number[],
  edges: ImplicationEdge[],
  options: BundleSolverOptions,
  started: number,
): BundleSolverResult {
  const n = reference.length;
  // Guard reference probabilities into [0.001, 0.999] so ln(mu / theta) is always finite.
  const theta = reference.map(guardProbability);
  const thetaSum = theta.reduce((a, b) => a + b, 0);
  const thetaNorm = theta.map((v) => v / thetaSum);
  // Uniform interior point u = (1/n, ..., 1/n) is always ancestor-closed and strictly in (0, 1).
  const u = new Array<number>(n).fill(1 / n);

  // If normalized reference already satisfies all implication edges, it is the exact KL minimiser.
  const satisfiesEdges = edges.every((e) => thetaNorm[e.child] <= thetaNorm[e.parent] + BUNDLE_EPSILON);
  if (satisfiesEdges) {
    return { probabilities: thetaNorm, converged: true, iterations: 1, elapsedMs: Date.now() - started };
  }

  // Precompute ancestor-closed sets once so LMO does not re-enumerate bitmasks each iteration.
  const closedSets = ancestorClosedSets(n, edges);
  let eps = BARRIER_EPS_INIT;
  let point = [...u];
  let iterations = 0;
  let converged = false;
  const effTol = Math.max(options.tolerance, 1e-4);

  for (; iterations < options.maxIterations; iterations += 1) {
    const gradient = new Array<number>(n);
    for (let i = 0; i < n; i += 1) {
      const safeP = Math.max(1e-12, point[i]);
      gradient[i] = Math.log(safeP / theta[i]) + 1;
    }

    const vertex = lmoFromSets(gradient, closedSets, n);
    const toward = new Array<number>(n);
    for (let i = 0; i < n; i += 1) {
      toward[i] = (1 - eps) * vertex[i] + eps * u[i];
    }

    let gap = dot(gradient, point) - dot(gradient, toward);
    const gU = dot(gradient, point) - dot(gradient, u);

    // Adaptive barrier contraction decay toward BARRIER_EPS_MIN.
    const prevEps = eps;
    if (gU < -1e-12) {
      const candidateEps = gap / (-4 * gU);
      if (candidateEps < eps) {
        eps = Math.max(BARRIER_EPS_MIN, Math.min(candidateEps, eps / 2));
      }
    } else if (gap <= effTol && eps > BARRIER_EPS_MIN) {
      eps = Math.max(BARRIER_EPS_MIN, eps / 2);
    }

    if (eps !== prevEps) {
      for (let i = 0; i < n; i += 1) {
        toward[i] = (1 - eps) * vertex[i] + eps * u[i];
      }
      gap = dot(gradient, point) - dot(gradient, toward);
    }

    if (gap <= effTol && eps <= Math.max(BARRIER_EPS_MIN, effTol)) {
      converged = true;
      break;
    }
    if (Date.now() - started > options.timeBudgetMs) break;

    const direction = new Array<number>(n);
    for (let i = 0; i < n; i += 1) direction[i] = toward[i] - point[i];

    const step = exactKlStep(theta, point, direction);
    if (step <= 0) {
      if (eps <= Math.max(BARRIER_EPS_MIN, effTol)) {
        converged = gap <= effTol * 10;
        break;
      }
      eps = Math.max(BARRIER_EPS_MIN, eps / 2);
      continue;
    }

    for (let i = 0; i < n; i += 1) {
      point[i] = Math.max(1e-12, point[i] + step * direction[i]);
    }
  }

  return { probabilities: point, converged, iterations, elapsedMs: Date.now() - started };
}

function euclideanFrankWolfe(
  reference: number[],
  edges: ImplicationEdge[],
  options: BundleSolverOptions,
  started: number,
): BundleSolverResult {
  const n = reference.length;
  const closedSets = ancestorClosedSets(n, edges);
  let point = lmoFromSets(reference.map((v) => -v), closedSets, n);
  let iterations = 0;
  let converged = false;

  for (; iterations < options.maxIterations; iterations += 1) {
    const gradient = point.map((value, index) => 2 * (value - reference[index]));
    const toward = lmoFromSets(gradient, closedSets, n);
    const gap = dot(gradient, point) - dot(gradient, toward);
    if (gap <= options.tolerance) {
      converged = true;
      break;
    }
    if (Date.now() - started > options.timeBudgetMs) break;
    const direction = toward.map((value, index) => value - point[index]);
    const step = exactEuclideanStep(reference, point, direction);
    if (step <= 0) {
      converged = gap <= options.tolerance;
      break;
    }
    point = point.map((value, index) => value + step * direction[index]);
  }

  return { probabilities: point, converged, iterations, elapsedMs: Date.now() - started };
}

function lmoFromSets(cost: number[], closedSets: number[][], nodeCount: number): number[] {
  let bestSet = closedSets[closedSets.length - 1] ?? Array.from({ length: nodeCount }, (_, i) => i);
  let bestValue = Number.POSITIVE_INFINITY;
  for (const set of closedSets) {
    let sum = 0;
    for (const index of set) sum += cost[index];
    const value = sum / set.length;
    if (value < bestValue - BUNDLE_EPSILON) {
      bestValue = value;
      bestSet = set;
    }
  }
  return vertexFor(bestSet, nodeCount);
}

/** Exact 1D line search minimising `D_KL(point + γ·direction || theta)` over `γ ∈ [0, 1]`. */
function exactKlStep(theta: number[], point: number[], direction: number[]): number {
  const derivAt = (gamma: number): number => {
    let d = 0;
    for (let i = 0; i < point.length; i += 1) {
      const p = Math.max(1e-15, point[i] + gamma * direction[i]);
      d += direction[i] * (Math.log(p / theta[i]) + 1);
    }
    return d;
  };

  if (derivAt(0) >= 0) return 0;
  if (derivAt(1) <= 0) return 1;

  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 30; iter += 1) {
    const mid = 0.5 * (lo + hi);
    if (derivAt(mid) < 0) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** Closest point on the segment `point + γ·direction` to the reference (Euclidean). */
function exactEuclideanStep(reference: number[], point: number[], direction: number[]): number {
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < point.length; i += 1) {
    numerator += (reference[i] - point[i]) * direction[i];
    denominator += direction[i] * direction[i];
  }
  if (!(denominator > 0)) return 0;
  return Math.min(1, Math.max(0, numerator / denominator));
}

function dot(left: number[], right: number[]): number {
  let total = 0;
  for (let i = 0; i < left.length; i += 1) total += left[i] * right[i];
  return total;
}
