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
  /**
   * PM-LIVE-CALIBRATION (wave 222): the caller's minimum raw-edge bar (probability units,
   * e.g. 0.065 = 650bps) — the entry gate passes its computed `requiredEdge`. When provided,
   * the guard additionally requires the confidence-SHRUNK edge (`calibratedNetEdge`) to clear
   * the SAME floor for TAKER entries without a primary-source oracle: a claim whose Jon-Becker
   * overconfidence discount pulls it below the arm's own conviction bar is routed
   * PASSIVE_MAKER_ONLY instead of being taken at face value. No new threshold is introduced —
   * the floor is the caller's existing bar and the shrink is the invariant-locked ramp.
   * Non-finite or <= 0 values are treated as absent (this gate alone stays fail-open for a
   * corrupt floor; the caller's raw-edge check remains the fail-closed primary).
   */
  readonly minEdgeFloor?: number;
}

export interface LongshotGuardResult {
  readonly band: LongshotBand;
  readonly action: LongshotGuardAction;
  readonly haircutBps: number;
  readonly adjustedNetEdge: number;
  /**
   * PM-LIVE-CALIBRATION: confidence-shrunk view of the claimed edge
   * (`rawNetEdge * shrinkFactor` for positive edges; rawNetEdge unchanged otherwise).
   * `adjustedNetEdge` stays the invariant-locked (I3) arithmetic result consumed by the
   * devil gate's MAKER_ONLY eligibility. Since wave 222 the shrunk edge ALSO feeds exactly
   * one routing decision — the `minEdgeFloor` calibration gate (TAKER, no oracle) — so the
   * ramp is no longer advisory-only; it never alters `adjustedNetEdge` or the haircut math.
   */
  readonly calibratedNetEdge: number;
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

/**
 * PM-LIVE-CALIBRATION: execution-style discount factor on the bias-adjusted cap.
 * TAKER entries cross the bid-ask spread by definition, so their fill price is structurally
 * above mid. A flat 350bps tolerance allows spread-crossing fills that book -200 to -300bps
 * CLV at fill (observed: meanCLV=-93.6bps across N=44 modern entries). TAKER entries get
 * half the MAKER cap (175bps for a zero-haircut band) — derived from the structural property
 * that TAKER always pays the spread, NOT tuned on the ledger.
 */
export const TAKER_ENTRY_VS_MID_DISCOUNT = 0.5;

/**
 * PM-LIVE-CALIBRATION (model-overconfidence layer): extremity of the model's CLAIMED win
 * probability, `|impliedWinProb - 0.5| * 2` clamped to [0, 1]. Jon-Becker calibration error
 * concentrates in the probability TAILS, so the desk's own N=52 modern ledger was bucketed by
 * claimed pWin: >=0.90 won 2/11 and 0.70-0.80 won 1/8 (meanCLV -387bps) while claimed edge
 * magnitude had no predictive power (5-10%: 6/19, 10-20%: 3/22, >=20%: 2/11 wins). The
 * price-band haircut above calibrates the PRICE; this layer calibrates the CLAIM.
 */
export const NEUTRAL_EXTREMITY = 0.4;

/**
 * PM-LIVE-CALIBRATION: extremity at/above which an un-oracle-backed TAKER entry claiming
 * implied pWin >= 0.90 or <= 0.10 is routed PASSIVE_MAKER_ONLY (allowTaker=false). 0.8 is
 * the decile-tail threshold — the outer 10% of the probability scale — chosen structurally
 * (calibration error concentrates at the tails), NOT tuned on the ledger. The live entry gate
 * consumes `allowTaker` as its only guard field, so this flip is the fix's live lever; the
 * devil gate keeps MAKER_ONLY eligibility because `adjustedNetEdge` (invariant I3) is untouched.
 */
export const EXTREME_CONFIDENCE_EXTREMITY = 0.8;

/**
 * PM-LIVE-CALIBRATION: maximum confidence-shrink factor applied to a POSITIVE claimed edge
 * at extremity 1.0. The advisory `calibratedNetEdge` ramps linearly from 1.0 at
 * NEUTRAL_EXTREMITY to `1 - MAX_EDGE_SHRINK` at extremity 1.0 (e.g. pWin 0.90 -> x0.667,
 * 0.95 -> x0.583, 1.0 -> x0.5). Advisory only — `adjustedNetEdge` stays invariant-locked.
 */
export const MAX_EDGE_SHRINK = 0.5;

function round4(n: number): number {
  const r = Math.round(n * 10_000) / 10_000;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * EVERGREEN-INVARIANT-POLY-LONGSHOT-GUARD (BUG-3): round4 is NOT overflow-safe.
 * For |n| > Number.MAX_VALUE / 10_000 ≈ 1.7977e304, `n * 10_000` overflows to ±Infinity,
 * `Math.round(±Infinity)` is ±Infinity, and `±Infinity / 10_000` is ±Infinity — but
 * `Number.isFinite` accepted such rawNetEdge values on input (MAX_VALUE, 1e308 pass the
 * validation gate), so the guard could return `adjustedNetEdge = ±Infinity` while still
 * emitting ALLOW / allowTaker=true. Downstream `poly-devil-deterministic-gate.ts` gates
 * MAKER_ONLY on `adjustedNetEdge > 0` (Infinity > 0 is true), so a corrupted edge would be
 * laundered into a CAUTION verdict instead of failing closed. Clamp the rounded result back
 * to a finite value, preserving sign. NaN (unreachable from the validated call site) also
 * fails closed to -MAX_VALUE → SKIP_NEGATIVE_EDGE.
 */
function round4Safe(n: number): number {
  const r = round4(n);
  if (Number.isNaN(r)) return -Number.MAX_VALUE;
  if (!Number.isFinite(r)) return r > 0 ? Number.MAX_VALUE : -Number.MAX_VALUE;
  return r;
}

/**
 * EVERGREEN-INVARIANT-POLY-LONGSHOT-GUARD (review MEDIUM): bps display conversion is also
 * overflow-prone — `MAX_VALUE * 10_000` re-overflows to Infinity, so reason/formatter strings
 * would emit "Infinitybps" for clamped edges. Clamp the bps value to ±MAX_VALUE so display
 * strings never contain Infinity/NaN regardless of the underlying edge magnitude.
 */
function bpsOf(edge: number): number {
  const bps = edge * 10_000;
  if (!Number.isFinite(bps)) return bps > 0 ? Number.MAX_VALUE : -Number.MAX_VALUE;
  return Math.round(bps);
}

/**
 * PM-LIVE-CALIBRATION: Single fail-safe mid-price builder shared across live streamer entry gate,
 * deterministic devil pre-gate, and devil evidence brief. Returns `(bestBid + bestAsk) / 2` only
 * when both quotes are finite, strictly inside `(0, 1)`, and uncrossed (`bestBid <= bestAsk`);
 * otherwise returns `undefined` so corrupt/one-sided books never throw or pass bogus mids.
 */
export function computeReferenceMid(
  bestBid: number | null | undefined,
  bestAsk: number | null | undefined,
): number | undefined {
  if (
    bestBid === null ||
    bestBid === undefined ||
    bestAsk === null ||
    bestAsk === undefined ||
    !Number.isFinite(bestBid) ||
    !Number.isFinite(bestAsk) ||
    bestBid <= 0 ||
    bestBid >= 1 ||
    bestAsk <= 0 ||
    bestAsk >= 1 ||
    bestBid > bestAsk
  ) {
    return undefined;
  }
  const mid = (bestBid + bestAsk) / 2;
  return Number.isFinite(mid) && mid > 0 && mid < 1 ? mid : undefined;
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

  // PM-LIVE-CALIBRATION (model-overconfidence layer): reconstruct the model's CLAIMED win
  // probability for the chosen side. `impliedWinProb = entryPrice + rawNetEdge` is EXACT for
  // every caller in the desk: the live entry gate computes `netEdge = pWin - effectiveCostWithFee`
  // and passes that SAME `effectiveCostWithFee` as `entryPrice`, so the taker-fee term cancels
  // (fee drag affects realized PnL/CLV, NOT this reconstruction); the devil gate and devil
  // evidence pass `rawNetEdge = winProb - entryPx`. No new input field is needed. Extremity is
  // clamped to [0, 1] so corrupt/huge edges (MAX_VALUE passes the finite-validation gate) can
  // never put Infinity/NaN into a reason string or the shrink factor.
  const impliedWinProb = input.entryPrice + input.rawNetEdge;
  const extremity = Math.min(1, Math.max(0, Math.abs(impliedWinProb - 0.5) * 2));
  const shrinkFactor = Math.max(
    1 - MAX_EDGE_SHRINK,
    1 - (MAX_EDGE_SHRINK * Math.max(0, extremity - NEUTRAL_EXTREMITY)) / (1 - NEUTRAL_EXTREMITY),
  );
  // Advisory only: shrink the CLAIMED positive edge by the overconfidence factor. Negative /
  // zero edges pass through unshrunk (the edge gate below already SKIPs them; shrinking a
  // negative edge toward zero would misrepresent it as "less bad" rather than uncalibrated).
  const calibratedNetEdge =
    input.rawNetEdge > 0 ? round4Safe(input.rawNetEdge * shrinkFactor) : input.rawNetEdge;

  const adjustedNetEdge = round4Safe(input.rawNetEdge - haircutBps / 10_000);

  if (adjustedNetEdge <= 0) {
    return {
      band,
      action: 'SKIP_NEGATIVE_EDGE',
      haircutBps,
      adjustedNetEdge,
      calibratedNetEdge,
      allowTaker: false,
      reason: `Net edge ${bpsOf(adjustedNetEdge)}bps <= 0 after ${haircutBps}bps favorite-longshot haircut (${band})`,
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
      calibratedNetEdge,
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
      calibratedNetEdge,
      allowTaker: false,
      reason: `Taker ${input.side}@${input.entryPrice.toFixed(3)} (<0.25) blocked (maker-only below 0.25); route to passive Maker`,
    };
  }

  // PM-LIVE-CALIBRATION (model-overconfidence TAKER block): a TAKER entry claiming implied
  // pWin >= 0.90 or <= 0.10 (extremity >= 0.8) without a primary-source oracle is routed
  // PASSIVE_MAKER_ONLY. Ledger evidence (N=52 modern closed): the pWin >= 0.90 bucket won
  // 2/11 — the outer decile of the probability scale, where Jon-Becker calibration error
  // concentrates. The price-band haircut cannot see this: the entry PRICE was a calibrated
  // favorite; the model's CLAIMED probability was the overconfident side.
  //
  // HONEST SCOPE (review HIGH-1): the toxic pattern `wksf6` (NO@0.789, claimed pWin=0.849,
  // extremity 0.698) is NOT blocked by this layer — it sits inside the shrink ramp, where
  // `calibratedNetEdge` (0.0451 vs raw 0.06) is the only discount it receives. The ledger's
  // worst-CLV bucket (claimed pWin 0.70-0.80) likewise passes: extending the block below the
  // 0.90 decile boundary would be tuning on the 52-trade ledger, which the anti-overfit
  // discipline forbids. The decile tail is the structural anchor; the ramp is the middle
  // ground — since wave 222 it is load-bearing via the `minEdgeFloor` gate below (the
  // shrunk edge must still clear the caller's conviction floor), NOT a new threshold.
  //
  // Routing order (locked by invariants I4/I5): the edge gate (SKIP_NEGATIVE_EDGE) and the
  // sub-0.25 TAKER routing above fire FIRST, so this block only ever sees entries >= 0.25
  // with positive adjusted edge. The `entryPrice >= 0.25` guard is therefore redundant for
  // TAKER (all sub-0.25 Takers returned above) but kept as an explicit fail-closed contract.
  // The low tail (implied <= 0.10) is unreachable here by construction (implied <= 0.10 with
  // entry >= 0.25 forces rawNetEdge < 0 -> SKIP first); the condition stays symmetric so a
  // future routing change cannot silently reopen the tail.
  //
  // Oracle exemption mirrors the haircut philosophy: a hard external oracle (METAR/Kalshi)
  // is exactly the evidence that justifies extreme confidence, so it skips this block.
  // MAKER entries are exempt: passive limit fills do not cross the spread at the claimed
  // price, and the devil gate's MAKER_ONLY eligibility consumes the untouched adjustedNetEdge.
  if (extremity >= EXTREME_CONFIDENCE_EXTREMITY && !hasOracle && executionStyle === 'TAKER' && input.entryPrice >= RETAIL_YES_THRESHOLD) {
    return {
      band,
      action: 'PASSIVE_MAKER_ONLY',
      haircutBps,
      adjustedNetEdge,
      calibratedNetEdge,
      allowTaker: false,
      reason: `Taker ${input.side}@${input.entryPrice.toFixed(3)} blocked: model claims extreme confidence (extremity=${Math.round(extremity * 100)}%, implied pWin tail) with no primary-source oracle; route to passive Maker or require oracle`,
    };
  }

  // PM-LIVE-CALIBRATION (wave 222 — calibration-shrunk edge floor gate): the model's claimed
  // edge must survive the Jon-Becker confidence shrink and STILL clear the arm's own
  // conviction floor. The live entry gate already requires `netEdge >= requiredEdge` on the
  // RAW edge; this layer receives that same bar as `minEdgeFloor` and re-checks the SHRUNK
  // edge, so a high-extremity claim whose overconfidence discount pulls it below the bar is
  // routed PASSIVE_MAKER_ONLY instead of being taken at face value.
  //
  // Ledger evidence (N=58 modern closed, wave 222 READ-ONLY replay): 27 of the 39
  // guard-allowed trades closed with negative CLV (-62.43 USD) at slippage 0 on two-sided
  // books — the failure mode is model overconfidence (inflated pWin claims at extremity
  // 0.5-0.9 with raw edges that clear the arm floors), NOT entry-time mispricing the
  // entry-vs-mid cap could see. Applying the EXISTING shrink ramp to the EXISTING arm floor
  // blocks exactly the 5 replayed trades whose calEdge fell below their floor (net -8.83 USD:
  // 4 losers -10.52, 1 winner +1.69 sacrificed). No new threshold: the floor is the caller's
  // `requiredEdge`, the shrink is the invariant-locked ramp above.
  //
  // TAKER-only + oracle-exempt, mirroring the extremity block: passive limit fills do not
  // cross the spread at the claimed price, and a hard external oracle is exactly the evidence
  // that justifies extreme confidence. Corrupt floors (non-finite / <= 0) are treated as
  // absent — the caller's raw-edge check remains the fail-closed primary, so a corrupted
  // floor can never buy passage past a bar the raw check already enforces.
  //
  // Routing order: fires AFTER the edge gate (I4), the sub-0.25 TAKER routing (I5) and the
  // extremity block, and BEFORE the entry-vs-mid cap (I6) — calibration quality is more
  // fundamental than execution cost, and the cap stays the last check before ALLOW.
  const minEdgeFloor = input.minEdgeFloor;
  if (
    minEdgeFloor !== undefined &&
    Number.isFinite(minEdgeFloor) &&
    minEdgeFloor > 0 &&
    executionStyle === 'TAKER' &&
    !hasOracle &&
    calibratedNetEdge < minEdgeFloor
  ) {
    return {
      band,
      action: 'PASSIVE_MAKER_ONLY',
      haircutBps,
      adjustedNetEdge,
      calibratedNetEdge,
      allowTaker: false,
      reason: `Taker ${input.side}@${input.entryPrice.toFixed(3)} routed passive: confidence-shrunk edge ${bpsOf(calibratedNetEdge)}bps < arm floor ${bpsOf(minEdgeFloor)}bps (extremity=${Math.round(extremity * 100)}%, Jon-Becker shrink x${shrinkFactor.toFixed(3)}) — raw edge alone overstates conviction; require passive Maker flow or a higher raw edge`,
    };
  }

  // PM-LIVE-CALIBRATION: band-aware + execution-style-aware entry-vs-mid execution cost cap,
  // applied ONLY to entries that cleared the taker/maker routing above (so longshot Takers keep
  // their more specific BLOCK_TAKER_LONGSHOT / PASSIVE_MAKER_ONLY reason).
  //
  // Two structural tightenings, both derived from known properties (NOT tuned on the ledger):
  // 1. Band haircut: a longshot's *quoted* mid already embeds the favorite-longshot bias, so
  //    the tolerance is `MAX_ENTRY_VS_MID_BPS - haircutBps` (floored at 0).
  // 2. Execution-style discount: TAKER entries cross the bid-ask spread by definition, so their
  //    fill price is structurally above mid. The bias-adjusted cap is multiplied by
  //    `TAKER_ENTRY_VS_MID_DISCOUNT` (0.5) for TAKER — i.e. a zero-haircut MID_RANGE TAKER gets
  //    175bps tolerance instead of 350bps. This directly addresses the observed meanCLV=-93.6bps
  //    drift where spread-crossing fills systematically book negative CLV at fill.
  //
  // REACHABILITY (honest scope): the live fill path (`poly-realtime-streamer-entry-gate.ts`)
  // is the only caller that passes `referenceMid`, and it hardcodes `executionStyle: 'TAKER'`.
  // There, sub-0.25 entries are already blocked by the routing above (so they never reach this
  // cap) and >=0.25 entries land in MID_RANGE/FAVORITE bands with haircut=0. The TAKER discount
  // therefore engages TODAY for all live MID_RANGE/FAVORITE TAKER entries (175bps vs old 350bps).
  // The fix strictly tightens (never loosens) and is correct for any caller that passes the mid.
  if (input.referenceMid !== undefined) {
    const entryVsMidBps = Math.round((input.entryPrice - input.referenceMid) * 10_000);
    const biasAdjustedCapBps = Math.max(0, MAX_ENTRY_VS_MID_BPS - haircutBps);
    // NOTE: For TAKER, non-zero-haircut bands (retail 50bps, extreme 0bps) are currently
    // unreachable because sub-0.25 TAKER entries are blocked by routing above. The discount
    // therefore only computes 350→175 today; the 50→25 branch activates only if routing changes.
    const effectiveCapBps =
      executionStyle === 'TAKER'
        ? Math.round(biasAdjustedCapBps * TAKER_ENTRY_VS_MID_DISCOUNT)
        : biasAdjustedCapBps;
    if (entryVsMidBps > effectiveCapBps) {
      return {
        band,
        action: 'SKIP_NEGATIVE_EDGE',
        haircutBps,
        adjustedNetEdge,
        calibratedNetEdge,
        allowTaker: false,
        reason: `${input.side}@${input.entryPrice.toFixed(3)} booked ${entryVsMidBps}bps above prevailing mid ${input.referenceMid.toFixed(3)} (> ${effectiveCapBps}bps ${executionStyle}-adjusted cap for ${band}, haircut=${haircutBps}bps${executionStyle === 'TAKER' ? ', taker spread-crossing discount' : ''}; wide-spread sweep worse than close price)`,
      };
    }
  }

  return {
    band,
    action: 'ALLOW',
    haircutBps,
    adjustedNetEdge,
    calibratedNetEdge,
    allowTaker: takerPermitted,
    reason: hasOracle
      ? `Primary-source oracle exempts ${band} haircut (netEdge=+${bpsOf(adjustedNetEdge)}bps${!takerPermitted ? ', maker-only' : ''})`
      : `Cleared ${band} calibration check (haircut=${haircutBps}bps, adjEdge=+${bpsOf(adjustedNetEdge)}bps${!takerPermitted ? ', maker-only' : ''})`,
  };
}

export function formatLongshotCalibrationLine(res: LongshotGuardResult): string {
  // PM-LIVE-CALIBRATION: `calEdge` surfaces the advisory confidence-shrunk edge in the devil
  // evidence line so the reviewer sees the overconfidence-discounted claim next to the raw
  // adjusted edge. bpsOf clamps, so huge/corrupt edges still render finite strings (I7).
  return `Calibration: ${res.band} | action=${res.action} | haircut=${res.haircutBps}bps | adjEdge=${bpsOf(res.adjustedNetEdge)}bps | calEdge=${bpsOf(res.calibratedNetEdge)}bps (${res.reason})`;
}

export const MAX_UNORACLE_LONGSHOT_MAKER_EDGE = 0.25;
export const EXTREME_LONGSHOT_ORACLE_MIN_EDGE = 0.10;

const EXTREME_LONGSHOT_BANDS: ReadonlySet<LongshotBand> = new Set([
  'EXTREME_LONGSHOT_YES',
  'EXTREME_LONGSHOT_NO',
]);

const SUB25_LONGSHOT_BANDS: ReadonlySet<LongshotBand> = new Set([
  'EXTREME_LONGSHOT_YES',
  'EXTREME_LONGSHOT_NO',
  'RETAIL_LONGSHOT_YES',
  'RETAIL_LONGSHOT_NO',
]);

/**
 * Enforces the arm's `requiredEdge` floor against both the favorite-longshot-adjusted edge and
 * the Jon-Becker confidence-shrunk edge for MAKER-only routers when no primary-source oracle backs
 * the claim, caps implausible un-oracle-backed sub-0.25 longshot base-rate-neglect claims, and
 * enforces a structural tail floor on sub-0.15 extreme penny longshots even when oracle-backed.
 */
export function checkMakerCalibrationFloor(
  guard: LongshotGuardResult,
  requiredEdge: number,
  hasPrimarySourceOracle = false,
): { allowed: boolean; effectiveEdge: number; reason?: string } {
  const effectiveEdge = Math.min(guard.adjustedNetEdge, guard.calibratedNetEdge);
  if (guard.action === 'SKIP_NEGATIVE_EDGE') {
    return {
      allowed: false,
      effectiveEdge,
      reason: guard.reason || `maker entry rejected by calibration guard (${guard.band})`,
    };
  }
  if (!hasPrimarySourceOracle && SUB25_LONGSHOT_BANDS.has(guard.band) && effectiveEdge > MAX_UNORACLE_LONGSHOT_MAKER_EDGE) {
    return {
      allowed: false,
      effectiveEdge,
      reason: `maker longshot base-rate neglect: edge ${bpsOf(effectiveEdge)}bps > ${bpsOf(MAX_UNORACLE_LONGSHOT_MAKER_EDGE)}bps cap (${guard.band}) without primary-source oracle`,
    };
  }
  if (EXTREME_LONGSHOT_BANDS.has(guard.band)) {
    const tailFloor = Math.max(
      EXTREME_LONGSHOT_ORACLE_MIN_EDGE,
      Number.isFinite(requiredEdge) && requiredEdge > 0 ? requiredEdge : 0,
    );
    if (!Number.isFinite(effectiveEdge) || effectiveEdge < tailFloor - 1e-6) {
      return {
        allowed: false,
        effectiveEdge,
        reason: `maker extreme penny longshot (<0.15) effective edge ${bpsOf(effectiveEdge)}bps < ${bpsOf(tailFloor)}bps tail floor (${guard.band})`,
      };
    }
  }
  if (hasPrimarySourceOracle || !Number.isFinite(requiredEdge) || requiredEdge <= 0) {
    return { allowed: true, effectiveEdge };
  }
  if (!Number.isFinite(effectiveEdge) || effectiveEdge < requiredEdge - 1e-6) {
    return {
      allowed: false,
      effectiveEdge,
      reason: `maker calibrated/haircut edge ${bpsOf(effectiveEdge)}bps < arm floor ${bpsOf(requiredEdge)}bps (${guard.band}) without primary-source oracle`,
    };
  }
  return { allowed: true, effectiveEdge };
}
