/**
 * Invariant / property suite for the starvation-mode constants + resolver family
 * (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-STARV).
 *
 * Units under test (src/desk/paper-recorder/poly-realtime-streamer-starvation.ts):
 *   C1-C4    exported constants: exact locked values (threshold 15, floors 2.5k, cap 10)
 *   SM1-SM5  resolveStarvationMode: non-finite -> 0 fail-closed, >=15 boundary, negative
 *   CS1-CS8  cappedSkipExpiryMs: reason gate, starvation gate, writtenAtMs fail-open,
 *            drain-only (<= expiresAt), exact cap, monotonicity, risk-skip passthrough
 *   US1-US9  compareUniverseStarvationPriority: non-starvation volume-desc (no drift),
 *            starvation daily-first, within-group volume-desc, never-NaN output for
 *            non-finite volume (NaN/Infinity clamp — reviewer fix), realistic-volume
 *            finite output, antisymmetry, non-finite `now` fails closed
 *   WS1-WS6  compareWatchStarvationPriority: non-finite score clamp, starvation
 *            daily-first, within-tier score-desc, finite output, antisymmetry
 *   SR1-SR5  resolveSkipReliefActive: starvation latch, non-finite -> false, strict > boundary
 *   DR1-DR9  isDailyResolvingMarket: fail-closed null/unparseable, inclusive 24..72 band,
 *            past/far-future exclusion, non-finite `now` fails closed
 *
 * Assumptions locked by this suite (documented, not enforced by the module):
 *   - cappedSkipExpiryMs callers (readPolySessionHandoff wave-201 guard, writePolySessionHandoff
 *     via readRawSkipMarkets) pre-validate a finite `expiresAt` before calling, so a non-finite
 *     expiresAt never reaches the cap arithmetic in production. This suite locks the module's
 *     OWN defensive contract for writtenAtMs/reason/starvation; the expiresAt-finite precondition
 *     is a caller responsibility (CS8 documents the latent NaN-propagation if violated).
 *   - compareUniverseStarvationPriority volume24hr is finite on the default fetcher path
 *     (qwen-batch-runner-gamma.ts guards Number.isFinite); the clamp is defensive for a custom
 *     marketFetcher / future caller, mirroring compareWatchStarvationPriority's house style.
 *   - `now` passed to the comparators / isDailyResolvingMarket is a finite epoch ms in production
 *     (Date.now() default); a non-finite `now` fails closed (band check -> false).
 */
import { describe, it, expect } from 'vitest';
import {
  DAILY_RESOLVING_CALIBRATION_FLOOR_USD,
  DAILY_RESOLVING_UNIVERSE_FLOOR_USD,
  L4_ZERO_STREAK_THRESHOLD,
  STARVATION_SKIP_CAP_MINUTES,
  cappedSkipExpiryMs,
  compareUniverseStarvationPriority,
  compareWatchStarvationPriority,
  isDailyResolvingMarket,
  resolveSkipReliefActive,
  resolveStarvationMode,
} from '../poly-realtime-streamer-starvation';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fixed deterministic epoch (2026-01-01T00:00:00Z) — never Date.now(). */
const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);
const HOUR = 3_600_000;

/** ISO string `hours` after NOW (deterministic; no wall-clock dependency). */
function isoAfterHours(hours: number): string {
  return new Date(NOW + hours * HOUR).toISOString();
}

/** Universe-comparator input with inert defaults; override per test. */
function uni(
  overrides: Partial<{ volume24hr: number; endDateIso: string | null }> = {},
): { volume24hr: number; endDateIso: string | null } {
  return { volume24hr: 1_000, endDateIso: null, ...overrides };
}

/** Watch-comparator input with inert defaults; override per test. */
function watch(
  overrides: Partial<{ catalystScore: number; endDateIso: string | null }> = {},
): { catalystScore: number; endDateIso: string | null } {
  return { catalystScore: 1, endDateIso: null, ...overrides };
}

// ===========================================================================
// C1-C4: exported constants (exact locked values)
// ===========================================================================

