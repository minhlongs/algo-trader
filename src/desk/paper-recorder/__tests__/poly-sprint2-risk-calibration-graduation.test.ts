import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { evaluateGraduationGates, type GraduationTradeInput } from '../poly-graduation-gate';
import { shrinkProbabilityToMid } from '../poly-quant-daemon-calibration';
import { attemptMakerOnlyDaemonEntry } from '../poly-quant-daemon-maker-router';
import type { EntryCandidate } from '../poly-realtime-streamer-types';

function makeCandidate(overrides: Partial<EntryCandidate> = {}): EntryCandidate {
  return {
    conditionId: '0xcond-s2-1',
    question: 'Will Fed cut rates in December FOMC meeting?',
    description: 'Resolves YES if official FOMC statement lowers target range.',
    endDateIso: '2026-12-20T23:59:00Z',
    yesTokenId: 'tok-yes-s2',
    noTokenId: 'tok-no-s2',
    pYes: 0.8,
    confidence: 0.82,
    strategyArm: 'cross-venue-price-transfer',
    thesis: 'Kalshi CFTC venue leads Polymarket mid by +1400bps',
    triggerSource: 'anchor-cross-venue',
    hasPrimarySourceOracle: true,
    ...overrides,
  };
}

function makeBooks(yesBid = 0.54, yesAsk = 0.56) {
  return async () =>
    new Map([
      ['tok-yes-s2', { bids: [{ price: String(yesBid), size: '500' }], asks: [{ price: String(yesAsk), size: '500' }] }],
      ['tok-no-s2', { bids: [{ price: String(1 - yesAsk), size: '500' }], asks: [{ price: String(1 - yesBid), size: '500' }] }],
    ]);
}

