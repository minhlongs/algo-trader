/**
 * Engine core for the PolyKit real-time streamer family: `parseBrainVerdict`,
 * the `PolyRealtimeStreamer` class (dual Polymarket CLOB + Binance WS tracking,
 * Qwen brain task queue, early-exit/re-audit execution, MTM flush, periodic
 * tournament maintenance, heartbeat) and the `runRealtimeWatchSensor` zero-LLM
 * watch-window entrypoint. Extracted verbatim from poly-realtime-streamer.ts
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER). The main module re-exports this
 * engine's public surface 100% unchanged.
 */
import WebSocket from 'ws';
import { calcTakerFee, classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import { logger } from '../../shared/utils/logger';
import {
  computeBestBid,
  inferMarketTheme,
  inspectMarketLive,
  type InspectMarketOptions,
} from './poly-desk-inspector';
import {
  computeCatalystScore,
  fetchLiquidBinaryMarkets,
  fetchMarketNewsHeadlines,
  type GammaBinaryMarket,
  type NewsHeadline,
} from './qwen-batch-runner';
import { resolveOpenPaperTrades } from './resolution-tracker';
import type { FairValueRow, PaperTradeRow, SqlitePaperStore } from './sqlite-paper-store';
import {
  DEFAULT_STRATEGY_ARMS,
  ensureTournamentStrategies,
  evaluateStrategyTournament,
  evolveStrategyArm,
  type StrategyLeaderboardEntry,
} from './strategy-tournament';
import { computeCryptoBarrierProbYes, parseCryptoBarrierSpec, round2, round4 } from './poly-realtime-streamer-quant';
import { EARLY_WARNING_CLV_BPS } from './poly-realtime-streamer-risk-guards';
import {
  BINANCE_WS_URL,
  fetchBinance1mSigma,
  fetchBatchClobBooks,
  fetchClobMarketMeta,
  parseWsPayload,
  POLY_WS_URL,
} from './poly-realtime-streamer-ws';
import { attemptLiveOrderbookEntry } from './poly-realtime-streamer-entry-gate';
import { readPolySessionHandoff } from './poly-realtime-streamer-handoff';
import type {
  BatchBooksFetcher,
  BrainTask,
  EntryCandidate,
  EntryOutcome,
  TrackedMarket,
} from './poly-realtime-streamer-types';
import type {
  BrainVerdict,
  PolyStreamerOptions,
  WatchAdverseAlert,
  WatchBotExecution,
  WatchCandidateBrief,
  WatchSensorOptions,
  WatchSensorReport,
  WatchTriggerEvent,
} from './poly-realtime-streamer-watch-types';

function parseBrainVerdict(raw: string): BrainVerdict | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s === -1 || e <= s) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(s, e + 1)) as Record<string, unknown>;
    const probability = Number(parsed['probability']);
    const confidence = Number(parsed['confidence']);
    if (!Number.isFinite(probability) || probability <= 0.01 || probability >= 0.99) return null;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
    const validArms = new Set(DEFAULT_STRATEGY_ARMS.map((a) => a.name));
    const rawArm = typeof parsed['strategyArm'] === 'string' ? parsed['strategyArm'].trim().toLowerCase() : '';
    const strategyArm = validArms.has(rawArm) ? rawArm : 'catalyst-news-lag';
    const reasoning =
      typeof parsed['reasoning'] === 'string' && parsed['reasoning'].trim()
        ? parsed['reasoning'].trim().slice(0, 260)
        : 'Real-time Qwen 4 calibration';
    return { probability, confidence, strategyArm, reasoning };
  } catch {
    return null;
  }
}

// ─── Main Continuous Multi-Bot Streamer ───────────────────────────────────────

export class PolyRealtimeStreamer {
  private readonly store: SqlitePaperStore;
  private readonly llmUrl: string;
  private readonly llmModel: string;
  private readonly maxMarkets: number;
  private readonly minEdge: number;
  private readonly minConfidence: number;
  private readonly fairTtlMs: number;
  private readonly bankrollUsd: number;
  private readonly maxOpenPositions: number;
  private readonly runDurationMs?: number;
  private readonly disableNews: boolean;
  private readonly disableBinanceWs: boolean;
  private readonly silentLogs: boolean;
  private readonly marketFetcher?: () => Promise<GammaBinaryMarket[]>;
  private readonly batchBooksFetcher?: BatchBooksFetcher;
  private readonly pendingAsyncOps = new Set<Promise<unknown>>();
  private onWatchEvent?: (ev: {
    trigger: WatchTriggerEvent;
    reason: string;
    conditionId?: string;
    execution?: WatchBotExecution;
    adverse?: WatchAdverseAlert;
  }) => void;

  private polyWs: WebSocket | null = null;
  private binanceWs: WebSocket | null = null;
  private stopped = false;

  private readonly marketsByCondition = new Map<string, TrackedMarket>();
  private readonly tokenToMarket = new Map<string, { conditionId: string; side: 'YES' | 'NO' }>();
  private readonly subscribedTokens = new Set<string>();
  private readonly fairValues = new Map<string, FairValueRow>();
  private readonly openTrades = new Map<string, PaperTradeRow>();
  private readonly inFlightEntries = new Set<string>();
  private readonly inFlightExits = new Set<string>();
  private readonly cooldownMap = new Map<string, { at: number; pYes: number }>();
  private readonly reauditCooldown = new Map<string, number>();
  private readonly shockCooldown = new Map<string, number>();
  private readonly seenHeadlines = new Map<string, Set<string>>();

  private readonly brainQueue: BrainTask[] = [];
  private readonly spotPrices: Record<'BTC' | 'ETH' | 'SOL', number> = { BTC: 0, ETH: 0, SOL: 0 };
  private readonly sigma1m: Record<'BTC' | 'ETH' | 'SOL', number> = {
    BTC: 0.0008,
    ETH: 0.001,
    SOL: 0.0014,
  };
  private lastBarrierSpotSweepAt = 0;
  private lastBarrierSpot: Record<'BTC' | 'ETH' | 'SOL', number> = { BTC: 0, ETH: 0, SOL: 0 };

  private wsMessagesCount = 0;
  private binanceTicksCount = 0;
  private sniperEntriesCount = 0;
  private barrierEntriesCount = 0;
  private qwenCalibrationsCount = 0;
  private earlyExitsCount = 0;

  private timers: ReturnType<typeof setInterval>[] = [];
  private reconnectPolyTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectBinanceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(store: SqlitePaperStore, opts: PolyStreamerOptions = {}) {
    this.store = store;
    this.llmUrl = (opts.llmUrl ?? 'http://127.0.0.1:8089/v1').replace(/\/+$/, '');
    this.llmModel = opts.llmModel ?? 'Qwen4-35B-A3B';
    this.maxMarkets = opts.maxMarkets ?? 60;
    this.minEdge = opts.minEdge ?? 0.05;
    this.minConfidence = opts.minConfidence ?? 0.62;
    this.fairTtlMs = (opts.fairTtlMin ?? 25) * 60_000;
    this.bankrollUsd = opts.bankrollUsd ?? 1000;
    this.maxOpenPositions = opts.maxOpenPositions ?? 20;
    this.runDurationMs = opts.runDurationMs;
    this.disableNews = opts.disableNews ?? false;
    this.disableBinanceWs = opts.disableBinanceWs ?? false;
    this.silentLogs = opts.silentLogs ?? false;
    this.marketFetcher = opts.marketFetcher;
    this.batchBooksFetcher = opts.batchBooksFetcher;
  }

  private logInfo(msg: string): void {
    if (!this.silentLogs) logger.info(msg);
  }

  private logWarn(msg: string, meta?: Record<string, unknown>): void {
    if (!this.silentLogs) logger.warn(msg, meta);
  }

  /** Track background tick-triggered async work so tests can await deterministically. */
  private trackAsync<T>(p: Promise<T>): void {
    this.pendingAsyncOps.add(p);
    void p.finally(() => {
      this.pendingAsyncOps.delete(p);
    });
  }