describe('starvation constants (C1-C4)', () => {
  it('C1: L4_ZERO_STREAK_THRESHOLD is exactly 15 (ALPHA-03 wave-169 lowering)', () => {
    expect(L4_ZERO_STREAK_THRESHOLD).toBe(15);
  });

  it('C2: DAILY_RESOLVING_UNIVERSE_FLOOR_USD is exactly 2500 (wave-90 discovery floor)', () => {
    expect(DAILY_RESOLVING_UNIVERSE_FLOOR_USD).toBe(2_500);
  });

  it('C3: STARVATION_SKIP_CAP_MINUTES is exactly 10 (wave-91 cap, reused as latch expiry)', () => {
    expect(STARVATION_SKIP_CAP_MINUTES).toBe(10);
  });

  it('C4: DAILY_RESOLVING_CALIBRATION_FLOOR_USD is exactly 2500 (wave-90 calibration floor)', () => {
    expect(DAILY_RESOLVING_CALIBRATION_FLOOR_USD).toBe(2_500);
  });
});

// ===========================================================================
// SM1-SM5: resolveStarvationMode
// ===========================================================================

describe('resolveStarvationMode (SM1-SM5)', () => {
  it('SM1: undefined streak -> false (coerced to 0, fail-closed)', () => {
    expect(resolveStarvationMode(undefined)).toBe(false);
  });

  it('SM2: non-finite streak (NaN / +/-Infinity) -> false, never a phantom engagement', () => {
    expect(resolveStarvationMode(NaN)).toBe(false);
    expect(resolveStarvationMode(Infinity)).toBe(false);
    expect(resolveStarvationMode(-Infinity)).toBe(false);
  });

  it('SM3: threshold boundary — 14 off, 15 on (>= semantics)', () => {
    expect(resolveStarvationMode(14)).toBe(false);
    expect(resolveStarvationMode(15)).toBe(true);
    expect(resolveStarvationMode(16)).toBe(true);
  });

  it('SM4: negative streak -> false (below threshold)', () => {
    expect(resolveStarvationMode(-1)).toBe(false);
    expect(resolveStarvationMode(-100)).toBe(false);
  });

  it('SM5: large finite streak -> true (monotone engagement)', () => {
    expect(resolveStarvationMode(1_000)).toBe(true);
  });
});

// ===========================================================================
// CS1-CS8: cappedSkipExpiryMs
// ===========================================================================

