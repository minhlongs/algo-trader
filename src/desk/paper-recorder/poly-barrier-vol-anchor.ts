/**
 * poly-barrier-vol-anchor.ts — Tenor cap (6h–72h), 24h Parkinson + IV + Student-t
 * fat-tail volatility anchor, and ownership helper for `barrier-vol-quant` (<200 LOC).
 */

export const BARRIER_MIN_TENOR_HOURS = 6;
export const BARRIER_MAX_TENOR_HOURS = 72;
export const DEFAULT_STUDENT_T_DOF = 5;
export const BARRIER_STRATEGY_ARM = 'barrier-vol-quant';
/** Broadie-Glasserman-Kou discrete barrier continuity constant: -zeta(1/2) / sqrt(2*pi). */
export const BGK_CONTINUITY_BETA = 0.582597;

/**
 * Exact closed-form CDF of the standard Student-t distribution with dof = 5.
 * For standardized z-score with unit variance, pass `t = z * sqrt(5 / 3)`.
 */
export function studentT5Cdf(t: number): number {
  if (Number.isNaN(t)) return Number.NaN;
  if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
  const u = t / Math.sqrt(5);
  const inv = 1 / (1 + u * u);
  const cdf = 0.5 + (Math.atan(u) + u * inv * (1 + (2 / 3) * inv)) / Math.PI;
  return Math.min(1, Math.max(0, cdf));
}

export interface BarrierTenorCheck {
  eligible: boolean;
  reason?: string;
}

export interface AnchoredVolInput {
  sigma1m: number;
  high24h?: number | null;
  low24h?: number | null;
  impliedVolAnnual?: number | null;
  studentTDof?: number;
}

export interface AnchoredVolResult {
  annualVol: number;
  /** Variance-matched blended base volatility (before linear Student-t multiplier), clamped to [0.35, 2.0]. */
  blendedBaseAnnualVol: number;
  sigma1mAnnual: number;
  parkinson24hAnnual: number | null;
  impliedVolAnnual: number | null;
  fatTailMultiplier: number;
}

export interface BarrierOwnershipCandidate {
  strategy?: string | null;
  strategy_arm?: string | null;
  source?: string | null;
}

/**
 * Enforce 6h–72h tenor window for barrier-vol-quant:
 * - Rejects >72h so 1-minute realized vol is never extrapolated over multi-week horizons.
 * - Rejects <6h to avoid terminal gamma / microstructure noise.
 */
export function isEligibleBarrierTenor(hoursToExpiry: number): BarrierTenorCheck {
  if (!Number.isFinite(hoursToExpiry) || hoursToExpiry <= 0) {
    return { eligible: false, reason: 'invalid_tenor' };
  }
  if (hoursToExpiry < BARRIER_MIN_TENOR_HOURS) {
    return {
      eligible: false,
      reason: `tenor_below_min_${BARRIER_MIN_TENOR_HOURS}h_gamma_noise`,
    };
  }
  if (hoursToExpiry > BARRIER_MAX_TENOR_HOURS) {
    return {
      eligible: false,
      reason: `tenor_above_max_${BARRIER_MAX_TENOR_HOURS}h_extrapolation_cap`,
    };
  }
  return { eligible: true };
}

/**
 * Compute anchored annualized volatility for crypto barrier pricing:
 * 1. Annualizes 1m realized sigma (`sigma1m * sqrt(525_600)`).
 * 2. Computes 24h Parkinson volatility `sqrt(ln(H/L)^2 / (4 * ln(2))) * sqrt(365)` when H/L are available
 *    and floors realized vol against it so quiet 1m spells never underprice touch risk.
 * 3. Blends 50/50 with `impliedVolAnnual` (e.g. Deribit ATM IV) when provided.
 * 4. Applies conservative Student-t fat-tail multiplier `sqrt(dof / (dof - 2))` (default dof=5 -> ~1.291x, capped 1.5x).
 */
export function computeAnchoredAnnualizedVol(input: AnchoredVolInput): AnchoredVolResult {
  const sigma1mAnnual =
    Number.isFinite(input.sigma1m) && input.sigma1m > 0
      ? input.sigma1m * Math.sqrt(525_600)
      : 0;

  let parkinson24hAnnual: number | null = null;
  if (
    typeof input.high24h === 'number' &&
    typeof input.low24h === 'number' &&
    Number.isFinite(input.high24h) &&
    Number.isFinite(input.low24h) &&
    input.high24h > 0 &&
    input.low24h > 0 &&
    input.high24h >= input.low24h
  ) {
    const logHL = Math.log(input.high24h / input.low24h);
    parkinson24hAnnual = Math.sqrt((logHL * logHL) / (4 * Math.LN2)) * Math.sqrt(365);
  }

  const realizedAnchor =
    parkinson24hAnnual !== null && parkinson24hAnnual > 0
      ? Math.max(sigma1mAnnual, parkinson24hAnnual)
      : sigma1mAnnual;

  const validIv =
    typeof input.impliedVolAnnual === 'number' &&
    Number.isFinite(input.impliedVolAnnual) &&
    input.impliedVolAnnual > 0
      ? input.impliedVolAnnual
      : null;

  const blendedBase =
    validIv !== null
      ? realizedAnchor > 0
        ? 0.5 * realizedAnchor + 0.5 * validIv
        : validIv
      : realizedAnchor;

  const dof =
    typeof input.studentTDof === 'number' && Number.isFinite(input.studentTDof) && input.studentTDof > 2
      ? input.studentTDof
      : DEFAULT_STUDENT_T_DOF;
  const fatTailMultiplier = Math.min(1.5, Math.sqrt(dof / (dof - 2)));

  const rawAnchored = blendedBase * fatTailMultiplier;
  const annualVol = Math.min(2.0, Math.max(0.35, rawAnchored));
  const blendedBaseAnnualVol = Math.min(2.0, Math.max(0.35, blendedBase));

  return {
    annualVol: Number(annualVol.toFixed(6)),
    blendedBaseAnnualVol: Number(blendedBaseAnnualVol.toFixed(6)),
    sigma1mAnnual: Number(sigma1mAnnual.toFixed(6)),
    parkinson24hAnnual: parkinson24hAnnual !== null ? Number(parkinson24hAnnual.toFixed(6)) : null,
    impliedVolAnnual: validIv !== null ? Number(validIv.toFixed(6)) : null,
    fatTailMultiplier: Number(fatTailMultiplier.toFixed(6)),
  };
}

/**
 * Identifies positions owned by `barrier-vol-quant` so LLM panic-close loops
 * do not prematurely override quantitative barrier positions.
 */
export function isBarrierOwnedTrade(trade: BarrierOwnershipCandidate | null | undefined): boolean {
  if (!trade) return false;
  const strat = (trade.strategy ?? trade.strategy_arm ?? '').trim().toLowerCase();
  if (strat === BARRIER_STRATEGY_ARM) return true;
  const src = (trade.source ?? '').trim().toLowerCase();
  return src === 'ws-barrier-quant';
}
