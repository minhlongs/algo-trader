/**
 * PolyKit v2 — Evolutionary Multi-Strategy Bandit Tournament & Fast MTM/CLV Pruner.
 *
 * Implements the Western prediction-market desk loop:
 *   1. Seed 5 distinct Strategy Archetypes (Arms) in `poly_strategies`.
 *   2. Mark open positions (active + shadow) against live CLOB `bestBid`/`mid`
 *      orderbooks every cycle to compute Mark-to-Market (`mtm_pnl`) and Closing
 *      Line Value (`clv_bps`) in hours instead of waiting weeks for resolution.
 *   3. Detect early Take-Profit / Stop-Loss alerts & execute live-bid early exits.
 *   4. Recompute Beta-posterior bandit capital weights (`0.50x..1.35x` Quarter-Kelly),
 *      automatically PRUNE bleeding arms into `$0` shadow-only mode, and RE-PROMOTE
 *      mutated arms that prove `>=3` positive-CLV shadow trades (`autoresearch` ratchet).
 *
 * Modularized into cohesive companions (wave 66):
 *   - `strategy-tournament-types.ts` — public contract (exports, interfaces, default arms)
 *   - `strategy-tournament-seeding.ts` — idempotent arm seeding
 *   - `strategy-tournament-bandit.ts` — Beta-posterior leaderboard & prune/promote
 *   - `strategy-tournament-tick.ts` — MTM/CLV marking & exit alert orchestration
 *   - `strategy-tournament-exit.ts` — early exit & autoresearch mutation
 */

export { DEFAULT_STRATEGY_ARMS } from './strategy-tournament-types';
export type {
  ExitAlert,
  StrategyLeaderboardEntry,
  TournamentTickReport,
  TournamentOptions,
} from './strategy-tournament-types';

export { ensureTournamentStrategies } from './strategy-tournament-seeding';
export { evaluateStrategyTournament } from './strategy-tournament-bandit';
export { CALIBRATION_HOLD_MAX_USD, CALIBRATION_HOLD_STRATEGY, isCalibrationHoldPosition, runTournamentTick } from './strategy-tournament-tick';
export {
  MIN_STOP_LOSS_HOLD_MS,
  EXTREME_SL_CLV_BPS,
  EXTREME_SL_LOSS_RATIO,
  closeTradeEarlyLive,
  evolveStrategyArm,
} from './strategy-tournament-exit';
