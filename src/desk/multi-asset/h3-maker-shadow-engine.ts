/**
 * h3-maker-shadow-engine.ts — Hyperliquid vs Binance Maker Cash-and-Carry Shadow Engine (< 200 LOC).
 *
 * Track B (H3_MAKER Wave 2), mission H3-MAKER-SHADOW-02. Strictly 100% Paper/Shadow:
 * pure deterministic functions, zero I/O, zero live order authority (`liveOrderAuthority`
 * is a hard `false` literal on every result — the engine can never place an order).
 *
 * Root cause addressed: `multi-asset-live-feed.ts` models only taker fees (3.5/4.0 bps),
 * which overstates the cost of a maker cash-and-carry. This engine models the maker
 * economics frozen in `scripts/multi-asset-oos-benchmark.mjs` (h3-maker-oos-v1):
 *  - `pFill` — probability the resting maker order fills (0.55 baseline);
 *  - leg-miss penalty — expected cost when the funding leg misses because the maker
 *    side did not fill: `(1 - pFill) * legMissPenaltyBps`;
 *  - adverse-selection haircut — `adverseSelectionBps` charged when the maker does fill
 *    (fills cluster against us);
 *  - hard gates (fail-closed, evaluated in precedence order):
 *      SAME_VENUE      — `venueLong === venueShort` after trim+lower (self-hedge class);
 *      TOXIC           — `toxicityScore >= 0.7` (delist/shock regime, e.g. MKR);
 *      BELOW_ENTRY_FLOOR — `annualizedSpreadBps < 800` (sub-floor carry not worth entry).
 *
 * Economics (must stay bit-identical to the frozen benchmark's `computeFrozenEconomics`):
 *   grossCarryBps    = annualizedSpreadBps * holdDays / 365
 *   expectedCostBps  = (makerFeeRoundTripBps + (1 - pFill) * legMissPenaltyBps
 *                      + adverseSelectionBps) * costMultiplier
 *   netBps           = grossCarryBps - expectedCostBps   (0 when not entering)
 * Fail-closed: non-finite scenario fields are coerced to 0 (never fabricated positive),
 * and `enter` is only true on a strictly positive net after all costs.
 */

/** One deterministic maker cash-and-carry scenario (frozen OOS shape). */
export interface H3MakerScenario {
  readonly id?: string;
  readonly symbol: string;
  readonly venueLong: string;
  readonly venueShort: string;
  readonly annualizedSpreadBps: number;
  readonly holdDays: number;
  /** Maker fill probability (0..1). Baseline 0.55. */
  readonly pFill: number;
  readonly makerFeeRoundTripBps: number;
  readonly legMissPenaltyBps: number;
  readonly adverseSelectionBps: number;
  /** 0..1 venue toxicity; >= 0.7 is a hard no-trade (delist/shock regime). */
  readonly toxicityScore: number;
}

/** Why an opportunity was rejected (precedence-ordered); absent when `enter === true`. */
export type H3MakerRejectionReason = 'SAME_VENUE' | 'TOXIC' | 'BELOW_ENTRY_FLOOR' | 'NON_POSITIVE_NET';

/** Evaluation verdict. `liveOrderAuthority` is always the literal `false`. */
export interface H3MakerEvaluation {
  readonly enter: boolean;
  readonly liveOrderAuthority: false;
  readonly rejectionReason: H3MakerRejectionReason | null;
  readonly grossCarryBps: number;
  readonly expectedCostBps: number;
  readonly netBps: number;
  readonly effectivePFill: number;
}

/** Deterministic carry simulation output (expected value over the fill lottery). */
export interface H3MakerCarrySimulation {
  readonly enter: boolean;
  readonly liveOrderAuthority: false;
  readonly notionalUsd: number;
  readonly expectedPnlUsd: number;
  readonly filledPnlUsd: number;
  readonly missedPnlUsd: number;
  readonly expectedValueBps: number;
}