  async flushPendingOps(): Promise<void> {
    while (this.pendingAsyncOps.size > 0) {
      await Promise.allSettled(Array.from(this.pendingAsyncOps));
    }
  }

  /** Load fair values & open trades and register a market directly (used in tests or warmups). */
  registerTrackedMarket(m: GammaBinaryMarket, now = Date.now()): void {
    this.loadCachesFromStore(now);
    if (!m.yesTokenId || !m.noTokenId) return;
    const mid = round4((m.yesPrice + (m.bestAsk ?? m.yesPrice)) / 2);
    this.marketsByCondition.set(m.conditionId, {
      conditionId: m.conditionId,
      question: m.question,
      description: m.description,
      endDateIso: m.endDateIso,
      yesTokenId: m.yesTokenId,
      noTokenId: m.noTokenId,
      theme: inferMarketTheme(m.question, m.description),
      volume24hr: m.volume24hr,
      liquidity: m.liquidity,
      yesBestBid: m.bestBid ?? null,
      yesBestAsk: m.bestAsk ?? null,
      noBestBid: m.bestAsk !== null && m.bestAsk !== undefined ? round4(1 - m.bestAsk) : null,
      noBestAsk: m.bestBid !== null && m.bestBid !== undefined ? round4(1 - m.bestBid) : null,
      lastMid: mid,
      lastUpdateAt: now,
      midHistory: [{ ts: now, mid }],
      barrierSpec: parseCryptoBarrierSpec(m.question, m.description, m.endDateIso, now),
      headlines: m.headlines ?? [],
    });
    this.tokenToMarket.set(m.yesTokenId, { conditionId: m.conditionId, side: 'YES' });
    this.tokenToMarket.set(m.noTokenId, { conditionId: m.conditionId, side: 'NO' });
  }

