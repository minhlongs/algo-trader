/**
 * poly-cross-venue-microprice.invariant.test.ts — Invariant & Property Tests for
 * the Pure Non-Candle L2 Microprice & Toxicity Math (poly-cross-venue-microprice.ts).
 *
 * EVERGREEN-INVARIANT-POLY-CROSS-VENUE-MICROPRICE: Hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-cross-venue-microprice.ts):
 *  I1  Microprice book hygiene: bid/ask clamped to [0.005, 0.995]; crossed book (ask < bid)
 *      repaired to ask == bid (spread 0, never negative); out-of-range prices clamped, never
 *      leaked; microYes always finite and within [safeBid, safeAsk] after r4.
 *  I2  NaN price fail-closed (regression): NaN bid/ask previously propagated through clamp
 *      (Math.min/max propagate NaN) emitting microYes/spread = null (JSON) — silently disabling
 *      the transfer engine's edge math. NaN price now maps to the 0.5 neutral anchor on BOTH
 *      sides (symmetric: a missing ask must not ride the bid at full composite weight).
 *  I3  Depth hygiene: non-finite/<= 0 sizes fall back to midpoint (usedFallbackMid=true,
 *      depthUsd >= 100 floor, spreadPenaltyBps > 0); huge finite sizes are clamped to
 *      MAX_SAFE_INTEGER at coercion (regression: 1e308 sizes overflowed the micro numerator
 *      → Infinity/Infinity → NaN microYes, and the depth sum → Infinity → JSON null).
 *  I4  Composite fair-value gate: empty / non-equivalent / all-zero-weight inputs →
 *      fairProbYes null with zeroed buffers; fairProbYes always null or in [0.01, 0.99]
 *      and finite; freshness clamps future quotes (age >= 0) and stale quotes decay via
 *      exp(-age/halfLife); reliability clamped to [0.1, 1.0]; non-finite velocity → 0.
 *  I5  Composite config & buffer hygiene (regression): NaN halfLifeMs falls back to the 30s
 *      default (previously Math.max(5000, NaN) = NaN poisoned every weight → null fair value);
 *      NaN basisBufferBps coerced to 0 (previously poisoned the running max → JSON null,
 *      silently disabling the basis-buffer safety floor); negative basisBufferBps floors at 0.
 *  I6  Toxicity side symmetry: NO side mirrors YES (obi & velocity sign-flipped, tape trigger
 *      fires on the opposite dominant side); score always finite in [0, 1]; veto iff
 *      score >= threshold; non-finite vetoThreshold falls back to 0.65 (regression: NaN
 *      threshold made `score >= NaN` always false → veto silently disabled).
 *  I7  Toxicity NaN/Infinity hygiene (regression): NaN/Infinity book spread or sizes previously
 *      poisoned the thin-wide trigger (NaN comparisons false → silently skipped; negative
 *      depth printed as $-200). Non-finite spread/sizes now coerce to 0: the spread leg is
 *      disabled but depth 0 < 400 keeps the trigger firing fail-closed on corrupted books.
 *  I8  Toxicity boundary inclusivity: adverse_obi fires at sideObi <= -0.35; ref_reversing at
 *      sideRefVel <= -40; adverse_tape requires |tapeImbalance| >= 0.3 AND dominant side
 *      != queried side AND != NEUTRAL; thin_wide_spread requires spread > 0.04 AND depth < 400.
 *  I9  Determinism: same input → deep-equal output (pure functions, no clock/random).
 */

import { describe, it, expect } from 'vitest';
import {
  computeVenueMicroprice,
  computeCompositeFairValue,
  computeMicrostructureToxicity,
  type VerifiedReferenceInput,
} from '../poly-cross-venue-microprice';
import type {
  EquivalenceVerdict,
  PolymarketTargetBook,
  VenueL2Quote,
} from '../poly-cross-venue-types';

const NOW = 1_700_000_000_000;

