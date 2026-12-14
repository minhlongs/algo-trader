/**
 * Invariant / property suite for the WATCH-WINDOW ORCHESTRATION layer of the
 * PolyKit real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-
 * STREAMER-ENGINE-WATCH). Complements the wave-194 pure-helper suite
 * (poly-realtime-streamer-engine-watch-rank.invariant.test.ts): that suite
 * locks rankWatchMarkets/pickWatchCandidates/isMarketActionableCandidate as
 * PURE functions; this suite locks `StreamerWatch.runWatchWindow` itself —
 * the event-blocking sensor session wiring those helpers to the store, the
 * handoff contract, universe refresh, the WS event handler and focus-brief
 * assembly.
 *
 * Implicit contracts locked here (W = watch-window orchestration):
 *
 *   W1  option clamping: timeoutMs = max(500, timeoutSec*1000); topK clamped
 *       to [1,5]; noWs forces warmupMs = 0 regardless of opts.warmupMs
 *   W2  handoff pinning: opts.handoffPath overrides the instance path and the
 *       starvation streak (>= L4_ZERO_STREAK_THRESHOLD = 15) is resolved from
 *       the SAME pinned file; missing file fails open to streak 0
 *   W3  trigger first-wins via the `done` guard; report arrays keep collecting
 *       after finish (shared-closure semantics); WS_PRICE_SHOCK event drives
 *       both the trigger and the focus-brief 'ws-shock' reasonTag
 *   W4  noWs => no WS sockets (polyWs/binanceWs stay null), no sigma/spot
 *       refresh (fetchBinance1mSigma never called, constructor-default spot
 *       prices preserved), warmup check runs immediately. SCOPE NOTE (M3):
 *       the noWs:false path (warmup-suppression gating, connectPolymarketWs,
 *       real sigma refresh) is deliberately NOT locked here — it needs a
 *       mocked `ws` constructor and belongs to a future suite.
 *   W5  post-window adverse scan: open trades with clv_bps <= -1000
 *       (INCLUSIVE) surface even without a fresh WS tick; -999 does not;
 *       mode shadow->shadow else active; question falls back to market_id
 *       when the market is not tracked
 *   W6  empty actionable pool falls back to ALL markets without open trades
 *   W7  focus brief: reasonTag priority ws-shock > uncalibrated > ttl-expiring
 *       (fv.expires_at <= finishNow+180s) > refresh; fairTtlMin clamped >= 0;
 *       catalystScore = toFixed(2); headlines sliced to 3; rulesSnippet
 *       whitespace-collapsed and sliced to 420
 *   W8  Promise.allSettled fail-soft: one rejected inspect drops only its own
 *       brief; the rest survive
 *   W9  teardown: onWatchEvent cleared, stop() called (idempotent re-stop),
 *       SIGINT/SIGTERM listeners removed; a mid-window SIGINT finishes the
 *       window early with reason 'signal received' AND removes the paired
 *       SIGTERM listener (process.once auto-removes only the fired one)
 *   W10 uncalibrated trigger: volume-gate failures excluded from the trigger
 *       count (but still pool candidates); pick = catalyst-sorted head
 *   W11 enableNews=false skips the news fetcher entirely
 *   W12 inspect called with exactly {sizeUsd: 35, now: finishNow}
 *   W13 report timestamp = pinned opts.now ISO; elapsedMs >= 0
 *   W14 universe-refresh rejection propagates (fail-fast, no silent empty run)
 *
 * Counterexamples probed:
 *   - timeoutSec 0 / negative (500ms floor), topK 99 / -3 (clamp to 5 / 1;
 *     unclamped negative topK yields ranked.slice(0, -3) === [])
 *   - starvation streak 14 vs 15 boundary (L4_ZERO_STREAK_THRESHOLD = 15)
 *   - clv_bps exactly -1000 (inclusive) vs -999
 *   - fv expiring exactly at finishNow+180s (ttl-expiring) vs +180_001ms
 *     (refresh) — the isActionable freshness boundary
 *   - rejected focus briefs mixed with healthy ones (allSettled)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer-engine';
// Module-mocked fetcher (see vi.mock below) — imported so W4a can assert the
// noWs guard skips refreshSigmaAndSpots entirely instead of relying on a
// vacuous zero-price pass in network-isolated CI.
import { fetchBinance1mSigma } from '../poly-realtime-streamer-ws';
import type { GammaBinaryMarket, NewsHeadline } from '../qwen-batch-runner';
import type { MarketInspectionReport } from '../poly-desk-inspector-types';
import type { PolyStreamerOptions } from '../poly-realtime-streamer-watch-types';
import type {
  WatchAdverseAlert,
  WatchBotExecution,
  WatchSensorOptions,
  WatchSensorReport,
} from '../poly-realtime-streamer-watch-types';

// Mock the logger to suppress output
const { loggerInfo } = vi.hoisted(() => ({ loggerInfo: vi.fn() }));
vi.mock('../../../shared/utils/logger', () => ({
  logger: { info: loggerInfo, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

// WS helpers: keep the real URL constants / frame parsers (the mixin chain
// imports them at module scope), neutralize the network fetchers.
vi.mock('../poly-realtime-streamer-ws', async () => {
  const actual = await vi.importActual<typeof import('../poly-realtime-streamer-ws')>(
    '../poly-realtime-streamer-ws',
  );
  return {
    ...actual,
    fetchClobMarketMeta: vi.fn().mockResolvedValue(null),
    fetchBinance1mSigma: vi.fn().mockResolvedValue(0.001),
    fetchBatchClobBooks: vi.fn().mockResolvedValue([]),
  };
});

// Batch runner: keep computeCatalystScore REAL (watch-rank imports the value),
// neutralize the network fetchers.
vi.mock('../qwen-batch-runner', async () => {
  const actual = await vi.importActual<typeof import('../qwen-batch-runner')>('../qwen-batch-runner');
  return {
    ...actual,
    fetchMarketNewsHeadlines: vi.fn().mockResolvedValue([]),
    fetchLiquidBinaryMarkets: vi.fn().mockResolvedValue([]),
  };
});

// Inspector: deterministic theme + loud failure if the live inspect ever runs.
vi.mock('../poly-desk-inspector', async () => {
  const actual = await vi.importActual<typeof import('../poly-desk-inspector')>('../poly-desk-inspector');
  return {
    ...actual,
    inferMarketTheme: vi.fn().mockReturnValue('crypto'),
    inspectMarketLive: vi.fn(() => {
      throw new Error('inspectMarketLive must not run in tests — pass inspectFn');
    }),
  };
});

// Quant: barrier parsing off so barrierSpec is deterministically null.
vi.mock('../poly-realtime-streamer-quant', async () => {
  const actual = await vi.importActual<typeof import('../poly-realtime-streamer-quant')>(
    '../poly-realtime-streamer-quant',
  );
  return { ...actual, parseCryptoBarrierSpec: vi.fn().mockReturnValue(null) };
});

const t0 = Date.UTC(2026, 11, 14, 12, 0, 0);

/** Internal-shape accessor for protected StreamerCore/StreamerWatch fields. */
type WatchInternals = {
  onWatchEvent?: (ev: {
    trigger: WatchTriggerEventLike;
    reason: string;
    conditionId?: string;
    execution?: WatchBotExecution;
    adverse?: WatchAdverseAlert;
  }) => void;
  stopped: boolean;
  spotPrices: Record<'BTC' | 'ETH' | 'SOL', number>;
  marketsByCondition: Map<string, unknown>;
  polyWs: unknown;
  binanceWs: unknown;
};
type WatchTriggerEventLike =
  | 'BOT_EXECUTION'
  | 'ADVERSE_OPEN_POSITION'
  | 'WS_PRICE_SHOCK'
  | 'UNCALIBRATED_OR_NEWS_CATALYST'
  | 'WATCH_TIMEOUT';

