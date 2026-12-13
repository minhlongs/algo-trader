/**
 * poly-desk-inspector.invariant.test.ts — Invariant & Property Tests for the
 * PolyKit Desk Inspector analysis core (poly-desk-inspector.ts).
 *
 * EVERGREEN-INVARIANT-POLY-DESK-INSPECTOR: hunt implicit invariants &
 * counterexamples beyond the happy-path coverage in poly-desk-inspector.test.ts.
 *
 * Locks down (code loci in poly-desk-inspector.ts):
 *  I1  Price-boundary invariant: computeBestBid / computeOrderbookVwap accept
 *      ONLY prices in the open interval (0,1). Boundary prices (0, 1), NaN,
 *      Infinity, negatives, and non-numeric strings are dropped — a 0 or 1
 *      price would make slippage/fee math divide by zero or emit a guaranteed
 *     -loss fill.
 *  I2  Size-hygiene invariant: negative/zero/NaN/Infinity sizes are dropped
 *      from both legs; a hostile level can never invert bestBid/bestAsk or
 *      inject negative notional into VWAP.
 *  I3  Non-finite targetUsd invariant (FIXED this wave): NaN/Infinity/negative
 *      targetUsd must NEVER leak into unfilledUsd/filledUsd. Before the fix,
 *      targetUsd=NaN produced unfilledUsd=NaN (Math.max(0, NaN) === NaN) and
 *      targetUsd=Infinity produced unfilledUsd=Infinity; both now collapse to
 *      the empty-book branch with unfilledUsd=0.
 *  I4  Non-finite minEdge invariant (FIXED this wave): NaN/negative minEdge
 *      must never produce a NaN or negative minRequiredWinProb. Before the
 *      fix, minEdge=-1 yielded minRequiredWinProb=-0.499 — a negative pWin
 *      hurdle that would green-light ANY price in the CLI packet printer.
 *      Hostile minEdge now clamps to 0 (hurdle = effective cost, never below).
 *  I5  Monotonic fill invariant: filledUsd + unfilledUsd === targetUsd (±0.05
 *      rounding), filledUsd never exceeds targetUsd, and every emitted
 *      monetary field is finite and >= 0.
 *  I6  VWAP envelope invariant: vwapPrice lies within [bestAsk, worst ask
 *      consumed] and slippageBps >= 0 (vwap never BELOW the touch — a negative
 *      slippage would signal a phantom rebate).
 *  I7  OBI4c range invariant: obi4c ∈ [-1, 1] for any bid/ask mix, including
 *      one-sided books (all-bid or all-ask depth).
 *  I8  MicroPrice envelope invariant: microPrice is the size-weighted mid of
 *      the top-of-book pair — it always lies between bestBid and bestAsk
 *      (inclusive) when both sides exist, and microLeadBps is finite.
 *  I9  Empty/absent book contract: null or missing bids/asks yield the
 *      PASSIVE_SNIPER_ONLY regime with null vwapPrice/bestAsk and zero fills —
 *      never a throw, never a TAKER_OK on an empty book.
 *  I10 Tape hygiene invariant: fetchMarketTapeSummary drops trades with
 *      non-finite/<=0 size or price outside (0,1); unknown side/outcome
 *      strings contribute ZERO notional to either side (no cross-side
 *      leakage); tapeImbalance ∈ [-1, 1]; lastTradeAgeSec is null on an empty
 *      tape and >= 0 otherwise (future timestamps clamp to 0, never negative).
 *  I11 inspectMarketLive contract: throws on missing CLOB meta and on
 *      non-binary (missing Yes/No token) markets; hoursToExpiry/velocityDays
 *      are null on unparseable endDateIso and velocityDays >= 0.25 floor
 *      otherwise; tape is null unless includeTape/tapeFetcher is set.
 *  I12 Determinism: identical inputs produce byte-identical summaries across
 *      repeated calls (no hidden Date.now()/randomness in the pure math).
 *
 * Zero network, zero paper-DB mutation, fully deterministic (fixed `now`).
 */
