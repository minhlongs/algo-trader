/**
 * PolyKit Western Alpha — public barrel (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 *
 * The original 841-LOC implementation was split into focused companions; this
 * file re-exports 100% of the original public surface verbatim so every caller
 * (CLI paper-recorder commands, binh-phap tactics, weather-oracle, tests) keeps
 * working against `../poly-western-alpha` unchanged:
 *
 * - poly-western-alpha-types.ts        — 9 public interfaces/types + internal ScanContext
 * - poly-western-alpha-math.ts         — parseJsonOrArray / toNum / round2 / round4
 * - poly-western-alpha-parse.ts        — strict binary-market parser + question-stem extraction
 * - poly-western-alpha-fetchers.ts     — default Gamma / Data API v2 keyless fetchers
 * - poly-western-alpha-negrisk.ts      — Engine 1a NegRisk overround fade + orchestrator
 * - poly-western-alpha-monotonicity.ts — Engine 1b strike/calendar monotonicity arbs
 * - poly-western-alpha-whale-flow.ts   — Engine 2 smart-money whale flow w/ alpha-decay guard
 * - poly-western-alpha-endgame.ts      — Engine 3 high-velocity low-UMA endgame bonds
 * - poly-western-alpha-scan.ts         — runWesternAlphaScan top-level orchestrator
 */

export type {
  RawGammaMarket,
  RawGammaEvent,
  RawLeaderboardEntry,
  RawWhalePosition,
  WesternAlphaKind,
  WesternStrategyArm,
  WesternAlphaSignal,
  WesternAlphaOptions,
  WesternAlphaReport,
} from './poly-western-alpha-types';

export { round2, round4 } from './poly-western-alpha-math';
export { scanNegRiskAndMonotonicity } from './poly-western-alpha-negrisk';
export { scanSmartMoneyWhaleFlow } from './poly-western-alpha-whale-flow';
export { scanHighVelocityEndgame } from './poly-western-alpha-endgame';
export { runWesternAlphaScan } from './poly-western-alpha-scan';
