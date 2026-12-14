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
 *
 * ALPHA-03 (wave 169): lowered from 20 to 15 to engage starvation relief one
 * full turn earlier. The live desk hit streak=15 before L4 fired, meaning the
 * candidate pool was already starving for 5 turns while discovery floors stayed
 * strict. Lowering to 15 engages relaxation at the first sign of sustained
 * zero-trade behavior, reducing the risk of the streak climbing past 20.
 */
export const L4_ZERO_STREAK_THRESHOLD = 15;

/**
 * Discovery floor (volume24h AND liquidity, USD) applied to ALL markets while
 * starvation mode is active: 8k/4k -> 2.5k, matching the wave-86 deep daily
 * floor in the endgame engine. Spread (0.05) and expiry horizon (45d) stay.
 */
export const DAILY_RESOLVING_UNIVERSE_FLOOR_USD = 2_500;

/**
 * PM-LIVE-LINTER (wave 91): effective cap on `skipped-low-edge` cooldown TTL
 * (minutes) while starvation mode is active. The live handoff accumulates
 * skip entries every quiet cycle (30 active `skipped-low-edge` skips at
 * wave-91 scout time) and `isMarketActionableCandidate` rejects every skipped
 * market unconditionally — during a quiet market phase the skip map blankets
 * the whole candidate pool, so the watch loop can never surface an entry and
 * the streak climbs past the L4 threshold. Capping the EFFECTIVE TTL at 10
 * minutes under an active streak lets cooldowns expire so candidates flow
 * again; the on-disk contract keeps the caller's full TTL and non-starvation
 * behavior is untouched. Discovery-side only: entry-gate edge floors, UMA
 * traps, longshot guards and `poly-risk-guard.cjs` are NOT touched.
 */
export const STARVATION_SKIP_CAP_MINUTES = 10;

/**
 * Volume floor (USD) for daily-resolving (24h..72h) markets in the brain-queue
 * calibration gate and the watch-window uncalibrated-catalyst trigger while
 * starvation mode is active: 10k -> 2.5k. Non-daily markets keep the strict
 * 10k floor untouched.
 */
export const DAILY_RESOLVING_CALIBRATION_FLOOR_USD = 2_500;

/**
 * Resolve starvation mode from a raw handoff streak count (defensive coercion).
 *
 * ALPHA-03 (wave 169): threshold lowered from 20 to 15 to catch zero-trade
 * starvation earlier. The live desk hit streak=15 before the L4 linter fired,
 * so discovery relaxation and skip-cap drain were disengaged for 5 turns while
 * the candidate pool was already starving. Lowering the threshold to 15 engages
 * relief one full turn earlier, reducing the risk of reaching the L4 threshold
 * under prolonged quiet markets.
 */
export function resolveStarvationMode(consecutiveZeroTradeTurns: number | undefined): boolean {
  const streak = Number.isFinite(consecutiveZeroTradeTurns) ? Number(consecutiveZeroTradeTurns) : 0;
  return streak >= L4_ZERO_STREAK_THRESHOLD;
}

/**
 * PM-LIVE-LINTER (wave 91): effective skip-expiry cutoff (ms) for a handoff
 * read. Under an active starvation streak the entry's effective expiry is
 * capped at `writtenAtMs + STARVATION_SKIP_CAP_MINUTES` so every cooldown is
 * at most 10 minutes away from expiring regardless of when it was written.
 *
 * PM-LIVE-LINTER (wave 93): callers pass the entry's OWN first-write clock
 * (`PolySkipEntry.writtenAtMs`) when present, falling back to the handoff
 * file's `updatedAtMs` for legacy entries. Anchoring to the file write time
 * alone never drains the blanket at the live ~1.3-min relay cadence because
 * `updatedAtMs` slides forward on every cycle rewrite.
 * This keeps the on-disk TTL contract untouched while guaranteeing the skip
 * blanket drains within the cap window. Entries already expiring sooner keep
 * their raw expiry; entries without a known write time keep their raw expiry
 * (fail-open to the pre-wave-91 behavior).
 *
 * Scope: only `skipped-low-edge` cooldowns are capped — the wave-91 root cause
 * is the low-edge blanket that neutralized the wave-90 discovery relaxation.
 * Risk-based skips (e.g. `skipped-uma-trap`, `skipped-risk-guard`) keep their
 * full TTL so a starvation streak never shortens a deliberate risk cooldown.
 */
