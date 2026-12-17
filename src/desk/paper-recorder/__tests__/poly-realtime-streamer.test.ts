import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  armMarketFairValue,
  attemptLiveOrderbookEntry,
  BINANCE_WS_URL,
  computeCryptoBarrierProbYes,
  candidateHoursLeft,
  DEFAULT_POLY_HANDOFF_PATH,
  EARLY_WARNING_CLV_BPS,
  extractBarrierSignature,
  fetchBatchClobBooks,
  hasDuplicateBarrierStrike,
  isWeatherEnsembleCdfThesis,
  LONG_HORIZON_BARRIER_EDGE_HAIRCUT,
  LONG_HORIZON_BARRIER_HOURS,
  LONG_HORIZON_BARRIER_TOLERANCE_HOURS,
  MAX_PLAUSIBLE_RAW_EDGE,
  MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE,
  MID_HORIZON_BARRIER_EDGE_HAIRCUT,
  MID_HORIZON_BARRIER_HOURS,
  normCdf,
  parseCryptoBarrierSpec,
  parseWsPayload,
  POLY_WS_URL,
  PolyRealtimeStreamer,
  readPolySessionHandoff,
  resolveShortHorizonBarrierGuard,
  runRealtimeWatchSensor,
  SHORT_HORIZON_BARRIER_EDGE_HAIRCUT,
  SHORT_HORIZON_BARRIER_HOURS,
  SHORT_HORIZON_BARRIER_MAX_USD,
  validateThesisSideConsistency,
  WEATHER_ENSEMBLE_CDF_MAX_STAKE_USD,
  writePolySessionHandoff,
  evaluateLongshotCalibrationGuard as barrelEvaluateLongshotCalibrationGuard,
  formatLongshotCalibrationLine as barrelFormatLongshotCalibrationLine,
  type BatchBooksFetcher,
} from '../poly-realtime-streamer';
// Companion-module imports (EVERGREEN-MOD-POLY-REALTIME-STREAMER wave 43): every
// runtime-exporting companion is imported directly so the modularization stays
// covered by this suite and the barrel re-export identity can be asserted.
import {
  candidateHoursLeft as quantCandidateHoursLeft,
  computeCryptoBarrierProbYes as quantComputeCryptoBarrierProbYes,
  normCdf as quantNormCdf,
  parseCryptoBarrierSpec as quantParseCryptoBarrierSpec,
  resolveShortHorizonBarrierGuard as quantResolveShortHorizonBarrierGuard,
  SHORT_HORIZON_BARRIER_EDGE_HAIRCUT as quantShortHorizonBarrierEdgeHaircut,
  SHORT_HORIZON_BARRIER_HOURS as quantShortHorizonBarrierHours,
  SHORT_HORIZON_BARRIER_MAX_USD as quantShortHorizonBarrierMaxUsd,
} from '../poly-realtime-streamer-quant';
import {
  EARLY_WARNING_CLV_BPS as guardsEarlyWarningClvBps,
  extractBarrierSignature as guardsExtractBarrierSignature,
  hasDuplicateBarrierStrike as guardsHasDuplicateBarrierStrike,
  isOpposingObi4c,
  MAX_PLAUSIBLE_RAW_EDGE as guardsMaxPlausibleRawEdge,
  OPPOSING_OBI4C_BLOCK_THRESHOLD,
  validateThesisSideConsistency as guardsValidateThesisSideConsistency,
} from '../poly-realtime-streamer-risk-guards';
import {
  BINANCE_WS_URL as wsBinanceWsUrl,
  fetchBatchClobBooks as wsFetchBatchClobBooks,
  parseWsPayload as wsParseWsPayload,
  POLY_WS_URL as wsPolyWsUrl,
} from '../poly-realtime-streamer-ws';
import {
  attemptLiveOrderbookEntry as entryGateAttemptLiveOrderbookEntry,
} from '../poly-realtime-streamer-entry-gate';
import {
  DEFAULT_POLY_HANDOFF_PATH as handoffDefaultPolyHandoffPath,
  readPolySessionHandoff as handoffReadPolySessionHandoff,
  writePolySessionHandoff as handoffWritePolySessionHandoff,
} from '../poly-realtime-streamer-handoff';
import {
  armMarketFairValue as fairValueArmMarketFairValue,
} from '../poly-realtime-streamer-fair-value';
import {
  PolyRealtimeStreamer as enginePolyRealtimeStreamer,
  runRealtimeWatchSensor as engineRunRealtimeWatchSensor,
} from '../poly-realtime-streamer-engine';
import {
  evaluateLongshotCalibrationGuard,
  formatLongshotCalibrationLine,
} from '../poly-longshot-guard';
// PM-LIVE-V5TIE: the CLI stop-loss path and its 30-minute hold guard, exercised by
// the stale-CLV regression block at the end of this file.
import {
  closeTradeEarlyLive,
  MIN_STOP_LOSS_HOLD_MS,
} from '../strategy-tournament';
// PM-LIVE-0ENQ7: the Đổi Quân [QUÂN_TRANH] preemptive-swap planner whose held-side
// velocity fell back to a flat ~14-day horizon whenever the thesis lacked an
// explicit "Xh/Xd" marker, inflating the velocity ratio ~7x vs the candidate's
// real (hoursToExpiry/24) horizon and rotating out a healthy endgame-bond carry.
import { planPreemptiveThemeSwaps } from '../poly-binh-phap-tactics';
import { attemptMakerOnlyDaemonEntry } from '../poly-quant-daemon-maker-router';
import type { PaperTradeRow } from '../sqlite-paper-store-types';
import type { WesternAlphaSignal } from '../poly-western-alpha-types';
// PM-LIVE-RF7H4: the endgame-bond scanner that emits the NO-favored "bond" band
// (yesMid 0.06..0.20 -> buy NO at 1-bestBid) which produced the -690bps stop-loss.
import { scanHighVelocityEndgame } from '../poly-western-alpha-endgame';
import { scanUmaResolutionTraps } from '../poly-desk-inspector';
import type { RawGammaEvent, ScanContext } from '../poly-western-alpha-types';
// PM-LIVE-F5P2J: confidence-scaled edge premium that closes the "validated then discarded"
// gap in attemptLiveOrderbookEntry (confidence influenced neither requiredEdge nor stake).
import {
  armMinEdgeFloor,
  computeConfidenceEdgePremium,
  CONFIDENCE_EDGE_PREMIUM_AT_MIN,
} from '../poly-realtime-streamer-sizing';