  async start(): Promise<void> {
    const now = Date.now();
    ensureTournamentStrategies(this.store, now);
    this.loadCachesFromStore(now);

    this.logInfo(
      `[STREAM:INIT] Starting continuous PolyKit real-time multi-bot engine (llm=${this.llmUrl}, maxMarkets=${this.maxMarkets}, loadedFairValues=${this.fairValues.size}, openTrades=${this.openTrades.size})`,
    );

    await Promise.allSettled([
      this.refreshSigmaAndSpots(),
      this.refreshMarketUniverse(now),
    ]);

    this.connectPolymarketWs();
    if (!this.disableBinanceWs) {
      this.connectBinanceWs();
    }

    this.timers.push(setInterval(() => this.flushMtmSnapshot(), 15_000));
    this.timers.push(setInterval(() => this.logHeartbeat(), 30_000));
    if (!this.disableNews) {
      this.timers.push(
        setInterval(() => {
          void this.pollBreakingNewsDeltas();
        }, 45_000),
      );
    }
    this.timers.push(
      setInterval(() => {
        void this.periodicMaintenance();
      }, 60_000),
    );

    const stopPromise = new Promise<void>((resolve) => {
      const finish = () => {
        this.stop();
        resolve();
      };
      if (this.runDurationMs && this.runDurationMs > 0) {
        setTimeout(finish, this.runDurationMs);
      }
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });

    await Promise.race([this.runQwenBrainLoop(), stopPromise]);
    this.stop();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.reconnectPolyTimer) clearTimeout(this.reconnectPolyTimer);
    if (this.reconnectBinanceTimer) clearTimeout(this.reconnectBinanceTimer);
    this.flushMtmSnapshot();
    try {
      this.polyWs?.close();
    } catch {
      // ignore
    }
    try {
      this.binanceWs?.close();
    } catch {
      // ignore
    }
    this.logInfo('[STREAM:STOP] Real-time multi-bot streamer stopped gracefully');
  }

  // ─── Cache & Universe Sync ─────────────────────────────────────────────────

  private loadCachesFromStore(now = Date.now()): void {
    this.fairValues.clear();
    for (const fv of this.store.listFairValues({ activeOnly: true, nowMs: now, limit: 250 })) {
      this.fairValues.set(fv.condition_id, fv);
    }
    this.syncOpenTradesCache();
  }

  private syncOpenTradesCache(): void {
    this.openTrades.clear();
    for (const row of this.store.list({ status: 'open', mode: 'all', limit: 500 })) {
      this.openTrades.set(row.id, row);
    }
  }

  private async refreshSigmaAndSpots(): Promise<void> {
    const pairs: Array<['BTC' | 'ETH' | 'SOL', 'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT']> = [
      ['BTC', 'BTCUSDT'],
      ['ETH', 'ETHUSDT'],
      ['SOL', 'SOLUSDT'],
    ];
    await Promise.allSettled(
      pairs.map(async ([sym, pair]) => {
        try {
          this.sigma1m[sym] = await fetchBinance1mSigma(pair);
        } catch {
          // keep prior sigma fallback
        }
        if (this.spotPrices[sym] <= 0) {
          try {
            const resp = await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${pair}`, {
              signal: AbortSignal.timeout(5_000),
            });
            if (resp.ok) {
              const d = (await resp.json()) as { price?: string };
              const p = Number(d.price);
              if (Number.isFinite(p) && p > 0) this.spotPrices[sym] = p;
            }
          } catch {
            // ignore
          }
        }
      }),
    );
  }

  private async refreshMarketUniverse(now = Date.now()): Promise<void> {
    const gammaMarkets = this.marketFetcher
      ? await this.marketFetcher()
      : await fetchLiquidBinaryMarkets({
          minVolume24h: 8_000,
          minLiquidity: 4_000,
          maxSpread: 0.05,
          maxDaysToExpiry: 45,
          now,
        });

    const newTokens: string[] = [];
    const registerTracked = (m: GammaBinaryMarket, yesTok: string, noTok: string) => {
      const existing = this.marketsByCondition.get(m.conditionId);
      const mid = round4((m.yesPrice + (m.bestAsk ?? m.yesPrice)) / 2);
      const spec = parseCryptoBarrierSpec(m.question, m.description, m.endDateIso, now);
      if (existing) {
        existing.volume24hr = m.volume24hr;
        existing.liquidity = m.liquidity;
        existing.endDateIso = m.endDateIso;
        existing.barrierSpec = spec;
      } else {
        this.marketsByCondition.set(m.conditionId, {
          conditionId: m.conditionId,
          question: m.question,
          description: m.description,
          endDateIso: m.endDateIso,
          yesTokenId: yesTok,
          noTokenId: noTok,
          theme: inferMarketTheme(m.question, m.description),
          volume24hr: m.volume24hr,
          liquidity: m.liquidity,
          yesBestBid: m.bestBid ?? null,
          yesBestAsk: m.bestAsk ?? null,
          noBestBid: m.bestAsk !== null && m.bestAsk !== undefined ? round4(1 - m.bestAsk) : null,
          noBestAsk: m.bestBid !== null && m.bestBid !== undefined ? round4(1 - m.bestBid) : null,
          lastMid: mid,
          lastUpdateAt: now,
          midHistory: [{ ts: now, mid }],
          barrierSpec: spec,
          headlines: [],
        });
      }
      this.tokenToMarket.set(yesTok, { conditionId: m.conditionId, side: 'YES' });
      this.tokenToMarket.set(noTok, { conditionId: m.conditionId, side: 'NO' });
      if (!this.subscribedTokens.has(yesTok)) newTokens.push(yesTok);
      if (!this.subscribedTokens.has(noTok)) newTokens.push(noTok);
    };

    const sorted = [...gammaMarkets].sort((a, b) => b.volume24hr - a.volume24hr).slice(0, this.maxMarkets);
    for (const m of sorted) {
      if (m.yesTokenId && m.noTokenId) {
        registerTracked(m, m.yesTokenId, m.noTokenId);
      }
    }

    // Also ensure every open trade's market has live WS token mapping
    for (const t of this.openTrades.values()) {
      if (this.marketsByCondition.has(t.market_id)) continue;
      const meta = await fetchClobMarketMeta(t.market_id);
      if (!meta || !meta.tokens) continue;
      const yTok = meta.tokens.find((tok) => tok.outcome.trim().toLowerCase() === 'yes');
      const nTok = meta.tokens.find((tok) => tok.outcome.trim().toLowerCase() === 'no');
      if (!yTok || !nTok) continue;
      registerTracked(
        {
          conditionId: t.market_id,
          question: meta.question ?? t.market_id,
          description: meta.description ?? '',
          yesPrice: 0.5,
          noPrice: 0.5,
          volume24hr: 0,
          liquidity: 0,
          endDateIso: meta.end_date_iso ?? null,
          yesTokenId: yTok.token_id,
          noTokenId: nTok.token_id,
        },
        yTok.token_id,
        nTok.token_id,
      );
    }

    if (newTokens.length > 0) {
      this.subscribeTokens(newTokens);
    }

    // Enqueue uncalibrated or expired liquid markets at P3 so Qwen 4 constantly refreshes watchbook
    for (const tm of this.marketsByCondition.values()) {
      if (tm.barrierSpec || tm.volume24hr < 10_000) continue;
      const fv = this.fairValues.get(tm.conditionId);
      if (!fv || fv.expires_at <= now + 3 * 60_000) {
        this.enqueueBrainTask({ conditionId: tm.conditionId, priority: 3, reason: 'initial-or-ttl-refresh', queuedAt: now });
      }
    }

    this.logInfo(
      `[UNIVERSE] Synced trackedMarkets=${this.marketsByCondition.size}, tokens=${this.tokenToMarket.size}, barrierBots=${Array.from(this.marketsByCondition.values()).filter((m) => m.barrierSpec !== null).length}, brainQueue=${this.brainQueue.length}`,
    );
  }

  // ─── WebSockets (Polymarket CLOB + Binance Vision) ─────────────────────────

  private subscribeTokens(tokenIds: string[]): void {
    const clean = tokenIds.filter((t) => !this.subscribedTokens.has(t));
    if (clean.length === 0) return;
    for (const t of clean) this.subscribedTokens.add(t);

    if (this.polyWs?.readyState === WebSocket.OPEN) {
      for (let i = 0; i < clean.length; i += 50) {
        const chunk = clean.slice(i, i + 50);
        this.polyWs.send(JSON.stringify({ assets_ids: chunk, type: 'market' }));
      }
    }
  }

  private connectPolymarketWs(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(POLY_WS_URL);
      this.polyWs = ws;
      ws.on('open', () => {
        const allTokens = Array.from(this.subscribedTokens);
        this.logInfo(`[WS:POLY] Connected — subscribing ${allTokens.length} CLOB tokens in 50-token chunks`);
        for (let i = 0; i < allTokens.length; i += 50) {
          ws.send(JSON.stringify({ assets_ids: allTokens.slice(i, i + 50), type: 'market' }));
        }
      });
      ws.on('message', (raw) => {
        this.handlePolymarketMessage(raw.toString());
      });
      ws.on('error', (err) => {
        this.logWarn('[WS:POLY] Socket error', { err: err.message });
      });
      ws.on('close', (code) => {
        if (this.stopped) return;
        this.logWarn(`[WS:POLY] Disconnected (code=${code}) — reconnecting in 3s`);
        this.reconnectPolyTimer = setTimeout(() => this.connectPolymarketWs(), 3_000);
      });
    } catch (err) {
      this.logWarn('[WS:POLY] Connect exception — retrying in 5s', { err: (err as Error).message });
      this.reconnectPolyTimer = setTimeout(() => this.connectPolymarketWs(), 5_000);
    }
  }

  private connectBinanceWs(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(BINANCE_WS_URL);
      this.binanceWs = ws;
      ws.on('open', () => {
        this.logInfo('[WS:BINANCE] Connected to live BTC/ETH/SOL bookTicker stream');
      });
      ws.on('message', (raw) => {
        this.handleBinanceMessage(raw.toString());
      });
      ws.on('error', (err) => {
        this.logWarn('[WS:BINANCE] Socket error', { err: err.message });
      });
      ws.on('close', () => {
        if (this.stopped) return;
        this.logWarn('[WS:BINANCE] Disconnected — reconnecting in 3s');
        this.reconnectBinanceTimer = setTimeout(() => this.connectBinanceWs(), 3_000);
      });
    } catch {
      this.reconnectBinanceTimer = setTimeout(() => this.connectBinanceWs(), 5_000);
    }
  }

  /** Process one raw Polymarket CLOB WS frame (exposed for unit tests). */
  handlePolymarketMessage(raw: string, now = Date.now()): void {
    const updates = parseWsPayload(raw);
    if (updates.length === 0) return;
    this.wsMessagesCount += updates.length;

    const touchedConditions = new Set<string>();
    for (const u of updates) {
      const ref = this.tokenToMarket.get(u.assetId);
      if (!ref) continue;
      const tm = this.marketsByCondition.get(ref.conditionId);
      if (!tm) continue;

      let bid: number | null = null;
      let ask: number | null = null;
      if (u.kind === 'book') {
        bid = computeBestBid(u.bids);
        const sortedAsks = u.asks
          .map((a) => Number(a.price))
          .filter((p) => Number.isFinite(p) && p > 0 && p < 1)
          .sort((a, b) => a - b);
        ask = sortedAsks.length > 0 ? round4(sortedAsks[0]) : null;
      } else {
        bid = u.bestBid;
        ask = u.bestAsk;
        if (bid === null && ask === null && u.lastPrice !== null) {
          bid = round4(Math.max(0.01, u.lastPrice - 0.01));
          ask = round4(Math.min(0.99, u.lastPrice + 0.01));
        }
      }

      if (ref.side === 'YES') {
        if (bid !== null) tm.yesBestBid = bid;
        if (ask !== null) tm.yesBestAsk = ask;
      } else {
        if (bid !== null) tm.noBestBid = bid;
        if (ask !== null) tm.noBestAsk = ask;
      }

      const mid =
        tm.yesBestBid !== null && tm.yesBestAsk !== null
          ? round4((tm.yesBestBid + tm.yesBestAsk) / 2)
          : tm.yesBestAsk ?? tm.yesBestBid;
      if (mid !== null) {
        tm.lastMid = mid;
        tm.lastUpdateAt = now;
        tm.midHistory.push({ ts: now, mid });
        const cutoff = now - 5 * 60_000;
        while (tm.midHistory.length > 1 && tm.midHistory[0].ts < cutoff) {
          tm.midHistory.shift();
        }
      }
      touchedConditions.add(tm.conditionId);
    }

    for (const cid of touchedConditions) {
      const tm = this.marketsByCondition.get(cid);
      if (tm) this.onMarketTick(tm, now);
    }
  }

  private handleBinanceMessage(raw: string, now = Date.now()): void {
    try {
      const msg = JSON.parse(raw) as { data?: { s?: string; b?: string; a?: string } };
      const symRaw = msg.data?.s;
      const b = Number(msg.data?.b);
      const a = Number(msg.data?.a);
      if (!symRaw || !(b > 0) || !(a > 0)) return;
      const mid = round2((b + a) / 2);
      const key = symRaw === 'BTCUSDT' ? 'BTC' : symRaw === 'ETHUSDT' ? 'ETH' : symRaw === 'SOLUSDT' ? 'SOL' : null;
      if (!key) return;

      this.spotPrices[key] = mid;
      this.binanceTicksCount++;

      if (now - this.lastBarrierSpotSweepAt < 1_000) return;
      const prev = this.lastBarrierSpot[key];
      const pctMove = prev > 0 ? Math.abs(mid - prev) / prev : 1;
      if (pctMove < 0.0025) return;

      this.lastBarrierSpotSweepAt = now;
      this.lastBarrierSpot[key] = mid;

      for (const tm of this.marketsByCondition.values()) {
        if (tm.barrierSpec?.asset === key) {
          void this.evaluateBarrierBot(tm, now);
        }
      }
    } catch {
      // ignore malformed tick
    }
  }

  // ─── Real-Time Per-Tick Reaction Paths ─────────────────────────────────────

  private onMarketTick(tm: TrackedMarket, now: number): void {
    // 1. Live MTM/CLV & Instant Take-Profit Exit on Open Positions
    for (const trade of this.openTrades.values()) {
      if (trade.market_id !== tm.conditionId) continue;
      const rawBid = trade.side === 'YES' ? tm.yesBestBid : tm.noBestBid;
      const rawAsk = trade.side === 'YES' ? tm.yesBestAsk : tm.noBestAsk;
      if (rawBid === null) continue;

      const mid = rawAsk !== null ? (rawBid + rawAsk) / 2 : rawBid;
      const cat = classifyMarketCategory(`${tm.question} ${tm.theme}`);
      const feeRate = calcTakerFee(cat, rawBid);
      const liqPrice = round4(Math.max(0.001, rawBid * (1 - feeRate)));
      const shares = trade.size_usd / trade.entry_price;
      const mtmPnl = round2(shares * liqPrice - trade.size_usd);
      const clvBps = Math.round((mid - trade.entry_price) * 10_000);

      trade.mtm_price = liqPrice;
      trade.mtm_pnl = mtmPnl;
      trade.clv_bps = clvBps;
      trade.mtm_updated_at = now;

      const maxProfit = shares - trade.size_usd;
      const capturedRatio = maxProfit > 0 ? mtmPnl / maxProfit : 0;
      if (liqPrice >= 0.95 || (capturedRatio >= 0.78 && mtmPnl >= 7.5)) {
        this.trackAsync(
          this.executeVerifiedEarlyExit(trade, tm, liqPrice >= 0.95 ? 'auto-tp-95c' : 'ws-take-profit', now),
        );
      } else if (clvBps <= -1000) {
        // Hard stop-reaudit: position deeply adverse, P0 brain re-audit
        this.onWatchEvent?.({
          trigger: 'ADVERSE_OPEN_POSITION',
          reason: `open trade ${trade.id} clv=${clvBps}bps`,
          conditionId: tm.conditionId,
          adverse: {
            tradeId: trade.id,
            conditionId: tm.conditionId,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            entryPrice: trade.entry_price,
            liqPrice,
            mtmPnl,
            clvBps,
            question: tm.question,
          },
        });
        const lastAudit = this.reauditCooldown.get(trade.id) ?? 0;
        if (now - lastAudit > 10 * 60_000) {
          this.reauditCooldown.set(trade.id, now);
          this.enqueueBrainTask({
            conditionId: tm.conditionId,
            priority: 0,
            reason: `stop-reaudit clv=${clvBps}bps`,
            queuedAt: now,
            tradeId: trade.id,
          });
        }
      } else if (clvBps <= EARLY_WARNING_CLV_BPS) {
        // PM-05 early-warning: position moderately adverse (e.g. -500 bps on
        // a 0.65 entry ≈ 9.5% relative decline). Enqueue a P1 brain re-audit so
        // the Qwen brain evaluates thesis integrity before losses deepen to the
        // hard -1000 bps threshold. Uses a separate cooldown key to avoid
        // blocking the hard-stop re-audit when CLV crosses -1000 later.
        this.onWatchEvent?.({
          trigger: 'ADVERSE_OPEN_POSITION',
          reason: `early-warning trade ${trade.id} clv=${clvBps}bps`,
          conditionId: tm.conditionId,
          adverse: {
            tradeId: trade.id,
            conditionId: tm.conditionId,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            entryPrice: trade.entry_price,
            liqPrice,
            mtmPnl,
            clvBps,
            question: tm.question,
          },
        });
        const earlyKey = `${trade.id}:early`;
        const lastEarlyAudit = this.reauditCooldown.get(earlyKey) ?? 0;
        if (now - lastEarlyAudit > 10 * 60_000) {
          this.reauditCooldown.set(earlyKey, now);
          this.enqueueBrainTask({
            conditionId: tm.conditionId,
            priority: 1,
            reason: `early-warning-reaudit clv=${clvBps}bps`,
            queuedAt: now,
            tradeId: trade.id,
          });
        }
      }
    }

    // 2. Bot 1: Qwen Fair-Value WS Sniper (<500ms react when WS ask crosses fair prob)
    const fv = this.fairValues.get(tm.conditionId);
    if (fv && fv.expires_at > now && fv.confidence >= this.minConfidence) {
      const yGap = tm.yesBestAsk !== null ? fv.fair_prob_yes - tm.yesBestAsk : -1;
      const nGap = tm.noBestAsk !== null ? 1 - fv.fair_prob_yes - tm.noBestAsk : -1;
      if (Math.max(yGap, nGap) >= this.minEdge + 0.003) {
        this.trackAsync(
          this.fireEntryFromBot(
            {
              conditionId: tm.conditionId,
              question: tm.question,
              description: tm.description,
              endDateIso: tm.endDateIso,
              yesTokenId: tm.yesTokenId,
              noTokenId: tm.noTokenId,
              pYes: fv.fair_prob_yes,
              confidence: fv.confidence,
              strategyArm: fv.strategy_arm,
              thesis: fv.thesis,
              triggerSource: 'ws-fair-sniper',
            },
            now,
          ),
        );
      }
    }

    // 3. Bot 2: Crypto Spot/Vol Barrier Bot
    if (tm.barrierSpec) {
      this.trackAsync(this.evaluateBarrierBot(tm, now));
    }

    // 4. Bot 3: 5m WS Shock Detector -> P1 Qwen Calibration
    if (tm.midHistory.length >= 2 && tm.lastMid !== null) {
      const oldest = tm.midHistory[0];
      const delta = tm.lastMid - oldest.mid;
      const lastShock = this.shockCooldown.get(tm.conditionId) ?? 0;
      if (Math.abs(delta) >= 0.03 && now - lastShock > 3 * 60_000) {
        this.shockCooldown.set(tm.conditionId, now);
        const shockReason = `ws-price-shock ${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}c (${tm.question.slice(0, 48)})`;
        this.logInfo(
          `[WS:SHOCK] ${tm.conditionId.slice(0, 12)} mid ${(oldest.mid * 100).toFixed(1)}c -> ${(tm.lastMid * 100).toFixed(1)}c (${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}c in 5m) -> P1 Qwen`,
        );
        this.onWatchEvent?.({
          trigger: 'WS_PRICE_SHOCK',
          reason: shockReason,
          conditionId: tm.conditionId,
        });
        this.enqueueBrainTask({
          conditionId: tm.conditionId,
          priority: 1,
          reason: shockReason,
          queuedAt: now,
        });
      }
    }
  }

  private async evaluateBarrierBot(tm: TrackedMarket, now: number): Promise<void> {
    if (!tm.barrierSpec) return;
    const spot = this.spotPrices[tm.barrierSpec.asset];
    const sig = this.sigma1m[tm.barrierSpec.asset];
    if (!(spot > 0) || !(sig > 0)) return;

    const pYes = computeCryptoBarrierProbYes(tm.barrierSpec, spot, sig);
    if (pYes === null) {
      this.enqueueBrainTask({
        conditionId: tm.conditionId,
        priority: 1,
        reason: 'barrier-already-crossed-verify',
        queuedAt: now,
      });
      return;
    }

    const refMid = tm.lastMid ?? 0.5;
    const rawDiv = Math.abs(pYes - refMid);
    if (rawDiv > 0.28) {
      this.enqueueBrainTask({
        conditionId: tm.conditionId,
        priority: 1,
        reason: `barrier-anomaly-div=${(rawDiv * 100).toFixed(1)}%`,
        queuedAt: now,
      });
      return;
    }

    const yEdge = tm.yesBestAsk !== null ? pYes - tm.yesBestAsk : -1;
    const nEdge = tm.noBestAsk !== null ? 1 - pYes - tm.noBestAsk : -1;
    if (Math.max(yEdge, nEdge) < 0.065) return;

    await this.fireEntryFromBot(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes,
        confidence: 0.74,
        strategyArm: 'barrier-vol-quant',
        thesis: `${tm.barrierSpec.asset} spot=$${spot} sigma1m=${(sig * 100).toFixed(3)}% barrier=${tm.barrierSpec.strike} ${tm.barrierSpec.direction} (${tm.barrierSpec.hoursLeft.toFixed(1)}h left); risk: volatility regime jump`,
        triggerSource: 'ws-barrier-quant',
      },
      now,
    );
  }

  /** Serialized per-conditionId fill dispatcher so rapid WS ticks never race. */
  async fireEntryFromBot(candidate: EntryCandidate, now = Date.now()): Promise<EntryOutcome> {
    if (this.inFlightEntries.has(candidate.conditionId)) {
      return { entered: false, reason: 'entry already in flight' };
    }
    this.inFlightEntries.add(candidate.conditionId);
    try {
      const outcome = await attemptLiveOrderbookEntry(this.store, candidate, {
        now,
        minEdge: this.minEdge,
        minConfidence: this.minConfidence,
        bankrollUsd: this.bankrollUsd,
        maxOpenPositions: this.maxOpenPositions,
        cooldownMap: this.cooldownMap,
        batchBooksFetcher: this.batchBooksFetcher,
      });
      if (outcome.entered) {
        if (candidate.triggerSource === 'ws-fair-sniper') this.sniperEntriesCount++;
        if (candidate.triggerSource === 'ws-barrier-quant') this.barrierEntriesCount++;
        const recorded = this.store.get(outcome.tradeId);
        if (recorded) this.openTrades.set(recorded.id, recorded);
        this.logInfo(
          `[BOT:ENTRY] ${outcome.tradeId} (${outcome.mode}/${candidate.strategyArm} via ${candidate.triggerSource}) ${outcome.side} $${outcome.sizeUsd.toFixed(2)} @${outcome.effPrice.toFixed(4)} netEdge=+${(outcome.netEdge * 100).toFixed(2)}% slip=${outcome.slippageBps}bps | ${candidate.question.slice(0, 65)}`,
        );
        this.onWatchEvent?.({
          trigger: 'BOT_EXECUTION',
          reason: `${candidate.triggerSource} entered ${outcome.side} $${outcome.sizeUsd.toFixed(2)} @${outcome.effPrice.toFixed(4)}`,
          conditionId: candidate.conditionId,
          execution: {
            kind: 'ENTRY',
            tradeId: outcome.tradeId,
            mode: outcome.mode,
            strategy: candidate.strategyArm,
            side: outcome.side,
            price: outcome.effPrice,
            amountUsd: outcome.sizeUsd,
            question: candidate.question,
            trigger: candidate.triggerSource,
          },
        });
      }
      return outcome;
    } finally {
      this.inFlightEntries.delete(candidate.conditionId);
    }
  }

  private async executeVerifiedEarlyExit(
    trade: PaperTradeRow,
    tm: TrackedMarket,
    reason: string,
    now: number,
  ): Promise<void> {
    if (this.inFlightExits.has(trade.id)) return;
    this.inFlightExits.add(trade.id);
    try {
      const tokenId = trade.side === 'YES' ? tm.yesTokenId : tm.noTokenId;
      const books = await (this.batchBooksFetcher ? this.batchBooksFetcher([tokenId]) : fetchBatchClobBooks([tokenId]));
      const book = books.get(tokenId);
      const bestBid = computeBestBid(book?.bids ?? []);
      if (bestBid === null || bestBid <= 0) return;

      const cat = classifyMarketCategory(`${tm.question} ${tm.theme}`);
      const feeRate = calcTakerFee(cat, bestBid);
      const exitPrice = round4(Math.max(0.001, bestBid * (1 - feeRate)));
      const shares = trade.size_usd / trade.entry_price;
      const pnl = round2(shares * exitPrice - trade.size_usd);
      if (this.store.closeEarly(trade.id, { exitPrice, pnl, reason, closedAt: now })) {
        this.openTrades.delete(trade.id);
        this.earlyExitsCount++;
        const sign = pnl >= 0 ? '+' : '';
        this.logInfo(
          `[BOT:EXIT] ${trade.id} (${reason}) netBid=${exitPrice.toFixed(4)} pnl=${sign}$${pnl.toFixed(2)} | ${tm.question.slice(0, 60)}`,
        );
        this.onWatchEvent?.({
          trigger: 'BOT_EXECUTION',
          reason: `${reason} exited ${trade.id} pnl=${sign}$${pnl.toFixed(2)}`,
          conditionId: tm.conditionId,
          execution: {
            kind: 'EXIT',
            tradeId: trade.id,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            price: exitPrice,
            amountUsd: trade.size_usd,
            pnl,
            question: tm.question,
            trigger: reason,
          },
        });
      }
    } finally {
      this.inFlightExits.delete(trade.id);
    }
  }

  // ─── Continuous 1-Slot Qwen 4 Brain Loop & Timers ──────────────────────────

  private enqueueBrainTask(task: BrainTask): void {
    const existingIdx = this.brainQueue.findIndex(
      (t) => t.conditionId === task.conditionId && t.tradeId === task.tradeId,
    );
    if (existingIdx >= 0) {
      if (task.priority < this.brainQueue[existingIdx].priority) {
        this.brainQueue[existingIdx] = task;
      }
      return;
    }
    if (this.brainQueue.length >= 80 && task.priority >= 3) return;
    this.brainQueue.push(task);
    this.brainQueue.sort((a, b) => a.priority - b.priority || a.queuedAt - b.queuedAt);
  }

  private async runQwenBrainLoop(): Promise<void> {
    while (!this.stopped) {
      const task = this.brainQueue.shift();
      if (!task) {
        await new Promise((r) => setTimeout(r, 1_500));
        continue;
      }

      const tm = this.marketsByCondition.get(task.conditionId);
      if (!tm) continue;

      try {
        await this.calibrateWithQwenBrain(tm, task);
      } catch (err) {
        logger.warn('[QWEN:ERR] Brain task failed', {
          conditionId: task.conditionId,
          err: (err as Error).message,
        });
      }

      await new Promise((r) => setTimeout(r, 250));
    }
  }

  private async calibrateWithQwenBrain(tm: TrackedMarket, task: BrainTask): Promise<void> {
    const now = Date.now();
    const midApprox = tm.lastMid ?? 0.5;
    const [inspectRes, newsRes] = await Promise.allSettled([
      inspectMarketLive(tm.conditionId, { sizeUsd: 40 }),
      this.disableNews
        ? Promise.resolve([] as NewsHeadline[])
        : fetchMarketNewsHeadlines(
            {
              conditionId: tm.conditionId,
              question: tm.question,
              description: tm.description,
              yesPrice: midApprox,
              noPrice: 1 - midApprox,
              volume24hr: tm.volume24hr,
              liquidity: tm.liquidity,
              endDateIso: tm.endDateIso,
            },
            now,
          ),
    ]);
    const report = inspectRes.status === 'fulfilled' ? inspectRes.value : null;
    const headlines = newsRes.status === 'fulfilled' ? newsRes.value : tm.headlines;
    if (!report) return;
    tm.headlines = headlines;

    const board = evaluateStrategyTournament(this.store, { now });
    const armSummary = board
      .map((s) => `${s.name} [${s.status.toUpperCase()} kelly=${s.kellyMultiplier.toFixed(2)}x]: ${s.ruleDirective}`)
      .join('\n');

    const yAsk = report.yes.vwapPrice ?? report.yes.bestAsk;
    const nAsk = report.no.vwapPrice ?? report.no.bestAsk;
    const newsLines =
      headlines.length > 0
        ? headlines.slice(0, 4).map((h) => `- [${h.source}] ${h.title}`).join('\n')
        : '- none in last 3d';

    const spotContext =
      this.spotPrices.BTC > 0
        ? `Live crypto spots: BTC=$${this.spotPrices.BTC} ETH=$${this.spotPrices.ETH} SOL=$${this.spotPrices.SOL}`
        : '';

    const systemPrompt = [
      'You are the continuous real-time Polymarket calibration brain (Paper Mode).',
      'Think concisely (<350 words) and respond ONLY with valid JSON:',
      '{"probability": <float 0.02..0.98>, "confidence": <float 0.0..1.0>, "strategyArm": "<one of the 5 arm names>", "reasoning": "<catalyst + main risk in <=160 chars>"}',
      'Use strategyArm ONLY from: catalyst-news-lag, barrier-vol-quant, endgame-bond, overreaction-fade, macro-consensus-arb.',
    ].join('\n');

    const userPrompt = [
      `Trigger: ${task.reason} | Theme: ${report.theme} | Expiry: ${report.endDateIso ?? '?'} (${report.hoursToExpiry ?? '?'}h left)`,
      `Question: ${report.question}`,
      `YES book: bid=${report.yes.bestBid ?? '-'} ask=${yAsk ?? '-'} effPrice=$${report.yes.effectiveCostWithFee ?? '-'} (slip=${report.yes.slippageBps}bps)`,
      `NO  book: bid=${report.no.bestBid ?? '-'} ask=${nAsk ?? '-'} effPrice=$${report.no.effectiveCostWithFee ?? '-'} (slip=${report.no.slippageBps}bps)`,
      `UMA Risk: ${report.uma.riskLevel} ${report.uma.flags.map((f) => f.code).join(',') || 'NONE'}`,
      spotContext,
      `Recent news:\n${newsLines}`,
      `Rules: ${report.description.replace(/\s+/g, ' ').trim().slice(0, 550)}`,
      `5 Strategy Arms:\n${armSummary}`,
    ]
      .filter(Boolean)
      .join('\n');

    const verdict = await this.queryQwenJson(systemPrompt, userPrompt);
    if (!verdict) return;

    this.qwenCalibrationsCount++;
    const midNow = report.yes.bestBid !== null && report.yes.bestAsk !== null
      ? round4((report.yes.bestBid + report.yes.bestAsk) / 2)
      : tm.lastMid ?? 0.5;

    const fvRow: FairValueRow = {
      condition_id: tm.conditionId,
      question: tm.question,
      yes_token_id: tm.yesTokenId,
      no_token_id: tm.noTokenId,
      fair_prob_yes: verdict.probability,
      confidence: verdict.confidence,
      strategy_arm: verdict.strategyArm,
      theme: report.theme,
      thesis: verdict.reasoning,
      calibrated_mid: midNow,
      updated_at: now,
      expires_at: now + this.fairTtlMs,
    };
    this.store.upsertFairValue(fvRow);
    this.fairValues.set(tm.conditionId, fvRow);

    logger.info(
      `[QWEN:CAL] pYes=${verdict.probability.toFixed(3)} conf=${verdict.confidence.toFixed(2)} arm=${verdict.strategyArm} mktMid=${midNow.toFixed(3)} (${task.reason}) | ${tm.question.slice(0, 58)}`,
    );

    // P0 Stop Re-Audit on bleeding open position
    if (task.tradeId) {
      const openTrade = this.openTrades.get(task.tradeId);
      if (openTrade) {
        const pWin = openTrade.side === 'YES' ? verdict.probability : 1 - verdict.probability;
        const liveBid = openTrade.side === 'YES' ? report.yes.bestBid : report.no.bestBid;
        if (liveBid !== null && pWin < liveBid - 0.02) {
          await this.executeVerifiedEarlyExit(openTrade, tm, 'thesis-broken-reaudit', now);
          return;
        }
      }
    }

    // Attempt immediate L2 entry if live book clears edge right now
    await this.fireEntryFromBot(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes: verdict.probability,
        confidence: verdict.confidence,
        strategyArm: verdict.strategyArm,
        thesis: verdict.reasoning,
        triggerSource: `qwen-${task.reason.split(' ')[0]}`,
      },
      now,
    );
  }

  private async queryQwenJson(systemPrompt: string, userPrompt: string): Promise<BrainVerdict | null> {
    const endpoint = `${this.llmUrl}/chat/completions`;
    const runCall = async (extra: Record<string, unknown>) => {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.llmModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.15,
          ...extra,
        }),
        signal: AbortSignal.timeout(70_000),
      });
      if (!resp.ok) return null;
      const d = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return parseBrainVerdict(d.choices?.[0]?.message?.content ?? '');
    };

    try {
      const primary = await runCall({ max_tokens: 1536 });
      if (primary) return primary;
      return await runCall({
        max_tokens: 400,
        temperature: 0.1,
        chat_template_kwargs: { enable_thinking: false },
      });
    } catch {
      return null;
    }
  }

  private async pollBreakingNewsDeltas(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    const topSlice = Array.from(this.marketsByCondition.values())
      .sort((a, b) => b.volume24hr - a.volume24hr)
      .slice(0, 18);

    for (const tm of topSlice) {
      if (this.stopped) break;
      const headlines = await fetchMarketNewsHeadlines(
        {
          conditionId: tm.conditionId,
          question: tm.question,
          description: tm.description,
          yesPrice: tm.lastMid ?? 0.5,
          noPrice: 1 - (tm.lastMid ?? 0.5),
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          endDateIso: tm.endDateIso,
        },
        now,
      );
      if (headlines.length === 0) continue;

      let prevSeen = this.seenHeadlines.get(tm.conditionId);
      if (!prevSeen) {
        prevSeen = new Set(headlines.map((h) => h.title.toLowerCase()));
        this.seenHeadlines.set(tm.conditionId, prevSeen);
        tm.headlines = headlines;
        continue;
      }

      const fresh = headlines.filter((h) => !prevSeen!.has(h.title.toLowerCase()));
      if (fresh.length > 0) {
        for (const f of fresh) prevSeen.add(f.title.toLowerCase());
        tm.headlines = headlines;
        logger.info(`[NEWS:DELTA] ${fresh.length} new headline(s) for ${tm.question.slice(0, 50)} -> P2 Qwen`);
        this.enqueueBrainTask({
          conditionId: tm.conditionId,
          priority: 2,
          reason: `news-delta: ${fresh[0].title.slice(0, 40)}`,
          queuedAt: now,
        });
      }
    }
  }

  private flushMtmSnapshot(): void {
    const now = Date.now();
    for (const t of this.openTrades.values()) {
      if (t.mtm_price !== null && t.mtm_pnl !== null && t.clv_bps !== null) {
        this.store.updateTradeMtm(t.id, {
          mtmPrice: t.mtm_price,
          mtmPnl: t.mtm_pnl,
          clvBps: t.clv_bps,
          updatedAt: t.mtm_updated_at ?? now,
        });
      }
    }
  }

  private async periodicMaintenance(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    this.flushMtmSnapshot();
    const res = await resolveOpenPaperTrades(this.store, { now });
    if (res.resolved > 0) {
      logger.info(`[SETTLE] Resolved ${res.resolved} open position(s) via CLOB API`);
    }
    this.syncOpenTradesCache();
    const board = evaluateStrategyTournament(this.store, { now });
    await this.autoMutatePrunedArms(board, now);
    await this.refreshSigmaAndSpots();
    await this.refreshMarketUniverse(now);
  }

  private async autoMutatePrunedArms(board: StrategyLeaderboardEntry[], now: number): Promise<void> {
    for (const s of board) {
      const needsMutation =
        s.transition === 'PRUNED_NOW' ||
        (s.status === 'pruned' && s.generation === 1) ||
        (s.status === 'pruned' && s.shadowGenTrades >= 4 && (s.shadowGenAvgClvBps ?? 0) < 0);
      if (!needsMutation) continue;

      const sys = 'Tighten one numeric filter/threshold to fix the failing Polymarket strategy arm. Output JSON ONLY: {"hypothesis":"...","rule":"..."}';
      const usr = `Arm: ${s.name} gen=${s.generation}\nPrune reason: ${s.pruneReason ?? 'negative CLV'}\nCurrent rule: ${s.ruleDirective}`;
      try {
        const resp = await fetch(`${this.llmUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: this.llmModel,
            messages: [
              { role: 'system', content: sys },
              { role: 'user', content: usr },
            ],
            max_tokens: 350,
            temperature: 0.2,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!resp.ok) continue;
        const d = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const txt = (d.choices?.[0]?.message?.content ?? '').trim();
        const st = txt.indexOf('{');
        const en = txt.lastIndexOf('}');
        if (st === -1 || en <= st) continue;
        const parsed = JSON.parse(txt.slice(st, en + 1)) as { hypothesis?: string; rule?: string };
        if (
          typeof parsed.hypothesis === 'string' &&
          parsed.hypothesis.trim().length >= 10 &&
          typeof parsed.rule === 'string' &&
          parsed.rule.trim().length >= 15
        ) {
          const ev = evolveStrategyArm(this.store, {
            strategy: s.name,
            hypothesis: parsed.hypothesis,
            newRule: parsed.rule,
            now,
          });
          logger.info(`[EVOLVE] Mutated pruned arm ${ev.updated.name} -> gen=${ev.updated.generation}`);
        }
      } catch {
        // non-fatal; retry next maintenance cycle
      }
    }
  }

  private logHeartbeat(): void {
    const activeOpen = Array.from(this.openTrades.values()).filter((t) => (t.mode ?? 'active') === 'active');
    const mtmSum = activeOpen.reduce((acc, t) => acc + (t.mtm_pnl ?? 0), 0);
    const stats = this.store.stats();
    const spots = `BTC=$${this.spotPrices.BTC || '-'} ETH=$${this.spotPrices.ETH || '-'} SOL=$${this.spotPrices.SOL || '-'}`;
    logger.info(
      `[STREAM:HEARTBEAT] wsMsgs=${this.wsMessagesCount} binanceTicks=${this.binanceTicksCount} | markets=${this.marketsByCondition.size} fairValues=${this.fairValues.size} qwenQueue=${this.brainQueue.length} | entries(sniper=${this.sniperEntriesCount},barrier=${this.barrierEntriesCount},qwenCal=${this.qwenCalibrationsCount},exits=${this.earlyExitsCount}) | active=${activeOpen.length}/${this.maxOpenPositions} mtm=${mtmSum >= 0 ? '+' : ''}$${mtmSum.toFixed(2)} realized=${stats.totalPnl >= 0 ? '+' : ''}$${stats.totalPnl.toFixed(2)} | ${spots}`,
    );
  }

  /**
   * Run a zero-LLM event-blocking real-time WebSocket watch window.
   * Executes Bot 1 (`ws-fair-sniper`), Bot 2 (`barrier-vol-quant`), live MTM/CLV,
   * and `auto-tp-95c` exits immediately on incoming ticks without making any LLM HTTP call,
   * then returns a compact briefing when a market catalyst or alert warrants Qwen 4 reasoning.
   */
  async runWatchWindow(opts: WatchSensorOptions = {}): Promise<WatchSensorReport> {
    const startMs = Date.now();
    const now = opts.now ?? startMs;
    const timeoutMs = Math.max(500, (opts.timeoutSec ?? 45) * 1000);
    const warmupMs = opts.noWs ? 0 : Math.min(timeoutMs, opts.warmupMs ?? 3500);
    const topK = Math.max(1, Math.min(5, opts.topK ?? 2));
    const enableNews = opts.enableNews ?? true;
    const priorHandoff = readPolySessionHandoff(opts.handoffPath, now);
    const activeSkipMap = priorHandoff.skipMarkets;
    const isMarketActionableCandidate = (
      tm: TrackedMarket,
      curNow: number,
      saturated: Set<string>,
      hasPrunedArm: boolean,
    ): boolean => {
      if (this.store.hasOpenTradeForMarket(tm.conditionId)) return false;
      const skip = activeSkipMap[tm.conditionId];
      if (skip && skip.expiresAt > curNow) return false;
      const fv = this.fairValues.get(tm.conditionId);
      if (fv && fv.expires_at > curNow + 180_000) return false;
      if (saturated.has(tm.theme) && !hasPrunedArm) return false;
      return true;
    };

    ensureTournamentStrategies(this.store, now);
    this.loadCachesFromStore(now);

    const executions: WatchBotExecution[] = [];
    const adverseByTrade = new Map<string, WatchAdverseAlert>();
    const shockedConditions = new Set<string>();
    let resolvedTrigger: WatchTriggerEvent = 'WATCH_TIMEOUT';
    let resolvedReason = `watch window elapsed (${Math.round(timeoutMs / 1000)}s)`;
    const triggeredConditionIds: string[] = [];

    const [resOutcome] = await Promise.all([
      resolveOpenPaperTrades(this.store, { now, fetcher: opts.resolutionFetcher }),
      opts.noWs ? Promise.resolve() : this.refreshSigmaAndSpots(),
      this.refreshMarketUniverse(now),
    ]);
    this.loadCachesFromStore(now);

    if (!opts.noWs) {
      this.connectPolymarketWs();
      this.connectBinanceWs();
    }

    const pushCond = (cid?: string) => {
      if (cid && !triggeredConditionIds.includes(cid)) {
        triggeredConditionIds.push(cid);
      }
    };

    const scoreTrackedCatalyst = (tm: TrackedMarket): number => {
      const mid = tm.lastMid ?? 0.5;
      return computeCatalystScore({
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        yesPrice: mid,
        noPrice: 1 - mid,
        volume24hr: tm.volume24hr,
        liquidity: tm.liquidity,
        endDateIso: tm.endDateIso,
        bestBid: tm.yesBestBid,
        bestAsk: tm.yesBestAsk,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        headlines: tm.headlines,
      });
    };

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (trigger: WatchTriggerEvent, reason: string) => {
        if (done) return;
        done = true;
        resolvedTrigger = trigger;
        resolvedReason = reason;
        clearTimeout(timeoutTimer);
        clearTimeout(warmupTimer);
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
        resolve();
      };
      const onSig = () => finish('WATCH_TIMEOUT', 'signal received');

      this.onWatchEvent = (ev) => {
        if (ev.execution) {
          executions.push(ev.execution);
          pushCond(ev.conditionId);
          if (Date.now() - startMs >= Math.min(1200, warmupMs)) {
            finish('BOT_EXECUTION', ev.reason);
          }
          return;
        }
        if (ev.adverse) {
          adverseByTrade.set(ev.adverse.tradeId, ev.adverse);
          pushCond(ev.conditionId);
          if (Date.now() - startMs >= warmupMs) {
            finish('ADVERSE_OPEN_POSITION', ev.reason);
          }
          return;
        }
        if (ev.trigger === 'WS_PRICE_SHOCK') {
          if (ev.conditionId) shockedConditions.add(ev.conditionId);
          pushCond(ev.conditionId);
          if (Date.now() - startMs >= warmupMs) {
            finish('WS_PRICE_SHOCK', ev.reason);
          }
        }
      };

      const checkPostWarmup = () => {
        if (executions.length > 0) {
          finish('BOT_EXECUTION', `${executions.length} WS bot execution(s)`);
          return;
        }
        if (adverseByTrade.size > 0) {
          const firstAdv = Array.from(adverseByTrade.values())[0];
          finish('ADVERSE_OPEN_POSITION', `open trade ${firstAdv.tradeId} clv=${firstAdv.clvBps}bps`);
          return;
        }
        if (shockedConditions.size > 0) {
          finish('WS_PRICE_SHOCK', `${shockedConditions.size} market WS move >= 3c`);
          return;
        }
        const curNow = opts.now ?? Date.now();
        const scorecardNow = this.store.scorecard(curNow, 2);
        const saturated = new Set(scorecardNow.saturatedThemes);
        const hasPruned = evaluateStrategyTournament(this.store, { now: curNow }).some(
          (s) => s.status === 'pruned',
        );
        const uncalibrated = Array.from(this.marketsByCondition.values())
          .filter((tm) => {
            if (tm.barrierSpec || tm.volume24hr < 10_000) return false;
            return isMarketActionableCandidate(tm, curNow, saturated, hasPruned);
          })
          .sort((a, b) => scoreTrackedCatalyst(b) - scoreTrackedCatalyst(a));

        if (uncalibrated.length > 0) {
          pushCond(uncalibrated[0].conditionId);
          finish(
            'UNCALIBRATED_OR_NEWS_CATALYST',
            `${uncalibrated.length} uncalibrated uncapped catalyst market(s) ready`,
          );
        }
      };

      const timeoutTimer = setTimeout(() => {
        finish('WATCH_TIMEOUT', `watch window elapsed (${Math.round(timeoutMs / 1000)}s)`);
      }, timeoutMs);
      const warmupTimer = setTimeout(checkPostWarmup, warmupMs);
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);
    });

    this.onWatchEvent = undefined;
    await this.flushPendingOps();
    this.flushMtmSnapshot();
    this.stop();

    const finishNow = opts.now ?? Date.now();
    const scorecard = this.store.scorecard(finishNow, 2);
    const leaderboard = evaluateStrategyTournament(this.store, { now: finishNow });

    // Surface any adverse open position already sitting in store even without a fresh WS tick
    for (const trade of this.openTrades.values()) {
      if ((trade.clv_bps ?? 0) <= -1000 && !adverseByTrade.has(trade.id)) {
        const tm = this.marketsByCondition.get(trade.market_id);
        adverseByTrade.set(trade.id, {
          tradeId: trade.id,
          conditionId: trade.market_id,
          mode: trade.mode === 'shadow' ? 'shadow' : 'active',
          strategy: trade.strategy,
          side: trade.side,
          entryPrice: trade.entry_price,
          liqPrice: trade.mtm_price,
          mtmPnl: trade.mtm_pnl,
          clvBps: trade.clv_bps,
          question: tm?.question ?? trade.market_id,
        });
      }
    }

    const saturatedSet = new Set(scorecard.saturatedThemes);
    const hasPrunedArm = leaderboard.some((s) => s.status === 'pruned');
    const triggeredSet = new Set(triggeredConditionIds);
    const poolMarkets = Array.from(this.marketsByCondition.values()).filter((tm) => {
      if (triggeredSet.has(tm.conditionId)) return true;
      return isMarketActionableCandidate(tm, finishNow, saturatedSet, hasPrunedArm);
    });
    const candidatePool =
      poolMarkets.length > 0
        ? poolMarkets
        : Array.from(this.marketsByCondition.values()).filter(
            (tm) => !this.store.hasOpenTradeForMarket(tm.conditionId),
          );

    const rankedMarkets = candidatePool.sort((a, b) => {
      const aTrig = triggeredConditionIds.indexOf(a.conditionId);
      const bTrig = triggeredConditionIds.indexOf(b.conditionId);
      if (aTrig >= 0 && bTrig < 0) return -1;
      if (bTrig >= 0 && aTrig < 0) return 1;
      if (aTrig >= 0 && bTrig >= 0) return aTrig - bTrig;

      const aUncal = !this.fairValues.has(a.conditionId) ? 1 : 0;
      const bUncal = !this.fairValues.has(b.conditionId) ? 1 : 0;
      const aUncap = !saturatedSet.has(a.theme) ? 1 : 0;
      const bUncap = !saturatedSet.has(b.theme) ? 1 : 0;
      if (aUncap !== bUncap) return bUncap - aUncap;
      if (aUncal !== bUncal) return bUncal - aUncal;
      return scoreTrackedCatalyst(b) - scoreTrackedCatalyst(a);
    });

    // Reserve at most 1 capped-theme candidate when a PRUNED arm needs shadow validation
    const picked: TrackedMarket[] = [];
    let cappedPicked = 0;
    for (const tm of rankedMarkets) {
      if (picked.length >= topK) break;
      const isTrig = triggeredSet.has(tm.conditionId);
      if (!isTrig && saturatedSet.has(tm.theme)) {
        if (!hasPrunedArm || cappedPicked >= 1) continue;
        cappedPicked++;
      }
      picked.push(tm);
    }
    const selected = picked.length > 0 ? picked : rankedMarkets.slice(0, topK);
    const inspectMarket = opts.inspectFn ?? ((cid: string, iOpts?: InspectMarketOptions) => inspectMarketLive(cid, iOpts));
    const fetchNews =
      opts.newsFetcher ??
      ((gm: GammaBinaryMarket, t: number) => fetchMarketNewsHeadlines(gm, t));

    const focusResults = await Promise.allSettled(
      selected.map(async (tm): Promise<WatchCandidateBrief> => {
        const midApprox = tm.lastMid ?? 0.5;
        const gm: GammaBinaryMarket = {
          conditionId: tm.conditionId,
          question: tm.question,
          description: tm.description,
          yesPrice: midApprox,
          noPrice: 1 - midApprox,
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          endDateIso: tm.endDateIso,
          bestBid: tm.yesBestBid,
          bestAsk: tm.yesBestAsk,
          yesTokenId: tm.yesTokenId,
          noTokenId: tm.noTokenId,
        };
        const [insp, headlines] = await Promise.all([
          inspectMarket(tm.conditionId, { sizeUsd: 35, now: finishNow }),
          enableNews ? fetchNews(gm, finishNow) : Promise.resolve([] as NewsHeadline[]),
        ]);
        const fv = this.fairValues.get(tm.conditionId);
        const reasonTag = shockedConditions.has(tm.conditionId)
          ? 'ws-shock'
          : !fv
            ? 'uncalibrated'
            : fv.expires_at <= finishNow + 180_000
              ? 'ttl-expiring'
              : 'refresh';
        return {
          conditionId: tm.conditionId,
          question: insp.question || tm.question,
          theme: insp.theme || tm.theme,
          triggerReason: reasonTag,
          catalystScore: Number(scoreTrackedCatalyst(tm).toFixed(2)),
          endDateIso: insp.endDateIso ?? tm.endDateIso,
          hoursToExpiry: insp.hoursToExpiry,
          wsYesBid: tm.yesBestBid,
          wsYesAsk: tm.yesBestAsk,
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          fairProbYes: fv?.fair_prob_yes ?? null,
          fairTtlMin: fv ? Math.max(0, Math.round((fv.expires_at - finishNow) / 60_000)) : null,
          umaRiskLevel: insp.uma.riskLevel,
          umaFlags: insp.uma.flags.map((f) => f.code),
          yes: insp.yes,
          no: insp.no,
          headlines: headlines.slice(0, 3),
          rulesSnippet: (insp.description || tm.description).replace(/\s+/g, ' ').trim().slice(0, 420),
        };
      }),
    );

    const focusMarkets: WatchCandidateBrief[] = [];
    for (const r of focusResults) {
      if (r.status === 'fulfilled') focusMarkets.push(r.value);
    }

    return {
      timestamp: new Date(finishNow).toISOString(),
      trigger: resolvedTrigger,
      triggerReason: resolvedReason,
      elapsedMs: Math.max(0, Date.now() - startMs),
      wsMessages: this.wsMessagesCount,
      binanceTicks: this.binanceTicksCount,
      trackedMarkets: this.marketsByCondition.size,
      spotPrices: { ...this.spotPrices },
      resolution: resOutcome,
      scorecard,
      leaderboard,
      executions,
      adverseAlerts: Array.from(adverseByTrade.values()),
      focusMarkets,
    };
  }
}

/**
 * Run a zero-LLM event-blocking WebSocket sensor session for interactive Claude Code CLI.
 */
export async function runRealtimeWatchSensor(
  store: SqlitePaperStore,
  opts: WatchSensorOptions = {},
): Promise<WatchSensorReport> {
  const streamer = new PolyRealtimeStreamer(store, {
    maxMarkets: opts.maxMarkets ?? 80,
    minEdge: opts.minEdge ?? 0.05,
    minConfidence: opts.minConfidence ?? 0.6,
    bankrollUsd: opts.bankrollUsd ?? 1000,
    maxOpenPositions: opts.maxOpenPositions ?? 20,
    disableNews: opts.enableNews === false,
    disableBinanceWs: opts.noWs === true,
    silentLogs: true,
    marketFetcher: opts.marketFetcher,
    batchBooksFetcher: opts.batchBooksFetcher,
  });
  return streamer.runWatchWindow(opts);
}
