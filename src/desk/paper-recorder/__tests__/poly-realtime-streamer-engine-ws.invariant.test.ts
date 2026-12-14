/**
 * Invariant / property suite for the WebSocket layer of the PolyKit
 * real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGINE-WS).
 *
 * StreamerWs sits between StreamerTick (per-tick reactions) and StreamerBrain
 * in the mixin chain. It owns socket lifecycle (connect/reconnect/backoff) and
 * the two raw frame handlers that mutate tracked-market quotes:
 * handlePolymarketMessage (CLOB book + price_change frames) and
 * handleBinanceMessage (bookTicker -> spot prices + barrier sweep).
 *
 * Implicit contracts locked here:
 *   E1      stopped gate: connect*() is a no-op when stopped (no socket, no side effects)
 *   E2      'open' replays the FULL subscribedTokens set in <=50-token chunks as
 *           {assets_ids, type:'market'}; 0 tokens -> 0 sends; 50 -> 1 send; 51 -> 50+1
 *   E3      'close' while running -> 3s reconnect timer; while stopped -> NO timer
 *   E4      constructor throw -> 5s retry timer (distinct from the 3s close path)
 *   E5      'error' -> log only; NEVER schedules a reconnect (the close event owns it)
 *   E6      reconnect-timer re-entry guard: a timer firing after stopped=true must
 *           not create a socket (the guard at the top of connect*)
 *   E7      junk frames (empty / PONG / non-JSON / JSON without a usable asset)
 *           -> complete no-op: counters, quotes and ticks untouched
 *   E8      wsMessagesCount += number of PARSED updates (not raw frames);
 *           multi-packet array frames count each update; untracked assets still count
 *   E9      unknown assetId, or a known assetId whose conditionId is not tracked
 *           -> skipped (no mutation, no tick)
 *   E10     'book': bid = highest valid bid in (0,1) WITH size>0 (computeBestBid);
 *           ask = lowest valid ask in (0,1) — PRICE ONLY, size is not checked
 *           (asymmetry vs bids, characterized); round4; an all-invalid book leaves
 *           quotes untouched but still recomputes lastMid from the STALE quotes and
 *           fires the tick (mid is derived from tm fields, not from the frame)
 *   E11     'price_change': bid/ask applied directly; both null + lastPrice ->
 *           synthetic ±0.01 quote clamped to [0.01, 0.99] (boundary: last=0.005 ->
 *           bid 0.01; last=0.995 -> ask 0.99); one-sided frames never synthesize
 *   E12     side routing: YES ref -> yes* only; NO ref -> no* only (no cross-side
 *           leakage); null never overwrites an existing non-null quote
 *   E13     mid is ALWAYS derived from the YES-side quotes only ((bid+ask)/2 round4,
 *           one-sided fallback yesBestAsk ?? yesBestBid); a NO-only market keeps
 *           lastMid null and never touches lastUpdateAt/midHistory (quirk locked)
 *   E14     midHistory prunes ts < now-5min but keeps >=1 entry; boundary
 *           ts === cutoff is KEPT (strict <)
 *   E15     onMarketTick fires at most once per condition per frame
 *           (touchedConditions Set), in first-touch order, with the frame's `now`;
 *           the tick fires even when mid stayed null (add() is outside the mid guard)
 *   E16     malformed Binance JSON (including 'null') -> silent ignore, no throw
 *   E17     invalid Binance tick (b/a missing, NaN, 0, negative) -> no spot/counter change
 *   E18     valid tick -> spotPrices[key] = round2((b+a)/2), binanceTicksCount++;
 *           unknown symbol (XRPUSDT) -> ignored BEFORE the counter
 *   E19     sweep throttle: ticks within <1000ms of the last sweep skip barrier eval
 *           (but spotPrices/counter still update); exactly 1000ms passes
 *   E20     first tick per asset (lastBarrierSpot=0) -> pctMove=1 -> sweep fires
 *   E21     pctMove boundary: < 0.0025 -> no sweep; exactly 0.0025 -> sweep
 *           (inclusive); lastBarrierSpot advances ONLY on a sweep (stale prev
 *           accumulates the move across skipped ticks)
 *   E22     sweep dispatches evaluateBarrierBot ONLY for markets whose
 *           barrierSpec.asset === key (fire-and-forget), stamps sweep time
 *   E23     D1 (regression): a non-finite bid/ask ("Infinity" string) must NOT leak
 *           into spotPrices — `!(b > 0)` lets ±Infinity through
 *           (Number("Infinity") > 0 === true), and computeCryptoBarrierProbYes
 *           (spec, Infinity) returns the clamped 0.95 (fabricated certainty) for a
 *           non-touch ABOVE barrier -> fabricated entry. Fail-closed finiteness
 *           guard, consistent with toFinitePrice / flushMtmSnapshot D2 /
 *           sanitizeTargetUsd across the codebase.
 *   E24     D1 companion (regression): finite-but-overflowing inputs (b = a =
 *           Number.MAX_VALUE) must not leak Infinity through the (b+a)/2 midpoint.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { StreamerWs } from '../poly-realtime-streamer-engine-ws';
import { computeCryptoBarrierProbYes } from '../poly-realtime-streamer-quant';
import type { TrackedMarket } from '../poly-realtime-streamer-types';

// ---------------------------------------------------------------------------
// Mocks (hoisted): EventEmitter-style MockWs so the real connect*() wiring
// (on('open'/'message'/'error'/'close')) is exercised end-to-end.
// ---------------------------------------------------------------------------

const { MockWs, sockets, ctl } = vi.hoisted(() => {
  const sockets: MockWs[] = [];
  const ctl = { throwOnConstruct: false };

  class MockWs {
    static OPEN = 1;
    readyState = 1;
    url: string;
    send = vi.fn();
    close = vi.fn();
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(url: string) {
      if (ctl.throwOnConstruct) throw new Error('socket-boom');
      this.url = url;
      sockets.push(this);
    }

    on(ev: string, fn: (...args: unknown[]) => void): void {
      const list = this.listeners.get(ev) ?? [];
      list.push(fn);
      this.listeners.set(ev, list);
    }

    emit(ev: string, ...args: unknown[]): void {
      for (const fn of this.listeners.get(ev) ?? []) fn(...args);
    }
  }

  return { MockWs, sockets, ctl };
});

vi.mock('ws', () => ({ default: MockWs }));

const { loggerWarn } = vi.hoisted(() => ({ loggerWarn: vi.fn() }));
vi.mock('../../../shared/utils/logger', () => ({
  logger: { info: vi.fn(), warn: loggerWarn, debug: vi.fn(), error: vi.fn() },
}));

const t0 = Date.UTC(2026, 11, 14, 8, 0, 0);

/** Internal-shape accessor for the protected StreamerCore/StreamerWs fields. */
type WsInternals = {
  stopped: boolean;
  polyWs: MockWs | null;
  binanceWs: MockWs | null;
  reconnectPolyTimer: ReturnType<typeof setTimeout> | null;
  reconnectBinanceTimer: ReturnType<typeof setTimeout> | null;
  subscribedTokens: Set<string>;
  tokenToMarket: Map<string, { conditionId: string; side: 'YES' | 'NO' }>;
  marketsByCondition: Map<string, TrackedMarket>;
  wsMessagesCount: number;
  binanceTicksCount: number;
  spotPrices: Record<'BTC' | 'ETH' | 'SOL', number>;
  lastBarrierSpot: Record<'BTC' | 'ETH' | 'SOL', number>;
  lastBarrierSpotSweepAt: number;
  connectPolymarketWs(): void;
  connectBinanceWs(): void;
  handlePolymarketMessage(raw: string, now?: number): void;
  handleBinanceMessage(raw: string, now?: number): void;
};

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
  yesBestBid: null,
  yesBestAsk: null,
  noBestBid: null,
  noBestAsk: null,
  lastMid: null,
  lastUpdateAt: t0,
  midHistory: [],
  barrierSpec: null,
  headlines: [],
  ...overrides,
});