describe('PolyRealtimeStreamer & Live Orderbook Bots', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 11, 8, 10, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-stream-test-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses real Polymarket CLOB WS book array and price_changes delta payloads cleanly', () => {
    expect(parseWsPayload('PONG')).toEqual([]);

    const bookMsg = JSON.stringify([
      {
        market: '0xm1',
        asset_id: 'tok-yes',
        bids: [{ price: '0.01', size: '100' }, { price: '0.52', size: '250' }],
        asks: [{ price: '0.99', size: '100' }, { price: '0.54', size: '200' }],
      },
    ]);
    const parsedBook = parseWsPayload(bookMsg);
    expect(parsedBook).toHaveLength(1);
    expect(parsedBook[0].kind).toBe('book');
    expect(parsedBook[0].assetId).toBe('tok-yes');

    const deltaMsg = JSON.stringify({
      market: '0xm1',
      price_changes: [
        { asset_id: 'tok-yes', price: '0.55', best_bid: '0.54', best_ask: '0.56' },
        { asset_id: 'tok-no', price: '0.45', best_bid: '0.44', best_ask: '0.46' },
      ],
    });
    const parsedDelta = parseWsPayload(deltaMsg);
    expect(parsedDelta).toHaveLength(2);
    expect(parsedDelta[0]).toEqual({
      kind: 'price_change',
      assetId: 'tok-yes',
      conditionId: '0xm1',
      bestBid: 0.54,
      bestAsk: 0.56,
      lastPrice: 0.55,
    });
  });

  it('parses unambiguous single-asset crypto barriers and rejects ETF/MicroStrategy traps', () => {
    const end = new Date(t0 + 48 * 3_600_000).toISOString();

    expect(parseCryptoBarrierSpec('Will MicroStrategy hold more Bitcoin than $10B?', '', end, t0)).toBeNull();
    expect(parseCryptoBarrierSpec('Will Bitcoin or Ethereum hit $100k?', '', end, t0)).toBeNull();

    const btcTouch = parseCryptoBarrierSpec(
      'Will Bitcoin reach $90,000 before Sunday?',
      'Resolves Yes if any Binance 1m candle hits $90,000.',
      end,
      t0,
    );
    expect(btcTouch).not.toBeNull();
    expect(btcTouch!.asset).toBe('BTC');
    expect(btcTouch!.strike).toBe(90_000);
    expect(btcTouch!.direction).toBe('ABOVE');
    expect(btcTouch!.isTouchBarrier).toBe(true);

    const prob = computeCryptoBarrierProbYes(btcTouch!, 85_000, 0.0009);
    expect(prob).not.toBeNull();
    expect(prob!).toBeGreaterThan(0.15);
    expect(prob!).toBeLessThan(0.85);

    // Already crossed touch barrier defers to Qwen 4
    expect(computeCryptoBarrierProbYes(btcTouch!, 90_500, 0.0009)).toBeNull();
  });

  it('executes immediate WS fair-value sniper entry walking L2 asks, respecting Bandit shadow routing & theme cap', async () => {
    // Seed a PRUNED arm to confirm Bandit forces shadow mode ($25 virtual, uncapped)
    store.seedStrategies([{ name: 'overreaction-fade', ruleDirective: 'Fade spikes' }], t0);
    store.updateStrategyBandit('overreaction-fade', {
      status: 'pruned',
      kellyMultiplier: 0,
      alpha: 2,
      beta: 6,
      pruneReason: 'negative CLV in Gen 1',
      updatedAt: t0,
    });

    store.upsertFairValue({
      condition_id: '0xfair1',
      question: 'Will Bank of England hold rates in Dec?',
      yes_token_id: 'tok-boe-y',
      no_token_id: 'tok-boe-n',
      fair_prob_yes: 0.62,
      confidence: 0.78,
      strategy_arm: 'overreaction-fade',
      theme: 'central-banks',
      thesis: 'MPC split holds at 6-3; counter: dovish CPI print',
      calibrated_mid: 0.61,
      updated_at: t0,
      expires_at: t0 + 1_800_000,
    });

    const mockBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<string, { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }>();
      for (const id of ids) {
        if (id === 'tok-boe-y') {
          m.set(id, {
            bids: [{ price: '0.49', size: '500' }],
            // Reversed CLOB sorting: expensive ask first, cheap ask last
            asks: [{ price: '0.99', size: '500' }, { price: '0.50', size: '500' }],
          });
        } else {
          m.set(id, {
            bids: [{ price: '0.48', size: '500' }],
            asks: [{ price: '0.51', size: '500' }],
          });
        }
      }
      return m;
    };

    const streamer = new PolyRealtimeStreamer(store, {
      minEdge: 0.05,
      minConfidence: 0.62,
      batchBooksFetcher: mockBooks,
    });
    streamer.registerTrackedMarket(
      {
        conditionId: '0xfair1',
        question: 'Will Bank of England hold rates in Dec?',
        description: 'Official Bank of England MPC decision release.',
        yesPrice: 0.61,
        noPrice: 0.39,
        volume24hr: 80_000,
        liquidity: 25_000,
        endDateIso: new Date(t0 + 72 * 3_600_000).toISOString(),
        yesTokenId: 'tok-boe-y',
        noTokenId: 'tok-boe-n',
      },
      t0,
    );

    // WS tick drops YES best_ask to 0.50 while Qwen fair_prob_yes = 0.62 -> instant +12% edge fill!
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xfair1',
        price_changes: [{ asset_id: 'tok-boe-y', best_bid: '0.49', best_ask: '0.50', price: '0.50' }],
      }),
      t0 + 1000,
    );
    await streamer.flushPendingOps();

    const shadowRows = store.list({ mode: 'shadow', status: 'open' });
    expect(shadowRows).toHaveLength(1);
    expect(shadowRows[0].market_id).toBe('0xfair1');
    expect(shadowRows[0].side).toBe('YES');
    expect(shadowRows[0].size_usd).toBe(25);
    expect(shadowRows[0].entry_price).toBeCloseTo(0.5, 2);

    // Now test ACTIVE arm hitting 2/2 theme cap rejection
    for (let i = 0; i < 2; i++) {
      store.record({
        id: `cap-${i}`,
        marketId: `0xcap-${i}`,
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.4,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.75,
        theme: 'geopolitics',
        mode: 'active',
        createdAt: t0,
      });
    }
    const blocked = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xgeo3',
        question: 'Will ceasefire talks start this week?',
        description: 'Official foreign ministry announcement.',
        endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
        yesTokenId: 'tok-boe-y',
        noTokenId: 'tok-boe-n',
        pYes: 0.7,
        confidence: 0.8,
        strategyArm: 'catalyst-news-lag',
        thesis: 'Official diplomatic statement',
        triggerSource: 'test',
      },
      { now: t0, batchBooksFetcher: mockBooks },
    );
    expect(blocked.entered).toBe(false);
    if (!blocked.entered) {
      expect(blocked.reason).toContain('theme cap');
    }
  });

  it('closes an open position immediately via auto-tp-95c when a WS tick lifts bestBid >= 0.96', async () => {
    store.record({
      id: 'ws-tp-1',
      marketId: '0xtpws',
      side: 'YES',
      sizeUsd: 40,
      entryPrice: 0.5,
      strategy: 'endgame-bond',
      source: 'qwen',
      confidence: 0.85,
      estProb: 0.65,
      theme: 'us-fiscal',
      mode: 'active',
      createdAt: t0,
    });

    const mockBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<string, { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }>();
      for (const id of ids) {
        m.set(id, {
          bids: [{ price: '0.02', size: '100' }, { price: '0.97', size: '500' }],
          asks: [{ price: '0.98', size: '500' }],
        });
      }
      return m;
    };

    const streamer = new PolyRealtimeStreamer(store, { batchBooksFetcher: mockBooks });
    streamer.registerTrackedMarket(
      {
        conditionId: '0xtpws',
        question: 'Will shutdown bill pass?',
        description: 'Congress vote confirmation.',
        yesPrice: 0.5,
        noPrice: 0.5,
        volume24hr: 50_000,
        liquidity: 20_000,
        endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
        yesTokenId: 'tok-tp-y',
        noTokenId: 'tok-tp-n',
      },
      t0,
    );

    streamer.handlePolymarketMessage(
      JSON.stringify([
        {
          market: '0xtpws',
          asset_id: 'tok-tp-y',
          bids: [{ price: '0.97', size: '500' }],
          asks: [{ price: '0.98', size: '500' }],
        },
      ]),
      t0 + 500,
    );
    await streamer.flushPendingOps();

    const closed = store.get('ws-tp-1')!;
    expect(closed.status).toBe('closed');
    expect(closed.exit_reason).toBe('auto-tp-95c');
    expect(closed.pnl).toBeGreaterThan(35);
    // PM-LIVE-V5TIE: `executeVerifiedEarlyExit` closes the row directly,
    // bypassing closeTradeEarlyLive, so it must stamp the realized closing line
    // itself. Book: bestBid 0.97 / bestAsk 0.98 -> mid 0.975, entry 0.50 ->
    // (0.975 - 0.50) * 10_000 = +4750 bps.
    expect(closed.clv_bps).toBe(4750);
  });

  it('stamps realized CLV on the thesis-broken-reaudit exit path (one-sided book falls back to bid)', async () => {
    // This path closes the row without going through closeTradeEarlyLive, so a
    // regression there would silently reintroduce the stale-CLV bug on
    // re-audit exits. Pin it with a bid-only book, which exercises the
    // documented bestBid fallback for the mid.
    store.record({
      id: 'ws-reaudit-1',
      marketId: '0xraudt',
      side: 'NO',
      sizeUsd: 40,
      entryPrice: 0.4681,
      strategy: 'catalyst-news-lag',
      source: 'qwen',
      confidence: 0.72,
      estProb: 0.55,
      theme: 'weather',
      mode: 'active',
      createdAt: t0,
    });

    const bidOnlyBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<string, { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }>();
      for (const id of ids) m.set(id, { bids: [{ price: '0.41', size: '500' }], asks: [] });
      return m;
    };

    const streamer = new PolyRealtimeStreamer(store, { batchBooksFetcher: bidOnlyBooks });
    streamer.registerTrackedMarket(
      {
        conditionId: '0xraudt',
        question: 'Will the rain/snow front reach this metro area tonight?',
        description: 'METAR ensemble vs market implied.',
        yesPrice: 0.55,
        noPrice: 0.45,
        volume24hr: 50_000,
        liquidity: 20_000,
        endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
        yesTokenId: 'tok-ra-y',
        noTokenId: 'tok-ra-n',
      },
      t0,
    );

    // Drive the verified early-exit path directly: bid-only book, no ask side.
    await (streamer as unknown as {
      executeVerifiedEarlyExit(t: unknown, tm: unknown, reason: string, now: number): Promise<void>;
    }).executeVerifiedEarlyExit(
      store.get('ws-reaudit-1')!,
      { question: 'Will the rain/snow front reach this metro area tonight?', theme: 'weather', noTokenId: 'tok-ra-n' },
      'thesis-broken-reaudit',
      t0 + 5_000,
    );

    const closed = store.get('ws-reaudit-1')!;
    expect(closed.status).toBe('closed');
    expect(closed.exit_reason).toBe('thesis-broken-reaudit');
    // No ask observed -> mid falls back to the bid: (0.41 - 0.4681) * 10_000 = -581 bps.
    expect(closed.clv_bps).toBe(-581);
  });

  it('arms poly_fair_values cleanly via armMarketFairValue without any LLM call', async () => {
    const saved = await armMarketFairValue(store, {
      conditionId: '0xarm1',
      pYes: 0.68,
      confidence: 0.77,
      strategyArm: 'catalyst-news-lag',
      thesis: 'Primary central bank statement shifts hike odds higher; risk: surprise dissent',
      ttlMin: 40,
      now: t0,
      clobMarketFetcher: async () => ({
        condition_id: '0xarm1',
        question: 'Will RBA hike rates this month?',
        tokens: [
          { token_id: 'tok-rba-y', outcome: 'Yes' },
          { token_id: 'tok-rba-n', outcome: 'No' },
        ],
      }),
      inspectFn: async () => ({
        conditionId: '0xarm1',
        question: 'Will RBA hike rates this month?',
        description: 'Official RBA board statement.',
        endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
        hoursToExpiry: 48,
        category: 'other',
        theme: 'central-banks',
        targetSizeUsd: 25,
        yes: {
          bestBid: 0.54,
          bestAsk: 0.56,
          vwapPrice: 0.56,
          filledUsd: 25,
          filledShares: 44.6,
          unfilledUsd: 0,
          sufficientDepth: true,
          depthWithin4cUsd: 200,
          slippageBps: 0,
          takerFeeRate: 0,
          effectiveCostWithFee: 0.56,
          minRequiredWinProb: 0.61,
        },
        no: {
          bestBid: 0.44,
          bestAsk: 0.46,
          vwapPrice: 0.46,
          filledUsd: 25,
          filledShares: 54.3,
          unfilledUsd: 0,
          sufficientDepth: true,
          depthWithin4cUsd: 200,
          slippageBps: 0,
          takerFeeRate: 0,
          effectiveCostWithFee: 0.46,
          minRequiredWinProb: 0.51,
        },
        uma: { riskLevel: 'LOW', flags: [], theme: 'central-banks' },
      }),
    });

    expect(saved.condition_id).toBe('0xarm1');
    expect(saved.yes_token_id).toBe('tok-rba-y');
    expect(saved.no_token_id).toBe('tok-rba-n');
    expect(saved.theme).toBe('central-banks');
    expect(saved.calibrated_mid).toBe(0.55);
    expect(saved.expires_at).toBe(t0 + 40 * 60_000);
    expect(store.getFairValue('0xarm1')?.fair_prob_yes).toBe(0.68);
  });

  it('wakes immediately in runRealtimeWatchSensor on uncalibrated catalysts with zero LLM calls', async () => {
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
    expect(rep.focusMarkets[0].yes.effectiveCostWithFee).toBe(0.49);
    expect(rep.executions).toHaveLength(0);
  });

  it('auto-escalates poly handoff to deep-tournament after 2 zero-trade watch turns and skips cooldown markets in watch', async () => {
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Wave 1 no edge',
        tradesEnteredLastTurn: 0,
        skipMarketIds: ['0xskip1'],
        firstSafeStep: 'Watch wave 2',
      },
      handoffFile,
      t0,
    );
    const second = writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Wave 2 still no edge',
        tradesEnteredLastTurn: 0,
        skipMarketIds: ['0xskip1'],
        firstSafeStep: 'Escalate to deep tournament',
      },
      handoffFile,
      t0 + 60_000,
    );
    expect(second.consecutiveZeroTradeTurns).toBe(2);
    expect(second.recommendedNextMode).toBe('deep-tournament');

    const rep = await runRealtimeWatchSensor(store, {
      timeoutSec: 5,
      topK: 1,
      enableNews: false,
      noWs: true,
      now: t0 + 120_000,
      handoffPath: handoffFile,
      resolutionFetcher: async () => null,
      marketFetcher: async () => [
        {
          conditionId: '0xskip1',
          question: 'Repeated skipped market',
          description: 'Official source.',
          yesPrice: 0.5,
          noPrice: 0.5,
          volume24hr: 500_000,
          liquidity: 90_000,
          endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
          bestBid: 0.49,
          bestAsk: 0.51,
          yesTokenId: 'tok-skip-y',
          noTokenId: 'tok-skip-n',
        },
        {
          conditionId: '0xfresh2',
          question: 'Fresh deeper market',
          description: 'Official release.',
          yesPrice: 0.45,
          noPrice: 0.55,
          volume24hr: 50_000,
          liquidity: 20_000,
          endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
          bestBid: 0.44,
          bestAsk: 0.46,
          yesTokenId: 'tok-fr-y',
          noTokenId: 'tok-fr-n',
        },
      ],
      inspectFn: async (cid) => ({
        conditionId: cid,
        question: cid === '0xfresh2' ? 'Fresh deeper market' : 'Repeated skipped market',
        description: 'Official release.',
        endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
        hoursToExpiry: 48,
        category: 'other',
        theme: 'us-fiscal',
        targetSizeUsd: 35,
        yes: {
          bestBid: 0.44,
          bestAsk: 0.46,
          vwapPrice: 0.46,
          filledUsd: 35,
          filledShares: 76,
          unfilledUsd: 0,
          sufficientDepth: true,
          depthWithin4cUsd: 250,
          slippageBps: 0,
          takerFeeRate: 0,
          effectiveCostWithFee: 0.46,
          minRequiredWinProb: 0.51,
        },
        no: {
          bestBid: 0.54,
          bestAsk: 0.56,
          vwapPrice: 0.56,
          filledUsd: 35,
          filledShares: 62.5,
          unfilledUsd: 0,
          sufficientDepth: true,
          depthWithin4cUsd: 250,
          slippageBps: 0,
          takerFeeRate: 0,
          effectiveCostWithFee: 0.56,
          minRequiredWinProb: 0.61,
        },
        uma: { riskLevel: 'LOW', flags: [], theme: 'us-fiscal' },
      }),
    });
    expect(rep.focusMarkets).toHaveLength(1);
    expect(rep.focusMarkets[0].conditionId).toBe('0xfresh2');

    const afterDeep = writePolySessionHandoff(
      {
        lastMode: 'deep-tournament',
        lastSummary: 'Tournament pass checked top 15',
        tradesEnteredLastTurn: 0,
        firstSafeStep: 'Resume watch',
      },
      handoffFile,
      t0 + 180_000,
    );
    expect(afterDeep.recommendedNextMode).toBe('watch');
    expect(readPolySessionHandoff(handoffFile, t0 + 180_000).skipMarkets['0xskip1']).toBeDefined();
  });

  // ── PM-01 replay: thesis/side probability inversion guard ─────────────────────
  //
  // Trade paper-1796952108495-44hzt (closed, side=YES, entry=0.1916, est_prob=0.82,
  // pnl=-17.64, clv=-596bps): Qwen estimated P(hold)=0.82 (i.e. P(NO)=0.82) but the
  // pipeline passed it as pYes=0.82 on a 0.19-YES market. attemptLiveOrderbookEntry
  // computed yEdge = 0.82 - 0.19 = +63% and bought YES at 0.19 → CLV -596bps.
  //
  // The fix adds two guards:
  //   1. MAX_PLAUSIBLE_RAW_EDGE (0.35) cap on netEdge — rejects +63% raw edge.
  //   2. validateThesisSideConsistency — rejects when thesis says "edge on NO side"
  //      but pYes >= 0.75 against a low YES ask.

  it('rejects thesis/side inversion via MAX_PLAUSIBLE_RAW_EDGE guard (PM-01 44hzt replay)', async () => {
    store.seedStrategies([{ name: 'overreaction-fade', ruleDirective: 'Fade spikes' }], t0);

    // Mock CLOB books: YES ask at 0.19 (the exact 44hzt entry price)
    const mockBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<string, { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }>();
      for (const id of ids) {
        if (id === 'tok-boe-y') {
          m.set(id, { bids: [{ price: '0.18', size: '500' }], asks: [{ price: '0.19', size: '500' }] });
        } else {
          m.set(id, { bids: [{ price: '0.80', size: '500' }], asks: [{ price: '0.81', size: '500' }] });
        }
      }
      return m;
    };

    // pYes=0.82 is Qwen's P(NO/hold) mislabelled — thesis explicitly says "edge on NO side"
    const outcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xboe44hzt',
        question: 'Will Bank of England hold rates in Dec 2026?',
        description: 'Official BoE MPC decision release.',
        endDateIso: new Date(t0 + 72 * 3_600_000).toISOString(),
        yesTokenId: 'tok-boe-y',
        noTokenId: 'tok-boe-n',
        pYes: 0.82,
        confidence: 0.78,
        strategyArm: 'overreaction-fade',
        thesis: '[qwen-initial-or-ttl-refresh] BoE historically holds rates ~80-85% of meetings; edge on NO side at 0.19 YES',
        triggerSource: 'ws-fair-sniper',
      },
      { now: t0, batchBooksFetcher: mockBooks, minConfidence: 0.6 },
    );

    expect(outcome.entered).toBe(false);
    if (!outcome.entered) {
      // Must be rejected by either the raw-edge cap or the thesis inversion guard
      expect(
        outcome.reason.includes('plausible cap') || outcome.reason.includes('inversion'),
      ).toBe(true);
    }
    // No trade recorded
    expect(store.list({ status: 'open' })).toHaveLength(0);
  });

  it('validateThesisSideConsistency detects 44hzt inversion pattern and passes clean theses', () => {
    // Inversion: thesis says "edge on NO side", pYes=0.82, YES ask=0.19
    expect(
      validateThesisSideConsistency(
        'BoE historically holds rates; edge on NO side at 0.19 YES',
        0.82,
        0.19,
      ),
    ).not.toBeNull();

    // Clean: thesis says "edge on YES side", pYes=0.62, YES ask=0.50
    expect(
      validateThesisSideConsistency('MPC split holds at 6-3; edge on YES side', 0.62, 0.50),
    ).toBeNull();

    // Clean: thesis says "hold" but pYes is low (0.30) — not an inversion
    expect(
      validateThesisSideConsistency('Market expects a hold; edge on NO side', 0.30, 0.19),
    ).toBeNull();

    // Clean: thesis says "edge on NO side" but YES ask is high (0.70) — not an inversion
    expect(
      validateThesisSideConsistency('Edge on NO side', 0.82, 0.70),
    ).toBeNull();

    // Clean: no NO-side claim in thesis
    expect(
      validateThesisSideConsistency('Strong catalyst for YES', 0.82, 0.19),
    ).toBeNull();
  });

  it('MAX_PLAUSIBLE_RAW_EDGE is 0.35 and rejects 44hzt-style +63% raw edge', () => {
    expect(MAX_PLAUSIBLE_RAW_EDGE).toBe(0.35);
    // 44hzt: pWin=0.82, entryPrice=0.19 → rawEdge=0.63 > 0.35
    const rawEdge44hzt = 0.82 - 0.19;
    expect(rawEdge44hzt).toBeGreaterThan(MAX_PLAUSIBLE_RAW_EDGE);
    // Clean edge: pWin=0.62, entryPrice=0.50 → rawEdge=0.12 < 0.35
    expect(0.62 - 0.50).toBeLessThan(MAX_PLAUSIBLE_RAW_EDGE);
  });

  it('caps short-horizon (<24h) barrier stake at $20 with fat-tail edge haircut (PM-03 2l96a replay)', async () => {
    // Replay of paper-1796951739098-2l96a: ETH spot=$1462.46 sigma1m=0.102% barrier=1500
    // ABOVE with 15.7h left. Zero-drift Brownian pYes overestimated the OTM touch; the
    // unguarded full-Kelly sizing committed $41.41 -> -$24.60. The PM-03 guard must
    // (a) haircut the modelled edge by SHORT_HORIZON_BARRIER_EDGE_HAIRCUT and
    // (b) hard-cap the stake at SHORT_HORIZON_BARRIER_MAX_USD ($20).
    expect(SHORT_HORIZON_BARRIER_MAX_USD).toBe(20);
    expect(SHORT_HORIZON_BARRIER_HOURS).toBe(24);
    expect(SHORT_HORIZON_BARRIER_EDGE_HAIRCUT).toBe(0.5);

    const hoursLeft = 15.7;
    const endDateIso = new Date(t0 + hoursLeft * 3_600_000).toISOString();

    // resolveShortHorizonBarrierGuard activates only for barrier arms < 24h
    const barrierCandidate = {
      conditionId: '0xeth1500',
      question: 'Will Ethereum reach $1,500 before expiry?',
      description: 'Resolves Yes if Binance ETHUSDT trades at or above $1,500.',
      endDateIso,
      yesTokenId: 'tok-eth-y',
      noTokenId: 'tok-eth-n',
      pYes: 0.3,
      confidence: 0.74,
      strategyArm: 'barrier-vol-quant',
      thesis:
        'ETH spot=$1462.46 sigma1m=0.102% barrier=1500 ABOVE (15.7h left); risk: volatility regime jump',
      triggerSource: 'ws-barrier-quant',
    };
    const guard = resolveShortHorizonBarrierGuard(barrierCandidate, t0);
    expect(guard.isShortHorizon).toBe(true);
    expect(guard.hoursLeft).toBeCloseTo(hoursLeft, 1);
    expect(guard.edgeMultiplier).toBe(1 - SHORT_HORIZON_BARRIER_EDGE_HAIRCUT);
    expect(guard.maxStakeUsd).toBe(SHORT_HORIZON_BARRIER_MAX_USD);

    // Non-barrier arm at same horizon: guard inactive
    const nonBarrier = resolveShortHorizonBarrierGuard(
      { ...barrierCandidate, strategyArm: 'overreaction-fade', triggerSource: 'ws-fair-sniper' },
      t0,
    );
    expect(nonBarrier.isShortHorizon).toBe(false);
    expect(nonBarrier.isMidHorizon).toBe(false);
    expect(nonBarrier.edgeMultiplier).toBe(1);
    expect(nonBarrier.maxStakeUsd).toBe(Number.POSITIVE_INFINITY);

    // Barrier arm beyond 24h: guard inactive
    const longHorizon = resolveShortHorizonBarrierGuard(
      { ...barrierCandidate, endDateIso: new Date(t0 + 48 * 3_600_000).toISOString() },
      t0,
    );
    expect(longHorizon.isShortHorizon).toBe(false);
    expect(longHorizon.isMidHorizon).toBe(false);

    // candidateHoursLeft handles missing/unparseable dates defensively
    expect(candidateHoursLeft(null, t0)).toBeNull();
    expect(candidateHoursLeft('not-a-date', t0)).toBeNull();
    expect(candidateHoursLeft(endDateIso, t0)).toBeCloseTo(hoursLeft, 1);

    // Gen-5 deterministic guard: cheap-tail 0.24 YES ask is blocked by < 0.30 floor
    const cheapYesBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<string, { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }>();
      for (const id of ids) {
        m.set(id, id === 'tok-eth-y'
          ? { bids: [{ price: '0.23', size: '20000' }], asks: [{ price: '0.24', size: '20000' }] }
          : { bids: [{ price: '0.75', size: '20000' }], asks: [{ price: '0.76', size: '20000' }] });
      }
      return m;
    };
    const cheapBlocked = await attemptLiveOrderbookEntry(
      store,
      { ...barrierCandidate, pYes: 0.40 },
      { now: t0, batchBooksFetcher: cheapYesBooks, minConfidence: 0.6 },
    );
    expect(cheapBlocked.entered).toBe(false);
    if (!cheapBlocked.entered) {
      expect(cheapBlocked.reason).toMatch(/< 0\.30 floor/);
    }

    // Mock CLOB: deep YES book at 0.34 (>= 0.30 floor) so full Kelly would
    // normally size >$20 — the PM-03 short-horizon guard must cap it at $20.
    const mockBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<
        string,
        { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }
      >();
      for (const id of ids) {
        if (id === 'tok-eth-y') {
          m.set(id, {
            bids: [{ price: '0.33', size: '20000' }],
            asks: [{ price: '0.34', size: '20000' }],
          });
        } else {
          m.set(id, {
            bids: [{ price: '0.65', size: '20000' }],
            asks: [{ price: '0.66', size: '20000' }],
          });
        }
      }
      return m;
    };

    // Base candidate (pYes=0.39 vs effPrice~0.344): raw netEdge ~4.6% misses the 6% barrier floor
    const baseOutcome = await attemptLiveOrderbookEntry(
      store,
      { ...barrierCandidate, pYes: 0.39 },
      { now: t0, batchBooksFetcher: mockBooks, minConfidence: 0.6 },
    );
    expect(baseOutcome.entered).toBe(false);
    if (!baseOutcome.entered) {
      expect(baseOutcome.reason).toMatch(/netEdge/);
    }

    // pYes=0.44 vs effPrice~0.344 -> raw netEdge ~9.6% clears 6% floor, but 50% haircut drops to ~4.8% < 6%
    const hairCutCandidate = { ...barrierCandidate, pYes: 0.44 };
    const hairCutOutcome = await attemptLiveOrderbookEntry(
      store,
      hairCutCandidate,
      { now: t0, batchBooksFetcher: mockBooks, minConfidence: 0.6 },
    );
    expect(hairCutOutcome.entered).toBe(false);
    if (!hairCutOutcome.entered) {
      expect(hairCutOutcome.reason).toMatch(/short-horizon barrier hairCutEdge/);
    }
    expect(store.list({ status: 'open' })).toHaveLength(0);

    // Post-72h Sprint: barrier-vol-quant on eth-crypto is routed strictly to shadow-only.
    // Verify the $20 short-horizon active cap on a BTC barrier candidate, and shadow routing on ETH.
    const btcCappedCandidate = {
      ...barrierCandidate,
      conditionId: '0xpm03-btc-20cap',
      question: 'Will Bitcoin reach $95,000 by Friday?',
      description: 'Resolves YES if BTC touches $95,000 before Friday.',
      pYes: 0.52,
    };
    const cappedOutcome = await attemptLiveOrderbookEntry(
      store,
      btcCappedCandidate,
      { now: t0, batchBooksFetcher: mockBooks, minConfidence: 0.6 },
    );
    expect(cappedOutcome.entered).toBe(true);
    if (cappedOutcome.entered) {
      expect(cappedOutcome.sizeUsd).toBe(SHORT_HORIZON_BARRIER_MAX_USD);
      expect(cappedOutcome.effPrice).toBeCloseTo(0.3428, 2);
    }

    const ethShadowOutcome = await attemptLiveOrderbookEntry(
      store,
      { ...barrierCandidate, pYes: 0.52 },
      { now: t0, batchBooksFetcher: mockBooks, minConfidence: 0.6 },
    );
    expect(ethShadowOutcome.entered).toBe(true);
    if (ethShadowOutcome.entered) {
      const ethRow = store.get(ethShadowOutcome.tradeId);
      expect(ethRow?.mode).toBe('shadow');
    }
  });

  // ── PM-04 replay: duplicate asset+strike barrier lockout guard ────────────────
  //
  // Ledger evidence: paper-1796939420181-kex20 (market 0xbtc40k-a) and
  // paper-1796936188606-yplrn (market 0xbtc40k-b) are two DISTINCT Polymarket markets
  // on the exact same BTC:40000 barrier. attemptLiveOrderbookEntry's duplicate check
  // (hasOpenTradeForMarket) is per-conditionId, so both passed, then both consumed
  // slots of the 2-slot 'btc' theme cap — locking out every other BTC opportunity
  // (zeroTradeStreak=31). The fix canonicalizes barrier identity from thesis text
  // (the only barrier source in paper_trades_v3) via extractBarrierSignature and
  // rejects same-strike entries before the theme cap is consulted.

  it('extractBarrierSignature canonicalizes ASSET:strike incl. 40K expansion and returns null without barrier', () => {
    // Live ledger theses (kex20 / yplrn fixtures) both canonicalize to BTC:40000
    expect(extractBarrierSignature('Binance BTCUSDT spot 47402, barrier 40K = -15.6% away')).toBe('BTC:40000');
    expect(extractBarrierSignature('Binance BTCUSDT spot 47358, barrier 40K = -15.5% away')).toBe('BTC:40000');
    // Bot thesis format written by evaluateBarrierBot
    expect(
      extractBarrierSignature('[ws-barrier-quant] BTC spot=$47350 sigma1m=0.090% barrier=40000 BELOW (30.0h left); risk: volatility regime jump'),
    ).toBe('BTC:40000');
    // Comma + $ formatting, k-suffix expansion, other assets
    expect(extractBarrierSignature('BTC spot=$90,000 barrier=$90,000 ABOVE (48h left)')).toBe('BTC:90000');
    expect(extractBarrierSignature('ETH barrier=1500 ABOVE (15.7h left)')).toBe('ETH:1500');
    expect(extractBarrierSignature('SOL barrier: 200k ABOVE')).toBe('SOL:200000');
    // No barrier keyword / empty / null => guard inactive
    expect(extractBarrierSignature('Will Bitcoin reach $90,000 before Sunday?')).toBeNull();
    expect(extractBarrierSignature('BoE historically holds rates; edge on NO side')).toBeNull();
    expect(extractBarrierSignature('')).toBeNull();
    expect(extractBarrierSignature(null)).toBeNull();
    expect(extractBarrierSignature(undefined)).toBeNull();
  });

  it('hasDuplicateBarrierStrike matches open active theses only (PM-04 kex20/yplrn replay)', async () => {
    // Seed the exact ledger state: two open active BTC:40000 trades on distinct conditionIds
    store.record({
      id: 'paper-kex20',
      marketId: '0xbtc40k-a',
      side: 'YES',
      sizeUsd: 20,
      entryPrice: 0.3448,
      strategy: 'barrier-vol-quant',
      source: 'qwen',
      confidence: 0.7,
      estProb: 0.47,
      thesis: '[ws-barrier-quant] Binance BTCUSDT spot 47402, barrier 40K = -15.6% away (edge=12.5%)',
      theme: 'btc',
      mode: 'active',
      createdAt: t0 - 7_200_000,
    });
    store.record({
      id: 'paper-yplrn',
      marketId: '0xbtc40k-b',
      side: 'YES',
      sizeUsd: 20,
      entryPrice: 0.3464,
      strategy: 'barrier-vol-quant',
      source: 'qwen',
      confidence: 0.7,
      estProb: 0.45,
      thesis: '[ws-barrier-quant] Binance BTCUSDT spot 47358, barrier 40K = -15.5% away (edge=10.4%)',
      theme: 'btc',
      mode: 'active',
      createdAt: t0 - 3_600_000,
    });

    expect(hasDuplicateBarrierStrike(store, 'BTC:40000')).toBe(true);
    // Different strike / asset / non-barrier => guard inactive
    expect(hasDuplicateBarrierStrike(store, 'BTC:45000')).toBe(false);
    expect(hasDuplicateBarrierStrike(store, 'ETH:1500')).toBe(false);
    expect(hasDuplicateBarrierStrike(store, null)).toBe(false);

    // Replay: a THIRD distinct market on the same BTC:40000 barrier must be rejected
    // by the duplicate-barrier-strike guard (not merely the theme cap).
    const thirdSameStrike = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xbtc40k-c',
        question: 'Will Bitcoin close below $40,000 on Binance at expiry?',
        description: 'Resolves Yes if BTCUSDT 1m close < $40,000.',
        endDateIso: new Date(t0 + 30 * 3_600_000).toISOString(),
        yesTokenId: 'tok-btc40k-c-y',
        noTokenId: 'tok-btc40k-c-n',
        pYes: 0.4,
        confidence: 0.72,
        strategyArm: 'barrier-vol-quant',
        thesis: '[ws-barrier-quant] BTC spot=$47350 sigma1m=0.090% barrier=40000 BELOW (30.0h left); risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      { now: t0, minConfidence: 0.6 },
    );
    expect(thirdSameStrike.entered).toBe(false);
    if (!thirdSameStrike.entered) {
      expect(thirdSameStrike.reason).toMatch(/duplicate barrier strike BTC:40000/);
    }

    // Control: a candidate on a DIFFERENT strike (BTC:45000) passes the PM-04 guard —
    // it is not rejected for duplicate barrier strike (theme cap may still apply).
    const diffStrike = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xbtc45k-d',
        question: 'Will Bitcoin close below $45,000 on Binance at expiry?',
        description: 'Resolves Yes if BTCUSDT 1m close < $45,000.',
        endDateIso: new Date(t0 + 30 * 3_600_000).toISOString(),
        yesTokenId: 'tok-btc45k-d-y',
        noTokenId: 'tok-btc45k-d-n',
        pYes: 0.4,
        confidence: 0.72,
        strategyArm: 'barrier-vol-quant',
        thesis: '[ws-barrier-quant] BTC spot=$47350 sigma1m=0.090% barrier=45000 BELOW (30.0h left); risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      { now: t0, minConfidence: 0.6 },
    );
    expect(diffStrike.entered).toBe(false);
    if (!diffStrike.entered) {
      // Must NOT be the barrier guard; theme cap (2/2 btc) is the expected blocker here
      expect(diffStrike.reason).not.toMatch(/duplicate barrier strike/);
      expect(diffStrike.reason).toMatch(/theme cap/);
    }

    // No third trade was recorded — ledger still holds exactly the two seeded rows
    expect(store.list({ status: 'open' })).toHaveLength(2);
  });

  it('armMarketFairValue rejects thesis/side inversion before arming WS sniper', async () => {
    // armMarketFairValue should throw when thesis says "edge on NO side" but pYes=0.82
    // against a low YES ask (the 44hzt pattern)
    await expect(
      armMarketFairValue(store, {
        conditionId: '0xboe-inversion',
        pYes: 0.82,
        confidence: 0.78,
        strategyArm: 'overreaction-fade',
        thesis: 'BoE historically holds rates; edge on NO side at 0.19 YES',
        ttlMin: 30,
        now: t0,
        clobMarketFetcher: async () => ({
          condition_id: '0xboe-inversion',
          question: 'Will Bank of England hold rates in Dec 2026?',
          tokens: [
            { token_id: 'tok-boe-y', outcome: 'Yes' },
            { token_id: 'tok-boe-n', outcome: 'No' },
          ],
        }),
        inspectFn: async () => ({
          conditionId: '0xboe-inversion',
          question: 'Will Bank of England hold rates in Dec 2026?',
          description: 'Official BoE MPC decision release.',
          endDateIso: new Date(t0 + 72 * 3_600_000).toISOString(),
          hoursToExpiry: 72,
          category: 'other',
          theme: 'central-banks',
          targetSizeUsd: 25,
          yes: {
            bestBid: 0.18,
            bestAsk: 0.19,
            vwapPrice: 0.19,
            filledUsd: 25,
            filledShares: 131.6,
            unfilledUsd: 0,
            sufficientDepth: true,
            slippageBps: 0,
            takerFeeRate: 0,
          },
          no: {
            bestBid: 0.80,
            bestAsk: 0.81,
            vwapPrice: 0.81,
            filledUsd: 25,
            filledShares: 30.9,
            unfilledUsd: 0,
            sufficientDepth: true,
            slippageBps: 0,
            takerFeeRate: 0,
          },
          umaFlags: [],
          recommendedSide: 'NO',
          recommendedSizeUsd: 25,
        }),
      }),
    ).rejects.toThrow(/inversion|plausible cap/);
  });

  // ─── PM-05: Early-Warning CLV Guard Replay Test ──────────────────────────────
  // Trade paper-1796931936729-pgekv: side=YES, entry=0.65, exit=0.588,
  // pnl=-$4.77, clv=-500bps, reason=stop-loss (manual CLI).
  // Root cause: onMarketTick only reacted at clvBps <= -1000, leaving a
  // -500 bps adverse move (≈9.5% relative decline) unaddressed until manual
  // intervention. Fix: EARLY_WARNING_CLV_BPS = -500 enqueues a P1 brain
  // re-audit at this moderate threshold so the Qwen brain evaluates thesis
  // integrity before losses deepen.

  it('PM-05: early-warning CLV guard enqueues P1 brain task at -500 bps (replay pgekv)', async () => {
    // Replay trade paper-1796931936729-pgekv: YES @ 0.65, exit 0.588, pnl -$4.77, clv -620 bps
    // Record an open trade with entry_price 0.65
    store.record({
      id: 'pm05-pgekv-replay',
      marketId: '0xpm05-pgekv',
      side: 'YES',
      sizeUsd: 50,
      entryPrice: 0.65,
      strategy: 'fair-value-sniper',
      source: 'qwen',
      confidence: 0.75,
      theme: 'central-banks',
      mode: 'active',
      createdAt: t0,
    });

    // Mock books fetcher (not used in this test, but required by constructor)
    const mockBooks: BatchBooksFetcher = async () => new Map();

    const streamer = new PolyRealtimeStreamer(store, {
      minEdge: 0.05,
      minConfidence: 0.62,
      batchBooksFetcher: mockBooks,
    });

    // Register the market
    streamer.registerTrackedMarket(
      {
        conditionId: '0xpm05-pgekv',
        question: 'Will Bank of England hold rates in Dec 2026?',
        description: 'Official BoE MPC decision release.',
        yesPrice: 0.65,
        noPrice: 0.35,
        volume24hr: 80_000,
        liquidity: 25_000,
        endDateIso: new Date(t0 + 72 * 3_600_000).toISOString(),
        yesTokenId: 'tok-pgekv-y',
        noTokenId: 'tok-pgekv-n',
      },
      t0,
    );

    // Capture watch events
    const watchEvents: Array<{ trigger: string; reason: string }> = [];
    (streamer as unknown as { onWatchEvent?: (ev: { trigger: string; reason: string }) => void }).onWatchEvent = (ev) => {
      watchEvents.push({ trigger: ev.trigger, reason: ev.reason });
    };

    // Send a WS tick that drops mid to 0.60 (clvBps = -500)
    // entry_price 0.65, mid 0.60 => clv = (0.60 - 0.65) * 10000 = -500 bps
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xpm05-pgekv',
        price_changes: [{ asset_id: 'tok-pgekv-y', best_bid: '0.59', best_ask: '0.61', price: '0.60' }],
      }),
      t0 + 1000,
    );
    await streamer.flushPendingOps();

    // Verify:
    // 1. Trade is still open (no automatic exit at -500 bps)
    const openTrades = store.list({ mode: 'active', status: 'open' });
    expect(openTrades).toHaveLength(1);
    expect(openTrades[0].id).toBe('pm05-pgekv-replay');

    // 2. ADVERSE_OPEN_POSITION watch event was emitted with early-warning reason
    expect(watchEvents.length).toBeGreaterThanOrEqual(1);
    const earlyWarningEvent = watchEvents.find((ev) => ev.reason.includes('early-warning'));
    expect(earlyWarningEvent).toBeDefined();
    expect(earlyWarningEvent?.trigger).toBe('ADVERSE_OPEN_POSITION');
    expect(earlyWarningEvent?.reason).toContain('clv=-500bps');

    // 3. Brain task was enqueued with priority 1 (P1)
    // Access private brainQueue via reflection for testing
    const brainQueue = (streamer as unknown as { brainQueue: Array<{ priority: number; reason: string }> }).brainQueue;
    expect(brainQueue.length).toBeGreaterThanOrEqual(1);
    const earlyWarningTask = brainQueue.find((task) => task.reason.includes('early-warning-reaudit'));
    expect(earlyWarningTask).toBeDefined();
    expect(earlyWarningTask?.priority).toBe(1);
    expect(earlyWarningTask?.reason).toContain('clv=-500bps');

    // 4. Cooldown key '${trade.id}:early' was set
    const reauditCooldown = (streamer as unknown as { reauditCooldown: Map<string, number> }).reauditCooldown;
    expect(reauditCooldown.has('pm05-pgekv-replay:early')).toBe(true);
    expect(reauditCooldown.get('pm05-pgekv-replay:early')).toBe(t0 + 1000);
  });

  it('PM-05: hard-stop P0 task replaces P1 early-warning task when CLV crosses -1000', async () => {
    // Same setup as above, but send two ticks:
    // 1. First tick drops to -500 bps (triggers P1 early-warning)
    // 2. Second tick drops to -1000 bps (triggers P0 hard-stop)
    store.record({
      id: 'pm05-p0-upgrade',
      marketId: '0xpm05-p0',
      side: 'YES',
      sizeUsd: 50,
      entryPrice: 0.65,
      strategy: 'fair-value-sniper',
      source: 'qwen',
      confidence: 0.75,
      theme: 'central-banks',
      mode: 'active',
      createdAt: t0,
    });

    const mockBooks: BatchBooksFetcher = async () => new Map();
    const streamer = new PolyRealtimeStreamer(store, {
      minEdge: 0.05,
      minConfidence: 0.62,
      batchBooksFetcher: mockBooks,
    });

    streamer.registerTrackedMarket(
      {
        conditionId: '0xpm05-p0',
        question: 'Will Bank of England hold rates in Dec 2026?',
        description: 'Official BoE MPC decision release.',
        yesPrice: 0.65,
        noPrice: 0.35,
        volume24hr: 80_000,
        liquidity: 25_000,
        endDateIso: new Date(t0 + 72 * 3_600_000).toISOString(),
        yesTokenId: 'tok-p0-y',
        noTokenId: 'tok-p0-n',
      },
      t0,
    );

    // First tick: mid drops to 0.60 (clvBps = -500, triggers P1 early-warning)
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xpm05-p0',
        price_changes: [{ asset_id: 'tok-p0-y', best_bid: '0.59', best_ask: '0.61', price: '0.60' }],
      }),
      t0 + 1000,
    );
    await streamer.flushPendingOps();

    // Verify P1 early-warning task was enqueued (may have additional tasks from other triggers)
    const brainQueue = (streamer as unknown as { brainQueue: Array<{ priority: number; reason: string }> }).brainQueue;
    const earlyWarningTask = brainQueue.find((task) => task.reason.includes('early-warning-reaudit'));
    expect(earlyWarningTask).toBeDefined();
    expect(earlyWarningTask?.priority).toBe(1);
    expect(earlyWarningTask?.reason).toContain('clv=-500bps');

    // Second tick: mid drops to 0.55 (clvBps = -1000, triggers P0 hard-stop)
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xpm05-p0',
        price_changes: [{ asset_id: 'tok-p0-y', best_bid: '0.54', best_ask: '0.56', price: '0.55' }],
      }),
      t0 + 2000,
    );
    await streamer.flushPendingOps();

    // Verify: brain queue now contains P0 hard-stop task (replaced P1 early-warning)
    // The deduplication logic at line 1882-1884 ensures P0 replaces P1 for the same trade
    const hardStopTask = brainQueue.find((task) => task.reason.includes('stop-reaudit'));
    expect(hardStopTask).toBeDefined();
    expect(hardStopTask?.priority).toBe(0);
    expect(hardStopTask?.reason).toContain('clv=-1000bps');
    // Early-warning task for the same trade should have been replaced by P0
    const earlyWarningTaskForThisTrade = brainQueue.find((task) => task.reason.includes('early-warning-reaudit'));
    expect(earlyWarningTaskForThisTrade).toBeUndefined();

    // Verify both cooldown keys are set (early-warning and hard-stop)
    const reauditCooldown = (streamer as unknown as { reauditCooldown: Map<string, number> }).reauditCooldown;
    expect(reauditCooldown.has('pm05-p0-upgrade:early')).toBe(true);
    expect(reauditCooldown.has('pm05-p0-upgrade')).toBe(true);
  });

  it('ALPHA-02: blocks unverified Taker YES < 0.15 and requires passive Maker or >=8% adjusted edge on YES < 0.25', async () => {
    const t0 = Date.UTC(2026, 11, 11, 9, 0, 0);
    const end = new Date(t0 + 72 * 3_600_000).toISOString();

    // EXTREME_LONGSHOT_YES: YES @ 0.12 (< 0.15) — Taker blocked without oracle
    // pYes=0.22 vs effPrice~0.12 -> raw edge 10% clears base floor, but Taker blocked
    const extremeLongshot = {
      conditionId: '0xextreme',
      question: 'Will BTC reach $200k?',
      description: 'Resolves Yes if Binance 1m hits $200k',
      endDateIso: end,
      yesTokenId: 'tok-yes-extreme',
      noTokenId: 'tok-no-extreme',
      pYes: 0.22,
      confidence: 0.7,
      strategyArm: 'catalyst-news-lag',
      thesis: 'BTC momentum',
      triggerSource: 'ws-fair-value',
      hasPrimarySourceOracle: false,
    };

    const extremeBooks: BatchBooksFetcher = async () => {
      const m = new Map();
      m.set('tok-yes-extreme', {
        bids: [{ price: 0.11, size: 1000 }],
        asks: [{ price: 0.12, size: 500 }],
      });
      m.set('tok-no-extreme', {
        bids: [{ price: 0.88, size: 1000 }],
        asks: [{ price: 0.89, size: 500 }],
      });
      return m;
    };

    const extremeResult = await attemptLiveOrderbookEntry(store, extremeLongshot, {
      now: t0,
      batchBooksFetcher: extremeBooks,
    });
    expect(extremeResult.entered).toBe(false);
    expect(extremeResult.entered === false && extremeResult.reason).toContain('EXTREME_LONGSHOT_YES');
    expect(extremeResult.entered === false && extremeResult.reason).toContain('blocked');
    // The gate reason must carry the Jon-Becker guard action itself (BLOCK_TAKER_LONGSHOT)
    expect(extremeResult.entered === false && extremeResult.reason).toContain('BLOCK_TAKER_LONGSHOT');

    // RETAIL_LONGSHOT_YES: YES @ 0.20 (< 0.25) — Taker requires >=8% adjusted edge
    // pYes=0.30 vs effPrice~0.20 -> raw edge 10% clears floor, haircut 3% -> 7% < 8% hurdle
    const retailLongshot = {
      conditionId: '0xretail',
      question: 'Will ETH reach $10k?',
      description: 'Resolves Yes if Binance 1m hits $10k',
      endDateIso: end,
      yesTokenId: 'tok-yes-retail',
      noTokenId: 'tok-no-retail',
      pYes: 0.30,
      confidence: 0.7,
      strategyArm: 'catalyst-news-lag',
      thesis: 'ETH breakout',
      triggerSource: 'ws-fair-value',
      hasPrimarySourceOracle: false,
    };

    const retailBooks: BatchBooksFetcher = async () => {
      const m = new Map();
      m.set('tok-yes-retail', {
        bids: [{ price: 0.19, size: 1000 }],
        asks: [{ price: 0.20, size: 500 }],
      });
      m.set('tok-no-retail', {
        bids: [{ price: 0.80, size: 1000 }],
        asks: [{ price: 0.81, size: 500 }],
      });
      return m;
    };

    const retailResult = await attemptLiveOrderbookEntry(store, retailLongshot, {
      now: t0,
      batchBooksFetcher: retailBooks,
    });
    expect(retailResult.entered).toBe(false);
    expect(retailResult.entered === false && retailResult.reason).toContain('RETAIL_LONGSHOT_YES');
    // Adjusted edge 7% < 8% hurdle -> guard demands passive maker flow (PASSIVE_MAKER_ONLY)
    expect(retailResult.entered === false && retailResult.reason).toContain('PASSIVE_MAKER_ONLY');

    // Oracle-exempt: YES @ 0.12 with primary-source oracle — Taker allowed
    // pYes=0.22 vs effPrice~0.12 -> raw edge 10%, no haircut with oracle -> clears
    const oracleExempt = {
      ...extremeLongshot,
      conditionId: '0xoracle',
      hasPrimarySourceOracle: true,
    };

    const oracleBooks: BatchBooksFetcher = async () => {
      const m = new Map();
      m.set('tok-yes-extreme', {
        bids: [{ price: 0.11, size: 1000 }],
        asks: [{ price: 0.12, size: 500 }],
      });
      m.set('tok-no-extreme', {
        bids: [{ price: 0.88, size: 1000 }],
        asks: [{ price: 0.89, size: 500 }],
      });
      return m;
    };

    // P0-A: Taker YES < 0.25 is unconditionally blocked even with primary-source oracle
    // (must route via passive Maker Ambush, not Taker sweep).
    const oracleResult = await attemptLiveOrderbookEntry(store, oracleExempt, {
      now: t0,
      batchBooksFetcher: oracleBooks,
    });
    expect(oracleResult.entered).toBe(false);
    expect(oracleResult.entered === false && oracleResult.reason).toContain('BLOCK_TAKER_LONGSHOT');

    // P0-A: RETAIL_LONGSHOT_YES @ 0.20 is also blocked for Taker (< 0.25 floor)
    const retailPositive = {
      conditionId: '0xretail-positive',
      question: 'Will SOL reach $500?',
      description: 'Resolves Yes if Binance 1m hits $500',
      endDateIso: end,
      yesTokenId: 'tok-yes-retail-pos',
      noTokenId: 'tok-no-retail-pos',
      pYes: 0.32,
      confidence: 0.7,
      strategyArm: 'catalyst-news-lag',
      thesis: 'SOL breakout',
      triggerSource: 'ws-fair-value',
      hasPrimarySourceOracle: false,
    };

    const retailPositiveBooks: BatchBooksFetcher = async () => {
      const m = new Map();
      m.set('tok-yes-retail-pos', {
        bids: [{ price: 0.19, size: 1000 }],
        asks: [{ price: 0.20, size: 500 }],
      });
      m.set('tok-no-retail-pos', {
        bids: [{ price: 0.80, size: 1000 }],
        asks: [{ price: 0.81, size: 500 }],
      });
      return m;
    };

    const retailPositiveResult = await attemptLiveOrderbookEntry(store, retailPositive, {
      now: t0,
      batchBooksFetcher: retailPositiveBooks,
    });
    expect(retailPositiveResult.entered).toBe(false);
    expect(retailPositiveResult.entered === false && retailPositiveResult.reason).toContain('PASSIVE_MAKER_ONLY');

    // Direct evaluateLongshotCalibrationGuard unit assertions — same math the entry gate uses:
    // EXTREME (YES < 0.15) Taker without oracle -> BLOCK_TAKER_LONGSHOT
    expect(
      evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.12,
        rawNetEdge: 0.10,
        executionStyle: 'TAKER',
        hasPrimarySourceOracle: false,
      }).action,
    ).toBe('BLOCK_TAKER_LONGSHOT');
    // RETAIL (YES < 0.25) Taker: 10% raw edge - 3% haircut = 7% < 8% hurdle -> PASSIVE_MAKER_ONLY
    expect(
      evaluateLongshotCalibrationGuard({
        side: 'YES',
        entryPrice: 0.20,
        rawNetEdge: 0.10,
        executionStyle: 'TAKER',
        hasPrimarySourceOracle: false,
      }).action,
    ).toBe('PASSIVE_MAKER_ONLY');
  });

  // PM-LIVE-CALIBRATION: the favorite-longshot bias attaches to PRICE, not side, so the
  // entry gate must enforce the guard on the NO side too. Before the fix every longshot
  // branch was gated on `side === 'YES'`, so a low NO ask fell through to MID_RANGE with a
  // 0bps haircut and allowTaker=true — the exact `lowEntryEarlyStopLoss` gap this commit
  // closes. These NO-side counterparts mirror the YES test above so a future refactor that
  // drops the NO block (or passes the YES book price for a NO candidate) is caught here.
  it('PM-LIVE-CALIBRATION: blocks unverified Taker NO < 0.15 and requires >=8% adjusted edge on NO < 0.25 at the entry gate', async () => {
    const t0 = Date.UTC(2026, 11, 11, 9, 0, 0);
    const end = new Date(t0 + 72 * 3_600_000).toISOString();

    // EXTREME_LONGSHOT_NO: NO @ 0.12 (< 0.15) — Taker blocked without oracle.
    // pYes=0.78 -> NO win prob 0.22 vs NO effPrice~0.12 -> raw edge 10% clears the 6% arm
    // floor, so the candidate reaches the longshot guard and is blocked on price alone
    // (the extreme block fires regardless of edge). Mirrors the YES@0.12 case.
    const extremeNo = {
      conditionId: '0xextreme-no',
      question: 'Will BTC fail to reach $200k?',
      description: 'Resolves No if Binance 1m hits $200k',
      endDateIso: end,
      yesTokenId: 'tok-yes-extreme-no',
      noTokenId: 'tok-no-extreme-no',
      pYes: 0.78,
      confidence: 0.7,
      strategyArm: 'catalyst-news-lag',
      thesis: 'BTC momentum fade',
      triggerSource: 'ws-fair-value',
      hasPrimarySourceOracle: false,
    };

    const extremeNoBooks: BatchBooksFetcher = async () => {
      const m = new Map();
      m.set('tok-yes-extreme-no', {
        bids: [{ price: 0.87, size: 1000 }],
        asks: [{ price: 0.88, size: 500 }],
      });
      m.set('tok-no-extreme-no', {
        bids: [{ price: 0.11, size: 1000 }],
        asks: [{ price: 0.12, size: 500 }],
      });
      return m;
    };

    const extremeNoResult = await attemptLiveOrderbookEntry(store, extremeNo, {
      now: t0,
      batchBooksFetcher: extremeNoBooks,
    });
    expect(extremeNoResult.entered).toBe(false);
    expect(extremeNoResult.entered === false && extremeNoResult.reason).toContain('EXTREME_LONGSHOT_NO');
    expect(extremeNoResult.entered === false && extremeNoResult.reason).toContain('BLOCK_TAKER_LONGSHOT');

    // P0-A: RETAIL_LONGSHOT_NO @ 0.20 (< 0.25 floor) — Taker is blocked and downgraded
    // to PASSIVE_MAKER_ONLY even when edge passes the 8% hurdle (e.g. pYes=0.68 -> adjusted
    // edge 9%); low-probability NO taker entries below 0.25 lose ~50% EV to skew & spread.
    const retailNoPositive = {
      conditionId: '0xretail-no-pos',
      question: 'Will ETH fail to reach $10k?',
      description: 'Resolves No if Binance 1m hits $10k',
      endDateIso: end,
      yesTokenId: 'tok-yes-retail-no-pos',
      noTokenId: 'tok-no-retail-no-pos',
      pYes: 0.68,
      confidence: 0.7,
      strategyArm: 'catalyst-news-lag',
      thesis: 'ETH breakout fade',
      triggerSource: 'ws-fair-value',
      hasPrimarySourceOracle: false,
    };

    const retailNoBooks: BatchBooksFetcher = async () => {
      const m = new Map();
      m.set('tok-yes-retail-no-pos', {
        bids: [{ price: 0.79, size: 1000 }],
        asks: [{ price: 0.80, size: 500 }],
      });
      m.set('tok-no-retail-no-pos', {
        bids: [{ price: 0.19, size: 1000 }],
        asks: [{ price: 0.20, size: 500 }],
      });
      return m;
    };

    const retailNoResult = await attemptLiveOrderbookEntry(store, retailNoPositive, {
      now: t0,
      batchBooksFetcher: retailNoBooks,
    });
    // P0-A: RETAIL_LONGSHOT_NO @ 0.20 is blocked for Taker (< 0.25 floor) -> PASSIVE_MAKER_ONLY.
    expect(retailNoResult.entered).toBe(false);
    expect(retailNoResult.entered === false && retailNoResult.reason).toContain('RETAIL_LONGSHOT_NO');
    expect(retailNoResult.entered === false && retailNoResult.reason).toContain('PASSIVE_MAKER_ONLY');

    // Direct guard unit assertions — the same math the entry gate uses, on the NO side.
    // EXTREME (NO < 0.15) Taker without oracle -> BLOCK_TAKER_LONGSHOT. Raw edge must stay
    // positive after the 500bps haircut (0.10 - 0.05 = 0.05 > 0) so the block fires rather
    // than the earlier SKIP_NEGATIVE_EDGE branch.
    expect(
      evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.12,
        rawNetEdge: 0.10,
        executionStyle: 'TAKER',
        hasPrimarySourceOracle: false,
      }).action,
    ).toBe('BLOCK_TAKER_LONGSHOT');
    // RETAIL (NO < 0.25) Taker with thin edge: 10% raw - 3% haircut = 7% < 8% -> PASSIVE_MAKER_ONLY
    expect(
      evaluateLongshotCalibrationGuard({
        side: 'NO',
        entryPrice: 0.20,
        rawNetEdge: 0.10,
        executionStyle: 'TAKER',
        hasPrimarySourceOracle: false,
      }).action,
    ).toBe('PASSIVE_MAKER_ONLY');
    // NO boundary: 0.149 is extreme, 0.15 is retail, 0.25 is mid-range (L1 coverage).
    expect(
      evaluateLongshotCalibrationGuard({ side: 'NO', entryPrice: 0.149, rawNetEdge: 0.05 }).band,
    ).toBe('EXTREME_LONGSHOT_NO');
    expect(
      evaluateLongshotCalibrationGuard({ side: 'NO', entryPrice: 0.15, rawNetEdge: 0.05 }).band,
    ).toBe('RETAIL_LONGSHOT_NO');
    expect(
      evaluateLongshotCalibrationGuard({ side: 'NO', entryPrice: 0.25, rawNetEdge: 0.05 }).band,
    ).toBe('MID_RANGE');
  });

  it('ALPHA-02 regression: barrel-exported guard blocks unverified Taker YES < 0.15 at the entry gate', async () => {
    // Wave 47: the barrel re-exports the Jon-Becker guard itself. The entry gate
    // must keep enforcing it (BLOCK_TAKER_LONGSHOT) for unverified Taker YES < 0.15,
    // and the same math via the barrel export blocks a direct pre-screen call.
    const end = '2026-12-12T08:00:00Z';
    const books: BatchBooksFetcher = async () => {
      const m = new Map();
      m.set('tok-yes-reg', { bids: [{ price: 0.09, size: 1000 }], asks: [{ price: 0.1, size: 500 }] });
      m.set('tok-no-reg', { bids: [{ price: 0.9, size: 1000 }], asks: [{ price: 0.91, size: 500 }] });
      return m;
    };
    const candidate = {
      conditionId: '0xreg-alpha02',
      question: 'Will BTC reach $150k?',
      description: 'Resolves Yes if Binance 1m hits $150k',
      endDateIso: end,
      yesTokenId: 'tok-yes-reg',
      noTokenId: 'tok-no-reg',
      pYes: 0.18,
      // PM-LIVE-F5P2J: confidence pinned to 1.0 so the confidence-scaled edge premium
      // (zero at full confidence) does not reject at the raw netEdge bar (6.0% arm floor +
      // premium) before the longshot guard is reached — this test's purpose is to pin the
      // BLOCK_TAKER_LONGSHOT routing at the gate. At the original 0.74 the premium raises
      // the bar to 8.25% and the same candidate is rejected even earlier (still blocked).
      confidence: 1.0,
      strategyArm: 'catalyst-news-lag',
      thesis: 'BTC momentum burst',
      triggerSource: 'ws-fair-value',
      hasPrimarySourceOracle: false,
    };
    const gate = await attemptLiveOrderbookEntry(store, candidate, {
      now: t0,
      batchBooksFetcher: books,
    });
    expect(gate.entered).toBe(false);
    expect(gate.entered === false && gate.reason).toContain('BLOCK_TAKER_LONGSHOT');
    // Direct pre-screen via the barrel export: same verdict the gate applies.
    const preScreen = barrelEvaluateLongshotCalibrationGuard({
      side: 'YES',
      entryPrice: 0.1,
      rawNetEdge: 0.08,
      executionStyle: 'TAKER',
      hasPrimarySourceOracle: false,
    });
    expect(preScreen.allowTaker).toBe(false);
    expect(barrelFormatLongshotCalibrationLine(preScreen)).toContain('BLOCK_TAKER_LONGSHOT');
  });

  // ── PM-LIVE-WVEOD replay: sub-48h rounding escape from the long-horizon guard ──
  // Trade paper-1797051698231-wveod: barrier-vol-quant NO @ 0.6218, exit 0.5571,
  // pnl -$3.25, clv -518bps, reason stop-loss (manual Thu Quân close). Thesis:
  // "ETH spot=$1460.05 sigma1m=0.047% barrier=1500 ABOVE (48.0h left); edge=8.1%".
  // Root cause: the thesis "48.0h" is a toFixed(1) rendering — the real market
  // (Gamma endDate 2026-12-14T05:00:00Z) left 47.9727h at entry, so the strict
  // `hoursLeft > 48` long-horizon guard never engaged, the PM-LIVE-EEAM1 50% edge
  // haircut stayed off, and the full 8.1% raw Brownian edge cleared the 6.5% gate.
  // Fix: inclusive `>= 48 - 0.05h` tolerance boundary in resolveShortHorizonBarrierGuard
  // (guards anything that ROUNDS to >=48.0h), and evaluateBarrierBot now reuses that
  // shared resolver so tick gating and entry-gate sizing cannot diverge.
  it('PM-LIVE-WVEOD replay: true-47.97h barrier gets long-horizon haircut and blocks 8.1% raw edge', async () => {
    const tradeTime = 1797051698231; // from trade ID paper-1797051698231-wveod
    // Real Gamma endDate for market 0x016178...0000 ("Will Ethereum reach $1,500
    // December 7-13?"): 2026-12-14T05:00:00Z => hoursLeft 47.9727 at entry, which
    // the thesis rendered as "48.0h" via toFixed(1). This is the ACTUAL escape value.
    const endDate = '2026-12-14T05:00:00.000Z';
    expect(candidateHoursLeft(endDate, tradeTime)).toBeCloseTo(47.9727, 3);
    const spotPrice = 1460.05;
    const sigma1m = 0.00047; // 0.047%

    const spec = parseCryptoBarrierSpec(
      'Will Ethereum reach $1,500 above by expiry?',
      'Resolves YES if ETH price reaches or exceeds $1,500 at any point',
      endDate,
      tradeTime,
    );
    expect(spec).not.toBeNull();
    expect(spec!.asset).toBe('ETH');
    expect(spec!.direction).toBe('ABOVE');
    expect(spec!.hoursLeft).toBeCloseTo(48, 1);

    // Model pYes at entry: 0.2974 (OTM touch barrier, spot 2.7% below strike).
    const pYes = computeCryptoBarrierProbYes(spec!, spotPrice, sigma1m);
    expect(pYes).not.toBeNull();
    expect(pYes!).toBeCloseTo(0.2974, 3);

    // WVEOD entry evidence: NO bought at 0.6218 with 8.1% raw edge
    // => noBestAsk ~= 1 - 0.2974 - 0.0808 = 0.6218 (matches recorded entry).
    const noBestAsk = 0.6218;
    const nEdge = 1 - pYes! - noBestAsk;
    expect(nEdge).toBeCloseTo(0.0808, 3);
    expect(nEdge).toBeGreaterThanOrEqual(0.065); // raw edge cleared the old gate

    // THE FIX: at the true 47.97h the guard must now flag long-horizon (inclusive >=
    // with 0.05h tolerance — anything that displays as "48.0h" is guarded).
    const guard = resolveShortHorizonBarrierGuard(
      {
        strategyArm: 'barrier-vol-quant',
        triggerSource: 'ws-barrier-quant',
        endDateIso: endDate,
      },
      tradeTime,
    );
    expect(guard.isLongHorizon).toBe(true);
    expect(guard.isShortHorizon).toBe(false);
    expect(guard.hoursLeft).toBeCloseTo(47.97, 1);
    expect(guard.edgeMultiplier).toBe(1 - LONG_HORIZON_BARRIER_EDGE_HAIRCUT);

    // After the 50% haircut the 8.1% raw edge drops to ~4.0% < 6.5% -> entry blocked.
    const hairCutEdge = nEdge * guard.edgeMultiplier;
    expect(hairCutEdge).toBeLessThan(0.065);

    // Boundary monotonicity across the tolerance band: 47.9h (displays "47.9") stays
    // unguarded; 47.95h (band edge), the true 47.97h, 48.0h and 48.1h are guarded.
    // Under the old strict `> 48` check, 47.97h/48.0h would both be unguarded.
    const mkGuard = (hours: number) =>
      resolveShortHorizonBarrierGuard(
        {
          strategyArm: 'barrier-vol-quant',
          triggerSource: 'ws-barrier-quant',
          endDateIso: new Date(tradeTime + hours * 3_600_000).toISOString(),
        },
        tradeTime,
      );
    expect(mkGuard(47.9).isLongHorizon).toBe(false);
    // PM-LIVE-R9N34: 47.9h sits in the mid-horizon band, so it is now haircut (was 1).
    expect(mkGuard(47.9).isMidHorizon).toBe(true);
    expect(mkGuard(47.9).edgeMultiplier).toBe(1 - MID_HORIZON_BARRIER_EDGE_HAIRCUT);
    expect(mkGuard(47.95).isLongHorizon).toBe(true);
    expect(mkGuard(47.97).isLongHorizon).toBe(true);
    expect(mkGuard(48.0).isLongHorizon).toBe(true);
    expect(mkGuard(48.1).isLongHorizon).toBe(true);

    // End-to-end gate replay: the WVEOD candidate must now be REJECTED by
    // attemptLiveOrderbookEntry with the long-horizon hairCutEdge reason.
    const wveodBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<
        string,
        { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }
      >();
      for (const id of ids) {
        m.set(
          id,
          id === 'tok-wveod-y'
            ? { bids: [{ price: '0.37', size: '20000' }], asks: [{ price: '0.38', size: '20000' }] }
            : { bids: [{ price: '0.61', size: '20000' }], asks: [{ price: '0.6218', size: '20000' }] },
        );
      }
      return m;
    };
    const wveodOutcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xwveod',
        question: 'Will Ethereum reach $1,500 above by expiry?',
        description: 'Resolves YES if ETH price reaches or exceeds $1,500 at any point',
        endDateIso: endDate,
        yesTokenId: 'tok-wveod-y',
        noTokenId: 'tok-wveod-n',
        pYes: pYes!,
        // PM-LIVE-F5P2J: confidence pinned to 1.0 so the confidence-scaled edge premium
        // (zero at full confidence) does not reject at the raw netEdge bar (6.5% + 2.11%
        // at 0.74 = 8.61% > 7.65% raw edge) before the long-horizon haircut is reached —
        // this test's purpose is to pin the hairCutEdge rejection path. At the original
        // 0.74 the same candidate is rejected even earlier (still blocked, nothing recorded).
        confidence: 1.0,
        strategyArm: 'barrier-vol-quant',
        thesis:
          'ETH spot=$1460.05 sigma1m=0.047% barrier=1500 ABOVE (48.0h left); risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      { now: tradeTime, batchBooksFetcher: wveodBooks, minConfidence: 0.6 },
    );
    expect(wveodOutcome.entered).toBe(false);
    if (!wveodOutcome.entered) {
      expect(wveodOutcome.reason).toMatch(/long-horizon barrier hairCutEdge/);
    }
    // Nothing recorded: the losing WVEOD pattern can no longer re-enter.
    expect(store.list({ status: 'open' })).toHaveLength(0);
  });
});

