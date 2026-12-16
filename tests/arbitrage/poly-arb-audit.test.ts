import { describe, expect, it, vi } from 'vitest';
import {
  renderPolyArbAuditMarkdown,
  runPolyArbAudit,
} from '../../src/desk/arbitrage/poly-arb-audit-runner';
import { parsePolyArbAuditArgs } from '../../scripts/poly-arb-audit';
import type { ClobClient, RawOrderBook } from '../../src/desk/polymarket/clob-client';
import type { GammaEvent, GammaMarket } from '../../src/desk/polymarket/gamma-client';
import type { PublicCaptureDrillReport } from '../../src/desk/polymarket/l2/l2-public-capture-drill';
import type { ConnectedReplayPipelineSummary } from '../../src/desk/polymarket/l2/l2-wal-replay-pipeline';

function makeNegRiskEvent(id: string, title: string, legCount: number, yesPrice = 0.2): GammaEvent {
  const markets: GammaMarket[] = Array.from({ length: legCount }, (_, idx) => ({
    id: `${id}-m-${idx}`,
    conditionId: `0xcond-${id}-${idx}`,
    question: `${title} outcome ${idx}`,
    slug: `${id}-outcome-${idx}`,
    outcomes: ['Yes', 'No'],
    outcomePrices: [String(yesPrice), String(1 - yesPrice)],
    volume: 10_000,
    volume24h: 5_000,
    liquidity: 5_000,
    endDate: '2027-01-01T00:00:00Z',
    active: true,
    closed: false,
    resolved: false,
    negRisk: true,
    yesTokenId: `${id}-yes-${idx}`,
    noTokenId: `${id}-no-${idx}`,
    yesPrice,
    tokens: [
      { token_id: `${id}-yes-${idx}`, outcome: 'Yes', price: yesPrice },
      { token_id: `${id}-no-${idx}`, outcome: 'No', price: 1 - yesPrice },
    ],
  }));
  return { id, title, slug: id, markets };
}

function makeReadyDrillReport(outDir: string): PublicCaptureDrillReport {
  return {
    status: 'CAPTURE_READY',
    holdReason: null,
    backend: 'ws-fallback',
    readOnly: true,
    startedAtIso: '2026-12-16T10:00:00.000Z',
    finishedAtIso: '2026-12-16T10:00:30.000Z',
    durationMs: 30_000,
    captureDir: `${outDir}/capture`,
    restoreDir: `${outDir}/restore`,
    tokensSubscribed: ['t1', 't2'],
    manifest: {
      version: 1,
      createdAtIso: '2026-12-16T10:00:30.000Z',
      rootDir: `${outDir}/capture`,
      fileCount: 1,
      totalBytes: 1024,
      files: [],
      manifestSha256: 'abc123',
    },
    restoreParity: {
      ok: true,
      manifestCheck: { ok: true, missing: [], mismatched: [], unexpected: [] },
      originalReplayHash: 'hash-1',
      restoredReplayHash: 'hash-1',
      replayHashMatched: true,
      originalSteps: 40,
      restoredSteps: 40,
      originalContinuity: {
        validFrames: 120,
        corruptFrames: 0,
        sequenceGaps: 0,
        bookMismatches: 0,
        sourceResets: 0,
        assetsSeen: ['t1', 't2'],
      },
      restoredContinuity: {
        validFrames: 120,
        corruptFrames: 0,
        sequenceGaps: 0,
        bookMismatches: 0,
        sourceResets: 0,
        assetsSeen: ['t1', 't2'],
      },
      continuityOk: true,
    },
    activeChildPids: [],
  };
}

function makeReplaySummary(corruptFrames = 0): ConnectedReplayPipelineSummary {
  return {
    provenance: 'EMPIRICAL_VERIFIED',
    stepsReplayed: 40,
    simulatedMakerFills: 18,
    simulatedNegRiskRebalances: 3,
    qualifyingMakerFills: corruptFrames === 0 ? 18 : 0,
    continuity: {
      validFrames: 120,
      corruptFrames,
      sequenceGaps: 0,
      bookMismatches: 0,
      sourceResets: 0,
      assetsSeen: ['t1', 't2'],
    },
    walkForward: {
      trainCount: 24,
      calibrationCount: 8,
      testCount: 8,
      baseNetPnlPusd: 0.042,
      sensitivityPlus20NetPnlPusd: 0.051,
      sensitivityMinus20NetPnlPusd: 0.033,
      stress15xCostCancelNetPnlPusd: 0.029,
      rewardHaircut50NetPnlPusd: 0.036,
      bootstrapCiLowerPusd: 0.011,
      deflatedSharpe: 1.42,
      deflatedSharpeProb: 0.91,
    },
  };
}