/** Create a minimal GammaBinaryMarket (95k volume passes the 10k calibration gate). */
const mkMarket = (conditionId: string, overrides: Partial<GammaBinaryMarket> = {}): GammaBinaryMarket => ({
  conditionId,
  question: `Will ${conditionId} resolve YES?`,
  description: 'Resolves YES per the official source.',
  yesPrice: 0.5,
  noPrice: 0.5,
  volume24hr: 95_000,
  liquidity: 30_000,
  endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
  bestBid: 0.49,
  bestAsk: 0.51,
  yesTokenId: `tok-${conditionId}-y`,
  noTokenId: `tok-${conditionId}-n`,
  ...overrides,
});

const mkSide = (over: Record<string, unknown> = {}) => ({
  bestBid: 0.49,
  bestAsk: 0.51,
  spread: 0.02,
  vwapPrice: 0.5,
  filledUsd: 35,
  filledShares: 70,
  unfilledUsd: 0,
  sufficientDepth: true,
  depthWithin4cUsd: 250,
  bidDepthWithin4cUsd: 250,
  obi4c: 0,
  microPrice: 0.5,
  microLeadBps: 0,
  executionRegime: 'TAKER_OK' as const,
  slippageBps: 0,
  takerFeeRate: 0,
  effectiveCostWithFee: 0.51,
  minRequiredWinProb: 0.55,
  ...over,
});