function quote(overrides: Partial<VenueL2Quote> = {}): VenueL2Quote {
  return {
    venue: 'kalshi',
    contractId: 'K1',
    title: 'Will BTC close above $100k?',
    yesBid: 0.4,
    yesAsk: 0.6,
    yesBidSizeUsd: 1_000,
    yesAskSizeUsd: 1_200,
    observedAtMs: NOW - 1_000,
    closeTimeMs: NOW + 3_600_000,
    oracleClass: 'CFTC_REGULATED',
    reliability: 0.95,
    velocityBpsPerMin: 5,
    ...overrides,
  };
}

function verdict(overrides: Partial<EquivalenceVerdict> = {}): EquivalenceVerdict {
  return {
    equivalent: true,
    rejectCode: null,
    reason: 'ok',
    closeDeltaHours: 0,
    basisBufferBps: 120,
    ...overrides,
  };
}

function ref(quoteOverrides: Partial<VenueL2Quote> = {}, verdictOverrides: Partial<EquivalenceVerdict> = {}): VerifiedReferenceInput {
  return { quote: quote(quoteOverrides), verdict: verdict(verdictOverrides) };
}

function book(overrides: Partial<PolymarketTargetBook> = {}): PolymarketTargetBook {
  return {
    conditionId: 'C1',
    title: 'Will BTC close above $100k?',
    yesBid: 0.4,
    yesAsk: 0.46,
    yesBidSizeUsd: 300,
    yesAskSizeUsd: 50,
    closeTimeMs: NOW,
    oracleClass: 'UMA_OBJECTIVE',
    yesObi4c: 0.5,
    tapeImbalance: 0.4,
    tapeDominantSide: 'YES',
    observedAtMs: NOW,
    ...overrides,
  };
}

describe('I1 microprice book hygiene (clamp, cross repair, bounds)', () => {
  it('clamps out-of-range prices into [0.005, 0.995] without leaking them', () => {
    const r = computeVenueMicroprice(-0.5, 1.5, 1_000, 1_000);
    expect(r.microYes).toBeGreaterThanOrEqual(0.005);
    expect(r.microYes).toBeLessThanOrEqual(0.995);
    expect(r.spread).toBe(0.99); // 0.995 - 0.005
    expect(r.usedFallbackMid).toBe(false);
  });

  it('repairs a crossed book (ask < bid) to ask == bid: spread 0, microYes finite', () => {
    const r = computeVenueMicroprice(0.7, 0.3, 1_000, 1_000);
    expect(r.spread).toBe(0);
    expect(r.microYes).toBe(0.7);
    expect(Number.isFinite(r.microYes)).toBe(true);
  });

  it('keeps microYes within the clamped book and finite across a price grid', () => {
    for (let bid = 0.01; bid <= 0.99; bid += 0.02) {
      const ask = Math.min(0.99, bid + 0.03);
      const r = computeVenueMicroprice(bid, ask, 500, 700);
      expect(Number.isFinite(r.microYes)).toBe(true);
      expect(r.microYes).toBeGreaterThanOrEqual(Math.max(0.005, bid) - 1e-4);
      expect(r.microYes).toBeLessThanOrEqual(Math.min(0.995, ask) + 1e-4);
      expect(r.spread).toBeGreaterThanOrEqual(0);
    }
  });

  it('weights microprice toward the thin side (volume-weighted L2 semantics)', () => {
    // Heavy bid (1000) vs light ask (100): micro should sit near the ask (0.6), not the midpoint.
    const r = computeVenueMicroprice(0.4, 0.6, 1_000, 100);
    expect(r.microYes).toBeGreaterThan(0.55);
    expect(r.depthUsd).toBe(1_100);
    expect(r.spreadPenaltyBps).toBe(0);
  });
});

