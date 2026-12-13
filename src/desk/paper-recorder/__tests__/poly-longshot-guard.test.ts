import { describe, expect, it } from 'vitest';
import {
  evaluateLongshotCalibrationGuard,
  MAX_ENTRY_VS_MID_BPS,
} from '../poly-longshot-guard';

describe('poly-longshot-guard (P0-A: NO-side mirror, entry-vs-mid cap, <0.25 Taker block)', () => {
  describe('NO-side favorite-longshot mirror (commit 415b1eb6)', () => {
    it('classifies NO < 0.15 as EXTREME_LONGSHOT_NO with 500bps haircut and blocks TAKER', () => {
      const res = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.05,
        rawNetEdge: 0.1,
        executionStyle: 'TAKER',
      });
      expect(res.band).toBe('EXTREME_LONGSHOT_NO');
      expect(res.haircutBps).toBe(500);
      expect(res.adjustedNetEdge).toBe(0.05);
      expect(res.action).toBe('BLOCK_TAKER_LONGSHOT');
      expect(res.allowTaker).toBe(false);
    });

    it('classifies NO in [0.15, 0.25) as RETAIL_LONGSHOT_NO with 300bps haircut and routes TAKER to PASSIVE_MAKER_ONLY', () => {
      const res = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.2,
        rawNetEdge: 0.09,
        executionStyle: 'TAKER',
      });
      expect(res.band).toBe('RETAIL_LONGSHOT_NO');
      expect(res.haircutBps).toBe(300);
      expect(res.adjustedNetEdge).toBe(0.06);
      expect(res.action).toBe('PASSIVE_MAKER_ONLY');
      expect(res.allowTaker).toBe(false);
    });

    it('keeps NO favorites (>= 0.70) uncalibrated with 0bps haircut and allowTaker=true', () => {
      const res = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.85,
        rawNetEdge: 0.05,
        executionStyle: 'TAKER',
      });
      expect(res.band).toBe('FAVORITE_NO_CALIBRATED');
      expect(res.haircutBps).toBe(0);
      expect(res.action).toBe('ALLOW');
      expect(res.allowTaker).toBe(true);
    });
  });

  describe('entry-vs-mid execution cost cap (commit a054dea9)', () => {
    it('exports MAX_ENTRY_VS_MID_BPS = 350', () => {
      expect(MAX_ENTRY_VS_MID_BPS).toBe(350);
    });

    it('rejects wide-spread sweep 1000bps above mid fail-closed', () => {
      const res = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.6,
        referenceMid: 0.5,
        rawNetEdge: 0.15,
        executionStyle: 'TAKER',
      });
      expect(res.band).toBe('MID_RANGE');
      expect(res.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(res.allowTaker).toBe(false);
      expect(res.reason).toContain('1000bps');
    });

    it('allows 350bps above mid and rejects 351bps above mid', () => {
      const allowed = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.535,
        referenceMid: 0.5,
        rawNetEdge: 0.08,
        executionStyle: 'TAKER',
      });
      expect(allowed.action).toBe('ALLOW');
      expect(allowed.allowTaker).toBe(true);

      const blocked = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.5351,
        referenceMid: 0.5,
        rawNetEdge: 0.08,
        executionStyle: 'TAKER',
      });
      expect(blocked.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(blocked.allowTaker).toBe(false);
    });

    it('enforces entry-vs-mid cap on NO side and does not bypass for primary-source oracle', () => {
      const noWide = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.6,
        referenceMid: 0.5,
        rawNetEdge: 0.15,
        executionStyle: 'TAKER',
        hasPrimarySourceOracle: true,
      });
      expect(noWide.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(noWide.allowTaker).toBe(false);
    });

    it('throws RangeError when referenceMid is outside (0, 1)', () => {
      expect(() =>
        evaluateLongshotCalibrationGuard({
          side: 'YES',
          entryPrice: 0.5,
          referenceMid: 0,
          rawNetEdge: 0.05,
        }),
      ).toThrow(RangeError);
      expect(() =>
        evaluateLongshotCalibrationGuard({
          side: 'YES',
          entryPrice: 0.5,
          referenceMid: 1,
          rawNetEdge: 0.05,
        }),
      ).toThrow(RangeError);
    });
  });

  describe('P0-A hard < 0.25 Taker block on BOTH YES and NO', () => {
    it('sets allowTaker=false for YES and NO entries < 0.25 even with high adjusted edge or oracle', () => {
      for (const side of ['YES', 'NO'] as const) {
        const highEdgeRetail = evaluateLongshotCalibrationGuard({
          side,
          entryPrice: 0.22,
          rawNetEdge: 0.2,
          executionStyle: 'TAKER',
        });
        expect(highEdgeRetail.allowTaker).toBe(false);
        expect(highEdgeRetail.action).toBe('PASSIVE_MAKER_ONLY');

        const oracleExtreme = evaluateLongshotCalibrationGuard({
          side,
          entryPrice: 0.14,
          rawNetEdge: 0.12,
          executionStyle: 'TAKER',
          hasPrimarySourceOracle: true,
        });
        expect(oracleExtreme.allowTaker).toBe(false);
        expect(oracleExtreme.action).toBe('BLOCK_TAKER_LONGSHOT');

        const makerAllowed = evaluateLongshotCalibrationGuard({
          side,
          entryPrice: 0.22,
          rawNetEdge: 0.12,
          executionStyle: 'MAKER',
        });
        expect(makerAllowed.action).toBe('ALLOW');
        expect(makerAllowed.allowTaker).toBe(false);
      }
    });

    it('permits Taker at entryPrice >= 0.25 on both YES and NO', () => {
      for (const side of ['YES', 'NO'] as const) {
        const res = evaluateLongshotCalibrationGuard({
          side,
          entryPrice: 0.25,
          rawNetEdge: 0.06,
          executionStyle: 'TAKER',
        });
        expect(res.band).toBe('MID_RANGE');
        expect(res.action).toBe('ALLOW');
        expect(res.allowTaker).toBe(true);
      }
    });
  });
});
