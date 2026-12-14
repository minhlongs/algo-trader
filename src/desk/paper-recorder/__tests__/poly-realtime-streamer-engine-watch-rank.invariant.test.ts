/**
 * Invariant / property suite for the pure candidate-ranking helpers of the
 * PolyKit real-time streamer engine watch window
 * (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGINE-WATCH-RANK).
 *
 * `poly-realtime-streamer-engine-watch-rank.ts` holds the zero-LLM watch
 * window's candidate pipeline: catalyst scoring, actionability gating,
 * starvation-aware comparison, tier ranking and top-K picking. Its implicit
 * contracts:
 *
 *   I1   scoreTrackedCatalyst consumes ONLY headlines.length (+2 each) and
 *        volume24hr (log10 x 0.5); lastMid ?? 0.5 fallback never affects the
 *        score (oneDay/oneHourPriceChange absent on TrackedMarket input -> 0)
 *   I2   volume floor: Math.max(1, vol) -> vol <= 0 (incl. negative) scores 0,
 *        never -Infinity
 *   I3   NaN volume -> NaN score (?? does not catch NaN), but the comparator
 *        clamps non-finite scores to 0 -> compareTrackedCatalyst never NaN
 *   I4   Infinity volume -> Infinity score -> clamped to 0 downstream, so an
 *        "infinite volume" market ranks BELOW any finite-score market
 *   I5   score monotone non-decreasing in headline count and volume24hr
 *   I6   actionability gates: open trade first; skip blocks iff
 *        expiresAt > curNow (=== curNow -> actionable); fv blocks iff
 *        expires_at > curNow + 180_000 (=== boundary -> actionable);
 *        saturated theme blocked unless hasPrunedArm
 *   I7   asymmetric key normalization: fv lookup uses
 *        conditionId.trim().toLowerCase(), skip lookup uses the RAW id
 *   I8   compareTrackedCatalyst is antisymmetric and NaN-safe
 *   I9   starvation=true puts daily-resolving (24h..72h inclusive) first;
 *        null/unparseable endDateIso fails closed (not daily)
 *   I10  rankWatchMarkets tier order: triggered (trigger order) > uncapped
 *        theme > uncalibrated > catalyst; triggered beats non-triggered
 *        across ALL other tiers
 *   I11  rankWatchMarkets purity (input not mutated), V8 stable-sort ties,
 *        empty pool -> empty, duplicate trigger ids -> first occurrence wins
 *   I12  pickWatchCandidates: <= topK; triggered bypass the saturation cap;
 *        at most 1 capped-theme reserve when hasPrunedArm; fail-open fallback
 *        ranked.slice(0, topK) when nothing picked; topK = 0 -> empty. NOTE:
 *        negative topK is NOT guarded — the loop breaks immediately and the
 *        fallback slice(0, negative) returns the first n-|topK| ranked items
 *        (latent quirk; the live caller clamps topK to [1,5] in
 *        engine-watch.ts, so it is unreachable in production)
 *   I13  cross-module: triggered-first ranking + triggered-bypass picking
 *        => the first topK picks are all triggered when triggers exist
 *
 * Counterexamples probed:
 *   - NaN / +Infinity / negative / zero volume24hr
 *   - undefined headlines, null lastMid
 *   - skip / fair-value boundary equality (expiresAt === curNow,
 *     expires_at === curNow + 180_000)
 *   - case/whitespace variance in condition IDs (fv normalized, skip raw)
 *   - 23.99h / 24h / 72h / 72.01h expiry boundaries, null endDateIso
 *   - topK = 0 / negative / larger-than-pool, all-saturated pool
 *   - duplicate conditionIds in the trigger list
 */
import { describe, it, expect } from 'vitest';
import {
  compareTrackedCatalyst,
  isMarketActionableCandidate,
  pickWatchCandidates,
  rankWatchMarkets,
  scoreTrackedCatalyst,
} from '../poly-realtime-streamer-engine-watch-rank';
import type { TrackedMarket } from '../poly-realtime-streamer-types';
import type { FairValueRow } from '../sqlite-paper-store-types';
import type { PolySkipEntry } from '../poly-realtime-streamer-watch-types';
import type { NewsHeadline } from '../qwen-batch-runner-types';

const t0 = Date.UTC(2026, 11, 14, 12, 0, 0);

/** Properly typed NewsHeadline fixture (computeCatalystScore only reads `.length`). */
const mkHeadline = (title: string): NewsHeadline => ({
  title,
  pubDate: new Date(t0).toISOString(),
  source: 'test',
});