describe('I2 NaN price fail-closed (regression: clamp propagated NaN)', () => {
  it.each([NaN, undefined])('NaN/undefined bid=%p anchors bid at 0.5, never null', (bid) => {
    const r = computeVenueMicroprice(bid as number, 0.6, 1_000, 1_000);
    expect(Number.isFinite(r.microYes)).toBe(true);
    expect(Number.isFinite(r.spread)).toBe(true);
    // Bid anchored 0.5, ask 0.6 → midpoint micro 0.55 (never NaN/null).
    expect(r.microYes).toBe(0.55);
    expect(r.spread).toBe(0.1);
  });

  it('NaN ask anchors ask at 0.5 (symmetric with NaN bid; must not ride the bid at full weight)', () => {
    const r = computeVenueMicroprice(0.4, NaN, 1_000, 1_000);
    expect(r.spread).toBe(0.1); // 0.5 - 0.4
    expect(r.microYes).toBe(0.45); // midpoint of [0.4, 0.5]
  });

  it('NaN ask on a high bid collapses to the bid via crossed-book repair (spread 0, finite)', () => {
    // NaN ask anchors at 0.5, but 0.5 < bid 0.95 → crossed-book repair collapses ask to bid.
    // The invariant that matters: microYes stays finite and inside [0.005, 0.995] — never NaN.
    const r = computeVenueMicroprice(0.95, NaN, 1_000, 1_000);
    expect(Number.isFinite(r.microYes)).toBe(true);
    expect(r.microYes).toBe(0.95);
    expect(r.spread).toBe(0);
  });

  it('both prices NaN → neutral 0.5/0.5 book', () => {
    const r = computeVenueMicroprice(NaN, NaN, 1_000, 1_000);
    expect(r.microYes).toBe(0.5);
    expect(r.spread).toBe(0);
  });
});