describe('cappedSkipExpiryMs (CS1-CS8)', () => {
  const RAW_EXPIRY = NOW + 30 * 60_000; // 30-minute raw TTL
  const WRITTEN = NOW; // first-write clock
  const CAP_MS = STARVATION_SKIP_CAP_MINUTES * 60_000; // 600_000

  it('CS1: reason !== skipped-low-edge -> raw expiresAt (risk skips keep full TTL)', () => {
    expect(cappedSkipExpiryMs(RAW_EXPIRY, WRITTEN, true, 'skipped-uma-trap')).toBe(RAW_EXPIRY);
    expect(cappedSkipExpiryMs(RAW_EXPIRY, WRITTEN, true, 'skipped-risk-guard')).toBe(RAW_EXPIRY);
    expect(cappedSkipExpiryMs(RAW_EXPIRY, WRITTEN, true, undefined)).toBe(RAW_EXPIRY);
    expect(cappedSkipExpiryMs(RAW_EXPIRY, WRITTEN, true, 'skipped-low-edge-v2')).toBe(RAW_EXPIRY);
  });

  it('CS2: starvation=false -> raw expiresAt (no cap when not starving)', () => {
    expect(cappedSkipExpiryMs(RAW_EXPIRY, WRITTEN, false, 'skipped-low-edge')).toBe(RAW_EXPIRY);
  });

  it('CS3: writtenAtMs undefined -> raw expiresAt (fail-open to pre-wave-91)', () => {
    expect(cappedSkipExpiryMs(RAW_EXPIRY, undefined, true, 'skipped-low-edge')).toBe(RAW_EXPIRY);
  });

  it('CS4: writtenAtMs non-finite (NaN / Infinity) -> raw expiresAt (fail-open)', () => {
    expect(cappedSkipExpiryMs(RAW_EXPIRY, NaN, true, 'skipped-low-edge')).toBe(RAW_EXPIRY);
    expect(cappedSkipExpiryMs(RAW_EXPIRY, Infinity, true, 'skipped-low-edge')).toBe(RAW_EXPIRY);
    expect(cappedSkipExpiryMs(RAW_EXPIRY, -Infinity, true, 'skipped-low-edge')).toBe(RAW_EXPIRY);
  });

  it('CS5: cap DRAINS only — result is never greater than the raw expiresAt', () => {
    // raw expiry already inside the cap window -> unchanged (min keeps the sooner)
    const soonExpiry = WRITTEN + 5 * 60_000;
    expect(cappedSkipExpiryMs(soonExpiry, WRITTEN, true, 'skipped-low-edge')).toBe(soonExpiry);
    // raw expiry beyond the cap window -> capped down
    const capped = cappedSkipExpiryMs(RAW_EXPIRY, WRITTEN, true, 'skipped-low-edge');
    expect(capped).toBeLessThanOrEqual(RAW_EXPIRY);
  });

  it('CS6: exact cap value — writtenAtMs + STARVATION_SKIP_CAP_MINUTES*60_000', () => {
    expect(cappedSkipExpiryMs(RAW_EXPIRY, WRITTEN, true, 'skipped-low-edge')).toBe(WRITTEN + CAP_MS);
  });

  it('CS7: monotone in writtenAtMs — a later first-write clock yields a later-or-equal cap', () => {
    // Use a raw expiry far beyond any cap so the cap (not the raw expiry) binds,
    // isolating the writtenAtMs -> cap monotonicity from the drain-only min().
    const farExpiry = NOW + 24 * HOUR;
    const earlier = cappedSkipExpiryMs(farExpiry, NOW, true, 'skipped-low-edge');
    const later = cappedSkipExpiryMs(farExpiry, NOW + HOUR, true, 'skipped-low-edge');
    expect(earlier).toBe(NOW + CAP_MS);
    expect(later).toBe(NOW + HOUR + CAP_MS);
    expect(later).toBeGreaterThanOrEqual(earlier);
  });

  it('CS8: LATENT — non-finite expiresAt propagates NaN through the cap (caller wave-201 guard)', () => {
    // Documents the caller precondition: readPolySessionHandoff / readRawSkipMarkets
    // filter non-finite expiresAt BEFORE this function. If violated, Math.min(NaN, cap)
    // is NaN. The module relies on the caller; this test locks that documented contract.
    const out = cappedSkipExpiryMs(NaN, WRITTEN, true, 'skipped-low-edge');
    expect(Number.isNaN(out)).toBe(true);
  });
});

// ===========================================================================
// US1-US7: compareUniverseStarvationPriority
// ===========================================================================