function makeClobFromAskPrice(yesAsk: string, noAsk = '0.95', size = '500'): ClobClient {
  const getOrderBook = vi.fn(async (tokenId: string): Promise<RawOrderBook> => {
    const isYes = tokenId.includes('-yes-');
    const ask = isYes ? yesAsk : noAsk;
    const bid = isYes ? String(Math.max(0.01, Number(yesAsk) - 0.01)) : '0.80';
    return {
      bids: [{ price: bid, size }],
      asks: [{ price: ask, size }],
      timestamp: 1_700_000_000_000,
    };
  });
  return {
    getOrderBook,
    getPrice: vi.fn(async () => 0.2),
    getMidPrice: vi.fn(async () => 0.2),
  };
}

describe('parsePolyArbAuditArgs', () => {
  it('parses valid CLI flags and defaults', () => {
    const defaults = parsePolyArbAuditArgs([]);
    expect(defaults.captureDurationSec).toBe(30);
    expect(defaults.eventScanLimit).toBe(50);
    expect(defaults.targetNotionalUsd).toBe(100);
    expect(defaults.skipL2Capture).toBe(false);
    expect(defaults.json).toBe(false);

    const custom = parsePolyArbAuditArgs([
      '--',
      '--duration-sec', '15',
      '--events', '25',
      '--size-usd', '250',
      '--out', 'plans/reports/test.md',
      '--skip-l2',
      '--json',
      '--strict',
    ]);
    expect(custom.captureDurationSec).toBe(15);
    expect(custom.eventScanLimit).toBe(25);
    expect(custom.targetNotionalUsd).toBe(250);
    expect(custom.outPath).toBe('plans/reports/test.md');
    expect(custom.skipL2Capture).toBe(true);
    expect(custom.json).toBe(true);
    expect(custom.strict).toBe(true);
  });

  it('rejects unknown, fractional --events, or non-positive arguments', () => {
    expect(() => parsePolyArbAuditArgs(['--duration-sec', '0'])).toThrow(/Invalid --duration-sec/);
    expect(() => parsePolyArbAuditArgs(['--events', '-5'])).toThrow(/Invalid --events/);
    expect(() => parsePolyArbAuditArgs(['--events', '0.5'])).toThrow(/Invalid --events/);
    expect(() => parsePolyArbAuditArgs(['--unknown'])).toThrow(/Unknown option/);
  });
});