describe('I3 depth hygiene (fallback floor, non-finite sizes, overflow clamp)', () => {
  it.each([0, -100, NaN, Infinity, null, undefined])(
    'size=%p falls back to midpoint with penalty and >= 100 depth floor',
    (size) => {
      const r = computeVenueMicroprice(0.4, 0.6, size as number | null | undefined, size as number | null | undefined);
      expect(r.usedFallbackMid).toBe(true);
      expect(r.depthUsd).toBeGreaterThanOrEqual(100);
      expect(r.spreadPenaltyBps).toBe(1_000); // spread 0.2 * 5000
      expect(r.microYes).toBe(0.5);
    },
  );

  it('one valid + one invalid size still falls back (both sides required for L2 weighting)', () => {
    const r = computeVenueMicroprice(0.4, 0.6, 5_000, null);
    expect(r.usedFallbackMid).toBe(true);
    expect(r.depthUsd).toBeGreaterThanOrEqual(100);
  });

  it('clamps overflowing depth to MAX_SAFE_INTEGER (regression: 1e308+1e308 → Infinity → JSON null)', () => {
    const r = computeVenueMicroprice(0.4, 0.6, 1e308, 1e308);
    expect(Number.isFinite(r.depthUsd)).toBe(true);
    expect(r.depthUsd).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('keeps microYes finite with huge sizes (regression: numerator overflow → Infinity/Infinity → NaN)', () => {
    // Pre-size-clamp: 0.9*1e308 + 0.95*1e308 = 1.85e308 > MAX_VALUE → Infinity;
    // Infinity/Infinity → NaN → microYes NaN leaked into the composite fair value.
    const r = computeVenueMicroprice(0.9, 0.95, 1e308, 1e308);
    expect(Number.isFinite(r.microYes)).toBe(true);
    expect(r.microYes).toBe(0.925); // volume-neutral midpoint of the clamped book
    expect(r.depthUsd).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('fallback depth stays finite when one side carries a huge size', () => {
    const r = computeVenueMicroprice(0.4, 0.6, 1e308, null);
    expect(Number.isFinite(r.depthUsd)).toBe(true);
    expect(r.depthUsd).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('coerces numeric-string sizes via Number() (documented lenient path)', () => {
    const r = computeVenueMicroprice(0.4, 0.6, '500' as unknown as number, '700' as unknown as number);
    expect(r.usedFallbackMid).toBe(false);
    expect(r.depthUsd).toBe(1_200);
  });
});

describe('I4 composite fair-value gate & output bounds', () => {
  it('empty refs → null fair value with zeroed buffers', () => {
    expect(computeCompositeFairValue([], NOW)).toEqual({
      fairProbYes: null,
      maxBasisBufferBps: 0,
      weightedVelocityBpsPerMin: 0,
      totalSpreadPenaltyBps: 0,
    });
  });

  it('non-equivalent verdicts are excluded (fail-closed on equivalence gate)', () => {
    const r = computeCompositeFairValue([ref({}, { equivalent: false })], NOW);
    expect(r.fairProbYes).toBeNull();
    expect(r.maxBasisBufferBps).toBe(0);
  });

  it('fairProbYes is always null or finite within [0.01, 0.99] across a price grid', () => {
    for (let bid = 0.02; bid <= 0.98; bid += 0.08) {
      const r = computeCompositeFairValue(
        [ref({ yesBid: bid, yesAsk: Math.min(0.99, bid + 0.04) })],
        NOW,
      );
      expect(r.fairProbYes).not.toBeNull();
      expect(Number.isFinite(r.fairProbYes!)).toBe(true);
      expect(r.fairProbYes!).toBeGreaterThanOrEqual(0.01);
      expect(r.fairProbYes!).toBeLessThanOrEqual(0.99);
    }
  });

  it('clamps future quotes to age 0 (freshness) and decays stale quotes', () => {
    const fresh = computeCompositeFairValue([ref({ observedAtMs: NOW + 10_000 })], NOW);
    expect(fresh.fairProbYes).not.toBeNull();
    // A 10h-stale quote still contributes (exp decay), but a much fresher twin dominates it.
    const mixed = computeCompositeFairValue(
      [
        ref({ contractId: 'fresh', yesBid: 0.6, yesAsk: 0.8 }),
        ref({ contractId: 'stale', observedAtMs: NOW - 10 * 3_600_000, yesBid: 0.2, yesAsk: 0.4 }),
      ],
      NOW,
    );
    expect(mixed.fairProbYes!).toBeGreaterThan(0.6); // pulled toward the fresh venue
  });

  it('clamps reliability into [0.1, 1.0]: zero/negative → 0.1 floor; NaN → excluded (fail-closed)', () => {
    const zero = computeCompositeFairValue([ref({ reliability: 0 })], NOW);
    const neg = computeCompositeFairValue([ref({ reliability: -1 })], NOW);
    expect(zero.fairProbYes).not.toBeNull();
    expect(neg.fairProbYes).not.toBeNull();
    // NaN reliability → clamp(NaN, 0.1, 1) = NaN → weight NaN → excluded by the
    // !Number.isFinite(weight) guard → null fair value. Fail-closed.
    const nan = computeCompositeFairValue([ref({ reliability: NaN })], NOW);
    expect(nan.fairProbYes).toBeNull();
  });

  it('defaults non-finite velocity to 0 while keeping the quote eligible', () => {
    const r = computeCompositeFairValue([ref({ velocityBpsPerMin: NaN })], NOW);
    expect(r.fairProbYes).not.toBeNull();
    expect(r.weightedVelocityBpsPerMin).toBe(0);
  });

  it('takes the max basis buffer across equivalent refs (safety floor is per-market worst case)', () => {
    const r = computeCompositeFairValue(
      [ref({}, { basisBufferBps: 80 }), ref({ contractId: 'K2' }, { basisBufferBps: 250 })],
      NOW,
    );
    expect(r.maxBasisBufferBps).toBe(250);
  });
});

describe('I5 composite config & buffer hygiene (regression: NaN poisoning)', () => {
  it('NaN halfLifeMs falls back to the 30s default instead of nulling the fair value', () => {
    // Pre-fix: Math.max(5000, NaN) = NaN → every exp(-age/NaN) = NaN → weight NaN → null.
    const r = computeCompositeFairValue([ref()], NOW, { halfLifeMs: NaN });
    expect(r.fairProbYes).not.toBeNull();
    expect(r.fairProbYes).toBe(
      computeCompositeFairValue([ref()], NOW, { halfLifeMs: 30_000 }).fairProbYes,
    );
  });

  it('halfLifeMs below the 5s floor is raised to 5s (stale quotes decay faster)', () => {
    const clamped = computeCompositeFairValue([ref({ observedAtMs: NOW - 60_000 })], NOW, { halfLifeMs: 0 });
    const floor = computeCompositeFairValue([ref({ observedAtMs: NOW - 60_000 })], NOW, { halfLifeMs: 5_000 });
    expect(clamped.fairProbYes).toBe(floor.fairProbYes);
  });

  it('NaN basisBufferBps coerces to 0 instead of poisoning the running max (regression)', () => {
    // Pre-fix: Math.max(0, NaN) = NaN → maxBasisBufferBps null in JSON → downstream
    // totalBufferBps NaN → netMakerEdgeBps NaN → edge floor comparison silently false.
    const r = computeCompositeFairValue([ref({}, { basisBufferBps: NaN })], NOW);
    expect(r.fairProbYes).not.toBeNull();
    expect(r.maxBasisBufferBps).toBe(0);
    expect(Number.isFinite(r.maxBasisBufferBps)).toBe(true);
  });

  it('negative basisBufferBps floors at 0 (buffer is a non-negative safety margin)', () => {
    const r = computeCompositeFairValue([ref({}, { basisBufferBps: -50 })], NOW);
    expect(r.maxBasisBufferBps).toBe(0);
  });

  it('NaN nowMs excludes the quote fail-closed (age NaN → weight NaN)', () => {
    const r = computeCompositeFairValue([ref()], NaN);
    expect(r.fairProbYes).toBeNull();
  });
});

describe('I6 toxicity side symmetry & veto threshold hygiene', () => {
  it('NO side mirrors YES: obi & velocity sign-flip, tape trigger fires on opposite side', () => {
    const b = book({ yesObi4c: -0.5, tapeDominantSide: 'NO', tapeImbalance: 0.5 });
    const yes = computeMicrostructureToxicity(b, 'YES', -50);
    const no = computeMicrostructureToxicity(b, 'NO', -50);
    expect(yes.veto).toBe(true);
    expect(yes.toxicityScore).toBe(1);
    // On NO: obi flips to +0.5 (no adverse_obi), velocity flips to +50 (no ref_reversing),
    // tape dominant is NO == queried side (no adverse_tape).
    expect(no.reasons.some((r) => r.startsWith('adverse_obi'))).toBe(false);
    expect(no.reasons.some((r) => r.startsWith('ref_reversing'))).toBe(false);
    expect(no.reasons.some((r) => r.startsWith('adverse_tape'))).toBe(false);
  });

  it('toxicityScore is always finite in [0, 1] across a trigger grid', () => {
    for (const obi of [-0.9, -0.35, 0, 0.9]) {
      for (const vel of [-999, -40, 0, 999]) {
        const r = computeMicrostructureToxicity(book({ yesObi4c: obi }), 'YES', vel);
        expect(Number.isFinite(r.toxicityScore)).toBe(true);
        expect(r.toxicityScore).toBeGreaterThanOrEqual(0);
        expect(r.toxicityScore).toBeLessThanOrEqual(1);
        expect(r.veto).toBe(r.toxicityScore >= 0.65);
      }
    }
  });

  it('non-finite vetoThreshold falls back to 0.65 (regression: NaN disabled veto silently)', () => {
    // Pre-fix: score >= NaN is always false → veto never fired even at max toxicity.
    const r = computeMicrostructureToxicity(
      book({ yesObi4c: -0.9, tapeDominantSide: 'NO', tapeImbalance: 0.9 }),
      'YES',
      -999,
      { vetoThreshold: NaN },
    );
    expect(r.toxicityScore).toBe(1);
    expect(r.veto).toBe(true);
    const inf = computeMicrostructureToxicity(book(), 'YES', 0, { vetoThreshold: Infinity });
    expect(inf.veto).toBe(false); // Infinity threshold → default 0.65 → score 0.2 < 0.65
  });

  it('finite vetoThreshold = 0 is honored: every book vetoes (fail-closed direction locked)', () => {
    // Contract lock: a zero threshold means "veto always" — a future refactor must not
    // silently treat 0 as falsy-and-default. Use a tight/deep book so the score is 0.
    const r = computeMicrostructureToxicity(
      book({ yesBid: 0.4, yesAsk: 0.42, yesBidSizeUsd: 1_000, yesAskSizeUsd: 1_000, yesObi4c: 0, tapeDominantSide: null }),
      'YES',
      0,
      { vetoThreshold: 0 },
    );
    expect(r.toxicityScore).toBe(0);
    expect(r.veto).toBe(true);
  });

  it('NaN obi/velocity inputs coerce to 0 (no phantom adverse signals)', () => {
    const r = computeMicrostructureToxicity(
      book({ yesObi4c: NaN, tapeDominantSide: null, tapeImbalance: null }),
      'YES',
      NaN,
    );
    expect(r.reasons.some((x) => x.startsWith('adverse_obi'))).toBe(false);
    expect(r.reasons.some((x) => x.startsWith('ref_reversing'))).toBe(false);
    expect(r.reasons.some((x) => x.startsWith('adverse_tape'))).toBe(false);
  });
});

describe('I7 toxicity NaN/Infinity book hygiene (regression: trigger poisoning)', () => {
  it('NaN sizes coerce depth to 0 — thin-wide trigger fires fail-closed, never prints $NaN', () => {
    // Pre-fix: NaN depth → `depth < 400` false → trigger silently skipped on a NaN book.
    const r = computeMicrostructureToxicity(
      book({ yesBidSizeUsd: NaN, yesAskSizeUsd: NaN }),
      'YES',
      0,
    );
    expect(r.reasons.some((x) => x.startsWith('thin_wide_spread'))).toBe(true);
    expect(r.reasons.join(' ')).not.toContain('NaN');
  });

  it('negative sizes clamp depth at 0 — trigger fires, never prints negative depth', () => {
    const r = computeMicrostructureToxicity(
      book({ yesBidSizeUsd: -100, yesAskSizeUsd: -100 }),
      'YES',
      0,
    );
    expect(r.reasons.some((x) => x.startsWith('thin_wide_spread'))).toBe(true);
    expect(r.reasons.join(' ')).toContain('$0');
    expect(r.reasons.join(' ')).not.toContain('$-');
  });

  it('NaN spread coerces to 0 (no NaN in reasons, spread leg disabled); valid wide spread still fires', () => {
    // Non-finite spread → 0 disables the spread leg (0 > 0.04 false) — the invariant that
    // matters: no NaN leaks into reasons and the score stays finite. A valid wide spread on
    // the same corrupted-size book still fires thin-wide via depth 0 < 400.
    const nanSpread = computeMicrostructureToxicity(
      book({ yesBid: NaN, yesAsk: 0.46, yesBidSizeUsd: 10, yesAskSizeUsd: 10 }),
      'YES',
      0,
    );
    expect(nanSpread.reasons.join(' ')).not.toContain('NaN');
    expect(Number.isFinite(nanSpread.toxicityScore)).toBe(true);
    const wideSpread = computeMicrostructureToxicity(
      book({ yesBid: 0.4, yesAsk: 0.46, yesBidSizeUsd: NaN, yesAskSizeUsd: NaN }),
      'YES',
      0,
    );
    expect(wideSpread.reasons.some((x) => x.startsWith('thin_wide_spread'))).toBe(true);
  });
});

describe('I8 toxicity trigger boundary inclusivity', () => {
  it('adverse_obi fires at sideObi <= -0.35 (inclusive) but not above', () => {
    const at = computeMicrostructureToxicity(book({ yesObi4c: -0.35, tapeDominantSide: null }), 'YES', 0);
    const below = computeMicrostructureToxicity(book({ yesObi4c: -0.3499, tapeDominantSide: null }), 'YES', 0);
    expect(at.reasons.some((x) => x.startsWith('adverse_obi'))).toBe(true);
    expect(below.reasons.some((x) => x.startsWith('adverse_obi'))).toBe(false);
  });

  it('ref_reversing fires at sideRefVel <= -40 (inclusive) but not above', () => {
    const at = computeMicrostructureToxicity(book({ tapeDominantSide: null }), 'YES', -40);
    const below = computeMicrostructureToxicity(book({ tapeDominantSide: null }), 'YES', -39.9);
    expect(at.reasons.some((x) => x.startsWith('ref_reversing'))).toBe(true);
    expect(below.reasons.some((x) => x.startsWith('ref_reversing'))).toBe(false);
  });

  it('adverse_tape requires |imbalance| >= 0.3, dominant != queried side, and != NEUTRAL', () => {
    const atBoundary = computeMicrostructureToxicity(
      book({ yesObi4c: 0, tapeDominantSide: 'NO', tapeImbalance: 0.3 }),
      'YES',
      0,
    );
    expect(atBoundary.reasons.some((x) => x.startsWith('adverse_tape'))).toBe(true);
    // Same-side tape is favorable, not adverse.
    const sameSide = computeMicrostructureToxicity(
      book({ yesObi4c: 0, tapeDominantSide: 'YES', tapeImbalance: 0.9 }),
      'YES',
      0,
    );
    expect(sameSide.reasons.some((x) => x.startsWith('adverse_tape'))).toBe(false);
    // NEUTRAL never fires.
    const neutral = computeMicrostructureToxicity(
      book({ yesObi4c: 0, tapeDominantSide: 'NEUTRAL', tapeImbalance: 0.9 }),
      'YES',
      0,
    );
    expect(neutral.reasons.some((x) => x.startsWith('adverse_tape'))).toBe(false);
    // null imbalance coerces to 0 → below threshold.
    const nullImb = computeMicrostructureToxicity(
      book({ yesObi4c: 0, tapeDominantSide: 'NO', tapeImbalance: null }),
      'YES',
      0,
    );
    expect(nullImb.reasons.some((x) => x.startsWith('adverse_tape'))).toBe(false);
  });

  it('thin_wide_spread requires spread > 0.04 AND depth < 400 (both strict, exact boundaries probed)', () => {
    const wideThin = computeMicrostructureToxicity(book({ yesBid: 0.4, yesAsk: 0.45, yesBidSizeUsd: 100, yesAskSizeUsd: 100 }), 'YES', 0);
    expect(wideThin.reasons.some((x) => x.startsWith('thin_wide_spread'))).toBe(true);
    const wideDeep = computeMicrostructureToxicity(book({ yesBid: 0.4, yesAsk: 0.45, yesBidSizeUsd: 1_000, yesAskSizeUsd: 1_000 }), 'YES', 0);
    expect(wideDeep.reasons.some((x) => x.startsWith('thin_wide_spread'))).toBe(false);
    const tightThin = computeMicrostructureToxicity(book({ yesBid: 0.4, yesAsk: 0.43, yesBidSizeUsd: 10, yesAskSizeUsd: 10 }), 'YES', 0);
    expect(tightThin.reasons.some((x) => x.startsWith('thin_wide_spread'))).toBe(false);
    // Exact boundaries: spread == 0.04 does NOT fire (strict >); depth == 400 does NOT fire (strict <).
    const spreadAtBoundary = computeMicrostructureToxicity(book({ yesBid: 0.4, yesAsk: 0.44, yesBidSizeUsd: 100, yesAskSizeUsd: 100 }), 'YES', 0);
    expect(spreadAtBoundary.reasons.some((x) => x.startsWith('thin_wide_spread'))).toBe(false);
    const depthAtBoundary = computeMicrostructureToxicity(book({ yesBid: 0.4, yesAsk: 0.45, yesBidSizeUsd: 200, yesAskSizeUsd: 200 }), 'YES', 0);
    expect(depthAtBoundary.reasons.some((x) => x.startsWith('thin_wide_spread'))).toBe(false);
  });
});

describe('I9 determinism', () => {
  it('same input → deep-equal outputs (pure functions)', () => {
    const mp = computeVenueMicroprice(0.333333, 0.666666, 900, 1_100);
    expect(mp).toEqual(computeVenueMicroprice(0.333333, 0.666666, 900, 1_100));

    const refs = [ref({ contractId: 'A' }), ref({ contractId: 'B', observedAtMs: NOW - 5_000 })];
    expect(computeCompositeFairValue(refs, NOW)).toEqual(computeCompositeFairValue(refs, NOW));

    const tox = computeMicrostructureToxicity(book(), 'NO', 12.5);
    expect(tox).toEqual(computeMicrostructureToxicity(book(), 'NO', 12.5));
  });
});