describe('Sprint 2 (90% -> 95%): Bayesian Shrinkage, Cluster Cap, Devil Veto & 7/7 Graduation Gates', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-sprint2-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('shrinks probabilities toward market mid by anchor authority and penalizes empirical Brier miscalibration', () => {
    const ext = shrinkProbabilityToMid({
      rawPYes: 0.8,
      marketMid: 0.5,
      strategyArm: 'weather-metar',
      hasPrimarySourceOracle: true,
    });
    expect(ext.weightUsed).toBe(0.8);
    expect(ext.calibratedPYes).toBeCloseTo(0.74, 3);

    const news = shrinkProbabilityToMid({
      rawPYes: 0.8,
      marketMid: 0.5,
      strategyArm: 'catalyst-news-lag',
    });
    expect(news.weightUsed).toBe(0.5);
    expect(news.calibratedPYes).toBeCloseTo(0.65, 3);

    // 12 badly overconfident resolved observations -> dynamic reliability penalty reduces weight
    const badObs = Array.from({ length: 12 }, (_, i) => ({
      prob: 0.9,
      outcome: (i < 6 ? 1 : 0) as 0 | 1,
      marketProb: 0.5,
    }));
    const penalized = shrinkProbabilityToMid({
      rawPYes: 0.8,
      marketMid: 0.5,
      strategyArm: 'catalyst-news-lag',
      brierObservations: badObs,
    });
    expect(penalized.reliabilityPenalty).toBeGreaterThan(0);
    expect(penalized.weightUsed).toBeLessThan(news.weightUsed);

    // 12 well-calibrated continuous-probability observations (avg ~0.75, 9/12 YES) -> zero penalty
    const wellCalObs = Array.from({ length: 12 }, (_, i) => ({
      prob: 0.71 + i * 0.007,
      outcome: (i < 9 ? 1 : 0) as 0 | 1,
      marketProb: 0.5,
    }));
    const unpenalized = shrinkProbabilityToMid({
      rawPYes: 0.8,
      marketMid: 0.5,
      strategyArm: 'catalyst-news-lag',
      brierObservations: wellCalObs,
    });
    expect(unpenalized.reliabilityPenalty).toBe(0);
    expect(unpenalized.weightUsed).toBe(news.weightUsed);
  });

  it('enforces Devil KILL/ERROR fail-closed, Devil CAUTION 0.5x haircut, and macro cluster exposure cap', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const nonExemptOpts = { activeAnchorArms: ['macro-consensus-arb'] };

    // 1. Devil KILL vetoes active entry (on non-exempt active arm)
    const killed = await attemptMakerOnlyDaemonEntry(store, makeCandidate({ strategyArm: 'macro-consensus-arb' }), {
      ...nonExemptOpts,
      now,
      batchBooksFetcher: makeBooks(),
      devilReviewer: async (o) => ({
        row: {
          id: 'd1', market_id: o.marketId, question: 'q', side: o.side, arm: 'subagent',
          verdict: 'KILL', adj_p_yes: 0.55, reason: 'opposing whale flow', is_probe: 0, latency_ms: 5, created_at: now,
        },
        evidenceChars: 100,
      }),
    });
    expect(killed.entered).toBe(false);
    if (!killed.entered) expect(killed.reason).toContain('Devil KILL');

    // 2. Devil ERROR fails closed
    const errored = await attemptMakerOnlyDaemonEntry(store, makeCandidate({ strategyArm: 'macro-consensus-arb' }), {
      ...nonExemptOpts,
      now,
      batchBooksFetcher: makeBooks(),
      devilReviewer: async () => { throw new Error('timeout'); },
    });
    expect(errored.entered).toBe(false);
    if (!errored.entered) expect(errored.reason).toContain('fail-closed');

    // 3. Devil CAUTION clamps one-way conservatively (cannot inflate pYes from 0.75 to 0.95) & applies 0.5x size haircut
    const cautious = await attemptMakerOnlyDaemonEntry(store, makeCandidate({ conditionId: '0xcond-caution', strategyArm: 'macro-consensus-arb' }), {
      ...nonExemptOpts,
      now,
      batchBooksFetcher: makeBooks(),
      devilReviewer: async (o) => ({
        row: {
          id: 'd2', market_id: o.marketId, question: 'q', side: o.side, arm: 'inline',
          verdict: 'CAUTION', adj_p_yes: 0.95, reason: 'moderate spread', is_probe: 0, latency_ms: 5, created_at: now,
        },
        evidenceChars: 100,
      }),
    });
    expect(cautious.entered).toBe(true);
    if (cautious.entered) {
      expect(cautious.netEdge).toBeLessThanOrEqual(0.35);
    }

    // 4. Correlated macro cluster pile-up is blocked by evaluateClusterExposure
    store.record({
      id: 'open-macro-1', marketId: '0xmacro-1', side: 'YES', sizeUsd: 80, entryPrice: 0.5,
      strategy: 'cross-venue-price-transfer', source: 'binh-phap-maker', confidence: 0.8,
      estProb: 0.7, thesis: 'CPI print', theme: 'cpi-inflation', takerFee: 0, slippageBps: 0,
      mode: 'active', createdAt: now - 1000,
    });
    store.record({
      id: 'open-macro-2', marketId: '0xmacro-2', side: 'YES', sizeUsd: 80, entryPrice: 0.5,
      strategy: 'cross-venue-price-transfer', source: 'binh-phap-maker', confidence: 0.8,
      estProb: 0.7, thesis: 'Fed rate cut', theme: 'fed-rates', takerFee: 0, slippageBps: 0,
      mode: 'active', createdAt: now - 500,
    });
    const blockedCluster = await attemptMakerOnlyDaemonEntry(
      store,
      makeCandidate({ conditionId: '0xmacro-3', question: 'Will FOMC cut federal funds rate?' }),
      {
        now,
        batchBooksFetcher: makeBooks(),
        devilReviewer: async (o) => ({
          row: {
            id: 'd3', market_id: o.marketId, question: 'q', side: o.side, arm: 'inline',
            verdict: 'PROCEED', adj_p_yes: 0.75, reason: 'ok', is_probe: 0, latency_ms: 1, created_at: now,
          },
          evidenceChars: 50,
        }),
      },
    );
    expect(blockedCluster.entered).toBe(false);
    if (!blockedCluster.entered) expect(blockedCluster.reason).toContain('cluster cap veto');
  });

  it('evaluates all 7 institutional graduation gates over Clean Epoch only', () => {
    const epochStart = Date.parse('2026-12-14T10:00:00Z');
    // Legacy pre-epoch loss that must be excluded from Clean Epoch
    const legacyLoss: GraduationTradeInput = {
      mode: 'active', status: 'closed', strategy: 'barrier-vol-quant',
      created_at: epochStart - 86_400_000, closed_at: epochStart - 43_200_000,
      pnl: -250, clv_bps: -500, est_prob: 0.9, entry_price: 0.5, side: 'YES', resolved_outcome: 0,
    };

    const passingEpochTrades: GraduationTradeInput[] = Array.from({ length: 50 }, (_, i) => {
      const outcome = (i % 5 === 0 ? 0 : 1) as 0 | 1;
      return {
        mode: 'active',
        status: 'closed',
        strategy: i % 2 === 0 ? 'weather-metar' : 'cross-venue-price-transfer',
        created_at: epochStart + i * 60_000,
        closed_at: epochStart + (i + 1) * 60_000,
        pnl: outcome === 1 ? 8 : -10,
        clv_bps: 90,
        est_prob: outcome === 1 ? 0.85 : 0.35,
        entry_price: 0.55,
        side: 'YES',
        resolved_outcome: outcome,
      };
    });

    const passEval = evaluateGraduationGates([legacyLoss, ...passingEpochTrades], { cleanEpochSinceMs: epochStart });
    expect(passEval.passed).toBe(true);
    expect(passEval.passedCount).toBe(7);
    expect(passEval.resolvedN).toBe(50);
    expect(passEval.distinctAnchorArms).toBe(2);

    // Fewer than 50 resolved -> fail-closed
    const failEval = evaluateGraduationGates(passingEpochTrades.slice(0, 10), { cleanEpochSinceMs: epochStart });
    expect(failEval.passed).toBe(false);
    expect(failEval.gates.find((g) => g.id === 'G1_SAMPLE_SIZE')?.passed).toBe(false);

    // 50 stacked trades across only 5 distinct market_ids must count as resolvedN = 5 (fail G1_SAMPLE_SIZE)
    const stackedTrades: GraduationTradeInput[] = passingEpochTrades.map((t, i) => ({
      ...t,
      market_id: `0xstacked-${i % 5}`,
      size_usd: 25,
    }));
    const stackedEval = evaluateGraduationGates(stackedTrades, { cleanEpochSinceMs: epochStart });
    expect(stackedEval.resolvedN).toBe(5);
    expect(stackedEval.gates.find((g) => g.id === 'G1_SAMPLE_SIZE')?.passed).toBe(false);
    expect(stackedEval.passed).toBe(false);
  });
});