describe('compareUniverseStarvationPriority (US1-US7)', () => {
  it('US1: non-starvation -> pure volume-descending (byte-identical, no daily drift)', () => {
    const highVol = uni({ volume24hr: 50_000, endDateIso: isoAfterHours(48) }); // daily
    const lowVol = uni({ volume24hr: 1_000, endDateIso: null }); // non-daily
    // Comparator returns bVol - aVol (descending): cmp(highVol, lowVol) = 1k - 50k < 0,
    // so the high-volume market sorts FIRST even though it is the `a` argument and the
    // low-volume one is daily-resolving — no daily preference when starvation is off.
    expect(compareUniverseStarvationPriority(highVol, lowVol, NOW, false)).toBeLessThan(0);
    expect(compareUniverseStarvationPriority(lowVol, highVol, NOW, false)).toBeGreaterThan(0);
  });

  it('US2: starvation -> daily-resolving market sorts FIRST regardless of volume', () => {
    const daily = uni({ volume24hr: 1_000, endDateIso: isoAfterHours(48) }); // low-vol daily
    const nonDaily = uni({ volume24hr: 50_000, endDateIso: null }); // high-vol non-daily
    expect(compareUniverseStarvationPriority(daily, nonDaily, NOW, true)).toBeLessThan(0);
    expect(compareUniverseStarvationPriority(nonDaily, daily, NOW, true)).toBeGreaterThan(0);
  });

  it('US3: starvation within-group -> volume-descending preserved', () => {
    const dailyHi = uni({ volume24hr: 9_000, endDateIso: isoAfterHours(30) });
    const dailyLo = uni({ volume24hr: 3_000, endDateIso: isoAfterHours(60) });
    const nonDailyHi = uni({ volume24hr: 80_000, endDateIso: null });
    const nonDailyLo = uni({ volume24hr: 2_000, endDateIso: isoAfterHours(200) });
    expect(compareUniverseStarvationPriority(dailyHi, dailyLo, NOW, true)).toBeLessThan(0);
    expect(compareUniverseStarvationPriority(nonDailyHi, nonDailyLo, NOW, true)).toBeLessThan(0);
  });

  it('US4: REVIEWER FIX — non-finite volume (NaN) yields a FINITE comparator result', () => {
    // Counterexample: pre-fix, b.volume24hr - a.volume24hr is NaN -> V8 sort treats it
    // as 0 and orders arbitrarily. Post-fix, NaN volume clamps to 0 (house style, mirroring
    // compareWatchStarvationPriority), so the finite-volume market sorts first.
    const nanVol = uni({ volume24hr: NaN });
    const realVol = uni({ volume24hr: 1_000 });
    const r1 = compareUniverseStarvationPriority(nanVol, realVol, NOW, false);
    const r2 = compareUniverseStarvationPriority(realVol, nanVol, NOW, false);
    expect(Number.isFinite(r1)).toBe(true);
    expect(Number.isFinite(r2)).toBe(true);
    expect(r1).toBeGreaterThan(0); // real (1000) > clamped NaN (0)
    expect(r2).toBeLessThan(0);
  });

  it('US5: non-finite volume (Infinity) yields a FINITE comparator result, deprioritized', () => {
    const infVol = uni({ volume24hr: Infinity });
    const realVol = uni({ volume24hr: 1_000 });
    const r = compareUniverseStarvationPriority(infVol, realVol, NOW, false);
    expect(Number.isFinite(r)).toBe(true);
    // Infinity clamps to 0, so the real-volume market sorts FIRST: cmp(infVol, realVol)
    // = bVol - aVol = 1000 - 0 = +1000 > 0 (a=infVol sorts after b=realVol).
    expect(r).toBeGreaterThan(0);
  });

  it('US6: antisymmetry — cmp(a,b) === -cmp(b,a) for finite volumes (both modes)', () => {
    const a = uni({ volume24hr: 5_000, endDateIso: isoAfterHours(48) });
    const b = uni({ volume24hr: 2_000, endDateIso: null });
    for (const starvation of [false, true]) {
      const ab = compareUniverseStarvationPriority(a, b, NOW, starvation);
      const ba = compareUniverseStarvationPriority(b, a, NOW, starvation);
      expect(ab).toBe(-ba);
    }
  });

  it('US7: property — comparator NEVER returns NaN across a non-finite volume matrix', () => {
    // The invariant V8's Array.sort requires is "never NaN" (NaN is treated as 0 and
    // orders arbitrarily). ±Infinity IS a valid comparator result: an extreme finite
    // pair like 1e308 - (-1e308) overflows to Infinity, which is deterministic, not NaN.
    const volumes = [NaN, Infinity, -Infinity, 0, -0, -1, 1_000, 1e308, -1e308];
    for (const va of volumes) {
      for (const vb of volumes) {
        for (const starvation of [false, true]) {
          const r = compareUniverseStarvationPriority(
            uni({ volume24hr: va }),
            uni({ volume24hr: vb }),
            NOW,
            starvation,
          );
          expect(Number.isNaN(r)).toBe(false);
        }
      }
    }
  });

  it('US8: realistic finite volumes always yield a FINITE result (no overflow)', () => {
    const volumes = [0, 1, 2_500, 1_000_000, 1e9];
    for (const va of volumes) {
      for (const vb of volumes) {
        const r = compareUniverseStarvationPriority(
          uni({ volume24hr: va }),
          uni({ volume24hr: vb }),
          NOW,
          false,
        );
        expect(Number.isFinite(r)).toBe(true);
      }
    }
    // Equal volumes -> 0 (stable, no preference); -0 passes through the clamp harmlessly.
    expect(compareUniverseStarvationPriority(uni({ volume24hr: 5_000 }), uni({ volume24hr: 5_000 }), NOW, false)).toBe(0);
    expect(compareUniverseStarvationPriority(uni({ volume24hr: -0 }), uni({ volume24hr: 0 }), NOW, false)).toBe(0);
  });

  it('US9: non-finite `now` fails closed — daily band never matches, volume-desc preserved', () => {
    // A NaN `now` makes isDailyResolvingMarket return false for BOTH markets, so the
    // daily-first branch is skipped and the comparator falls back to volume-desc.
    const daily = uni({ volume24hr: 1_000, endDateIso: isoAfterHours(48) });
    const nonDaily = uni({ volume24hr: 50_000, endDateIso: null });
    const r = compareUniverseStarvationPriority(daily, nonDaily, NaN, true);
    expect(Number.isNaN(r)).toBe(false);
    // Both fail the band -> treated as non-daily -> volume-desc: cmp(daily=1k, nonDaily=50k)
    // = bVol - aVol = 50k - 1k = +49000 > 0 (the high-volume non-daily market sorts first).
    expect(r).toBeGreaterThan(0);
    expect(isDailyResolvingMarket(isoAfterHours(48), NaN)).toBe(false);
  });
});