/** Create a minimal MarketInspectionReport for inspectFn mocks. */
const mkInspect = (conditionId: string, overrides: Partial<MarketInspectionReport> = {}): MarketInspectionReport => ({
  conditionId,
  question: `INSPECTED ${conditionId}`,
  description: 'Inspection description.',
  endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
  hoursToExpiry: 48,
  velocityDays: 2,
  category: 'other',
  theme: 'inspected-theme',
  targetSizeUsd: 35,
  yes: mkSide(),
  no: mkSide(),
  uma: { riskLevel: 'LOW', flags: [], theme: 'inspected' },
  tape: null,
  ...overrides,
});

const mkExecution = (conditionId: string, over: Partial<WatchBotExecution> = {}): WatchBotExecution => ({
  kind: 'ENTRY',
  tradeId: `trade-${conditionId}`,
  mode: 'active',
  strategy: 'ws-fair-sniper',
  side: 'YES',
  price: 0.5,
  amountUsd: 35,
  question: `Q ${conditionId}`,
  trigger: 'fv-mid',
  ...over,
});

const mkAdverse = (tradeId: string, over: Partial<WatchAdverseAlert> = {}): WatchAdverseAlert => ({
  tradeId,
  conditionId: `c-${tradeId}`,
  mode: 'active',
  strategy: 'ws-fair-sniper',
  side: 'YES',
  entryPrice: 0.5,
  liqPrice: 0.4,
  mtmPnl: -5,
  clvBps: -1200,
  question: `Q ${tradeId}`,
  ...over,
});

/** FairValueRow factory (all 12 required fields). */
const mkFv = (conditionId: string, expiresAt: number, fairProbYes = 0.62) => ({
  condition_id: conditionId,
  question: `FV ${conditionId}`,
  yes_token_id: `tok-${conditionId}-y`,
  no_token_id: `tok-${conditionId}-n`,
  fair_prob_yes: fairProbYes,
  confidence: 0.8,
  strategy_arm: 'ws-fair-sniper',
  theme: 'crypto',
  thesis: 'test fv',
  calibrated_mid: 0.5,
  updated_at: t0,
  expires_at: expiresAt,
});

