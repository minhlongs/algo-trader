/**
 * Regression suite for the modularized PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE wave 48). The 1586-LOC
 * poly-realtime-streamer-engine.ts was split into a linear mixin chain:
 *   StreamerCore → StreamerUniverse → StreamerExecution → StreamerTick →
 *   StreamerWs → StreamerBrain → StreamerMaintenance → StreamerWatch →
 *   StreamerLifecycle → PolyRealtimeStreamer (thin engine.ts).
 * Every runtime-exporting companion is imported directly here so the
 * modularization stays covered by this suite, the mixin chain identity is
 * asserted, and the public surface (PolyRealtimeStreamer +
 * runRealtimeWatchSensor) is proven behaviorally unchanged.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore, type FairValueRow } from '../sqlite-paper-store';
import { PolyRealtimeStreamer, runRealtimeWatchSensor } from '../poly-realtime-streamer-engine';
import { StreamerCore } from '../poly-realtime-streamer-engine-core';
import { StreamerUniverse } from '../poly-realtime-streamer-engine-universe';
import { StreamerExecution } from '../poly-realtime-streamer-engine-execution';
import { StreamerTick } from '../poly-realtime-streamer-engine-tick';
import { StreamerWs } from '../poly-realtime-streamer-engine-ws';
import { StreamerBrain } from '../poly-realtime-streamer-engine-brain';
import { StreamerMaintenance } from '../poly-realtime-streamer-engine-maintenance';
import { StreamerWatch } from '../poly-realtime-streamer-engine-watch';
import { StreamerLifecycle } from '../poly-realtime-streamer-engine-lifecycle';
import { parseBrainVerdict } from '../poly-realtime-streamer-engine-parse';
import {
  isMarketActionableCandidate,
  pickWatchCandidates,
  rankWatchMarkets,
  scoreTrackedCatalyst,
} from '../poly-realtime-streamer-engine-watch-rank';
import type { TrackedMarket } from '../poly-realtime-streamer-types';

describe('PolyRealtimeStreamer engine modularization (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE)', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 11, 8, 10, 0);

  const mkMarket = (conditionId: string, overrides: Partial<TrackedMarket> = {}): TrackedMarket => ({
    conditionId,
    question: `Will ${conditionId} happen?`,
    description: 'Resolves Yes if the official source confirms.',
    endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
    yesTokenId: `tok-${conditionId}-y`,
    noTokenId: `tok-${conditionId}-n`,
    theme: 'us-fiscal',
    volume24hr: 95_000,
    liquidity: 30_000,
    yesBestBid: 0.47,
    yesBestAsk: 0.49,
    noBestBid: 0.51,
    noBestAsk: 0.53,
    lastMid: 0.48,
    lastUpdateAt: t0,
    midHistory: [],
    barrierSpec: null,
    headlines: [],
    ...overrides,
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-engine-mod-test-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('PolyRealtimeStreamer extends the full mixin chain in order (runtime identity)', () => {
    const streamer = new PolyRealtimeStreamer(store, { silentLogs: true, disableNews: true });
    expect(streamer).toBeInstanceOf(StreamerLifecycle);
    expect(streamer).toBeInstanceOf(StreamerWatch);
    expect(streamer).toBeInstanceOf(StreamerMaintenance);
    expect(streamer).toBeInstanceOf(StreamerBrain);
    expect(streamer).toBeInstanceOf(StreamerWs);
    expect(streamer).toBeInstanceOf(StreamerTick);
    expect(streamer).toBeInstanceOf(StreamerExecution);
    expect(streamer).toBeInstanceOf(StreamerUniverse);
    expect(streamer).toBeInstanceOf(StreamerCore);
    expect(typeof streamer.runWatchWindow).toBe('function');
    expect(typeof streamer.start).toBe('function');
    expect(typeof streamer.stop).toBe('function');
    streamer.stop();
  });

  it('parseBrainVerdict tolerates fences/thinking blocks, enforces bounds and falls back on unknown arms', () => {
    const clean = parseBrainVerdict(
      '{"probability":0.62,"confidence":0.7,"strategyArm":"barrier-vol-quant","reasoning":"edge clear"}',
    );
    expect(clean).toEqual({
      probability: 0.62,
      confidence: 0.7,
      strategyArm: 'barrier-vol-quant',
      reasoning: 'edge clear',
    });

    const fenced = parseBrainVerdict(
      '<think>Let me think...\n```json\n{"probability":0.4,"confidence":0.55,"strategyArm":"endgame-bond","reasoning":"ttl"}\n```',
    );
    expect(fenced?.probability).toBe(0.4);
    expect(fenced?.strategyArm).toBe('endgame-bond');

    const unknownArm = parseBrainVerdict(
      '{"probability":0.5,"confidence":0.5,"strategyArm":"not-an-arm","reasoning":"x"}',
    );
    expect(unknownArm?.strategyArm).toBe('catalyst-news-lag');

    expect(parseBrainVerdict('')).toBeNull();
    expect(parseBrainVerdict('no json here')).toBeNull();
    expect(parseBrainVerdict('{"probability":0.995,"confidence":0.5}')).toBeNull();
    expect(parseBrainVerdict('{"probability":0.5,"confidence":1.5}')).toBeNull();
    expect(parseBrainVerdict('{broken')).toBeNull();
  });

  it('watch-rank helpers: catalyst score, actionability gates, trigger-first ranking and top-K picking', () => {
    const tm = mkMarket('0xrank1');
    expect(Number.isFinite(scoreTrackedCatalyst(tm))).toBe(true);

    const noOpen = () => false;
    const saturated = new Set<string>();
    const fairValues = new Map<string, never>();
    expect(isMarketActionableCandidate(tm, t0, saturated, false, {}, fairValues, noOpen)).toBe(true);
    expect(isMarketActionableCandidate(tm, t0, saturated, false, {}, fairValues, () => true)).toBe(false);
    expect(
      isMarketActionableCandidate(tm, t0, saturated, false, { '0xrank1': { expiresAt: t0 + 60_000, reason: 'skip' } }, fairValues, noOpen),
    ).toBe(false);
    expect(
      isMarketActionableCandidate(
        tm,
        t0,
        saturated,
        false,
        {},
        new Map<string, FairValueRow>([
          [
            '0xrank1',
            {
              condition_id: '0xrank1',
              question: tm.question,
              yes_token_id: tm.yesTokenId,
              no_token_id: tm.noTokenId,
              fair_prob_yes: 0.5,
              confidence: 0.5,
              strategy_arm: 'catalyst-news-lag',
              theme: 'us-fiscal',
              thesis: 'test fair value',
              calibrated_mid: 0.48,
              updated_at: t0,
              expires_at: t0 + 600_000,
            },
          ],
        ]),
        noOpen,
      ),
    ).toBe(false);
    expect(isMarketActionableCandidate(tm, t0, new Set(['us-fiscal']), false, {}, fairValues, noOpen)).toBe(false);
    expect(isMarketActionableCandidate(tm, t0, new Set(['us-fiscal']), true, {}, fairValues, noOpen)).toBe(true);

    const a = mkMarket('0xrankA');
    const b = mkMarket('0xrankB', { theme: 'crypto' });
    const ranked = rankWatchMarkets([a, b], ['0xrankB'], new Set(), new Map());
    expect(ranked[0].conditionId).toBe('0xrankB');
    expect(ranked[1].conditionId).toBe('0xrankA');

    const picked = pickWatchCandidates([a, b], new Set(), new Set(['crypto']), false, 1);
    expect(picked).toHaveLength(1);
    expect(picked[0].conditionId).toBe('0xrankA');
    const fallback = pickWatchCandidates([a], new Set(), new Set(['us-fiscal']), false, 2);
    expect(fallback).toHaveLength(1);
    expect(pickWatchCandidates([], new Set(), new Set(), false, 2)).toEqual([]);
  });

  it('WS frame handling through the chain mutates tracked quotes and mid history', () => {
    const streamer = new PolyRealtimeStreamer(store, { silentLogs: true, disableNews: true });
    streamer.registerTrackedMarket(
      {
        conditionId: '0xws1',
        question: 'Will BTC close above 100k?',
        description: 'Resolves per Binance 1m candle.',
        yesPrice: 0.5,
        noPrice: 0.5,
        volume24hr: 50_000,
        liquidity: 20_000,
        endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
        bestBid: 0.49,
        bestAsk: 0.51,
        yesTokenId: 'tok-ws1-y',
        noTokenId: 'tok-ws1-n',
      },
      t0,
    );

    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xws1',
        price_changes: [
          { asset_id: 'tok-ws1-y', price: '0.55', best_bid: '0.54', best_ask: '0.56' },
          { asset_id: 'tok-ws1-n', price: '0.45', best_bid: '0.44', best_ask: '0.46' },
        ],
      }),
      t0 + 1_000,
    );

    const markets = (streamer as unknown as { marketsByCondition: Map<string, TrackedMarket> }).marketsByCondition;
    const tm = markets.get('0xws1');
    expect(tm).toBeDefined();
    expect(tm!.yesBestBid).toBe(0.54);
    expect(tm!.yesBestAsk).toBe(0.56);
    expect(tm!.noBestBid).toBe(0.44);
    expect(tm!.noBestAsk).toBe(0.46);
    expect(tm!.lastMid).toBeCloseTo(0.55, 6);
    // registerTrackedMarket seeds midHistory with the initial bestBid/bestAsk mid,
    // so the WS delta appends a NEW entry — assert on the last one.
    expect(tm!.midHistory.length).toBeGreaterThanOrEqual(2);
    expect(tm!.midHistory.at(-1)).toEqual({ ts: t0 + 1_000, mid: expect.closeTo(0.55, 6) });
    streamer.stop();
  });

  it('runRealtimeWatchSensor wakes on uncalibrated catalysts through the modularized chain with zero LLM calls', async () => {
    const rep = await runRealtimeWatchSensor(store, {
      timeoutSec: 5,
      topK: 1,
      enableNews: false,
      noWs: true,
      now: t0,
      resolutionFetcher: async () => null,
      marketFetcher: async () => [
        {
          conditionId: '0xwatch1',
          question: 'Will CPI print above 3.0%?',
          description: 'BLS release official print.',
          yesPrice: 0.48,
          noPrice: 0.52,
          volume24hr: 95_000,
          liquidity: 30_000,
          endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
          bestBid: 0.47,
          bestAsk: 0.49,
          yesTokenId: 'tok-cpi-y',
          noTokenId: 'tok-cpi-n',
        },
      ],
      inspectFn: async () => ({
        conditionId: '0xwatch1',
        question: 'Will CPI print above 3.0%?',
        description: 'BLS release official print.',
        endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
        hoursToExpiry: 24,
        category: 'other',
        theme: 'us-fiscal',
        targetSizeUsd: 35,
        yes: {
          bestBid: 0.47,
          bestAsk: 0.49,
          vwapPrice: 0.49,
          filledUsd: 35,
          filledShares: 71.4,
          unfilledUsd: 0,
          sufficientDepth: true,
          depthWithin4cUsd: 250,
          slippageBps: 0,
          takerFeeRate: 0,
          effectiveCostWithFee: 0.49,
          minRequiredWinProb: 0.54,
        },
        no: {
          bestBid: 0.51,
          bestAsk: 0.53,
          vwapPrice: 0.53,
          filledUsd: 35,
          filledShares: 66,
          unfilledUsd: 0,
          sufficientDepth: true,
          depthWithin4cUsd: 250,
          slippageBps: 0,
          takerFeeRate: 0,
          effectiveCostWithFee: 0.53,
          minRequiredWinProb: 0.58,
        },
        uma: { riskLevel: 'LOW', flags: [], theme: 'us-fiscal' },
      }),
    });

    expect(rep.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
    expect(rep.focusMarkets).toHaveLength(1);
    expect(rep.focusMarkets[0].conditionId).toBe('0xwatch1');
    expect(rep.focusMarkets[0].triggerReason).toBe('uncalibrated');
    expect(rep.executions).toHaveLength(0);
    expect(rep.trackedMarkets).toBe(1);
  });
});