// ===========================================================================
// WS1-WS6: compareWatchStarvationPriority
// ===========================================================================

describe('compareWatchStarvationPriority (WS1-WS6)', () => {
  it('WS1: non-finite catalystScore (NaN) clamps to 0 -> finite result', () => {
    const nanScore = watch({ catalystScore: NaN });
    const realScore = watch({ catalystScore: 5 });
    const r1 = compareWatchStarvationPriority(nanScore, realScore, NOW, false);
    const r2 = compareWatchStarvationPriority(realScore, nanScore, NOW, false);
    expect(Number.isFinite(r1)).toBe(true);
    expect(Number.isFinite(r2)).toBe(true);
    expect(r1).toBeGreaterThan(0); // real (5) > clamped NaN (0)
    expect(r2).toBeLessThan(0);
  });

  it('WS2: non-finite catalystScore (Infinity) clamps to 0 -> finite result', () => {
    const r = compareWatchStarvationPriority(
      watch({ catalystScore: Infinity }),
      watch({ catalystScore: 1 }),
      NOW,
      false,
    );
    expect(Number.isFinite(r)).toBe(true);
  });

  it('WS3: non-starvation -> pure catalyst-score-descending', () => {
    const hi = watch({ catalystScore: 10 });
    const lo = watch({ catalystScore: 1 });
    expect(compareWatchStarvationPriority(hi, lo, NOW, false)).toBeLessThan(0);
    expect(compareWatchStarvationPriority(lo, hi, NOW, false)).toBeGreaterThan(0);
  });

  it('WS4: starvation -> daily-resolving ranks FIRST within the catalyst tier', () => {
    const daily = watch({ catalystScore: 1, endDateIso: isoAfterHours(48) });
    const nonDaily = watch({ catalystScore: 100, endDateIso: null });
    expect(compareWatchStarvationPriority(daily, nonDaily, NOW, true)).toBeLessThan(0);
    expect(compareWatchStarvationPriority(nonDaily, daily, NOW, true)).toBeGreaterThan(0);
  });

  it('WS5: starvation within-tier -> catalyst-score-descending preserved', () => {
    const dailyHi = watch({ catalystScore: 9, endDateIso: isoAfterHours(30) });
    const dailyLo = watch({ catalystScore: 2, endDateIso: isoAfterHours(60) });
    expect(compareWatchStarvationPriority(dailyHi, dailyLo, NOW, true)).toBeLessThan(0);
  });

  it('WS6: antisymmetry — cmp(a,b) === -cmp(b,a) for finite scores (both modes)', () => {
    const a = watch({ catalystScore: 5, endDateIso: isoAfterHours(48) });
    const b = watch({ catalystScore: 2, endDateIso: null });
    for (const starvation of [false, true]) {
      const ab = compareWatchStarvationPriority(a, b, NOW, starvation);
      const ba = compareWatchStarvationPriority(b, a, NOW, starvation);
      expect(ab).toBe(-ba);
    }
  });
});