/** Minimal TrackedMarket factory — every field explicit so tests stay self-contained. */
const mkTm = (overrides: Partial<TrackedMarket> = {}): TrackedMarket => ({
  conditionId: '0xbase',
  question: 'Will BTC close above 100k?',
  description: 'Resolves per the official source at expiry.',
  endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
  yesTokenId: 'tok-y',
  noTokenId: 'tok-n',
  theme: 'crypto',
  volume24hr: 50_000,
  liquidity: 20_000,
  yesBestBid: 0.54,
  yesBestAsk: 0.56,
  noBestBid: 0.44,
  noBestAsk: 0.46,
  lastMid: 0.55,
  lastUpdateAt: t0,
  midHistory: [],
  barrierSpec: null,
  headlines: [],
  ...overrides,
});

/** Minimal FairValueRow factory (only expires_at / condition_id matter here). */
const mkFv = (overrides: Partial<FairValueRow> = {}): FairValueRow => ({
  condition_id: '0xbase',
  question: 'q',
  yes_token_id: 'tok-y',
  no_token_id: 'tok-n',
  fair_prob_yes: 0.5,
  confidence: 0.5,
  strategy_arm: 'catalyst-news-lag',
  theme: 'crypto',
  thesis: 'test',
  calibrated_mid: 0.5,
  updated_at: t0,
  expires_at: t0 + 600_000,
  ...overrides,
});

const noOpen = (): boolean => false;
const hasOpen = (): boolean => true;

