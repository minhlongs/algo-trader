/**
 * PolyKit v2 — Tournament strategy arm seeding.
 *
 * Cohesive companion to `strategy-tournament.ts`: isolates the idempotent
 * seeding of default strategy arms into `poly_strategies` so the bandit
 * evaluation and tick orchestration can import without circular dependencies.
 */

import type { SqlitePaperStore, StrategyArmRow } from './sqlite-paper-store';
import { DEFAULT_STRATEGY_ARMS } from './strategy-tournament-types';

export function ensureTournamentStrategies(store: SqlitePaperStore, nowMs = Date.now()): StrategyArmRow[] {
  store.seedStrategies(DEFAULT_STRATEGY_ARMS, nowMs);
  return store.listStrategies();
}