export function cappedSkipExpiryMs(
  expiresAt: number,
  writtenAtMs: number | undefined,
  starvation: boolean,
  reason: string | undefined,
): number {
  if (reason !== 'skipped-low-edge') return expiresAt;
  if (!starvation || writtenAtMs === undefined || !Number.isFinite(writtenAtMs)) {
    return expiresAt;
  }
  return Math.min(expiresAt, writtenAtMs + STARVATION_SKIP_CAP_MINUTES * 60_000);
}

/**
 * PM-LIVE-LINTER (wave 107): universe-priority comparator for the live watch
 * loop's `maxMarkets` cap. Root cause of the residual L4_ZERO_STREAK hits after
 * waves 90/91/93: `refreshMarketUniverse` sorts the tracked universe by RAW
 * `volume24hr` and slices to `maxMarkets` (default 60/80). Under an active
 * starvation streak the relaxed 2.5k discovery floor admits many low-volume
 * daily-resolving (24h..72h) markets, but they sort BELOW the high-volume
 * non-daily markets, so the `maxMarkets` cap evicts exactly the daily-resolving
 * candidates the starvation relaxation was meant to surface — the wave-90
 * relaxation is neutralized at the universe-cap stage and the streak keeps
 * climbing. Fix: under starvation, daily-resolving markets sort FIRST (then by
 * volume), so they survive the cap; non-daily markets keep their relative order.
 *
 * Discovery-side ONLY: the entry-gate edge floors, UMA traps, longshot guards
 * and `poly-risk-guard.cjs` invariants are NOT touched. When `starvation` is
 * false the comparator is byte-identical to the prior raw-volume sort for
 * finite inputs (no behavior drift).
 *
 * EVERGREEN-INVARIANT (wave 205): clamp non-finite `volume24hr` to 0 so a NaN
 * volume can never make the comparator return NaN (V8 sort would then treat it
 * as 0 and order arbitrarily). Mirrors the house-style sanitization already
 * applied in `compareWatchStarvationPriority`. The default fetcher path guards
 * `Number.isFinite(volume24hr)` (qwen-batch-runner-gamma.ts), so this is
 * defensive for a custom `marketFetcher` / future caller; finite inputs are
 * unaffected (no behavior drift).
 */
export function compareUniverseStarvationPriority(
  a: { volume24hr: number; endDateIso: string | null },
  b: { volume24hr: number; endDateIso: string | null },
  now: number,
  starvation: boolean,
): number {
  // EVERGREEN-INVARIANT house style: clamp non-finite volumes to 0 so a NaN
  // volume can never make the comparator return NaN (V8 sort would then treat
  // it as 0 and order arbitrarily).
  const aVol = Number.isFinite(a.volume24hr) ? a.volume24hr : 0;
  const bVol = Number.isFinite(b.volume24hr) ? b.volume24hr : 0;
  if (!starvation) return bVol - aVol;
  const aDaily = isDailyResolvingMarket(a.endDateIso, now);
  const bDaily = isDailyResolvingMarket(b.endDateIso, now);
  if (aDaily !== bDaily) return aDaily ? -1 : 1;
  return bVol - aVol;
}

/**
 * PM-LIVE-LINTER (wave 108): watch-window candidate priority comparator for
 * catalyst-score ranking. Root cause of the residual L4_ZERO_STREAK hits after
 * waves 90/91/93/107: `scoreTrackedCatalyst` is volume-dominated
 * (log10(volume24hr) x 0.5), and BOTH the uncalibrated-catalyst trigger sort
 * and `rankWatchMarkets`' final ranking tier order candidates purely by it.
 * A low-volume daily-resolving (24h..72h) market that survives the wave-107
 * universe cap still ranks BELOW every high-volume non-daily market, so the
 * `topK` focus pick and the uncalibrated trigger never surface it -> it never
 * receives a fair value -> Bot 1 never fires on it -> the streak climbs past
 * the L4 threshold. Fix: under starvation, daily-resolving markets rank FIRST
 * within the catalyst tier (then by catalyst score), mirroring the wave-107
 * universe-cap comparator one stage downstream.
 *
 * Discovery-side ONLY: the entry-gate edge floors, UMA traps, longshot guards
 * and `poly-risk-guard.cjs` invariants are NOT touched. When `starvation` is
 * false the comparator is byte-identical to the prior catalyst-score sort
 * (no behavior drift).
 */