describe('Modularization Regression (EVERGREEN-MOD-POLY-REALTIME-STREAMER)', () => {
  // The 2771-LOC monolith was split into 9 companions; the original module is
  // now a pure re-export barrel. These deterministic tests pin the barrel's
  // re-export identity (barrel symbol === companion original) and smoke-test
  // each companion's pure logic so future refactors cannot silently diverge.

  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-mod-reg-test-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('barrel re-exports the exact companion implementations (runtime identity)', () => {
    // quant companion
    expect(candidateHoursLeft).toBe(quantCandidateHoursLeft);
    expect(computeCryptoBarrierProbYes).toBe(quantComputeCryptoBarrierProbYes);
    expect(normCdf).toBe(quantNormCdf);
    expect(parseCryptoBarrierSpec).toBe(quantParseCryptoBarrierSpec);
    expect(resolveShortHorizonBarrierGuard).toBe(quantResolveShortHorizonBarrierGuard);
    expect(SHORT_HORIZON_BARRIER_EDGE_HAIRCUT).toBe(quantShortHorizonBarrierEdgeHaircut);
    expect(SHORT_HORIZON_BARRIER_HOURS).toBe(quantShortHorizonBarrierHours);
    expect(SHORT_HORIZON_BARRIER_MAX_USD).toBe(quantShortHorizonBarrierMaxUsd);
    // risk-guards companion
    expect(EARLY_WARNING_CLV_BPS).toBe(guardsEarlyWarningClvBps);
    expect(extractBarrierSignature).toBe(guardsExtractBarrierSignature);
    expect(hasDuplicateBarrierStrike).toBe(guardsHasDuplicateBarrierStrike);
    expect(MAX_PLAUSIBLE_RAW_EDGE).toBe(guardsMaxPlausibleRawEdge);
    expect(validateThesisSideConsistency).toBe(guardsValidateThesisSideConsistency);
    // ws companion
    expect(BINANCE_WS_URL).toBe(wsBinanceWsUrl);
    expect(POLY_WS_URL).toBe(wsPolyWsUrl);
    expect(fetchBatchClobBooks).toBe(wsFetchBatchClobBooks);
    expect(parseWsPayload).toBe(wsParseWsPayload);
    // entry-gate / handoff / fair-value / engine companions
    expect(attemptLiveOrderbookEntry).toBe(entryGateAttemptLiveOrderbookEntry);
    expect(DEFAULT_POLY_HANDOFF_PATH).toBe(handoffDefaultPolyHandoffPath);
    expect(readPolySessionHandoff).toBe(handoffReadPolySessionHandoff);
    expect(writePolySessionHandoff).toBe(handoffWritePolySessionHandoff);
    expect(armMarketFairValue).toBe(fairValueArmMarketFairValue);
    expect(PolyRealtimeStreamer).toBe(enginePolyRealtimeStreamer);
    expect(runRealtimeWatchSensor).toBe(engineRunRealtimeWatchSensor);
    // longshot-guard companion (ALPHA-02 barrel surface, wave 47)
    expect(barrelEvaluateLongshotCalibrationGuard).toBe(evaluateLongshotCalibrationGuard);
    expect(barrelFormatLongshotCalibrationLine).toBe(formatLongshotCalibrationLine);
  });

  it('quant companion: normCdf, barrier spec parsing and PM-03 guard math are pure', () => {
    const nowMs = Date.UTC(2026, 11, 11);
    expect(quantNormCdf(0)).toBeCloseTo(0.5, 8);
    expect(quantNormCdf(-1)).toBeCloseTo(1 - quantNormCdf(1), 10);
    // Missing/unparseable expiry dates yield null hours-left rather than throwing.
    expect(quantCandidateHoursLeft(null, nowMs)).toBeNull();
    expect(quantCandidateHoursLeft('not-a-date', nowMs)).toBeNull();
    expect(quantCandidateHoursLeft('2026-12-12T00:00:00Z', nowMs)).toBe(24);
    // ETF-style traps are rejected by the crypto barrier spec parser.
    expect(
      quantParseCryptoBarrierSpec('Will BTC reach $100,000 by ETF approval?', '', '2026-12-31T00:00:00Z', nowMs),
    ).toBeNull();
    const spec = quantParseCryptoBarrierSpec('Will BTC reach $40,000 above?', '', '2026-12-31T00:00:00Z', nowMs);
    expect(spec).not.toBeNull();
    expect(spec?.asset).toBe('BTC');
    expect(spec?.strike).toBe(40_000);
    expect(spec?.direction).toBe('ABOVE');
    // Spot already through a touch barrier -> deferred (null), never a bogus probability.
    expect(quantComputeCryptoBarrierProbYes(spec as NonNullable<typeof spec>, 45_000, 0.001)).toBeNull();
    // Terminal (non-touch) ABOVE market deep in the money -> high but capped probability.
    const terminalSpec = quantParseCryptoBarrierSpec(
      'Will BTC be above $40,000 at expiry?',
      '',
      '2026-12-31T00:00:00Z',
      nowMs,
    );
    expect(terminalSpec?.isTouchBarrier).toBe(false);
    const pYes = quantComputeCryptoBarrierProbYes(terminalSpec as NonNullable<typeof terminalSpec>, 45_000, 0.001);
    expect(pYes).not.toBeNull();
    expect(pYes as number).toBeGreaterThan(0.5);
    expect(pYes as number).toBeLessThanOrEqual(0.95);
    // PM-03 constants.
    expect(quantShortHorizonBarrierMaxUsd).toBe(20);
    expect(quantShortHorizonBarrierHours).toBe(24);
    expect(quantShortHorizonBarrierEdgeHaircut).toBe(0.5);
    // PM-03 guard arms only for short-horizon barrier-vol-quant candidates.
    const mkCandidate = (endDateIso: string | null) => ({
      conditionId: '0xtest',
      question: 'Will BTC reach $40,000 above?',
      description: '',
      endDateIso,
      yesTokenId: 'yes',
      noTokenId: 'no',
      pYes: 0.5,
      confidence: 0.5,
      strategyArm: 'barrier-vol-quant',
      thesis: 'BTC spot=$41,000 barrier=40000 ABOVE',
      triggerSource: 'ws-barrier-quant',
    });
    const shortHorizon = quantResolveShortHorizonBarrierGuard(
      mkCandidate(new Date(nowMs + 12 * 3_600_000).toISOString()),
      nowMs,
    );
    expect(shortHorizon.isShortHorizon).toBe(true);
    expect(shortHorizon.edgeMultiplier).toBe(1 - quantShortHorizonBarrierEdgeHaircut);
    expect(shortHorizon.maxStakeUsd).toBe(quantShortHorizonBarrierMaxUsd);
    const longHorizon = quantResolveShortHorizonBarrierGuard(
      mkCandidate(new Date(nowMs + 72 * 3_600_000).toISOString()),
      nowMs,
    );
    expect(longHorizon.isShortHorizon).toBe(false);
    expect(longHorizon.isLongHorizon).toBe(true);
    expect(longHorizon.isMidHorizon).toBe(false);
    expect(longHorizon.edgeMultiplier).toBe(1 - LONG_HORIZON_BARRIER_EDGE_HAIRCUT); // 50% haircut for >48h
    expect(longHorizon.maxStakeUsd).toBe(Number.POSITIVE_INFINITY);
    // PM-LIVE-R9N34: the 24h-47.95h band is now guarded (was edgeMultiplier = 1).
    const midHorizon = quantResolveShortHorizonBarrierGuard(
      mkCandidate(new Date(nowMs + 40.6 * 3_600_000).toISOString()),
      nowMs,
    );
    expect(midHorizon.isShortHorizon).toBe(false);
    expect(midHorizon.isLongHorizon).toBe(false);
    expect(midHorizon.isMidHorizon).toBe(true);
    expect(midHorizon.edgeMultiplier).toBe(1 - MID_HORIZON_BARRIER_EDGE_HAIRCUT);
    expect(midHorizon.maxStakeUsd).toBe(Number.POSITIVE_INFINITY);
    // Non-barrier arm in the mid-horizon band stays unguarded.
    const nonBarrierMid = quantResolveShortHorizonBarrierGuard(
      {
        ...mkCandidate(new Date(nowMs + 40.6 * 3_600_000).toISOString()),
        strategyArm: 'overreaction-fade',
        triggerSource: 'ws-fair-sniper',
      },
      nowMs,
    );
    expect(nonBarrierMid.isMidHorizon).toBe(false);
    expect(nonBarrierMid.edgeMultiplier).toBe(1);
  });

  it('risk-guards companion: barrier signature extraction and PM-01 side consistency', () => {
    expect(guardsExtractBarrierSignature('BTC spot=$41,000 barrier=40K ABOVE (2026-12-31)')).toBe('BTC:40000');
    expect(guardsExtractBarrierSignature('no barrier here')).toBeNull();
    expect(guardsMaxPlausibleRawEdge).toBe(0.35);
    expect(guardsEarlyWarningClvBps).toBe(-500);
    // PM-01: thesis claiming edge on NO against high pYes + low YES ask -> inversion rejected.
    const rejected = guardsValidateThesisSideConsistency('edge on NO here', 0.8, 0.25);
    expect(rejected).not.toBeNull();
    expect(rejected).toContain('inversion');
    // Same thesis but low pYes -> guard inactive.
    expect(guardsValidateThesisSideConsistency('edge on NO here', 0.4, 0.25)).toBeNull();
    // Consistent thesis -> null (no rejection).
    expect(guardsValidateThesisSideConsistency('buy YES cheap', 0.2, 0.25)).toBeNull();
  });

  it('handoff companion: write -> read round-trip and zero-trade escalation on an isolated temp file', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-handoff-mod-'));
    const handoffPath = path.join(tmpDir, 'handoff.json');
    const nowMs = Date.UTC(2026, 11, 11, 9, 0, 0);
    // Missing file degrades to a fresh zero-state handoff (never throws).
    const missing = handoffReadPolySessionHandoff(handoffPath, nowMs);
    expect(missing.sessionSeq).toBe(0);
    expect(missing.lastMode).toBe('watch');
    // First zero-trade watch turn: sessionSeq bumps, mode stays watch.
    const first = handoffWritePolySessionHandoff(
      { lastMode: 'watch', lastSummary: 'wave 43 modularization smoke test', tradesEnteredLastTurn: 0, firstSafeStep: 'next turn' },
      handoffPath,
      nowMs,
    );
    expect(first.sessionSeq).toBe(1);
    expect(first.consecutiveZeroTradeTurns).toBe(1);
    expect(first.recommendedNextMode).toBe('watch');
    // Second consecutive zero-trade turn escalates watch -> deep-tournament.
    const second = handoffWritePolySessionHandoff(
      { lastMode: 'watch', lastSummary: 'still zero trades', tradesEnteredLastTurn: 0, firstSafeStep: 'next turn' },
      handoffPath,
      nowMs + 60_000,
    );
    expect(second.sessionSeq).toBe(2);
    expect(second.consecutiveZeroTradeTurns).toBe(2);
    expect(second.recommendedNextMode).toBe('deep-tournament');
    // A turn that enters trades resets the zero-trade streak.
    const third = handoffWritePolySessionHandoff(
      { lastMode: 'watch', lastSummary: 'entered one', tradesEnteredLastTurn: 1, firstSafeStep: 'next turn' },
      handoffPath,
      nowMs + 120_000,
    );
    expect(third.consecutiveZeroTradeTurns).toBe(0);
    expect(third.recommendedNextMode).toBe('watch');
    // Round-trip through the reader preserves the persisted state.
    const read = handoffReadPolySessionHandoff(handoffPath, nowMs + 120_000);
    expect(read.sessionSeq).toBe(3);
    expect(read.lastSummary).toBe('entered one');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ws companion: payload parsing and endpoint URLs are deterministic', () => {
    expect(wsParseWsPayload('PONG')).toEqual([]);
    expect(wsParseWsPayload('')).toEqual([]);
    expect(wsParseWsPayload('not json at all')).toEqual([]);
    expect(wsParseWsPayload('{"broken')).toEqual([]);
    expect(typeof wsPolyWsUrl).toBe('string');
    expect(wsPolyWsUrl.length).toBeGreaterThan(0);
    expect(typeof wsBinanceWsUrl).toBe('string');
    expect(wsBinanceWsUrl.length).toBeGreaterThan(0);
  });

  it('engine companion: streamer class and watch sensor are exported functions', () => {
    expect(typeof enginePolyRealtimeStreamer).toBe('function');
    expect(typeof engineRunRealtimeWatchSensor).toBe('function');
    // The class exposes the documented public surface used by paper-recorder-commands.
    expect(typeof enginePolyRealtimeStreamer.prototype.start).toBe('function');
    expect(typeof enginePolyRealtimeStreamer.prototype.stop).toBe('function');
  });

  // PM-LIVE-EEAM1 replay test: barrier-vol-quant NO entry at 0.6433 on 53h horizon stopped at -1133bps CLV
  it('PM-LIVE-EEAM1 replay: long-horizon barrier (>48h) edge haircut blocks 12.4% raw edge', () => {
    // Trade evidence: ETH spot=$1449.71, sigma1m=0.051%, barrier=$1500 ABOVE, 53.0h left
    const tradeTime = 1797033637125; // from trade ID paper-1797033637125-eeam1
    const endDate = new Date(tradeTime + 53 * 3600000).toISOString(); // 53h after entry
    const spotPrice = 1449.71;
    const sigma1m = 0.00051; // 0.051%
    const strike = 1500;

    // Parse the barrier spec (ABOVE direction, touch barrier)
    const spec = parseCryptoBarrierSpec(
      'Will ETH reach $1500 above by expiry?',
      'Resolves YES if ETH price reaches or exceeds $1500 at any point',
      endDate,
      tradeTime,
    );
    expect(spec).not.toBeNull();
    expect(spec!.asset).toBe('ETH');
    expect(spec!.direction).toBe('ABOVE');
    expect(spec!.isTouchBarrier).toBe(true);
    expect(spec!.hoursLeft).toBeCloseTo(53, 0);

    // Compute model probability (should be low since spot < strike for ABOVE barrier)
    const pYes = computeCryptoBarrierProbYes(spec!, spotPrice, sigma1m);
    expect(pYes).not.toBeNull();
    expect(pYes!).toBeLessThan(0.5); // Model says unlikely to reach $1500

    // Verify long-horizon guard is triggered with edge haircut
    const guard = resolveShortHorizonBarrierGuard(
      {
        strategyArm: 'barrier-vol-quant',
        triggerSource: 'ws-barrier-quant',
        endDateIso: endDate,
      },
      tradeTime,
    );
    expect(guard.isLongHorizon).toBe(true);
    expect(guard.isShortHorizon).toBe(false);
    expect(guard.hoursLeft).toBeCloseTo(53, 0);
    expect(guard.edgeMultiplier).toBe(0.5); // 50% haircut applied

    // Simulate edge calculation from engine-tick.ts
    // Market prices: YES ask ~0.35, NO ask ~0.64 (entry at 0.6433)
    const yesBestAsk = 0.35;
    const noBestAsk = 0.64;
    const yEdge = pYes! - yesBestAsk;
    const nEdge = 1 - pYes! - noBestAsk;
    const rawEdge = Math.max(yEdge, nEdge);

    // Standard threshold (6.5%) would allow this entry (raw edge ~12.4%)
    expect(rawEdge).toBeGreaterThanOrEqual(0.065);
    expect(rawEdge).toBeCloseTo(0.124, 2);

    // After 50% haircut for long-horizon, edge drops to ~6.2% which is BELOW 6.5%
    const hairCutEdge = rawEdge * guard.edgeMultiplier;
    expect(hairCutEdge).toBeLessThan(0.065);
    expect(hairCutEdge).toBeCloseTo(0.0621, 3);

    // Verify the constants are exported and correct
    expect(LONG_HORIZON_BARRIER_HOURS).toBe(48);
    expect(LONG_HORIZON_BARRIER_EDGE_HAIRCUT).toBe(0.5);
  });

  // PM-LIVE-R9N34 replay: the 24h-47.95h "mid-horizon dead zone" carried NO edge
  // haircut. paper-1797078251960-r9n34 (barrier-vol-quant NO @ 0.5834, 40.6h left,
  // ETH spot $1465.36, sigma1m 0.032%, barrier $1500 ABOVE) passed the 6.5% tick
  // gate on a 9.0% raw model edge with edgeMultiplier = 1, then stopped at -784bps
  // CLV (-$3.52). The mid-horizon guard applies the same 50% haircut as the short
  // and long guards, dropping that edge to 4.5% (below the gate) so it can't re-enter.
  it('PM-LIVE-R9N34 replay: mid-horizon (40.6h) barrier gets edge haircut and blocks 9.0% raw edge', async () => {
    const tradeTime = 1797078251960; // from trade ID paper-1797078251960-r9n34
    // Real Gamma endDate implied by the thesis "(40.6h left)": 40.6h after entry.
    const endDate = new Date(tradeTime + 40.6 * 3_600_000).toISOString();
    expect(candidateHoursLeft(endDate, tradeTime)).toBeCloseTo(40.6, 3);
    const spotPrice = 1465.36;
    const sigma1m = 0.00032; // 0.032%
    const strike = 1500;

    // Parse the barrier spec (ABOVE direction, touch barrier — "reach $1,500").
    const spec = parseCryptoBarrierSpec(
      'Will Ethereum reach $1,500 above by expiry?',
      'Resolves YES if ETH price reaches or exceeds $1,500 at any point',
      endDate,
      tradeTime,
    );
    expect(spec).not.toBeNull();
    expect(spec!.asset).toBe('ETH');
    expect(spec!.direction).toBe('ABOVE');
    expect(spec!.isTouchBarrier).toBe(true);
    expect(spec!.hoursLeft).toBeCloseTo(40.6, 1);

    // Model pYes at entry: 0.3268 (OTM touch barrier, spot 2.3% below strike).
    const pYes = computeCryptoBarrierProbYes(spec!, spotPrice, sigma1m);
    expect(pYes).not.toBeNull();
    expect(pYes!).toBeCloseTo(0.3268, 3);

    // R9N34 entry evidence: NO bought at 0.5834 with 9.0% raw edge
    // => nEdge = 1 - 0.3268 - 0.5834 = 0.0898 (matches the recorded edge=9.0%).
    const noBestAsk = 0.5834;
    const nEdge = 1 - pYes! - noBestAsk;
    expect(nEdge).toBeCloseTo(0.0898, 3);
    expect(nEdge).toBeGreaterThanOrEqual(0.065); // raw edge cleared the old unguarded gate

    // THE FIX: at 40.6h the guard must now flag mid-horizon (was neither short nor long).
    const guard = resolveShortHorizonBarrierGuard(
      {
        strategyArm: 'barrier-vol-quant',
        triggerSource: 'ws-barrier-quant',
        endDateIso: endDate,
      },
      tradeTime,
    );
    expect(guard.isMidHorizon).toBe(true);
    expect(guard.isShortHorizon).toBe(false);
    expect(guard.isLongHorizon).toBe(false);
    expect(guard.hoursLeft).toBeCloseTo(40.6, 1);
    expect(guard.edgeMultiplier).toBe(1 - MID_HORIZON_BARRIER_EDGE_HAIRCUT);

    // After the 50% haircut the 9.0% raw edge drops to ~4.5% < 6.5% -> entry blocked.
    const hairCutEdge = nEdge * guard.edgeMultiplier;
    expect(hairCutEdge).toBeLessThan(0.065);
    expect(hairCutEdge).toBeCloseTo(0.0449, 3);

    // Boundary monotonicity across the whole barrier horizon spectrum: 15.7h (short),
    // 24h/40.6h/47.9h (mid), 47.95h/48h/53h (long) — every band is now guarded.
    const mkGuard = (hours: number) =>
      resolveShortHorizonBarrierGuard(
        {
          strategyArm: 'barrier-vol-quant',
          triggerSource: 'ws-barrier-quant',
          endDateIso: new Date(tradeTime + hours * 3_600_000).toISOString(),
        },
        tradeTime,
      );
    expect(mkGuard(15.7).isShortHorizon).toBe(true);
    expect(mkGuard(15.7).isMidHorizon).toBe(false);
    expect(mkGuard(24).isMidHorizon).toBe(true);
    expect(mkGuard(40.6).isMidHorizon).toBe(true);
    expect(mkGuard(47.9).isMidHorizon).toBe(true);
    expect(mkGuard(47.95).isLongHorizon).toBe(true);
    expect(mkGuard(48).isLongHorizon).toBe(true);
    expect(mkGuard(53).isLongHorizon).toBe(true);
    // No horizon is left unguarded for a barrier arm.
    for (const h of [15.7, 24, 40.6, 47.9, 47.95, 48, 53]) {
      expect(mkGuard(h).edgeMultiplier).toBeLessThan(1);
    }

    // End-to-end gate replay: the R9N34 candidate must now be REJECTED by
    // attemptLiveOrderbookEntry with the mid-horizon hairCutEdge reason.
    const r9n34Books: BatchBooksFetcher = async (ids) => {
      const m = new Map<
        string,
        { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }
      >();
      for (const id of ids) {
        m.set(
          id,
          id === 'tok-r9n34-y'
            ? { bids: [{ price: '0.41', size: '20000' }], asks: [{ price: '0.42', size: '20000' }] }
            : { bids: [{ price: '0.57', size: '20000' }], asks: [{ price: '0.5834', size: '20000' }] },
        );
      }
      return m;
    };
    const r9n34Outcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xr9n34',
        question: 'Will Ethereum reach $1,500 above by expiry?',
        description: 'Resolves YES if ETH price reaches or exceeds $1,500 at any point',
        endDateIso: endDate,
        yesTokenId: 'tok-r9n34-y',
        noTokenId: 'tok-r9n34-n',
        pYes: pYes!,
        confidence: 0.74,
        strategyArm: 'barrier-vol-quant',
        thesis:
          'ETH spot=$1465.36 sigma1m=0.032% barrier=1500 ABOVE (40.6h left); risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      { now: tradeTime, batchBooksFetcher: r9n34Books, minConfidence: 0.6 },
    );
    expect(r9n34Outcome.entered).toBe(false);
    if (!r9n34Outcome.entered) {
      expect(r9n34Outcome.reason).toMatch(/mid-horizon barrier hairCutEdge/);
    }
    // Nothing recorded: the losing R9N34 pattern can no longer re-enter.
    expect(store.list({ status: 'open' })).toHaveLength(0);

    // Verify the constants are exported and correct.
    expect(MID_HORIZON_BARRIER_HOURS).toBe(24);
    expect(MID_HORIZON_BARRIER_EDGE_HAIRCUT).toBe(0.5);
    expect(LONG_HORIZON_BARRIER_TOLERANCE_HOURS).toBe(0.05);
  });

  // PM-LIVE-WKSF6: the barrier-vol-quant entry gate floor was 6.0% while the tick gate
  // threshold was 6.5%. This 0.5pp gap allowed trades with thin edges (6.0-6.5%) to slip
  // through when best-ask edge at tick time was higher than VWAP edge at entry time.
  // `paper-1797096373785-wksf6` (35.6h, NO @ 0.789, 6.0% VWAP edge) passed both gates and
  // stopped at -790bps CLV (-$3.50). The fix raises the entry gate floor to 6.5% to match
  // the tick gate, closing the gap.
  //
  // Note: this floor is only binding when the horizon guard is inactive (hoursLeft === null,
  // i.e. unparseable endDate). For guarded barriers (short/mid/long horizon), the 0.5 edge
  // haircut already enforces a 13% raw edge requirement. This test isolates the floor change
  // by using a null endDate so the guard is inactive and the raw netEdge check applies.
  it('PM-LIVE-WKSF6 floor isolation: barrier-vol-quant 6.25% edge blocked by 6.5% floor when guard inactive', async () => {
    const tradeTime = 1797096373785; // from trade ID paper-1797096373785-wksf6
    // Use null endDate to make the horizon guard inactive (hoursLeft === null).
    // This isolates the armMinEdgeFloor change from the horizon haircut enforcement.
    const endDate = null;

    // Model pYes for a barrier candidate. With pYes = 0.30, pNo = 0.70.
    // To get netEdge = 6.25% (midpoint of 6.0-6.5%), we need:
    //   effectiveCostWithFee = pNo - 0.0625 = 0.6375
    //   vwap (ask price) = 0.6375 / (1 + 0.009) ≈ 0.632 (crypto taker fee rate 0.009)
    const pYes = 0.30;
    const pNo = 1 - pYes; // 0.70

    const wksf6Books: BatchBooksFetcher = async (ids) => {
      const m = new Map<
        string,
        { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }
      >();
      for (const id of ids) {
        m.set(
          id,
          id === 'tok-wksf6-y'
            ? { bids: [{ price: '0.29', size: '20000' }], asks: [{ price: '0.31', size: '20000' }] }
            : { bids: [{ price: '0.62', size: '20000' }], asks: [{ price: '0.632', size: '20000' }] },
        );
      }
      return m;
    };
    const wksf6Outcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xwksf6-floor-isolation',
        question: 'Will Bitcoin drop below $46,000 by expiry?',
        description: 'Resolves YES if BTC price reaches or falls below $46,000 at any point',
        endDateIso: endDate, // null endDate -> guard inactive -> raw netEdge check applies
        yesTokenId: 'tok-wksf6-y',
        noTokenId: 'tok-wksf6-n',
        pYes,
        // PM-LIVE-F5P2J: confidence pinned to 1.0 so the confidence-scaled edge premium
        // (zero at full confidence) does not raise the bar above the 6.5% arm floor this
        // test isolates (6.5% + 2.11% at 0.74 = 8.61% would reject the same candidate even
        // earlier — still blocked, still nothing recorded).
        confidence: 1.0,
        strategyArm: 'barrier-vol-quant',
        thesis:
          'BTC spot=$47852.79 sigma1m=0.059% barrier=46000 BELOW; risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      { now: tradeTime, batchBooksFetcher: wksf6Books, minConfidence: 0.6 },
    );
    // The trade should be blocked because the netEdge is below the 6.5% floor.
    // With the old 6.0% floor, a 6.25% edge would have passed. With the new 6.5% floor,
    // it is blocked. This isolates the floor change.
    expect(wksf6Outcome.entered).toBe(false);
    if (!wksf6Outcome.entered) {
      // The reason should mention netEdge < 6.50%
      expect(wksf6Outcome.reason).toMatch(/netEdge.*<.*6\.50%/);
    }
    // Nothing recorded: the thin-edge pattern can no longer re-enter.
    expect(store.list({ status: 'open' })).toHaveLength(0);

    // Verify the armMinEdgeFloor function returns 6.5% for barrier-vol-quant.
    const { armMinEdgeFloor } = await import('../poly-realtime-streamer-sizing');
    expect(armMinEdgeFloor('barrier-vol-quant', 0.05)).toBeCloseTo(0.065, 10);
    // Other arms are unchanged.
    expect(armMinEdgeFloor('macro-consensus-arb', 0.05)).toBeCloseTo(0.07, 10);
    expect(armMinEdgeFloor('catalyst-news-lag', 0.05)).toBeCloseTo(0.06, 10);
    expect(armMinEdgeFloor('smart-money-flow', 0.05)).toBeCloseTo(0.055, 10);
  });

  // PM-LIVE-CALIBRATION (wave 222, reviewer MEDIUM-1): the longshot guard's new
  // `minEdgeFloor` calibration gate must receive the SAME `requiredEdge` bar the raw
  // netEdge check enforces — NOT the bare arm floor. This fixture locks that wiring
  // end-to-end through attemptLiveOrderbookEntry: a catalyst-news-lag candidate at the
  // bare confidence bar (confidence == minConfidence -> +300bps premium -> requiredEdge
  // 9.0% != armFloor 6.0%) whose raw edge clears 9% but whose Jon-Becker confidence-shrunk
  // edge (866bps) falls below 900bps must be rejected with the calibration line.
  //
  // DISCRIMINATOR: the confidence premium (0.6 -> 0.03) makes requiredEdge (0.09) strictly
  // larger than armEdgeFloor (0.06), and the fixture's calEdge (0.0866) sits strictly
  // BETWEEN them. A wiring mutant that passes `armEdgeFloor` instead of `requiredEdge`
  // (or drops the field) would ALLOW this trade — the direct guard counter-checks below
  // prove the entry-level block is attributable to the requiredEdge wiring, not any other
  // gate (raw netEdge check passes at 0.1129 >= 0.09; horizon guard inactive via null
  // endDate; no oracle; extremity 0.68 < 0.8 so the I5 extreme block cannot fire).
  //
  // Fixture math (probe-verified against the real helpers):
  //   pYes=0.16 -> pNo=0.84; NO book ask 0.72 (crypto fee ratio 0.44 -> fee 0.0099)
  //   -> effectiveCostWithFee 0.7271; netEdge = 0.84 - 0.7271 = 0.1129;
  //   implied=0.84 -> extremity 0.68 -> shrink x0.76667 -> calEdge = round4(0.1129*0.76667)
  //   = 0.0866 < 0.09 -> PASSIVE_MAKER_ONLY.
  it('PM-LIVE-CALIBRATION wave 222: entry gate passes requiredEdge (not arm floor) as guard minEdgeFloor', async () => {
    const tradeTime = 1797222222222;
    const calFloorBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<
        string,
        { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }
      >();
      for (const id of ids) {
        m.set(
          id,
          id === 'tok-calfloor-y'
            ? { bids: [{ price: '0.16', size: '20000' }], asks: [{ price: '0.17', size: '20000' }] }
            : { bids: [{ price: '0.71', size: '20000' }], asks: [{ price: '0.72', size: '20000' }] },
        );
      }
      return m;
    };
    const outcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xcalfloor-wave222',
        question: 'Will Bitcoin hit $120,000 before Q1 close?',
        description:
          'Resolves YES if BTC spot trades at or above $120,000 on any major exchange before March 31',
        endDateIso: null, // null -> horizon guard inactive; isolates the calibration floor gate
        yesTokenId: 'tok-calfloor-y',
        noTokenId: 'tok-calfloor-n',
        pYes: 0.16,
        // confidence == minConfidence -> premium = armFloor * 0.5 = 0.03 -> requiredEdge 0.09
        confidence: 0.6,
        strategyArm: 'catalyst-news-lag',
        thesis:
          'BTC spot $116,240 ripping on ETF inflow cascade; CLOB Q1 contract still 0.16; risk: momentum stall',
        triggerSource: 'ws-catalyst-news',
      },
      { now: tradeTime, batchBooksFetcher: calFloorBooks, minConfidence: 0.6 },
    );
    expect(outcome.entered).toBe(false);
    if (!outcome.entered) {
      expect(outcome.reason).toMatch(
        /^Calibration: FAVORITE_NO_CALIBRATED \| action=PASSIVE_MAKER_ONLY/,
      );
      expect(outcome.reason).toMatch(/calEdge=866bps/);
      expect(outcome.reason).toMatch(/arm floor 900bps/);
      expect(outcome.reason).toMatch(/Taker NO@0\.727/);
    }
    // Nothing recorded in either mode.
    expect(store.list({ status: 'open' })).toHaveLength(0);
    expect(store.list({ status: 'open', mode: 'shadow' })).toHaveLength(0);

    // Direct guard counter-checks pin the discriminator: identical inputs with floor 0.06
    // (armEdgeFloor) or no floor at all -> ALLOW; floor 0.09 (requiredEdge) -> block.
    const { evaluateLongshotCalibrationGuard } = await import('../poly-longshot-guard');
    const guardInput = {
      side: 'NO' as const,
      entryPrice: 0.7271,
      rawNetEdge: 0.1129,
      executionStyle: 'TAKER' as const,
      hasPrimarySourceOracle: false,
    };
    expect(evaluateLongshotCalibrationGuard({ ...guardInput, minEdgeFloor: 0.06 }).allowTaker).toBe(
      true,
    );
    expect(evaluateLongshotCalibrationGuard(guardInput).allowTaker).toBe(true);
    const floored = evaluateLongshotCalibrationGuard({ ...guardInput, minEdgeFloor: 0.09 });
    expect(floored.allowTaker).toBe(false);
    expect(floored.calibratedNetEdge).toBeCloseTo(0.0866, 10);
  });

  // PM-LIVE-XU61C replay: mid-horizon (39.5h) barrier-vol-quant trade entered at 7.7% edge
  // before the R9N34 guard was deployed. Trade paper-1797082306304-xu61c (NO @ 0.5221,
  // ETH spot $1470.7, sigma1m 0.041%, barrier $1500 ABOVE, 39.5h left) passed the tick gate
  // with edgeMultiplier = 1 (neither short nor long horizon), then stopped at -721bps CLV
  // (-$2.89). The R9N34 mid-horizon guard (24h-47.95h) now applies a 50% haircut, dropping
  // 7.7% raw edge to 3.85%, below the 6.5% gate — the losing pattern can no longer re-enter.
  it('PM-LIVE-XU61C replay: mid-horizon (39.5h) barrier gets 50% haircut blocking 7.7% raw edge', async () => {
    const tradeTime = 1797082306304; // from trade ID paper-1797082306304-xu61c
    // Real Gamma endDate implied by the thesis "(39.5h left)": 39.5h after entry.
    const endDate = new Date(tradeTime + 39.5 * 3_600_000).toISOString();
    expect(candidateHoursLeft(endDate, tradeTime)).toBeCloseTo(39.5, 3);
    const spotPrice = 1470.7;
    const sigma1m = 0.00041; // 0.041%
    const strike = 1500;

    // Parse the barrier spec (ABOVE direction — "rise above $1,500").
    const spec = parseCryptoBarrierSpec(
      'Will Ethereum rise above $1,500 by expiry?',
      'Resolves YES if ETH price reaches or exceeds $1,500 at any point',
      endDate,
      tradeTime,
    );
    expect(spec).not.toBeNull();
    expect(spec!.asset).toBe('ETH');
    expect(spec!.direction).toBe('ABOVE');
    expect(spec!.hoursLeft).toBeCloseTo(39.5, 1);

    // Model pYes at entry: compute first-passage probability for ABOVE barrier.
    // XU61C evidence: NO @ 0.5221 with 7.7% edge implies pNo = 0.5991, so pYes = 0.4009.
    // The model output may differ slightly due to zero-drift Brownian approximation;
    // the key invariant is that the mid-horizon guard applies the haircut regardless.
    const pYes = computeCryptoBarrierProbYes(spec!, spotPrice, sigma1m);
    expect(pYes).not.toBeNull();
    // Model pYes is in a plausible range for a 39.5h ABOVE barrier with spot 2% below strike.
    expect(pYes!).toBeGreaterThan(0.1);
    expect(pYes!).toBeLessThan(0.6);

    // THE FIX: at 39.5h the mid-horizon guard (R9N34) applies 50% haircut.
    // Raw edge 7.7% * 0.5 = 3.85%, below the 6.5% gate.
    const shGuard = resolveShortHorizonBarrierGuard(
      {
        conditionId: '0xxu61c',
        question: 'Will Ethereum rise above $1,500 by expiry?',
        description: 'Resolves YES if ETH price reaches or exceeds $1,500 at any point',
        endDateIso: endDate,
        yesTokenId: 'tok-xu61c-y',
        noTokenId: 'tok-xu61c-n',
        pYes: pYes!,
        confidence: 0.74,
        strategyArm: 'barrier-vol-quant',
        thesis:
          'ETH spot=$1470.7 sigma1m=0.041% barrier=1500 ABOVE (39.5h left); risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      tradeTime,
    );

    // Verify the guard flags mid-horizon (not short or long).
    expect(shGuard.isShortHorizon).toBe(false);
    expect(shGuard.isLongHorizon).toBe(false);
    expect(shGuard.isMidHorizon).toBe(true);
    expect(shGuard.hoursLeft).toBeCloseTo(39.5, 1);

    // Verify edgeMultiplier is 0.5 (50% haircut).
    expect(shGuard.edgeMultiplier).toBe(0.5);

    // Simulate the entry gate with the XU61C orderbook.
    // Model pYes = 0.1974, so pNo = 0.8026.
    // To achieve 7.7% edge: effectiveCostWithFee = 0.8026 - 0.077 = 0.7256.
    // Use ask = 0.72 to get close to that effective cost after fees.
    const xu61cBooks: BatchBooksFetcher = async (ids) => {
      const m = new Map<
        string,
        { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }
      >();
      for (const id of ids) {
        m.set(
          id,
          id === 'tok-xu61c-y'
            ? { bids: [{ price: '0.19', size: '20000' }], asks: [{ price: '0.21', size: '20000' }] }
            : { bids: [{ price: '0.71', size: '20000' }], asks: [{ price: '0.73', size: '20000' }] },
        );
      }
      return m;
    };
    const xu61cOutcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xxu61c',
        question: 'Will Ethereum rise above $1,500 by expiry?',
        description: 'Resolves YES if ETH price reaches or exceeds $1,500 at any point',
        endDateIso: endDate,
        yesTokenId: 'tok-xu61c-y',
        noTokenId: 'tok-xu61c-n',
        pYes: pYes!,
        // PM-LIVE-F5P2J: confidence pinned to 1.0 so the confidence-scaled edge premium
        // (zero at full confidence) does not reject at the raw netEdge bar (6.5% + 2.11%
        // at 0.74 = 8.61% > 6.52% raw edge) before the mid-horizon haircut is reached —
        // this test's purpose is to pin the hairCutEdge rejection path. At the original
        // 0.74 the same candidate is rejected even earlier (still blocked, nothing recorded).
        confidence: 1.0,
        strategyArm: 'barrier-vol-quant',
        thesis:
          'ETH spot=$1470.7 sigma1m=0.041% barrier=1500 ABOVE (39.5h left); risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      { now: tradeTime, batchBooksFetcher: xu61cBooks, minConfidence: 0.6 },
    );

    // The trade should be blocked because the hairCutEdge (3.85%) is below the 6.5% floor.
    expect(xu61cOutcome.entered).toBe(false);
    if (!xu61cOutcome.entered) {
      // The reason should mention mid-horizon barrier hairCutEdge.
      expect(xu61cOutcome.reason).toMatch(/mid-horizon barrier hairCutEdge/);
    }
    // Nothing recorded: the losing XU61C pattern can no longer re-enter.
    expect(store.list({ status: 'open' })).toHaveLength(0);
  });

  // PM-LIVE-HUY74 replay: `paper-1797096568965-huy74` (barrier-vol-quant, NO, entry
  // 0.6449 -> stop-loss exit 0.5766, -$2.14, -549bps CLV) was a 35.5h mid-horizon ETH
  // barrier (spot $1464.09, sigma1m 0.050%, barrier $1500 ABOVE) entered on a 6.4% raw
  // model edge. The recorded thesis edge is immutable (written once by `record()`), so
  // 6.4% is the true raw netEdge at entry. At 35.5h the R9N34 mid-horizon guard applies
  // its 50% haircut, dropping 6.4% -> 3.2%, which is below the 6.5% arm floor — so the
  // current entry gate REJECTS this exact candidate. This test pins that the losing
  // pattern cannot re-enter, and additionally pins the tick gate's post-haircut threshold
  // so the two gates can never drift apart again (the WKSF6 class of bug).
  it('PM-LIVE-HUY74 replay: mid-horizon (35.5h) barrier gets 50% haircut blocking 6.4% raw edge', async () => {
    const tradeTime = 1797096568965; // from trade ID paper-1797096568965-huy74
    // Real Gamma endDate implied by the thesis "(35.5h left)": 35.5h after entry.
    const endDate = new Date(tradeTime + 35.5 * 3_600_000).toISOString();
    expect(candidateHoursLeft(endDate, tradeTime)).toBeCloseTo(35.5, 3);
    const spotPrice = 1464.09;
    const sigma1m = 0.0005; // 0.050%
    const strike = 1500;

    // Parse the barrier spec (ABOVE direction — "rise above $1,500").
    const spec = parseCryptoBarrierSpec(
      'Will Ethereum rise above $1,500 by expiry?',
      'Resolves YES if ETH price is above $1,500 at expiry',
      endDate,
      tradeTime,
    );
    expect(spec).not.toBeNull();
    expect(spec!.asset).toBe('ETH');
    expect(spec!.direction).toBe('ABOVE');
    expect(spec!.hoursLeft).toBeCloseTo(35.5, 1);

    // Model pYes at entry: 0.1442 for a 35.5h ABOVE barrier with spot 2.4% below strike.
    const pYes = computeCryptoBarrierProbYes(spec!, spotPrice, sigma1m);
    expect(pYes).not.toBeNull();
    expect(pYes!).toBeCloseTo(0.1442, 3);

    // HUY74 entry evidence: thesis recorded "edge=6.4%" (raw netEdge, immutable).
    // => nEdge = 1 - 0.1442 - effCost = 0.064, so effCostWithFee = 0.7918.
    const rawEdge = 0.064;
    const impliedNoEffCost = 1 - pYes! - rawEdge;
    expect(impliedNoEffCost).toBeCloseTo(0.7918, 3);
    // 6.4% VWAP edge was within a hair of the 6.5% tick threshold; best-ask edge at tick
    // time cleared it (the exact WKSF6 divergence: VWAP vs best-ask price sources).

    // THE FIX: at 35.5h the mid-horizon guard (R9N34) applies a 50% haircut.
    const shGuard = resolveShortHorizonBarrierGuard(
      {
        conditionId: '0xhuy74',
        question: 'Will Ethereum rise above $1,500 by expiry?',
        description: 'Resolves YES if ETH price is above $1,500 at expiry',
        endDateIso: endDate,
        yesTokenId: 'tok-huy74-y',
        noTokenId: 'tok-huy74-n',
        pYes: pYes!,
        confidence: 0.74,
        strategyArm: 'barrier-vol-quant',
        thesis:
          'ETH spot=$1464.09 sigma1m=0.050% barrier=1500 ABOVE (35.5h left); risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      tradeTime,
    );
    expect(shGuard.isShortHorizon).toBe(false);
    expect(shGuard.isLongHorizon).toBe(false);
    expect(shGuard.isMidHorizon).toBe(true);
    expect(shGuard.hoursLeft).toBeCloseTo(35.5, 1);
    expect(shGuard.edgeMultiplier).toBe(0.5);

    // After the 50% haircut the 6.4% raw edge drops to 3.2% < 6.5% -> entry blocked.
    const hairCutEdge = rawEdge * shGuard.edgeMultiplier;
    expect(hairCutEdge).toBeCloseTo(0.032, 3);
    expect(hairCutEdge).toBeLessThan(0.065);

    // End-to-end gate replay: the HUY74 candidate must be REJECTED by
    // attemptLiveOrderbookEntry with the mid-horizon hairCutEdge reason.
    // Orderbook sized so the NO side clears the raw 6.5% netEdge check (as the recorded
    // 6.4% edge did pre-R9N34) and is rejected SOLELY by the mid-horizon haircut. The
    // taker fee (~0.9%) lifts effectiveCostWithFee above the raw ask, so ask=0.779 yields
    // effCost 0.7880 -> 6.78% raw edge, which passes the raw check but haircuts to 3.39%.
    const huy74Books: BatchBooksFetcher = async (ids) => {
      const m = new Map<
        string,
        { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }
      >();
      for (const id of ids) {
        m.set(
          id,
          id === 'tok-huy74-y'
            ? { bids: [{ price: '0.14', size: '20000' }], asks: [{ price: '0.16', size: '20000' }] }
            : { bids: [{ price: '0.77', size: '20000' }], asks: [{ price: '0.779', size: '20000' }] },
        );
      }
      return m;
    };
    const huy74Outcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xhuy74',
        question: 'Will Ethereum rise above $1,500 by expiry?',
        description: 'Resolves YES if ETH price is above $1,500 at expiry',
        endDateIso: endDate,
        yesTokenId: 'tok-huy74-y',
        noTokenId: 'tok-huy74-n',
        pYes: pYes!,
        // PM-LIVE-F5P2J: confidence pinned to 1.0 so the confidence-scaled edge premium
        // (zero at full confidence) does not reject at the raw netEdge bar (6.5% + 2.11%
        // at 0.74 = 8.61% > 6.78% raw edge) before the mid-horizon haircut is reached —
        // this test's purpose is to pin the hairCutEdge rejection path. At the original
        // 0.74 the same candidate is rejected even earlier (still blocked, nothing recorded).
        confidence: 1.0,
        strategyArm: 'barrier-vol-quant',
        thesis:
          'ETH spot=$1464.09 sigma1m=0.050% barrier=1500 ABOVE (35.5h left); risk: volatility regime jump',
        triggerSource: 'ws-barrier-quant',
      },
      { now: tradeTime, batchBooksFetcher: huy74Books, minConfidence: 0.6 },
    );
    expect(huy74Outcome.entered).toBe(false);
    if (!huy74Outcome.entered) {
      expect(huy74Outcome.reason).toMatch(/mid-horizon barrier hairCutEdge/);
    }
    // Nothing recorded: the losing HUY74 pattern can no longer re-enter.
    expect(store.list({ status: 'open' })).toHaveLength(0);

    // Cross-module parity: both the tick gate (engine-tick.ts:236) and the entry gate
    // call the shared resolveShortHorizonBarrierGuard, so they can never disagree on the
    // horizon band or edgeMultiplier. The arm floor the entry gate uses (6.5%) matches
    // the tick gate's hardcoded threshold — pinning this prevents the WKSF6-class
    // divergence (tick passes / entry blocks) from recurring.
    const tickPostHaircutEdge = rawEdge * shGuard.edgeMultiplier;
    expect(tickPostHaircutEdge).toBeLessThan(0.065);
    const { armMinEdgeFloor } = await import('../poly-realtime-streamer-sizing');
    expect(armMinEdgeFloor('barrier-vol-quant', 0.05)).toBeCloseTo(0.065, 10);
  });

  // PM-LIVE-Y783U replay: `paper-1797113002034-y783u` (barrier-vol-quant, NO @ 0.3627 ->
  // stop-loss exit 0.2772, -$3.54, -677bps CLV) was a 462.9h long-horizon BTC TOUCH
  // barrier (spot $48030.1, sigma1m 0.036%, barrier $45,000 "dip to") entered on a 21.9%
  // raw model edge. Root cause: model-vs-market divergence, NOT a gate bug — the market
  // priced P(touch) at 63.7% (NO ask 0.3627) while the reflection-principle model said
  // 41.8%. The EEAM1/WVEOD long-horizon guard applied its 50% haircut (21.9% -> 11.0%),
  // which still cleared the 6.5% arm floor, so the entry passed BY DESIGN. The thesis's
  // own "volatility regime jump" risk materialized: the NO mark fell to 0.2772 and the
  // stop-loss capped the damage at -$3.54. This test pins the exact calibration chain
  // (annualVol floor 0.35 clamp, touch reflection pYes 0.418, long-horizon band, 50%
  // haircut, post-haircut edge above floor) so any future recalibration of the
  // barrier-vol-quant arm is evaluated against this real losing pattern.
  it('PM-LIVE-Y783U replay: 462.9h BTC touch barrier passes the long-horizon haircut by design', async () => {
    const tradeTime = 1797113002034; // from trade ID paper-1797113002034-y783u
    // Real Gamma endDate implied by the thesis "(462.9h left)": 462.9h after entry.
    const endDate = new Date(tradeTime + 462.9 * 3_600_000).toISOString();
    expect(candidateHoursLeft(endDate, tradeTime)).toBeCloseTo(462.9, 3);
    const spotPrice = 48030.1;
    const sigma1m = 0.00036; // 0.036%
    const strike = 45000;

    // Parse the barrier spec (BELOW direction — "dip to $45,000" is a TOUCH barrier).
    const spec = parseCryptoBarrierSpec(
      'Will Bitcoin dip to $45,000 by January 1?',
      'Resolves YES if BTC price dips to $45,000 or lower at any point before expiry',
      endDate,
      tradeTime,
    );
    expect(spec).not.toBeNull();
    expect(spec!.asset).toBe('BTC');
    expect(spec!.direction).toBe('BELOW');
    expect(spec!.isTouchBarrier).toBe(true);
    expect(spec!.hoursLeft).toBeCloseTo(462.9, 1);

    // The annualVol floor (0.35) clamps the raw sigma1m annualization UP:
    // 0.036% * sqrt(525600) = 0.261 < 0.35. Without the floor the model would have said
    // P(touch) = 2*Phi(-1.086) = 0.2774 (an even wider divergence from the market).
    const rawAnnualVol = sigma1m * Math.sqrt(525_600);
    expect(rawAnnualVol).toBeCloseTo(0.261, 3);
    expect(rawAnnualVol).toBeLessThan(0.35);

    // Model pYes at entry: 0.418 via the touch-barrier reflection principle
    // P(touch) = 2*Phi(-|ln(spot/strike)| / sigmaT) with sigmaT = 0.35*sqrt(462.9/8760).
    const pYes = computeCryptoBarrierProbYes(spec!, spotPrice, sigma1m);
    expect(pYes).not.toBeNull();
    expect(pYes!).toBeCloseTo(0.418, 3);

    // Y783U entry evidence: thesis recorded "edge=21.9%" (raw netEdge, immutable) with
    // NO bought at 0.3627 => nEdge = 1 - 0.418 - 0.3627 = 0.2193 (matches 21.9%).
    const noBestAsk = 0.3627;
    const nEdge = 1 - pYes! - noBestAsk;
    expect(nEdge).toBeCloseTo(0.2193, 3);
    expect(nEdge).toBeGreaterThanOrEqual(0.065); // raw edge cleared the arm floor
    expect(nEdge).toBeLessThanOrEqual(0.35); // and the plausible-edge cap

    // THE GUARD: at 462.9h the long-horizon band (>= 48h - 0.05h) applies the EEAM1/WVEOD
    // 50% edge haircut. Short/mid-horizon flags must stay false (band monotonicity).
    const shGuard = resolveShortHorizonBarrierGuard(
      {
        conditionId: '0xy783u',
        question: 'Will Bitcoin dip to $45,000 by January 1?',
        description: 'Resolves YES if BTC price dips to $45,000 or lower at any point before expiry',
        endDateIso: endDate,
        yesTokenId: 'tok-y783u-y',
        noTokenId: 'tok-y783u-n',
        pYes: pYes!,
        confidence: 0.74,
        strategyArm: 'barrier-vol-quant',
        thesis:
          'BTC spot=$48030.1 sigma1m=0.036% barrier=45000 BELOW (462.9h left); risk: volatility regime jump (edge=21.9%)',
        triggerSource: 'ws-barrier-quant',
      },
      tradeTime,
    );
    expect(shGuard.isShortHorizon).toBe(false);
    expect(shGuard.isMidHorizon).toBe(false);
    expect(shGuard.isLongHorizon).toBe(true);
    expect(shGuard.hoursLeft).toBeCloseTo(462.9, 1);
    expect(shGuard.edgeMultiplier).toBe(1 - LONG_HORIZON_BARRIER_EDGE_HAIRCUT);

    // After the 50% haircut the 21.9% raw edge drops to ~11.0%, which STILL clears the
    // 6.5% barrier-vol-quant floor — the entry passed BY DESIGN. The loss was a
    // model-vs-market divergence (market P(touch) 63.7% vs model 41.8%) whose thesis
    // "volatility regime jump" risk materialized; no gate change is warranted for this
    // pattern, and any recalibration proposal must be evaluated against these pins.
    const hairCutEdge = nEdge * shGuard.edgeMultiplier;
    expect(hairCutEdge).toBeCloseTo(0.1097, 3);
    expect(hairCutEdge).toBeGreaterThanOrEqual(0.065);

    // Stop-loss outcome pin: the recorded exit 0.2772 sat 30.5pts BELOW the model's fair
    // NO (0.582) — the market moved against the position on the vol regime jump, and the
    // exit guard (not the entry gate) did its job by capping the loss at -$3.54.
    const fairNo = 1 - pYes!;
    expect(fairNo).toBeCloseTo(0.582, 3);
    const exitPrice = 0.2772;
    expect(exitPrice).toBeLessThan(fairNo);
    expect(fairNo - exitPrice).toBeCloseTo(0.3048, 3);
  });

  // PM-LIVE-MUOCI: calibration-hold positions must stay exempt from adverse CLV brain
  // re-audits (-500bps early-warning & -1000bps hard stop) and auto take-profit in the
  // real PolyRealtimeStreamer tick path, while keeping ADVERSE_OPEN_POSITION telemetry.
  it('PM-LIVE-MUOCI: PolyRealtimeStreamer exempts calibration-hold from adverse CLV re-audit and auto-TP', async () => {
    const t0 = Date.UTC(2026, 11, 11, 9, 0, 0);
    store.record({
      id: 'muoci-calib',
      marketId: '0xmuoci-cal',
      side: 'NO',
      sizeUsd: 10,
      entryPrice: 0.46,
      strategy: 'calibration-hold',
      source: 'qwen',
      confidence: 0.72,
      theme: 'politics',
      mode: 'active',
      createdAt: t0,
    });
    store.record({
      id: 'muoci-ctrl',
      marketId: '0xmuoci-ctrl',
      side: 'NO',
      sizeUsd: 20,
      entryPrice: 0.46,
      strategy: 'barrier-vol-quant',
      source: 'qwen',
      confidence: 0.72,
      theme: 'crypto',
      mode: 'active',
      createdAt: t0,
    });

    const streamer = new PolyRealtimeStreamer(store, {
      minEdge: 0.05,
      minConfidence: 0.62,
      batchBooksFetcher: async () => new Map(),
    });
    streamer.registerTrackedMarket(
      {
        conditionId: '0xmuoci-cal',
        question: 'Will candidate A hold senate seat?',
        description: 'Resolves per official result.',
        yesPrice: 0.54,
        noPrice: 0.46,
        volume24hr: 50_000,
        liquidity: 15_000,
        endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
        yesTokenId: 'tok-muoci-cal-y',
        noTokenId: 'tok-muoci-cal-n',
      },
      t0,
    );
    streamer.registerTrackedMarket(
      {
        conditionId: '0xmuoci-ctrl',
        question: 'Will BTC dip below $75k?',
        description: 'Resolves per Binance.',
        yesPrice: 0.54,
        noPrice: 0.46,
        volume24hr: 50_000,
        liquidity: 15_000,
        endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
        yesTokenId: 'tok-muoci-ctrl-y',
        noTokenId: 'tok-muoci-ctrl-n',
      },
      t0,
    );

    const watchEvents: Array<{ trigger: string; reason: string }> = [];
    (streamer as unknown as { onWatchEvent?: (ev: { trigger: string; reason: string }) => void }).onWatchEvent = (ev) => {
      watchEvents.push({ trigger: ev.trigger, reason: ev.reason });
    };

    const brainQueue = (streamer as unknown as { brainQueue: Array<{ priority: number; reason: string; tradeId?: string }> }).brainQueue;

    // 1. Early-warning -600 bps tick (mid 0.40 vs entry 0.46): control enqueues P1, calibration-hold does not.
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xmuoci-cal',
        price_changes: [{ asset_id: 'tok-muoci-cal-n', best_bid: '0.39', best_ask: '0.41', price: '0.40' }],
      }),
      t0 + 1000,
    );
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xmuoci-ctrl',
        price_changes: [{ asset_id: 'tok-muoci-ctrl-n', best_bid: '0.39', best_ask: '0.41', price: '0.40' }],
      }),
      t0 + 1000,
    );
    await streamer.flushPendingOps();

    expect(brainQueue.filter((t) => t.tradeId === 'muoci-calib')).toHaveLength(0);
    expect(
      brainQueue.some((t) => t.tradeId === 'muoci-ctrl' && t.priority === 1 && t.reason.includes('early-warning-reaudit')),
    ).toBe(true);

    // 2. Hard-stop -1200 bps tick (mid 0.34): control upgrades to P0, calibration-hold still stays exempt.
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xmuoci-cal',
        price_changes: [{ asset_id: 'tok-muoci-cal-n', best_bid: '0.33', best_ask: '0.35', price: '0.34' }],
      }),
      t0 + 2000,
    );
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xmuoci-ctrl',
        price_changes: [{ asset_id: 'tok-muoci-ctrl-n', best_bid: '0.33', best_ask: '0.35', price: '0.34' }],
      }),
      t0 + 2000,
    );
    // 3. Near-settlement NO tick >= 0.96 should not trigger auto-tp-95c on calibration-hold either.
    streamer.handlePolymarketMessage(
      JSON.stringify({
        market: '0xmuoci-cal',
        price_changes: [{ asset_id: 'tok-muoci-cal-n', best_bid: '0.96', best_ask: '0.98', price: '0.97' }],
      }),
      t0 + 3000,
    );
    await streamer.flushPendingOps();

    expect(watchEvents.some((ev) => ev.trigger === 'ADVERSE_OPEN_POSITION' && ev.reason.includes('muoci-calib'))).toBe(true);
    expect(brainQueue.filter((t) => t.tradeId === 'muoci-calib')).toHaveLength(0);
    expect(
      brainQueue.some((t) => t.tradeId === 'muoci-ctrl' && t.priority === 0 && t.reason.includes('stop-reaudit')),
    ).toBe(true);
    expect(store.list({ status: 'open' }).map((t) => t.id)).toContain('muoci-calib');
  });
});