describe('runPolyArbAudit', () => {
  it('returns GO when a NegRisk bundle beats fees + VWAP + Polygon gas and L2 capture is CAPTURE_READY', async () => {
    // 4 outcomes @ 0.20 YES ask each => total cost 0.80 < 1.00 payout => strong net positive edge
    const event = makeNegRiskEvent('ev-arb', 'Election Winner 2026', 4, 0.2);
    const clob = makeClobFromAskPrice('0.20');
    const report = await runPolyArbAudit(
      { eventScanLimit: 10, targetNotionalUsd: 100, captureDurationSec: 5 },
      {
        fetchActiveEvents: async () => [event],
        clob,
        feeResolver: { resolve: async () => null },
        runCaptureDrill: async (opts) => makeReadyDrillReport(opts.outDir),
        runWalReplay: async () => makeReplaySummary(0),
        now: () => 1_700_000_000_000,
      },
    );

    expect(report.readOnly).toBe(true);
    expect(report.verdict).toBe('GO');
    expect(report.scan.negRiskEligibleEvents).toBe(1);
    expect(report.scan.netPositiveAfterGasCount).toBe(1);
    expect(report.scan.opportunities[0]?.netProfitAfterGasUsd).toBeGreaterThan(10);
    expect(report.l2.captureStatus).toBe('CAPTURE_READY');
    expect(report.l2.corruptFrames).toBe(0);
    expect(report.l2.qualifyingMakerFills).toBe(18);

    const md = renderPolyArbAuditMarkdown(report);
    expect(md).toContain('`GO`');
    expect(md).toContain('Election Winner 2026');
  });

  it('returns NO_EDGE_AFTER_COSTS when asks sum above 1.00 and excludes 5-minute crypto events', async () => {
    const noArbEvent = makeNegRiskEvent('ev-tight', 'Tight 4-Way Event', 4, 0.26);
    const fiveMinEvent = makeNegRiskEvent('ev-5m', 'BTC Up or Down - 5 minutes', 4, 0.15);
    fiveMinEvent.markets[0]!.question = 'Will BTC be up in 5 minutes?';
    const smallEvent = makeNegRiskEvent('ev-2leg', 'Binary Event', 2, 0.45);

    const report = await runPolyArbAudit(
      { skipL2Capture: true },
      {
        fetchActiveEvents: async () => [noArbEvent, fiveMinEvent, smallEvent],
        clob: makeClobFromAskPrice('0.26'),
        feeResolver: { resolve: async () => null },
        now: () => 1_700_000_000_000,
      },
    );

    expect(report.verdict).toBe('NO_EDGE_AFTER_COSTS');
    expect(report.scan.eventsFetched).toBe(3);
    expect(report.scan.excludedFiveMinuteEvents).toBe(1);
    expect(report.scan.excludedOutcomeCountEvents).toBe(1);
    expect(report.scan.negRiskEligibleEvents).toBe(1);
    expect(report.scan.netPositiveAfterGasCount).toBe(0);
  });

  it('fails closed to HOLD_CAPTURE_FAILED when L2 capture reports HOLD or corrupt frames', async () => {
    const event = makeNegRiskEvent('ev-arb', 'Election Winner 2026', 4, 0.2);
    const report = await runPolyArbAudit(
      { captureDurationSec: 5 },
      {
        fetchActiveEvents: async () => [event],
        clob: makeClobFromAskPrice('0.20'),
        feeResolver: { resolve: async () => null },
        runCaptureDrill: async (opts) => ({
          ...makeReadyDrillReport(opts.outDir),
          status: 'HOLD',
          holdReason: 'zero_frames_captured',
        }),
        runWalReplay: async () => makeReplaySummary(0),
        now: () => 1_700_000_000_000,
      },
    );

    expect(report.verdict).toBe('HOLD_CAPTURE_FAILED');
    expect(report.l2.captureStatus).toBe('HOLD');
    expect(report.l2.holdReason).toBe('zero_frames_captured');
  });

  it('fails closed to HOLD_CAPTURE_FAILED when WAL replay detects corrupt frames or failed restore parity', async () => {
    const event = makeNegRiskEvent('ev-arb', 'Election Winner 2026', 4, 0.2);
    const corruptReport = await runPolyArbAudit(
      { captureDurationSec: 5 },
      {
        fetchActiveEvents: async () => [event],
        clob: makeClobFromAskPrice('0.20'),
        feeResolver: { resolve: async () => null },
        runCaptureDrill: async (opts) => makeReadyDrillReport(opts.outDir),
        runWalReplay: async () => makeReplaySummary(1),
        now: () => 1_700_000_000_000,
      },
    );
    expect(corruptReport.verdict).toBe('HOLD_CAPTURE_FAILED');
    expect(corruptReport.l2.corruptFrames).toBe(1);

    const parityFailReport = await runPolyArbAudit(
      { captureDurationSec: 5 },
      {
        fetchActiveEvents: async () => [event],
        clob: makeClobFromAskPrice('0.20'),
        feeResolver: { resolve: async () => null },
        runCaptureDrill: async (opts) => {
          const base = makeReadyDrillReport(opts.outDir);
          return { ...base, restoreParity: { ...base.restoreParity, ok: false } };
        },
        runWalReplay: async () => makeReplaySummary(0),
        now: () => 1_700_000_000_000,
      },
    );
    expect(parityFailReport.verdict).toBe('HOLD_CAPTURE_FAILED');
    expect(parityFailReport.l2.restoreVerified).toBe(false);
  });
});
