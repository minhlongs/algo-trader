import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isCryptoCandleMarketQuestion,
  isQwenGpuExcludedMarketQuestion,
  isSportsFlbMarketQuestion,
  isSportsPropMarketQuestion,
  parseCryptoCandleDurationSec,
  resolveBinaryClobOutcome,
  resolveBinaryTokenIds,
} from '../poly-rea-fast-fail';
import { matchesMarketShard } from '../poly-realtime-streamer-engine-universe';
import { buildDaemonAmbushProbes, runDaemonAnchorScanners } from '../poly-quant-daemon-anchor-scanners';
import {
  attemptMakerOnlyDaemonEntry,
  DEFAULT_ANCHOR_ACTIVE_ARMS,
  resolveDaemonEntryMode,
} from '../poly-quant-daemon-maker-router';
import { listMakerAmbushes, placeMakerAmbush, tryFastFillCandleAmbush } from '../poly-binh-phap-ambush';
import { loadKalshiOpenMarkets } from '../poly-intel-kalshi';
import type { MakerAmbushRow } from '../poly-binh-phap-types';
import type { EntryCandidate, TrackedMarket } from '../poly-realtime-streamer-types';
import { parseGammaMarkets } from '../qwen-batch-runner-gamma';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer-engine';
import { SqlitePaperStore } from '../sqlite-paper-store';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

