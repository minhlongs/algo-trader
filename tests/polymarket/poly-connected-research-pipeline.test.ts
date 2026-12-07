import { describe, expect, it } from 'vitest';
import { loadICEvidenceForScorecard } from '../../src/desk/polymarket/ic-evidence-loader';
import { evaluateICKpiScorecard, UNKNOWN_EMPIRICAL_LABEL } from '../../src/desk/polymarket/ic-kpi-scorecard';
import { replayRows } from '../../src/desk/polymarket/l2/l2-replay';
import { evaluateReplayedStepsPipeline } from '../../src/desk/polymarket/l2/l2-wal-replay-pipeline';
import { L2_SOURCE_POLY_BOOK_WAL } from '../../src/desk/polymarket/l2/l2-source-labels';
import type { RecordedL2Row } from '../../src/desk/polymarket/l2/l2-event-types';
import type { PolyBookContinuityReport } from '../../src/desk/polymarket/l2/poly-book-wal-bridge';

function buildSyntheticWalRows(count: number): RecordedL2Row[] {
  const rows: RecordedL2Row[] = [];
  const baseT = 1_760_000_000_000;
  for (let i = 0; i < count; i++) {
    const shift = (i % 5) * 0.002;
    rows.push({
      t: baseT + i * 1_000,
      source: L2_SOURCE_POLY_BOOK_WAL,
      assetId: 'syn-asset-01',
      eventType: i === 0 ? 'book' : 'price_change',
      bids: [
        { price: (0.48 + shift).toFixed(4), size: '120' },
        { price: (0.47 + shift).toFixed(4), size: '250' },
      ],
      asks: [
        { price: (0.52 + shift).toFixed(4), size: '120' },
        { price: (0.53 + shift).toFixed(4), size: '250' },
      ],
      recvTimestampUs: (baseT + i * 1_000) * 1000,
      exchangeTimestampUs: (baseT + i * 1_000 - 12) * 1000,
      sequence: i + 1,
      ingestOrdinal: i + 1,
    });
  }
  return rows;
}

const CLEAN_CONTINUITY: PolyBookContinuityReport = {
  validFrames: 120,
  corruptFrames: 0,
  sequenceGaps: 0,
  bookMismatches: 0,
  sourceResets: 0,
  assetsSeen: ['syn-asset-01'],
};

describe('CONNECTED_RESEARCH_PIPELINE — Offline WAL Replay -> Simulator -> Scorecard', () => {
  it('runs deterministic Stage 3 walk-forward, +/-20% sensitivity, 1.5x stress, and 50% reward haircut offline', () => {
    const steps = replayRows(buildSyntheticWalRows(120));
    const summary = evaluateReplayedStepsPipeline(steps, CLEAN_CONTINUITY, {
      provenance: 'SYNTHETIC_ONLY',
      seed: 42,
    });

    expect(summary.provenance).toBe('SYNTHETIC_ONLY');
    expect(summary.stepsReplayed).toBe(120);
    expect(summary.simulatedMakerFills).toBeGreaterThan(0);
    expect(summary.simulatedNegRiskRebalances).toBeGreaterThan(0);
    expect(summary.walkForward.trainCount).toBe(72);
    expect(summary.walkForward.calibrationCount).toBe(24);
    expect(summary.walkForward.testCount).toBe(24);
    expect(summary.walkForward.sensitivityPlus20NetPnlPusd).toBeGreaterThan(summary.walkForward.sensitivityMinus20NetPnlPusd);
    expect(summary.walkForward.stress15xCostCancelNetPnlPusd).toBeLessThan(summary.walkForward.baseNetPnlPusd);
    expect(summary.walkForward.rewardHaircut50NetPnlPusd).toBeLessThan(summary.walkForward.baseNetPnlPusd);
  });

  it('FAIL-CLOSED INVARIANT: SYNTHETIC_ONLY data NEVER pushes evaluateICKpiScorecard to PASS', () => {
    // Even with 3,000 synthetic steps producing >500 simulated maker fills,
    // provenance: 'SYNTHETIC_ONLY' MUST collapse qualifyingMakerFills to 0 and lock verdicts to INSUFFICIENT_DATA / HOLD.
    const steps = replayRows(buildSyntheticWalRows(3_000));
    const summary = evaluateReplayedStepsPipeline(steps, CLEAN_CONTINUITY, {
      provenance: 'SYNTHETIC_ONLY',
      seed: 7,
    });

    expect(summary.simulatedMakerFills).toBeGreaterThanOrEqual(500);
    expect(summary.qualifyingMakerFills).toBe(0);

    const loaded = loadICEvidenceForScorecard({ replaySummary: summary });
    expect(loaded.samples.recordedL2Days).toBe(0);
    expect(loaded.samples.qualifyingMakerFills).toBe(0);
    expect(loaded.samples.resolvedOosForecasts).toBe(0);

    const report = evaluateICKpiScorecard(loaded.scorecardInput);
    expect(report.kpis.every((k) => k.status === 'UNKNOWN_INSUFFICIENT_EMPIRICAL_SAMPLE')).toBe(true);
    expect(report.kpis.every((k) => k.label === UNKNOWN_EMPIRICAL_LABEL)).toBe(true);
    expect(report.verdicts.MAKER_ALPHA).toBe('INSUFFICIENT_DATA');
    expect(report.verdicts.NEGRISK_ALPHA).toBe('INSUFFICIENT_DATA');
    expect(report.verdicts.MARKET_BLIND_ALPHA).toBe('INSUFFICIENT_DATA');
    expect(report.verdicts.ECONOMIC_G11).toBe('HOLD');
    expect(report.verdicts.FOUNDER_G13).toBe('HOLD');
    expect(report.verdicts.REAL_MONEY_TRADING).toBe('DISABLED');
  });

  it('collapses qualifyingMakerFills to 0 when EMPIRICAL_VERIFIED WAL has corrupt frames', () => {
    const steps = replayRows(buildSyntheticWalRows(100));
    const corruptContinuity: PolyBookContinuityReport = { ...CLEAN_CONTINUITY, corruptFrames: 2 };
    const summary = evaluateReplayedStepsPipeline(steps, corruptContinuity, {
      provenance: 'EMPIRICAL_VERIFIED',
      seed: 42,
    });
    expect(summary.qualifyingMakerFills).toBe(0);
  });

  it('uses lowest ask (best ask) on descending-sorted asks ladder rather than worst ask', () => {
    const rows: RecordedL2Row[] = [
      {
        t: 1_760_000_000_000,
        source: L2_SOURCE_POLY_BOOK_WAL,
        assetId: 'syn-asset-01',
        eventType: 'book',
        bids: [
          { price: '0.5000', size: '100' },
          { price: '0.4900', size: '100' },
        ],
        asks: [
          { price: '0.9900', size: '100' },
          { price: '0.5200', size: '100' },
        ],
        sequence: 1,
        ingestOrdinal: 1,
      },
    ];
    const steps = replayRows(rows);
    const summary = evaluateReplayedStepsPipeline(steps, CLEAN_CONTINUITY, { provenance: 'SYNTHETIC_ONLY', seed: 1 });
    // Spread is 0.02 (0.52 - 0.50), NOT 0.49 (0.99 - 0.50), so single-fill PnL must be < 0.02
    expect(summary.walkForward.baseNetPnlPusd).toBeLessThan(0.02);
  });
});
