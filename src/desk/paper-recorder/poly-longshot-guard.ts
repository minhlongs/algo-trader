/**
 * Jon-Becker Empirical Favorite-Longshot & Maker/Taker Calibration Guard (MIT).
 *
 * Adapted idiomatically from empirical prediction-market calibration math
 * (`EV = 100 * W - P`, `Jon-Becker/prediction-market-analysis`, MIT, SHA `267e2b08a7cf`)
 * and validated against PolyKit's own recorded Orca ledger where low-probability Taker
 * YES entries (<0.25) accounted for >90% of modern realized stop-loss drawdown.
 */

export type LongshotBand =
  | 'EXTREME_LONGSHOT_YES'
  | 'RETAIL_LONGSHOT_YES'
  | 'MID_RANGE'
  | 'FAVORITE_NO_CALIBRATED'
  | 'FAVORITE_YES';

export type LongshotGuardAction =
  | 'ALLOW'
  | 'PASSIVE_MAKER_ONLY'
  | 'BLOCK_TAKER_LONGSHOT'
  | 'SKIP_NEGATIVE_EDGE';

export interface LongshotGuardInput {
  readonly side: 'YES' | 'NO';
  /** Effective entry price for the chosen side in (0, 1). */
  readonly entryPrice: number;
  /** Estimated net edge after fees/slippage as a probability delta (e.g. 0.08 = +800 bps). */
  readonly rawNetEdge: number;
  readonly executionStyle?: 'TAKER' | 'MAKER';
  /** True only when backed by a hard external physical/cross-venue oracle (e.g. METAR, Kalshi). */
  readonly hasPrimarySourceOracle?: boolean;
}

export interface LongshotGuardResult {
  readonly band: LongshotBand;
  readonly action: LongshotGuardAction;
  readonly haircutBps: number;
  readonly adjustedNetEdge: number;
  readonly allowTaker: boolean;
  readonly reason: string;
}

const EXTREME_YES_THRESHOLD = 0.15;
const RETAIL_YES_THRESHOLD = 0.25;
const EXTREME_HAIRCUT_BPS = 500;
const RETAIL_HAIRCUT_BPS = 300;
const LONGSHOT_MIN_ADJUSTED_EDGE = 0.08;

function round4(n: number): number {
  const r = Math.round(n * 10_000) / 10_000;
  return Object.is(r, -0) ? 0 : r;
}

export function evaluateLongshotCalibrationGuard(input: LongshotGuardInput): LongshotGuardResult {
  if (input.side !== 'YES' && input.side !== 'NO') {
    throw new RangeError(`side must be YES or NO, received ${String(input.side)}`);
  }
  if (!Number.isFinite(input.entryPrice) || input.entryPrice <= 0 || input.entryPrice >= 1) {
    throw new RangeError(`entryPrice must be strictly inside (0, 1), received ${String(input.entryPrice)}`);
  }
  if (!Number.isFinite(input.rawNetEdge)) {
    throw new RangeError(`rawNetEdge must be finite, received ${String(input.rawNetEdge)}`);
  }

  const executionStyle = input.executionStyle ?? 'TAKER';
  const hasOracle = input.hasPrimarySourceOracle === true;

  let band: LongshotBand = 'MID_RANGE';
  let haircutBps = 0;

  if (input.side === 'YES' && input.entryPrice < EXTREME_YES_THRESHOLD) {
    band = 'EXTREME_LONGSHOT_YES';
    haircutBps = hasOracle ? 0 : EXTREME_HAIRCUT_BPS;
  } else if (input.side === 'YES' && input.entryPrice < RETAIL_YES_THRESHOLD) {
    band = 'RETAIL_LONGSHOT_YES';
    haircutBps = hasOracle ? 0 : RETAIL_HAIRCUT_BPS;
  } else if (input.side === 'NO' && input.entryPrice >= 0.7) {
    band = 'FAVORITE_NO_CALIBRATED';
    haircutBps = 0;
  } else if (input.side === 'YES' && input.entryPrice >= 0.7) {
    band = 'FAVORITE_YES';
    haircutBps = 0;
  }

  const adjustedNetEdge = round4(input.rawNetEdge - haircutBps / 10_000);

  if (adjustedNetEdge <= 0) {
    return {
      band,
      action: 'SKIP_NEGATIVE_EDGE',
      haircutBps,
      adjustedNetEdge,
      allowTaker: false,
      reason: `Net edge ${(adjustedNetEdge * 10_000).toFixed(0)}bps <= 0 after ${haircutBps}bps favorite-longshot haircut (${band})`,
    };
  }

  const takerPermitted =
    hasOracle ||
    (band !== 'EXTREME_LONGSHOT_YES' &&
      !(band === 'RETAIL_LONGSHOT_YES' && adjustedNetEdge < LONGSHOT_MIN_ADJUSTED_EDGE));

  if (band === 'EXTREME_LONGSHOT_YES' && executionStyle === 'TAKER' && !hasOracle) {
    return {
      band,
      action: 'BLOCK_TAKER_LONGSHOT',
      haircutBps,
      adjustedNetEdge,
      allowTaker: false,
      reason: `Taker YES@${input.entryPrice.toFixed(3)} (<0.15) blocked without primary-source oracle; use passive Maker Ambush or skip`,
    };
  }

  if (
    band === 'RETAIL_LONGSHOT_YES' &&
    executionStyle === 'TAKER' &&
    !hasOracle &&
    adjustedNetEdge < LONGSHOT_MIN_ADJUSTED_EDGE
  ) {
    return {
      band,
      action: 'PASSIVE_MAKER_ONLY',
      haircutBps,
      adjustedNetEdge,
      allowTaker: false,
      reason: `Taker YES@${input.entryPrice.toFixed(3)} (<0.25) adjusted edge ${(adjustedNetEdge * 100).toFixed(1)}% < 8.0% hurdle; route to passive Maker`,
    };
  }

  return {
    band,
    action: 'ALLOW',
    haircutBps,
    adjustedNetEdge,
    allowTaker: takerPermitted,
    reason: hasOracle
      ? `Primary-source oracle exempts ${band} (netEdge=+${Math.round(adjustedNetEdge * 10_000)}bps)`
      : `Cleared ${band} calibration check (haircut=${haircutBps}bps, adjEdge=+${Math.round(adjustedNetEdge * 10_000)}bps${!takerPermitted ? ', maker-only' : ''})`,
  };
}

export function formatLongshotCalibrationLine(res: LongshotGuardResult): string {
  return `Calibration: ${res.band} | action=${res.action} | haircut=${res.haircutBps}bps | adjEdge=${Math.round(res.adjustedNetEdge * 10_000)}bps (${res.reason})`;
}