describe('StreamerWatch.runWatchWindow orchestration invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGINE-WATCH)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-watch-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'test-store.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Write a handoff file (or leave the path missing when content is null). */
  const handoffFile = (content: Record<string, unknown> | null): string => {
    const p = path.join(tmpDir, 'handoff.json');
    if (content !== null) fs.writeFileSync(p, JSON.stringify(content));
    return p;
  };

  /** Constructor options mirroring runRealtimeWatchSensor's forwarding. */
  const mkCtorOpts = (overrides: Partial<PolyStreamerOptions> = {}): PolyStreamerOptions => ({
    silentLogs: true,
    disableBinanceWs: true,
    disableNews: true,
    maxMarkets: 80,
    marketFetcher: async () => [],
    ...overrides,
  });

  /** Start a watch window WITHOUT awaiting — for event-injection tests. */
  const startWatch = (
    windowOpts: Partial<WatchSensorOptions> = {},
    ctorOpts: Partial<PolyStreamerOptions> = {},
  ): { promise: Promise<WatchSensorReport>; streamer: PolyRealtimeStreamer } => {
    const streamer = new PolyRealtimeStreamer(store, mkCtorOpts(ctorOpts));
    const opts: WatchSensorOptions = {
      timeoutSec: 5,
      noWs: true,
      enableNews: false,
      now: t0,
      handoffPath: handoffFile(null),
      resolutionFetcher: async () => null,
      inspectFn: async (cid: string) => mkInspect(cid),
      ...windowOpts,
    };
    return { promise: streamer.runWatchWindow(opts), streamer };
  };

  /** Start + await a watch window with deterministic base options. */
  const runWatch = async (
    windowOpts: Partial<WatchSensorOptions> = {},
    ctorOpts: Partial<PolyStreamerOptions> = {},
  ): Promise<WatchSensorReport> => {
    const { promise } = startWatch(windowOpts, ctorOpts);
    return promise;
  };

  /** Poll until runWatchWindow has installed its WS event handler, then return it. */
  const waitForHandler = async (streamer: PolyRealtimeStreamer): Promise<NonNullable<WatchInternals['onWatchEvent']>> => {
    await vi.waitFor(
      () => {
        const h = (streamer as unknown as WatchInternals).onWatchEvent;
        expect(h).toBeTypeOf('function');
      },
      { interval: 5, timeout: 5000 },
    );
    return (streamer as unknown as WatchInternals).onWatchEvent as NonNullable<WatchInternals['onWatchEvent']>;
  };

  // ─── W1: option clamping ───────────────────────────────────────────────────

  describe('W1: option clamping', () => {
    it('W1a: timeoutSec 0 clamps to the 500ms floor and reports (1s)', async () => {
      const report = await runWatch({ timeoutSec: 0 });
      expect(report.trigger).toBe('WATCH_TIMEOUT');
      expect(report.triggerReason).toBe('watch window elapsed (1s)');
    });

    it('W1b: negative timeoutSec clamps to the same 500ms floor', async () => {
      const report = await runWatch({ timeoutSec: -5 });
      expect(report.trigger).toBe('WATCH_TIMEOUT');
      expect(report.triggerReason).toBe('watch window elapsed (1s)');
    });

    it('W1c: topK 99 clamps to 5 — six uncalibrated markets yield five focus briefs', async () => {
      const markets = Array.from({ length: 6 }, (_, i) => mkMarket(`c${i}`));
      const report = await runWatch({ topK: 99 }, { marketFetcher: async () => markets });
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
      expect(report.triggerReason).toBe('6 uncalibrated uncapped catalyst market(s) ready');
      expect(report.focusMarkets).toHaveLength(5);
    });

    it('W1d: topK -3 clamps to 1 — two uncalibrated markets yield one focus brief', async () => {
      const markets = [mkMarket('c0'), mkMarket('c1')];
      const report = await runWatch({ topK: -3 }, { marketFetcher: async () => markets });
      // Unclamped, `picked.length >= -3` breaks immediately and the fallback
      // ranked.slice(0, -3) returns [] — the clamp is what guarantees >= 1.
      expect(report.focusMarkets).toHaveLength(1);
    });

    it('W1e: noWs forces warmupMs 0 even when a large warmupMs is passed', async () => {
      const report = await runWatch(
        { noWs: true, warmupMs: 60_000, timeoutSec: 5 },
        { marketFetcher: async () => [mkMarket('c0')] },
      );
      // Without the noWs clamp the warmup check would sit at min(5s, 60s) = 5s
      // and the timeout would win the race with WATCH_TIMEOUT.
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
      expect(report.elapsedMs).toBeLessThan(2000);
    });
  });

  // ─── W2: handoff pinning + starvation streak boundary ─────────────────────

  describe('W2: handoff pinning and starvation streak', () => {
    it('W2a: streak 15 (L4 threshold) relaxes the calibration gate for daily-resolving markets', async () => {
      const hp = handoffFile({ consecutiveZeroTradeTurns: 15, skipMarkets: {}, updatedAtMs: t0 });
      const market = mkMarket('daily-5k', { volume24hr: 5_000 }); // endDateIso = t0+48h -> daily band
      const report = await runWatch({ handoffPath: hp }, { marketFetcher: async () => [market] });
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
      expect(report.triggerReason).toBe('1 uncalibrated uncapped catalyst market(s) ready');
    });

    it('W2b: streak 14 does NOT relax the gate — WATCH_TIMEOUT, but the market still pools', async () => {
      const hp = handoffFile({ consecutiveZeroTradeTurns: 14, skipMarkets: {}, updatedAtMs: t0 });
      const market = mkMarket('daily-5k', { volume24hr: 5_000 });
      const report = await runWatch(
        { handoffPath: hp, timeoutSec: 2 },
        { marketFetcher: async () => [market] },
      );
      expect(report.trigger).toBe('WATCH_TIMEOUT');
      expect(report.triggerReason).toBe('watch window elapsed (2s)');
      // The volume gate only filters the uncalibrated TRIGGER; isMarketActionableCandidate
      // has no volume term, so the market still lands in the focus pool.
      expect(report.focusMarkets).toHaveLength(1);
    });

    it('W2c: starvation does NOT relax the gate outside the 24h-72h daily band', async () => {
      const hp = handoffFile({ consecutiveZeroTradeTurns: 15, skipMarkets: {}, updatedAtMs: t0 });
      const market = mkMarket('late-5k', {
        volume24hr: 5_000,
        endDateIso: new Date(t0 + 100 * 3_600_000).toISOString(),
      });
      const report = await runWatch({ handoffPath: hp }, { marketFetcher: async () => [market] });
      expect(report.trigger).toBe('WATCH_TIMEOUT');
    });

    it('W2d: an active skip from the pinned handoff removes the market from the trigger set', async () => {
      const hp = handoffFile({
        consecutiveZeroTradeTurns: 0,
        skipMarkets: { cA: { expiresAt: t0 + 600_000, reason: 'manual-risk' } },
        updatedAtMs: t0,
      });
      const markets = [mkMarket('cA'), mkMarket('cB')];
      const report = await runWatch({ handoffPath: hp }, { marketFetcher: async () => markets });
      // cA skipped -> only cB counts; without the skip the reason would say 2.
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
      expect(report.triggerReason).toBe('1 uncalibrated uncapped catalyst market(s) ready');
      expect(report.focusMarkets.map((f) => f.conditionId)).toEqual(['cB']);
    });

    it('W2e: a missing handoff file fails open to streak 0 (no crash, strict gate)', async () => {
      const missing = path.join(tmpDir, 'no-such-handoff.json');
      const report = await runWatch({ handoffPath: missing }, { marketFetcher: async () => [mkMarket('c0')] });
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
    });
  });

  // ─── W3: trigger first-wins, shared closure, shock wiring ─────────────────

  describe('W3: trigger resolution and event-handler semantics', () => {
    it('W3a: first finish wins; report arrays keep collecting after finish (shared closure)', async () => {
      const { promise, streamer } = startWatch();
      const handler = await waitForHandler(streamer);
      // Both calls run synchronously in the same tick: the first finishes the
      // window (done-guard), the second still mutates the report arrays.
      handler({ trigger: 'ADVERSE_OPEN_POSITION', reason: 'adv-first', adverse: mkAdverse('t1') });
      handler({ trigger: 'BOT_EXECUTION', reason: 'exec-second', conditionId: 'cX', execution: mkExecution('cX') });
      const report = await promise;
      expect(report.trigger).toBe('ADVERSE_OPEN_POSITION');
      expect(report.triggerReason).toBe('adv-first');
      expect(report.executions).toHaveLength(1);
      expect(report.executions[0].tradeId).toBe('trade-cX');
      expect(report.adverseAlerts).toHaveLength(1);
      expect(report.adverseAlerts[0].tradeId).toBe('t1');
    });

    it('W3b: a WS_PRICE_SHOCK event finishes the window AND tags the focus brief ws-shock', async () => {
      // Fresh fv keeps the market out of the uncalibrated trigger set so the
      // window stays open for the injected shock event.
      store.upsertFairValue(mkFv('c1', t0 + 3_600_000));
      const { promise, streamer } = startWatch({}, { marketFetcher: async () => [mkMarket('c1')] });
      const handler = await waitForHandler(streamer);
      handler({ trigger: 'WS_PRICE_SHOCK', reason: 'shock-3c', conditionId: 'c1' });
      const report = await promise;
      expect(report.trigger).toBe('WS_PRICE_SHOCK');
      expect(report.triggerReason).toBe('shock-3c');
      expect(report.focusMarkets).toHaveLength(1);
      expect(report.focusMarkets[0].triggerReason).toBe('ws-shock');
      expect(report.focusMarkets[0].fairProbYes).toBe(0.62);
      expect(report.focusMarkets[0].fairTtlMin).toBe(60);
    });

    it('W3c: a BOT_EXECUTION event finishes the window and surfaces the execution', async () => {
      store.upsertFairValue(mkFv('c1', t0 + 3_600_000));
      const { promise, streamer } = startWatch({}, { marketFetcher: async () => [mkMarket('c1')] });
      const handler = await waitForHandler(streamer);
      handler({
        trigger: 'BOT_EXECUTION',
        reason: 'sniper-entry',
        conditionId: 'c1',
        execution: mkExecution('c1'),
      });
      const report = await promise;
      expect(report.trigger).toBe('BOT_EXECUTION');
      expect(report.triggerReason).toBe('sniper-entry');
      expect(report.executions).toHaveLength(1);
      expect(report.executions[0].tradeId).toBe('trade-c1');
      expect(report.focusMarkets.map((f) => f.conditionId)).toEqual(['c1']);
    });
  });

  // ─── W4: noWs isolation ────────────────────────────────────────────────────

  describe('W4: noWs session isolation', () => {
    it('W4a: noWs skips the sigma/spot refresh — constructor-default spot prices survive', async () => {
      const sigma = vi.mocked(fetchBinance1mSigma);
      sigma.mockClear();
      const report = await runWatch({ timeoutSec: 0.5 });
      expect(report.spotPrices).toEqual({ BTC: 0, ETH: 0, SOL: 0 });
      // M1 lock (reviewer): the zero-price assertion alone passes VACUOUSLY
      // when the noWs guard is broken in network-isolated CI (the spot fetch
      // rejects, prices stay 0). Assert the sigma fetcher — the one call
      // refreshSigmaAndSpots makes through the module mock — never runs.
      expect(sigma).not.toHaveBeenCalled();
    });

    it('W4b: noWs reports zero WS messages and zero Binance ticks', async () => {
      const { promise, streamer } = startWatch({ timeoutSec: 0.5 });
      const report = await promise;
      expect(report.wsMessages).toBe(0);
      expect(report.binanceTicks).toBe(0);
      // M1 lock (reviewer): zero counters also pass vacuously if the guard
      // breaks (no frame arrives within the window). Assert the connection
      // fields stay null — a broken guard would open REAL sockets here.
      const internals = streamer as unknown as WatchInternals;
      expect(internals.polyWs).toBeNull();
      expect(internals.binanceWs).toBeNull();
    });
  });

  // ─── W5: post-window adverse scan ──────────────────────────────────────────

  describe('W5: post-window adverse scan of the open-trade store', () => {
    const seedTrade = (id: string, marketId: string, mode: 'active' | 'shadow', clvBps: number | null): void => {
      store.record({
        id,
        marketId,
        side: 'YES',
        sizeUsd: 35,
        entryPrice: 0.5,
        strategy: 'ws-fair-sniper',
        source: 'invariant-test',
        confidence: 0.7,
        mode,
        createdAt: t0,
      });
      if (clvBps !== null) {
        expect(store.updateTradeMtm(id, { mtmPrice: 0.42, mtmPnl: -8, clvBps, updatedAt: t0 })).toBe(true);
      }
    };

    it('W5a: clv_bps exactly -1000 surfaces (INCLUSIVE boundary) with the tracked question', async () => {
      seedTrade('t1', 'm-adverse', 'active', -1000);
      const report = await runWatch(
        { timeoutSec: 0.5 },
        { marketFetcher: async () => [mkMarket('m-adverse', { question: 'Adverse market question' })] },
      );
      expect(report.adverseAlerts).toHaveLength(1);
      const alert = report.adverseAlerts[0];
      expect(alert.tradeId).toBe('t1');
      expect(alert.conditionId).toBe('m-adverse');
      expect(alert.mode).toBe('active');
      expect(alert.clvBps).toBe(-1000);
      expect(alert.liqPrice).toBe(0.42);
      expect(alert.mtmPnl).toBe(-8);
      expect(alert.question).toBe('Adverse market question');
    });

    it('W5b: clv_bps -999 does NOT surface (strictly worse than -1000 required)', async () => {
      seedTrade('t2', 'm2', 'active', -999);
      const report = await runWatch({ timeoutSec: 0.5 }, { marketFetcher: async () => [mkMarket('m2')] });
      expect(report.adverseAlerts).toHaveLength(0);
    });

    it('W5c: shadow trades are excluded from adverseAlerts; untracked active markets fall back to market_id', async () => {
      seedTrade('t3-shadow', 'm-untracked-shadow', 'shadow', -1500);
      seedTrade('t3-active', 'm-untracked', 'active', -1500);
      const report = await runWatch({ timeoutSec: 0.5 }); // no markets -> m-untracked untracked
      expect(report.adverseAlerts).toHaveLength(1);
      const alert = report.adverseAlerts[0];
      expect(alert.tradeId).toBe('t3-active');
      expect(alert.mode).toBe('active');
      expect(alert.question).toBe('m-untracked');
      expect(alert.clvBps).toBe(-1500);
    });

    it('W5d: a NULL clv_bps coerces to 0 and never surfaces as adverse', async () => {
      seedTrade('t4', 'm4', 'active', null); // clv_bps stays NULL in the row
      const report = await runWatch({ timeoutSec: 0.5 }, { marketFetcher: async () => [mkMarket('m4')] });
      expect(report.adverseAlerts).toHaveLength(0);
    });
  });

  // ─── W6: empty-pool fallback ───────────────────────────────────────────────

  describe('W6: candidate-pool fallback', () => {
    it('W6: a fully-blocked pool (fresh fv) falls back to all markets without open trades', async () => {
      // Fresh fv (expires beyond finishNow+180s) makes c1 NOT actionable AND
      // removes it from the uncalibrated trigger set -> poolMarkets empty.
      store.upsertFairValue(mkFv('c1', t0 + 3_600_000));
      const report = await runWatch({ timeoutSec: 0.5 }, { marketFetcher: async () => [mkMarket('c1')] });
      expect(report.trigger).toBe('WATCH_TIMEOUT');
      expect(report.focusMarkets).toHaveLength(1);
      expect(report.focusMarkets[0].conditionId).toBe('c1');
      expect(report.focusMarkets[0].triggerReason).toBe('refresh');
    });

    it('W6b: the fallback still excludes markets that hold an open trade', async () => {
      store.upsertFairValue(mkFv('c1', t0 + 3_600_000));
      store.record({
        id: 't-blocked',
        marketId: 'c2',
        side: 'YES',
        sizeUsd: 35,
        entryPrice: 0.5,
        strategy: 'ws-fair-sniper',
        source: 'invariant-test',
        confidence: 0.7,
        mode: 'active',
        createdAt: t0,
      });
      const report = await runWatch(
        { timeoutSec: 0.5 },
        { marketFetcher: async () => [mkMarket('c1'), mkMarket('c2')] },
      );
      // c1: fresh fv -> not actionable, but the fallback re-admits it.
      // c2: open trade -> excluded from BOTH the pool and the fallback.
      expect(report.focusMarkets.map((f) => f.conditionId)).toEqual(['c1']);
    });
  });

  // ─── W7: focus-brief assembly ──────────────────────────────────────────────

  describe('W7: focus-brief field contracts', () => {
    it('W7a: fv expiring exactly at finishNow+180s tags ttl-expiring; brief fields clamp', async () => {
      store.upsertFairValue(mkFv('c1', t0 + 180_000, 0.62));
      const headlines: NewsHeadline[] = Array.from({ length: 5 }, (_, i) => ({
        title: `H${i}`,
        pubDate: new Date(t0).toISOString(),
        source: 's',
      }));
      const longDesc = 'A  very\n\nlong   description ' + 'x'.repeat(500);
      const report = await runWatch(
        {
          timeoutSec: 0.5,
          enableNews: true,
          newsFetcher: async () => headlines,
          inspectFn: async (cid: string) => mkInspect(cid, { description: longDesc }),
        },
        { marketFetcher: async () => [mkMarket('c1')] },
      );
      // expires_at === finishNow+180s is NOT fresh (strict >) -> still triggers.
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
      const brief = report.focusMarkets[0];
      expect(brief.triggerReason).toBe('ttl-expiring');
      expect(brief.fairProbYes).toBe(0.62);
      expect(brief.fairTtlMin).toBe(3);
      // catalystScore = log10(95_000) * 0.5 = 2.4888... -> toFixed(2) -> 2.49
      expect(brief.catalystScore).toBe(2.49);
      expect(brief.headlines).toHaveLength(3);
      expect(brief.rulesSnippet).toHaveLength(420);
      expect(brief.rulesSnippet.startsWith('A very long description ')).toBe(true);
    });

    it('W7b: fv expiring 1ms beyond the boundary tags refresh (isActionable freshness edge)', async () => {
      store.upsertFairValue(mkFv('c1', t0 + 180_001));
      const report = await runWatch({ timeoutSec: 0.5 }, { marketFetcher: async () => [mkMarket('c1')] });
      // Fresh fv -> NOT actionable -> no uncalibrated trigger; the W6 fallback
      // re-admits the market and the brief tags 'refresh'.
      expect(report.trigger).toBe('WATCH_TIMEOUT');
      expect(report.focusMarkets[0].triggerReason).toBe('refresh');
      expect(report.focusMarkets[0].fairTtlMin).toBe(3);
    });

    it('W7c: no fair value tags uncalibrated with null fair fields', async () => {
      const report = await runWatch({ timeoutSec: 0.5 }, { marketFetcher: async () => [mkMarket('c1')] });
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
      const brief = report.focusMarkets[0];
      expect(brief.triggerReason).toBe('uncalibrated');
      expect(brief.fairProbYes).toBeNull();
      expect(brief.fairTtlMin).toBeNull();
    });
  });

  // ─── W8: fail-soft focus assembly ──────────────────────────────────────────

  describe('W8: Promise.allSettled fail-soft', () => {
    it('W8: a rejected inspect drops only its own brief; the rest survive', async () => {
      const markets = [mkMarket('cA'), mkMarket('cB'), mkMarket('cC')];
      const badInspect = vi.fn(async (cid: string) => {
        if (cid === 'cB') throw new Error('inspect down');
        return mkInspect(cid);
      });
      const report = await runWatch(
        { timeoutSec: 0.5, topK: 3, inspectFn: badInspect },
        { marketFetcher: async () => markets },
      );
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
      expect(report.triggerReason).toBe('3 uncalibrated uncapped catalyst market(s) ready');
      expect(report.focusMarkets.map((f) => f.conditionId)).toEqual(['cA', 'cC']);
    });
  });

  // ─── W9: teardown ──────────────────────────────────────────────────────────

  describe('W9: window teardown', () => {
    it('W9: clears onWatchEvent, stops the streamer (idempotent), removes signal listeners', async () => {
      const sigintBefore = process.listenerCount('SIGINT');
      const sigtermBefore = process.listenerCount('SIGTERM');
      const { promise, streamer } = startWatch({ timeoutSec: 0.5 });
      const internals = streamer as unknown as WatchInternals;
      await waitForHandler(streamer);
      expect(internals.onWatchEvent).toBeTypeOf('function');
      const report = await promise;
      expect(internals.onWatchEvent).toBeUndefined();
      expect(internals.stopped).toBe(true);
      // stop() is guarded by `stopped` — a second call must be a safe no-op.
      expect(() => streamer.stop()).not.toThrow();
      expect(report.trigger).toBe('WATCH_TIMEOUT');
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    });

    it('W9b: a mid-window SIGINT finishes early with reason "signal received" and removes BOTH listeners', async () => {
      const sigintBefore = process.listenerCount('SIGINT');
      const sigtermBefore = process.listenerCount('SIGTERM');
      const { promise, streamer } = startWatch({ timeoutSec: 2 });
      await waitForHandler(streamer);
      // process.emit only invokes registered listeners — the default action
      // (terminate) never runs, so this is safe inside a test. The executor
      // body is synchronous, so once onWatchEvent is observable both signal
      // listeners are registered.
      process.emit('SIGINT');
      const report = await promise;
      expect(report.trigger).toBe('WATCH_TIMEOUT');
      expect(report.triggerReason).toBe('signal received');
      expect((streamer as unknown as WatchInternals).stopped).toBe(true);
      // SIGINT fires via process.once (auto-removed); the paired SIGTERM
      // listener must be removed explicitly by finish() — a leaked listener
      // would accumulate across windows and could stop the WRONG generation.
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    });
  });

  // ─── W10: uncalibrated trigger filtering ───────────────────────────────────

  describe('W10: uncalibrated-catalyst trigger', () => {
    it('W10a: a volume-gate failure is excluded from the trigger count but still pools', async () => {
      const markets = [mkMarket('cBig', { volume24hr: 95_000 }), mkMarket('cSmall', { volume24hr: 500 })];
      const report = await runWatch({ timeoutSec: 0.5 }, { marketFetcher: async () => markets });
      // cSmall fails the 10k calibration gate -> not a trigger candidate, but
      // isMarketActionableCandidate has no volume term -> still a focus pick.
      expect(report.triggerReason).toBe('1 uncalibrated uncapped catalyst market(s) ready');
      expect(report.focusMarkets.map((f) => f.conditionId).sort()).toEqual(['cBig', 'cSmall']);
    });

    it('W10b: the trigger pick is the catalyst-score head (1M vol outranks 10k vol)', async () => {
      const markets = [mkMarket('cLow', { volume24hr: 10_000 }), mkMarket('cHigh', { volume24hr: 1_000_000 })];
      const report = await runWatch({ timeoutSec: 0.5 }, { marketFetcher: async () => markets });
      expect(report.triggerReason).toBe('2 uncalibrated uncapped catalyst market(s) ready');
      // pickWatchCandidates puts the triggered (catalyst-sorted head) first.
      expect(report.focusMarkets[0].conditionId).toBe('cHigh');
      expect(report.focusMarkets[0].catalystScore).toBe(3);
      expect(report.focusMarkets[1].catalystScore).toBe(2);
    });
  });

  // ─── W11: news gating ──────────────────────────────────────────────────────

  describe('W11: news fetch gating', () => {
    it('W11: enableNews=false never calls the news fetcher', async () => {
      const newsFetcher = vi.fn(async () => [] as NewsHeadline[]);
      const report = await runWatch(
        { timeoutSec: 0.5, enableNews: false, newsFetcher },
        { marketFetcher: async () => [mkMarket('c1')] },
      );
      expect(report.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
      expect(newsFetcher).not.toHaveBeenCalled();
      expect(report.focusMarkets[0].headlines).toEqual([]);
    });
  });

  // ─── W12: inspect call contract ────────────────────────────────────────────

  describe('W12: inspect invocation', () => {
    it('W12: inspectFn receives exactly {sizeUsd: 35, now: finishNow}', async () => {
      const inspectFn = vi.fn(async (cid: string) => mkInspect(cid));
      await runWatch({ timeoutSec: 0.5, inspectFn }, { marketFetcher: async () => [mkMarket('c1')] });
      expect(inspectFn).toHaveBeenCalledTimes(1);
      expect(inspectFn).toHaveBeenCalledWith('c1', { sizeUsd: 35, now: t0 });
    });
  });

  // ─── W13: report envelope ──────────────────────────────────────────────────

  describe('W13: report envelope', () => {
    it('W13: timestamp is the pinned opts.now ISO and elapsedMs is non-negative', async () => {
      const report = await runWatch({ timeoutSec: 0.5 });
      expect(report.timestamp).toBe(new Date(t0).toISOString());
      expect(report.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(report.trackedMarkets).toBe(0);
    });
  });

  // ─── W14: fail-fast universe refresh ───────────────────────────────────────

  describe('W14: universe-refresh failure propagation', () => {
    it('W14: a rejecting marketFetcher propagates (no silent empty run)', async () => {
      await expect(
        runWatch(
          { timeoutSec: 0.5 },
          {
            marketFetcher: async () => {
              throw new Error('universe boom');
            },
          },
        ),
      ).rejects.toThrow('universe boom');
    });
  });
});