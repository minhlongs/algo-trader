import { describe, expect, it } from 'vitest';
import {
  evaluateLongshotCalibrationGuard,
  formatLongshotCalibrationLine,
} from '../../src/desk/paper-recorder/poly-longshot-guard';
import { buildDevilEvidence, DEVIL_SYSTEM_PROMPT } from '../../src/desk/paper-recorder/poly-devil-review';
import type { MarketInspectionReport } from '../../src/desk/paper-recorder/poly-desk-inspector';

describe('Jon-Becker Favorite-Longshot & YES/NO Calibration Guard', () => {
  it('blocks unverified extreme Taker YES longshots (<0.15) and sets allowTaker=false even in MAKER mode', () => {
    const taker = evaluateLongshotCalibrationGuard({
      side: 'YES',
      entryPrice: 0.12,
      rawNetEdge: 0.1,
      executionStyle: 'TAKER',
    });
    expect(taker.band).toBe('EXTREME_LONGSHOT_YES');
    expect(taker.action).toBe('BLOCK_TAKER_LONGSHOT');
    expect(taker.haircutBps).toBe(500);
    expect(taker.adjustedNetEdge).toBe(0.05);
    expect(taker.allowTaker).toBe(false);

    const maker = evaluateLongshotCalibrationGuard({
      side: 'YES',
      entryPrice: 0.12,
      rawNetEdge: 0.1,
      executionStyle: 'MAKER',
    });
    expect(maker.action).toBe('ALLOW');
    expect(maker.allowTaker).toBe(false);
  });

  it('routes retail YES (<0.25) Takers with thin adjusted edge (<8%) to PASSIVE_MAKER_ONLY', () => {
    const res = evaluateLongshotCalibrationGuard({
      side: 'YES',
      entryPrice: 0.22,
      rawNetEdge: 0.09,
      executionStyle: 'TAKER',
    });
    expect(res.band).toBe('RETAIL_LONGSHOT_YES');
    expect(res.haircutBps).toBe(300);
    expect(res.adjustedNetEdge).toBe(0.06);
    expect(res.action).toBe('PASSIVE_MAKER_ONLY');
    expect(res.allowTaker).toBe(false);
  });

  it('blocks Taker below 0.25 even with oracle (P0-A), allows Maker with oracle, and applies 0bps haircut to calibrated NO favorites (>=0.70)', () => {
    const oracleYesTaker = evaluateLongshotCalibrationGuard({
      side: 'YES',
      entryPrice: 0.14,
      rawNetEdge: 0.08,
      executionStyle: 'TAKER',
      hasPrimarySourceOracle: true,
    });
    expect(oracleYesTaker.action).toBe('BLOCK_TAKER_LONGSHOT');
    expect(oracleYesTaker.allowTaker).toBe(false);

    const oracleYesMaker = evaluateLongshotCalibrationGuard({
      side: 'YES',
      entryPrice: 0.14,
      rawNetEdge: 0.08,
      executionStyle: 'MAKER',
      hasPrimarySourceOracle: true,
    });
    expect(oracleYesMaker.action).toBe('ALLOW');
    expect(oracleYesMaker.haircutBps).toBe(0);
    expect(oracleYesMaker.allowTaker).toBe(false);

    // PM-LIVE-CALIBRATION contract update: NO favorites keep the 0bps PRICE haircut, but a
    // TAKER claiming implied pWin >= 0.90 (0.85 + 0.06 = 0.91, extremity 0.82) without an
    // oracle routes to PASSIVE_MAKER_ONLY — the pWin>=0.90 bucket won only 2/11 in the ledger.
    const favNo = evaluateLongshotCalibrationGuard({
      side: 'NO',
      entryPrice: 0.85,
      rawNetEdge: 0.06,
      executionStyle: 'TAKER',
    });
    expect(favNo.band).toBe('FAVORITE_NO_CALIBRATED');
    expect(favNo.action).toBe('PASSIVE_MAKER_ONLY');
    expect(favNo.allowTaker).toBe(false);
    expect(favNo.haircutBps).toBe(0);
    expect(formatLongshotCalibrationLine(favNo)).toContain('FAVORITE_NO_CALIBRATED');
    expect(formatLongshotCalibrationLine(favNo)).toContain('calEdge=');
  });

  it('integrates safely with buildDevilEvidence even on degenerate entry prices and keeps prompt <= 700 chars', () => {
    expect(DEVIL_SYSTEM_PROMPT.length).toBeLessThanOrEqual(700);
    expect(DEVIL_SYSTEM_PROMPT).toContain('Bull vs Bear');

    const badSide = {
      bestBid: 0, bestAsk: 0, spread: 0, vwapPrice: 0, filledUsd: 0, filledShares: 0,
      unfilledUsd: 25, sufficientDepth: false, depthWithin4cUsd: 0, bidDepthWithin4cUsd: 0,
      obi4c: 0, microPrice: 0, microLeadBps: 0, executionRegime: 'THIN' as const,
      slippageBps: 0, takerFeeRate: 0, effectiveCostWithFee: 0, minRequiredWinProb: 0,
    };
    const report = {
      conditionId: '0xbad',
      question: 'Degenerate test?',
      description: '',
      endDateIso: null,
      hoursToExpiry: 24,
      velocityDays: 1,
      category: 'macro',
      theme: 'macro',
      targetSizeUsd: 25,
      yes: badSide,
      no: { ...badSide, effectiveCostWithFee: 0.2, bestAsk: 0.2, vwapPrice: 0.2 },
      uma: { riskLevel: 'LOW', flags: [], theme: 'macro' },
      tape: null,
    } as MarketInspectionReport;

    const evDegenerate = buildDevilEvidence(report, [], 'YES', 0.4);
    expect(evDegenerate).toContain('Calibration: entry-price-unavailable');
    expect(evDegenerate.length).toBeLessThanOrEqual(2000);

    const longshotReport = {
      ...report,
      yes: { ...badSide, effectiveCostWithFee: 0.14, bestAsk: 0.14, vwapPrice: 0.14 },
    } as MarketInspectionReport;
    expect(buildDevilEvidence(longshotReport, [], 'YES', 0.24)).toContain('BLOCK_TAKER_LONGSHOT');
  });

  it('rejects out-of-range prices and non-finite edge fail-closed', () => {
    expect(() =>
      evaluateLongshotCalibrationGuard({ side: 'YES', entryPrice: 0, rawNetEdge: 0.1 }),
    ).toThrow(RangeError);
    expect(() =>
      evaluateLongshotCalibrationGuard({ side: 'NO', entryPrice: 1, rawNetEdge: 0.1 }),
    ).toThrow(RangeError);
    expect(() =>
      evaluateLongshotCalibrationGuard({ side: 'YES', entryPrice: 0.5, rawNetEdge: Number.NaN }),
    ).toThrow(RangeError);
  });
});
