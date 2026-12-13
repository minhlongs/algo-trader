import { describe, expect, it } from 'vitest';
import {
  assertSidePriceParity,
  detectInvertedExitAnomaly,
  SidePriceParityError,
} from '../poly-side-price-parity';

describe('poly-side-price-parity (P0-A: Shadow Weather YES/NO Price Parity)', () => {
  describe('assertSidePriceParity', () => {
    it('accepts valid YES pricing aligned with yesBestAsk', () => {
      const res = assertSidePriceParity({
        side: 'YES',
        entryPrice: 0.76,
        yesBestAsk: 0.76,
        noBestAsk: 0.24,
      });
      expect(res.ok).toBe(true);
      expect(res.expectedSideAsk).toBe(0.76);
      expect(res.delta).toBeCloseTo(0, 6);
    });

    it('accepts valid NO pricing aligned with noBestAsk', () => {
      const res = assertSidePriceParity({
        side: 'NO',
        entryPrice: 0.24,
        yesBestAsk: 0.76,
        noBestAsk: 0.24,
      });
      expect(res.ok).toBe(true);
      expect(res.expectedSideAsk).toBe(0.24);
      expect(res.delta).toBeCloseTo(0, 6);
    });

    it('rejects inverted NO-side entry (en=0.760 vs noBestAsk=0.240, sum~=1.00)', () => {
      try {
        assertSidePriceParity({
          side: 'NO',
          entryPrice: 0.76,
          yesBestAsk: 0.76,
          noBestAsk: 0.24,
        });
        expect.unreachable('Expected SidePriceParityError');
      } catch (err) {
        expect(err).toBeInstanceOf(SidePriceParityError);
        expect((err as SidePriceParityError).code).toBe('INVERTED_SIDE_PRICE');
      }
    });

    it('rejects inverted YES-side entry (en=0.238 vs yesBestAsk=0.760, sum~=1.00)', () => {
      try {
        assertSidePriceParity({
          side: 'YES',
          entryPrice: 0.238,
          yesBestAsk: 0.76,
          noBestAsk: 0.24,
        });
        expect.unreachable('Expected SidePriceParityError');
      } catch (err) {
        expect(err).toBeInstanceOf(SidePriceParityError);
        expect((err as SidePriceParityError).code).toBe('INVERTED_SIDE_PRICE');
      }
    });

    it('rejects non-inverted deviation exceeding tolerance', () => {
      try {
        assertSidePriceParity({
          side: 'YES',
          entryPrice: 0.65,
          yesBestAsk: 0.55,
          noBestAsk: 0.45,
          tolerance: 0.05,
        });
        expect.unreachable('Expected SidePriceParityError');
      } catch (err) {
        expect(err).toBeInstanceOf(SidePriceParityError);
        expect((err as SidePriceParityError).code).toBe('SIDE_PRICE_MISMATCH');
      }
    });
  });

  describe('detectInvertedExitAnomaly', () => {
    it('flags en=0.760 -> ex=0.238 with short hold and severe negative CLV', () => {
      const res = detectInvertedExitAnomaly({
        entryPrice: 0.76,
        exitPrice: 0.238,
        holdMs: 90_000,
        clvBps: -5220,
      });
      expect(res.isAnomaly).toBe(true);
      expect(res.priceSum).toBeCloseTo(0.998, 4);
      expect(res.reason).toContain('Inverted exit anomaly');
    });

    it('does not flag when holdMs >= 10 minutes', () => {
      const res = detectInvertedExitAnomaly({
        entryPrice: 0.76,
        exitPrice: 0.238,
        holdMs: 10 * 60_000,
        clvBps: -5220,
      });
      expect(res.isAnomaly).toBe(false);
      expect(res.reason).toBeNull();
    });

    it('does not flag when clvBps >= -2000 or entry + exit not near 1.00', () => {
      expect(
        detectInvertedExitAnomaly({
          entryPrice: 0.76,
          exitPrice: 0.238,
          holdMs: 60_000,
          clvBps: -1500,
        }).isAnomaly,
      ).toBe(false);

      expect(
        detectInvertedExitAnomaly({
          entryPrice: 0.76,
          exitPrice: 0.72,
          holdMs: 60_000,
          clvBps: -2500,
        }).isAnomaly,
      ).toBe(false);
    });
  });
});
