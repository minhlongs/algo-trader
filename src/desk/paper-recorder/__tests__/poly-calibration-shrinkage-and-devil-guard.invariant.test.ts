import { describe, expect, it } from 'vitest';
import {
  applyOneWayCalibrationShrinkage,
  DEFAULT_HUMILITY_MARGIN,
  MIN_CALIBRATION_SHRINKAGE_SAMPLES,
} from '../poly-brier-calibration';
import {
  applyDevilAntiRubberStamp,
  DEVIL_MIN_PROCEED_WORDS,
  DEVIL_SYSTEM_PROMPT,
  parseDevilVerdict,
} from '../poly-devil-review';
import {
  evaluateOosMemorizationRisk,
  runPolymarketWalkForwardEvaluation,
} from '../../polymarket/polymarket-oos-evaluator';

describe('PR #320 Invariants — One-Way Calibration Shrinkage, Devil Anti-Rubber-Stamp, OOS Memorization Guard', () => {
  describe('applyOneWayCalibrationShrinkage', () => {
    it('shrinks probability downward when resolvedCount >= 20 and hitRate < meanPredicted, then subtracts humilityMargin', () => {
      const res = applyOneWayCalibrationShrinkage(0.7, {
        resolvedCount: MIN_CALIBRATION_SHRINKAGE_SAMPLES,
        hitRate: 0.56,
        meanPredicted: 0.7,
      });
      expect(res.appliedShrinkage).toBe(true);
      expect(res.shrinkFactor).toBeCloseTo(0.8, 6);
      // 0.70 * 0.80 = 0.56; minus 0.01 humilityMargin = 0.55
      expect(res.calibratedProb).toBeCloseTo(0.55, 6);
      expect(res.humilityMargin).toBe(DEFAULT_HUMILITY_MARGIN);
    });

    it('NEVER inflates probability upward when hitRate >= meanPredicted (strictly one-way)', () => {
      const res = applyOneWayCalibrationShrinkage(
        0.6,
        { resolvedCount: 50, hitRate: 0.85, meanPredicted: 0.6 },
        0.01,
      );
      expect(res.appliedShrinkage).toBe(false);
      expect(res.shrinkFactor).toBe(1);
      expect(res.calibratedProb).toBeCloseTo(0.59, 6);
      expect(res.calibratedProb).toBeLessThanOrEqual(res.rawProb);
    });

    it('skips empirical shrinkage when resolvedCount < 20 and handles non-finite inputs safely', () => {
      const lowN = applyOneWayCalibrationShrinkage(0.65, {
        resolvedCount: MIN_CALIBRATION_SHRINKAGE_SAMPLES - 1,
        hitRate: 0.3,
        meanPredicted: 0.7,
      });
      expect(lowN.appliedShrinkage).toBe(false);
      expect(lowN.calibratedProb).toBeCloseTo(0.64, 6);

      const nanIn = applyOneWayCalibrationShrinkage(Number.NaN, {
        resolvedCount: 30,
        hitRate: Number.NaN,
        meanPredicted: 0.6,
      });
      expect(nanIn.calibratedProb).toBeCloseTo(0.49, 6);
    });
  });

  describe('Devil Advocate otherSide + anti-rubber-stamp', () => {
    it('requires otherSide in DEVIL_SYSTEM_PROMPT and downgrades shallow PROCEED to CAUTION', () => {
      expect(DEVIL_SYSTEM_PROMPT).toContain('otherSide');
      const shallow = parseDevilVerdict(
        JSON.stringify({ verdict: 'PROCEED', adjPYes: 0.64, reason: 'looks good to me' }),
        0.62,
        { enforceAntiRubberStamp: true },
      );
      expect(shallow.verdict).toBe('CAUTION');
      expect(shallow.reason).toContain('rubber-stamp-downgrade');
      expect(shallow.reason).toContain('shallow-rationale');
      expect(shallow.reason).toContain('missing-otherSide');
    });

    it('preserves PROCEED when rationale >= DEVIL_MIN_PROCEED_WORDS and otherSide is stated', () => {
      const deepReason =
        'Orderbook bid-ask depth clears size cleanly, UMA resolution wording is unambiguous, and fresh primary-source news aligns with fair probability.';
      expect(deepReason.split(/\s+/).length).toBeGreaterThanOrEqual(DEVIL_MIN_PROCEED_WORDS);
      const ok = parseDevilVerdict(
        JSON.stringify({
          verdict: 'PROCEED',
          adjPYes: 0.68,
          otherSide: 'Retail YES longshot chasers lifting stale asks',
          reason: deepReason,
        }),
        0.65,
        { enforceAntiRubberStamp: true },
      );
      expect(ok.verdict).toBe('PROCEED');
      expect(ok.adjPYes).toBe(0.68);
    });

    it('never alters KILL or CAUTION verdicts', () => {
      const kill = applyDevilAntiRubberStamp({ verdict: 'KILL', adjPYes: 0.4, reason: 'trap' }, '');
      expect(kill.verdict).toBe('KILL');
      expect(kill.reason).toBe('trap');
    });
  });

  describe('evaluateOosMemorizationRisk', () => {
    it('flags memorizationRisk=true and halves sizing when OOS end <= model cutoff or dates invalid', () => {
      const preCutoff = evaluateOosMemorizationRisk('2026-06-01T00:00:00Z', '2026-05-15T00:00:00Z');
      expect(preCutoff.memorizationRisk).toBe(true);
      expect(preCutoff.sizeMultiplier).toBe(0.5);

      const invalid = evaluateOosMemorizationRisk('not-a-date', '2026-12-01T00:00:00Z');
      expect(invalid.memorizationRisk).toBe(true);
      expect(invalid.sizeMultiplier).toBe(0.5);
    });

    it('clears memorizationRisk when OOS window extends strictly past model cutoff and integrates in walk-forward report', () => {
      const postCutoff = evaluateOosMemorizationRisk('2026-06-01T00:00:00Z', '2026-12-14T00:00:00Z');
      expect(postCutoff.memorizationRisk).toBe(false);
      expect(postCutoff.sizeMultiplier).toBe(1.0);

      const report = runPolymarketWalkForwardEvaluation({
        seed: 42,
        episodes: 20,
        modelCutoffIso: '2026-06-01T00:00:00Z',
        oosWindowEndIso: '2026-05-01T00:00:00Z',
      });
      expect(report.memorization?.memorizationRisk).toBe(true);
      expect(report.memorization?.sizeMultiplier).toBe(0.5);
    });
  });
});
