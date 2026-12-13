/**
 * YES/NO Side Price Parity Invariant & Inverted-Exit Anomaly Detector (P0-A).
 *
 * Prevents shadow/weather trades from recording inverted-side prices (e.g. buying NO
 * while booking the YES ask, causing entry + exit ~= 1.00 and catastrophic phantom CLV).
 */

export class SidePriceParityError extends Error {
  readonly code: 'INVERTED_SIDE_PRICE' | 'SIDE_PRICE_MISMATCH' | 'INVALID_PRICE';

  constructor(
    code: 'INVERTED_SIDE_PRICE' | 'SIDE_PRICE_MISMATCH' | 'INVALID_PRICE',
    message: string,
  ) {
    super(message);
    this.name = 'SidePriceParityError';
    this.code = code;
  }
}

export interface SidePriceParityInput {
  readonly side: 'YES' | 'NO';
  readonly entryPrice: number;
  readonly yesBestAsk: number;
  readonly noBestAsk: number;
  /** Maximum allowed absolute deviation between entryPrice and expected side ask (default 0.05). */
  readonly tolerance?: number;
}

export interface SidePriceParityResult {
  readonly ok: true;
  readonly side: 'YES' | 'NO';
  readonly expectedSideAsk: number;
  readonly entryPrice: number;
  readonly delta: number;
}

export interface InvertedExitAnomalyInput {
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly holdMs: number;
  readonly clvBps: number;
}

export interface InvertedExitAnomalyResult {
  readonly isAnomaly: boolean;
  readonly priceSum: number;
  readonly sumGapFromOne: number;
  readonly reason: string | null;
}

const DEFAULT_PARITY_TOLERANCE = 0.05;
const INVERTED_SUM_GAP_MAX = 0.05;
const INVERTED_DELTA_MIN = 0.1;
const ANOMALY_HOLD_MS_MAX = 10 * 60_000;
const ANOMALY_CLV_BPS_MAX = -2000;

function assertUnitOpenInterval(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new SidePriceParityError(
      'INVALID_PRICE',
      `${name} must be strictly inside (0, 1), received ${String(value)}`,
    );
  }
}

/**
 * Verifies that `entryPrice` aligns with `yesBestAsk` when `side === 'YES'` and
 * with `noBestAsk` when `side === 'NO'`. Fails closed by throwing `SidePriceParityError`
 * on inverted-side prices (`|entryPrice + expectedSideAsk - 1| < 0.05 && |entryPrice - expectedSideAsk| > 0.10`)
 * or deviations exceeding `tolerance`.
 */
export function assertSidePriceParity(input: SidePriceParityInput): SidePriceParityResult {
  if (input.side !== 'YES' && input.side !== 'NO') {
    throw new SidePriceParityError(
      'INVALID_PRICE',
      `side must be YES or NO, received ${String(input.side)}`,
    );
  }
  assertUnitOpenInterval('entryPrice', input.entryPrice);
  assertUnitOpenInterval('yesBestAsk', input.yesBestAsk);
  assertUnitOpenInterval('noBestAsk', input.noBestAsk);

  const tolerance = input.tolerance ?? DEFAULT_PARITY_TOLERANCE;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new SidePriceParityError(
      'INVALID_PRICE',
      `tolerance must be a non-negative finite number, received ${String(tolerance)}`,
    );
  }

  const expectedSideAsk = input.side === 'YES' ? input.yesBestAsk : input.noBestAsk;
  const delta = Math.abs(input.entryPrice - expectedSideAsk);
  const invertedSumGap = Math.abs(input.entryPrice + expectedSideAsk - 1);

  if (invertedSumGap < INVERTED_SUM_GAP_MAX && delta > INVERTED_DELTA_MIN) {
    throw new SidePriceParityError(
      'INVERTED_SIDE_PRICE',
      `Inverted ${input.side} side price: entry=${input.entryPrice.toFixed(4)} vs expected ${input.side} ask=${expectedSideAsk.toFixed(4)} (sum=${(input.entryPrice + expectedSideAsk).toFixed(4)}, delta=${delta.toFixed(4)})`,
    );
  }

  if (delta > tolerance) {
    throw new SidePriceParityError(
      'SIDE_PRICE_MISMATCH',
      `${input.side} entry=${input.entryPrice.toFixed(4)} deviates from expected ask=${expectedSideAsk.toFixed(4)} by ${delta.toFixed(4)} (> tolerance ${tolerance.toFixed(4)})`,
    );
  }

  return {
    ok: true,
    side: input.side,
    expectedSideAsk,
    entryPrice: input.entryPrice,
    delta,
  };
}

/**
 * Flags the inverted-side exit anomaly signature:
 * `|entryPrice + exitPrice - 1| < 0.05 && holdMs < 10 min && clvBps < -2000`.
 */
export function detectInvertedExitAnomaly(
  input: InvertedExitAnomalyInput,
): InvertedExitAnomalyResult {
  const priceSum = input.entryPrice + input.exitPrice;
  const sumGapFromOne = Math.abs(priceSum - 1);
  const isAnomaly =
    Number.isFinite(input.entryPrice) &&
    Number.isFinite(input.exitPrice) &&
    Number.isFinite(input.holdMs) &&
    Number.isFinite(input.clvBps) &&
    sumGapFromOne < INVERTED_SUM_GAP_MAX &&
    input.holdMs < ANOMALY_HOLD_MS_MAX &&
    input.clvBps < ANOMALY_CLV_BPS_MAX;

  return {
    isAnomaly,
    priceSum,
    sumGapFromOne,
    reason: isAnomaly
      ? `Inverted exit anomaly: entry(${input.entryPrice.toFixed(3)}) + exit(${input.exitPrice.toFixed(3)}) = ${priceSum.toFixed(3)} (~1.00), holdMs=${input.holdMs}, clvBps=${input.clvBps}`
      : null,
  };
}