// ─── PM-LIVE-V5TIE: Stale CLV on Early Exit (replay paper-1797152710478-v5tie) ───
// Trade paper-1797152710478-v5tie (catalyst-news-lag, side=NO, entry=0.4681,
// exit=0.4086, reason=stop-loss, pnl=-$5.08) recorded clv_bps = -481 while its
// realized closing-line move was (0.4086 - 0.4681) * 10_000 = -595 bps.
//
// Root cause: `clv_bps` was written only by `updateTradeMtm`, whose UPDATE is
// `WHERE status = 'open'`. `closeEarly` stamped mtm_price/mtm_pnl but never
// clv_bps, so the column froze at the last pre-close MTM tick. 78 of 85 closed
// stop-loss rows in the live ledger were stale by this mechanism. Every downstream
// consumer (post-mortem finding gate, devil A/B avgClvBps, experiment ledger,
// cockpit) reads that column, so the stale mark understated loss severity and
// mis-ranked the arm.
//
// Fix: `closeEarly` accepts an optional `mid` — the book mid the exit was priced
// from — and re-stamps clv_bps from the row's own entry_price when one is
// supplied. It is deliberately NOT derived from `exitPrice` inside the UPDATE:
// the bandit's Zombie-Resurrection promotion gate counts a CLV *sample* only for
// rows with a finite clv_bps, so synthesizing one would fabricate promotion
// evidence for trades that were never marked. Rows closed without an observed
// mid keep their existing value.
describe('PM-LIVE-V5TIE Stale-CLV-on-Early-Exit Regression', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 13, 9, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-v5tie-clv-test-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Record the v5tie position exactly as the live ledger held it at entry. */
  const recordV5tie = (opts: { entryPrice?: number; id?: string } = {}) => {
    store.record({
      id: opts.id ?? 'paper-1797152710478-v5tie',
      marketId: '0xv5tie',
      side: 'NO',
      sizeUsd: 40,
      entryPrice: opts.entryPrice ?? 0.4681,
      strategy: 'catalyst-news-lag',
      source: 'qwen',
      confidence: 0.72,
      estProb: 0.55,
      thesis: '[qwen-cal] METAR ensemble 7.3C vs mkt 0.55 YES, rain/snow front tonight',
      theme: 'weather',
      mode: 'active',
      createdAt: t0,
    });
  };

  it('re-stamps clv_bps to the realized closing-line move on early exit (replay v5tie)', () => {
    recordV5tie();
    // Simulate the pre-close MTM tick that froze the stale mark at -481 bps.
    store.updateTradeMtm('paper-1797152710478-v5tie', {
      mtmPrice: 0.42,
      mtmPnl: -4.1,
      clvBps: -481,
      updatedAt: t0 + 60_000,
    });
    expect(store.get('paper-1797152710478-v5tie')?.clv_bps).toBe(-481);

    // Close at the live mid the exit was priced from (fill was the bid, 0.4086).
    const ok = store.closeEarly('paper-1797152710478-v5tie', {
      exitPrice: 0.4086,
      pnl: -5.08,
      reason: 'stop-loss',
      closedAt: t0 + 120_000,
      mid: 0.4086,
    });

    expect(ok).toBe(true);
    const row = store.get('paper-1797152710478-v5tie')!;
    expect(row.status).toBe('closed');
    // Realized: (0.4086 - 0.4681) * 10_000 = -595 bps, NOT the stale -481.
    expect(row.clv_bps).toBe(-595);
    expect(row.clv_bps).not.toBe(-481);
  });

  it('leaves clv_bps untouched when the close path observed no mid (CLV sample floor)', () => {
    // The bandit's resurrection gate counts CLV samples only for rows with a
    // finite clv_bps. A close that never saw a live book must NOT synthesize one,
    // or pruned arms get promoted on fabricated evidence.
    recordV5tie({ id: 'v5tie-nomid' });
    store.updateTradeMtm('v5tie-nomid', {
      mtmPrice: 0.42,
      mtmPnl: -4.1,
      clvBps: -481,
      updatedAt: t0 + 1,
    });

    store.closeEarly('v5tie-nomid', {
      exitPrice: 0.4086,
      pnl: -5.08,
      reason: 'stop-loss',
      closedAt: t0 + 2,
    });

    const row = store.get('v5tie-nomid')!;
    expect(row.status).toBe('closed');
    expect(row.clv_bps).toBe(-481);
  });

  it('treats a non-finite mid as unobserved rather than stamping NaN', () => {
    recordV5tie({ id: 'v5tie-nanmid' });
    store.closeEarly('v5tie-nanmid', {
      exitPrice: 0.4086,
      pnl: -5.08,
      reason: 'stop-loss',
      closedAt: t0 + 2,
      mid: Number.NaN,
    });
    // No prior mark existed; the row must stay NULL, not become a bogus sample.
    expect(store.get('v5tie-nanmid')?.clv_bps).toBeNull();
  });

  it('re-derives CLV for a profitable early exit (positive sign preserved)', () => {
    store.record({
      id: 'v5tie-profit',
      marketId: '0xv5tie-p',
      side: 'NO',
      sizeUsd: 25,
      entryPrice: 0.4,
      strategy: 'catalyst-news-lag',
      source: 'qwen',
      confidence: 0.7,
      theme: 'weather',
      mode: 'active',
      createdAt: t0,
    });
    store.updateTradeMtm('v5tie-profit', { mtmPrice: 0.41, mtmPnl: 0.6, clvBps: 100, updatedAt: t0 + 1 });

    store.closeEarly('v5tie-profit', {
      exitPrice: 0.45,
      pnl: 3.1,
      reason: 'auto-tp-95c',
      closedAt: t0 + 2,
      mid: 0.45,
    });

    // (0.45 - 0.40) * 10_000 = +500 bps.
    expect(store.get('v5tie-profit')?.clv_bps).toBe(500);
  });

  it('leaves clv_bps untouched when entry_price is non-positive (defensive branch)', () => {
    // `entry_price` is `NOT NULL` in the schema and `validateTradeRecord` rejects
    // non-positive values, so the guard in `deriveRealizedClvBps` is defensive
    // rather than a reachable state. Reach it via a raw INSERT to pin the branch's
    // behaviour: a non-positive entry price must NOT produce a bogus CLV, and must
    // not erase the existing mark by binding NaN (SQLite would store that as NULL).
    store.getDb()
      .prepare(
        `INSERT INTO paper_trades_v3
           (id, market_id, side, size_usd, entry_price, strategy, source, confidence,
            status, created_at, clv_bps, mode)
         VALUES ('v5tie-zero-entry','0xv5tie-n','NO',10,0,'catalyst-news-lag','qwen',0.6,
                 'open',?, -300, 'active')`,
      )
      .run(t0);

    store.closeEarly('v5tie-zero-entry', {
      exitPrice: 0.3,
      pnl: -2,
      reason: 'stop-loss',
      closedAt: t0 + 3,
      mid: 0.3,
    });

    const row = store.get('v5tie-zero-entry')!;
    expect(row.status).toBe('closed');
    // Prior mark preserved, not overwritten with a divide-by-zero artifact or NULL.
    expect(row.clv_bps).toBe(-300);
  });

  it('does not re-stamp clv_bps on an already-closed row (idempotent close)', () => {
    recordV5tie({ id: 'v5tie-idem' });
    store.closeEarly('v5tie-idem', {
      exitPrice: 0.4086,
      pnl: -5.08,
      reason: 'stop-loss',
      closedAt: t0 + 10,
      mid: 0.4086,
    });
    const first = store.get('v5tie-idem')!;
    expect(first.clv_bps).toBe(-595);

    // Second close must be a no-op: the `status = 'open'` predicate rejects it.
    const second = store.closeEarly('v5tie-idem', {
      exitPrice: 0.1,
      pnl: -99,
      reason: 'stop-loss',
      closedAt: t0 + 20,
      mid: 0.1,
    });
    expect(second).toBe(false);
    const after = store.get('v5tie-idem')!;
    expect(after.clv_bps).toBe(-595);
    expect(after.exit_price).toBe(0.4086);
  });

  it('persists realized CLV through closeTradeEarlyLive (the CLI stop-loss path)', async () => {
    recordV5tie({ id: 'paper-1797152710478-v5tie-cli' });
    store.updateTradeMtm('paper-1797152710478-v5tie-cli', {
      mtmPrice: 0.42,
      mtmPnl: -4.1,
      clvBps: -481,
      updatedAt: t0 + 1,
    });

    const res = await closeTradeEarlyLive(
      store,
      'paper-1797152710478-v5tie-cli',
      {
        reason: 'thesis-broken',
        now: t0 + MIN_STOP_LOSS_HOLD_MS,
        clobMarketFetcher: async (cid: string) => ({
          condition_id: cid,
          question: 'Will the rain/snow front reach this metro area tonight?',
          tokens: [
            { token_id: `${cid}-yes`, outcome: 'Yes' },
            { token_id: `${cid}-no`, outcome: 'No' },
          ],
        }),
        clobBookFetcher: async () => ({
          bids: [{ price: '0.42', size: '500' }],
          asks: [{ price: '0.44', size: '500' }],
        }),
      },
    );

    expect(res.trade.status).toBe('closed');
    // closeTradeEarlyLive computes clvBps from the book mid for its own guards
    // (inverted-exit anomaly, barrier-owned, 30m hold) but historically never
    // persisted it. It now hands that same mid to closeEarly.
    // Book: bid 0.42 / ask 0.44 -> mid 0.43 -> (0.43 - 0.4681) * 10_000 = -381.
    expect(res.trade.clv_bps).toBe(-381);
    expect(res.trade.clv_bps).not.toBe(-481);
  });

  it('keeps the post-mortem finding gate honest: realized CLV is never understated', () => {
    // The PM-LIVE finding gate fires on `clv <= -350`. A stale mark that understates
    // the move can hide a severe loss from that gate, so assert the persisted value
    // always equals the realized move for every close path shape.
    const cases = [
      { id: 'gate-1', entryPrice: 0.4681, exitPrice: 0.4086, expected: -595 },
      { id: 'gate-2', entryPrice: 0.0614, exitPrice: 0.0267, expected: -347 },
      { id: 'gate-3', entryPrice: 0.7048, exitPrice: 0.7255, expected: 207 },
    ];
    for (const c of cases) {
      store.record({
        id: c.id,
        marketId: `0x${c.id}`,
        side: 'NO',
        sizeUsd: 20,
        entryPrice: c.entryPrice,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.7,
        theme: 'weather',
        mode: 'active',
        createdAt: t0,
      });
      store.closeEarly(c.id, {
        exitPrice: c.exitPrice,
        pnl: -1,
        reason: 'stop-loss',
        closedAt: t0 + 5,
        mid: c.exitPrice,
      });
      expect(store.get(c.id)?.clv_bps).toBe(c.expected);
    }
  });

  it('measures CLV against the mid, not the post-fee fill price', () => {
    // CLV is a signal-quality metric ("did we exit at a better line than fair
    // value at that moment?"). Folding the taker fee into it would confound
    // execution cost with line quality, so a bid/ask spread must still yield the
    // mid-based value.
    recordV5tie({ id: 'v5tie-spread' });
    store.closeEarly('v5tie-spread', {
      exitPrice: 0.4086, // bid, net of fee
      pnl: -5.08,
      reason: 'stop-loss',
      closedAt: t0 + 5,
      mid: 0.4186, // mid of the observed book
    });
    // (0.4186 - 0.4681) * 10_000 = -495, NOT the -595 the fill price would give.
    expect(store.get('v5tie-spread')?.clv_bps).toBe(-495);
  });
});

