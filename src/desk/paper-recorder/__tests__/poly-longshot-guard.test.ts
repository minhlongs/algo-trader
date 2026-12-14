import { describe, expect, it } from 'vitest';
import {
  evaluateLongshotCalibrationGuard,
  formatLongshotCalibrationLine,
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

    it('keeps NO favorites (>= 0.70) uncalibrated with 0bps haircut; extreme-confidence claims (implied >= 0.90) route TAKER to PASSIVE_MAKER_ONLY', () => {
      // PM-LIVE-CALIBRATION contract update: the PRICE band stays uncalibrated (0bps haircut),
      // but a TAKER claiming implied pWin >= 0.90 (extremity >= 0.8) without an oracle is now
      // routed maker-only — the ledger's pWin>=0.90 bucket won 2/11.
      const res = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.85,
        rawNetEdge: 0.05,
        executionStyle: 'TAKER',
      });
      expect(res.band).toBe('FAVORITE_NO_CALIBRATED');
      expect(res.haircutBps).toBe(0);
      expect(res.action).toBe('PASSIVE_MAKER_ONLY');
      expect(res.allowTaker).toBe(false);
      // I3 lock: the confidence block never touches the invariant-locked edge arithmetic.
      expect(res.adjustedNetEdge).toBe(0.05);

      // A neutral-claim favorite (implied 0.78 < 0.90) keeps the old ALLOW contract.
      const neutralFav = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.75,
        rawNetEdge: 0.03,
        executionStyle: 'TAKER',
      });
      expect(neutralFav.band).toBe('FAVORITE_NO_CALIBRATED');
      expect(neutralFav.action).toBe('ALLOW');
      expect(neutralFav.allowTaker).toBe(true);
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

  describe('PM-LIVE-CALIBRATION: model-overconfidence layer (extreme-confidence TAKER block + advisory shrink)', () => {
    // Root cause (N=52 modern closed, PnL -$93.93, meanCLV -120.6bps): the guard calibrated
    // the PRICE band but never the EXTREMITY of the model's claimed win probability. Ledger:
    // pWin>=0.90 won 2/11; 0.70-0.80 won 1/8 (meanCLV -387bps); claimed edge magnitude had
    // no predictive power (5-10%: 6/19, 10-20%: 3/22, >=20%: 2/11 wins). Fix: implied pWin
    // (= entryPrice + rawNetEdge, exact for all callers) drives (a) a decile-tail TAKER block
    // at extremity >= 0.8 (implied >= 0.90 or <= 0.10) and (b) an advisory calibratedNetEdge
    // shrink ramp over the neutral->tail region. Thresholds are structural (Jon-Becker tails),
    // NOT ledger-tuned.

    it('REGRESSION wksf6: NO@0.789 pWin=0.849 edge=6% stays ALLOW but the claimed edge shrinks (advisory)', () => {
      // The exact toxic pattern: FAVORITE_NO haircut=0 -> ALLOW -> stopped at -790bps CLV.
      // Implied 0.849 sits in the shrink ramp (extremity 0.698 < 0.8), so the live lever does
      // not fire; calibratedNetEdge exposes the overconfidence discount to downstream consumers.
      const res = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.789,
        rawNetEdge: 0.06,
        executionStyle: 'TAKER',
      });
      expect(res.band).toBe('FAVORITE_NO_CALIBRATED');
      expect(res.action).toBe('ALLOW');
      expect(res.allowTaker).toBe(true);
      // I3 lock: invariant-locked edge arithmetic is untouched by the confidence layer.
      expect(res.adjustedNetEdge).toBe(0.06);
      // extremity = |0.849-0.5|*2 = 0.698; shrink = 1 - 0.5*(0.298/0.6) = 0.751667
      // calibrated = round4(0.06 * 0.751667) = 0.0451
      expect(res.calibratedNetEdge).toBe(0.0451);
      expect(res.calibratedNetEdge).toBeLessThan(0.06);
    });

    it('blocks extreme-confidence TAKER on the YES mirror (implied 0.92) with maker-only routing', () => {
      const res = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.87,
        rawNetEdge: 0.05,
        executionStyle: 'TAKER',
      });
      expect(res.band).toBe('FAVORITE_YES');
      expect(res.haircutBps).toBe(0);
      expect(res.action).toBe('PASSIVE_MAKER_ONLY');
      expect(res.allowTaker).toBe(false);
      expect(res.adjustedNetEdge).toBe(0.05); // I3: untouched
      expect(res.reason).toContain('extreme confidence');
      expect(res.reason).not.toContain('Infinity');
      expect(res.reason).not.toContain('NaN');
    });

    it('exempts oracle-backed and MAKER extreme-confidence entries (block is TAKER-only, oracle-only)', () => {
      const oracle = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.87,
        rawNetEdge: 0.05,
        executionStyle: 'TAKER',
        hasPrimarySourceOracle: true,
      });
      expect(oracle.action).toBe('ALLOW');
      expect(oracle.allowTaker).toBe(true);

      const maker = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.87,
        rawNetEdge: 0.05,
        executionStyle: 'MAKER',
      });
      expect(maker.action).toBe('ALLOW');
      expect(maker.allowTaker).toBe(true); // >= 0.25 MID/FAVORITE -> taker permitted for MAKER style
    });

    it('respects the decile-tail boundary: implied 0.895 stays ALLOW, implied 0.90 blocks', () => {
      const below = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.845,
        rawNetEdge: 0.05, // implied 0.895 -> extremity 0.79
        executionStyle: 'TAKER',
      });
      expect(below.action).toBe('ALLOW');
      expect(below.allowTaker).toBe(true);

      const at = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.85,
        rawNetEdge: 0.05, // implied 0.90 -> extremity 0.80 (>= threshold)
        executionStyle: 'TAKER',
      });
      expect(at.action).toBe('PASSIVE_MAKER_ONLY');
      expect(at.allowTaker).toBe(false);
    });

    it('locks routing order: edge gate (I4) SKIPs before the block, and the block precedes the entry-vs-mid cap (I6)', () => {
      // Zero adjusted edge -> SKIP_NEGATIVE_EDGE wins even though implied 0.90 would block.
      const zeroEdge = evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.9,
        rawNetEdge: 0,
        executionStyle: 'TAKER',
      });
      expect(zeroEdge.action).toBe('SKIP_NEGATIVE_EDGE');

      // Extreme-confidence TAKER 370bps above mid: the block's specific reason wins over the
      // cap's generic SKIP (cap would compute 370 > 175bps TAKER tolerance).
      const aboveMid = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.87,
        referenceMid: 0.5,
        rawNetEdge: 0.05,
        executionStyle: 'TAKER',
      });
      expect(aboveMid.action).toBe('PASSIVE_MAKER_ONLY');
      expect(aboveMid.reason).toContain('extreme confidence');
    });

    it('shrink ramp is monotone, endpoint-locked, and never shrinks non-positive edges', () => {
      // Neutral claim (implied 0.50): shrink factor 1.0 -> calibrated == raw.
      const neutral = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.48,
        rawNetEdge: 0.02,
        executionStyle: 'TAKER',
      });
      expect(neutral.calibratedNetEdge).toBe(0.02);

      // implied 0.80 (extremity 0.6): shrink = 1 - 0.5*(0.2/0.6) = 0.833333 -> round4(0.1*0.8333)=0.0833
      const mid = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.7,
        rawNetEdge: 0.1,
        executionStyle: 'MAKER',
      });
      expect(mid.calibratedNetEdge).toBe(0.0833);

      // implied 0.95 (extremity 0.9): shrink = 1 - 0.5*(0.5/0.6) = 0.583333 -> round4(0.15*0.5833)=0.0875
      const high = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.8,
        rawNetEdge: 0.15,
        executionStyle: 'MAKER',
      });
      expect(high.calibratedNetEdge).toBe(0.0875);

      // implied 1.0 (extremity 1.0): shrink floor 0.5 -> round4(0.1*0.5)=0.05
      const tail = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.9,
        rawNetEdge: 0.1,
        executionStyle: 'MAKER',
      });
      expect(tail.calibratedNetEdge).toBe(0.05);

      // Monotone tightening: the calibrated/raw ratio strictly decreases along the ramp
      // (1.0 at neutral -> 0.833 -> 0.583 -> 0.5 at the extremity-1.0 floor).
      const ratio = (calibrated: number, raw: number) => calibrated / raw;
      expect(ratio(neutral.calibratedNetEdge, 0.02)).toBeGreaterThan(ratio(mid.calibratedNetEdge, 0.1));
      expect(ratio(mid.calibratedNetEdge, 0.1)).toBeGreaterThan(ratio(high.calibratedNetEdge, 0.15));
      expect(ratio(high.calibratedNetEdge, 0.15)).toBeGreaterThan(ratio(tail.calibratedNetEdge, 0.1));

      // Non-positive edges pass through unshrunk (SKIP result carries the raw edge).
      const neg = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.4,
        rawNetEdge: -0.05,
        executionStyle: 'TAKER',
      });
      expect(neg.action).toBe('SKIP_NEGATIVE_EDGE');
      expect(neg.calibratedNetEdge).toBe(-0.05);
    });

    it('fails closed on corrupt huge edges: finite calibratedNetEdge, no Infinity/NaN in reason or formatter', () => {
      const res = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.5,
        rawNetEdge: Number.MAX_VALUE,
        executionStyle: 'MAKER',
      });
      expect(Number.isFinite(res.adjustedNetEdge)).toBe(true);
      expect(Number.isFinite(res.calibratedNetEdge)).toBe(true);
      expect(res.reason).not.toContain('Infinity');
      const line = formatLongshotCalibrationLine(res);
      expect(line).not.toContain('Infinity');
      expect(line).not.toContain('NaN');
      expect(line).toContain('calEdge=');

      // Review MEDIUM-3a: the BLOCK path with a corrupt huge edge (extremity clamps to 1.0,
      // so the confidence block fires) must also fail closed — finite edges, no Infinity/NaN
      // in the block's reason or the formatter line.
      const takerRes = evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.5,
        rawNetEdge: Number.MAX_VALUE,
        executionStyle: 'TAKER',
      });
      expect(takerRes.action).toBe('PASSIVE_MAKER_ONLY');
      expect(takerRes.allowTaker).toBe(false);
      expect(Number.isFinite(takerRes.calibratedNetEdge)).toBe(true);
      expect(takerRes.reason).toContain('extreme confidence');
      expect(takerRes.reason).not.toContain('Infinity');
      expect(takerRes.reason).not.toContain('NaN');
      expect(formatLongshotCalibrationLine(takerRes)).not.toContain('Infinity');
    });
  });
});
