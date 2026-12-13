/**
 * Invariant / property suite for the CORE state + lifecycle skeleton of the
 * PolyKit real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN).
 *
 * StreamerCore is the shared base of the whole mixin chain (Core -> Universe ->
 * Execution -> Tick -> Ws -> Brain -> Maintenance -> Watch -> Lifecycle). Its
 * implicit contracts:
 *   I1-I2   constructor option normalization (llmUrl trailing-slash strip,
 *           fairTtlMs = fairTtlMin * 60_000, documented defaults)
 *   I3-I4   subscribeTokens: set-dedup, <=50-token chunks, send only when the
 *           socket is OPEN (the set is the resubscribe source of truth on
 *           reconnect — poly-realtime-streamer-engine-ws.ts replays it on 'open')
 *   I5-I8   enqueueBrainTask: (conditionId, tradeId) dedup, replace only when
 *           STRICTLY more urgent, queue ALWAYS sorted by (priority, queuedAt)
 *           because the brain loop consumes head-first via shift(), and the
 *           >=80 capacity drop for priority-3 tasks
 *   I9-I12  stop(): idempotent, clears timers, flushes MTM BEFORE closing the
 *           socket, and NEVER throws (a NaN MTM row must not leak the socket)
 *   I13-I15 flushMtmSnapshot: all-or-nothing per trade, non-finite fields are
 *           skipped fail-closed (node:sqlite silently stores NaN as NULL and
 *           persists Infinity verbatim — garbage either way), updatedAt falls
 *           back to now
 *   I16-I17 trackAsync/flushPendingOps: drains to empty, rejects do not break
 *           the flush, ops added mid-flush are drained too
 *   I18     logHeartbeat: never throws on empty state; shadow-mode trades are
 *           excluded from the active count
 *
 * D1 (regression, I7): the replace-in-place path used to skip the re-sort, so a
 * priority-0 stop-reaudit task replacing a priority-2 entry stayed behind the
 * priority-1 tasks — the brain loop shift()s head-first and the urgent exit
 * was delayed behind less urgent work.
 * D2 (regression, I12/I14): flushMtmSnapshot used to bind raw mtm fields, so a
 * NaN row silently corrupted to NULL and an Infinity row persisted verbatim
 * (node:sqlite accepts both). stop() additionally wrapped the flush in
 * try/catch so a SQLITE_BUSY / I/O error can no longer abort shutdown before
 * polyWs.close() (fail-open socket leak).
 * D3 (regression, I16): trackAsync used `void p.finally(...)`, leaking a
 * rejected derived promise for every rejected tracked op — an unhandled
 * rejection that crashes the process under Node's default.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import WebSocket from 'ws';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { StreamerCore } from '../poly-realtime-streamer-engine-core';
import type { BrainTask } from '../poly-realtime-streamer-types';
import type { PaperTradeRow } from '../sqlite-paper-store-types';

// Capture heartbeat/log output (the store + core both import the named logger).
const { loggerInfo } = vi.hoisted(() => ({ loggerInfo: vi.fn() }));
vi.mock('../../../shared/utils/logger', () => ({
  // debug/error stubs future-proof the mock against any new logging in the
  // store/core construction path (review LOW).
  logger: { info: loggerInfo, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

const t0 = Date.UTC(2026, 11, 14, 8, 0, 0);

/** Internal-shape accessor for the protected StreamerCore fields under test. */
type CoreInternals = {
  llmUrl: string;
  llmModel: string;
  maxMarkets: number;
  minEdge: number;
  minConfidence: number;
  fairTtlMs: number;
  bankrollUsd: number;
  maxOpenPositions: number;
  handoffPath: string;
  pendingAsyncOps: Set<Promise<unknown>>;
  polyWs: { readyState: number; send: (data: string) => void; close: () => void } | null;
  stopped: boolean;
  subscribedTokens: Set<string>;
  openTrades: Map<string, PaperTradeRow>;
  brainQueue: BrainTask[];
  timers: ReturnType<typeof setInterval>[];
  reconnectPolyTimer: ReturnType<typeof setTimeout> | null;
  reconnectBinanceTimer: ReturnType<typeof setTimeout> | null;
  subscribeTokens(tokenIds: string[]): void;
  enqueueBrainTask(task: BrainTask): void;
  flushMtmSnapshot(): void;
  trackAsync<T>(p: Promise<T>): void;
  flushPendingOps(): Promise<void>;
  logHeartbeat(): void;
};

