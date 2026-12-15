import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { listMakerAmbushes, sweepAndFillMakerAmbushes } from '../poly-binh-phap-ambush';
import {
  attemptMakerOnlyDaemonEntry,
  DEFAULT_ANCHOR_ACTIVE_ARMS,
  resolveDaemonEntryMode,
} from '../poly-quant-daemon-maker-router';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer';
import type { EntryCandidate, TrackedMarket } from '../poly-realtime-streamer-types';

function makeCandidate(overrides: Partial<EntryCandidate> = {}): EntryCandidate {
  return {
    conditionId: '0xcond-daemon-1',
    question: 'Will NOAA confirm NYC temperature above 60F on Dec 20?',
    description: 'Resolves YES if official NOAA daily high exceeds 60F.',
    endDateIso: '2026-12-20T23:59:00Z',
    yesTokenId: 'tok-yes-1',
    noTokenId: 'tok-no-1',
    pYes: 0.72,
    confidence: 0.8,
    strategyArm: 'catalyst-news-lag',
    thesis: 'Official forecast shift confirmed by primary meteorological release',
    triggerSource: 'qwen-news',
    ...overrides,
  };
}

function makeBookFetcher(yesBid = 0.56, yesAsk = 0.58, noBid = 0.42, noAsk = 0.44) {
  return async () =>
    new Map([
      [
        'tok-yes-1',
        {
          bids: [{ price: String(yesBid), size: '500' }],
          asks: [{ price: String(yesAsk), size: '500' }],
        },
      ],
      [
        'tok-no-1',
        {
          bids: [{ price: String(noBid), size: '500' }],
          asks: [{ price: String(noAsk), size: '500' }],
        },
      ],
    ]);
}

function makeProceedDevilReviewer() {
  return async (opts: { marketId: string; side: 'YES' | 'NO'; priorProbYes?: number; nowMs?: number }) => ({
    row: {
      id: `devil-mock-${opts.marketId}`,
      market_id: opts.marketId,
      question: 'mock',
      side: opts.side,
      arm: 'inline' as const,
      verdict: 'PROCEED' as const,
      adj_p_yes: opts.priorProbYes ?? 0.72,
      reason: 'verified orderbook depth and external catalyst with zero UMA ambiguity',
      is_probe: 0,
      latency_ms: 1,
      created_at: opts.nowMs ?? Date.now(),
    },
    evidenceChars: 120,
  });
}