import { describe, expect, it } from 'vitest';
import {
  computeBestBid,
  computeOrderbookVwap,
  fetchMarketTapeSummary,
  inspectMarketLive,
} from '../poly-desk-inspector';
import type { RawBookLevel } from '../poly-desk-inspector-types';

/** Deterministic clock anchor (2026-12-13T00:00:00Z) — no Date.now() in tests. */
const NOW = Date.parse('2026-12-13T00:00:00Z');

/** A healthy two-sided book used as the baseline for envelope assertions. */
const HEALTHY_ASKS: RawBookLevel[] = [
  { price: '0.53', size: '100' },
  { price: '0.51', size: '200' },
];
const HEALTHY_BIDS: RawBookLevel[] = [
  { price: '0.49', size: '600' },
  { price: '0.47', size: '400' },
];

describe('poly-desk-inspector invariants', () => {
  describe('I1/I2 — price & size boundary hygiene', () => {
    it('drops boundary prices 0 and 1 from best bid (open interval only)', () => {
      expect(computeBestBid([{ price: '0', size: '100' }, { price: '1', size: '100' }])).toBeNull();
      expect(computeBestBid([{ price: '0.9999', size: '100' }])).toBeCloseTo(0.9999, 4);
      expect(computeBestBid([{ price: '0.0001', size: '100' }])).toBeCloseTo(0.0001, 4);
    });

    it('drops NaN/Infinity/negative/non-numeric-string prices and sizes', () => {
      const hostile: RawBookLevel[] = [
        { price: 'NaN', size: '100' },
        { price: 'Infinity', size: '100' },
        { price: '-0.5', size: '100' },
        { price: '0.5', size: '-100' },
        { price: '0.5', size: '0' },
        { price: '0.5', size: 'NaN' },
        { price: 'abc', size: '100' },
        { price: '0.42', size: '50' }, // the only valid level
      ];
      expect(computeBestBid(hostile)).toBeCloseTo(0.42, 4);
      const side = computeOrderbookVwap(hostile, 50, { rawBids: hostile });
      expect(side.bestAsk).toBeCloseTo(0.42, 4);
      expect(side.bestBid).toBeCloseTo(0.42, 4);
      expect(Number.isFinite(side.vwapPrice!)).toBe(true);
      expect(side.filledUsd).toBeGreaterThanOrEqual(0);
    });

    it('coerces numeric strings (CLOB shape) without leaking NaN', () => {
      const side = computeOrderbookVwap([{ price: '0.5', size: '1e3' }], 50, {
        rawBids: [{ price: 0.49, size: 100 }],
      });
      expect(side.bestAsk).toBeCloseTo(0.5, 4);
      expect(side.vwapPrice).toBeCloseTo(0.5, 4);
      expect(side.sufficientDepth).toBe(true);
    });
  });

  describe('I3 — non-finite targetUsd never leaks (FIXED)', () => {
    it.each([
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity],
      ['negative', -10],
      ['zero', 0],
    ])('targetUsd=%s collapses to empty-book branch with finite unfilledUsd=0', (_label, target) => {
      const side = computeOrderbookVwap(HEALTHY_ASKS, target as number, { rawBids: HEALTHY_BIDS });
      expect(Number.isFinite(side.unfilledUsd)).toBe(true);
      expect(side.unfilledUsd).toBe(0);
      expect(side.filledUsd).toBe(0);
      expect(side.vwapPrice).toBeNull();
      expect(side.executionRegime).toBe('PASSIVE_SNIPER_ONLY');
    });

    it('NaN targetUsd with an EMPTY book still yields finite unfilledUsd=0', () => {
      const side = computeOrderbookVwap([], NaN, { rawBids: HEALTHY_BIDS });
      expect(Number.isFinite(side.unfilledUsd)).toBe(true);
      expect(side.unfilledUsd).toBe(0);
      // bid depth still reported (obi signal survives even with no asks)
      expect(side.bidDepthWithin4cUsd).toBeGreaterThan(0);
      expect(side.obi4c).toBe(1);
    });
  });

  describe('I4 — non-finite minEdge never poisons minRequiredWinProb (FIXED)', () => {
    it.each([
      ['NaN', NaN],
      ['negative', -1],
      ['zero', 0],
    ])('minEdge=%s clamps hurdle to effective cost (never NaN, never negative)', (_label, minEdge) => {
      const side = computeOrderbookVwap(HEALTHY_ASKS, 50, { rawBids: HEALTHY_BIDS, minEdge: minEdge as number });
      expect(side.minRequiredWinProb).not.toBeNull();
      expect(Number.isFinite(side.minRequiredWinProb!)).toBe(true);
      expect(side.minRequiredWinProb!).toBeGreaterThanOrEqual(0);
      // clamped-to-zero edge => hurdle equals effective cost exactly
      expect(side.minRequiredWinProb!).toBeCloseTo(side.effectiveCostWithFee!, 4);
    });

    it('hostile minEdge=Infinity clamps to the conservative 0.995 ceiling, never NaN', () => {
      // Infinity edge sanitizes to 1 => hurdle = min(0.995, effCost + 1) = 0.995
      // (fail-safe: maximally conservative, matching pre-sanitizer cap behavior).
      const side = computeOrderbookVwap(HEALTHY_ASKS, 50, { rawBids: HEALTHY_BIDS, minEdge: Infinity });
      expect(Number.isFinite(side.minRequiredWinProb!)).toBe(true);
      expect(side.minRequiredWinProb).toBeCloseTo(0.995, 4);
    });

    it('valid minEdge still adds the full edge over effective cost', () => {
      const side = computeOrderbookVwap(HEALTHY_ASKS, 50, { rawBids: HEALTHY_BIDS, minEdge: 0.05 });
      expect(side.minRequiredWinProb!).toBeCloseTo(
        Math.min(0.995, side.effectiveCostWithFee! + 0.05),
        4,
      );
    });
  });

  describe('I5 — fill conservation & finiteness', () => {
    it('filledUsd + unfilledUsd === targetUsd within rounding on a thin book', () => {
      const side = computeOrderbookVwap([{ price: '0.40', size: '10' }], 50);
      expect(side.filledUsd + side.unfilledUsd).toBeCloseTo(50, 1);
      expect(side.filledUsd).toBeLessThanOrEqual(50);
      expect(side.sufficientDepth).toBe(false);
    });

    it('every monetary field is finite and >= 0 across a hostile level sweep', () => {
      const sweep: RawBookLevel[] = [
        { price: '0.05', size: '1' },
        { price: '0.5', size: '1e9' },
        { price: '0.95', size: '0.5' },
        { price: 'NaN', size: '10' },
        { price: '1', size: '10' },
      ];
      for (const target of [10, 25, 50, 1000]) {
        const side = computeOrderbookVwap(sweep, target, { rawBids: sweep });
        for (const field of [
          side.filledUsd,
          side.filledShares,
          side.unfilledUsd,
          side.depthWithin4cUsd,
          side.bidDepthWithin4cUsd,
          side.obi4c,
          side.microLeadBps,
          side.slippageBps,
          side.takerFeeRate,
        ] as number[]) {
          expect(Number.isFinite(field)).toBe(true);
          expect(field).toBeGreaterThanOrEqual(0);
        }
        if (side.vwapPrice !== null) expect(side.vwapPrice).toBeGreaterThan(0);
        if (side.effectiveCostWithFee !== null) {
          expect(side.effectiveCostWithFee).toBeLessThanOrEqual(0.999);
        }
      }
    });
  });

  describe('I6 — VWAP envelope & slippage sign', () => {
    it('vwap never sits below the best ask and slippageBps >= 0', () => {
      const side = computeOrderbookVwap(HEALTHY_ASKS, 50, { rawBids: HEALTHY_BIDS });
      expect(side.vwapPrice!).toBeGreaterThanOrEqual(side.bestAsk!);
      expect(side.slippageBps).toBeGreaterThanOrEqual(0);
    });

    it('deep single-level fill has zero slippage', () => {
      const side = computeOrderbookVwap([{ price: '0.60', size: '1000' }], 25);
      expect(side.vwapPrice).toBeCloseTo(0.6, 4);
      expect(side.slippageBps).toBe(0);
    });
  });

  describe('I7 — OBI4c range', () => {
    it('obi4c stays within [-1, 1] for one-sided and mixed books', () => {
      const allBid = computeOrderbookVwap([], 50, { rawBids: HEALTHY_BIDS });
      expect(allBid.obi4c).toBe(1); // no ask depth => full bid imbalance
      const allAsk = computeOrderbookVwap(HEALTHY_ASKS, 50, { rawBids: [] });
      expect(allAsk.obi4c).toBe(-1); // no bid depth => full ask imbalance
      // OBI weights depth by NOTIONAL (price*size), so equal share counts at
      // different prices are NOT notional-balanced: bids $490 vs asks $510.
      const balanced = computeOrderbookVwap(
        [{ price: '0.51', size: '1000' }],
        50,
        { rawBids: [{ price: '0.49', size: '1000' }] },
      );
      expect(balanced.obi4c).toBeCloseTo((490 - 510) / 1000, 3);
      expect(balanced.obi4c).toBeGreaterThanOrEqual(-1);
      expect(balanced.obi4c).toBeLessThanOrEqual(1);
    });
  });

  describe('I8 — microPrice envelope', () => {
    it('microPrice lies between bestBid and bestAsk for a crossed book', () => {
      // Crossed book (bestBid 0.60 > bestAsk 0.40): microPrice must stay inside
      // [0.40, 0.60] — the size-weighted mid can never escape the two touches.
      const crossed = computeOrderbookVwap([{ price: '0.40', size: '100' }], 50, {
        rawBids: [{ price: '0.60', size: '100' }],
      });
      expect(crossed.microPrice!).toBeGreaterThanOrEqual(Math.min(crossed.bestBid!, crossed.bestAsk!));
      expect(crossed.microPrice!).toBeLessThanOrEqual(Math.max(crossed.bestBid!, crossed.bestAsk!));
      expect(Number.isFinite(crossed.microLeadBps)).toBe(true);
    });

    it('microPrice is null when only one side of the book exists', () => {
      const askOnly = computeOrderbookVwap(HEALTHY_ASKS, 50, { rawBids: [] });
      expect(askOnly.microPrice).toBeNull();
      expect(askOnly.microLeadBps).toBe(0);
    });
  });

  describe('I9 — empty/absent book contract', () => {
    it('null book fetch result yields PASSIVE_SNIPER_ONLY with null fills, never throws', async () => {
      const report = await inspectMarketLive('0xinvariant', {
        now: NOW,
        sizeUsd: 25,
        clobMarketFetcher: async () => ({
          question: 'Will the Fed cut rates in January?',
          description: 'Resolves Yes if the FOMC announces a rate cut at the January 2027 meeting.',
          end_date_iso: '2027-01-29T00:00:00Z',
          tokens: [
            { token_id: 'tok-y', outcome: 'Yes' },
            { token_id: 'tok-n', outcome: 'No' },
          ],
        }),
        gammaDescriptionFetcher: async () => null,
        clobBookFetcher: async () => null, // both books unreachable
      });
      expect(report.yes.executionRegime).toBe('PASSIVE_SNIPER_ONLY');
      expect(report.yes.vwapPrice).toBeNull();
      expect(report.yes.bestAsk).toBeNull();
      expect(report.yes.filledUsd).toBe(0);
      expect(report.no.vwapPrice).toBeNull();
      expect(report.tape).toBeNull(); // includeTape not set
    });
  });

  describe('I10 — tape hygiene & cross-side leakage', () => {
    it('drops invalid trades and never leaks notional across sides', async () => {
      const summary = await fetchMarketTapeSummary('0xtape-inv', {
        now: NOW,
        tapeFetcher: async () => [
          { side: 'BUY', outcome: 'Yes', size: 100, price: 0.5, timestamp: NOW / 1000 }, // $50 YES-aggr
          { side: 'SELL', outcome: 'Yes', size: 50, price: 0.5, timestamp: NOW / 1000 }, // $25 NO-aggr
          { side: 'HOLD', outcome: 'Yes', size: 999, price: 0.5, timestamp: NOW / 1000 }, // unknown side => $0
          { side: 'BUY', outcome: 'MAYBE', size: 999, price: 0.5, timestamp: NOW / 1000 }, // unknown outcome => $0
          { side: 'BUY', outcome: 'Yes', size: -5, price: 0.5, timestamp: NOW / 1000 }, // negative size => dropped
          { side: 'BUY', outcome: 'Yes', size: 5, price: 1.5, timestamp: NOW / 1000 }, // price >= 1 => dropped
          { side: 'BUY', outcome: 'Yes', size: NaN, price: 0.5, timestamp: NOW / 1000 }, // NaN size => dropped
          { side: 'BUY', outcome: 'Yes', size: 10, price: 0.5, timestamp: 'not-a-ts' }, // bad ts => age-safe
        ],
      });
      // tradeCount counts price/size-valid trades REGARDLESS of side/outcome:
      // 2 valid + unknown-side + unknown-outcome + bad-ts = 5.
      expect(summary.tradeCount).toBe(5);
      expect(summary.yesAggressiveUsd).toBe(55); // $50 BUY-Yes + $5 bad-ts BUY-Yes
      expect(summary.noAggressiveUsd).toBe(25); // $25 SELL-Yes only — HOLD/MAYBE leaked nothing
      expect(summary.tapeImbalance).toBeGreaterThanOrEqual(-1);
      expect(summary.tapeImbalance).toBeLessThanOrEqual(1);
      // largestPrintUsd tracks max notional across ALL valid trades:
      // max($50, $25, $499.5 HOLD, $499.5 MAYBE, $5 bad-ts) = $499.5.
      expect(summary.largestPrintUsd).toBe(499.5);
      expect(summary.whalePrints500Count).toBe(0);
      expect(summary.lastTradeAgeSec).toBe(0);
    });

    it('empty tape yields neutral summary with null age', async () => {
      const summary = await fetchMarketTapeSummary('0xempty', {
        now: NOW,
        tapeFetcher: async () => [],
      });
      expect(summary.tradeCount).toBe(0);
      expect(summary.tapeImbalance).toBe(0);
      expect(summary.dominantSide).toBe('NEUTRAL');
      expect(summary.lastTradeAgeSec).toBeNull();
    });

    it('future timestamps clamp age to 0, never negative', async () => {
      const summary = await fetchMarketTapeSummary('0xfuture', {
        now: NOW,
        tapeFetcher: async () => [
          { side: 'BUY', outcome: 'Yes', size: 10, price: 0.5, timestamp: (NOW + 600_000) / 1000 },
        ],
      });
      expect(summary.lastTradeAgeSec).toBe(0);
    });

    it('whale prints count only notional >= $500 and largest print tracks max', async () => {
      const summary = await fetchMarketTapeSummary('0xwhale', {
        now: NOW,
        tapeFetcher: async () => [
          { side: 'BUY', outcome: 'Yes', size: 1000, price: 0.5, timestamp: NOW / 1000 }, // $500 whale
          { side: 'BUY', outcome: 'No', size: 999, price: 0.5, timestamp: NOW / 1000 }, // $499.5 not whale
        ],
      });
      expect(summary.whalePrints500Count).toBe(1);
      expect(summary.largestPrintUsd).toBe(500);
      expect(summary.dominantSide).toBe('NEUTRAL'); // $500 vs $499.5 => imbalance ~0.0005
    });
  });

  describe('I11 — inspectMarketLive contract', () => {
    const binaryMeta = {
      question: 'Will Bitcoin close above $200k in 2027?',
      description: 'Resolves Yes if the Binance BTCUSDT daily close exceeds $200,000 on December 31, 2027.',
      end_date_iso: '2027-12-31T23:59:59Z',
      tokens: [
        { token_id: 'tok-y', outcome: 'YES' },
        { token_id: 'tok-n', outcome: 'NO' },
      ],
    };

    it('throws when CLOB metadata is missing', async () => {
      await expect(
        inspectMarketLive('0xmissing', {
          now: NOW,
          clobMarketFetcher: async () => null,
          gammaDescriptionFetcher: async () => null,
          clobBookFetcher: async () => null,
        }),
      ).rejects.toThrow(/CLOB market not found/);
    });

    it('throws on a non-binary market (missing NO token)', async () => {
      await expect(
        inspectMarketLive('0xnonbinary', {
          now: NOW,
          clobMarketFetcher: async () => ({
            ...binaryMeta,
            tokens: [{ token_id: 'tok-y', outcome: 'Yes' }],
          }),
          gammaDescriptionFetcher: async () => null,
          clobBookFetcher: async () => null,
        }),
      ).rejects.toThrow(/not a standard Yes\/No binary market/);
    });

    it('unparseable endDateIso yields null hoursToExpiry/velocityDays, not NaN', async () => {
      const report = await inspectMarketLive('0xbadate', {
        now: NOW,
        clobMarketFetcher: async () => ({ ...binaryMeta, end_date_iso: 'not-a-date' }),
        gammaDescriptionFetcher: async () => null,
        clobBookFetcher: async () => null,
      });
      expect(report.hoursToExpiry).toBeNull();
      expect(report.velocityDays).toBeNull();
    });

    it('velocityDays respects the 0.25-day floor for imminent expiry', async () => {
      const report = await inspectMarketLive('0xsoon', {
        now: NOW,
        clobMarketFetcher: async () => ({
          ...binaryMeta,
          end_date_iso: new Date(NOW + 60_000).toISOString(), // 1 minute away
        }),
        gammaDescriptionFetcher: async () => null,
        clobBookFetcher: async () => null,
      });
      expect(report.velocityDays).toBe(0.25);
      expect(report.hoursToExpiry).toBeGreaterThanOrEqual(0);
    });

    it('tape stays null without includeTape and populates with tapeFetcher', async () => {
      const opts = {
        now: NOW,
        clobMarketFetcher: async () => binaryMeta,
        gammaDescriptionFetcher: async () => null,
        clobBookFetcher: async () => ({ bids: HEALTHY_BIDS, asks: HEALTHY_ASKS }),
      };
      const withoutTape = await inspectMarketLive('0xnopet', opts);
      expect(withoutTape.tape).toBeNull();
      const withTape = await inspectMarketLive('0xwithtape', {
        ...opts,
        includeTape: true,
        tapeFetcher: async () => [
          { side: 'BUY', outcome: 'Yes', size: 1200, price: 0.5, timestamp: NOW / 1000 },
        ],
      });
      expect(withTape.tape).not.toBeNull();
      expect(withTape.tape!.yesAggressiveUsd).toBe(600);
    });
  });

  describe('I12 — determinism', () => {
    it('repeated calls on identical input produce identical summaries', () => {
      const a = computeOrderbookVwap(HEALTHY_ASKS, 50, { rawBids: HEALTHY_BIDS, minEdge: 0.05 });
      const b = computeOrderbookVwap(HEALTHY_ASKS, 50, { rawBids: HEALTHY_BIDS, minEdge: 0.05 });
      expect(a).toEqual(b);
      expect(computeBestBid(HEALTHY_BIDS)).toBe(computeBestBid(HEALTHY_BIDS));
    });
  });
});