const mkTrade = (overrides: Partial<PaperTradeRow> = {}): PaperTradeRow =>
  ({
    id: 'trade-1',
    market_id: 'cond-1',
    condition_id: 'cond-1',
    side: 'YES',
    strategy: 'momentum',
    size_usd: 40,
    entry_price: 0.5,
    ...overrides,
  }) as unknown as PaperTradeRow;

describe('StreamerCore invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-core-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const mkCore = (opts = {}): { core: StreamerCore; s: CoreInternals } => {
    const core = new StreamerCore(store, { silentLogs: true, ...opts });
    return { core, s: core as unknown as CoreInternals };
  };

  // ── I1-I2: constructor option normalization ──
  describe('constructor normalization', () => {
    it('I1: strips trailing slashes from llmUrl and applies the default', () => {
      const { s } = mkCore({ llmUrl: 'http://127.0.0.1:8089/v1///' });
      expect(s.llmUrl).toBe('http://127.0.0.1:8089/v1');
      const { s: s2 } = mkCore();
      expect(s2.llmUrl).toBe('http://127.0.0.1:8089/v1');
      expect(s2.llmModel).toBe('Qwen4-35B-A3B');
    });

    it('I2: fairTtlMs = fairTtlMin * 60_000 and documented defaults hold', () => {
      const { s } = mkCore({ fairTtlMin: 10 });
      expect(s.fairTtlMs).toBe(600_000);
      const { s: d } = mkCore();
      expect(d.fairTtlMs).toBe(25 * 60_000);
      expect(d.maxMarkets).toBe(60);
      expect(d.minEdge).toBe(0.05);
      expect(d.minConfidence).toBe(0.62);
      expect(d.bankrollUsd).toBe(1000);
      expect(d.maxOpenPositions).toBe(20);
      expect(d.handoffPath).toBeTruthy();
    });
  });

  // ── I3-I4: subscribeTokens dedup / chunking / OPEN-gate ──
  describe('subscribeTokens', () => {
    it('I3: dedupes tokens — the set never holds duplicates across calls', () => {
      const { s } = mkCore();
      s.subscribeTokens(['tok-a', 'tok-a', 'tok-b']);
      s.subscribeTokens(['tok-b', 'tok-c']);
      expect(Array.from(s.subscribedTokens).sort()).toEqual(['tok-a', 'tok-b', 'tok-c']);
    });

    it('I4: sends <=50-token chunks only when the socket is OPEN; otherwise marks subscribed for reconnect replay', () => {
      const { s } = mkCore();
      const send = vi.fn();
      // Socket CLOSED (readyState 2): tokens are marked but nothing is sent —
      // ws.ts replays subscribedTokens on 'open', so the set is the source of truth.
      s.polyWs = { readyState: WebSocket.CLOSED, send, close: vi.fn() };
      const tokens = Array.from({ length: 120 }, (_, i) => `tok-${i}`);
      s.subscribeTokens(tokens);
      expect(send).not.toHaveBeenCalled();
      expect(s.subscribedTokens.size).toBe(120);

      // Socket OPEN: re-subscribing the same tokens sends nothing (dedup)...
      send.mockClear();
      s.polyWs = { readyState: WebSocket.OPEN, send, close: vi.fn() };
      s.subscribeTokens(tokens);
      expect(send).not.toHaveBeenCalled();
      // ...while 60 NEW tokens go out in 2 chunks of <=50.
      const fresh = Array.from({ length: 60 }, (_, i) => `fresh-${i}`);
      s.subscribeTokens(fresh);
      expect(send).toHaveBeenCalledTimes(2);
      for (const call of send.mock.calls) {
        const payload = JSON.parse(call[0] as string) as { assets_ids: string[]; type: string };
        expect(payload.type).toBe('market');
        expect(payload.assets_ids.length).toBeLessThanOrEqual(50);
        expect(payload.assets_ids.length).toBeGreaterThan(0);
      }
      expect(s.subscribedTokens.size).toBe(180);
    });
  });

  // ── I5-I8: enqueueBrainTask dedup / urgency / sorted / capacity ──
  describe('enqueueBrainTask', () => {
    const task = (conditionId: string, priority: 0 | 1 | 2 | 3, queuedAt: number, tradeId?: string): BrainTask => ({
      conditionId,
      priority,
      reason: 'test',
      queuedAt,
      tradeId,
    });

    it('I5: dedupes by (conditionId, tradeId); undefined tradeId keys dedupe too', () => {
      const { s } = mkCore();
      s.enqueueBrainTask(task('c1', 1, t0));
      s.enqueueBrainTask(task('c1', 1, t0 + 1));
      s.enqueueBrainTask(task('c1', 1, t0 + 2, 'trade-x'));
      expect(s.brainQueue).toHaveLength(2);
      expect(s.brainQueue.filter((t) => t.conditionId === 'c1' && t.tradeId === undefined)).toHaveLength(1);
    });

    it('I6: replaces only when STRICTLY more urgent; same/higher priority keeps the existing task', () => {
      const { s } = mkCore();
      s.enqueueBrainTask(task('c1', 2, t0, 'trade-1'));
      s.enqueueBrainTask(task('c1', 2, t0 + 1, 'trade-1')); // same priority -> keep first
      expect(s.brainQueue).toHaveLength(1);
      expect(s.brainQueue[0].queuedAt).toBe(t0);
      s.enqueueBrainTask(task('c1', 0, t0 + 2, 'trade-1')); // strictly more urgent -> replace
      expect(s.brainQueue).toHaveLength(1);
      expect(s.brainQueue[0].priority).toBe(0);
      expect(s.brainQueue[0].queuedAt).toBe(t0 + 2);
    });

    it('I7: queue stays sorted by (priority, queuedAt) after EVERY op — D1 regression: urgent replace must bubble to the head', () => {
      const { s } = mkCore();
      s.enqueueBrainTask(task('c1', 1, t0));
      s.enqueueBrainTask(task('c2', 2, t0 + 1));
      s.enqueueBrainTask(task('c3', 3, t0 + 2));
      // D1: P0 replaces the P2 entry at index 1 — pre-fix it stayed at index 1
      // behind P1, but the brain loop shift()s head-first.
      s.enqueueBrainTask(task('c2', 0, t0 + 3));
      expect(s.brainQueue[0]).toMatchObject({ conditionId: 'c2', priority: 0 });
      const keys = s.brainQueue.map((t) => `${t.priority}:${t.queuedAt}`);
      expect(keys).toEqual([`0:${t0 + 3}`, `1:${t0}`, `3:${t0 + 2}`]);
    });

    it('I8: capacity guard — priority-3 tasks are dropped at length >= 80; urgent tasks still accepted', () => {
      const { s } = mkCore();
      for (let i = 0; i < 80; i += 1) s.enqueueBrainTask(task(`c${i}`, 1, t0 + i));
      expect(s.brainQueue).toHaveLength(80);
      s.enqueueBrainTask(task('c-low', 3, t0 + 100)); // dropped
      expect(s.brainQueue).toHaveLength(80);
      s.enqueueBrainTask(task('c-urgent', 0, t0 + 101)); // accepted despite full
      expect(s.brainQueue).toHaveLength(81);
      expect(s.brainQueue[0]).toMatchObject({ conditionId: 'c-urgent', priority: 0 });
    });
  });

  // ── I9-I12: stop() idempotency / timer clearing / flush order / never-throws ──
  describe('stop()', () => {
    it('I9: is idempotent — the second call is a no-op (no re-flush, no re-close)', () => {
      const { core, s } = mkCore();
      const closeSpy = vi.fn();
      s.polyWs = { readyState: WebSocket.OPEN, send: vi.fn(), close: closeSpy };
      s.openTrades.set('trade-1', mkTrade({ mtm_price: 0.5, mtm_pnl: 1.25, clv_bps: 100, mtm_updated_at: t0 }));
      const updateSpy = vi.spyOn(store, 'updateTradeMtm');

      core.stop();
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      core.stop();
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(s.stopped).toBe(true);
    });

    it('I10: clears all intervals and both reconnect timers', () => {
      const { core, s } = mkCore();
      const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
      s.timers.push(setInterval(() => undefined, 10_000), setInterval(() => undefined, 10_000));
      s.reconnectPolyTimer = setTimeout(() => undefined, 10_000);
      s.reconnectBinanceTimer = setTimeout(() => undefined, 10_000);

      core.stop();
      expect(s.timers).toHaveLength(0);
      expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(2);
    });

    it('I11: flushes MTM BEFORE closing the socket (final marks persisted even on shutdown)', () => {
      const { core, s } = mkCore();
      const order: string[] = [];
      vi.spyOn(store, 'updateTradeMtm').mockImplementation(() => {
        order.push('flush');
        return true;
      });
      s.polyWs = {
        readyState: WebSocket.OPEN,
        send: vi.fn(),
        close: vi.fn(() => order.push('close')),
      };
      s.openTrades.set('trade-1', mkTrade({ mtm_price: 0.5, mtm_pnl: 1.25, clv_bps: 100, mtm_updated_at: t0 }));

      core.stop();
      expect(order).toEqual(['flush', 'close']);
    });

    it('I12: NEVER throws on a NaN MTM row or a DB-level flush error — D2 regression: socket still closes', () => {
      // Phase 1: non-finite rows are skipped (no garbage bind, no throw).
      const { core, s } = mkCore();
      const closeSpy = vi.fn();
      s.polyWs = { readyState: WebSocket.OPEN, send: vi.fn(), close: closeSpy };
      // Pre-fix a NaN mtm_price silently corrupted the row to NULL (node:sqlite
      // stores NaN as NULL) and Infinity persisted verbatim as garbage.
      s.openTrades.set(
        'trade-nan',
        mkTrade({ id: 'trade-nan', mtm_price: NaN, mtm_pnl: 1.25, clv_bps: 100, mtm_updated_at: t0 }),
      );
      s.openTrades.set(
        'trade-ok',
        mkTrade({ id: 'trade-ok', mtm_price: 0.5, mtm_pnl: 1.25, clv_bps: 100, mtm_updated_at: t0 }),
      );

      expect(() => core.stop()).not.toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(s.stopped).toBe(true);

      // Phase 2 (review MEDIUM): even a DB-level throw (SQLITE_BUSY) during the
      // flush must not abort shutdown — the socket still closes.
      const { core: core2, s: s2 } = mkCore();
      const closeSpy2 = vi.fn();
      s2.polyWs = { readyState: WebSocket.OPEN, send: vi.fn(), close: closeSpy2 };
      s2.openTrades.set('trade-1', mkTrade({ mtm_price: 0.5, mtm_pnl: 1.25, clv_bps: 100, mtm_updated_at: t0 }));
      vi.spyOn(store, 'updateTradeMtm').mockImplementation(() => {
        throw new Error('SQLITE_BUSY: database is locked');
      });
      expect(() => core2.stop()).not.toThrow();
      expect(closeSpy2).toHaveBeenCalledTimes(1);
      expect(s2.stopped).toBe(true);
    });
  });

  // ── I13-I15: flushMtmSnapshot all-or-nothing / finite-only / updatedAt ──
  describe('flushMtmSnapshot', () => {
    it('I13: all-or-nothing — a trade with any null MTM field is never written', () => {
      const { core, s } = mkCore();
      const updateSpy = vi.spyOn(store, 'updateTradeMtm');
      s.openTrades.set('trade-partial', mkTrade({ id: 'trade-partial', mtm_price: 0.5, mtm_pnl: null, clv_bps: 100 }));
      s.openTrades.set('trade-null', mkTrade({ id: 'trade-null', mtm_price: null, mtm_pnl: null, clv_bps: null }));

      core['flushMtmSnapshot']();
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('I14: skips non-finite MTM fields fail-closed (NaN/Infinity never bound; no throw)', () => {
      const { core, s } = mkCore();
      const updateSpy = vi.spyOn(store, 'updateTradeMtm');
      s.openTrades.set(
        'trade-nan',
        mkTrade({ id: 'trade-nan', mtm_price: NaN, mtm_pnl: 1.25, clv_bps: 100, mtm_updated_at: t0 }),
      );
      s.openTrades.set(
        'trade-inf',
        mkTrade({ id: 'trade-inf', mtm_price: 0.5, mtm_pnl: Infinity, clv_bps: 100, mtm_updated_at: t0 }),
      );
      s.openTrades.set(
        'trade-ok',
        mkTrade({ id: 'trade-ok', mtm_price: 0.5, mtm_pnl: 1.25, clv_bps: 100, mtm_updated_at: t0 }),
      );

      expect(() => core['flushMtmSnapshot']()).not.toThrow();
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledWith(
        'trade-ok',
        expect.objectContaining({ mtmPrice: 0.5, mtmPnl: 1.25, clvBps: 100 }),
      );
    });

    it('I15: updatedAt falls back to now when mtm_updated_at is absent', () => {
      const { core, s } = mkCore();
      const updateSpy = vi.spyOn(store, 'updateTradeMtm').mockReturnValue(true);
      const before = Date.now();
      s.openTrades.set('trade-1', mkTrade({ mtm_price: 0.5, mtm_pnl: 1.25, clv_bps: 100 }));

      core['flushMtmSnapshot']();
      const arg = updateSpy.mock.calls[0]?.[1] as { updatedAt: number };
      expect(arg.updatedAt).toBeGreaterThanOrEqual(before);
    });
  });

  // ── I16-I17: trackAsync / flushPendingOps drain semantics ──
  describe('trackAsync / flushPendingOps', () => {
    it('I16: drains to empty; a rejected tracked op does not break the flush', async () => {
      const { core, s } = mkCore();
      s.trackAsync(Promise.resolve(1));
      s.trackAsync(Promise.reject(new Error('tracked-reject')));
      await expect(core.flushPendingOps()).resolves.toBeUndefined();
      expect(s.pendingAsyncOps.size).toBe(0);
    });

    it('I17: ops added mid-flush are drained too (while-loop recheck, review LOW)', async () => {
      const { core, s } = mkCore();
      let resolveFirst: (() => void) | undefined;
      const first = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      s.trackAsync(first);
      const flushPromise = core.flushPendingOps();
      // Add a second op WHILE allSettled is in flight — a do-once drain would
      // leave it behind; the while-loop recheck must catch it.
      s.trackAsync(Promise.resolve('late-op'));
      resolveFirst?.();
      await flushPromise;
      expect(s.pendingAsyncOps.size).toBe(0);
    });
  });

  // ── I18: logHeartbeat robustness ──
  describe('logHeartbeat', () => {
    it('I18: never throws on empty state and excludes shadow-mode trades from the active count', () => {
      const { core, s } = mkCore();
      loggerInfo.mockClear();
      expect(() => core.logHeartbeat()).not.toThrow();
      const emptyMsg = loggerInfo.mock.calls.at(-1)?.[0] as string;
      expect(emptyMsg).toContain('[STREAM:HEARTBEAT]');
      expect(emptyMsg).toContain('active=0/20');

      s.openTrades.set(
        'trade-active',
        mkTrade({ id: 'trade-active', mode: 'active', mtm_price: 0.5, mtm_pnl: 2.5, clv_bps: 100 }),
      );
      s.openTrades.set(
        'trade-shadow',
        mkTrade({ id: 'trade-shadow', mode: 'shadow', mtm_price: 0.5, mtm_pnl: -9.99, clv_bps: -500 }),
      );
      expect(() => core.logHeartbeat()).not.toThrow();
      const msg = loggerInfo.mock.calls.at(-1)?.[0] as string;
      // Only the active trade counts; the shadow leg's -9.99 must not leak in.
      expect(msg).toContain('active=1/20');
      expect(msg).toContain('+$2.50');
      expect(msg).not.toContain('-9.99');
    });
  });
});