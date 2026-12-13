/**
 * poly-cross-venue-stress-replay.ts — Deterministic Cost-Shock Cross-Venue Stress Replay (ALPHA-08).
 *
 * The frozen OOS suite validates a 1.5x slippage/cancel-latency shock, but
 * PolyKit v4 had no standalone 1.0x/1.5x/2.0x fee+slippage+latency stress
 * replay. This module re-prices caller-supplied L2 fill fixtures under a
 * uniform cost-shock multiplier and reports whether each venue arm survives.
 *
 * Shock model (deterministic, no clock/RNG/I/O): fee and slippage scale linearly
 * by the multiplier; latency adds adverse-selection drag of
 * LATENCY_SHOCK_BPS_PER_100MS * (multiplier - 1) * latencyMs / 100 bps on notional.
 *
 * Hard invariants (enforced by tests):
 *  - NON-CANDLE ONLY: rows carrying candle/OHLCV markers are rejected and
 *    counted in `skipped`, never silently replayed as L2 fills.
 *  - ZERO FABRICATION: invalid rows (bad price/fee/slippage/latency/outcome)
 *    are counted in `skipped` with a reason, never coerced.
 *  - READ-ONLY: consumes caller fixtures; never touches the paper ledger.
 */

// ─── Input / output contracts ──────────────────────────────────────────────────

/** Permitted cost-shock multipliers: baseline 1.0x, OOS 1.5x, tail 2.0x. */
export type CrossVenueShockMultiplier = 1 | 1.5 | 2;

/** A single non-candle L2 fill fixture (orderbook-derived, no OHLCV fields). */
export interface CrossVenueStressFill {
  venue: string;
  side: 'YES' | 'NO';
  /** Entry price, exclusive (0, 1). */
  entryPrice: number;
  /** Shares bought; notional = shares * entryPrice. */
  shares: number;
  /** Round-trip taker fee in bps of notional (>= 0). */
  feeBps: number;
  /** Realized slippage in bps of notional (>= 0). */
  slippageBps: number;
  /** Order round-trip latency in ms (>= 0). */
  latencyMs: number;
  /** Realized binary outcome: 1 = edge won, 0 = edge lost. */
  outcome: 0 | 1;
  /** Candle/OHLCV marker — any truthy value rejects the row as non-L2. */
  isCandle?: boolean;
}

/** A stress scenario: one shock multiplier applied to the whole fill set. */
export interface CrossVenueStressScenario {
  shockMultiplier: CrossVenueShockMultiplier;
  /** Venues allowed into the replay; omitted = all venues. */
  venues?: readonly string[];
}

/** Per-fill replay result: baseline vs stressed economics under the shock. */
export interface CrossVenueStressFillResult {
  venue: string;
  side: 'YES' | 'NO';
  notionalUsd: number;
  /** gross edge + entry - fee - slippage, unshocked. */
  baselinePnlUsd: number;
  /** Same economics with fee/slippage * multiplier plus latency adverse drag. */
  stressedPnlUsd: number;
  /** Adverse-selection drag from the latency shock, in USD. */
  latencyShockCostUsd: number;
  /** Stressed PnL still positive after the shock. */
  survives: boolean;
}

/** Verdict of one shock scenario over a fill set. */
export interface CrossVenueStressVerdict {
  shockMultiplier: CrossVenueShockMultiplier;
  replayed: number;
  skipped: number;
  /** Replayed rows whose stressed PnL stayed positive. */
  survivors: number;
  /** survivors / replayed; null when nothing replayed. */
  survivalRate: number | null;
  baselineTotalPnlUsd: number;
  stressedTotalPnlUsd: number;
  /** Total latency adverse drag across replayed rows, in USD. */
  latencyShockCostUsd: number;
  /** True when every replayed fill survived the shock. */
  allSurvive: boolean;
  /** Venues with at least one stressed-negative fill (arm-level veto signal). */
  vetoedVenues: string[];
}

/** Adverse-selection coefficient: extra bps of drag per 100ms of added latency. */
export const LATENCY_SHOCK_BPS_PER_100MS = 2;

/** Round to the 6-decimal reporting grid, normalizing -0 to 0. */
const r6 = (v: number): number => Math.round(v * 1e6) / 1e6 + 0;

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Validate a fill row; returns a skip reason or null when the row is replayable. */
function fillSkipReason(f: CrossVenueStressFill | null | undefined): string | null {
  if (!f || typeof f !== 'object') return 'NOT_AN_OBJECT';
  if (f.isCandle) return 'CANDLE_ROW';
  if (!isFiniteNum(f.entryPrice) || f.entryPrice <= 0 || f.entryPrice >= 1) return 'BAD_ENTRY_PRICE';
  if (!isFiniteNum(f.shares) || f.shares <= 0) return 'BAD_SHARES';
  if (!isFiniteNum(f.feeBps) || f.feeBps < 0) return 'BAD_FEE_BPS';
  if (!isFiniteNum(f.slippageBps) || f.slippageBps < 0) return 'BAD_SLIPPAGE_BPS';
  if (!isFiniteNum(f.latencyMs) || f.latencyMs < 0) return 'BAD_LATENCY_MS';
  if (f.outcome !== 0 && f.outcome !== 1) return 'BAD_OUTCOME';
  if (typeof f.venue !== 'string' || f.venue.length === 0) return 'BAD_VENUE';
  if (f.side !== 'YES' && f.side !== 'NO') return 'BAD_SIDE';
  return null;
}

