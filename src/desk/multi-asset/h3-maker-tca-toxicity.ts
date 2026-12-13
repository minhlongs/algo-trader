/**
 * h3-maker-tca-toxicity.ts — 2.0x Cost-Shock TCA & VPIN/OBI Toxicity Filter.
 *
 * Track B (H3_MAKER Wave 3), mission H3-MAKER-SHADOW-03. 100% Paper/Shadow: pure
 * deterministic functions, zero I/O/clock/RNG, `liveOrderAuthority` is a hard
 * `false` literal on every result. The shadow sleeve validated entry economics
 * (`h3-maker-shadow-engine.ts`) but lacked a deterministic TCA stress ladder
 * (1.0x/1.5x/2.0x) and an orderbook-toxicity haircut filter before G13
 * paper-forward. VPIN math adapted (read-only) from trade-bot's continuous-vpin-streamer.
 *
 * Convention (matches frozen `h3-maker-oos-v1`): entry decided at 1.0x; entered
 * scenarios report raw rung economics at every multiplier (negative 2.0x nets
 * visible, never masked to 0); rejected scenarios contribute 0 everywhere.
 */

import {
  TOXICITY_MAX,
  evaluateH3MakerOpportunity,
  type H3MakerScenario,
} from './h3-maker-shadow-engine';

/** Permitted TCA cost-shock multipliers: baseline, OOS stress, tail shock. */
export const H3_COST_SHOCK_MULTIPLIERS = Object.freeze([1.0, 1.5, 2.0] as const);
/** Hard cap on the toxicity haircut (bps of notional) at full saturation. */
export const MAX_TOXICITY_HAIRCUT_BPS = 25;
/** Minimum completed VPIN buckets before a z-score is computed (else haircut 0). */
export const MIN_VPIN_BUCKETS = 5;
const DEFAULT_P_FILL = 0.55; // mirrors the frozen engine's DEFAULT_P_FILL

/** One scenario's TCA verdict across the shock ladder. */
export interface H3MakerCostShockScenarioResult {
  readonly id: string;
  /** Entered at 1.0x (the decision multiplier; higher rungs are stress reporting). */
  readonly enter: boolean;
  readonly net1xBps: number;
  readonly net1_5xBps: number;
  readonly net2xBps: number;
  /** net1x - net2x for entered scenarios; 0 when rejected (fail-closed). */
  readonly shockDecayBps: number;
  /** Entered scenario keeps strictly positive net even at the 2.0x tail shock. */
  readonly survivesShock2x: boolean;
}

/** Aggregate TCA stress verdict over a scenario set. */
export interface H3MakerCostShockReport {
  readonly liveOrderAuthority: false;
  readonly scenarioCount: number;
  readonly enteredCount: number;
  readonly totalNet1xBps: number;
  readonly totalNet1_5xBps: number;
  readonly totalNet2xBps: number;
  /** enteredCount / scenarioCount — the 1.0x ENTRY rate (null when empty). */
  readonly survivalRate: number | null;
  /** >= 1 entered AND every entered scenario stays net-positive at 2.0x (G13 gate;
   *  false on an empty/zero-entered set — never vacuously true). */
  readonly allSurviveShock2x: boolean;
  readonly scenarios: readonly H3MakerCostShockScenarioResult[];
}

/** Orderbook toxicity input: VPIN bucket series + current book imbalance. */
export interface MakerToxicityInput {
  /** Completed-bucket VPIN series (each = |buyVol - sellVol| / bucketVol, 0..1). */
  readonly vpinBuckets: readonly number[];
  /** Current orderbook imbalance (bidQty - askQty) / (bidQty + askQty), -1..1. */
  readonly orderBookImbalance: number;
  /** Optional venue toxicity score (0..1); >= TOXICITY_MAX saturates the haircut. */
  readonly toxicityScore?: number;
}

/** Toxicity haircut verdict (bps charged against maker carry). */
export interface MakerToxicityHaircut {
  readonly liveOrderAuthority: false;
  /** Mean VPIN over the supplied (clamped 0..1) buckets; 0 when none finite. */
  readonly vpin: number;
  /** Z-score of latest VPIN vs rolling mean/std; 0 when < MIN_VPIN_BUCKETS. */
  readonly toxicityZ: number;
  readonly haircutBps: number;
  readonly isToxic: boolean; // toxicityScore >= TOXICITY_MAX: hard no-trade (delist/shock)
}

function num(v: unknown): number { return typeof v === 'number' && Number.isFinite(v) ? v : 0; }
function round2(v: number): number { return Number(v.toFixed(2)); }
function round4(v: number): number { return Number(v.toFixed(4)); }

/**
 * Raw rung economics for stress reporting: gross carry minus scaled expected cost,
 * subtract unrounded and rounded once (bit-parity with the frozen
 * `computeFrozenEconomics`). Never masks a negative net to 0 — true decay visible.
 */
function rawNetBps(sc: H3MakerScenario, mult: number): number {
  const pFill =
    typeof sc?.pFill === 'number' && Number.isFinite(sc.pFill) && sc.pFill >= 0
      ? Math.min(sc.pFill, 1)
      : DEFAULT_P_FILL;
  const grossRaw = (num(sc?.annualizedSpreadBps) * num(sc?.holdDays)) / 365;
  const costRaw =
    (num(sc?.makerFeeRoundTripBps) +
      (1 - pFill) * num(sc?.legMissPenaltyBps) +
      num(sc?.adverseSelectionBps)) *
    mult;
  return round2(grossRaw - costRaw);
}