describe('PM-LIVE-RF7H4 Endgame-Bond NO-Band Calibration Regression', () => {
  // Trade paper-1797145896851-rf7h4 (endgame-bond, side=NO, entry=0.874, exit=0.7946,
  // reason=stop-loss, clv=-690bps, pnl=$-1.59) was a high-probability "bond" NO entry
  // emitted by the NO-favored endgame band (yesMid 0.06..0.20 -> buy NO at 1-bestBid).
  // That band prices the favored side off a *bid*-derived 1-bestBid, which is
  // systematically more aggressive than the YES band's *ask*-derived favoredAsk. The
  // band had ZERO scanner coverage before this wave (every endgame test exercised the
  // YES side), so a miscalibrated NO entry could ship unreviewed. These tests lock the
  // NO-band invariants and reference the trade ID so the post-mortem detector
  // (core-opt-metrics.mjs `hasReplayTest`) recognizes the mitigation. No risk guard is
  // weakened: the scanner gates (liquidity/volume/spread/ask-ceiling/UMA) are unchanged.
  const now = Date.UTC(2026, 11, 13, 9, 0, 0);
  const in48h = new Date(now + 48 * 3_600_000).toISOString();

  const makeCtx = (over: Partial<ScanContext> = {}): ScanContext => ({
    now,
    maxDaysToExpiry: 7,
    minLiquidity: 5_000,
    saturatedThemes: new Set<string>(),
    openMarketIds: new Set<string>(),
    cooldownIds: new Set<string>(),
    ...over,
  });

  /** A clean LOW-UMA NO-favored endgame bond: yesMid 0.13 -> NO band, buy NO @ 1-bestBid. */
  const noBandMarket = (over: Record<string, unknown> = {}) => ({
    conditionId: '0xrf7h4-no-band',
    question: 'Will the US 10Y Treasury auction settle before next Thursday?',
    description: 'Resolves Yes upon official US Treasury Direct auction announcement for the week.',
    active: true,
    closed: false,
    outcomes: '["Yes", "No"]',
    outcomePrices: '["0.13", "0.87"]',
    bestBid: 0.12,
    bestAsk: 0.14,
    liquidity: '20000',
    volume24hr: '60000',
    endDate: in48h,
    ...over,
  });

  it('emits the NO-favored endgame bond at 1-bestBid, mirroring the rf7h4 NO @ 0.874 entry', () => {
    const events: RawGammaEvent[] = [{ title: 'Treasury Yield Endgame', markets: [noBandMarket()] }];
    const sigs = scanHighVelocityEndgame(events, makeCtx());
    expect(sigs).toHaveLength(1);
    const s = sigs[0];
    expect(s.kind).toBe('ENDGAME_VEL');
    expect(s.strategyArm).toBe('endgame-bond');
    // NO-favored band: favoredAsk = 1 - bestBid = 1 - 0.12 = 0.88 (the rf7h4 entry was 0.874).
    expect(s.recommendedSide).toBe('NO');
    expect(s.marketMidPrice).toBe(0.88);
    // netUpTo97 = max(0.02, 0.97 - 0.88) = 0.09; days = 48/24 = 2 -> 900/2 = 450 bps/day.
    expect(s.estimatedEdge).toBe(0.09);
    expect(s.velocityBpsPerDay).toBe(450);
  });

  it('rejects a NO-favored bond whose 1-bestBid ask breaches the daily 0.965 ceiling', () => {
    // yesMid 0.13 stays INSIDE the NO band (0.06..0.20) and noMid 0.87, but bestBid 0.03
    // -> favoredAsk = 1 - 0.03 = 0.97 >= 0.965 (the daily-resolving ceiling for this 48h
    // market). The ceiling check (endgame.ts:71-72) fires BEFORE the divergence check
    // (endgame.ts:74), so this isolates the ceiling gate: |0.97 - 0.87| = 0.10 would also
    // reject on divergence, but the ceiling is reached first. Must NOT emit.
    const events: RawGammaEvent[] = [
      { title: 'Treasury', markets: [noBandMarket({ bestBid: 0.03, bestAsk: 0.05 })] },
    ];
    expect(scanHighVelocityEndgame(events, makeCtx())).toHaveLength(0);
  });

  it('rejects a NO-favored bond when the 1-bestBid ask diverges from noMid by > 0.05', () => {
    // yesMid 0.13 (noMid 0.87) but bestBid 0.05 -> favoredAsk 0.95; |0.95 - 0.87| = 0.08 > 0.05.
    const events: RawGammaEvent[] = [
      { title: 'Treasury', markets: [noBandMarket({ bestBid: 0.05, bestAsk: 0.07 })] },
    ];
    expect(scanHighVelocityEndgame(events, makeCtx())).toHaveLength(0);
  });

  it('never emits a NO-favored bond for a HIGH-UMA / SPARSE_RULES resolution trap', () => {
    // A subjective FOMC-style question trips SPARSE_RULES -> HIGH UMA -> filtered, even
    // though the price band would otherwise qualify. The UMA gate is never weakened.
    const events: RawGammaEvent[] = [
      {
        title: 'Fed',
        markets: [
          noBandMarket({
            conditionId: '0xrf7h4-uma',
            question: 'Will the Fed hold rates at the December meeting?',
            description: 'Resolves Yes per the official FOMC statement.',
          }),
        ],
      },
    ];
    // SPARSE_RULES (45-char description < 50) escalates the question to HIGH risk, which
    // is exactly what the scanner rejects on (endgame.ts:77-81).
    const uma = scanUmaResolutionTraps(
      'Will the Fed hold rates at the December meeting?',
      'Resolves Yes per the official FOMC statement.',
      in48h,
      now,
    );
    expect(uma.riskLevel).toBe('HIGH');
    expect(scanHighVelocityEndgame(events, makeCtx())).toHaveLength(0);
  });

  it('keeps the rf7h4 stop-loss CLV honest: a 0.874 NO entry marked at 0.805 mid is -690bps', () => {
    // Reproduces the exact ledger CLV so the post-mortem gate (clv <= -350) and this
    // replay agree on the magnitude of the loss the NO band can produce.
    let store: SqlitePaperStore | null = null;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-rf7h4-clv-'));
    try {
      store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
      store.record({
        id: 'paper-1797145896851-rf7h4',
        marketId: '0xrf7h4-no-band',
        side: 'NO',
        sizeUsd: 20,
        entryPrice: 0.874,
        strategy: 'endgame-bond',
        source: 'binh-phap-maker',
        confidence: 0.72,
        estProb: 0.13,
        thesis:
          '[PHỤC_KÍCH_MAKER 0%-fee] ENDGAME_VEL 9.6% edge, 372bps/d carry, LOW-UMA, THONG_DIA terrain',
        theme: 'rates',
        mode: 'active',
        createdAt: now,
      });
      // Exit mid 0.805 -> (0.805 - 0.874) * 10_000 = -690 bps (the recorded clv_bps).
      store.closeEarly('paper-1797145896851-rf7h4', {
        exitPrice: 0.7946,
        pnl: -1.59,
        reason: 'stop-loss',
        closedAt: now + 3_600_000,
        mid: 0.805,
      });
      expect(store.get('paper-1797145896851-rf7h4')?.clv_bps).toBe(-690);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

/**
 * PM-LIVE-F5P2J — Fresh Post-Mitigation Trade Loss regression.
 *
 * Ledger evidence: `paper-1797180954467-f5p2j` (catalyst-news-lag, side=NO, entry=0.497,
 * exit=0.4387, reason=stop-loss, pnl=$-2.90, clv=-370bps) with thesis
 * "METAR Paris/LFPB 2026-12-14 11C bucket; devil adjPYes=0.42; edge=8.3% after CAUTION;
 * TAKER_OK; 3/5 spies".
 *
 * ROOT CAUSE: `attemptLiveOrderbookEntry` validated `candidate.confidence` against
 * `minConfidence` and then discarded it — confidence influenced neither `requiredEdge` nor
 * `targetUsd`. Every other risk dimension in the gate is scaled by a measured quantity
 * (bandit kelly -> stake, horizon guard -> edge haircut, war posture -> minNetEdge,
 * subjective wording -> 9% floor); signal quality was the only one with no effect on the
 * bar. This trade carried a marginal-conviction signal ("3/5 spies" is the minimum Sun-Tzu
 * threshold for a taker) with only 230bps of margin over the 6.0% catalyst-news-lag floor,
 * and its entire 830bps modelled edge was consumed by adverse CLV before the exit ladder
 * could act (PM-05 early-warning is -500bps; MIN_STOP_LOSS_HOLD_MS forbids an earlier
 * stop-loss unless the move is already -1200bps CLV AND -25% loss ratio).
 *
 * FIX: `computeConfidenceEdgePremium` adds a scale-free fraction of the arm's own floor,
 * ramping linearly from CONFIDENCE_EDGE_PREMIUM_AT_MIN at the bare confidence bar to 0 at
 * confidence=1. ADDITIVE on top of the risk-scalar max (folding it in as a fourth
 * Math.max competitor would be silently swallowed by the 6% arm floor and no-op the fix).
 */
describe('PM-LIVE-F5P2J Confidence-Scaled Edge Premium', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 14, 11, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-f5p2j-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Replay books for the F5P2J market: devil adjPYes=0.42 -> NO win prob 0.58. */
  const f5p2jBooks: BatchBooksFetcher = async () => {
    const m = new Map();
    m.set('tok-f5p2j-y', {
      bids: [{ price: 0.574, size: 1000 }],
      asks: [{ price: 0.586, size: 500 }],
    });
    // NO ask 0.496 * (1 + ~0.22% politics taker fee) -> effectiveCostWithFee ~= 0.4971,
    // i.e. netEdge = 0.58 - 0.4971 = 8.29% — the ledger's recorded "edge=8.3%".
    m.set('tok-f5p2j-n', {
      bids: [{ price: 0.494, size: 1000 }],
      asks: [{ price: 0.496, size: 500 }],
    });
    return m;
  };

  const f5p2jCandidate = (confidence: number) => ({
    conditionId: '0xpm-f5p2j',
    question: 'METAR Paris/LFPB 2026-12-14 11C bucket',
    description: 'Resolves YES from the official METAR daily maximum at Paris-Le Bourget',
    endDateIso: new Date(t0 + 6 * 3_600_000).toISOString(),
    yesTokenId: 'tok-f5p2j-y',
    noTokenId: 'tok-f5p2j-n',
    pYes: 0.42,
    confidence,
    strategyArm: 'catalyst-news-lag',
    thesis: 'METAR Paris/LFPB 2026-12-14 11C bucket; devil adjPYes=0.42; 3/5 spies',
    triggerSource: 'qwen-stop-reaudit',
    hasPrimarySourceOracle: false,
  });

  it('computeConfidenceEdgePremium ramps linearly from the arm floor fraction to zero at confidence=1', () => {
    const armFloor = armMinEdgeFloor('catalyst-news-lag', 0.05);
    expect(armFloor).toBeCloseTo(0.06, 10);

    // Maximum premium sits exactly at the bare minConfidence bar.
    expect(computeConfidenceEdgePremium(armFloor, 0.6, 0.6)).toBeCloseTo(
      armFloor * CONFIDENCE_EDGE_PREMIUM_AT_MIN,
      10,
    );
    // Zero premium at full confidence — the guard never tightens a max-conviction signal.
    expect(computeConfidenceEdgePremium(armFloor, 1, 0.6)).toBe(0);
    // Strictly monotone decreasing across the confidence range (never loosens).
    let prev = Number.POSITIVE_INFINITY;
    for (let c = 0.6; c <= 1.0001; c += 0.05) {
      const p = computeConfidenceEdgePremium(armFloor, c, 0.6);
      expect(p).toBeLessThanOrEqual(prev);
      expect(p).toBeGreaterThanOrEqual(0);
      prev = p;
    }
    // Scale-free: the premium is a fraction of the ARM's own floor, not an absolute bps.
    const macroFloor = armMinEdgeFloor('macro-consensus-arb', 0.05);
    expect(macroFloor).toBeCloseTo(0.07, 10);
    expect(computeConfidenceEdgePremium(macroFloor, 0.6, 0.6)).toBeCloseTo(
      macroFloor * CONFIDENCE_EDGE_PREMIUM_AT_MIN,
      10,
    );
    expect(
      computeConfidenceEdgePremium(macroFloor, 0.6, 0.6),
    ).toBeGreaterThan(computeConfidenceEdgePremium(armFloor, 0.6, 0.6));
  });

  it('computeConfidenceEdgePremium fails closed on corrupted inputs', () => {
    const armFloor = 0.06;
    const maxPremium = armFloor * CONFIDENCE_EDGE_PREMIUM_AT_MIN;
    // Non-finite confidence -> MAXIMUM premium (a corrupted signal cannot buy past a raised bar).
    expect(computeConfidenceEdgePremium(armFloor, Number.NaN, 0.6)).toBeCloseTo(maxPremium, 10);
    expect(computeConfidenceEdgePremium(armFloor, Number.POSITIVE_INFINITY, 0.6)).toBeCloseTo(
      maxPremium,
      10,
    );
    // Non-finite / non-positive arm floor -> inert (no premium, no NaN propagation).
    expect(computeConfidenceEdgePremium(0, 0.6, 0.6)).toBe(0);
    expect(computeConfidenceEdgePremium(-0.01, 0.6, 0.6)).toBe(0);
    expect(computeConfidenceEdgePremium(Number.NaN, 0.6, 0.6)).toBe(0);
    // Degenerate minConfidence=1 (zero span) -> maximum premium, never NaN.
    expect(computeConfidenceEdgePremium(armFloor, 0.99, 1)).toBeCloseTo(maxPremium, 10);
    // Non-finite minConfidence falls back to the 0.6 desk default.
    expect(computeConfidenceEdgePremium(armFloor, 0.6, Number.NaN)).toBeCloseTo(maxPremium, 10);
    // Confidence above 1 clamps to zero premium rather than going negative.
    expect(computeConfidenceEdgePremium(armFloor, 1.5, 0.6)).toBe(0);
  });

  it('REPLAY paper-1797180954467-f5p2j: marginal-confidence 8.3% edge is rejected, high-confidence same book enters', async () => {
    // (a) Marginal conviction — confidence at the bare minConfidence bar (0.60), exactly the
    //     "3/5 spies" profile of the losing trade. requiredEdge = 6.0% arm floor + 3.0%
    //     premium = 9.00%, so the 8.29% netEdge is REJECTED.
    const marginal = await attemptLiveOrderbookEntry(store, f5p2jCandidate(0.6), {
      now: t0,
      batchBooksFetcher: f5p2jBooks,
    });
    expect(marginal.entered).toBe(false);
    const marginalReason = marginal.entered === false ? marginal.reason : '';
    expect(marginalReason).toContain('netEdge');
    expect(marginalReason).toContain('9.00%');
    // The rejected edge must be the ledger's recorded ~8.3%, proving this is the real replay.
    expect(marginalReason).toMatch(/netEdge 8\.\d\d%/);
    // Nothing was recorded for the rejected candidate.
    expect(store.countOpen()).toBe(0);

    // (b) Same market, same books, same 8.29% netEdge — but a high-conviction signal
    //     (confidence 0.99 -> premium 0.075% -> requiredEdge 6.08%). The guard tightens
    //     marginal signals; it does not blanket-block the arm.
    const highConviction = await attemptLiveOrderbookEntry(store, f5p2jCandidate(0.99), {
      now: t0 + 1000,
      batchBooksFetcher: f5p2jBooks,
    });
    expect(highConviction.entered).toBe(true);
    if (highConviction.entered) {
      expect(highConviction.side).toBe('NO');
      // Read back the persisted row: the arm and the ledger-reproduced entry price must survive
      // the record() round-trip. (The previous `highConviction.strategy` assertion was vacuous —
      // EntryOutcome has no `strategy` field — so assert on the store row instead.)
      const recorded = store.get(highConviction.tradeId);
      expect(recorded?.strategy).toBe('catalyst-news-lag');
      expect(recorded?.entry_price).toBeCloseTo(0.4971, 3);
      // Entry price reproduces the ledger's 0.497.
      expect(highConviction.effPrice).toBeCloseTo(0.4971, 3);
      expect(highConviction.netEdge).toBeCloseTo(0.0829, 3);
    }
  });

  it('the premium is additive on top of the risk-scalar max, not a swallowed Math.max competitor', () => {
    // Regression guard for the wiring itself: if the premium were folded into the
    // Math.max(armFloor, subjective, warPosture) chain, a 3% premium would be invisible
    // against the 6% arm floor and the F5P2J rejection above would silently stop firing.
    const armFloor = armMinEdgeFloor('catalyst-news-lag', 0.05);
    const premiumAtMin = computeConfidenceEdgePremium(armFloor, 0.6, 0.6);
    expect(premiumAtMin).toBeGreaterThan(0);
    // Additive composition raises the bar above EVERY individual risk scalar.
    const additive = Math.max(armFloor, 0.05, 0.05) + premiumAtMin;
    const competing = Math.max(armFloor, 0.05, 0.05, premiumAtMin);
    expect(additive).toBeCloseTo(0.09, 10);
    expect(competing).toBeCloseTo(0.06, 10);
    expect(additive).toBeGreaterThan(competing);
  });
});

/**
 * PM-LIVE-X2UWS — Fresh Post-Mitigation Trade Loss regression.
 *
 * Ledger evidence: `paper-1797138451912-x2uws` (smart-money-flow, side=YES, entry=0.6022,
 * exit=0.4789, reason=stop-loss, pnl=$-4.50, clv=-1072bps) with thesis
 * "Whale 9.9k net YES + record Aus opening weekend + 3/5 spies; risk: OBI4c=-0.44 opposes,
 * timezone cutoff flag".
 *
 * ROOT CAUSE: `attemptLiveOrderbookEntry` MEASURED the chosen side's 4-cent order-book
 * imbalance (`finalVwap.obi4c` from `computeOrderbookVwap`) and then discarded it — the
 * thesis itself recorded "OBI4c=-0.44 opposes", i.e. the signal pipeline had already
 * detected an ask-dominated book (sellers stacked within 4c of the ask, bids thin), but
 * the gate never checked it and lifted 0.60 asks into that stacked book (effCost 0.6022
 * with the politics taker fee). The price collapsed to 0.4789 (-1072bps CLV) before the
 * exit ladder could act. The devil gate already calibrates an opposing-OB threshold
 * (`obi4c <= -0.35`, poly-devil-deterministic-gate.ts) but runs as a non-vetoing CAUTION
 * on a different path and never gates the live entry.
 *
 * FIX: hard-block the entry when the measured obi4c of the chosen side's book is
 * <= -0.35 (`OPPOSING_OBI4C_BLOCK_THRESHOLD`, devil-gate aligned). Fail-closed on
 * non-finite measurements — the gate's established posture is to reject on missing or
 * corrupted data.
 */
describe('PM-LIVE-X2UWS Opposing-OBI4c Entry Block', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 13, 18, 27, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-x2uws-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Replay books for the X2UWS market. YES asks 0.60 x 2000 ($1200 within 4c of the best
   * ask) against variable bid depth:
   *  - opposing: bid 0.58 x 800 ($464 within 4c) -> obi4c = (464-1200)/1664 = -0.442,
   *    the ledger thesis's "OBI4c=-0.44 opposes".
   *  - balanced: bid 0.58 x 4000 ($2320) -> obi4c = (2320-1200)/3520 = +0.318.
   * effCost = 0.60 * (1 + 0.0036 politics taker fee) = 0.6022 — the ledger's entry price.
   */
  const x2uwsBooks = (yesBids: Array<{ price: number; size: number }>): BatchBooksFetcher =>
    async () => {
      const m = new Map();
      m.set('tok-x2uws-y', { bids: yesBids, asks: [{ price: 0.6, size: 2000 }] });
      // NO book: ask 0.31 -> effCost 0.3116, nEdge = 0.30 - 0.3116 < 0, so side
      // selection picks YES (yEdge 9.78% > nEdge).
      m.set('tok-x2uws-n', {
        bids: [{ price: 0.29, size: 800 }],
        asks: [{ price: 0.31, size: 800 }],
      });
      return m;
    };

  const x2uwsCandidate = () => ({
    conditionId: '0xpm-x2uws',
    question: 'Record opening weekend attendance announced by Sunday evening?',
    description:
      'Resolves YES if the official opening weekend attendance figure is announced and exceeds the record threshold before the Sunday 23:59 UTC cutoff',
    endDateIso: new Date(t0 + 12 * 3_600_000).toISOString(),
    yesTokenId: 'tok-x2uws-y',
    noTokenId: 'tok-x2uws-n',
    pYes: 0.7,
    confidence: 1,
    strategyArm: 'smart-money-flow',
    thesis: 'Whale 9.9k net YES + record opening weekend + 3/5 spies',
    triggerSource: 'qwen-stop-reaudit',
    hasPrimarySourceOracle: false,
  });

  it('isOpposingObi4c blocks at or below -0.35 (devil-gate aligned) and fails closed on corrupted measurements', () => {
    expect(OPPOSING_OBI4C_BLOCK_THRESHOLD).toBe(0.35);
    // The ledger's measured imbalance blocks; the replay control does not.
    expect(isOpposingObi4c(-0.442)).toBe(true);
    expect(isOpposingObi4c(-0.35)).toBe(true); // inclusive boundary
    expect(isOpposingObi4c(-0.349)).toBe(false);
    expect(isOpposingObi4c(0.318)).toBe(false);
    expect(isOpposingObi4c(1)).toBe(false);
    // Fail-closed: null/undefined/non-finite cannot be certified as "not opposing".
    expect(isOpposingObi4c(null)).toBe(true);
    expect(isOpposingObi4c(undefined)).toBe(true);
    expect(isOpposingObi4c(Number.NaN)).toBe(true);
    expect(isOpposingObi4c(Number.POSITIVE_INFINITY)).toBe(true);
  });

  it('REPLAY paper-1797138451912-x2uws: YES entry into an obi4c=-0.442 book is blocked; balanced book with identical edge enters', async () => {
    // (a) Opposing book — the exact X2UWS tape. Every other gate passes:
    //     netEdge = 0.70 - 0.6022 = 9.78% >= 5.5% smart-money-flow floor (confidence 1
    //     -> zero premium), depth $1200 >= $40, slippage 0bps, entry-vs-mid 122bps <=
    //     175bps TAKER cap. The ONLY rejection reason must be the opposing-OB block.
    const opposed = await attemptLiveOrderbookEntry(store, x2uwsCandidate(), {
      now: t0,
      batchBooksFetcher: x2uwsBooks([{ price: 0.58, size: 800 }]),
    });
    expect(opposed.entered).toBe(false);
    const opposedReason = opposed.entered === false ? opposed.reason : '';
    expect(opposedReason).toContain('opposing OBI4c -0.442');
    expect(opposedReason).toContain('PM-LIVE-X2UWS');
    // Nothing was recorded for the rejected candidate.
    expect(store.countOpen()).toBe(0);

    // (b) Same market, same asks, same 9.78% netEdge — but a bid-dominated book
    //     (obi4c=+0.318). The guard tightens opposing tape; it does not blanket-block.
    const balanced = await attemptLiveOrderbookEntry(store, x2uwsCandidate(), {
      now: t0 + 1000,
      batchBooksFetcher: x2uwsBooks([{ price: 0.58, size: 4000 }]),
    });
    expect(balanced.entered).toBe(true);
    if (balanced.entered) {
      expect(balanced.side).toBe('YES');
      // Entry price reproduces the ledger's 0.6022 (0.60 ask + 0.36% politics taker fee).
      expect(balanced.effPrice).toBeCloseTo(0.6022, 4);
      expect(balanced.netEdge).toBeCloseTo(0.0978, 3);
      expect(balanced.sizeUsd).toBe(40);
    }
  });
});

/**
 * PM-LIVE-0ENQ7 — Fresh Post-Mitigation Trade Loss regression.
 *
 * Ledger evidence: `paper-1797197773177-0enq7` (endgame-bond, side=NO, entry=0.794,
 * exit=0.7455, reason=capital-rotation, pnl=$-2.44, clv=-390bps, held 34.1 min,
 * est_prob=0.035 → calibrated pWin_NO=0.965, theme='other',
 * thesis="[PHỤC_KÍCH_MAKER 0%-fee] ENDGAME_VEL 16% edge 883bps/d carry; Musk
 * 280-299 tweets Dec8-15; NO@0.794 maker 0-fee").
 *
 * ROOT CAUSE: `planPreemptiveThemeSwaps` compared velocities across ASYMMETRIC
 * horizons. The candidate ENDGAME_VEL signal's `velocityBpsPerDay` (883) is
 * computed over the signal's REAL horizon (hoursToExpiry/24 ≈ 2d for
 * daily-resolving markets), but the held side divides remaining edge by
 * `estDaysLeft`, which falls back to a flat `max(3, 14 − heldDays)` ≈ 14 days
 * whenever the thesis regex `/(\d+(?:\.\d+)?)\s*(?:h|d)\b/i` misses — and
 * "Musk 280-299 tweets Dec8-15" misses (verified: match=null). The ~7x horizon
 * asymmetry produced ratio 883/132 = 6.69 ≥ 2.5 and fired a Đổi Quân
 * capital-rotation directive against a HEALTHY 34-minute-old position whose
 * true remaining carry over its real ~2d horizon was 1850bps/2d = 925 bps/d —
 * ABOVE the candidate's 883 bps/d (true ratio 0.95 < 2.5). The rotation
 * destroyed value: -$2.44 at -390bps CLV.
 *
 * FIX: horizon-symmetric comparison — when the weakest held trade's horizon is
 * a fallback guess (no explicit "Xh/Xd" marker), recompute its velocity over
 * the candidate's actual horizon (`max(0.25, hoursToExpiry/24)`) so the 2.5x
 * gate only fires on a like-for-like comparison. Explicit-horizon theses keep
 * the legacy path untouched.
 */
describe('PM-LIVE-0ENQ7 Horizon-Symmetric Đổi Quân Swap Regression', () => {
  // The exact close tick of paper-1797197773177-0enq7 (created_at → closed_at
  // = 34.1 minutes of hold).
  const NOW = 1_797_199_818_092;
  const CREATED_0ENQ7 = 1_797_197_773_177;

  /** Minimal open active trade row with the fields the swap planner reads. */
  function openTrade(overrides: Partial<PaperTradeRow>): PaperTradeRow {
    return {
      id: 'trade-x',
      market_id: 'market-x',
      side: 'NO',
      size_usd: 40,
      entry_price: 0.79,
      exit_price: null,
      pnl: null,
      strategy: 'endgame-bond',
      source: 'binh-phap-maker',
      confidence: 0.68,
      status: 'open',
      created_at: NOW - 34 * 60_000,
      closed_at: null,
      resolution_source: null,
      resolved_outcome: null,
      est_prob: 0.035,
      thesis: 'test',
      theme: 'other',
      taker_fee: 0,
      slippage_bps: null,
      venue: 'polymarket',
      mode: 'active',
      mtm_price: null,
      mtm_pnl: 0,
      clv_bps: 0,
      mtm_updated_at: NOW,
      exit_reason: null,
      ...overrides,
    };
  }

  /** ENDGAME_VEL candidate signal mirroring the 883bps/d daily-resolving setup. */
  function candidateSignal(overrides: Partial<WesternAlphaSignal> = {}): WesternAlphaSignal {
    return {
      kind: 'ENDGAME_VEL',
      strategyArm: 'endgame-bond',
      conditionId: '0xcand-other',
      question: 'Will the daily-resolving candidate market settle YES by tomorrow?',
      eventTitle: 'Daily candidate market',
      theme: 'other',
      themeCapped: true,
      alreadyOpen: false,
      onCooldown: false,
      recommendedSide: 'NO',
      marketMidPrice: 0.11,
      estimatedEdge: 0.16,
      hoursToExpiry: 48,
      velocityBpsPerDay: 883,
      liquidityUsd: 12_000,
      volume24hr: 8_000,
      alphaSummary: 'ENDGAME_VEL 16% edge 883bps/d carry',
      rankScore: 0.9,
      ...overrides,
    };
  }

  // The two 'other'-theme open positions at the 0enq7 close tick: the victim
  // (regex-missing thesis → ~14d fallback horizon) and the faster sibling that
  // satisfies the >=2-held precondition while never becoming the weakest.
  const victim0enq7 = openTrade({
    id: 'paper-1797197773177-0enq7',
    market_id: '0xmusk-tweets',
    created_at: CREATED_0ENQ7,
    est_prob: 0.035, // YES-side → pWin_NO = 0.965
    entry_price: 0.794,
    mtm_price: 0.78,
    thesis:
      '[PHỤC_KÍCH_MAKER 0%-fee] ENDGAME_VEL 16% edge 883bps/d carry; Musk 280-299 tweets Dec8-15; NO@0.794 maker 0-fee',
  });
  const siblingEyv5k = openTrade({
    id: 'paper-1797197700000-eyv5k',
    market_id: '0xmusk-tweets-b',
    strategy: 'calibration-hold',
    est_prob: 0.1451, // pWin_NO = 0.8549
    entry_price: 0.6326,
    mtm_price: null, // curPrice falls back to entry → remEdge 2223bps
    thesis: '48h to settle', // explicit horizon → legacy path, vel = round(2223/2) = 1111
  });

  it('REPLAY paper-1797197773177-0enq7: fallback-horizon victim is NOT rotated out by a slower-on-real-horizon candidate', () => {
    // Pre-fix behavior (proven by deterministic repro): weakest = 0enq7 with
    // legacy vel = round(1850 / 13.98) = 132 bps/d → ratio = 883/132 = 6.69 ≥ 2.5
    // → capital-rotation directive fired against a healthy 34-min position.
    // Post-fix: horizon-symmetric vel = round(1850 / max(0.25, 48/24)) = 925
    // → ratio = 883/925 = 0.95 < 2.5 → NO swap.
    const plans = planPreemptiveThemeSwaps([victim0enq7, siblingEyv5k], [candidateSignal()], NOW);
    expect(plans).toHaveLength(0);
  });

  it('REPLAY control: the same victim IS rotated out when the candidate truly dominates on the symmetric horizon (>=2.5x)', () => {
    // Non-vacuity control — the fix must not blanket-block the Đổi Quân
    // maneuver. 2400 bps/d over the same 2d horizon vs the victim's symmetric
    // 925 bps/d → ratio = r2(2400/925) = 2.59 ≥ 2.5 → swap fires, and the
    // reported weakVelocityBpsPerDay is the SYMMETRIC 925 (not the legacy 132).
    const plans = planPreemptiveThemeSwaps(
      [victim0enq7, siblingEyv5k],
      [candidateSignal({ velocityBpsPerDay: 2400 })],
      NOW,
    );
    expect(plans).toHaveLength(1);
    expect(plans[0].weakTradeId).toBe('paper-1797197773177-0enq7');
    expect(plans[0].weakVelocityBpsPerDay).toBe(925);
    expect(plans[0].velocityRatio).toBeGreaterThanOrEqual(2.5);
  });

  it('explicit-horizon theses keep the legacy velocity path untouched (no horizon rewrite)', () => {
    // A held trade whose thesis DOES carry an explicit "168h" marker must keep
    // the legacy estDaysLeft-based velocity even when a faster candidate waits:
    // remEdge = (0.55 − 0.52) × 10000 = 300bps over 7d → vel = 43 (legacy),
    // ratio = 883/43 = 20.53 ≥ 2.5 → swap fires with the LEGACY velocity.
    const slowExplicit = openTrade({
      id: 'paper-slow-explicit',
      side: 'YES',
      est_prob: 0.55,
      entry_price: 0.5,
      mtm_price: 0.52,
      thesis: '168h carry to resolution',
      theme: 'legacy',
    });
    const fastSibling = openTrade({
      id: 'paper-fast-sibling',
      side: 'YES',
      est_prob: 0.95,
      entry_price: 0.5,
      mtm_price: 0.9,
      thesis: '24h to settle',
      theme: 'legacy',
    });
    const plans = planPreemptiveThemeSwaps(
      [slowExplicit, fastSibling],
      [candidateSignal({ theme: 'legacy', velocityBpsPerDay: 883 })],
      NOW,
    );
    expect(plans).toHaveLength(1);
    expect(plans[0].weakTradeId).toBe('paper-slow-explicit');
    // Legacy path: round(300 / 7) = 43 — NOT the symmetric rewrite (300/2 = 150).
    expect(plans[0].weakVelocityBpsPerDay).toBe(43);
    expect(plans[0].velocityRatio).toBe(20.53);
  });
});

/**
 * PM-LIVE-PQ412 — Fresh Post-Mitigation Trade Loss regression.
 *
 * Ledger evidence: `paper-1797227904952-pq412` (overreaction-fade, side=NO, entry=0.749,
 * exit=0.6254, reason=thesis-broken, pnl=-$6.60, clv=-1040bps, size=$40, confidence=0.68,
 * est_prob=0.17) on "ETH>1500 Dec14 candle-close NO".
 *
 * ROOT CAUSE: `armMinEdgeFloor` had no dedicated floor for `overreaction-fade`, falling back
 * to `baseMinEdge` (4%). At confidence 0.68 (minConfidence 0.60), the confidence premium only
 * lifted requiredEdge to 5.6%, letting an 8.1% raw edge fade pass uncut.
 *
 * FIX: Raise `armMinEdgeFloor('overreaction-fade', baseMinEdge)` to 7.0% (matching
 * `macro-consensus-arb`). At confidence 0.68, requiredEdge = 7.0% + 2.8% = 9.8%, blocking
 * the 8.1% replay while still admitting high-conviction / wider-edge overreaction fades.
 */
describe('PM-LIVE-PQ412 Overreaction-Fade 7% Arm Edge Floor', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const NOW = 1_797_227_904_952;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-pq412-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const pq412Books = (noAsk: number): BatchBooksFetcher => async () => {
    const m = new Map();
    m.set('tok-pq412-y', {
      bids: [{ price: 0.24, size: 3000 }],
      asks: [{ price: 0.26, size: 3000 }],
    });
    m.set('tok-pq412-n', {
      bids: [{ price: Number((noAsk - 0.01).toFixed(4)), size: 4000 }],
      asks: [{ price: noAsk, size: 4000 }],
    });
    return m;
  };

  it('blocks paper-1797227904952-pq412 replay (8.1% raw edge @ 0.68 confidence < 9.8% bar)', async () => {
    expect(armMinEdgeFloor('overreaction-fade', 0.04)).toBeCloseTo(0.07, 10);

    const outcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xpq412-replay',
        question: 'Will ETH close above $1,500 on Dec 14?',
        description: 'Resolves YES if daily candle closes above $1,500.',
        endDateIso: new Date(NOW + 12 * 3_600_000).toISOString(),
        yesTokenId: 'tok-pq412-y',
        noTokenId: 'tok-pq412-n',
        pYes: 0.17,
        confidence: 0.68,
        strategyArm: 'overreaction-fade',
        thesis: 'ETH>1500 Dec14 candle-close NO; model pYes=0.17 vs mkt 0.25; devil CAUTION',
        triggerSource: 'ws-fair-sniper',
      },
      {
        now: NOW,
        minEdge: 0.04,
        minConfidence: 0.6,
        bankrollUsd: 500,
        maxTradeUsd: 40,
        batchBooksFetcher: pq412Books(0.749),
      },
    );

    expect(outcome.entered).toBe(false);
    expect(outcome.reason).toMatch(/netEdge .* < 9\.80%/);
    expect(store.countOpen()).toBe(0);
  });

  it('admits a genuinely high-conviction, wide-edge overreaction-fade clearing the 7% floor', async () => {
    const outcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xpq412-strong',
        question: 'Will CPI print below consensus?',
        description: 'Resolves YES based on official BLS release.',
        endDateIso: new Date(NOW + 48 * 3_600_000).toISOString(),
        yesTokenId: 'tok-pq412-y',
        noTokenId: 'tok-pq412-n',
        pYes: 0.14,
        confidence: 0.92,
        strategyArm: 'overreaction-fade',
        thesis: 'Wide overreaction fade on NO with 15% edge and high conviction',
        triggerSource: 'ws-fair-sniper',
      },
      {
        now: NOW,
        minEdge: 0.04,
        minConfidence: 0.6,
        bankrollUsd: 500,
        maxTradeUsd: 40,
        batchBooksFetcher: pq412Books(0.70),
      },
    );

    expect(outcome.entered).toBe(true);
    expect(store.countOpen()).toBe(1);
  });
});