describe('REA Binary Universe & Positional Settlement', () => {
  it('parseGammaMarkets preserves strict Yes/No + 60m default, and admits Team-vs-Team & Up/Down when opted in', () => {
    const now = Date.parse('2026-12-16T00:00:00Z');
    const raw: Array<Record<string, unknown>> = [
      {
        conditionId: '0xyesno',
        question: 'Will BTC exceed $50k on Dec 20?',
        description: 'Crypto barrier',
        outcomes: '["Yes", "No"]',
        outcomePrices: '["0.62", "0.38"]',
        volume24hr: 50_000,
        liquidity: 20_000,
        spread: 0.02,
        endDate: '2026-12-20T00:00:00Z',
        clobTokenIds: '["tok-y-1", "tok-n-1"]',
      },
      {
        conditionId: '0xsports-team',
        question: 'Spurs vs. Cavaliers',
        description: 'NBA regular season moneyline',
        outcomes: '["Spurs", "Cavaliers"]',
        outcomePrices: '["0.675", "0.325"]',
        volume24hr: 275_000,
        liquidity: 80_000,
        spread: 0.01,
        endDate: '2026-12-16T01:00:00Z',
        clobTokenIds: '["tok-spurs", "tok-cavs"]',
      },
      {
        conditionId: '0xcandle-5m',
        question: 'Bitcoin Up or Down 5m candle',
        description: 'Binance 5m close',
        outcomes: '["Up", "Down"]',
        outcomePrices: '["0.71", "0.29"]',
        volume24hr: 25_000,
        liquidity: 10_000,
        spread: 0.02,
        endDate: '2026-12-16T00:05:00Z', // 5m expiry (< 60m default, >= 3m opt-in)
        clobTokenIds: '["tok-up", "tok-down"]',
      },
      {
        conditionId: '0xinverted-no-yes',
        question: 'Inverted ordering test',
        description: 'Must be rejected even with allowNonYesNoBinary',
        outcomes: '["No", "Yes"]',
        outcomePrices: '["0.50", "0.50"]',
        volume24hr: 50_000,
        liquidity: 20_000,
        spread: 0.01,
        endDate: '2026-12-20T00:00:00Z',
        clobTokenIds: '["tok-inv-0", "tok-inv-1"]',
      },
      {
        conditionId: '0xthree-way',
        question: 'Three outcome test',
        description: 'Must be rejected',
        outcomes: '["Home", "Draw", "Away"]',
        outcomePrices: '["0.50", "0.25", "0.25"]',
        volume24hr: 50_000,
        liquidity: 20_000,
        spread: 0.01,
        endDate: '2026-12-20T00:00:00Z',
        clobTokenIds: '["t1", "t2", "t3"]',
      },
    ];

    const legacy = parseGammaMarkets(raw, { now });
    expect(legacy.map((m) => m.conditionId)).toEqual(['0xyesno']);

    const expanded = parseGammaMarkets(raw, {
      now,
      allowNonYesNoBinary: true,
      minMinutesToExpiry: 3,
    });
    expect(expanded.map((m) => m.conditionId)).toEqual([
      '0xyesno',
      '0xsports-team',
      '0xcandle-5m',
    ]);
    expect(expanded[1]?.yesTokenId).toBe('tok-spurs');
    expect(expanded[1]?.noTokenId).toBe('tok-cavs');
  });

  it('resolveBinaryClobOutcome and resolveBinaryTokenIds handle Yes/No and 2-outcome positional markets safely', () => {
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Yes', winner: true },
        { outcome: 'No', winner: false },
      ]),
    ).toBe('YES');
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Spurs', winner: true },
        { outcome: 'Cavaliers', winner: false },
      ]),
    ).toBe('YES');
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Up', winner: false },
        { outcome: 'Down', winner: true },
      ]),
    ).toBe('NO');
    // Fail-closed cases: 0 winners, 2 winners, 3 outcomes, duplicate outcomes
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Spurs', winner: false },
        { outcome: 'Cavaliers', winner: false },
      ]),
    ).toBeNull();
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Spurs', winner: true },
        { outcome: 'Cavaliers', winner: true },
      ]),
    ).toBeNull();
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'A', winner: true },
        { outcome: 'B', winner: false },
        { outcome: 'C', winner: false },
      ]),
    ).toBeNull();

    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Yes', winner: true },
        { outcome: 'No', winner: false },
        { outcome: 'Invalid', winner: false },
      ]),
    ).toBeNull();

    expect(
      resolveBinaryTokenIds([
        { outcome: 'Spurs', token_id: 'tok-spurs' },
        { outcome: 'Cavaliers', token_id: 'tok-cavs' },
      ]),
    ).toEqual({ yesTokenId: 'tok-spurs', noTokenId: 'tok-cavs' });
    expect(
      resolveBinaryTokenIds([
        { outcome: 'No', token_id: 'tok-no' },
        { outcome: 'Yes', token_id: 'tok-yes' },
      ]),
    ).toEqual({ yesTokenId: 'tok-yes', noTokenId: 'tok-no' });
    expect(
      resolveBinaryTokenIds([
        { outcome: 'Yes', token_id: '   ' },
        { outcome: 'No', token_id: 'tok-no' },
      ]),
    ).toBeNull();
    expect(
      resolveBinaryTokenIds([
        { outcome: 'Yes', token_id: 'dup' },
        { outcome: 'No', token_id: 'dup' },
      ]),
    ).toBeNull();
    expect(
      resolveBinaryTokenIds([
        { outcome: 'Same', token_id: 'tok-1' },
        { outcome: 'Same', token_id: 'tok-2' },
      ]),
    ).toBeNull();
  });

  it('classifies sports FLB moneylines and crypto candles while excluding O/U & spread props', () => {
    expect(isSportsFlbMarketQuestion('Spurs vs. Cavaliers')).toBe(true);
    expect(isSportsFlbMarketQuestion('Will Arsenal win on Dec 20?')).toBe(true);
    expect(isSportsFlbMarketQuestion('Al Ahli vs. Al Ettifaq: O/U 3.5')).toBe(false);
    expect(isSportsFlbMarketQuestion('Lakers vs. Celtics Spread -5.5')).toBe(false);
    expect(isSportsPropMarketQuestion('Spread: Spurs (-4.5)')).toBe(true);
    expect(isSportsPropMarketQuestion('Nuggets vs. Trail Blazers: O/U 233.5')).toBe(true);
    expect(isSportsPropMarketQuestion('Will the 2Y-10Y Treasury yield spread invert?')).toBe(false);
    expect(isSportsPropMarketQuestion('Will H5N1 spread to human-to-human transmission?')).toBe(false);
    expect(isQwenGpuExcludedMarketQuestion('Spread: Spurs (-4.5)')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('Nuggets vs. Trail Blazers: O/U 233.5')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('Hyperliquid Up or Down - December 16, 3:05AM-3:10AM ET')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('BNB Up or Down - December 16, 3:15AM-3:20AM ET')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('Natural Gas Up or Down - December 16, 3:00AM-3:15AM ET')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('WTI Crude Oil Up or Down - December 16, 3:15AM-3:30AM ET')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('Gold Up or Down - December 16, 3:15AM-3:30AM ET')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('Silver 15m close higher?')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('Will the 2Y-10Y Treasury yield spread invert?')).toBe(false);
    expect(isQwenGpuExcludedMarketQuestion('Will Fed cut rates in January?')).toBe(false);
    expect(isQwenGpuExcludedMarketQuestion('Will Gold hit $3,000 by December 2026?')).toBe(false);
    expect(isQwenGpuExcludedMarketQuestion('Will Gold ETF inflows exceed $5M in December?')).toBe(false);
    expect(isQwenGpuExcludedMarketQuestion('Will WTI Crude Oil exceed $100 in 2026?')).toBe(false);
    expect(isQwenGpuExcludedMarketQuestion('Will "Avengers: Doomsday" Opening Weekend Box Office be at least $200M?')).toBe(false);
    expect(isCryptoCandleMarketQuestion('Bitcoin Up or Down 15m')).toBe(true);
    expect(isCryptoCandleMarketQuestion('Will Bitcoin reach $100k?')).toBe(false);
  });

  it('StreamerUniverse reserves additive slots for Sports FLB & Crypto Candles without evicting core markets or flooding Qwen brainQueue', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-rea-uni-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T00:00:00Z');
    const makeMkt = (id: string, q: string, vol: number): GammaBinaryMarket => ({
      conditionId: id,
      question: q,
      description: 'Resolves based on the official league full-time match result published by the governing body.',
      yesPrice: 0.68,
      noPrice: 0.32,
      volume24hr: vol,
      liquidity: 50_000,
      endDateIso: '2026-12-16T06:00:00Z',
      bestBid: 0.67,
      bestAsk: 0.69,
      spread: 0.02,
      yesTokenId: `${id}-y`,
      noTokenId: `${id}-n`,
    });

    try {
      const engine = new PolyRealtimeStreamer(store, {
        maxMarkets: 2,
        makerOnly: true,
        batchBooksFetcher: async (ids) => {
          const map = new Map<string, { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }>();
          for (const id of ids) {
            const isYes = id.endsWith('-y');
            map.set(id, {
              bids: [{ price: isYes ? '0.67' : '0.31', size: '500' }],
              asks: [{ price: isYes ? '0.68' : '0.33', size: '500' }],
            });
          }
          return map;
        },
        marketFetcher: async () => [
          makeMkt('0xprop-spread', 'Spread: Spurs (-4.5)', 3_000_000), // Sports prop must NOT enter coreSelection or Qwen
          makeMkt('0xprop-ou', 'Nuggets vs. Trail Blazers: O/U 233.5', 2_500_000), // O/U prop must NOT enter coreSelection or Qwen
          makeMkt('0xsports-huge', 'Spurs vs. Cavaliers', 2_000_000), // Huge volume must NOT evict core slots
          makeMkt('0xcore-1', 'Will Fed cut rates in January?', 500_000),
          makeMkt('0xcore-2', 'Will CPI come in below 2.5%?', 400_000),
          makeMkt('0xsports-2', 'Kennesaw State vs. Tulsa', 150_000),
          makeMkt('0xcandle-1', 'Bitcoin Up or Down 15m', 100_000),
        ],
      });

      const prevNegClv = process.env.POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS;
      process.env.POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS = '1';
      try {
        const refresh = (engine as unknown as { refreshMarketUniverse: (t: number) => Promise<void> }).refreshMarketUniverse.bind(engine);
        await refresh(now);
        await engine.flushPendingOps();
      } finally {
        if (prevNegClv === undefined) delete process.env.POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS;
        else process.env.POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS = prevNegClv;
      }

      const tracked = (engine as unknown as { marketsByCondition: Map<string, { midHistory: Array<{ ts: number; mid: number }>; lastMid: number | null }> }).marketsByCondition;
      const brainQueue = (engine as unknown as { brainQueue: Array<{ conditionId: string }> }).brainQueue;

      expect(tracked.size).toBe(5);
      expect(tracked.has('0xprop-spread')).toBe(false);
      expect(tracked.has('0xprop-ou')).toBe(false);
      expect(tracked.has('0xcore-1')).toBe(true);
      expect(tracked.has('0xcore-2')).toBe(true);
      expect(tracked.has('0xsports-huge')).toBe(true);
      expect(tracked.has('0xsports-2')).toBe(true);
      expect(tracked.has('0xcandle-1')).toBe(true);

      // Initial onUniverseSynced Bot 5 sweep should place $1 shadow ambushes for pre-match Sports FLB favorites
      const ambushes = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' });
      expect(ambushes.some((a) => a.strategy_arm === 'sports-flb-passive-maker' && a.condition_id === '0xsports-huge')).toBe(true);

      // Pure 0ms REA sports/candle markets must NOT enter Qwen P3 brainQueue
      const queuedIds = brainQueue.map((b) => b.conditionId);
      expect(queuedIds).toContain('0xcore-1');
      expect(queuedIds).toContain('0xcore-2');
      expect(queuedIds).not.toContain('0xsports-huge');
      expect(queuedIds).not.toContain('0xsports-2');
      expect(queuedIds).not.toContain('0xcandle-1');

      // WS price shock (>= 3c) on a Sports FLB market must NOT enqueue P1 Qwen calibration
      const sportsTm = tracked.get('0xsports-huge');
      expect(sportsTm).toBeDefined();
      if (sportsTm) {
        sportsTm.midHistory = [
          { ts: now - 60_000, mid: 0.65 },
          { ts: now, mid: 0.72 },
        ];
        sportsTm.lastMid = 0.72;
        const onTick = (engine as unknown as { onMarketTick: (tm: unknown, t: number) => void }).onMarketTick.bind(engine);
        onTick(sportsTm, now + 1000);
      }
      expect(brainQueue.map((b) => b.conditionId)).not.toContain('0xsports-huge');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('FNV-1a matchesMarketShard balances zero-padded Polymarket conditionIds (~50/50) and parseCryptoCandleDurationSec handles Gamma time ranges', () => {
    // 100 synthetic Polymarket conditionIds ending in ...0000 (previously 100% routed to shard 0)
    const zeroPaddedIds = Array.from({ length: 100 }, (_, i) => `0x${(i + 1).toString(16).padStart(12, 'a')}0000`);
    const s0 = zeroPaddedIds.filter((id) => matchesMarketShard(id, 0, 2)).length;
    const s1 = zeroPaddedIds.filter((id) => matchesMarketShard(id, 1, 2)).length;
    expect(s0 + s1).toBe(100);
    expect(s0).toBeGreaterThanOrEqual(35);
    expect(s1).toBeGreaterThanOrEqual(35);

    // Gamma real title formats for 5m / 15m / 1h candles
    expect(parseCryptoCandleDurationSec('Bitcoin Up or Down - December 19, 11:35AM-11:40AM ET')).toBe(300);
    expect(parseCryptoCandleDurationSec('Bitcoin Up or Down - December 19, 11:35-11:40AM ET')).toBe(300);
    expect(parseCryptoCandleDurationSec('Ethereum Up or Down - December 19, 11:30AM-11:45AM ET')).toBe(900);
    expect(parseCryptoCandleDurationSec('Solana Up or Down - December 19, 11:00AM-12:00PM ET')).toBe(3600);
    expect(parseCryptoCandleDurationSec('BTC Up or Down 5m')).toBe(300);
    expect(parseCryptoCandleDurationSec('ETH Up or Down 15 min')).toBe(900);
  });

  it('buildDaemonAmbushProbes ignores pre-placement dips, shares post-placement yesMinAsk across same-side ambushes, and resets on resetWatermarks()', async () => {
    const now = Date.parse('2026-12-16T01:00:00Z');
    const tm: TrackedMarket = {
      conditionId: '0xstrict-cross',
      question: 'Spurs vs. Cavaliers',
      description: 'NBA moneyline',
      endDateIso: '2026-12-16T06:00:00Z',
      yesTokenId: 'tok-y',
      noTokenId: 'tok-n',
      theme: 'sports',
      volume24hr: 100_000,
      liquidity: 50_000,
      yesBestBid: 0.67,
      yesBestAsk: 0.69, // recovered above limit 0.67 by the time 60s sweep fires
      noBestBid: 0.31,
      noBestAsk: 0.33,
      yesMinAsk: 0.65, // dipped at now - 30s
      yesMinAskAt: now - 30_000,
      noMinAsk: 0.33,
      noMinAskAt: now - 30_000,
      lastMid: 0.68,
      lastUpdateAt: now,
      midHistory: [],
      barrierSpec: null,
      headlines: [],
    };
    const markets = new Map<string, TrackedMarket>([[tm.conditionId, tm]]);
    const { quoteProbe, resetWatermarks } = buildDaemonAmbushProbes(markets, new Map(), { nowMs: now });

    // Ambush placed AFTER the dip (now - 10s > yesMinAskAt) MUST NOT phantom-fill on the stale 0.65 dip
    const lateAmb = {
      ambush_id: 'amb-late',
      condition_id: tm.conditionId,
      token_id: 'tok-y',
      side: 'YES',
      limit_price: 0.67,
      created_at: now - 10_000,
    } as unknown as MakerAmbushRow;
    expect((await quoteProbe(lateAmb)).lowestPrintSincePlacement).toBe(0.69);

    // Two ambushes (active + shadow) placed BEFORE the dip MUST both see 0.65 in the same sweep
    const earlyActive = {
      ambush_id: 'amb-active',
      condition_id: tm.conditionId,
      token_id: 'tok-y',
      side: 'YES',
      limit_price: 0.67,
      created_at: now - 50_000,
    } as unknown as MakerAmbushRow;
    const earlyShadow = {
      ambush_id: 'amb-shadow',
      condition_id: tm.conditionId,
      token_id: 'tok-y',
      side: 'YES',
      limit_price: 0.67,
      created_at: now - 45_000,
    } as unknown as MakerAmbushRow;
    expect((await quoteProbe(earlyActive)).lowestPrintSincePlacement).toBe(0.65);
    expect((await quoteProbe(earlyShadow)).lowestPrintSincePlacement).toBe(0.65);

    // After sweep completes, resetWatermarks() resets to current live ask
    resetWatermarks();
    expect(tm.yesMinAsk).toBe(0.69);
    expect((await quoteProbe(earlyActive)).lowestPrintSincePlacement).toBe(0.69);
  });

  it('prunes expired markets without open trades from marketsByCondition, tokenToMarket, and subscribedTokens on refreshMarketUniverse', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-rea-prune-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T02:00:00Z');
    try {
      const engine = new PolyRealtimeStreamer(store, {
        maxMarkets: 5,
        makerOnly: true,
        marketFetcher: async () => [],
      });
      const tracked = (engine as unknown as { marketsByCondition: Map<string, TrackedMarket> }).marketsByCondition;
      const tokens = (engine as unknown as { tokenToMarket: Map<string, unknown> }).tokenToMarket;
      const subscribed = (engine as unknown as { subscribedTokens: Set<string> }).subscribedTokens;
      tracked.set('0xexpired', {
        conditionId: '0xexpired',
        question: 'Old Candle',
        description: '',
        endDateIso: '2026-12-16T01:55:00Z', // expired 5m ago (> 60s grace)
        yesTokenId: 'exp-y',
        noTokenId: 'exp-n',
        theme: 'crypto',
        volume24hr: 0,
        liquidity: 0,
        yesBestBid: 0.5,
        yesBestAsk: 0.51,
        noBestBid: 0.49,
        noBestAsk: 0.5,
        lastMid: 0.505,
        lastUpdateAt: now - 300_000,
        midHistory: [],
        barrierSpec: null,
        headlines: [],
      });
      tokens.set('exp-y', { conditionId: '0xexpired', side: 'YES' });
      tokens.set('exp-n', { conditionId: '0xexpired', side: 'NO' });
      subscribed.add('exp-y');
      subscribed.add('exp-n');

      const refresh = (engine as unknown as { refreshMarketUniverse: (t: number) => Promise<void> }).refreshMarketUniverse.bind(engine);
      await refresh(now);
      expect(tracked.has('0xexpired')).toBe(false);
      expect(tokens.has('exp-y')).toBe(false);
      expect(tokens.has('exp-n')).toBe(false);
      expect(subscribed.has('exp-y')).toBe(false);
      expect(subscribed.has('exp-n')).toBe(false);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runDaemonAnchorScanners shards weather-metar & negrisk across 2 nodes with zero overlap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-anchor-shard-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T03:00:00Z');
    try {
      const ids = Array.from({ length: 12 }, (_, i) => `0xweather-${i.toString(16).padStart(4, '0')}`);
      const negIds = Array.from({ length: 10 }, (_, i) => `0xnegrisk-${i.toString(16).padStart(4, '0')}`);
      const weatherSignals = ids.map((cid) => ({
        conditionId: cid,
        question: `High temp in NYC ${cid}?`,
        city: 'NYC',
        icao: 'KLGA',
        targetDateIso: '2026-12-17',
        bucketLabel: '50-51F',
        yesTokenId: `${cid}-y`,
        noTokenId: `${cid}-n`,
        modelProbYes: 0.75,
        marketYesPrice: 0.55,
        edgeBps: 2000,
        edgeKind: 'ENSEMBLE_EDGE' as const,
        ensembleMean: 50.5,
        unit: 'F' as const,
      }));
      const negriskSignals = negIds.map((cid) => ({
        conditionId: cid,
        question: `NegRisk bucket ${cid}?`,
        eventTitle: 'NegRisk Test Event',
        strategyArm: 'negrisk-structural-arb',
        recommendedSide: 'YES' as const,
        marketMidPrice: 0.55,
        estimatedEdge: 0.12,
        alphaSummary: 'NegRisk structural overround',
        alreadyOpen: false,
        onCooldown: false,
        themeCapped: false,
      }));
      const marketMap = new Map<string, TrackedMarket>();
      for (const cid of negIds) {
        marketMap.set(cid, {
          conditionId: cid,
          question: `NegRisk bucket ${cid}?`,
          description: 'NegRisk bucket',
          endDateIso: '2026-12-20T00:00:00Z',
          yesTokenId: `${cid}-y`,
          noTokenId: `${cid}-n`,
          theme: 'politics',
          volume24hr: 50_000,
          liquidity: 20_000,
          yesBestBid: 0.54,
          yesBestAsk: 0.56,
          noBestBid: 0.44,
          noBestAsk: 0.46,
          lastMid: 0.55,
          lastUpdateAt: now,
          midHistory: [],
          barrierSpec: null,
          headlines: [],
        });
      }
      const seen0: string[] = [];
      const seen1: string[] = [];
      const deps = {
        weatherScanner: async () => ({
          generatedAtIso: new Date(now).toISOString(),
          scannedMarkets: weatherSignals.length,
          signals: weatherSignals,
        }),
        westernScanner: async () => ({
          generatedAtIso: new Date(now).toISOString(),
          scannedEvents: 1,
          signals: negriskSignals,
        }),
        kalshiLoader: async () => [],
      };
      await runDaemonAnchorScanners(
        store,
        marketMap,
        new Map(),
        async (c: EntryCandidate) => {
          seen0.push(c.conditionId);
          return { entered: true, tradeId: c.conditionId, mode: 'active', side: 'YES', sizeUsd: 20, effPrice: 0.55, netEdge: 0.2, slippageBps: 0, takerFeeRate: 0 };
        },
        { nowMs: now, deps: deps as unknown as Parameters<typeof runDaemonAnchorScanners>[4]['deps'], shardIndex: 0, shardTotal: 2 },
      );
      await runDaemonAnchorScanners(
        store,
        marketMap,
        new Map(),
        async (c: EntryCandidate) => {
          seen1.push(c.conditionId);
          return { entered: true, tradeId: c.conditionId, mode: 'active', side: 'YES', sizeUsd: 20, effPrice: 0.55, netEdge: 0.2, slippageBps: 0, takerFeeRate: 0 };
        },
        { nowMs: now, deps: deps as unknown as Parameters<typeof runDaemonAnchorScanners>[4]['deps'], shardIndex: 1, shardTotal: 2 },
      );
      const overlap = seen0.filter((id) => seen1.includes(id));
      expect(overlap).toEqual([]);
      expect(seen0.length + seen1.length).toBe(ids.length + negIds.length);
      expect(seen0.some((id) => id.startsWith('0xweather-'))).toBe(true);
      expect(seen1.some((id) => id.startsWith('0xweather-'))).toBe(true);
      expect(seen0.some((id) => id.startsWith('0xnegrisk-'))).toBe(true);
      expect(seen1.some((id) => id.startsWith('0xnegrisk-'))).toBe(true);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips ws-price-shock P1 Qwen enqueue for barrierSpec markets, evicts dropped markets unless resting ambush exists, and deduplicates existing ambush entries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-p0-hardening-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T04:00:00Z');
    try {
      // 1. Barrier market must NOT enqueue ws-price-shock P1 Qwen task
      const engine = new PolyRealtimeStreamer(store, {
        maxMarkets: 2,
        makerOnly: true,
        marketFetcher: async () => [
          {
            conditionId: '0xkeep-1',
            question: 'Will Fed cut rates in January?',
            description: 'Macro event',
            yesPrice: 0.6,
            noPrice: 0.4,
            volume24hr: 100_000,
            liquidity: 50_000,
            endDateIso: '2026-12-20T00:00:00Z',
            bestBid: 0.59,
            bestAsk: 0.61,
            spread: 0.02,
            yesTokenId: 'k1-y',
            noTokenId: 'k1-n',
          },
        ],
      });
      const brainQueue = (engine as unknown as { brainQueue: Array<{ conditionId: string; reason: string }> }).brainQueue;
      const onTick = (engine as unknown as { onMarketTick: (tm: TrackedMarket, t: number) => void }).onMarketTick.bind(engine);
      onTick(
        {
          conditionId: '0xbtc-barrier',
          question: 'Will Bitcoin dip to $43,000 on December 16?',
          description: 'Binance BTCUSDT',
          endDateIso: '2026-12-17T00:00:00Z',
          yesTokenId: 'btc-y',
          noTokenId: 'btc-n',
          theme: 'crypto',
          volume24hr: 500_000,
          liquidity: 100_000,
          yesBestBid: 0.6,
          yesBestAsk: 0.62,
          noBestBid: 0.38,
          noBestAsk: 0.4,
          lastMid: 0.66,
          lastUpdateAt: now,
          midHistory: [
            { ts: now - 60_000, mid: 0.6 },
            { ts: now, mid: 0.66 },
          ],
          barrierSpec: { asset: 'BTC', strike: 43_000, direction: 'BELOW', hoursLeft: 20, isTouchBarrier: true },
          headlines: [],
        },
        now,
      );
      expect(brainQueue.some((t) => t.conditionId === '0xbtc-barrier' && t.reason.includes('ws-price-shock'))).toBe(false);

      // 2. Dropped market without ambush is evicted; dropped market WITH resting ambush is preserved
      const tracked = (engine as unknown as { marketsByCondition: Map<string, TrackedMarket> }).marketsByCondition;
      const baseTm = (cid: string): TrackedMarket => ({
        conditionId: cid,
        question: `Market ${cid}`,
        description: '',
        endDateIso: '2026-12-25T00:00:00Z',
        yesTokenId: `${cid}-y`,
        noTokenId: `${cid}-n`,
        theme: 'macro',
        volume24hr: 10_000,
        liquidity: 10_000,
        yesBestBid: 0.6,
        yesBestAsk: 0.62,
        noBestBid: 0.38,
        noBestAsk: 0.4,
        lastMid: 0.61,
        lastUpdateAt: now,
        midHistory: [],
        barrierSpec: null,
        headlines: [],
      });
      tracked.set('0xdropped-idle', baseTm('0xdropped-idle'));
      tracked.set('0xdropped-with-ambush', baseTm('0xdropped-with-ambush'));
      placeMakerAmbush(store, {
        conditionId: '0xdropped-with-ambush',
        question: 'Market 0xdropped-with-ambush',
        tokenId: '0xdropped-with-ambush-y',
        side: 'YES',
        limitPrice: 0.6,
        sizeUsd: 1,
        estProbYes: 0.72,
        confidence: 0.8,
        strategyArm: 'sports-flb-passive-maker',
        theme: 'sports',
        thesis: 'Test protection',
        currentBestAsk: 0.62,
        nowMs: now,
        mode: 'shadow',
      });
      const refresh = (engine as unknown as { refreshMarketUniverse: (t: number) => Promise<void> }).refreshMarketUniverse.bind(engine);
      await refresh(now);
      expect(tracked.has('0xdropped-idle')).toBe(false);
      expect(tracked.has('0xdropped-with-ambush')).toBe(true);
      expect(tracked.has('0xkeep-1')).toBe(true);

      // 3. Re-submitting identical resting ambush at a later timestamp returns entered: false (no [BOT:ENTRY] spam)
      const booksFetcher = async () =>
        new Map([
          ['tok-dup-y', { bids: [{ price: '0.67', size: '500' }], asks: [{ price: '0.68', size: '500' }] }],
          ['tok-dup-n', { bids: [{ price: '0.32', size: '500' }], asks: [{ price: '0.33', size: '500' }] }],
        ]);
      const cand: EntryCandidate = {
        conditionId: '0xdup-ambush',
        question: 'Spurs vs. Cavaliers',
        description: 'Resolves based on the official NBA regular season match result published by the league.',
        endDateIso: '2026-12-16T08:00:00Z',
        yesTokenId: 'tok-dup-y',
        noTokenId: 'tok-dup-n',
        pYes: 0.76,
        confidence: 0.75,
        strategyArm: 'sports-flb-passive-maker',
        thesis: 'FLB favorite',
        triggerSource: 'ws-sports-flb',
      };
      const first = await attemptMakerOnlyDaemonEntry(store, cand, { now, batchBooksFetcher: booksFetcher, enableResearchMakers: true });
      expect(first).toMatchObject({ entered: true });
      const second = await attemptMakerOnlyDaemonEntry(store, cand, { now: now + 20 * 60_000, batchBooksFetcher: booksFetcher, enableResearchMakers: true });
      expect(second.entered).toBe(false);
      if (!second.entered) expect(second.reason).toBe('existing_ambush_unchanged');

      // 4. Shared DB handle + TRUNCATE WAL checkpoint runs cleanly
      store.checkpointWal('TRUNCATE');
      expect(listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' }).length).toBeGreaterThanOrEqual(2);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('unlocks Bot 4 short-TTL + 0ms fast strict-cross fill, Bot 5 Dual Shadow Book A + 2h pre-match TTL, and Kalshi >60d filter + title dedupe', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-step3-rea-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T05:00:00Z');
    try {
      // 1. Bot 4 Crypto Candle: short ttlSeconds (~90s) + 0ms strict-cross fast fill
      const candleBooks = async () =>
        new Map([
          ['c-y', { bids: [{ price: '0.84', size: '500' }], asks: [{ price: '0.85', size: '500' }] }],
          ['c-n', { bids: [{ price: '0.15', size: '500' }], asks: [{ price: '0.16', size: '500' }] }],
        ]);
      const candleOut = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xcandle-fast',
          question: 'Bitcoin Up or Down - December 16, 12:00AM-12:05AM ET',
          description: 'Resolves based on official Binance BTCUSDT 5m candle close.',
          endDateIso: new Date(now + 95_000).toISOString(),
          yesTokenId: 'c-y',
          noTokenId: 'c-n',
          pYes: 0.88,
          confidence: 0.72,
          strategyArm: 'crypto-candle-favorite-maker',
          thesis: '[mo-money] 300s candle (95s left) YES fav passive limit=0.84 edge=400bps',
          triggerSource: 'ws-crypto-candle-maker',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: candleBooks, enableResearchMakers: true },
      );
      expect(candleOut.entered).toBe(true);
      const restingCandles = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' }).filter(
        (a) => a.condition_id === '0xcandle-fast',
      );
      expect(restingCandles).toHaveLength(1);
      // TTL must track remaining candle seconds (~90s), not 30m floor
      expect(restingCandles[0]!.expires_at - now).toBeLessThanOrEqual(100_000);
      expect(restingCandles[0]!.expires_at - now).toBeGreaterThanOrEqual(30_000);

      // Same-ms/pre-placement ticks must NEVER fill (created_at < nowMs invariant)
      expect(tryFastFillCandleAmbush(store, '0xcandle-fast', 'YES', 0.83, now)).toBeNull();
      // Touching limit (0.84) does NOT fill (strict-cross requires <= 0.83); dipping to 0.83 fills immediately
      expect(tryFastFillCandleAmbush(store, '0xcandle-fast', 'YES', 0.84, now + 5_000)).toBeNull();
      const fastFilled = tryFastFillCandleAmbush(store, '0xcandle-fast', 'YES', 0.83, now + 10_000);
      expect(fastFilled).not.toBeNull();
      expect(fastFilled?.strategy).toBe('crypto-candle-favorite-maker');
      expect(fastFilled?.size_usd).toBe(1);

      // 2. Bot 5 Sports FLB: Dual Shadow Book A (taker benchmark) + pre-match TTL ~96m (80% of 2h)
      const sportsBooks = async () =>
        new Map([
          ['s-y', { bids: [{ price: '0.67', size: '500' }], asks: [{ price: '0.68', size: '500' }] }],
          ['s-n', { bids: [{ price: '0.32', size: '500' }], asks: [{ price: '0.33', size: '500' }] }],
        ]);
      const sportsOut = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xsports-dual',
          question: 'Arsenal vs. Chelsea',
          description: 'Resolves based on the official Premier League full-time match result.',
          endDateIso: new Date(now + 2 * 3_600_000).toISOString(),
          yesTokenId: 's-y',
          noTokenId: 's-n',
          pYes: 0.72,
          confidence: 0.74,
          strategyArm: 'sports-flb-passive-maker',
          thesis: '[RN1-FLB] pre-match (2.0h left) YES fav passive limit=0.67 edge=500bps',
          triggerSource: 'ws-sports-flb-maker',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: sportsBooks, enableResearchMakers: true },
      );
      expect(sportsOut.entered).toBe(true);
      const sportsAmb = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' }).find(
        (a) => a.condition_id === '0xsports-dual',
      );
      expect(sportsAmb).toBeDefined();
      expect(sportsAmb!.expires_at - now).toBeGreaterThanOrEqual(90 * 60_000);
      const bookATrades = store
        .list({ mode: 'shadow', limit: 50 })
        .filter((t) => t.market_id === '0xsports-dual' && t.strategy === 'sports-flb-taker-benchmark');
      expect(bookATrades).toHaveLength(1);
      expect(bookATrades[0]!.size_usd).toBe(1);

      // 3. Kalshi loader filters out >60d far-future contracts (e.g. year 2099) & deduplicates repeated title phrases
      const kalshiMarkets = await loadKalshiOpenMarkets({
        nowMs: now,
        maxPages: 1,
        cachePath: path.join(tmpDir, 'kalshi-test.json'),
        fetchImpl: (async () => ({
          ok: true,
          json: async () => ({
            events: [
              {
                event_ticker: 'KXELONMARS',
                title: 'Will Elon Musk visit Mars?',
                category: 'Science',
                markets: [
                  {
                    ticker: 'KXELONMARS-99',
                    title: 'Will Elon Musk visit Mars?',
                    yes_bid_dollars: '0.10',
                    yes_ask_dollars: '0.12',
                    close_time: '2099-01-01T00:00:00Z',
                  },
                ],
              },
              {
                event_ticker: 'KXFED-DEC',
                title: 'Will Fed cut rates in January?',
                category: 'Economics',
                markets: [
                  {
                    ticker: 'KXFED-JAN27',
                    title: 'Will Fed cut rates in January?',
                    yes_sub_title: '25 bps cut',
                    yes_bid_dollars: '0.60',
                    yes_ask_dollars: '0.62',
                    close_time: '2027-01-27T19:00:00Z',
                  },
                ],
              },
            ],
          }),
        })) as unknown as typeof fetch,
      });
      expect(kalshiMarkets.map((m) => m.ticker)).toEqual(['KXFED-JAN27']);
      expect(kalshiMarkets[0]!.title).toBe('Will Fed cut rates in January? 25 bps cut');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces P0 math fixes: NegRisk shadow-only + 1-noMid normalization, Book A before unchanged early-return, Bot 4 disabled by default, and pre-expiry CLV freeze', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-p0-math-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T03:00:00Z');
    const prevCandleEnv = process.env.POLYKIT_ENABLE_CRYPTO_CANDLE_BOT;
    delete process.env.POLYKIT_ENABLE_CRYPTO_CANDLE_BOT;
    try {
      // 1. negrisk-structural-arb is removed from DEFAULT_ANCHOR_ACTIVE_ARMS (shadow-only)
      expect(DEFAULT_ANCHOR_ACTIVE_ARMS).not.toContain('negrisk-structural-arb');
      expect(resolveDaemonEntryMode('negrisk-structural-arb')).toBe('shadow');

      // 1b. NegRisk NO signal emits marketMidPrice = noMid (0.85, yesMid = 0.15);
      // pYes must normalize via (1 - noMid) - edge = 0.10, NOT 0.85 - 0.05 = 0.80, and hasPrimarySourceOracle=false.
      const fired: EntryCandidate[] = [];
      const marketsByCondition = new Map<string, TrackedMarket>([
        [
          '0xnegrisk-no',
          {
            conditionId: '0xnegrisk-no',
            question: 'Will Candidate X win?',
            description: 'Resolves YES if Candidate X wins.',
            theme: 'politics',
            yesTokenId: 'nr-y',
            noTokenId: 'nr-n',
            endDateIso: new Date(now + 48 * 3_600_000).toISOString(),
            yesBestBid: 0.14,
            yesBestAsk: 0.16,
            noBestBid: 0.84,
            noBestAsk: 0.86,
            yesMinAsk: 0.16,
            noMinAsk: 0.86,
            yesMinAskAt: now,
            noMinAskAt: now,
            lastMid: 0.15,
            midHistory: [],
            barrierSpec: null,
            volumeUsd: 50_000,
          },
        ],
      ]);
      await runDaemonAnchorScanners(
        store,
        marketsByCondition,
        new Map(),
        async (cand) => {
          fired.push(cand);
          return {
            entered: true,
            tradeId: 't-nr',
            mode: 'shadow',
            side: 'NO',
            sizeUsd: 10,
            effPrice: 0.85,
            netEdge: 0.05,
            slippageBps: 0,
            takerFeeRate: 0,
          };
        },
        {
          nowMs: now,
          deps: {
            weatherScanner: async () => ({ signals: [] }) as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof runDaemonAnchorScanners>[4]>['deps'] extends { weatherScanner?: infer F } ? (F extends (...a: never[]) => infer R ? R : never) : never>>,
            westernScanner: async () =>
              ({
                signals: [
                  {
                    conditionId: '0xnegrisk-no',
                    eventTitle: 'Election',
                    question: 'Will Candidate X win?',
                    recommendedSide: 'NO',
                    marketMidPrice: 0.85,
                    estimatedEdge: 0.05,
                    strategyArm: 'negrisk-structural-arb',
                    alphaSummary: 'NegRisk overround fade',
                  },
                ],
              }) as never,
            kalshiLoader: async () => [],
          },
        },
      );
      expect(fired).toHaveLength(1);
      expect(fired[0]!.pYes).toBeCloseTo(0.10, 4);
      expect(fired[0]!.hasPrimarySourceOracle).toBe(false);

      // 2. Book A records even when a pre-existing resting ambush triggers `existing_ambush_unchanged`
      placeMakerAmbush(store, {
        conditionId: '0xpreexist-sports',
        question: 'Lakers vs. Celtics',
        tokenId: 'sp-y',
        side: 'YES',
        limitPrice: 0.67,
        currentBestBid: 0.66,
        currentBestAsk: 0.68,
        sizeUsd: 1,
        estProbYes: 0.72,
        confidence: 0.74,
        strategyArm: 'sports-flb-passive-maker',
        theme: 'sports',
        thesis: '[SHADOW][RN1-FLB] pre-existing resting ambush',
        ttlMinutes: 90,
        nowMs: now - 60_000,
        bankrollUsd: 1000,
        mode: 'shadow',
      });
      const sportsBooks = async () =>
        new Map([
          ['sp-y', { bids: [{ price: '0.66', size: '500' }], asks: [{ price: '0.68', size: '500' }] }],
          ['sp-n', { bids: [{ price: '0.32', size: '500' }], asks: [{ price: '0.34', size: '500' }] }],
        ]);
      const unchanged = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xpreexist-sports',
          question: 'Lakers vs. Celtics',
          description: 'Resolves YES if the Los Angeles Lakers win the official NBA regular-season game according to nba.com box score.',
          endDateIso: new Date(now + 2 * 3_600_000).toISOString(),
          yesTokenId: 'sp-y',
          noTokenId: 'sp-n',
          pYes: 0.72,
          confidence: 0.74,
          strategyArm: 'sports-flb-passive-maker',
          thesis: '[RN1-FLB] pre-match YES fav',
          triggerSource: 'ws-sports-flb-maker',
          hasPrimarySourceOracle: false,
        },
        { now, batchBooksFetcher: sportsBooks, enableResearchMakers: true },
      );
      expect(unchanged.entered).toBe(false);
      if (!unchanged.entered) expect(unchanged.reason).toBe('existing_ambush_unchanged');
      const bookARows = store
        .list({ mode: 'shadow', limit: 50 })
        .filter((t) => t.market_id === '0xpreexist-sports' && t.strategy === 'sports-flb-taker-benchmark');
      expect(bookARows).toHaveLength(1);

      // 3. Bot 4 disabled by default & 4. pre-expiry CLV freeze preserves clv_bps inside expiry window
      const streamer = new PolyRealtimeStreamer({
        store,
        makerOnly: true,
        llmUrl: 'http://127.0.0.1:1/v1',
        llmModel: 'test',
      });
      const candleTm: TrackedMarket = {
        conditionId: '0xcandle-disabled',
        question: 'Bitcoin Up or Down - December 16, 12:00AM-12:05AM ET',
        description: 'Binance 5m candle.',
        theme: 'crypto',
        yesTokenId: 'cd-y',
        noTokenId: 'cd-n',
        endDateIso: new Date(now + 20_000).toISOString(), // 20s left -> inside 30s freeze window
        yesBestBid: 0.01,
        yesBestAsk: 0.02,
        noBestBid: 0.98,
        noBestAsk: 0.99,
        yesMinAsk: 0.02,
        noMinAsk: 0.99,
        yesMinAskAt: now,
        noMinAskAt: now,
        lastMid: 0.015,
        midHistory: [],
        barrierSpec: null,
        volumeUsd: 50_000,
      };
      store.record({
        id: 'paper-clv-freeze',
        marketId: '0xcandle-disabled',
        side: 'YES',
        sizeUsd: 1,
        entryPrice: 0.80,
        strategy: 'crypto-candle-favorite-maker',
        source: 'quant-daemon-maker',
        confidence: 0.72,
        estProb: 0.84,
        thesis: 'test clv freeze',
        theme: 'crypto',
        takerFee: 0,
        slippageBps: 0,
        mode: 'shadow',
        createdAt: now - 120_000,
      });
      const tradeRow = store.get('paper-clv-freeze')!;
      tradeRow.clv_bps = 150; // pre-expiry CLV captured earlier
      const internals = streamer as unknown as {
        openTrades: Map<string, typeof tradeRow>;
        onMarketTick: (tm: TrackedMarket, ts: number) => void;
      };
      internals.openTrades.set(tradeRow.id, tradeRow);
      internals.onMarketTick(candleTm, now);
      // Terminal 0.015 mid inside 30s pre-expiry freeze must NOT overwrite pre-expiry clv_bps=150
      expect(tradeRow.clv_bps).toBe(150);
      // Bot 4 disabled by default -> 0 resting ambushes placed
      expect(listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' }).filter((a) => a.condition_id === '0xcandle-disabled')).toHaveLength(0);
    } finally {
      if (prevCandleEnv !== undefined) process.env.POLYKIT_ENABLE_CRYPTO_CANDLE_BOT = prevCandleEnv;
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('allows standard Polymarket consensus-of-credible-reporting boilerplate for shadow sports-flb-passive-maker while keeping hard subjective & active vetoes, and hydrates recentClosedTrades on startup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-sports-uma-blotter-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T05:00:00Z');
    try {
      const books = async () =>
        new Map([
          ['sp-y', { bids: [{ price: '0.67', size: '500' }], asks: [{ price: '0.68', size: '500' }] }],
          ['sp-n', { bids: [{ price: '0.32', size: '500' }], asks: [{ price: '0.33', size: '500' }] }],
        ]);
      const boilerplateDesc =
        'This market resolves according to the official tournament scoreboard by 11:59 PM ET. Otherwise, this market will resolve based on a consensus of credible reporting.';

      // 1a. Shadow sports-flb-passive-maker clears benign Polymarket boilerplate and records Book A + Book B
      const okSports = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xsports-boilerplate',
          question: 'Counter-Strike: HOTU vs 9INE (BO3)',
          description: boilerplateDesc,
          endDateIso: new Date(now + 4 * 3_600_000).toISOString(),
          yesTokenId: 'sp-y',
          noTokenId: 'sp-n',
          pYes: 0.72,
          confidence: 0.74,
          strategyArm: 'sports-flb-passive-maker',
          thesis: '[RN1-FLB] pre-match YES fav',
          triggerSource: 'ws-sports-flb-maker',
          hasPrimarySourceOracle: false,
        },
        { now, batchBooksFetcher: books, enableResearchMakers: true },
      );
      expect(okSports.entered).toBe(true);
      expect(
        store
          .list({ mode: 'shadow', limit: 20 })
          .filter((t) => t.market_id === '0xsports-boilerplate' && t.strategy === 'sports-flb-taker-benchmark'),
      ).toHaveLength(1);

      // 1b. Hard subjective wording ("discretion") is STILL vetoed even for sports-flb-passive-maker
      const hardSubj = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xsports-discretion',
          question: 'Team A vs Team B',
          description:
            'Winner will be decided at the sole discretion of the tournament organizer if any dispute arises after the final whistle.',
          endDateIso: new Date(now + 4 * 3_600_000).toISOString(),
          yesTokenId: 'sp-y',
          noTokenId: 'sp-n',
          pYes: 0.72,
          confidence: 0.74,
          strategyArm: 'sports-flb-passive-maker',
          thesis: '[RN1-FLB] pre-match YES fav',
          triggerSource: 'ws-sports-flb-maker',
          hasPrimarySourceOracle: false,
        },
        { now, batchBooksFetcher: books, enableResearchMakers: true },
      );
      expect(hardSubj.entered).toBe(false);
      if (!hardSubj.entered) expect(hardSubj.reason).toContain('UMA HIGH veto');

      // 1c. Active anchor arm with same boilerplate is STILL vetoed strictly
      const activeBoilerplate = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xweather-boilerplate',
          question: 'Highest temperature in NYC?',
          description: boilerplateDesc,
          endDateIso: new Date(now + 4 * 3_600_000).toISOString(),
          yesTokenId: 'sp-y',
          noTokenId: 'sp-n',
          pYes: 0.78,
          confidence: 0.85,
          strategyArm: 'weather-metar',
          thesis: 'METAR test',
          triggerSource: 'anchor-weather-metar',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: books, enableResearchMakers: true },
      );
      expect(activeBoilerplate.entered).toBe(false);
      if (!activeBoilerplate.entered) expect(activeBoilerplate.reason).toContain('UMA HIGH veto');

      // 2. Startup loadCachesFromStore hydrates recentClosedTrades ordered by closed_at DESC even
      // when 16+ newer-created closed trades exist, so older newly-settled trades appear at index 0.
      store.record({
        id: 'paper-closed-hydrate',
        marketId: '0xclosed-mkt',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.60,
        strategy: 'weather-metar',
        source: 'binh-phap-maker',
        confidence: 0.8,
        estProb: 0.75,
        thesis: 'closed trade hydrate test',
        theme: 'weather',
        takerFee: 0,
        slippageBps: 0,
        mode: 'active',
        createdAt: now - 24 * 3_600_000, // older created_at
      });
      for (let i = 0; i < 16; i += 1) {
        const id = `paper-newer-closed-${i}`;
        store.record({
          id,
          marketId: `0xnewer-${i}`,
          side: 'YES',
          sizeUsd: 1,
          entryPrice: 0.75,
          strategy: 'crypto-candle-favorite-maker',
          source: 'quant-daemon-maker',
          confidence: 0.72,
          estProb: 0.80,
          thesis: 'newer closed shadow trade',
          theme: 'crypto',
          takerFee: 0,
          slippageBps: 0,
          mode: 'shadow',
          createdAt: now - (30 - i) * 60_000,
        });
        store.markResolved(id, {
          outcome: 'YES',
          exitPrice: 1,
          pnl: 0.33,
          resolvedAt: now - (25 - i) * 60_000,
          resolutionSource: 'clob-api',
        });
      }
      // Older trade resolves LATEST -> must appear at recentClosed[0]
      store.markResolved('paper-closed-hydrate', {
        outcome: 'YES',
        exitPrice: 1,
        pnl: 6.67,
        resolvedAt: now - 10_000,
        resolutionSource: 'clob-api',
      });

      const hbPath = path.join(tmpDir, 'quant-daemon.json');
      const streamer = new PolyRealtimeStreamer(store, {
        makerOnly: true,
        llmUrl: 'http://127.0.0.1:1/v1',
        llmModel: 'test',
        heartbeatFile: hbPath,
        silentLogs: true,
      });
      const internals = streamer as unknown as {
        loadCachesFromStore: (ts: number) => void;
        writeHeartbeat: (ts: number) => void;
      };
      internals.loadCachesFromStore(now);
      internals.writeHeartbeat(now);

      const blotter = JSON.parse(fs.readFileSync(path.join(tmpDir, 'poly-blotter.json'), 'utf8')) as {
        recentClosed: Array<{ id: string; outcome: string; pnlUsd: number }>;
      };
      expect(blotter.recentClosed.length).toBeGreaterThanOrEqual(1);
      expect(blotter.recentClosed[0]!.id).toBe('paper-closed-hydrate');
      expect(blotter.recentClosed[0]!.outcome).toBe('WIN');
      expect(blotter.recentClosed[0]!.pnlUsd).toBeGreaterThan(0);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