/**
 * Test subclass: records onMarketTick / evaluateBarrierBot dispatches so the
 * WS-layer invariants are isolated from the tick/barrier machinery (which has
 * its own suites: engine-tick.invariant.test.ts).
 */
class TestStreamerWs extends StreamerWs {
  readonly ticks: Array<{ conditionId: string; now: number }> = [];
  readonly barrierEvals: Array<{ conditionId: string; now: number }> = [];

  protected override onMarketTick(tm: TrackedMarket, now: number): void {
    this.ticks.push({ conditionId: tm.conditionId, now });
  }

  protected override async evaluateBarrierBot(tm: TrackedMarket, now: number): Promise<void> {
    this.barrierEvals.push({ conditionId: tm.conditionId, now });
  }
}

describe('StreamerWs invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGINE-WS)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
    ctl.throwOnConstruct = false;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-ws-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const mk = (): TestStreamerWs => new TestStreamerWs(store, { silentLogs: true });
  const internals = (s: TestStreamerWs): WsInternals => s as unknown as WsInternals;

  /** Seed a tracked market + both token refs into the internals maps. */
  const seedMarket = (
    s: TestStreamerWs,
    conditionId: string,
    overrides: Partial<TrackedMarket> = {},
  ): TrackedMarket => {
    const tm = mkMarket(conditionId, overrides);
    const i = internals(s);
    i.marketsByCondition.set(conditionId, tm);
    i.tokenToMarket.set(tm.yesTokenId, { conditionId, side: 'YES' });
    i.tokenToMarket.set(tm.noTokenId, { conditionId, side: 'NO' });
    return tm;
  };

  const polyFrame = (obj: Record<string, unknown>): string => JSON.stringify(obj);
  const binanceFrame = (s: string, b: string, a: string): string =>
    JSON.stringify({ data: { s, b, a } });

  // ─── E1: stopped gate ─────────────────────────────────────────────────────

  it('E1: connect*() is a no-op when stopped (no socket created)', () => {
    const s = mk();
    internals(s).stopped = true;
    internals(s).connectPolymarketWs();
    internals(s).connectBinanceWs();
    expect(sockets.length).toBe(0);
    expect(internals(s).polyWs).toBeNull();
    expect(internals(s).binanceWs).toBeNull();
  });

  // ─── E2: subscription replay chunking ─────────────────────────────────────

  it('E2: open replays all subscribed tokens in <=50 chunks (0/50/51 boundaries)', () => {
    const s = mk();
    const i = internals(s);

    // 0 tokens -> connect, open, zero sends.
    i.connectPolymarketWs();
    sockets[0].emit('open');
    expect(sockets[0].send).toHaveBeenCalledTimes(0);

    // Exactly 50 -> one send of 50.
    for (let k = 0; k < 50; k += 1) i.subscribedTokens.add(`tok-50-${k}`);
    sockets[0].emit('open');
    expect(sockets[0].send).toHaveBeenCalledTimes(1);
    const first = JSON.parse(sockets[0].send.mock.calls[0][0] as string);
    expect(first.type).toBe('market');
    expect(first.assets_ids.length).toBe(50);

    // 51st token -> a fresh open replays the full set chunked 50+1 (cumulative
    // send count: 1 from the 50-replay + 2 from the 51-replay).
    i.subscribedTokens.add('tok-51-extra');
    sockets[0].emit('open');
    expect(sockets[0].send).toHaveBeenCalledTimes(3);
    const second = JSON.parse(sockets[0].send.mock.calls[1][0] as string);
    expect(second.assets_ids.length).toBe(50);
    const third = JSON.parse(sockets[0].send.mock.calls[2][0] as string);
    expect(third.assets_ids.length).toBe(1);
  });

  // ─── E3/E4: reconnect backoff timers ──────────────────────────────────────

  it('E3: close while running schedules a 3s reconnect; close while stopped does not', async () => {
    const s = mk();
    const i = internals(s);
    i.connectPolymarketWs();
    sockets[0].emit('close', 1006);
    expect(i.reconnectPolyTimer).not.toBeNull();

    await vi.advanceTimersByTimeAsync(2_999);
    expect(sockets.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets.length).toBe(2);
    expect(i.polyWs).toBe(sockets[1]);

    // Stopped -> the close handler must NOT schedule a reconnect. (The fired
    // timer object stays referenced in reconnectPolyTimer — assert no NEW
    // timer is armed instead.)
    i.stopped = true;
    sockets[1].emit('close', 1006);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets.length).toBe(2);
  });

  it('E4: a constructor throw schedules a 5s retry (not the 3s close path)', async () => {
    const s = mk();
    const i = internals(s);
    ctl.throwOnConstruct = true;
    i.connectPolymarketWs();
    expect(i.polyWs).toBeNull();
    expect(i.reconnectPolyTimer).not.toBeNull();

    ctl.throwOnConstruct = false;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(sockets.length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets.length).toBe(1);
  });

  it('E5: error events never schedule a reconnect (close owns reconnection)', () => {
    const s = mk();
    const i = internals(s);
    i.connectPolymarketWs();
    sockets[0].emit('error', new Error('boom'));
    expect(i.reconnectPolyTimer).toBeNull();
    expect(sockets.length).toBe(1);
  });

  it('E6: a reconnect timer firing after stopped=true creates no socket (re-entry guard)', async () => {
    const s = mk();
    const i = internals(s);
    i.connectPolymarketWs();
    sockets[0].emit('close', 1006); // schedules the 3s timer
    i.stopped = true; // flag set without clearTimeout (timer already dequeued race)
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sockets.length).toBe(1);
    expect(i.polyWs).toBe(sockets[0]);
  });

  // ─── E7: junk frames are complete no-ops ──────────────────────────────────

  it('E7: junk frames (empty/PONG/non-JSON/JSON-without-asset) never touch state', () => {
    const s = mk();
    const i = internals(s);
    const tm = seedMarket(s, 'c1', { yesBestBid: 0.4, yesBestAsk: 0.6, lastMid: 0.5 });

    for (const junk of ['', 'PONG', 'pong', 'not json at all', '{}', '[]', '{"foo":1}', '{"asset_id":""}']) {
      i.handlePolymarketMessage(junk, t0 + 1_000);
    }

    expect(i.wsMessagesCount).toBe(0);
    expect(tm.yesBestBid).toBe(0.4);
    expect(tm.yesBestAsk).toBe(0.6);
    expect(tm.lastMid).toBe(0.5);
    expect(tm.lastUpdateAt).toBe(t0);
    expect(tm.midHistory.length).toBe(0);
    expect(s.ticks.length).toBe(0);
  });

  // ─── E8: message counting semantics ───────────────────────────────────────

  it('E8: wsMessagesCount += parsed updates (arrays and price_changes packets count each)', () => {
    const s = mk();
    const i = internals(s);
    const tm = seedMarket(s, 'c1');
    seedMarket(s, 'c2');

    // Single tracked update -> +1.
    i.handlePolymarketMessage(polyFrame({ asset_id: tm.yesTokenId, best_bid: '0.4' }), t0);
    expect(i.wsMessagesCount).toBe(1);

    // Array frame: 1 tracked + 1 UNKNOWN asset -> both count (+2). Counting
    // happens before the tracking loop, so untracked assets are not filtered.
    i.handlePolymarketMessage(
      polyFrame([
        { asset_id: tm.noTokenId, best_ask: '0.6' },
        { asset_id: 'tok-unknown', best_bid: '0.3' },
      ]),
      t0 + 1,
    );
    expect(i.wsMessagesCount).toBe(3);

    // price_changes packet frame: 2 changes -> +2.
    i.handlePolymarketMessage(
      polyFrame({
        market: 'c1',
        price_changes: [
          { asset_id: tm.yesTokenId, best_bid: '0.41' },
          { asset_id: tm.yesTokenId, best_ask: '0.59' },
        ],
      }),
      t0 + 2,
    );
    expect(i.wsMessagesCount).toBe(5);
    expect(tm.yesBestBid).toBe(0.41);
    expect(tm.yesBestAsk).toBe(0.59);
  });

  // ─── E9: untracked refs are skipped ───────────────────────────────────────

  it('E9: unknown assetId or untracked conditionId are skipped (no mutation, no tick)', () => {
    const s = mk();
    const i = internals(s);
    const tm = seedMarket(s, 'c1');

    // Unknown assetId.
    i.handlePolymarketMessage(polyFrame({ asset_id: 'tok-unknown', best_bid: '0.4' }), t0);
    // Known assetId whose conditionId is NOT tracked.
    i.tokenToMarket.set('tok-orphan', { conditionId: 'cond-missing', side: 'YES' });
    i.handlePolymarketMessage(polyFrame({ asset_id: 'tok-orphan', best_bid: '0.5' }), t0);

    expect(tm.yesBestBid).toBeNull();
    expect(tm.lastMid).toBeNull();
    expect(tm.lastUpdateAt).toBe(t0);
    expect(tm.midHistory.length).toBe(0);
    expect(s.ticks.length).toBe(0);
    expect(i.wsMessagesCount).toBe(2); // parsed updates still count (E8)
  });

  // ─── E10: book frame filtering (bid size gate vs price-only ask) ──────────

  it('E10: book frames — bid requires size>0, ask is price-only; all-invalid book still ticks', () => {
    const s = mk();
    const i = internals(s);
    const tm = seedMarket(s, 'c1', { yesBestBid: 0.4, yesBestAsk: 0.6, lastMid: 0.5 });

    // Mixed book: bid 0.55 wins (0.50 has size 0 -> rejected by computeBestBid);
    // ask 0.58 with size '0' IS accepted (price-only filter — asymmetry locked).
    i.handlePolymarketMessage(
      polyFrame({
        asset_id: tm.yesTokenId,
        bids: [
          { price: '0.55', size: '100' },
          { price: '1.2', size: '10' },
          { price: '0', size: '10' },
          { price: 'abc', size: '10' },
          { price: '0.50', size: '0' },
        ],
        asks: [
          { price: '0.60', size: '80' },
          { price: '0.58', size: '0' },
          { price: '1.5', size: '5' },
          { price: '0.59', size: 'abc' },
        ],
      }),
      t0,
    );

    expect(tm.yesBestBid).toBe(0.55);
    expect(tm.yesBestAsk).toBe(0.58); // size '0' accepted — price-only ask filter
    expect(tm.lastMid).toBe(0.565); // round4((0.55 + 0.58) / 2)
    expect(s.ticks.length).toBe(1);

    // All-invalid book: quotes untouched, but mid is recomputed from the STALE
    // quotes, lastUpdateAt is stamped and a tick fires — touchedConditions.add()
    // sits OUTSIDE the `mid !== null` guard.
    i.handlePolymarketMessage(
      polyFrame({
        asset_id: tm.yesTokenId,
        bids: [{ price: '1.5', size: '10' }],
        asks: [{ price: '0', size: '5' }],
      }),
      t0 + 1_000,
    );
    expect(tm.yesBestBid).toBe(0.55);
    expect(tm.yesBestAsk).toBe(0.58);
    expect(tm.lastMid).toBe(0.565); // stale-quote mid unchanged
    expect(tm.lastUpdateAt).toBe(t0 + 1_000); // but the frame still touched the market
    expect(s.ticks.length).toBe(2);
  });

  // ─── E11: price_change direct application + synthetic ±0.01 ───────────────

  it('E11: price_change applies bid/ask directly; both-null + lastPrice synthesizes clamped ±0.01', () => {
    const s = mk();
    const i = internals(s);
    const tm = seedMarket(s, 'c1');

    // Direct application (toFinitePrice rounds to 4dp).
    i.handlePolymarketMessage(
      polyFrame({ asset_id: tm.yesTokenId, best_bid: '0.4', best_ask: '0.5', price: '0.45' }),
      t0,
    );
    expect(tm.yesBestBid).toBe(0.4);
    expect(tm.yesBestAsk).toBe(0.5);

    // Both null + lastPrice -> synthetic ±0.01.
    i.handlePolymarketMessage(polyFrame({ asset_id: tm.yesTokenId, price: '0.45' }), t0 + 1);
    expect(tm.yesBestBid).toBe(0.44);
    expect(tm.yesBestAsk).toBe(0.46);

    // Clamp boundaries: last=0.005 -> bid floors at 0.01; last=0.995 -> ask caps at 0.99.
    i.handlePolymarketMessage(polyFrame({ asset_id: tm.yesTokenId, price: '0.005' }), t0 + 2);
    expect(tm.yesBestBid).toBe(0.01);
    expect(tm.yesBestAsk).toBe(0.015);
    i.handlePolymarketMessage(polyFrame({ asset_id: tm.yesTokenId, price: '0.995' }), t0 + 3);
    expect(tm.yesBestBid).toBe(0.985);
    expect(tm.yesBestAsk).toBe(0.99);

    // One-sided frames NEVER synthesize: bid-only leaves the stale ask in place.
    i.handlePolymarketMessage(polyFrame({ asset_id: tm.yesTokenId, best_bid: '0.7' }), t0 + 4);
    expect(tm.yesBestBid).toBe(0.7);
    expect(tm.yesBestAsk).toBe(0.99); // unchanged from the previous frame
  });

  // ─── E12: side routing + null-never-overwrites ────────────────────────────

  it('E12: YES/NO refs route to their own side only; null never overwrites a quote', () => {
    const s = mk();
    const i = internals(s);
    const tm = seedMarket(s, 'c1', { yesBestBid: 0.4, yesBestAsk: 0.6, noBestBid: 0.3, noBestAsk: 0.7 });

    // YES frame must not leak into no* fields.
    i.handlePolymarketMessage(
      polyFrame({ asset_id: tm.yesTokenId, best_bid: '0.42', best_ask: '0.58' }),
      t0,
    );
    expect(tm.noBestBid).toBe(0.3);
    expect(tm.noBestAsk).toBe(0.7);

    // NO frame routes to no* only.
    i.handlePolymarketMessage(
      polyFrame({ asset_id: tm.noTokenId, best_bid: '0.31', best_ask: '0.69' }),
      t0 + 1,
    );
    expect(tm.yesBestBid).toBe(0.42);
    expect(tm.yesBestAsk).toBe(0.58);
    expect(tm.noBestBid).toBe(0.31);
    expect(tm.noBestAsk).toBe(0.69);

    // Null never overwrites: a bid-only YES frame keeps the existing ask.
    i.handlePolymarketMessage(polyFrame({ asset_id: tm.yesTokenId, best_bid: '0.43' }), t0 + 2);
    expect(tm.yesBestBid).toBe(0.43);
    expect(tm.yesBestAsk).toBe(0.58);
  });

  // ─── E13: mid derivation is YES-side only ─────────────────────────────────

  it('E13: mid comes from YES quotes only; a NO-only market never updates mid/history', () => {
    const s = mk();
    const i = internals(s);
    const tm = seedMarket(s, 'c1');

    // One-sided YES: mid falls back to yesBestAsk ?? yesBestBid (quirk locked).
    i.handlePolymarketMessage(polyFrame({ asset_id: tm.yesTokenId, best_bid: '0.4' }), t0);
    expect(tm.lastMid).toBe(0.4); // yesBestAsk is null -> falls back to yesBestBid

    // Both sides -> (bid+ask)/2.
    i.handlePolymarketMessage(polyFrame({ asset_id: tm.yesTokenId, best_ask: '0.5' }), t0 + 1);
    expect(tm.lastMid).toBe(0.45);

    // NO-only market: quotes move, but mid/lastUpdateAt/midHistory stay untouched.
    const tm2 = seedMarket(s, 'c2');
    i.handlePolymarketMessage(
      polyFrame({ asset_id: tm2.noTokenId, best_bid: '0.3', best_ask: '0.7' }),
      t0 + 2,
    );
    expect(tm2.noBestBid).toBe(0.3);
    expect(tm2.noBestAsk).toBe(0.7);
    expect(tm2.lastMid).toBeNull();
    expect(tm2.lastUpdateAt).toBe(t0); // unchanged seed value
    expect(tm2.midHistory.length).toBe(0);
    // ...but the tick STILL fires (touchedConditions.add is outside the mid
    // guard). c1 was touched by two frames -> two ticks, then c2.
    expect(s.ticks.map((t) => t.conditionId)).toEqual(['c1', 'c1', 'c2']);
  });

  // ─── E14: midHistory prune boundary ───────────────────────────────────────

  it('E14: midHistory prunes ts < now-5min (strict), keeps the boundary and >=1 entry', () => {
    const s = mk();
    const i = internals(s);
    const now = t0 + 10 * 60_000;
    const cutoff = now - 5 * 60_000;
    const tm = seedMarket(s, 'c1', {
      yesBestBid: 0.4,
      yesBestAsk: 0.6,
      midHistory: [
        { ts: cutoff - 1, mid: 0.1 }, // older than cutoff -> pruned
        { ts: cutoff, mid: 0.2 }, // EXACTLY at cutoff -> KEPT (strict <)
        { ts: cutoff + 1, mid: 0.3 },
      ],
    });

    i.handlePolymarketMessage(
      polyFrame({ asset_id: tm.yesTokenId, best_bid: '0.41' }),
      now,
    );

    expect(tm.midHistory.map((h) => h.ts)).toEqual([cutoff, cutoff + 1, now]);
    expect(tm.midHistory.length).toBe(3);

    // Single stale entry + new push -> the stale one is dropped (>=1 kept rule).
    const tm2 = seedMarket(s, 'c2', {
      yesBestBid: 0.4,
      yesBestAsk: 0.6,
      midHistory: [{ ts: cutoff - 10_000, mid: 0.1 }],
    });
    i.handlePolymarketMessage(polyFrame({ asset_id: tm2.yesTokenId, best_bid: '0.42' }), now);
    expect(tm2.midHistory.map((h) => h.ts)).toEqual([now]);
  });

  // ─── E15: tick dedup + first-touch order ──────────────────────────────────

  it('E15: onMarketTick fires once per condition per frame, first-touch order, frame now', () => {
    const s = mk();
    const i = internals(s);
    const tmA = seedMarket(s, 'cA');
    const tmB = seedMarket(s, 'cB');

    // One frame touching B twice then A once -> ticks [B, A] (Set insertion order),
    // both stamped with the frame's `now`.
    i.handlePolymarketMessage(
      polyFrame([
        { asset_id: tmB.yesTokenId, best_bid: '0.3' },
        { asset_id: tmB.noTokenId, best_ask: '0.7' },
        { asset_id: tmA.yesTokenId, best_bid: '0.4' },
      ]),
      t0 + 5_000,
    );

    expect(s.ticks).toEqual([
      { conditionId: 'cB', now: t0 + 5_000 },
      { conditionId: 'cA', now: t0 + 5_000 },
    ]);
  });

  // ─── E16: malformed Binance JSON is silent ────────────────────────────────

  it('E16: malformed Binance JSON (including "null") is silently ignored', () => {
    const s = mk();
    const i = internals(s);
    for (const junk of ['', 'not json', 'null', '[1,2,3]', '{"data":null}', '{}']) {
      expect(() => i.handleBinanceMessage(junk, t0)).not.toThrow();
    }
    expect(i.spotPrices.BTC).toBe(0);
    expect(i.binanceTicksCount).toBe(0);
    expect(s.barrierEvals.length).toBe(0);
  });

  // ─── E17: invalid Binance ticks are ignored ───────────────────────────────

  it('E17: invalid Binance ticks (missing/NaN/0/negative/non-numeric b or a) change nothing', () => {
    const s = mk();
    const i = internals(s);
    const bad: Array<[string | undefined, string | undefined]> = [
      [undefined, '100'],
      ['100', undefined],
      ['0', '100'],
      ['100', '0'],
      ['-5', '100'],
      ['100', '-5'],
      ['abc', '100'],
      ['100', 'xyz'],
    ];
    for (const [b, a] of bad) {
      i.handleBinanceMessage(JSON.stringify({ data: { s: 'BTCUSDT', b, a } }), t0);
    }
    expect(i.spotPrices.BTC).toBe(0);
    expect(i.binanceTicksCount).toBe(0);
    expect(s.barrierEvals.length).toBe(0);
  });

  // ─── E18: valid tick -> round2 mid + counter; unknown symbol pre-counter ──

  it('E18: valid tick stamps round2((b+a)/2) + counter; unknown symbol ignored before counter', () => {
    const s = mk();
    const i = internals(s);

    // round2 truncation: (100000.001 + 100000.002)/2 = 100000.0015 -> 100000.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100000.001', '100000.002'), t0);
    expect(i.spotPrices.BTC).toBe(100000);
    expect(i.binanceTicksCount).toBe(1);

    i.handleBinanceMessage(binanceFrame('ETHUSDT', '3000', '3002'), t0 + 10);
    expect(i.spotPrices.ETH).toBe(3001);
    i.handleBinanceMessage(binanceFrame('SOLUSDT', '200', '200.4'), t0 + 20);
    expect(i.spotPrices.SOL).toBe(200.2);
    expect(i.binanceTicksCount).toBe(3);

    // Unknown symbol -> ignored BEFORE the counter/spot update.
    i.handleBinanceMessage(binanceFrame('XRPUSDT', '1', '2'), t0 + 30);
    expect(i.binanceTicksCount).toBe(3);
    expect(i.spotPrices).toEqual({ BTC: 100000, ETH: 3001, SOL: 200.2 });
  });

  // ─── E19-E21: sweep throttle, first-tick, pctMove boundary ────────────────

  it('E19-E21: sweep throttle (1000ms), first-tick sweep, inclusive 0.0025 boundary, stale prev', () => {
    const s = mk();
    const i = internals(s);
    const tmBtc = seedMarket(s, 'btc-barrier', {
      barrierSpec: { asset: 'BTC', strike: 100_000, direction: 'ABOVE', hoursLeft: 24, isTouchBarrier: false },
    });
    seedMarket(s, 'eth-barrier', {
      barrierSpec: { asset: 'ETH', strike: 3_000, direction: 'BELOW', hoursLeft: 24, isTouchBarrier: false },
    });

    // E20: first tick (lastBarrierSpot.BTC = 0) -> pctMove = 1 -> sweep fires.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100000', '100000'), t0);
    expect(i.lastBarrierSpotSweepAt).toBe(t0);
    expect(i.lastBarrierSpot.BTC).toBe(100000);
    expect(s.barrierEvals).toEqual([{ conditionId: 'btc-barrier', now: t0 }]);

    // E19: tick 500ms later — spot/counter update, but the throttle skips the sweep.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '101000', '101000'), t0 + 500);
    expect(i.spotPrices.BTC).toBe(101000);
    expect(i.binanceTicksCount).toBe(2);
    expect(i.lastBarrierSpotSweepAt).toBe(t0); // unchanged
    expect(i.lastBarrierSpot.BTC).toBe(100000); // stale prev kept
    expect(s.barrierEvals.length).toBe(1);

    // E21: exactly 1000ms passes the throttle, but pctMove = 100/100000 = 0.001
    // < 0.0025 -> no sweep; lastBarrierSpot STILL stale (accumulates the move).
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100100', '100100'), t0 + 1_000);
    expect(i.binanceTicksCount).toBe(3);
    expect(i.lastBarrierSpotSweepAt).toBe(t0);
    expect(i.lastBarrierSpot.BTC).toBe(100000);
    expect(s.barrierEvals.length).toBe(1);

    // E21: pctMove = |100300 - 100000| / 100000 = 0.003 >= 0.0025 -> sweep fires
    // against the STALE prev (the skipped 101000 tick accumulated into the move).
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100300', '100300'), t0 + 1_500);
    expect(i.lastBarrierSpotSweepAt).toBe(t0 + 1_500);
    expect(i.lastBarrierSpot.BTC).toBe(100300);
    expect(s.barrierEvals).toEqual([
      { conditionId: 'btc-barrier', now: t0 },
      { conditionId: 'btc-barrier', now: t0 + 1_500 },
    ]);

    // Boundary: exactly 0.0025 sweeps (inclusive `<` in the guard).
    // prev = 100300; mid = 100300 * 1.0025 = 100550.75 -> pctMove = 0.0025.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100550.75', '100550.75'), t0 + 2_500);
    expect(i.lastBarrierSpotSweepAt).toBe(t0 + 2_500);
    expect(i.lastBarrierSpot.BTC).toBe(100550.75);
    expect(s.barrierEvals.length).toBe(3);

    // Just below the boundary does NOT sweep: prev = 100550.75; mid = 100550.75
    // * 1.00249999 -> pctMove slightly < 0.0025.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100801.8875', '100801.8875'), t0 + 3_500);
    expect(i.lastBarrierSpotSweepAt).toBe(t0 + 2_500); // unchanged
    expect(i.lastBarrierSpot.BTC).toBe(100550.75);
    expect(s.barrierEvals.length).toBe(3);
    expect(tmBtc.barrierSpec?.asset).toBe('BTC');
  });

  // ─── E22: sweep dispatch is asset-scoped ──────────────────────────────────

  it('E22: sweep evaluates only markets whose barrierSpec.asset matches the tick key', () => {
    const s = mk();
    const i = internals(s);
    seedMarket(s, 'eth-only', {
      barrierSpec: { asset: 'ETH', strike: 3_000, direction: 'BELOW', hoursLeft: 24, isTouchBarrier: false },
    });
    seedMarket(s, 'no-barrier');

    // First BTC tick sweeps (pctMove = 1) — the ETH market must NOT be evaluated.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100000', '100000'), t0);
    expect(s.barrierEvals).toEqual([]);

    // First ETH tick sweeps — only the ETH market fires.
    i.handleBinanceMessage(binanceFrame('ETHUSDT', '3000', '3000'), t0 + 1_000);
    expect(s.barrierEvals).toEqual([{ conditionId: 'eth-only', now: t0 + 1_000 }]);
  });

  // ─── E23 (D1 regression): non-finite ticks must not leak into spotPrices ──

  it('E23: D1 regression — "Infinity" bid/ask must not leak into spotPrices (fail-closed)', () => {
    const s = mk();
    const i = internals(s);
    const tm = seedMarket(s, 'btc-barrier', {
      barrierSpec: { asset: 'BTC', strike: 100_000, direction: 'ABOVE', hoursLeft: 24, isTouchBarrier: false },
    });

    // The downstream hazard this guard prevents: spot = Infinity makes
    // computeCryptoBarrierProbYes return the clamped 0.95 (fabricated certainty)
    // for a non-touch ABOVE barrier — a fake 95% edge that could green-light an
    // entry. Lock the guard: the tick must be rejected outright.
    const hazard = computeCryptoBarrierProbYes(
      tm.barrierSpec!,
      Number.POSITIVE_INFINITY,
      0.0008,
    );
    expect(hazard).not.toBeNull();
    expect(hazard!).toBeGreaterThan(0.9); // 0.95 clamp — the fabricated certainty

    i.handleBinanceMessage(binanceFrame('BTCUSDT', 'Infinity', '100000'), t0);
    expect(i.spotPrices.BTC).toBe(0); // untouched — tick rejected fail-closed
    expect(i.binanceTicksCount).toBe(0);
    expect(s.barrierEvals.length).toBe(0);

    // Same for the ask side and for -Infinity.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100000', '-Infinity'), t0 + 1);
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '-Infinity', '100000'), t0 + 2);
    expect(i.spotPrices.BTC).toBe(0);
    expect(i.binanceTicksCount).toBe(0);

    // JSON-parseable non-finite vectors (reviewer LOW-1): '1e999' -> Infinity,
    // 'NaN' -> NaN — same isFinite clause rejects both.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '1e999', '100000'), t0 + 3);
    i.handleBinanceMessage(binanceFrame('BTCUSDT', 'NaN', '100000'), t0 + 4);
    expect(i.spotPrices.BTC).toBe(0);
    expect(i.binanceTicksCount).toBe(0);
  });

  // ─── E24 (D1 companion): overflow midpoint must not leak Infinity ─────────

  it('E24: D1 companion — finite-but-overflowing b+a must not leak Infinity via round2', () => {
    const s = mk();
    const i = internals(s);
    seedMarket(s, 'btc-barrier', {
      barrierSpec: { asset: 'BTC', strike: 100_000, direction: 'ABOVE', hoursLeft: 24, isTouchBarrier: false },
    });

    // b = a = Number.MAX_VALUE passes `!(b > 0)` but (b + a)/2 overflows to
    // Infinity. The midpoint guard must reject it fail-closed.
    i.handleBinanceMessage(binanceFrame('BTCUSDT', String(Number.MAX_VALUE), String(Number.MAX_VALUE)), t0);
    expect(i.spotPrices.BTC).toBe(0);
    expect(i.binanceTicksCount).toBe(0);
    expect(s.barrierEvals.length).toBe(0);

    // A normal tick afterwards still works (the guard is per-tick, not sticky).
    i.handleBinanceMessage(binanceFrame('BTCUSDT', '100000', '100002'), t0 + 1_000);
    expect(i.spotPrices.BTC).toBe(100001);
    expect(i.binanceTicksCount).toBe(1);
  });
});