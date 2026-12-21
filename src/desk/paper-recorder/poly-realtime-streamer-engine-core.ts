/**
 * Core state + lifecycle skeleton of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds every shared field,
 * the constructor, logging/async-tracking helpers, graceful stop, token
 * subscription, brain-queue insertion, MTM flush and heartbeat. Domain
 * behaviour lives in the linear mixin chain:
 * StreamerCore -> Universe -> Execution -> Tick -> Ws -> Brain -> Maintenance
 * -> Watch -> Lifecycle, which the final `PolyRealtimeStreamer` class extends
 * verbatim.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import WebSocket from 'ws';
import { logger } from '../../shared/utils/logger';
import type { FairValueRow, PaperTradeRow, SqlitePaperStore } from './sqlite-paper-store';
import type { GammaBinaryMarket } from './qwen-batch-runner';
import { DEFAULT_POLY_HANDOFF_PATH, readPolySessionHandoff } from './poly-realtime-streamer-handoff';
import { createEmptyExternalVolMap, type ExternalVolByAsset } from './poly-barrier-external-vol';
import { resolveStarvationMode } from './poly-realtime-streamer-starvation';
import type { BatchBooksFetcher, BrainTask, TrackedMarket } from './poly-realtime-streamer-types';
import type {
  PolySessionHandoff,
  PolyStreamerOptions,
  WatchAdverseAlert,
  WatchBotExecution,
  WatchTriggerEvent,
} from './poly-realtime-streamer-watch-types';

export function resolveStreamerRuntimeVersion(
  opts: {
    explicitVersion?: string;
    env?: NodeJS.ProcessEnv;
    entryScriptPath?: string;
    cwd?: string;
  } = {},
): string {
  const env = opts.env ?? process.env;
  const explicit = opts.explicitVersion?.trim();
  if (explicit) return explicit;
  const envVer = env.QUANTKIT_VERSION?.trim();
  if (envVer) return envVer;
  const cwd = opts.cwd ?? process.cwd();
  const entryScript = opts.entryScriptPath ?? process.argv[1];
  const versionCandidates: string[] = [path.resolve(cwd, 'VERSION')];
  if (entryScript) {
    const entryDir = path.dirname(path.resolve(entryScript));
    versionCandidates.push(
      path.resolve(entryDir, '..', '..', 'VERSION'),
      path.resolve(entryDir, '..', 'VERSION'),
      path.resolve(entryDir, 'VERSION'),
    );
  }
  try {
    for (const verPath of versionCandidates) {
      if (fs.existsSync(verPath)) {
        const v = fs.readFileSync(verPath, 'utf8').trim();
        if (v) return v;
      }
    }
    const pkgPath = path.resolve(cwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
    }
  } catch {
    // Non-fatal version lookup
  }
  return 'dev';
}

export class StreamerCore {
  protected readonly store: SqlitePaperStore;
  protected readonly llmUrl: string;
  protected readonly llmModel: string;
  protected readonly maxMarkets: number;
  protected readonly minEdge: number;
  protected readonly minConfidence: number;
  protected readonly fairTtlMs: number;
  protected readonly bankrollUsd: number;
  protected readonly maxOpenPositions: number;
  protected readonly runDurationMs?: number;
  protected readonly disableNews: boolean;
  protected readonly disableBinanceWs: boolean;
  protected readonly silentLogs: boolean;
  protected readonly marketFetcher?: () => Promise<GammaBinaryMarket[]>;
  protected readonly batchBooksFetcher?: BatchBooksFetcher;
  /** PM-LIVE-LINTER (wave 90): handoff file backing starvation detection in the live loop. */
  protected handoffPath: string;
  protected readonly llmApiKey: string;
  protected readonly makerOnly: boolean;
  protected readonly disableMtmStopLoss: boolean;
  protected readonly activeAnchorArms?: readonly string[];
  protected readonly heartbeatFile?: string;
  protected readonly pauseFile?: string;
  protected readonly devilReviewer?: PolyStreamerOptions['devilReviewer'];
  protected readonly shardIndex: number;
  protected readonly shardTotal: number;
  protected readonly binanceWatchdogMs: number;
  protected readonly pendingAsyncOps = new Set<Promise<unknown>>();
  protected onWatchEvent?: (ev: {
    trigger: WatchTriggerEvent;
    reason: string;
    conditionId?: string;
    execution?: WatchBotExecution;
    adverse?: WatchAdverseAlert;
  }) => void;

  protected polyWs: WebSocket | null = null;
  protected binanceWs: WebSocket | null = null;
  protected stopped = false;

  protected readonly marketsByCondition = new Map<string, TrackedMarket>();
  protected readonly tokenToMarket = new Map<string, { conditionId: string; side: 'YES' | 'NO' }>();
  protected readonly subscribedTokens = new Set<string>();
  protected readonly fairValues = new Map<string, FairValueRow>();
  protected readonly openTrades = new Map<string, PaperTradeRow>();
  protected readonly recentClosedTrades: Array<{
    id: string;
    market: string;
    side: string;
    sizeUsd: number;
    entryPrice: number;
    pnlUsd: number;
    outcome: 'WIN' | 'LOSS' | 'FLAT';
    closedAtMs: number;
    mode: string;
  }> = [];
  protected readonly inFlightEntries = new Set<string>();
  protected readonly inFlightExits = new Set<string>();
  protected readonly cooldownMap = new Map<string, { at: number; pYes: number }>();
  protected readonly reauditCooldown = new Map<string, number>();
  protected readonly shockCooldown = new Map<string, number>();
  protected readonly reaVetoLogCooldown = new Map<string, number>();
  protected readonly barrierBrainCooldown = new Map<string, number>();
  protected readonly externalFairByCondition = new Map<string, { fairYes: number; updatedAt: number; source: string }>();
  protected lastAnchorScanAt = 0;
  protected weatherSameDayActive = false;
  protected lastExternalVolFetchAt = 0;
  protected barrierExternalVol: ExternalVolByAsset = createEmptyExternalVolMap(0);
  protected lastWalCheckpointAt = 0;
  protected readonly seenHeadlines = new Map<string, Set<string>>();

  protected readonly brainQueue: BrainTask[] = [];
  protected readonly spotPrices: Record<'BTC' | 'ETH' | 'SOL', number> = { BTC: 0, ETH: 0, SOL: 0 };
  protected readonly sigma1m: Record<'BTC' | 'ETH' | 'SOL', number> = {
    BTC: 0.0008,
    ETH: 0.001,
    SOL: 0.0014,
  };
  protected lastBarrierSpotSweepAt = 0;
  protected lastBarrierSpot: Record<'BTC' | 'ETH' | 'SOL', number> = { BTC: 0, ETH: 0, SOL: 0 };

  protected wsMessagesCount = 0;
  protected binanceTicksCount = 0;
  protected lastBinanceTickAt = 0;
  protected binanceStale = false;
  protected sniperEntriesCount = 0;
  protected barrierEntriesCount = 0;
  protected qwenCalibrationsCount = 0;
  protected earlyExitsCount = 0;

  protected timers: ReturnType<typeof setInterval>[] = [];
  protected polyPingTimer: ReturnType<typeof setInterval> | null = null;
  protected reconnectPolyTimer: ReturnType<typeof setTimeout> | null = null;
  protected reconnectBinanceTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedStoreStats: { totalPnl: number; resolvedCount: number; fetchedAtMs: number } = {
    totalPnl: 0,
    resolvedCount: 0,
    fetchedAtMs: 0,
  };
  private readonly runtimeVersion: string;

  constructor(store: SqlitePaperStore, opts: PolyStreamerOptions = {}) {
    this.store = store;
    this.runtimeVersion = resolveStreamerRuntimeVersion({ explicitVersion: opts.runtimeVersion });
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
    this.handoffPath = opts.handoffPath ?? DEFAULT_POLY_HANDOFF_PATH;
    this.llmApiKey = String(opts.llmApiKey ?? '').trim();
    this.makerOnly = opts.makerOnly === true;
    this.disableMtmStopLoss = opts.disableMtmStopLoss === true;
    this.activeAnchorArms = opts.activeAnchorArms;
    this.heartbeatFile = opts.heartbeatFile;
    this.pauseFile = opts.pauseFile;
    this.devilReviewer = opts.devilReviewer;
    const rawShardTotal = opts.shardTotal ?? Number(process.env.POLYKIT_SHARD_TOTAL ?? '1');
    const rawShardIndex = opts.shardIndex ?? Number(process.env.POLYKIT_SHARD_INDEX ?? '0');
    const validTotal = Number.isInteger(rawShardTotal) && rawShardTotal >= 1 ? rawShardTotal : 1;
    const validIndex =
      Number.isInteger(rawShardIndex) && rawShardIndex >= 0 && rawShardIndex < validTotal ? rawShardIndex : 0;
    this.shardTotal = validTotal;
    this.shardIndex = validIndex;
    const rawWatchdog = opts.binanceWatchdogMs ?? 30_000;
    this.binanceWatchdogMs = Number.isFinite(rawWatchdog) && rawWatchdog >= 1_000 ? rawWatchdog : 30_000;
  }

  /** Fail-closed guard: true when Binance spot stream is disconnected or silent past watchdog threshold. */
  public isBinanceSpotStale(now = Date.now()): boolean {
    if (this.disableBinanceWs) return false;
    if (this.binanceStale) return true;
    return this.lastBinanceTickAt > 0 && now - this.lastBinanceTickAt > this.binanceWatchdogMs;
  }

  /** Overridden in StreamerWs to force-terminate and reconnect a frozen Binance socket. */
  protected triggerBinanceReconnect(): void {
    // Subclass hook
  }

  /** Watchdog invoked every heartbeat cycle to catch silent Binance WS freezes. */
  public checkBinanceWatchdog(now = Date.now()): boolean {
    if (this.disableBinanceWs || this.stopped) return false;
    if (this.lastBinanceTickAt <= 0) return false;
    const ageMs = now - this.lastBinanceTickAt;
    if (ageMs <= this.binanceWatchdogMs) return false;
    this.binanceStale = true;
    this.logWarn(
      `[WS:BINANCE] Watchdog stale (${Math.round(ageMs / 1000)}s > ${Math.round(this.binanceWatchdogMs / 1000)}s) — forcing terminate & reconnect`,
    );
    this.triggerBinanceReconnect();
    return true;
  }

  protected isPaused(): boolean {
    try {
      return Boolean(this.pauseFile && fs.existsSync(this.pauseFile));
    } catch {
      return false;
    }
  }

  protected llmHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.llmApiKey) headers.Authorization = `Bearer ${this.llmApiKey}`;
    if (this.makerOnly) {
      headers['X-Kit-Id'] = 'polykit';
      headers['X-Kit-Priority'] = 'p0';
    }
    return headers;
  }

  protected recordClosedBlotterTrade(trade: PaperTradeRow, pnlUsd: number, closedAtMs: number, marketLabel?: string): void {
    const safePnl = Number.isFinite(pnlUsd) ? Number(pnlUsd.toFixed(4)) : 0;
    const outcome: 'WIN' | 'LOSS' | 'FLAT' = safePnl > 0.0001 ? 'WIN' : safePnl < -0.0001 ? 'LOSS' : 'FLAT';
    const existingIdx = this.recentClosedTrades.findIndex((t) => t.id === trade.id);
    if (existingIdx >= 0) this.recentClosedTrades.splice(existingIdx, 1);
    this.recentClosedTrades.unshift({
      id: trade.id,
      market: String(marketLabel || trade.market_id || trade.id).slice(0, 48),
      side: String(trade.side || 'YES'),
      sizeUsd: Number(trade.size_usd ?? 0),
      entryPrice: Number(trade.entry_price ?? 0),
      pnlUsd: safePnl,
      outcome,
      closedAtMs,
      mode: trade.mode === 'shadow' ? 'shadow' : 'active',
    });
    if (this.recentClosedTrades.length > 20) this.recentClosedTrades.length = 20;
  }

  /**
   * Hydrate `recentClosedTrades` from SQLite `paper_trades_v3` ordered by `COALESCE(closed_at, created_at) DESC`
   * and merge with existing in-memory entries (preserving human-readable market titles when a market rotated out)
   * so `poly-blotter.json` never drops newly settled older positions or renders empty after a restart.
   */
  protected hydrateRecentClosedBlotter(limit = 15): void {
    try {
      const cappedLimit = Math.min(20, Math.max(1, limit));
      const closedRows: PaperTradeRow[] =
        typeof this.store.getDb === 'function'
          ? (this.store
              .getDb()
              .prepare(
                "SELECT * FROM paper_trades_v3 WHERE status = 'closed' ORDER BY COALESCE(closed_at, created_at) DESC, id DESC LIMIT ?",
              )
              .all(cappedLimit) as unknown as PaperTradeRow[])
          : this.store.list({ status: 'closed', mode: 'all', limit: cappedLimit });
      if (!Array.isArray(closedRows) || closedRows.length === 0) return;

      const byId = new Map<string, (typeof this.recentClosedTrades)[number]>();
      for (const existing of this.recentClosedTrades) {
        byId.set(existing.id, existing);
      }
      for (const row of closedRows) {
        const pnl = Number.isFinite(row.pnl) ? Number((row.pnl as number).toFixed(4)) : 0;
        const outcome: 'WIN' | 'LOSS' | 'FLAT' = pnl > 0.0001 ? 'WIN' : pnl < -0.0001 ? 'LOSS' : 'FLAT';
        const tracked = this.marketsByCondition.get(row.market_id);
        const prev = byId.get(row.id);
        const market = String(
          tracked?.question ||
            (prev && prev.market !== row.market_id && prev.market !== row.id ? prev.market : '') ||
            row.market_id ||
            row.id,
        ).slice(0, 48);
        byId.set(row.id, {
          id: row.id,
          market,
          side: String(row.side || 'YES'),
          sizeUsd: Number(row.size_usd ?? 0),
          entryPrice: Number(row.entry_price ?? 0),
          pnlUsd: pnl,
          outcome,
          closedAtMs: Number(row.closed_at ?? row.created_at ?? 0),
          mode: row.mode === 'shadow' ? 'shadow' : 'active',
        });
      }
      const merged = Array.from(byId.values()).sort((a, b) => b.closedAtMs - a.closedAtMs).slice(0, 20);
      this.recentClosedTrades.length = 0;
      this.recentClosedTrades.push(...merged);
    } catch {
      // Non-fatal: minimal test stubs or transient DB read errors must not block startup
    }
  }

  protected writeHeartbeat(now = Date.now()): void {
    if (!this.heartbeatFile) return;
    try {
      const dir = path.dirname(this.heartbeatFile);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

      // Refresh cached SQLite summary at most every 10s so 1Hz heartbeat stays near-zero overhead
      if (now - this.cachedStoreStats.fetchedAtMs >= 10_000) {
        try {
          const st = this.store.stats();
          this.cachedStoreStats = {
            totalPnl: Number.isFinite(st.totalPnl) ? st.totalPnl : 0,
            resolvedCount: Number.isFinite(st.closed) ? st.closed : 0,
            fetchedAtMs: now,
          };
        } catch {
          // Keep last-good cached stats on transient read error
        }
      }

      // Compute open MTM (split by active vs shadow) and top-50 blotter snapshot once for both heartbeat & blotter JSON
      let activeOpenMtmRaw = 0;
      let shadowOpenMtmRaw = 0;
      let activeOpenTrades = 0;
      let shadowOpenTrades = 0;
      const openList = Array.from(this.openTrades.values()).map((tr) => {
        const mtm = tr.mtm_pnl !== null && tr.mtm_pnl !== undefined && Number.isFinite(Number(tr.mtm_pnl)) ? Number(tr.mtm_pnl) : 0;
        const isShadow = tr.mode === 'shadow';
        if (isShadow) {
          shadowOpenMtmRaw += mtm;
          shadowOpenTrades += 1;
        } else {
          activeOpenMtmRaw += mtm;
          activeOpenTrades += 1;
        }
        const tm = this.marketsByCondition.get(tr.market_id);
        return {
          id: tr.id,
          market: String(tm?.question || tr.market_id || tr.id).slice(0, 48),
          side: String(tr.side || 'YES'),
          sizeUsd: Number(tr.size_usd ?? 0),
          entryPrice: Number(tr.entry_price ?? 0),
          markPrice: tr.mtm_price !== null && tr.mtm_price !== undefined && Number.isFinite(Number(tr.mtm_price)) ? Number(tr.mtm_price) : null,
          mtmUsd: Number(mtm.toFixed(4)),
          createdAtMs: Number(tr.created_at ?? now),
          mode: isShadow ? 'shadow' : 'active',
        };
      });
      openList.sort(
        (a, b) =>
          (a.mode === 'active' ? 0 : 1) - (b.mode === 'active' ? 0 : 1) ||
          Math.abs(b.mtmUsd) - Math.abs(a.mtmUsd) ||
          b.createdAtMs - a.createdAtMs,
      );

      const bankrollUsd = Number(this.bankrollUsd.toFixed(2));
      const realizedPnlUsd = Number(this.cachedStoreStats.totalPnl.toFixed(2));
      const activeOpenMtmUsd = Number(activeOpenMtmRaw.toFixed(2));
      const shadowOpenMtmUsd = Number(shadowOpenMtmRaw.toFixed(2));
      // Keep `openMtmUsd` equal to active-only MTM so HUD readers show true active MTM without shadow inflation
      const openMtmUsd = activeOpenMtmUsd;
      const equityUsd = Number((bankrollUsd + realizedPnlUsd + activeOpenMtmUsd).toFixed(2));

      const payload = {
        pid: process.pid,
        updatedAt: new Date(now).toISOString(),
        updatedAtMs: now,
        runtimeVersion: this.runtimeVersion,
        mode: this.makerOnly ? 'maker-only-daemon' : 'streamer',
        paused: this.isPaused(),
        disableMtmStopLoss: this.disableMtmStopLoss,
        llmUrl: this.llmUrl,
        llmModel: this.llmModel,
        trackedMarkets: this.marketsByCondition.size,
        openTrades: this.openTrades.size,
        activeOpenTrades,
        shadowOpenTrades,
        bankrollUsd,
        realizedPnlUsd,
        openMtmUsd,
        activeOpenMtmUsd,
        shadowOpenMtmUsd,
        equityUsd,
        resolvedN: this.cachedStoreStats.resolvedCount,
        wsMessages: this.wsMessagesCount,
        binanceTicks: this.binanceTicksCount,
        qwenCalibrations: this.qwenCalibrationsCount,
        sniperEntries: this.sniperEntriesCount,
        subscribedTokensCount: this.subscribedTokens.size,
        rssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      };
      const tmp = `${this.heartbeatFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, this.heartbeatFile);

      const blotterFile = path.join(dir, 'poly-blotter.json');
      const blotterTmp = `${blotterFile}.${process.pid}.tmp`;
      const blotterPayload = {
        updatedAtMs: now,
        openCount: this.openTrades.size,
        activeOpenTrades,
        shadowOpenTrades,
        openTotalMtmUsd: Number(activeOpenMtmRaw.toFixed(4)),
        activeOpenMtmUsd: Number(activeOpenMtmRaw.toFixed(4)),
        shadowOpenMtmUsd: Number(shadowOpenMtmRaw.toFixed(4)),
        openTrades: openList.slice(0, 50),
        recentClosed: this.recentClosedTrades.slice(0, 20),
      };
      fs.writeFileSync(blotterTmp, `${JSON.stringify(blotterPayload)}\n`, 'utf8');
      fs.renameSync(blotterTmp, blotterFile);
    } catch {
      // Non-fatal heartbeat write
    }
  }

  /** PM-LIVE-LINTER (wave 90): read the cross-session handoff defensively. */
  protected readHandoff(now: number): PolySessionHandoff {
    return readPolySessionHandoff(this.handoffPath, now);
  }

  /**
   * PM-LIVE-LINTER (wave 90): starvation-mode resolution for the live loop.
   * True once the handoff streak crosses the L4_ZERO_STREAK threshold, which
   * relaxes discovery/calibration floors for daily-resolving markets only.
   */
  protected resolveStarvation(now: number): boolean {
    return resolveStarvationMode(this.readHandoff(now).consecutiveZeroTradeTurns);
  }

  protected logInfo(msg: string): void {
    if (!this.silentLogs) logger.info(msg);
  }

  protected logWarn(msg: string, meta?: Record<string, unknown>): void {
    if (!this.silentLogs) logger.warn(msg, meta);
  }

  /** Track background tick-triggered async work so tests can await deterministically. */
  protected trackAsync<T>(p: Promise<T>): void {
    this.pendingAsyncOps.add(p);
    // D3 fix: then(cleanup, cleanup) instead of finally() — `void p.finally(...)`
    // leaks a REJECTED derived promise for every rejected tracked op (unhandled
    // rejection -> process crash under Node's default). The derived promise here
    // always fulfills and `p` gets handlers attached immediately.
    const cleanup = (): void => {
      this.pendingAsyncOps.delete(p);
    };
    void p.then(cleanup, cleanup);
  }

  async flushPendingOps(): Promise<void> {
    while (this.pendingAsyncOps.size > 0) {
      await Promise.allSettled(Array.from(this.pendingAsyncOps));
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.polyPingTimer) {
      clearInterval(this.polyPingTimer);
      this.polyPingTimer = null;
    }
    if (this.reconnectPolyTimer) clearTimeout(this.reconnectPolyTimer);
    if (this.reconnectBinanceTimer) clearTimeout(this.reconnectBinanceTimer);
    // D2 follow-up (review MEDIUM): the flush must never abort shutdown — a
    // SQLITE_BUSY / I/O error during the snapshot still has to leave the
    // sockets closed and the stop idempotent.
    try {
      this.flushMtmSnapshot();
    } catch (err) {
      this.logWarn('[STREAM:STOP] MTM flush failed during shutdown', { err: (err as Error).message });
    }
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

  protected subscribeTokens(tokenIds: string[]): void {
    const clean = tokenIds.filter((t) => !this.subscribedTokens.has(t));
    if (clean.length === 0) return;
    for (const t of clean) this.subscribedTokens.add(t);

    if (this.polyWs?.readyState === WebSocket.OPEN) {
      for (let i = 0; i < clean.length; i += 50) {
        const chunk = clean.slice(i, i + 50);
        this.polyWs.send(JSON.stringify({ assets_ids: chunk, type: 'market', operation: 'subscribe' }));
      }
    }
  }

  protected unsubscribeTokens(tokenIds: string[]): void {
    const clean = tokenIds.filter((t) => this.subscribedTokens.has(t));
    if (clean.length === 0) return;
    for (const t of clean) this.subscribedTokens.delete(t);
    if (this.polyWs?.readyState === WebSocket.OPEN) {
      for (let i = 0; i < clean.length; i += 50) {
        const chunk = clean.slice(i, i + 50);
        this.polyWs.send(JSON.stringify({ assets_ids: chunk, type: 'market', operation: 'unsubscribe' }));
      }
      this.logInfo(`[WS:POLY] Unsubscribed ${clean.length} evicted tokens (remaining=${this.subscribedTokens.size})`);
    }
  }

  protected enqueueBrainTask(task: BrainTask): void {
    const existingIdx = this.brainQueue.findIndex(
      (t) => t.conditionId === task.conditionId && t.tradeId === task.tradeId,
    );
    if (existingIdx >= 0) {
      if (task.priority < this.brainQueue[existingIdx].priority) {
        this.brainQueue[existingIdx] = task;
        // D1 fix: re-sort after the in-place replace — the brain loop consumes
        // head-first via shift(), so a more-urgent task that replaced a
        // lower-priority entry deeper in the queue must bubble back to the head
        // instead of sitting behind less urgent work (priority inversion).
        this.brainQueue.sort((a, b) => a.priority - b.priority || a.queuedAt - b.queuedAt);
      }
      return;
    }
    if (this.brainQueue.length >= 80 && task.priority >= 3) return;
    this.brainQueue.push(task);
    this.brainQueue.sort((a, b) => a.priority - b.priority || a.queuedAt - b.queuedAt);
  }

  protected flushMtmSnapshot(): void {
    const now = Date.now();
    for (const t of this.openTrades.values()) {
      // D2 fix: fail-closed finiteness guard — SQLite REAL binds accept
      // Infinity and persist garbage silently, so a non-finite MTM row is
      // skipped entirely (all-or-nothing: never a partial write). This also
      // keeps stop() throw-free: the flush runs before the sockets close.
      if (
        t.mtm_price !== null &&
        t.mtm_pnl !== null &&
        t.clv_bps !== null &&
        Number.isFinite(t.mtm_price) &&
        Number.isFinite(t.mtm_pnl) &&
        Number.isFinite(t.clv_bps)
      ) {
        this.store.updateTradeMtm(t.id, {
          mtmPrice: t.mtm_price,
          mtmPnl: t.mtm_pnl,
          clvBps: t.clv_bps,
          updatedAt: t.mtm_updated_at !== null && Number.isFinite(t.mtm_updated_at) ? t.mtm_updated_at : now,
        });
      }
    }
  }

  protected logHeartbeat(): void {
    this.checkBinanceWatchdog();
    const activeOpen = Array.from(this.openTrades.values()).filter((t) => (t.mode ?? 'active') === 'active');
    const mtmSum = activeOpen.reduce((acc, t) => acc + (t.mtm_pnl ?? 0), 0);
    const stats = this.store.stats();
    const spots = `BTC=$${this.spotPrices.BTC || '-'} ETH=$${this.spotPrices.ETH || '-'} SOL=$${this.spotPrices.SOL || '-'}${this.binanceStale ? ' [STALE]' : ''}`;
    const shardTag = this.shardTotal > 1 ? ` shard=${this.shardIndex}/${this.shardTotal}` : '';
    logger.info(
      `[STREAM:HEARTBEAT] wsMsgs=${this.wsMessagesCount} binanceTicks=${this.binanceTicksCount}${shardTag} | markets=${this.marketsByCondition.size} fairValues=${this.fairValues.size} qwenQueue=${this.brainQueue.length} | entries(sniper=${this.sniperEntriesCount},barrier=${this.barrierEntriesCount},qwenCal=${this.qwenCalibrationsCount},exits=${this.earlyExitsCount}) | active=${activeOpen.length}/${this.maxOpenPositions} mtm=${mtmSum >= 0 ? '+' : ''}$${mtmSum.toFixed(2)} realized=${stats.totalPnl >= 0 ? '+' : ''}$${stats.totalPnl.toFixed(2)} | ${spots}`,
    );
  }
}