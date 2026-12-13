/**
 * PM-LIVE-LINTER (wave 90): shared starvation-mode constants + resolver for the
 * PolyKit real-time streamer engine family. The live watch loop
 * (`runWatchWindow` -> `refreshMarketUniverse`) previously ignored the
 * cross-session handoff streak entirely: universe discovery was hard-floored at
 * 8k volume / 4k liquidity and the brain-queue calibration gate at 10k volume,
 * so low-volume daily-resolving (24h..72h) markets never received fair values
 * and Bot 1 never fired on them — the persistent L4_ZERO_STREAK starvation
 * (125 L4 hits / 24h across ~54 qwen-poly sessions). Wave 86 relaxed the CLI
 * alpha scan (`poly-western-alpha-endgame.ts`) only; this module mirrors that
 * relaxation into the live loop.
 *
 * Discovery-only: entry-gate edge floors, UMA trap scans, longshot guards and
 * `poly-risk-guard.cjs` invariants are NOT touched here.
 */

/**
 * Zero-trade streak (consecutiveZeroTradeTurns) at which the linter fires
 * L4_ZERO_STREAK and discovery relaxation activates. Same threshold the CLI
 * alpha scan uses (poly-western-alpha-scan.ts) and the quant linter emits.
 */
export const L4_ZERO_STREAK_THRESHOLD = 20;

/**
 * Discovery floor (volume24h AND liquidity, USD) applied to ALL markets while
 * starvation mode is active: 8k/4k -> 2.5k, matching the wave-86 deep daily
 * floor in the endgame engine. Spread (0.05) and expiry horizon (45d) stay.
 */
export const DAILY_RESOLVING_UNIVERSE_FLOOR_USD = 2_500;

/**
 * Volume floor (USD) for daily-resolving (24h..72h) markets in the brain-queue
 * calibration gate and the watch-window uncalibrated-catalyst trigger while
 * starvation mode is active: 10k -> 2.5k. Non-daily markets keep the strict
 * 10k floor untouched.
 */
export const DAILY_RESOLVING_CALIBRATION_FLOOR_USD = 2_500;

/** Resolve starvation mode from a raw handoff streak count (defensive coercion). */
export function resolveStarvationMode(consecutiveZeroTradeTurns: number | undefined): boolean {
  const streak = Number.isFinite(consecutiveZeroTradeTurns) ? Number(consecutiveZeroTradeTurns) : 0;
  return streak >= L4_ZERO_STREAK_THRESHOLD;
}