// ===========================================================================
// SR1-SR5: resolveSkipReliefActive
// ===========================================================================

describe('resolveSkipReliefActive (SR1-SR5)', () => {
  it('SR1: starvation=true -> true regardless of latch (instantaneous engagement)', () => {
    expect(resolveSkipReliefActive(true, undefined, NOW)).toBe(true);
    expect(resolveSkipReliefActive(true, NOW - 1_000, NOW)).toBe(true); // expired latch still on
  });

  it('SR2: starvation=false + undefined latch -> false (fail-closed)', () => {
    expect(resolveSkipReliefActive(false, undefined, NOW)).toBe(false);
  });

  it('SR3: starvation=false + non-finite latch (NaN / Infinity) -> false', () => {
    expect(resolveSkipReliefActive(false, NaN, NOW)).toBe(false);
    expect(resolveSkipReliefActive(false, Infinity, NOW)).toBe(false);
    expect(resolveSkipReliefActive(false, -Infinity, NOW)).toBe(false);
  });

  it('SR4: strict > boundary — latch exactly at now -> false (relief expires at the boundary)', () => {
    expect(resolveSkipReliefActive(false, NOW, NOW)).toBe(false);
    expect(resolveSkipReliefActive(false, NOW - 1, NOW)).toBe(false);
  });

  it('SR5: latch in the future -> true (relief still engaged)', () => {
    expect(resolveSkipReliefActive(false, NOW + 1, NOW)).toBe(true);
    expect(resolveSkipReliefActive(false, NOW + STARVATION_SKIP_CAP_MINUTES * 60_000, NOW)).toBe(
      true,
    );
  });
});

// ===========================================================================
// DR1-DR8: isDailyResolvingMarket
// ===========================================================================

describe('isDailyResolvingMarket (DR1-DR8)', () => {
  it('DR1: null endDateIso -> false (fail-closed)', () => {
    expect(isDailyResolvingMarket(null, NOW)).toBe(false);
  });

  it('DR2: empty string -> false (fail-closed)', () => {
    expect(isDailyResolvingMarket('', NOW)).toBe(false);
  });

  it('DR3: unparseable string -> false (fail-closed)', () => {
    expect(isDailyResolvingMarket('not-a-date', NOW)).toBe(false);
    expect(isDailyResolvingMarket('2026-13-45', NOW)).toBe(false);
  });

  it('DR4: lower band boundary — exactly 24h is INCLUSIVE (true)', () => {
    expect(isDailyResolvingMarket(isoAfterHours(24), NOW)).toBe(true);
  });

  it('DR5: upper band boundary — exactly 72h is INCLUSIVE (true)', () => {
    expect(isDailyResolvingMarket(isoAfterHours(72), NOW)).toBe(true);
  });

  it('DR6: inside the band -> true', () => {
    expect(isDailyResolvingMarket(isoAfterHours(48), NOW)).toBe(true);
  });

  it('DR7: just outside the band -> false (23.99h and 72.01h)', () => {
    expect(isDailyResolvingMarket(isoAfterHours(23.99), NOW)).toBe(false);
    expect(isDailyResolvingMarket(isoAfterHours(72.01), NOW)).toBe(false);
  });

  it('DR8: past (negative hoursLeft) and far-future -> false', () => {
    expect(isDailyResolvingMarket(isoAfterHours(-10), NOW)).toBe(false); // already resolved
    expect(isDailyResolvingMarket(isoAfterHours(200), NOW)).toBe(false); // beyond 72h
  });

  it('DR9: non-finite `now` (NaN / Infinity) -> false (band check fails closed)', () => {
    // hoursLeft becomes NaN/±Infinity -> both `>= 24` and `<= 72` are false.
    expect(isDailyResolvingMarket(isoAfterHours(48), NaN)).toBe(false);
    expect(isDailyResolvingMarket(isoAfterHours(48), Infinity)).toBe(false);
    expect(isDailyResolvingMarket(isoAfterHours(48), -Infinity)).toBe(false);
  });
});