/** Annualized spread floor (bps) below which entry is never considered. */
export const H3_ENTRY_FLOOR_BPS = 800;
/** Toxicity threshold: `toxicityScore >= TOXICITY_MAX` is a hard no-trade. */
export const TOXICITY_MAX = 0.7;
/** Baseline maker fill probability used when the scenario omits/invalidates `pFill`. */
export const DEFAULT_P_FILL = 0.55;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function normalizeVenue(v: unknown): string {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

function clamp01(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return DEFAULT_P_FILL;
  return v > 1 ? 1 : v;
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

/**
 * Evaluate one maker cash-and-carry opportunity. Pure and deterministic: same scenario +
 * cost multiplier always yields the same verdict. `costMultiplier` scales expected costs
 * only (1.0 baseline, 2.0 = cost shock); non-finite multipliers fall back to 1.0.
 * When not entering, `netBps` is reported as 0 (fail-closed: no phantom edge).
 */
export function evaluateH3MakerOpportunity(
  scenario: H3MakerScenario | null | undefined,
  costMultiplier = 1.0,
): H3MakerEvaluation {
  const mult = Number.isFinite(costMultiplier) && costMultiplier >= 0 ? costMultiplier : 1.0;
  // clamp01 (not num) so NaN/undefined pFill falls back to DEFAULT_P_FILL, never 0.
  const pFill = clamp01(scenario?.pFill);

  const spread = num(scenario?.annualizedSpreadBps);
  const holdDays = num(scenario?.holdDays);
  // Keep intermediates unrounded and round only at report time — bit-parity with the
  // frozen benchmark's `computeFrozenEconomics` (round2(a-b) != round2(round2(a)-round2(b))).
  const grossRaw = (spread * holdDays) / 365;
  const costRaw =
    (num(scenario?.makerFeeRoundTripBps) +
      (1 - pFill) * num(scenario?.legMissPenaltyBps) +
      num(scenario?.adverseSelectionBps)) *
    mult;
  const grossCarryBps = round2(grossRaw);
  const expectedCostBps = round2(costRaw);
  const netBps = round2(grossRaw - costRaw);

  const base: Omit<H3MakerEvaluation, 'enter' | 'rejectionReason' | 'netBps'> = {
    liveOrderAuthority: false,
    grossCarryBps,
    expectedCostBps,
    effectivePFill: pFill,
  };

  const venueLong = normalizeVenue(scenario?.venueLong);
  const venueShort = normalizeVenue(scenario?.venueShort);
  if (!venueLong || !venueShort || venueLong === venueShort) {
    return { ...base, enter: false, rejectionReason: 'SAME_VENUE', netBps: 0 };
  }
  if (num(scenario?.toxicityScore) >= TOXICITY_MAX) {
    return { ...base, enter: false, rejectionReason: 'TOXIC', netBps: 0 };
  }
  if (spread < H3_ENTRY_FLOOR_BPS) {
    return { ...base, enter: false, rejectionReason: 'BELOW_ENTRY_FLOOR', netBps: 0 };
  }
  if (netBps <= 0) {
    return { ...base, enter: false, rejectionReason: 'NON_POSITIVE_NET', netBps: 0 };
  }
  return { ...base, enter: true, rejectionReason: null, netBps };
}

/**
 * Simulate expected carry PnL over the maker fill lottery for an entered opportunity:
 * with probability `pFill` the maker leg fills and the trade earns `netBps`; with
 * probability `1 - pFill` it misses and pays the leg-miss penalty (scaled by
 * `costMultiplier`) instead. Fail-closed: rejects non-entered evaluations and
 * non-positive notionals (returns all-zero PnL, never a fabricated expectation).
 */
export function simulateH3MakerCarry(
  evaluation: H3MakerEvaluation,
  notionalUsd: number,
  costMultiplier = 1.0,
  legMissPenaltyBps = 0,
): H3MakerCarrySimulation {
  const notional = Number.isFinite(notionalUsd) && notionalUsd > 0 ? notionalUsd : 0;
  const mult = Number.isFinite(costMultiplier) && costMultiplier >= 0 ? costMultiplier : 1.0;
  const zero: H3MakerCarrySimulation = {
    enter: false,
    liveOrderAuthority: false,
    notionalUsd: notional,
    expectedPnlUsd: 0,
    filledPnlUsd: 0,
    missedPnlUsd: 0,
    expectedValueBps: 0,
  };
  if (!evaluation || evaluation.enter !== true || notional === 0) return zero;

  const pFill = clamp01(evaluation.effectivePFill);
  const filledBps = evaluation.netBps;
  // Clamp the penalty to >= 0: a negative penalty must never become a profit leg (L1).
  const penalty = Number.isFinite(legMissPenaltyBps) && legMissPenaltyBps > 0 ? legMissPenaltyBps : 0;
  const missedBps = -(mult * penalty); // keep unrounded; single round at EV combination
  const expectedBps = round2(pFill * filledBps + (1 - pFill) * missedBps);
  return {
    enter: true,
    liveOrderAuthority: false,
    notionalUsd: notional,
    expectedPnlUsd: round2((notional * expectedBps) / 10_000),
    filledPnlUsd: round2((notional * filledBps) / 10_000),
    missedPnlUsd: round2((notional * missedBps) / 10_000),
    expectedValueBps: expectedBps,
  };
}