/**
 * Replay scenarios through the frozen 1.0x/1.5x/2.0x cost-shock ladder. Entry
 * is decided at 1.0x; higher multipliers are stress reporting only. Deterministic.
 */
export function evaluateH3MakerCostShock(
  scenarios: readonly (H3MakerScenario & { readonly id?: string })[] | null | undefined,
): H3MakerCostShockReport {
  const rows = Array.isArray(scenarios) ? scenarios : [];
  const perScenario: H3MakerCostShockScenarioResult[] = rows.map((sc, i) => {
    const id = typeof sc?.id === 'string' && sc.id.length > 0 ? sc.id : `scenario-${i}`;
    const base = evaluateH3MakerOpportunity(sc, 1.0);
    // Entered: raw economics at every rung; rejected: 0 everywhere (no phantom edge).
    const nets = base.enter
      ? H3_COST_SHOCK_MULTIPLIERS.map((m) => rawNetBps(sc, m))
      : H3_COST_SHOCK_MULTIPLIERS.map(() => 0);
    // Sanity: 1.0x rung of an entered scenario must equal the engine's netBps exactly.
    if (base.enter && nets[0] !== base.netBps) {
      throw new Error(`h3-tca: 1.0x rung drift for ${id}: ${nets[0]} != ${base.netBps}`);
    }
    const [net1x, net1_5x, net2x] = nets;
    return {
      id,
      enter: base.enter,
      net1xBps: net1x,
      net1_5xBps: net1_5x,
      net2xBps: net2x,
      shockDecayBps: base.enter ? round2(net1x - net2x) : 0,
      survivesShock2x: base.enter && net2x > 0,
    };
  });

  const entered = perScenario.filter((r) => r.enter);
  const totalNet1x = entered.reduce((a, r) => a + r.net1xBps, 0);
  const totalNet1_5x = entered.reduce((a, r) => a + r.net1_5xBps, 0);
  const totalNet2x = entered.reduce((a, r) => a + r.net2xBps, 0);
  return {
    liveOrderAuthority: false,
    scenarioCount: perScenario.length,
    enteredCount: entered.length,
    totalNet1xBps: round2(totalNet1x),
    totalNet1_5xBps: round2(totalNet1_5x),
    totalNet2xBps: round2(totalNet2x),
    survivalRate:
      perScenario.length > 0 ? round4(entered.length / perScenario.length) : null,
    allSurviveShock2x: entered.length > 0 && entered.every((r) => r.survivesShock2x),
    scenarios: perScenario,
  };
}

/**
 * Deterministic VPIN/OBI toxicity haircut in bps. Z-score (adapted from the
 * trade-bot continuous-VPIN streamer): (latest - mean) / max(std, 0.01); fewer
 * than MIN_VPIN_BUCKETS finite buckets yields z=0 (no history, no claim).
 * Haircut = MAX * (0.5*clamp(z,0,3)/3 + 0.5*|OBI|), saturating to the cap when
 * toxicityScore >= TOXICITY_MAX. Fail-closed: non-finite inputs coerce to 0.
 */
export function computeMakerToxicityHaircut(
  input: MakerToxicityInput | null | undefined,
): MakerToxicityHaircut {
  // Buckets are ∈ [0, 1] by construction; clamp so a buggy caller cannot inflate vpin/z.
  const buckets = Array.isArray(input?.vpinBuckets)
    ? input.vpinBuckets
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
        .map((v) => Math.min(1, Math.max(0, v)))
    : [];
  const obi = Math.min(1, Math.max(-1, num(input?.orderBookImbalance)));
  const score = num(input?.toxicityScore);
  const isToxic = score >= TOXICITY_MAX;

  let vpin = 0;
  let toxicityZ = 0;
  if (buckets.length > 0) {
    const mean = buckets.reduce((a, b) => a + b, 0) / buckets.length;
    vpin = mean;
    if (buckets.length >= MIN_VPIN_BUCKETS) {
      const latest = buckets[buckets.length - 1];
      const variance =
        buckets.reduce((a, b) => a + (b - mean) ** 2, 0) / (buckets.length - 1);
      const std = Math.max(Math.sqrt(variance), 0.01);
      toxicityZ = (latest - mean) / std;
    }
  }

  const zComponent = 0.5 * Math.min(Math.max(toxicityZ, 0), 3) / 3;
  const obiComponent = 0.5 * Math.abs(obi);
  let haircutBps = isToxic
    ? MAX_TOXICITY_HAIRCUT_BPS
    : MAX_TOXICITY_HAIRCUT_BPS * (zComponent + obiComponent);
  haircutBps = Math.min(MAX_TOXICITY_HAIRCUT_BPS, Math.max(0, haircutBps));
  return {
    liveOrderAuthority: false,
    vpin: round4(vpin),
    toxicityZ: round4(toxicityZ),
    haircutBps: round2(haircutBps),
    isToxic,
  };
}