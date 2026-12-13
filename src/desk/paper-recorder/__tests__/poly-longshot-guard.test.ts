import { describe, expect, it } from 'vitest';
import {
  evaluateLongshotCalibrationGuard,
  MAX_ENTRY_VS_MID_BPS,
  TAKER_ENTRY_VS_MID_DISCOUNT,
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

    it('MAKER allows 350bps above mid and rejects 351bps above mid', () => {
      const allowed = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.535,
        referenceMid: 0.5,
        rawNetEdge: 0.08,
        executionStyle: 'MAKER',
      });
      expect(allowed.action).toBe('ALLOW');
      expect(allowed.allowTaker).toBe(true);

      const blocked = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.5351,
        referenceMid: 0.5,
        rawNetEdge: 0.08,
        executionStyle: 'MAKER',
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

  describe('band-aware entry-vs-mid cap (PM-LIVE-CALIBRATION: bias-inflated longshot mid)', () => {
    // Tolerance above the quoted mid = max(0, MAX_ENTRY_VS_MID_BPS - haircutBps).
    // MID_RANGE/favorite (haircut=0) keeps 350bps; RETAIL (300bps) only 50bps;
    // EXTREME (500bps) may not fill above its inflated mid at all (tolerance floored at 0).

    it('retail longshot (<0.25, 300bps haircut) rejects 51bps above mid but allows 50bps', () => {
      const rejected = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.22,
        referenceMid: 0.2149, // (0.22 - 0.2149) * 1e4 = 51bps
        rawNetEdge: 0.09,
        executionStyle: 'MAKER',
      });
      expect(rejected.band).toBe('RETAIL_LONGSHOT_YES');
      expect(rejected.haircutBps).toBe(300);
      expect(rejected.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(rejected.allowTaker).toBe(false);
      expect(rejected.reason).toContain('50bps MAKER-adjusted cap');

      const allowed = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.22,
        referenceMid: 0.215, // exactly 50bps above mid -> within the 50bps tolerance
        rawNetEdge: 0.09,
        executionStyle: 'MAKER',
      });
      expect(allowed.action).toBe('ALLOW');
    });

    it('extreme longshot (<0.15, 500bps haircut) rejects even 1bps above its inflated mid', () => {
      const rejected = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.12,
        referenceMid: 0.1199, // 1bps above mid; tolerance floored at 0
        rawNetEdge: 0.1,
        executionStyle: 'MAKER',
      });
      expect(rejected.band).toBe('EXTREME_LONGSHOT_YES');
      expect(rejected.haircutBps).toBe(500);
      expect(rejected.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(rejected.reason).toContain('0bps MAKER-adjusted cap');

      // Filling exactly AT the (inflated) mid does not trip the cap; the taker block still does.
      const atMid = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.12,
        referenceMid: 0.12,
        rawNetEdge: 0.1,
        executionStyle: 'TAKER',
      });
      expect(atMid.action).toBe('BLOCK_TAKER_LONGSHOT');
    });

    it('oracle-backed longshot keeps the full 350bps tolerance (haircut=0 trusts the quoted mid)', () => {
      const withinFullCap = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.12,
        referenceMid: 0.085, // 350bps above mid; oracle haircut=0 -> cap stays 350
        rawNetEdge: 0.12,
        executionStyle: 'MAKER',
        hasPrimarySourceOracle: true,
      });
      expect(withinFullCap.haircutBps).toBe(0);
      expect(withinFullCap.action).toBe('ALLOW');

      const beyondFullCap = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.12,
        referenceMid: 0.0849, // 351bps above mid -> exceeds the full 350bps cap
        rawNetEdge: 0.12,
        executionStyle: 'MAKER',
        hasPrimarySourceOracle: true,
      });
      expect(beyondFullCap.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(beyondFullCap.allowTaker).toBe(false);
    });

    it('mirrors the tightened cap on the NO side (favorite-longshot bias is side-agnostic)', () => {
      const noRejected = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.2,
        referenceMid: 0.1949, // 51bps above mid; retail NO haircut=300 -> 50bps tolerance
        rawNetEdge: 0.09,
        executionStyle: 'MAKER',
      });
      expect(noRejected.band).toBe('RETAIL_LONGSHOT_NO');
      expect(noRejected.action).toBe('SKIP_NEGATIVE_EDGE');
    });

    it('locks cap-AFTER-routing order: a longshot Taker far above mid keeps its specific routing reason, not the cap', () => {
      // Extreme Taker 400bps above mid: under the OLD flat cap (350) this would have been
      // SKIP_NEGATIVE_EDGE from the cap; under a band-aware cap placed BEFORE routing it would
      // also be SKIP (400 > 0). Correct order routes first -> BLOCK_TAKER_LONGSHOT.
      const extremeTaker = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.12,
        referenceMid: 0.08, // 400bps above mid
        rawNetEdge: 0.1, // adjusted = 0.1 - 0.05 = +0.05 > 0, so routing is reached
        executionStyle: 'TAKER',
      });
      expect(extremeTaker.band).toBe('EXTREME_LONGSHOT_YES');
      expect(extremeTaker.action).toBe('BLOCK_TAKER_LONGSHOT');
      expect(extremeTaker.allowTaker).toBe(false);

      // Retail Taker 51bps above mid: a band-aware cap placed BEFORE routing would reject this
      // (51 > 50 tolerance) as SKIP_NEGATIVE_EDGE; correct order routes first -> PASSIVE_MAKER_ONLY.
      const retailTaker = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.22,
        referenceMid: 0.2149, // 51bps above mid
        rawNetEdge: 0.09, // adjusted = 0.09 - 0.03 = +0.06 > 0
        executionStyle: 'TAKER',
      });
      expect(retailTaker.band).toBe('RETAIL_LONGSHOT_YES');
      expect(retailTaker.action).toBe('PASSIVE_MAKER_ONLY');
      expect(retailTaker.allowTaker).toBe(false);
    });
  });

  describe('PM-LIVE-CALIBRATION: TAKER execution-style discount on entry-vs-mid cap', () => {
    // TAKER entries cross the spread by definition; they get half the MAKER cap.
    // MID_RANGE (haircut=0): MAKER=350bps, TAKER=175bps.
    // Retail longshot (haircut=300): MAKER=50bps, TAKER=25bps (but TAKER is already blocked above).

    it('exports TAKER_ENTRY_VS_MID_DISCOUNT = 0.5', () => {
      expect(TAKER_ENTRY_VS_MID_DISCOUNT).toBe(0.5);
    });

    it('TAKER MID_RANGE rejects 176bps above mid but allows 175bps', () => {
      const rejected = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.5176,  // 176bps above mid 0.50
        referenceMid: 0.50,
        rawNetEdge: 0.08,
        executionStyle: 'TAKER',
      });
      expect(rejected.band).toBe('MID_RANGE');
      expect(rejected.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(rejected.allowTaker).toBe(false);
      expect(rejected.reason).toContain('175bps');
      expect(rejected.reason).toContain('TAKER');

      const allowed = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.5175,  // exactly 175bps above mid -> within TAKER tolerance
        referenceMid: 0.50,
        rawNetEdge: 0.08,
        executionStyle: 'TAKER',
      });
      expect(allowed.action).toBe('ALLOW');
      expect(allowed.allowTaker).toBe(true);
    });

    it('MAKER MID_RANGE keeps full 350bps tolerance (no discount)', () => {
      const makerAllowed = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.53,  // 300bps above mid; MAKER cap = 350bps
        referenceMid: 0.50,
        rawNetEdge: 0.07,
        executionStyle: 'MAKER',
      });
      expect(makerAllowed.action).toBe('ALLOW');
      expect(makerAllowed.allowTaker).toBe(true); // >=0.25 MID_RANGE -> taker permitted

      const makerRejected = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.5351,  // 351bps above mid; exceeds MAKER cap 350bps
        referenceMid: 0.50,
        rawNetEdge: 0.06,
        executionStyle: 'MAKER',
      });
      expect(makerRejected.action).toBe('SKIP_NEGATIVE_EDGE');
    });

    it('TAKER FAVORITE_NO (>=0.70, haircut=0) also gets 175bps tolerance', () => {
      const rejected = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.7176,  // 176bps above mid 0.70
        referenceMid: 0.70,
        rawNetEdge: 0.05,
        executionStyle: 'TAKER',
      });
      expect(rejected.band).toBe('FAVORITE_NO_CALIBRATED');
      expect(rejected.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(rejected.reason).toContain('175bps');

      const allowed = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.7175,  // exactly 175bps above mid
        referenceMid: 0.70,
        rawNetEdge: 0.05,
        executionStyle: 'TAKER',
      });
      expect(allowed.action).toBe('ALLOW');
      expect(allowed.allowTaker).toBe(true);
    });

    it('TAKER discount does NOT bypass the cap for entries below mid (negative entryVsMid)', () => {
      // Entry below mid is not a spread-crossing concern; should always pass.
      const res = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.48,  // 200bps BELOW mid
        referenceMid: 0.50,
        rawNetEdge: 0.10,
        executionStyle: 'TAKER',
      });
      expect(res.action).toBe('ALLOW');
      expect(res.allowTaker).toBe(true);
    });

    it('TAKER discount applies even with oracle flag (MID_RANGE haircut=0 regardless of oracle)', () => {
      // Note: For MID_RANGE the haircut is 0 regardless of oracle, so hasPrimarySourceOracle
      // changes nothing here. This test confirms the TAKER discount is unconditional.
      const rejected = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.5176,  // 176bps above mid
        referenceMid: 0.50,
        rawNetEdge: 0.12,
        executionStyle: 'TAKER',
        hasPrimarySourceOracle: true,
      });
      expect(rejected.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(rejected.reason).toContain('175bps');
    });

    it('proves the calibration drift vector: TAKER 200bps above mid now BLOCKED (was ALLOW pre-fix)', () => {
      // This is the exact scenario that contributed to meanCLV=-93.6bps across N=44 entries.
      const res = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.52,  // 200bps above mid
        referenceMid: 0.50,
        rawNetEdge: 0.08,
        executionStyle: 'TAKER',
      });
      expect(res.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(res.allowTaker).toBe(false);
      expect(res.reason).toContain('200bps');
      expect(res.reason).toContain('175bps');
    });
  });
});
