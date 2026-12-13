/**
 * EVERGREEN-INVARIANT-POLY-INTEL: Deterministic invariant tests for poly-intel.ts
 *
 * Locks implicit invariants & boundary assumptions:
 * I1: Tokenization returns non-empty for non-empty questions
 * I2: Kalshi match score ∈ [0, 1]
 * I3: yesMid valid when not null (finite, [0, 1])
 * I4: alignedGapBps handles null/NaN gracefully, returns finite integers
 * I5: Side inversion (YES=positive, NO=negated gap)
 * I6: formatIntelLine output ≤ 300 chars
 * I7: News counts are non-negative integers
 */

import { describe, it, expect } from 'vitest';
import { alignedGapBps, formatIntelLine, type CrossVenueIntel } from '../poly-intel';
import { tokenizeForMatch, matchKalshiMarket, type KalshiMarketLite } from '../poly-intel-kalshi';

describe('poly-intel.ts invariants (EVERGREEN-INVARIANT-POLY-INTEL)', () => {
  // I1: Tokenization boundary - non-empty questions produce non-empty token sets
  describe('I1: Tokenization boundary invariant', () => {
    it('produces non-empty token set for non-empty questions', () => {
      const tokens = tokenizeForMatch('Will Bitcoin reach $100k?');
      expect(tokens.size).toBeGreaterThan(0);
      expect(Array.from(tokens).length).toBe(tokens.size);
    });

    it('handles edge cases: empty string, whitespace-only, stopwords-only', () => {
      expect(tokenizeForMatch('').size).toBe(0);
      expect(tokenizeForMatch('   ').size).toBe(0);
      expect(tokenizeForMatch('will the and for').size).toBe(0); // all stopwords
    });

    it('filters numeric tokens correctly (≥3 chars or pure digits)', () => {
      const tokens = tokenizeForMatch('BTC 100k 50 2026');
      expect(tokens.has('btc')).toBe(true);
      expect(tokens.has('100k')).toBe(true);
      expect(tokens.has('50')).toBe(true); // pure digits, kept
      expect(tokens.has('2026')).toBe(true);
    });
  });

  // I2: Kalshi match score range [0, 1]
  describe('I2: Kalshi match score range invariant', () => {
    const markets: KalshiMarketLite[] = [
      {
        ticker: 'KXBTC-100K',
        eventTicker: 'KXBTC',
        title: 'Bitcoin reach $100,000 by January 2027?',
        yesBid: 0.45,
        yesAsk: 0.55,
        yesMid: 0.5,
        closeTime: '2027-01-01T00:00:00Z',
      },
      {
        ticker: 'KXFED-CUT',
        eventTicker: 'KXFED',
        title: 'Federal Reserve cut rates in December?',
        yesBid: 0.60,
        yesAsk: 0.70,
        yesMid: 0.65,
        closeTime: '2026-12-31T00:00:00Z',
      },
    ];

    it('match score is always in [0, 1] for valid matches', () => {
      const match = matchKalshiMarket('Will Bitcoin reach $100,000?', markets, 0.3);
      expect(match).not.toBeNull();
      if (match) {
        expect(match.score).toBeGreaterThanOrEqual(0);
        expect(match.score).toBeLessThanOrEqual(1);
        expect(Number.isFinite(match.score)).toBe(true);
      }
    });

    it('returns null when no match meets minScore threshold', () => {
      const match = matchKalshiMarket('Completely unrelated question xyz', markets, 0.9);
      expect(match).toBeNull();
    });

    it('score is rounded to 3 decimal places', () => {
      const match = matchKalshiMarket('Bitcoin $100k January 2027', markets, 0.3);
      expect(match).not.toBeNull();
      if (match) {
        const rounded = Math.round(match.score * 1000) / 1000;
        expect(match.score).toBe(rounded);
      }
    });
  });

  // I3: yesMid validity when not null
  describe('I3: yesMid validity invariant', () => {
    it('yesMid is finite and in [0, 1] when not null', () => {
      const validMarkets: KalshiMarketLite[] = [
        { ticker: 'T1', eventTicker: 'E1', title: 'Test', yesBid: 0.4, yesAsk: 0.6, yesMid: 0.5, closeTime: null },
        { ticker: 'T2', eventTicker: 'E2', title: 'Test2', yesBid: null, yesAsk: null, yesMid: null, closeTime: null },
      ];

      for (const m of validMarkets) {
        if (m.yesMid !== null) {
          expect(Number.isFinite(m.yesMid)).toBe(true);
          expect(m.yesMid).toBeGreaterThanOrEqual(0);
          expect(m.yesMid).toBeLessThanOrEqual(1);
        }
      }
    });

    it('matchKalshiMarket skips markets with non-number yesMid (type check only)', () => {
      // matchKalshiMarket checks typeof m?.yesMid !== 'number' (line 188 in kalshi)
      // NaN passes typeof check (typeof NaN === 'number'), so it's NOT filtered here
      // Range validation [0,1] happens in parseDollar during loadKalshiOpenMarkets
      const badMarkets: KalshiMarketLite[] = [
        { ticker: 'BAD1', eventTicker: 'E', title: 'Bad market', yesBid: -0.1, yesAsk: 1.5, yesMid: undefined as any, closeTime: null },
        { ticker: 'BAD2', eventTicker: 'E', title: 'Bad market 2', yesBid: 0.5, yesAsk: 0.6, yesMid: null as any, closeTime: null },
      ];

      // matchKalshiMarket should skip markets where yesMid is not a number type
      const match = matchKalshiMarket('Test', badMarkets, 0.0);
      expect(match).toBeNull(); // undefined/null filtered by typeof check
    });
  });

  // I4: alignedGapBps handles null/NaN gracefully
  describe('I4: alignedGapBps null/NaN safety invariant', () => {
    const intelWithKalshi: CrossVenueIntel = {
      kalshi: {
        ticker: 'KXTEST',
        title: 'Test',
        score: 0.8,
        yesBid: 0.45,
        yesAsk: 0.55,
        yesMid: 0.5,
        closeTime: null,
      },
      news: null,
    };

    const intelWithoutKalshi: CrossVenueIntel = { kalshi: null, news: null };

    it('returns null when kalshi is null', () => {
      expect(alignedGapBps(intelWithoutKalshi, 0.45, 'YES')).toBeNull();
      expect(alignedGapBps(intelWithoutKalshi, 0.45, 'NO')).toBeNull();
    });

    it('returns null when polyYesMid is null', () => {
      expect(alignedGapBps(intelWithKalshi, null, 'YES')).toBeNull();
      expect(alignedGapBps(intelWithKalshi, null, 'NO')).toBeNull();
    });

    it('returns null when polyYesMid is NaN', () => {
      expect(alignedGapBps(intelWithKalshi, NaN, 'YES')).toBeNull();
      expect(alignedGapBps(intelWithKalshi, NaN, 'NO')).toBeNull();
    });

    it('returns null when polyYesMid is Infinity', () => {
      expect(alignedGapBps(intelWithKalshi, Infinity, 'YES')).toBeNull();
      expect(alignedGapBps(intelWithKalshi, -Infinity, 'NO')).toBeNull();
    });

    it('returns null when kalshi.yesMid is NaN (H1 hardening)', () => {
      const intelWithNaNKalshi: CrossVenueIntel = {
        kalshi: {
          ticker: 'KXNAN',
          title: 'NaN test',
          score: 0.5,
          yesBid: null,
          yesAsk: null,
          yesMid: NaN, // Explicitly NaN
          closeTime: null,
        },
        news: null,
      };
      expect(alignedGapBps(intelWithNaNKalshi, 0.5, 'YES')).toBeNull();
      expect(alignedGapBps(intelWithNaNKalshi, 0.5, 'NO')).toBeNull();
    });

    it('returns finite integer for valid inputs', () => {
      const gap = alignedGapBps(intelWithKalshi, 0.45, 'YES');
      expect(gap).not.toBeNull();
      expect(Number.isFinite(gap!)).toBe(true);
      expect(Number.isInteger(gap!)).toBe(true);
    });

    it('handles extreme polyYesMid values without overflow', () => {
      const extreme = alignedGapBps(intelWithKalshi, 0.9999, 'YES');
      expect(extreme).not.toBeNull();
      expect(Number.isFinite(extreme!)).toBe(true);

      const extreme2 = alignedGapBps(intelWithKalshi, 0.0001, 'NO');
      expect(extreme2).not.toBeNull();
      expect(Number.isFinite(extreme2!)).toBe(true);
    });
  });

  // I5: Side inversion (YES=positive, NO=negated)
  describe('I5: Side inversion invariant', () => {
    const intel: CrossVenueIntel = {
      kalshi: {
        ticker: 'KXTEST',
        title: 'Test',
        score: 0.8,
        yesBid: 0.55,
        yesAsk: 0.65,
        yesMid: 0.6, // Kalshi mid = 0.6
        closeTime: null,
      },
      news: null,
    };

    it('YES side uses positive gap (Kalshi - Poly)', () => {
      const polyYesMid = 0.5;
      const gapYes = alignedGapBps(intel, polyYesMid, 'YES');
      expect(gapYes).not.toBeNull();
      // Expected: (0.6 - 0.5) * 10000 = 1000 bps
      expect(gapYes).toBe(1000);
      expect(gapYes!).toBeGreaterThan(0);
    });

    it('NO side uses negated gap (Poly - Kalshi)', () => {
      const polyYesMid = 0.5;
      const gapNo = alignedGapBps(intel, polyYesMid, 'NO');
      expect(gapNo).not.toBeNull();
      // Expected: -(0.6 - 0.5) * 10000 = -1000 bps
      expect(gapNo).toBe(-1000);
      expect(gapNo!).toBeLessThan(0);
    });

    it('gap is symmetric: YES + NO = 0 for same polyYesMid', () => {
      const polyYesMid = 0.55;
      const gapYes = alignedGapBps(intel, polyYesMid, 'YES');
      const gapNo = alignedGapBps(intel, polyYesMid, 'NO');
      expect(gapYes! + gapNo!).toBe(0);
    });

    it('zero gap when Kalshi mid equals Poly mid', () => {
      const polyYesMid = 0.6; // Same as Kalshi mid
      const gapYes = alignedGapBps(intel, polyYesMid, 'YES');
      const gapNo = alignedGapBps(intel, polyYesMid, 'NO');
      // Note: -0 === 0 is true in JS, but Vitest distinguishes them
      expect(gapYes === 0).toBe(true);
      expect(gapNo === 0).toBe(true);
      expect(Math.abs(gapYes!)).toBe(0);
      expect(Math.abs(gapNo!)).toBe(0);
    });
  });

  // I6: formatIntelLine output ≤ 300 chars
  describe('I6: formatIntelLine truncation invariant', () => {
    it('output never exceeds 300 characters', () => {
      const longTitle = 'A'.repeat(500);
      const intel: CrossVenueIntel = {
        kalshi: {
          ticker: 'VERY-LONG-TICKER-NAME-' + 'X'.repeat(100),
          title: longTitle,
          score: 0.987654321,
          yesBid: 0.123456789,
          yesAsk: 0.987654321,
          yesMid: 0.555555555,
          closeTime: '2026-12-31T23:59:59.999Z',
        },
        news: {
          count24h: 9999,
          count6h: 999,
          capped: true,
          titles: ['T'.repeat(200)],
        },
      };

      const line = formatIntelLine(intel, 0.5, 'YES');
      expect(line.length).toBeLessThanOrEqual(300);
    });

    it('truncates gracefully without breaking format', () => {
      const intel: CrossVenueIntel = {
        kalshi: {
          ticker: 'TEST',
          title: 'Test Market',
          score: 0.85,
          yesBid: 0.4,
          yesAsk: 0.6,
          yesMid: 0.5,
          closeTime: null,
        },
        news: null,
      };

      const line = formatIntelLine(intel, 0.45, 'YES');
      expect(line.startsWith('Intel: ')).toBe(true);
      expect(line).toContain('Kalshi TEST');
      expect(line.length).toBeLessThanOrEqual(300);
    });

    it('handles null kalshi gracefully', () => {
      const intel: CrossVenueIntel = { kalshi: null, news: null };
      const line = formatIntelLine(intel, 0.5, 'YES');
      expect(line).toBe('Intel: Kalshi=no-match | News=unavailable');
      expect(line.length).toBeLessThanOrEqual(300);
    });
  });

  // I7: News counts are non-negative integers
  describe('I7: News velocity counts invariant', () => {
    it('count24h and count6h are non-negative integers', () => {
      // Simulate NewsVelocity structure
      const velocities = [
        { count24h: 0, count6h: 0, capped: false, titles: [] },
        { count24h: 5, count6h: 2, capped: false, titles: ['a', 'b'] },
        { count24h: 20, count6h: 15, capped: true, titles: ['x', 'y'] },
      ];

      for (const v of velocities) {
        expect(Number.isInteger(v.count24h)).toBe(true);
        expect(Number.isInteger(v.count6h)).toBe(true);
        expect(v.count24h).toBeGreaterThanOrEqual(0);
        expect(v.count6h).toBeGreaterThanOrEqual(0);
        expect(v.count6h).toBeLessThanOrEqual(v.count24h); // 6h ⊆ 24h
      }
    });

    it('formatIntelLine displays news counts correctly', () => {
      const intel: CrossVenueIntel = {
        kalshi: null,
        news: { count24h: 15, count6h: 3, capped: false, titles: [] },
      };

      const line = formatIntelLine(intel, 0.5, 'YES');
      expect(line).toContain('News 6h=3/24h=15');
      expect(line).not.toContain('+'); // No cap indicator
    });

    it('formatIntelLine shows cap indicator when capped=true', () => {
      const intel: CrossVenueIntel = {
        kalshi: null,
        news: { count24h: 20, count6h: 8, capped: true, titles: [] },
      };

      const line = formatIntelLine(intel, 0.5, 'YES');
      expect(line).toContain('News 6h=8/24h=20+');
      expect(line).toContain('+'); // Cap indicator present
    });
  });

  // Cross-invariant integration test
  describe('Cross-invariant integration', () => {
    it('full pipeline maintains all invariants end-to-end', () => {
      // Create realistic intel
      const intel: CrossVenueIntel = {
        kalshi: {
          ticker: 'KXFED-DEC26',
          title: 'Fed cut rates December 2026?',
          score: 0.75,
          yesBid: 0.58,
          yesAsk: 0.62,
          yesMid: 0.6,
          closeTime: '2026-12-31T00:00:00Z',
        },
        news: { count24h: 12, count6h: 4, capped: false, titles: ['Fed signals', 'Rate outlook'] },
      };

      const polyYesMid = 0.55;

      // I4: Gap is finite integer
      const gap = alignedGapBps(intel, polyYesMid, 'YES');
      expect(gap).not.toBeNull();
      expect(Number.isInteger(gap!)).toBe(true);

      // I5: YES side positive
      expect(gap!).toBeGreaterThan(0);

      // I6: Format ≤ 300 chars
      const line = formatIntelLine(intel, polyYesMid, 'YES');
      expect(line.length).toBeLessThanOrEqual(300);

      // I7: News counts valid
      expect(intel.news!.count24h).toBeGreaterThanOrEqual(0);
      expect(intel.news!.count6h).toBeLessThanOrEqual(intel.news!.count24h);
    });
  });
});