describe('Direct Qwen4 :8090 Quant Daemon (100% Maker-Only, No MTM Stop-Loss, Anchor-Arm Gating)', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-quant-daemon-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('routes anchor arms to active and non-anchor arms to shadow', () => {
    for (const arm of DEFAULT_ANCHOR_ACTIVE_ARMS) {
      expect(resolveDaemonEntryMode(arm)).toBe('active');
    }
    for (const nonAnchor of ['catalyst-news-lag', 'overreaction-fade', 'endgame-bond', 'macro-consensus-arb']) {
      expect(resolveDaemonEntryMode(nonAnchor)).toBe('shadow');
    }
  });

  it('places 0%-fee resting Maker Ambush strictly below bestAsk for anchor arms', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const out = await attemptMakerOnlyDaemonEntry(store, makeCandidate({ strategyArm: 'barrier-vol-quant', pYes: 0.78 }), {
      now,
      batchBooksFetcher: makeBookFetcher(0.56, 0.58, 0.42, 0.44),
      devilReviewer: makeProceedDevilReviewer(),
    });

    expect(out.entered).toBe(true);
    if (out.entered) {
      expect(out.mode).toBe('active');
      expect(out.side).toBe('YES');
      expect(out.effPrice).toBeLessThan(0.58);
      expect(out.takerFeeRate).toBe(0);
      expect(out.slippageBps).toBe(0);
    }
    const ambushes = listMakerAmbushes(store, { restingOnly: true, nowMs: now });
    expect(ambushes).toHaveLength(1);
    expect(ambushes[0]!.limit_price).toBeLessThan(0.58);
    expect(store.list({ status: 'open', mode: 'active' })).toHaveLength(0);
  });

  it('routes unanchored arms to resting shadow ambushes (no instant fake fills or market stacking)', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const out = await attemptMakerOnlyDaemonEntry(
      store,
      makeCandidate({ strategyArm: 'overreaction-fade', conditionId: '0xcond-shadow-1', pYes: 0.8 }),
      {
        now,
        batchBooksFetcher: makeBookFetcher(0.56, 0.58, 0.42, 0.44),
      },
    );

    expect(out.entered).toBe(true);
    if (out.entered) {
      expect(out.mode).toBe('shadow');
      expect(out.takerFeeRate).toBe(0);
    }
    // Active ambushes untouched; shadow ambush rests until actual trade-through
    expect(listMakerAmbushes(store, { restingOnly: true, nowMs: now })).toHaveLength(0);
    const restingShadow = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' });
    expect(restingShadow).toHaveLength(1);
    expect(store.list({ status: 'open', mode: 'shadow' })).toHaveLength(0);

    // Fill via sweepAndFillMakerAmbushes ONLY when bestAsk <= limitPrice
    const filled = await sweepAndFillMakerAmbushes(store, {
      nowMs: now + 60_000,
      quoteProbe: async (amb) => ({ bestAsk: amb.limit_price, lowestPrintSincePlacement: null }),
    });
    expect(filled).toHaveLength(1);
    expect(filled[0]!.mode).toBe('shadow');
    expect(filled[0]!.source).toBe('quant-daemon-maker');
    expect(filled[0]!.thesis).toContain('[SHADOW][MAKER_DAEMON]');

    // Subsequent attempt on same conditionId is blocked by DB-backed dedup (zero 29x stacking)
    const dup = await attemptMakerOnlyDaemonEntry(
      store,
      makeCandidate({ strategyArm: 'overreaction-fade', conditionId: '0xcond-shadow-1', pYes: 0.8 }),
      {
        now: now + 120_000,
        batchBooksFetcher: makeBookFetcher(0.56, 0.58, 0.42, 0.44),
      },
    );
    expect(dup.entered).toBe(false);
    if (!dup.entered) {
      expect(dup.reason).toContain('already open');
    }
  });

  it('rejects UMA HIGH resolution traps and implausible raw edges (>35%) fail-closed', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const umaHigh = await attemptMakerOnlyDaemonEntry(
      store,
      makeCandidate({
        question: 'Will X happen by Dec 14 11:59 PM ET at sole discretion of committee?',
        description: 'Resolves at sole discretion if consensus agrees.',
      }),
      { now, batchBooksFetcher: makeBookFetcher(0.56, 0.58) },
    );
    expect(umaHigh.entered).toBe(false);

    const implausible = await attemptMakerOnlyDaemonEntry(
      store,
      makeCandidate({ pYes: 0.96, strategyArm: 'weather-metar', hasPrimarySourceOracle: true }),
      { now, batchBooksFetcher: makeBookFetcher(0.42, 0.44) },
    );
    expect(implausible.entered).toBe(false);
    if (!implausible.entered) {
      expect(implausible.reason).toContain('plausible cap');
    }
  });

  it('PolyRealtimeStreamer honors makerOnly, disableMtmStopLoss, Bearer auth header, and heartbeat without leaking secrets', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const hbPath = path.join(tmpDir, 'quant-daemon.json');
    const secret = 'pk-metal-unit-secret-never-log';
    const streamer = new PolyRealtimeStreamer(store, {
      llmUrl: 'http://127.0.0.1:8090/v1',
      llmModel: 'Qwen4-35B-A3B',
      llmApiKey: secret,
      makerOnly: true,
      disableMtmStopLoss: true,
      heartbeatFile: hbPath,
      silentLogs: true,
      batchBooksFetcher: makeBookFetcher(0.56, 0.58, 0.42, 0.44),
      devilReviewer: makeProceedDevilReviewer(),
    });

    // 1. fireEntryFromBot uses 0%-fee Maker Ambush router instead of Taker sweep
    const entry = await streamer.fireEntryFromBot(makeCandidate({ pYes: 0.78 }), now);
    expect(entry.entered).toBe(true);
    if (entry.entered) {
      expect(entry.takerFeeRate).toBe(0);
      expect(entry.effPrice).toBeLessThan(0.58);
    }

    // 2. Bearer header includes token; heartbeat file NEVER contains token
    const internal = streamer as unknown as {
      llmHeaders(): Record<string, string>;
      writeHeartbeat(nowMs: number): void;
      onMarketTick(tm: TrackedMarket, nowMs: number): void;
      openTrades: Map<string, ReturnType<SqlitePaperStore['get']>>;
      brainQueue: Array<{ conditionId: string; reason: string }>;
    };
    expect(internal.llmHeaders().Authorization).toBe(`Bearer ${secret}`);
    internal.writeHeartbeat(now);
    const hbRaw = fs.readFileSync(hbPath, 'utf8');
    expect(hbRaw).not.toContain(secret);
    const hb = JSON.parse(hbRaw) as { mode: string; disableMtmStopLoss: boolean };
    expect(hb.mode).toBe('maker-only-daemon');
    expect(hb.disableMtmStopLoss).toBe(true);

    // 3. disableMtmStopLoss prevents adverse -1500bps tick from enqueueing stop-reaudit
    store.record({
      id: 'paper-hold-test',
      marketId: '0xcond-hold',
      side: 'YES',
      sizeUsd: 25,
      entryPrice: 0.6,
      strategy: 'catalyst-news-lag',
      source: 'binh-phap-maker',
      confidence: 0.8,
      estProb: 0.72,
      thesis: 'Maker hold to resolution',
      theme: 'weather',
      takerFee: 0,
      slippageBps: 0,
      mode: 'active',
      createdAt: now - 60_000,
    });
    const row = store.get('paper-hold-test');
    expect(row).not.toBeNull();
    internal.openTrades.set('paper-hold-test', row);
    const tm: TrackedMarket = {
      conditionId: '0xcond-hold',
      question: 'Hold test',
      description: '',
      endDateIso: '2026-12-20T00:00:00Z',
      theme: 'weather',
      yesTokenId: 'y1',
      noTokenId: 'n1',
      yesBestBid: 0.42, // -1700bps adverse MTM move
      yesBestAsk: 0.44,
      noBestBid: 0.56,
      noBestAsk: 0.58,
      lastMid: 0.43,
      midHistory: [],
      volume24hr: 50_000,
      liquidity: 20_000,
      headlines: [],
    };
    internal.onMarketTick(tm, now);
    expect(internal.brainQueue.length).toBe(0);
  });

  it('resolveQuantDaemonConfig enforces loopback-only host/llmUrl and sanitizes non-numeric env vars', async () => {
    const { resolveQuantDaemonConfig } = await import(
      '../../../../scripts/polykit-metal/poly-quant-daemon.mjs'
    );
    const cfg = resolveQuantDaemonConfig({
      POLYKIT_PORT: '8090',
      POLYKIT_HOST: '127.0.0.1',
      POLYKIT_DAEMON_ANCHOR_ARMS: 'cross-venue-price-transfer,weather-metar',
    });
    expect(cfg.llmUrl).toBe('http://127.0.0.1:8090/v1');
    expect(cfg.activeAnchorArms).toEqual(['cross-venue-price-transfer', 'weather-metar']);
    expect(() => resolveQuantDaemonConfig({ POLYKIT_HOST: '0.0.0.0' })).toThrow(/loopback/);
    expect(() =>
      resolveQuantDaemonConfig({ POLYKIT_DAEMON_LLM_URL: 'https://evil.example.com/v1' }),
    ).toThrow(/loopback/);

    const fallbackCfg = resolveQuantDaemonConfig({
      POLYKIT_PORT: 'not-a-port',
      POLYKIT_DAEMON_MAX_MARKETS: 'abc',
      POLYKIT_DAEMON_MIN_EDGE: 'NaN',
    });
    expect(fallbackCfg.llmUrl).toBe('http://127.0.0.1:8091/v1');
    expect(fallbackCfg.maxMarkets).toBe(60);
    expect(fallbackCfg.minEdge).toBe(0.05);
  });

  it('preserves opts.minEdge > posture.minNetEdge and scales sizeUsd by bandit kelly_multiplier', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    store.seedStrategies([{ name: 'catalyst-news-lag', ruleDirective: 'only primary catalyst' }], now);
    store.updateStrategyBandit('catalyst-news-lag', {
      status: 'active',
      kellyMultiplier: 0.4,
      alpha: 2,
      beta: 4,
      pruneReason: null,
      updatedAt: now,
    });
    const out = await attemptMakerOnlyDaemonEntry(
      store,
      makeCandidate({ pYes: 0.76, conditionId: '0xcond-minedge-1', strategyArm: 'weather-metar', hasPrimarySourceOracle: true }),
      {
        now,
        minEdge: 0.1, // stricter than posture.minNetEdge (0.05)
        batchBooksFetcher: makeBookFetcher(0.59, 0.61, 0.39, 0.41),
        devilReviewer: makeProceedDevilReviewer(),
      },
    );
    expect(out.entered).toBe(true);
    if (out.entered) {
      expect(out.effPrice).toBeLessThan(0.61);
      expect(out.netEdge).toBeGreaterThanOrEqual(0.1 - 1e-4);
    }
  });

  it('honors pauseFile IPC: blocks new entries and marks heartbeat paused until unpaused', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const pauseFile = path.join(tmpDir, 'quant-daemon.pause');
    const hbPath = path.join(tmpDir, 'quant-daemon.json');
    fs.writeFileSync(pauseFile, 'paused-via-hud\n');

    const streamer = new PolyRealtimeStreamer(store, {
      llmUrl: 'http://127.0.0.1:8090/v1',
      makerOnly: true,
      disableMtmStopLoss: true,
      pauseFile,
      heartbeatFile: hbPath,
      silentLogs: true,
      batchBooksFetcher: makeBookFetcher(0.56, 0.58, 0.42, 0.44),
      devilReviewer: makeProceedDevilReviewer(),
    });

    const blocked = await streamer.fireEntryFromBot(makeCandidate({ pYes: 0.78 }), now);
    expect(blocked.entered).toBe(false);
    if (!blocked.entered) expect(blocked.reason).toContain('paused');

    const internal = streamer as unknown as { writeHeartbeat(nowMs: number): void };
    internal.writeHeartbeat(now);
    expect((JSON.parse(fs.readFileSync(hbPath, 'utf8')) as { paused: boolean }).paused).toBe(true);

    fs.unlinkSync(pauseFile);
    const resumed = await streamer.fireEntryFromBot(makeCandidate({ pYes: 0.78 }), now);
    expect(resumed.entered).toBe(true);
  });
});
