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
  | 'EXTREME_LONGSHOT_NO'
  | 'RETAIL_LONGSHOT_NO'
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
  /**
   * PM-LIVE-CALIBRATION: prevailing mid price (bid+ask)/2 at entry time. When provided,
   * the guard enforces a band-aware cap on how far the entry price can sit above the mid:
   * the tolerance is `max(0, MAX_ENTRY_VS_MID_BPS - haircutBps)`, so a wide-spread sweep that
   * fills 1000bps above mid would pass the price-band check (MID_RANGE, ALLOW) but book a
   * -1000bps CLV at fill, dragging meanCLV negative. Longshot bands get a tighter tolerance
   * because their quoted mid already embeds the favorite-longshot bias.
   */
  readonly referenceMid?: number;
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
/**
 * PM-LIVE-CALIBRATION: base cap on entry-vs-mid cost (bps), derived from the desk's OWN
 * execution boundaries rather than tuned on the ledger (anti-overfit). The effective cap for a
 * given entry is `max(0, MAX_ENTRY_VS_MID_BPS - haircutBps)` — see the band-aware cap block in
 * `evaluateLongshotCalibrationGuard`. A zero-haircut band (favorite / oracle) keeps the full 350.
 */
export const MAX_ENTRY_VS_MID_BPS = 350;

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
  if (
    input.referenceMid !== undefined &&
    (!Number.isFinite(input.referenceMid) || input.referenceMid <= 0 || input.referenceMid >= 1)
  ) {
    throw new RangeError(
      `referenceMid must be strictly inside (0, 1) when provided, received ${String(input.referenceMid)}`,
    );
  }

  const executionStyle = input.executionStyle ?? 'TAKER';
  const hasOracle = input.hasPrimarySourceOracle === true;

  let band: LongshotBand = 'MID_RANGE';
  let haircutBps = 0;

  // PM-LIVE-CALIBRATION: favorite-longshot bias is a property of PRICE, not side.
  // Mirror longshot bands onto NO side; NO favorites (>=0.70) stay uncalibrated by design.
  if (input.entryPrice < EXTREME_YES_THRESHOLD) {
    band = input.side === 'YES' ? 'EXTREME_LONGSHOT_YES' : 'EXTREME_LONGSHOT_NO';
    haircutBps = hasOracle ? 0 : EXTREME_HAIRCUT_BPS;
  } else if (input.entryPrice < RETAIL_YES_THRESHOLD) {
    band = input.side === 'YES' ? 'RETAIL_LONGSHOT_YES' : 'RETAIL_LONGSHOT_NO';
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

  const isExtremeLongshot = band === 'EXTREME_LONGSHOT_YES' || band === 'EXTREME_LONGSHOT_NO';
  const isRetailLongshot = band === 'RETAIL_LONGSHOT_YES' || band === 'RETAIL_LONGSHOT_NO';
  const isSub25Entry = input.entryPrice < RETAIL_YES_THRESHOLD;

  // P0-A: No taker entries below 0.25 on either YES or NO side (Maker-only or reject).
  const takerPermitted = !isSub25Entry;

  if (isExtremeLongshot && executionStyle === 'TAKER') {
    return {
      band,
      action: 'BLOCK_TAKER_LONGSHOT',
      haircutBps,
      adjustedNetEdge,
      allowTaker: false,
      reason: `Taker ${input.side}@${input.entryPrice.toFixed(3)} (<0.15) blocked; use passive Maker Ambush or skip`,
    };
  }

  if (isRetailLongshot && executionStyle === 'TAKER') {
    return {
      band,
      action: 'PASSIVE_MAKER_ONLY',
      haircutBps,
      adjustedNetEdge,
      allowTaker: false,
      reason: `Taker ${input.side}@${input.entryPrice.toFixed(3)} (<0.25) blocked (maker-only below 0.25); route to passive Maker`,
    };
  }

  // PM-LIVE-CALIBRATION: band-aware entry-vs-mid execution cost cap, applied ONLY to entries
  // that cleared the taker/maker routing above (so longshot Takers keep their more specific
  // BLOCK_TAKER_LONGSHOT / PASSIVE_MAKER_ONLY reason). A longshot's *quoted* mid already embeds
  // the favorite-longshot bias, so the bias-adjusted tolerance above the quoted mid is
  // MAX_ENTRY_VS_MID_BPS less the band haircut (floored at 0): a calibrated favorite (haircut=0)
  // keeps the full 350bps cap, a retail longshot (300bps) only 50bps, and an extreme longshot
  // (500bps) may not fill above its inflated mid at all. An oracle-backed entry (haircut=0)
  // likewise trusts the quoted mid. The tolerance is derived from the existing haircut
  // calibration — NOT tuned on the ledger (anti-overfit).
  //
  // REACHABILITY (honest scope): the live fill path (`poly-realtime-streamer-entry-gate.ts`)
  // is the only caller that passes `referenceMid`, and it hardcodes `executionStyle: 'TAKER'`.
  // There, sub-0.25 entries are already blocked by the routing above (so they never reach this
  // cap) and >=0.25 entries land in MID_RANGE/FAVORITE bands with haircut=0 (so the cap stays
  // the full 350bps, byte-identical to the old flat cap). The retail-50bps / extreme-0bps
  // tightening therefore engages today only for a MAKER + referenceMid invocation (e.g. a
  // future maker/ambush fill path that supplies the prevailing mid). This is a forward-looking
  // guard: it strictly tightens (never loosens) and is correct for any caller that passes the
  // mid, but it does not by itself change current live fill behavior.
  if (input.referenceMid !== undefined) {
    const entryVsMidBps = Math.round((input.entryPrice - input.referenceMid) * 10_000);
    const biasAdjustedCapBps = Math.max(0, MAX_ENTRY_VS_MID_BPS - haircutBps);
    if (entryVsMidBps > biasAdjustedCapBps) {
      return {
        band,
        action: 'SKIP_NEGATIVE_EDGE',
        haircutBps,
        adjustedNetEdge,
        allowTaker: false,
        reason: `${input.side}@${input.entryPrice.toFixed(3)} booked ${entryVsMidBps}bps above prevailing mid ${input.referenceMid.toFixed(3)} (> ${biasAdjustedCapBps}bps bias-adjusted cap for ${band}, haircut=${haircutBps}bps; wide-spread sweep worse than close price)`,
      };
    }
  }

  return {
    band,
    action: 'ALLOW',
    haircutBps,
    adjustedNetEdge,
    allowTaker: takerPermitted,
    reason: hasOracle
      ? `Primary-source oracle exempts ${band} haircut (netEdge=+${Math.round(adjustedNetEdge * 10_000)}bps${!takerPermitted ? ', maker-only' : ''})`
      : `Cleared ${band} calibration check (haircut=${haircutBps}bps, adjEdge=+${Math.round(adjustedNetEdge * 10_000)}bps${!takerPermitted ? ', maker-only' : ''})`,
  };
}

export function formatLongshotCalibrationLine(res: LongshotGuardResult): string {
  return `Calibration: ${res.band} | action=${res.action} | haircut=${res.haircutBps}bps | adjEdge=${Math.round(res.adjustedNetEdge * 10_000)}bps (${res.reason})`;
}