describe('watch-rank invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGINE-WATCH-RANK)', () => {
  // ─── I1: catalyst score consumes only headlines + volume ──────────────────

  describe('I1: scoreTrackedCatalyst input surface', () => {
    it('score = headlines*2 + log10(max(1, volume24hr))*0.5 exactly', () => {
      const tm = mkTm({ volume24hr: 100_000, headlines: [mkHeadline('a')] });
      // 1 headline * 2 + log10(100_000) * 0.5 = 2 + 5 * 0.5 = 4.5
      expect(scoreTrackedCatalyst(tm)).toBeCloseTo(4.5, 10);
    });

    it('lastMid null falls back to 0.5 but NEVER changes the score', () => {
      const withMid = mkTm({ lastMid: 0.9 });
      const nullMid = mkTm({ lastMid: null });
      const undefinedMid = mkTm({ lastMid: undefined as unknown as null });
      expect(scoreTrackedCatalyst(withMid)).toBe(scoreTrackedCatalyst(nullMid));
      expect(scoreTrackedCatalyst(nullMid)).toBe(scoreTrackedCatalyst(undefinedMid));
    });

    it('price/book/liquidity/expiry fields do not affect the score (not consumed)', () => {
      const a = mkTm({ volume24hr: 10_000, yesBestBid: 0.9, yesBestAsk: 0.91, liquidity: 1 });
      const b = mkTm({ volume24hr: 10_000, yesBestBid: 0.01, yesBestAsk: null, liquidity: 999_999 });
      expect(scoreTrackedCatalyst(a)).toBe(scoreTrackedCatalyst(b));
    });

    it('undefined headlines array is tolerated (optional chaining -> 0 boost)', () => {
      const tm = mkTm({ volume24hr: 1_000, headlines: undefined as unknown as never[] });
      expect(Number.isFinite(scoreTrackedCatalyst(tm))).toBe(true);
      expect(scoreTrackedCatalyst(tm)).toBeCloseTo(Math.log10(1_000) * 0.5, 10);
    });
  });

  // ─── I2: volume floor — never -Infinity ────────────────────────────────────

  describe('I2: volume floor Math.max(1, vol)', () => {
    it('volume24hr = 0 scores the log10(1) floor (0 vol component)', () => {
      expect(scoreTrackedCatalyst(mkTm({ volume24hr: 0 }))).toBeCloseTo(0, 10);
    });

    it('negative volume24hr clamps to the same floor — never -Infinity or NaN', () => {
      const s = scoreTrackedCatalyst(mkTm({ volume24hr: -5_000 }));
      expect(Number.isFinite(s)).toBe(true);
      expect(s).toBeCloseTo(0, 10);
    });

    it('tiny positive volume (< 1) also floors at log10(1) = 0', () => {
      expect(scoreTrackedCatalyst(mkTm({ volume24hr: 0.5 }))).toBeCloseTo(0, 10);
    });
  });

  // ─── I3/I4: non-finite scores propagate then clamp downstream ─────────────

  describe('I3/I4: non-finite volume propagation + comparator clamp', () => {
    it('NaN volume -> NaN score (?? does not catch NaN)', () => {
      expect(Number.isNaN(scoreTrackedCatalyst(mkTm({ volume24hr: NaN })))).toBe(true);
    });

    it('Infinity volume -> +Infinity score', () => {
      expect(scoreTrackedCatalyst(mkTm({ volume24hr: Infinity }))).toBe(Infinity);
    });

    it('comparator clamps NaN scores to 0 — never returns NaN (V8 sort safety)', () => {
      const nanVol = mkTm({ conditionId: '0xn', volume24hr: NaN });
      const normal = mkTm({ conditionId: '0xok', volume24hr: 10_000 });
      const cmp = compareTrackedCatalyst(nanVol, normal, t0, false);
      expect(Number.isFinite(cmp)).toBe(true);
      // NaN clamps to 0 < normal score -> normal ranks first (cmp > 0)
      expect(cmp).toBeGreaterThan(0);
    });

    it('comparator clamps +Infinity scores to 0 — infinite volume ranks BELOW finite', () => {
      const infVol = mkTm({ conditionId: '0xi', volume24hr: Infinity });
      const finite = mkTm({ conditionId: '0xf', volume24hr: 10_000 });
      const cmp = compareTrackedCatalyst(infVol, finite, t0, false);
      expect(Number.isFinite(cmp)).toBe(true);
      // Infinity clamps to 0 < finite score -> finite ranks first
      expect(cmp).toBeGreaterThan(0);
    });

    it('NaN vs NaN comparator returns 0 (both clamp to 0) — still finite', () => {
      const a = mkTm({ conditionId: '0xn1', volume24hr: NaN });
      const b = mkTm({ conditionId: '0xn2', volume24hr: NaN });
      const cmp = compareTrackedCatalyst(a, b, t0, false);
      expect(Number.isFinite(cmp)).toBe(true);
      expect(cmp).toBe(0);
    });
  });

  // ─── I5: monotonicity ──────────────────────────────────────────────────────

  describe('I5: score monotone non-decreasing', () => {
    it('more headlines -> score never decreases (+2 per headline)', () => {
      const h = (n: number): NewsHeadline[] => Array.from({ length: n }, (_, i) => mkHeadline(`t${i}`));
      const s0 = scoreTrackedCatalyst(mkTm({ volume24hr: 10_000, headlines: h(0) }));
      const s1 = scoreTrackedCatalyst(mkTm({ volume24hr: 10_000, headlines: h(1) }));
      const s3 = scoreTrackedCatalyst(mkTm({ volume24hr: 10_000, headlines: h(3) }));
      expect(s1).toBeGreaterThan(s0);
      expect(s3 - s1).toBeCloseTo(4, 10); // 2 extra headlines * 2
    });

    it('higher volume -> score never decreases (log10 scale)', () => {
      const s1k = scoreTrackedCatalyst(mkTm({ volume24hr: 1_000 }));
      const s10k = scoreTrackedCatalyst(mkTm({ volume24hr: 10_000 }));
      const s100k = scoreTrackedCatalyst(mkTm({ volume24hr: 100_000 }));
      expect(s10k).toBeGreaterThan(s1k);
      expect(s100k).toBeGreaterThan(s10k);
      expect(s100k - s10k).toBeCloseTo(0.5, 10); // one log10 decade * 0.5
    });
  });
  // ─── I6: actionability gates + boundary equality ──────────────────────────

  describe('I6: isMarketActionableCandidate gates', () => {
    const emptyFv = new Map<string, FairValueRow>();

    it('clean market with no gates hit is actionable', () => {
      expect(isMarketActionableCandidate(mkTm(), t0, new Set(), false, {}, emptyFv, noOpen)).toBe(true);
    });

    it('open trade blocks regardless of other gate states (gate order is not observable via the boolean API)', () => {
      expect(
        isMarketActionableCandidate(mkTm(), t0, new Set(['crypto']), true, { '0xbase': { expiresAt: 0, reason: 'x' } as PolySkipEntry }, emptyFv, hasOpen),
      ).toBe(false);
    });

    it('skip blocks iff expiresAt > curNow — boundary expiresAt === curNow is actionable', () => {
      const tm = mkTm();
      const active: Record<string, PolySkipEntry> = { '0xbase': { expiresAt: t0 + 1, reason: 'skipped-low-edge' } };
      const exact: Record<string, PolySkipEntry> = { '0xbase': { expiresAt: t0, reason: 'skipped-low-edge' } };
      const expired: Record<string, PolySkipEntry> = { '0xbase': { expiresAt: t0 - 1, reason: 'skipped-low-edge' } };
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, active, emptyFv, noOpen)).toBe(false);
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, exact, emptyFv, noOpen)).toBe(true);
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, expired, emptyFv, noOpen)).toBe(true);
    });

    it('fair value blocks iff expires_at > curNow + 180_000 — boundary === is actionable', () => {
      const tm = mkTm();
      const fresh = new Map([[ '0xbase', mkFv({ expires_at: t0 + 180_001 })]]);
      const exact = new Map([['0xbase', mkFv({ expires_at: t0 + 180_000 })]]);
      const stale = new Map([['0xbase', mkFv({ expires_at: t0 + 179_999 })]]);
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, {}, fresh, noOpen)).toBe(false);
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, {}, exact, noOpen)).toBe(true);
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, {}, stale, noOpen)).toBe(true);
    });

    it('saturated theme blocks unless hasPrunedArm', () => {
      const tm = mkTm({ theme: 'us-fiscal' });
      expect(isMarketActionableCandidate(tm, t0, new Set(['us-fiscal']), false, {}, emptyFv, noOpen)).toBe(false);
      expect(isMarketActionableCandidate(tm, t0, new Set(['us-fiscal']), true, {}, emptyFv, noOpen)).toBe(true);
      // unrelated theme never saturates
      expect(isMarketActionableCandidate(tm, t0, new Set(['crypto']), false, {}, emptyFv, noOpen)).toBe(true);
    });

    it('NaN skip expiresAt fails open (NaN > curNow is false -> actionable)', () => {
      const skipMap: Record<string, PolySkipEntry> = { '0xbase': { expiresAt: NaN, reason: 'skipped-low-edge' } };
      expect(isMarketActionableCandidate(mkTm(), t0, new Set(), false, skipMap, emptyFv, noOpen)).toBe(true);
    });

    it('NaN fair-value expires_at fails open (stale -> actionable)', () => {
      const fvs = new Map([['0xbase', mkFv({ expires_at: NaN })]]);
      expect(isMarketActionableCandidate(mkTm(), t0, new Set(), false, {}, fvs, noOpen)).toBe(true);
    });
  });

  // ─── I7: asymmetric key normalization (fv normalized, skip raw) ───────────

  describe('I7: key normalization asymmetry', () => {
    const emptyFv = new Map<string, FairValueRow>();

    it('fv lookup normalizes: " 0xBASE " market blocked by fv under "0xbase"', () => {
      const tm = mkTm({ conditionId: ' 0xBASE ' });
      const fvs = new Map([['0xbase', mkFv({ expires_at: t0 + 600_000 })]]);
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, {}, fvs, noOpen)).toBe(false);
    });

    it('skip lookup is RAW: skip under normalized key does NOT block a cased market id', () => {
      const tm = mkTm({ conditionId: '0xBASE' });
      const skipMap: Record<string, PolySkipEntry> = { '0xbase': { expiresAt: t0 + 600_000, reason: 'skipped-low-edge' } };
      // raw lookup misses '0xBASE' -> actionable (documented asymmetry)
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, skipMap, emptyFv, noOpen)).toBe(true);
    });

    it('skip lookup matches the EXACT raw id', () => {
      const tm = mkTm({ conditionId: '0xBASE' });
      const skipMap: Record<string, PolySkipEntry> = { '0xBASE': { expiresAt: t0 + 600_000, reason: 'skipped-low-edge' } };
      expect(isMarketActionableCandidate(tm, t0, new Set(), false, skipMap, emptyFv, noOpen)).toBe(false);
    });
  });

  // ─── I8: comparator antisymmetry + NaN safety ─────────────────────────────

  describe('I8: compareTrackedCatalyst antisymmetry', () => {
    it('cmp(a,b) === -cmp(b,a) across finite-score pairs', () => {
      const pairs: Array<[TrackedMarket, TrackedMarket]> = [
        [mkTm({ conditionId: 'a', volume24hr: 10_000 }), mkTm({ conditionId: 'b', volume24hr: 90_000 })],
        [mkTm({ conditionId: 'a', volume24hr: 50_000 }), mkTm({ conditionId: 'b', volume24hr: 50_000 })],
        [mkTm({ conditionId: 'a', volume24hr: NaN }), mkTm({ conditionId: 'b', volume24hr: 1_000 })],
        [mkTm({ conditionId: 'a', volume24hr: Infinity }), mkTm({ conditionId: 'b', volume24hr: NaN })],
      ];
      for (const [a, b] of pairs) {
        for (const starvation of [false, true]) {
          const ab = compareTrackedCatalyst(a, b, t0, starvation);
          const ba = compareTrackedCatalyst(b, a, t0, starvation);
          expect(Number.isFinite(ab)).toBe(true);
          // `===` not `toBe`: equal-score pairs yield +0 vs -0, which Object.is
          // rejects but mathematical antisymmetry (0 === -0) accepts.
          expect(ab === -ba).toBe(true);
        }
      }
    });

    it('identical markets compare 0', () => {
      const a = mkTm({ conditionId: 'same', volume24hr: 12_345 });
      const b = mkTm({ conditionId: 'same', volume24hr: 12_345 });
      expect(compareTrackedCatalyst(a, b, t0, false)).toBe(0);
      expect(compareTrackedCatalyst(a, b, t0, true)).toBe(0);
    });
  });

  // ─── I9: starvation daily-resolving priority + band boundaries ────────────

  describe('I9: starvation-aware daily-resolving priority', () => {
    const daily = (hours: number) => new Date(t0 + hours * 3_600_000).toISOString();

    it('starvation=false: pure catalyst-score descending (high volume first)', () => {
      const lowVol = mkTm({ conditionId: 'low', volume24hr: 3_000, endDateIso: daily(30) });
      const highVol = mkTm({ conditionId: 'high', volume24hr: 300_000, endDateIso: daily(200) });
      // high-volume NON-daily still ranks first when starvation is off
      expect(compareTrackedCatalyst(highVol, lowVol, t0, false)).toBeLessThan(0);
    });

    it('starvation=true: daily-resolving outranks ANY higher-score non-daily', () => {
      const lowVolDaily = mkTm({ conditionId: 'd', volume24hr: 3_000, endDateIso: daily(30) });
      const highVolNonDaily = mkTm({ conditionId: 'n', volume24hr: 300_000, endDateIso: daily(200) });
      expect(compareTrackedCatalyst(lowVolDaily, highVolNonDaily, t0, true)).toBeLessThan(0);
      expect(compareTrackedCatalyst(highVolNonDaily, lowVolDaily, t0, true)).toBeGreaterThan(0);
    });

    it('daily band boundaries: 24h and 72h inclusive; 23.99h and 72.01h excluded', () => {
      // Reference: a definitely-daily (30h) LOW-volume market. The edge market
      // carries a HIGH volume so that when both sides are non-daily the score
      // tier puts the edge first (cmp < 0), while daily-first priority puts the
      // reference first (cmp > 0) — the sign cleanly encodes daily-ness.
      const dailyRef = mkTm({ conditionId: 'ref', volume24hr: 1_000, endDateIso: daily(30) });
      for (const [hours, isDaily] of [
        [23.99, false],
        [24, true],
        [48, true],
        [72, true],
        [72.01, false],
      ] as Array<[number, boolean]>) {
        const edge = mkTm({ conditionId: 'e', volume24hr: 900_000, endDateIso: daily(hours) });
        const cmp = compareTrackedCatalyst(dailyRef, edge, t0, true);
        if (isDaily) {
          // both daily -> score decides -> high-volume edge ranks first
          expect(cmp, `${hours}h should be daily`).toBeGreaterThan(0);
        } else {
          // edge non-daily -> daily reference ranks first regardless of score
          expect(cmp, `${hours}h should NOT be daily`).toBeLessThan(0);
        }
      }
    });

    it('null / unparseable endDateIso fails closed (not daily) under starvation', () => {
      const nullEnd = mkTm({ conditionId: 'null', volume24hr: 1_000, endDateIso: null });
      const junkEnd = mkTm({ conditionId: 'junk', volume24hr: 1_000, endDateIso: 'not-a-date' });
      const highVolNull = mkTm({ conditionId: 'hn', volume24hr: 900_000, endDateIso: null });
      // null-end low-volume vs null-end high-volume: same daily-ness -> score decides
      expect(compareTrackedCatalyst(nullEnd, highVolNull, t0, true)).toBeGreaterThan(0);
      // junk vs null: both non-daily -> score tie (equal volume) -> 0
      expect(compareTrackedCatalyst(junkEnd, nullEnd, t0, true)).toBe(0);
      // junk vs daily: daily first
      const dailyM = mkTm({ conditionId: 'd', volume24hr: 1_000, endDateIso: daily(30) });
      expect(compareTrackedCatalyst(junkEnd, dailyM, t0, true)).toBeGreaterThan(0);
    });

    it('within same daily-ness, starvation=true still orders by score descending', () => {
      const lowDaily = mkTm({ conditionId: 'dl', volume24hr: 3_000, endDateIso: daily(30) });
      const highDaily = mkTm({ conditionId: 'dh', volume24hr: 300_000, endDateIso: daily(50) });
      expect(compareTrackedCatalyst(lowDaily, highDaily, t0, true)).toBeGreaterThan(0);
      expect(compareTrackedCatalyst(highDaily, lowDaily, t0, true)).toBeLessThan(0);
    });
  });
  // ─── I10: rankWatchMarkets tier order ──────────────────────────────────────

  describe('I10: rankWatchMarkets tier order', () => {
    const emptyFv = new Map<string, FairValueRow>();
    // NOTE: several rankWatchMarkets calls below omit the trailing `now` arg,
    // relying on the default `Date.now()`. That is safe ONLY because these
    // tests run with starvation=false (the default), which leaves `now`
    // unused in the comparator path. Any test flipping starvation=true MUST
    // pass an explicit fixed `now` (t0) — otherwise isDailyResolvingMarket
    // would evaluate the 24h..72h band against wall-clock time and the test
    // would rot.

    it('triggered markets come first, in trigger-list order', () => {
      const a = mkTm({ conditionId: 'a' });
      const b = mkTm({ conditionId: 'b' });
      const c = mkTm({ conditionId: 'c' });
      const ranked = rankWatchMarkets([a, b, c], ['c', 'a'], new Set(), emptyFv);
      expect(ranked.map((m) => m.conditionId)).toEqual(['c', 'a', 'b']);
    });

    it('triggered beats non-triggered even when non-triggered is uncapped + uncalibrated + higher score', () => {
      // 'trig' is saturated + calibrated + low volume; 'plain' is uncapped + uncalibrated + high volume
      const trig = mkTm({ conditionId: 'trig', theme: 'sat', volume24hr: 1_000 });
      const plain = mkTm({ conditionId: 'plain', theme: 'fresh', volume24hr: 900_000 });
      const fvs = new Map([['trig', mkFv({ condition_id: 'trig', expires_at: t0 + 600_000 })]]);
      const ranked = rankWatchMarkets([plain, trig], ['trig'], new Set(['sat']), fvs);
      expect(ranked[0].conditionId).toBe('trig');
      expect(ranked[1].conditionId).toBe('plain');
    });

    it('uncapped theme tier beats calibrated + higher-score capped theme', () => {
      const capped = mkTm({ conditionId: 'capped', theme: 'sat', volume24hr: 900_000 });
      const uncapped = mkTm({ conditionId: 'uncapped', theme: 'fresh', volume24hr: 1_000 });
      // both calibrated (fv present) so the uncalibrated tier does not decide
      const fvs = new Map([
        ['capped', mkFv({ condition_id: 'capped', expires_at: t0 + 600_000 })],
        ['uncapped', mkFv({ condition_id: 'uncapped', expires_at: t0 + 600_000 })],
      ]);
      const ranked = rankWatchMarkets([capped, uncapped], [], new Set(['sat']), fvs);
      expect(ranked[0].conditionId).toBe('uncapped');
    });

    it('uncalibrated beats calibrated within the same cap tier', () => {
      const cal = mkTm({ conditionId: 'cal', theme: 'fresh', volume24hr: 900_000 });
      const uncal = mkTm({ conditionId: 'uncal', theme: 'fresh', volume24hr: 1_000 });
      const fvs = new Map([['cal', mkFv({ condition_id: 'cal', expires_at: t0 + 600_000 })]]);
      const ranked = rankWatchMarkets([cal, uncal], [], new Set(), fvs);
      expect(ranked[0].conditionId).toBe('uncal');
    });

    it('final tier: catalyst score descending (starvation off)', () => {
      const lo = mkTm({ conditionId: 'lo', theme: 'fresh', volume24hr: 1_000 });
      const hi = mkTm({ conditionId: 'hi', theme: 'fresh', volume24hr: 900_000 });
      const ranked = rankWatchMarkets([lo, hi], [], new Set(), emptyFv, false, t0);
      expect(ranked.map((m) => m.conditionId)).toEqual(['hi', 'lo']);
    });

    it('final tier honours starvation daily-resolving priority', () => {
      const dailyLow = mkTm({
        conditionId: 'dl',
        theme: 'fresh',
        volume24hr: 1_000,
        endDateIso: new Date(t0 + 30 * 3_600_000).toISOString(),
      });
      const nonDailyHigh = mkTm({
        conditionId: 'nd',
        theme: 'fresh',
        volume24hr: 900_000,
        endDateIso: new Date(t0 + 200 * 3_600_000).toISOString(),
      });
      const ranked = rankWatchMarkets([nonDailyHigh, dailyLow], [], new Set(), emptyFv, true, t0);
      expect(ranked[0].conditionId).toBe('dl');
    });

    it('fv tier lookup normalizes conditionId (trim + lowercase)', () => {
      const tm = mkTm({ conditionId: ' 0xBASE ', theme: 'fresh' });
      const other = mkTm({ conditionId: 'other', theme: 'fresh', volume24hr: 1_000 });
      // fv stored under normalized key marks ' 0xBASE ' as calibrated
      const fvs = new Map([['0xbase', mkFv({ condition_id: '0xbase', expires_at: t0 + 600_000 })]]);
      const ranked = rankWatchMarkets([tm, other], [], new Set(), fvs);
      // calibrated ' 0xBASE ' (even with huge volume) ranks BELOW uncalibrated 'other'
      expect(ranked[0].conditionId).toBe('other');
      expect(ranked[1].conditionId).toBe(' 0xBASE ');
    });
  });

  // ─── I11: purity, stability, degenerate inputs ─────────────────────────────

  describe('I11: rankWatchMarkets purity + degenerate inputs', () => {
    const emptyFv = new Map<string, FairValueRow>();

    it('does not mutate the input array', () => {
      const a = mkTm({ conditionId: 'a' });
      const b = mkTm({ conditionId: 'b' });
      const input = [a, b];
      const ranked = rankWatchMarkets(input, ['b'], new Set(), emptyFv);
      expect(input.map((m) => m.conditionId)).toEqual(['a', 'b']);
      expect(ranked).not.toBe(input);
      expect(ranked.map((m) => m.conditionId)).toEqual(['b', 'a']);
    });

    it('empty pool -> empty result', () => {
      expect(rankWatchMarkets([], ['x'], new Set(), emptyFv)).toEqual([]);
    });

    it('ties across all tiers preserve input order (V8 stable sort)', () => {
      const a = mkTm({ conditionId: 'a', theme: 'fresh', volume24hr: 5_000 });
      const b = mkTm({ conditionId: 'b', theme: 'fresh', volume24hr: 5_000 });
      const c = mkTm({ conditionId: 'c', theme: 'fresh', volume24hr: 5_000 });
      const ranked = rankWatchMarkets([c, b, a], [], new Set(), emptyFv, false, t0);
      expect(ranked.map((m) => m.conditionId)).toEqual(['c', 'b', 'a']);
    });

    it('duplicate conditionId in trigger list -> FIRST occurrence wins', () => {
      const a = mkTm({ conditionId: 'a' });
      const b = mkTm({ conditionId: 'b' });
      // indexOf('b') = 0 < indexOf('a') = 1 -> 'b' ranks first despite the
      // duplicate 'b' at index 2 (first-occurrence semantics of indexOf).
      const ranked = rankWatchMarkets([a, b], ['b', 'a', 'b'], new Set(), emptyFv);
      expect(ranked.map((m) => m.conditionId)).toEqual(['b', 'a']);
    });

    it('trigger id not present in the pool is ignored', () => {
      const a = mkTm({ conditionId: 'a' });
      const ranked = rankWatchMarkets([a], ['ghost'], new Set(), emptyFv);
      expect(ranked.map((m) => m.conditionId)).toEqual(['a']);
    });

    it('NaN-volume markets never crash the sort and land deterministically (clamped 0)', () => {
      const nan = mkTm({ conditionId: 'nan', theme: 'fresh', volume24hr: NaN });
      const ok = mkTm({ conditionId: 'ok', theme: 'fresh', volume24hr: 50_000 });
      const ranked = rankWatchMarkets([nan, ok], [], new Set(), emptyFv, false, t0);
      expect(ranked.map((m) => m.conditionId)).toEqual(['ok', 'nan']);
    });
  });

  // ─── I12: pickWatchCandidates cap + reserve + fallback ─────────────────────

  describe('I12: pickWatchCandidates cap, reserve and fallback', () => {
    it('picks at most topK, preserving ranked order', () => {
      const pool = Array.from({ length: 6 }, (_, i) => mkTm({ conditionId: `m${i}`, theme: 'fresh' }));
      const picked = pickWatchCandidates(pool, new Set(), new Set(), false, 3);
      expect(picked).toHaveLength(3);
      expect(picked.map((m) => m.conditionId)).toEqual(['m0', 'm1', 'm2']);
    });

    it('topK = 0 -> empty (loop breaks immediately, fallback slice(0,0) = [])', () => {
      const pool = [mkTm({ conditionId: 'a' })];
      expect(pickWatchCandidates(pool, new Set(), new Set(), false, 0)).toEqual([]);
    });

    it('negative topK: 1-element pool -> empty; larger pool -> slice(0, negative) fallback returns first n-|topK| items (latent quirk, unreachable in production — caller clamps topK >= 1)', () => {
      const one = [mkTm({ conditionId: 'a' })];
      expect(pickWatchCandidates(one, new Set(), new Set(), false, -3)).toEqual([]);
      const pool = Array.from({ length: 5 }, (_, i) => mkTm({ conditionId: `m${i}`, theme: 'fresh' }));
      // slice(0, -3) on a 5-element array returns the FIRST 2 — documents the
      // actual fallback behavior instead of papering over it with a 1-element pool.
      const picked = pickWatchCandidates(pool, new Set(), new Set(), false, -3);
      expect(picked.map((m) => m.conditionId)).toEqual(['m0', 'm1']);
    });

    it('empty ranked -> empty', () => {
      expect(pickWatchCandidates([], new Set(), new Set(), false, 3)).toEqual([]);
    });

    it('topK larger than pool -> all eligible picked', () => {
      const pool = [mkTm({ conditionId: 'a', theme: 'fresh' }), mkTm({ conditionId: 'b', theme: 'fresh' })];
      const picked = pickWatchCandidates(pool, new Set(), new Set(), false, 10);
      expect(picked).toHaveLength(2);
    });

    it('triggered markets bypass the saturation cap (non-triggered saturated still skipped)', () => {
      const trig = mkTm({ conditionId: 'trig', theme: 'sat' });
      const plain = mkTm({ conditionId: 'plain', theme: 'sat' });
      const picked = pickWatchCandidates([trig, plain], new Set(['trig']), new Set(['sat']), false, 2);
      // trig bypasses the cap; plain (non-triggered + saturated, no pruned arm) is skipped
      expect(picked.map((m) => m.conditionId)).toEqual(['trig']);
    });

    it('non-triggered saturated: ALL skipped when hasPrunedArm = false', () => {
      const a = mkTm({ conditionId: 'a', theme: 'sat' });
      const b = mkTm({ conditionId: 'b', theme: 'sat' });
      const picked = pickWatchCandidates([a, b], new Set(), new Set(['sat']), false, 5);
      // nothing eligible -> fail-open fallback surfaces top-K ranked anyway
      expect(picked.map((m) => m.conditionId)).toEqual(['a', 'b']);
    });

    it('hasPrunedArm reserves AT MOST ONE capped-theme candidate', () => {
      const a = mkTm({ conditionId: 'a', theme: 'sat' });
      const b = mkTm({ conditionId: 'b', theme: 'sat' });
      const c = mkTm({ conditionId: 'c', theme: 'sat' });
      const picked = pickWatchCandidates([a, b, c], new Set(), new Set(['sat']), true, 3);
      expect(picked.map((m) => m.conditionId)).toEqual(['a']);
    });

    it('fail-open fallback: all-saturated no-pruned-arm pool still surfaces top-K', () => {
      const pool = Array.from({ length: 4 }, (_, i) => mkTm({ conditionId: `s${i}`, theme: 'sat' }));
      const picked = pickWatchCandidates(pool, new Set(), new Set(['sat']), false, 2);
      expect(picked.map((m) => m.conditionId)).toEqual(['s0', 's1']);
    });

    it('mixed pool: eligible first, capped reserve only when pruned arm exists', () => {
      const fresh = mkTm({ conditionId: 'fresh', theme: 'fresh' });
      const sat1 = mkTm({ conditionId: 'sat1', theme: 'sat' });
      const sat2 = mkTm({ conditionId: 'sat2', theme: 'sat' });
      // no pruned arm: only the fresh one is eligible, fallback NOT triggered (picked non-empty)
      const noPrune = pickWatchCandidates([fresh, sat1, sat2], new Set(), new Set(['sat']), false, 3);
      expect(noPrune.map((m) => m.conditionId)).toEqual(['fresh']);
      // pruned arm: fresh + exactly one capped reserve
      const pruned = pickWatchCandidates([fresh, sat1, sat2], new Set(), new Set(['sat']), true, 3);
      expect(pruned.map((m) => m.conditionId)).toEqual(['fresh', 'sat1']);
    });
  });

  // ─── I13: cross-module rank -> pick consistency ────────────────────────────

  describe('I13: rankWatchMarkets -> pickWatchCandidates consistency', () => {
    const emptyFv = new Map<string, FairValueRow>();

    it('when triggers exist, the first topK picks are exactly the triggered markets in trigger order', () => {
      const t1 = mkTm({ conditionId: 't1', theme: 'sat', volume24hr: 1_000 });
      const t2 = mkTm({ conditionId: 't2', theme: 'sat', volume24hr: 2_000 });
      const plain = mkTm({ conditionId: 'plain', theme: 'fresh', volume24hr: 900_000 });
      const ranked = rankWatchMarkets([plain, t1, t2], ['t2', 't1'], new Set(['sat']), emptyFv, false, t0);
      const picked = pickWatchCandidates(ranked, new Set(['t1', 't2']), new Set(['sat']), false, 2);
      expect(picked.map((m) => m.conditionId)).toEqual(['t2', 't1']);
    });

    it('starvation mode does not change trigger-first ordering', () => {
      const trig = mkTm({
        conditionId: 'trig',
        theme: 'fresh',
        volume24hr: 1_000,
        endDateIso: new Date(t0 + 200 * 3_600_000).toISOString(),
      });
      const daily = mkTm({
        conditionId: 'daily',
        theme: 'fresh',
        volume24hr: 900_000,
        endDateIso: new Date(t0 + 30 * 3_600_000).toISOString(),
      });
      const ranked = rankWatchMarkets([daily, trig], ['trig'], new Set(), emptyFv, true, t0);
      expect(ranked[0].conditionId).toBe('trig');
      const picked = pickWatchCandidates(ranked, new Set(['trig']), new Set(), false, 1);
      expect(picked.map((m) => m.conditionId)).toEqual(['trig']);
    });
  });
});