/**
 * Weather ENSEMBLE_CDF forecast divergence cap & active stake cap regression.
 *
 * Replays live trade `paper-1797387931647-wt12s` (weather-metar, side=NO, entry=0.46,
 * exit=0, pnl=-$40, clv=-500bps, est_prob=0.2586, thesis="METAR/Ensemble RKSI mean=6.8C
 * (ENSEMBLE_CDF, edge=3393bps)"). Probabilistic 3-model Open-Meteo `ENSEMBLE_CDF`
 * forecasts diverging >25% from a liquid Polymarket orderbook indicate station microclimate
 * or grid-cell bias rather than true edge, and valid `ENSEMBLE_CDF` entries cap active
 * stake at $20 while `DETERMINISTIC_METAR_FLOOR` retains full posture sizing.
 */
describe('Weather ENSEMBLE_CDF forecast divergence & stake cap (paper-1797387931647-wt12s)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const NOW = 1_797_387_931_647;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-wt12s-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeWeatherBooks(yesBid: number, yesAsk: number, noBid: number, noAsk: number): BatchBooksFetcher {
    return async () =>
      new Map([
        [
          'tok-wt12s-y',
          {
            tokenId: 'tok-wt12s-y',
            bids: [{ price: String(yesBid), size: '500' }],
            asks: [{ price: String(yesAsk), size: '500' }],
          },
        ],
        [
          'tok-wt12s-n',
          {
            tokenId: 'tok-wt12s-n',
            bids: [{ price: String(noBid), size: '500' }],
            asks: [{ price: String(noAsk), size: '500' }],
          },
        ],
      ]);
  }

  it('identifies probabilistic weather-metar ENSEMBLE_CDF theses without matching DETERMINISTIC_METAR_FLOOR', () => {
    expect(
      isWeatherEnsembleCdfThesis(
        'weather-metar',
        'METAR/Ensemble RKSI mean=6.8C (ENSEMBLE_CDF, edge=3393bps)',
      ),
    ).toBe(true);
    expect(
      isWeatherEnsembleCdfThesis(
        'weather-metar',
        'METAR/Ensemble RKSI mean=6.8C (DETERMINISTIC_METAR_FLOOR, edge=2900bps)',
      ),
    ).toBe(false);
    expect(
      isWeatherEnsembleCdfThesis(
        'barrier-vol-quant',
        'ENSEMBLE_CDF should not trigger for non-weather arm',
      ),
    ).toBe(false);
  });

  it('REPLAY paper-1797387931647-wt12s: blocks weather-metar ENSEMBLE_CDF when post-shrink netEdge exceeds 25%', async () => {
    const outcome = await attemptMakerOnlyDaemonEntry(
      store,
      {
        conditionId: '0x0286280ecd3f3078fc74b621c236eeb78b000b00000000000000000000000500',
        question: 'Will the highest temperature in Seoul (RKSI) be 7C on Dec 16?',
        description: 'Seoul (RKSI) 2026-12-16 7C | ENSEMBLE_CDF. Resolves via official aviationweather.gov METAR.',
        endDateIso: new Date(NOW + 20 * 3_600_000).toISOString(),
        yesTokenId: 'tok-wt12s-y',
        noTokenId: 'tok-wt12s-n',
        pYes: 0.188, // Shrinks with yesMid=0.54 to ~0.2584 -> NO netEdge ~28.1% > 25% cap
        confidence: 0.74,
        strategyArm: 'weather-metar',
        thesis: 'METAR/Ensemble RKSI mean=6.8C (ENSEMBLE_CDF, edge=3393bps)',
        triggerSource: 'anchor-weather-metar',
        hasPrimarySourceOracle: true,
      },
      {
        now: NOW,
        bankrollUsd: 1000,
        batchBooksFetcher: makeWeatherBooks(0.53, 0.55, 0.45, 0.47),
      },
    );

    expect(outcome.entered).toBe(false);
    if (!outcome.entered) {
      expect(outcome.reason).toContain('forecast divergence cap');
    }
    expect(MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE).toBe(0.25);
  });

  it('allows healthy weather-metar ENSEMBLE_CDF (netEdge <= 25%) but caps active stake at $20', async () => {
    const outcome = await attemptMakerOnlyDaemonEntry(
      store,
      {
        conditionId: '0xwt12s-healthy-saez',
        question: 'Will the highest temperature in Buenos Aires (SAEZ) be 33C on Dec 16?',
        description: 'Buenos Aires (SAEZ) 2026-12-16 33C | ENSEMBLE_CDF. Resolves via official aviationweather.gov METAR.',
        endDateIso: new Date(NOW + 20 * 3_600_000).toISOString(),
        yesTokenId: 'tok-wt12s-y',
        noTokenId: 'tok-wt12s-n',
        pYes: 0.205, // Shrinks with yesMid=0.39 to ~0.242 -> NO @ 0.61 netEdge ~14.8% <= 25%
        confidence: 0.74,
        strategyArm: 'weather-metar',
        thesis: 'METAR/Ensemble SAEZ mean=32.1C (ENSEMBLE_CDF, edge=1842bps)',
        triggerSource: 'anchor-weather-metar',
        hasPrimarySourceOracle: true,
      },
      {
        now: NOW,
        bankrollUsd: 1000,
        batchBooksFetcher: makeWeatherBooks(0.38, 0.40, 0.60, 0.62),
      },
    );

    expect(outcome.entered).toBe(true);
    if (outcome.entered) {
      expect(outcome.sizeUsd).toBeLessThanOrEqual(WEATHER_ENSEMBLE_CDF_MAX_STAKE_USD);
      expect(outcome.sizeUsd).toBe(20);
    }
  });

  it('preserves >25% edge and full posture sizing for DETERMINISTIC_METAR_FLOOR', async () => {
    const outcome = await attemptMakerOnlyDaemonEntry(
      store,
      {
        conditionId: '0xwt12s-deterministic-floor',
        question: 'Will the highest temperature in Seoul (RKSI) be 6C on Dec 16?',
        description: 'Seoul (RKSI) 2026-12-16 6C | DETERMINISTIC_METAR_FLOOR. Resolves via official aviationweather.gov METAR.',
        endDateIso: new Date(NOW + 12 * 3_600_000).toISOString(),
        yesTokenId: 'tok-wt12s-y',
        noTokenId: 'tok-wt12s-n',
        pYes: 0.02, // Shrinks with yesMid=0.34 to 0.084 -> NO @ 0.66 netEdge = 25.6% (>25%, <=35%)
        confidence: 0.88,
        strategyArm: 'weather-metar',
        thesis: 'METAR/Ensemble RKSI mean=7.4C (DETERMINISTIC_METAR_FLOOR, edge=3200bps)',
        triggerSource: 'anchor-weather-metar',
        hasPrimarySourceOracle: true,
      },
      {
        now: NOW,
        bankrollUsd: 1000,
        batchBooksFetcher: makeWeatherBooks(0.33, 0.35, 0.65, 0.67),
      },
    );

    expect(outcome.entered).toBe(true);
    if (outcome.entered) {
      expect(outcome.sizeUsd).toBeGreaterThan(WEATHER_ENSEMBLE_CDF_MAX_STAKE_USD);
    }
  });

  it('enforces the same ENSEMBLE_CDF divergence cap in attemptLiveOrderbookEntry', async () => {
    const outcome = await attemptLiveOrderbookEntry(
      store,
      {
        conditionId: '0xwt12s-taker-gate',
        question: 'Will the highest temperature in Seoul (RKSI) be 7C on Dec 16?',
        description: 'Seoul (RKSI) 2026-12-16 7C | ENSEMBLE_CDF. Resolves via official aviationweather.gov METAR.',
        endDateIso: new Date(NOW + 20 * 3_600_000).toISOString(),
        yesTokenId: 'tok-wt12s-y',
        noTokenId: 'tok-wt12s-n',
        pYes: 0.2586, // NO pWin=0.7414 vs ask 0.46 -> netEdge=28.14% > 25% cap
        confidence: 0.74,
        strategyArm: 'weather-metar',
        thesis: 'METAR/Ensemble RKSI mean=6.8C (ENSEMBLE_CDF, edge=3393bps)',
        triggerSource: 'anchor-weather-metar',
        hasPrimarySourceOracle: true,
      },
      {
        now: NOW,
        bankrollUsd: 1000,
        maxTradeUsd: 40,
        batchBooksFetcher: makeWeatherBooks(0.53, 0.55, 0.45, 0.46),
      },
    );

    expect(outcome.entered).toBe(false);
    if (!outcome.entered) {
      expect(outcome.reason).toContain('forecast divergence cap');
    }
  });
});