/** Validate the scenario multiplier; throws on anything outside {1, 1.5, 2}. */
function assertShockMultiplier(m: unknown): CrossVenueShockMultiplier {
  if (m !== 1 && m !== 1.5 && m !== 2) {
    throw new Error(`Invalid shockMultiplier ${String(m)} — must be 1, 1.5, or 2`);
  }
  return m;
}

/** Replay one valid fill under the shock; pure arithmetic, no side effects. */
function replayFill(f: CrossVenueStressFill, m: CrossVenueShockMultiplier): CrossVenueStressFillResult {
  const notional = f.shares * f.entryPrice;
  const grossEdge = f.outcome === 1 ? notional * (1 - f.entryPrice) : -notional * f.entryPrice;
  const baselinePnl = grossEdge - (notional * (f.feeBps + f.slippageBps)) / 10_000;
  // Latency adverse drag: added latency * coefficient, charged on notional.
  const latencyShockBps = (LATENCY_SHOCK_BPS_PER_100MS * (m - 1) * f.latencyMs) / 100;
  const latencyShockCost = (notional * latencyShockBps) / 10_000;
  const stressedPnl =
    grossEdge - (notional * (f.feeBps + f.slippageBps) * m) / 10_000 - latencyShockCost;
  return {
    venue: f.venue, side: f.side, notionalUsd: r6(notional),
    baselinePnlUsd: r6(baselinePnl), stressedPnlUsd: r6(stressedPnl),
    // Gate on the reported (r6) value so `survives` never contradicts the published stressedPnlUsd.
    latencyShockCostUsd: r6(latencyShockCost), survives: r6(stressedPnl) > 0,
  };
}

// ─── Public API ────────────────────────────────────────────────────────────────

/**
 * Replay a set of non-candle L2 fill fixtures under a cost-shock scenario.
 * Pure and deterministic: identical input yields identical output; invalid and
 * candle rows are counted in `skipped`, never coerced or dropped silently.
 */
export function runCrossVenueStressReplay(
  fills: readonly CrossVenueStressFill[],
  scenario: CrossVenueStressScenario,
): CrossVenueStressVerdict {
  if (!Array.isArray(fills)) {
    throw new Error('runCrossVenueStressReplay requires a fills array');
  }
  if (!scenario || typeof scenario !== 'object') {
    throw new Error('runCrossVenueStressReplay requires a scenario object');
  }
  const m = assertShockMultiplier(scenario.shockMultiplier);
  const venueFilter = scenario.venues;

  const results: CrossVenueStressFillResult[] = [];
  let skipped = 0;

  for (const f of fills) {
    if (fillSkipReason(f)) {
      skipped++;
      continue;
    }
    if (venueFilter && !venueFilter.includes(f!.venue)) {
      skipped++;
      continue;
    }
    results.push(replayFill(f!, m));
  }

  const replayed = results.length;
  const survivors = results.filter((r) => r.survives).length;
  const vetoed = new Set<string>();
  for (const r of results) if (!r.survives) vetoed.add(r.venue);

  return {
    shockMultiplier: m,
    replayed,
    skipped,
    survivors,
    survivalRate: replayed > 0 ? r6(survivors / replayed) : null,
    baselineTotalPnlUsd: r6(results.reduce((s, r) => s + r.baselinePnlUsd, 0)),
    stressedTotalPnlUsd: r6(results.reduce((s, r) => s + r.stressedPnlUsd, 0)),
    latencyShockCostUsd: r6(results.reduce((s, r) => s + r.latencyShockCostUsd, 0)),
    allSurvive: replayed > 0 && survivors === replayed,
    vetoedVenues: [...vetoed].sort(),
  };
}

/**
 * Evaluate one shock scenario: runs the replay and reports the arm-level
 * verdict (survival rate, stressed totals, vetoed venues). Deterministic and
 * read-only; delegates all arithmetic to `runCrossVenueStressReplay`.
 */
export function evaluateStressShockScenario(
  fills: readonly CrossVenueStressFill[],
  scenario: CrossVenueStressScenario,
): CrossVenueStressVerdict {
  return runCrossVenueStressReplay(fills, scenario);
}