export function compareWatchStarvationPriority(
  a: { catalystScore: number; endDateIso: string | null },
  b: { catalystScore: number; endDateIso: string | null },
  now: number,
  starvation: boolean,
): number {
  // EVERGREEN-INVARIANT house style: clamp non-finite scores to 0 so a NaN
  // volume can never make the comparator return NaN (V8 sort would then treat
  // it as 0 and order arbitrarily).
  const aScore = Number.isFinite(a.catalystScore) ? a.catalystScore : 0;
  const bScore = Number.isFinite(b.catalystScore) ? b.catalystScore : 0;
  if (!starvation) return bScore - aScore;
  const aDaily = isDailyResolvingMarket(a.endDateIso, now);
  const bDaily = isDailyResolvingMarket(b.endDateIso, now);
  if (aDaily !== bDaily) return aDaily ? -1 : 1;
  return bScore - aScore;
}

/**
 * PM-LIVE-LINTER (wave 109): is the `skipped-low-edge` drain cap (wave 91)
 * engaged for this handoff read?
 *
 * Root cause of the residual L4_ZERO_STREAK hits after waves 90/91/93/107/108:
 * the wave-91 cap is gated on the INSTANTANEOUS streak
 * (`resolveStarvationMode(consecutiveZeroTradeTurns) >= 20`) with ZERO
 * hysteresis, so the relief chatters off the moment a single trade lands. The
 * live handoff proves the oscillation: every one of its 55 skip entries carries
 * `reason: 'skipped-low-edge'` — exactly the reason the cap drains — while the
 * streak sits at 16, just UNDER the threshold of 20. With the cap disengaged
 * those skips keep their full 30-minute TTL, so the blanket re-blocks the whole
 * candidate pool, no entry can fire, and the streak climbs back past 20. The
 * relief is gated on the very signal it exists to cure.
 *
 * Fix: latch the relief. The writer stamps `skipReliefUntilMs` on every write
 * made under an active streak; the reader keeps the cap engaged for one more
 * `STARVATION_SKIP_CAP_MINUTES` window after the streak last crossed the
 * threshold, so a recovered desk keeps its candidates flowing instead of
 * instantly re-blanketing itself. The latch reuses the EXISTING cap constant as
 * its own expiry — no new tuned number.
 *
 * Strictly a relief EXTENSION: it only ever drains cooldowns sooner. Entry-gate
 * edge floors, UMA traps, longshot guards and `poly-risk-guard.cjs` invariants
 * are NOT touched, and a risk-based skip (`skipped-uma-trap`,
 * `skipped-risk-guard`) keeps its full TTL either way (see
 * `cappedSkipExpiryMs`). When no latch is present the behavior is
 * byte-identical to the pre-wave-109 reader.
 */
export function resolveSkipReliefActive(
  starvation: boolean,
  skipReliefUntilMs: number | undefined,
  now: number,
): boolean {
  if (starvation) return true;
  if (!Number.isFinite(skipReliefUntilMs)) return false;
  return Number(skipReliefUntilMs) > now;
}

/**
 * True when a market resolves within the daily-resolving band (24h..72h from
 * `now`). Defensive: a missing/unparseable `endDateIso` is NOT daily-resolving
 * (the band check fails closed, matching `passesCalibrationVolumeGate`).
 */
export function isDailyResolvingMarket(endDateIso: string | null, now: number): boolean {
  if (!endDateIso) return false;
  const endMs = Date.parse(endDateIso);
  if (!Number.isFinite(endMs)) return false;
  const hoursLeft = (endMs - now) / 3_600_000;
  return hoursLeft >= 24 && hoursLeft <= 72;
}
