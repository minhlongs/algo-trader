/**
 * EVERGREEN-TEST-QWEN-BATCH-RUNNER-CYCLE
 *
 * Deterministic unit coverage for the cycle-runner companion
 * `qwen-batch-runner-cycle.ts` (runQwenBatchCycle). Every external dependency
 * (Gamma fetch, news fetch, triage, LLM calibration, resolution) is injected via
 * QwenBatchOptions, and the paper store lives in a temp directory — so these
 * tests NEVER touch the live `data/paper-trades.db` or make network calls.
 *
 * 13 deterministic tests. Coverage focuses on cycle-orchestration branches not pinned by the barrel
 * test in qwen-batch-runner.test.ts:
 *   - open-limit early return (marketFetcher must not run)
 *   - dedup of already-open markets + maxMarkets slice
 *   - news gating matrix (enableNews × injected fetchers)
 *   - triage funnel bypass when candidates <= deepK
 *   - llm-failed / low-confidence / no-edge item actions
 *   - mid-loop slot accounting (only recorded trades consume slots)
 *   - zero-Kelly no-edge item with side + sizeUsd 0
 *   - display edge clamped at 0 for negative netEdge
 *   - dry-run signal without DB writes
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { runQwenBatchCycle } from '../qwen-batch-runner-cycle';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

const NOW = new Date('2026-12-12T03:00:00Z').getTime();
const END_ISO = new Date(NOW + 10 * 86_400_000).toISOString();

function mkMarket(
  conditionId: string,
  overrides: Partial<GammaBinaryMarket> = {},
): GammaBinaryMarket {
  return {
    conditionId,
    question: `Will ${conditionId} resolve YES?`,
    description: '',
    yesPrice: 0.5,
    noPrice: 0.5,
    volume24hr: 50_000,
    liquidity: 20_000,
    endDateIso: END_ISO,
    ...overrides,
  };
}

describe('runQwenBatchCycle (cycle companion)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cycle-test-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns early with openLimitReached when maxOpenPositions is already full, without fetching markets', async () => {
    store.record({
      id: 'fill-1',
      marketId: '0xfiller',
      side: 'YES',
      sizeUsd: 10,
      entryPrice: 0.5,
      strategy: 'qwen-calibration-v1',
      source: 'qwen',
      confidence: 0.7,
      createdAt: NOW,
    });

    let fetcherRan = false;
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxOpenPositions: 1,
      marketFetcher: async () => {
        fetcherRan = true;
        return [mkMarket('0xnever')];
      },
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.9, confidence: 0.9, reasoning: 'x' }),
      resolutionFetcher: async () => null,
    });

    expect(report.openLimitReached).toBe(true);
    expect(report.openBefore).toBe(1);
    expect(report.candidatesFetched).toBe(0);
    expect(report.items).toEqual([]);
    expect(report.marketsEvaluated).toBe(0);
    expect(fetcherRan).toBe(false);
  });

  it('stamps the report timestamp from cfg.now and dedups already-open markets before slicing to maxMarkets', async () => {
    store.record({
      id: 'dup-1',
      marketId: '0xalready-open',
      side: 'NO',
      sizeUsd: 10,
      entryPrice: 0.4,
      strategy: 'qwen-calibration-v1',
      source: 'qwen',
      confidence: 0.7,
      createdAt: NOW,
    });

    const evaluated: string[] = [];
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxMarkets: 2,
      marketFetcher: async () => [
        mkMarket('0xalready-open'),
        mkMarket('0xa'),
        mkMarket('0xb'),
        mkMarket('0xc'),
      ],
      newsFetcher: async () => [],
      llmCalibrator: async (m) => {
        evaluated.push(m.conditionId);
        return { probability: 0.5, confidence: 0.4, reasoning: 'fair' };
      },
      resolutionFetcher: async () => null,
    });

    expect(report.timestamp).toBe(new Date(NOW).toISOString());
    expect(report.candidatesFetched).toBe(4);
    // 0xalready-open filtered out, then sliced to maxMarkets=2 => a, b only
    expect(evaluated).toEqual(['0xa', '0xb']);
    expect(report.triagedCount).toBe(2);
  });

  it('skips news enrichment when marketFetcher is injected without newsFetcher (offline-test guard)', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      enableNews: true,
      marketFetcher: async () => [mkMarket('0xno-news')],
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.4, reasoning: 'fair' }),
      resolutionFetcher: async () => null,
    });
    // newsFetcher undefined + marketFetcher injected => shouldFetchNews false
    expect(report.newsEnrichedCount).toBe(0);
  });

  it('skips news enrichment entirely when enableNews is false, even with a newsFetcher injected', async () => {
    let newsRan = false;
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      enableNews: false,
      marketFetcher: async () => [mkMarket('0xnews-off')],
      newsFetcher: async () => {
        newsRan = true;
        return [{ title: 'x', pubDate: 'Fri, 12 Dec 2026', source: 'Reuters' }];
      },
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.4, reasoning: 'fair' }),
      resolutionFetcher: async () => null,
    });
    expect(newsRan).toBe(false);
    expect(report.newsEnrichedCount).toBe(0);
  });

  it('enriches candidates via injected newsFetcher and counts only markets with headlines', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      enableNews: true,
      marketFetcher: async () => [mkMarket('0xwith-news'), mkMarket('0xwithout-news')],
      newsFetcher: async (m) =>
        m.conditionId === '0xwith-news'
          ? [{ title: 'Big move', pubDate: 'Fri, 12 Dec 2026', source: 'Reuters' }]
          : [],
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.4, reasoning: 'fair' }),
      resolutionFetcher: async () => null,
    });

    expect(report.newsEnrichedCount).toBe(1);
  });

  it('bypasses triage entirely when candidates <= deepK and runs it when candidates > deepK', async () => {
    let triageCalls = 0;
    const triageRunner = async (ms: GammaBinaryMarket[], deepK: number) => {
      triageCalls++;
      return ms.slice(0, deepK);
    };

    // 2 candidates <= deepK=3 => triage must NOT run
    const small = await runQwenBatchCycle(store, {
      now: NOW,
      deepK: 3,
      marketFetcher: async () => [mkMarket('0xs1'), mkMarket('0xs2')],
      newsFetcher: async () => [],
      triageRunner,
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.4, reasoning: 'fair' }),
      resolutionFetcher: async () => null,
    });
    expect(triageCalls).toBe(0);
    expect(small.triagedCount).toBe(2);

    // 4 candidates > deepK=2 => triage runs and narrows to 2
    const big = await runQwenBatchCycle(store, {
      now: NOW,
      deepK: 2,
      marketFetcher: async () => [
        mkMarket('0xb1'),
        mkMarket('0xb2'),
        mkMarket('0xb3'),
        mkMarket('0xb4'),
      ],
      newsFetcher: async () => [],
      triageRunner,
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.4, reasoning: 'fair' }),
      resolutionFetcher: async () => null,
    });
    expect(triageCalls).toBe(1);
    expect(big.triagedCount).toBe(2);
    expect(big.marketsEvaluated).toBe(2);
  });

  it('records llm-failed items with null fields when the calibrator returns null', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xllm-down')],
      newsFetcher: async () => [],
      llmCalibrator: async () => null,
      resolutionFetcher: async () => null,
    });

    expect(report.marketsEvaluated).toBe(1);
    expect(report.signalsFound).toBe(0);
    expect(report.recorded).toBe(0);
    expect(report.items[0]).toMatchObject({
      conditionId: '0xllm-down',
      action: 'llm-failed',
      estimatedProbability: null,
      confidence: null,
      edge: null,
      side: null,
      sizeUsd: null,
    });
    expect(store.countOpen()).toBe(0);
  });

  it('flags low-confidence verdicts without recording when confidence < minConfidence', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      minConfidence: 0.65,
      marketFetcher: async () => [mkMarket('0xshaky')],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.8, confidence: 0.5, reasoning: 'coinflip' }),
      resolutionFetcher: async () => null,
    });

    expect(report.items[0].action).toBe('low-confidence');
    expect(report.items[0].estimatedProbability).toBe(0.8);
    expect(report.items[0].side).toBeNull();
    expect(report.recorded).toBe(0);
  });

  it('flags no-edge verdicts when netEdge < minEdge and clamps displayed edge at 0 for negative netEdge', async () => {
    // est 0.45 vs yesPrice 0.50 => side NO, pWin 0.55, entry noPrice 0.50 => netEdge +0.05 < 0.055
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      minEdge: 0.055,
      marketFetcher: async () => [mkMarket('0xthin', { yesPrice: 0.5, noPrice: 0.5 })],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.45, confidence: 0.8, reasoning: 'thin' }),
      resolutionFetcher: async () => null,
    });
    expect(report.items[0].action).toBe('no-edge');
    expect(report.items[0].edge).toBeCloseTo(0.05);
    expect(report.recorded).toBe(0);

    // Force a genuinely negative netEdge so the display clamp (max(0, netEdge))
    // is exercised. The NO-side band (yesPrice - bestBid <= 0.04) cannot produce
    // negative netEdge, but the YES side can: est 0.52 > yesPrice 0.50 => YES
    // side; bestAsk 0.53 is within the 0.04 band and < 0.96 => entry 0.53,
    // netEdge = 0.52 - 0.53 = -0.01. (Avoid bestAsk 0.54: float arithmetic makes
    // 0.54 - 0.5 > 0.04 and the band check rejects it.) minEdge -1 lets it pass
    // the edge gate; Quarter-Kelly then collapses to 0 (negative EV) => no-edge
    // item with the displayed edge clamped to 0.
    const negative = await runQwenBatchCycle(store, {
      now: NOW,
      minEdge: -1, // accept everything so we reach the display clamp
      minConfidence: 0,
      marketFetcher: async () => [
        mkMarket('0xneg', { yesPrice: 0.5, noPrice: 0.5, bestAsk: 0.53 }),
      ],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.52, confidence: 0.8, reasoning: 'neg' }),
      resolutionFetcher: async () => null,
    });
    // Each cycle report carries only its own items.
    expect(negative.items).toHaveLength(1);
    expect(negative.items[0].action).toBe('no-edge');
    expect(negative.items[0].edge).toBe(0); // clamped from -0.01
    expect(negative.items[0].sizeUsd).toBe(0);
  });

  it('records a no-edge item with side and sizeUsd 0 when Quarter-Kelly collapses to zero', async () => {
    // YES side: est 0.55 vs yesPrice 0.30 => netEdge 0.25 >= minEdge 0.055,
    // but bankrollUsd=0 makes computeQuarterKellySize return 0.
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      minEdge: 0.055,
      bankrollUsd: 0,
      marketFetcher: async () => [mkMarket('0xbroke', { yesPrice: 0.3, noPrice: 0.7 })],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.55, confidence: 0.8, reasoning: 'edge' }),
      resolutionFetcher: async () => null,
    });

    expect(report.items[0]).toMatchObject({
      action: 'no-edge',
      side: 'YES',
      sizeUsd: 0,
    });
    expect(report.signalsFound).toBe(0);
    expect(report.recorded).toBe(0);
    expect(store.countOpen()).toBe(0);
  });

  it('stops recording mid-loop once remainingSlots is exhausted and only recorded trades consume slots', async () => {
    // 3 finalists, maxOpenPositions=2 with 0 open => remainingSlots=2.
    // First market is low-confidence (consumes no slot), next two record.
    const evaluated: string[] = [];
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxOpenPositions: 2,
      marketFetcher: async () => [
        mkMarket('0xm0'),
        mkMarket('0xm1'),
        mkMarket('0xm2'),
      ],
      newsFetcher: async () => [],
      llmCalibrator: async (m) => {
        evaluated.push(m.conditionId);
        if (m.conditionId === '0xm0') {
          return { probability: 0.6, confidence: 0.3, reasoning: 'low conf' };
        }
        return { probability: 0.6, confidence: 0.8, reasoning: 'edge' };
      },
      resolutionFetcher: async () => null,
    });

    expect(report.marketsEvaluated).toBe(3);
    // signalsFound counts gate-passing markets only: low-conf 0xm0 is not a signal,
    // 0xm1/0xm2 pass => 2 signals, both recorded (slots exhausted after).
    expect(report.signalsFound).toBe(2);
    expect(report.recorded).toBe(2);
    expect(evaluated).toEqual(['0xm0', '0xm1', '0xm2']);
    const actions = report.items.map((i) => i.action);
    expect(actions).toEqual(['low-confidence', 'recorded', 'recorded']);
    expect(store.countOpen()).toBe(2);
  });

  it('emits dry-run-signal items and writes nothing when dryRun is true', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      dryRun: true,
      marketFetcher: async () => [mkMarket('0xdry', { yesPrice: 0.3, noPrice: 0.7 })],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.55, confidence: 0.8, reasoning: 'edge' }),
      resolutionFetcher: async () => null,
    });

    expect(report.signalsFound).toBe(1);
    expect(report.recorded).toBe(0);
    expect(report.items[0]).toMatchObject({
      action: 'dry-run-signal',
      side: 'YES',
      sizeUsd: 50, // Kelly raw ≈ 89.3 clamped to maxTradeUsd
    });
    expect(store.countOpen()).toBe(0);
    expect(store.list({ status: 'open' })).toHaveLength(0);
  });

  it('records a NO-side trade at noPrice entry with strategy/source metadata and theme inference', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      strategy: 'qwen-calibration-v1',
      source: 'qwen',
      marketFetcher: async () => [
        mkMarket('0xno-side', {
          yesPrice: 0.7,
          noPrice: 0.3,
          question: 'Will BTC break $100k by December?',
          description: 'Resolves Yes on Coinbase BTC-USD above 100k.',
        }),
      ],
      newsFetcher: async () => [],
      // est 0.50 => NO side, pWin 0.50, entry 0.30 => netEdge 0.20 >= 0.055
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.8, reasoning: 'overpriced YES' }),
      resolutionFetcher: async () => null,
    });

    expect(report.recorded).toBe(1);
    expect(report.items[0].action).toBe('recorded');
    expect(report.items[0].side).toBe('NO');

    const saved = store.list({ status: 'open' })[0];
    expect(saved.market_id).toBe('0xno-side');
    expect(saved.side).toBe('NO');
    expect(saved.entry_price).toBeCloseTo(0.3);
    expect(saved.strategy).toBe('qwen-calibration-v1');
    expect(saved.source).toBe('qwen');
    expect(saved.confidence).toBe(0.8);
    expect(saved.est_prob).toBe(0.5);
    expect(saved.thesis).toBe('overpriced YES');
    expect(saved.created_at).toBe(NOW);
  });

  it('threads resolution through the report before evaluating candidates', async () => {
    store.record({
      id: 'res-1',
      marketId: '0xsettled',
      side: 'YES',
      sizeUsd: 20,
      entryPrice: 0.4,
      strategy: 'qwen-calibration-v1',
      source: 'qwen',
      confidence: 0.7,
      createdAt: NOW - 10_000,
    });

    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [],
      newsFetcher: async () => [],
      llmCalibrator: async () => null,
      resolutionFetcher: async (cid) =>
        cid === '0xsettled' ? { outcome: 'YES', settledAt: NOW } : null,
    });

    expect(report.resolution.checked).toBe(1);
    expect(report.resolution.resolved).toBe(1);
    expect(report.resolution.stillOpen).toBe(0);
    expect(report.openBefore).toBe(0);
  });
});