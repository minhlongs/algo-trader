/**
 * Invariant / property suite for the ENGINE ENTRYPOINT
 * (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN, wave 198).
 *
 * poly-realtime-streamer-engine.ts is the thin 46-LOC entrypoint of the
 * modularized streamer family. It owns exactly two runtime bindings:
 *   1. `PolyRealtimeStreamer` — a PURE subclass of StreamerLifecycle (the
 *      mixin chain terminus). It must not re-add behavior; every method
 *      resolves through the chain.
 *   2. `runRealtimeWatchSensor(store, opts?)` — the zero-LLM watch-sensor
 *      factory. It maps WatchSensorOptions -> PolyStreamerOptions with a
 *      DISTINCT default set and two inverted boolean flags, constructs the
 *      engine, and delegates to runWatchWindow(opts) verbatim.
 *
 * The companion suites (core/universe/execution/tick/ws/brain/maintenance/
 * watch/lifecycle/parse/watch-rank) lock the mixin behavior; this suite locks
 * ONLY the entrypoint contract. Its implicit invariants:
 *   EP1  default option forwarding: with `{}` the engine is constructed with
 *        maxMarkets=80, minEdge=0.05, minConfidence=0.6, bankrollUsd=1000,
 *        maxOpenPositions=20, silentLogs=true. LOAD-BEARING divergences from
 *        StreamerCore's own defaults: maxMarkets (80 vs 60) and minConfidence
 *        (0.6 vs 0.62) — the entrypoint's `??` defaults SHADOW the core
 *        defaults, so dropping either silently re-tunes the watch sensor.
 *        (minEdge/bankrollUsd/maxOpenPositions coincide with the core
 *        defaults; they are asserted for surface completeness, and the
 *        explicit-value path is locked by EP2.)
 *   EP2  explicit values win, and falsy-but-defined numbers survive: the
 *        mapping uses `??` (nullish), NOT `||` — minEdge=0 must stay 0, not
 *        snap to the 0.05 default (a `||` regression would re-arm entries at
 *        zero edge, the exact PM-LIVE failure class).
 *   EP3  disableNews is TRUE iff enableNews === false (strict inversion;
 *        undefined/true both map to false — news stays ON by default).
 *   EP4  disableBinanceWs is TRUE iff noWs === true (strict; undefined/false
 *        both map to false — the binance feed stays ON by default).
 *   EP5  silentLogs is ALWAYS true regardless of input (the sensor is a
 *        zero-noise CLI session; a leak would spam the live relay's logs).
 *   EP6  marketFetcher / batchBooksFetcher pass through by REFERENCE IDENTITY
 *        (the caller's injected test doubles must reach the engine untouched —
 *        wrapping/cloning would break injection-based tests and the noWs path).
 *   EP7  runWatchWindow receives the ORIGINAL opts object by identity and the
 *        entrypoint does not mutate it (watch-only fields — the test exercises
 *        timeoutSec, warmupMs, topK, now, handoffPath, noWs; the identity
 *        assertion covers every field at once, including inspectFn,
 *        newsFetcher and resolutionFetcher which the type system already
 *        guarantees flow through).
 *   EP8  the WatchSensorReport from runWatchWindow is returned by REFERENCE
 *        IDENTITY (no wrapping/cloning/field-stripping at the boundary).
 *   EP9  a runWatchWindow rejection propagates to the caller unchanged
 *        (fail-loud: the CLI must see the real error, not a swallowed one).
 *   EP10 no timer/socket leak from the entrypoint itself: with runWatchWindow
 *        stubbed, the constructed engine holds zero timers and null WS
 *        handles (construction is side-effect-free; only start() connects).
 *   EP11 the module exports EXACTLY two runtime bindings (PolyRealtimeStreamer
 *        + runRealtimeWatchSensor) — a stable public surface for the barrel
 *        (poly-realtime-streamer.ts re-exports both by name) and the CLI; an
 *        accidental extra export would widen the module's contract silently.
 *   EP12 PolyRealtimeStreamer.prototype carries ONLY the implicit
 *        `constructor` (pure subclass: `class X extends Y {}` adds nothing;
 *        any own method would shadow a chain implementation and silently
 *        fork behavior).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { PolyRealtimeStreamer, runRealtimeWatchSensor } from '../poly-realtime-streamer-engine';
// Types come from the watch-types module (the entrypoint imports them for its
// signatures but does NOT re-export them — TS2459 otherwise; tsconfig excludes
// **/*.test.ts from typecheck, so only an isolated tsc catches this).
import type { WatchSensorOptions, WatchSensorReport } from '../poly-realtime-streamer-watch-types';
import { StreamerLifecycle } from '../poly-realtime-streamer-engine-lifecycle';
import { StreamerWatch } from '../poly-realtime-streamer-engine-watch';

// Capture log output (the store + core import the named logger).
const { loggerInfo } = vi.hoisted(() => ({ loggerInfo: vi.fn() }));
vi.mock('../../../shared/utils/logger', () => ({
  logger: { info: loggerInfo, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

/** Internal-shape accessor for the protected StreamerCore fields + state. */
type EngineInternals = {
  store: SqlitePaperStore;
  maxMarkets: number;
  minEdge: number;
  minConfidence: number;
  bankrollUsd: number;
  maxOpenPositions: number;
  disableNews: boolean;
  disableBinanceWs: boolean;
  silentLogs: boolean;
  marketFetcher?: () => Promise<unknown>;
  batchBooksFetcher?: unknown;
  stopped: boolean;
  timers: ReturnType<typeof setInterval>[];
  polyWs: unknown;
  binanceWs: unknown;
};

/** Minimal sentinel report — EP8 only cares about reference identity. */
const mkSentinelReport = (): WatchSensorReport =>
  ({ timestamp: '2026-12-14T00:00:00.000Z', trigger: 'WATCH_TIMEOUT' }) as WatchSensorReport;

describe('PolyRealtimeStreamer entrypoint invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  /** The engine instance the stubbed runWatchWindow was invoked on. */
  let captured: PolyRealtimeStreamer | null = null;
  /** The opts object runWatchWindow received (EP7 identity check). */
  let capturedOpts: WatchSensorOptions | null | undefined = null;
  let runSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-engine-entry-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    captured = null;
    capturedOpts = null;
    // Stub the chain's runWatchWindow so the entrypoint contract (option
    // mapping + delegation) is exercised WITHOUT any network/LLM/store IO.
    // `this` inside the mock IS the constructed engine — that is how the
    // constructor-forwarding invariants (EP1-EP6) observe the mapped opts.
    runSpy = vi
      .spyOn(StreamerWatch.prototype, 'runWatchWindow')
      .mockImplementation(function (this: PolyRealtimeStreamer, opts?: WatchSensorOptions) {
        // Instance capture for EP1-EP6. The rule's alias hit is unavoidable:
        // `captured` must hold the mock's dynamic `this`, which an arrow
        // function cannot express — hence the scoped disable below.
        captured = this; // eslint-disable-line @typescript-eslint/no-this-alias
        capturedOpts = opts;
        return Promise.resolve(mkSentinelReport());
      });
  });

  afterEach(() => {
    runSpy.mockRestore();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const internals = (s: PolyRealtimeStreamer): EngineInternals =>
    s as unknown as EngineInternals;

  // ─── EP1: default option forwarding ────────────────────────────────────────

  it('EP1: empty opts forward the entrypoint defaults to the engine constructor', async () => {
    const rep = await runRealtimeWatchSensor(store, {});
    expect(rep).toBeDefined(); // sentinel passthrough is locked by EP8
    const s = captured;
    expect(s).toBeInstanceOf(PolyRealtimeStreamer);
    const i = internals(s!);
    expect(i.maxMarkets).toBe(80);
    expect(i.minEdge).toBe(0.05);
    // Deliberate divergence from StreamerCore's own default (0.62): the
    // entrypoint shadows it with 0.6 for the watch sensor.
    expect(i.minConfidence).toBe(0.6);
    expect(i.bankrollUsd).toBe(1000);
    expect(i.maxOpenPositions).toBe(20);
    expect(i.silentLogs).toBe(true);
    // The store reference must reach the engine untouched (read-only ledger).
    expect(i.store).toBe(store);
  });

  it('EP1b: the function works with NO opts argument at all (default {})', async () => {
    const rep = await runRealtimeWatchSensor(store);
    const i = internals(captured!);
    expect(i.maxMarkets).toBe(80);
    expect(i.minConfidence).toBe(0.6);
    expect(rep).toBeDefined();
  });

  // ─── EP2: explicit values win; falsy numbers survive (?? not ||) ───────────

  it('EP2: explicit numeric opts override the defaults exactly', async () => {
    await runRealtimeWatchSensor(store, {
      maxMarkets: 5,
      minEdge: 0.11,
      minConfidence: 0.9,
      bankrollUsd: 500,
      maxOpenPositions: 3,
    });
    const i = internals(captured!);
    expect(i.maxMarkets).toBe(5);
    expect(i.minEdge).toBe(0.11);
    expect(i.minConfidence).toBe(0.9);
    expect(i.bankrollUsd).toBe(500);
    expect(i.maxOpenPositions).toBe(3);
  });

  it('EP2b: minEdge=0 stays 0 — the mapping is nullish (??), never truthy (||)', async () => {
    // A `||` regression would snap 0 -> 0.05 and silently re-arm zero-edge
    // entries: the exact PM-LIVE failure class this guard exists to prevent.
    await runRealtimeWatchSensor(store, { minEdge: 0, maxOpenPositions: 0 });
    const i = internals(captured!);
    expect(i.minEdge).toBe(0);
    expect(i.maxOpenPositions).toBe(0);
  });

  // ─── EP3-EP5: inverted boolean flag mappings ───────────────────────────────

  it('EP3: disableNews is true iff enableNews === false (strict inversion)', async () => {
    await runRealtimeWatchSensor(store, { enableNews: false });
    expect(internals(captured!).disableNews).toBe(true);

    await runRealtimeWatchSensor(store, { enableNews: true });
    expect(internals(captured!).disableNews).toBe(false);

    await runRealtimeWatchSensor(store, {});
    expect(internals(captured!).disableNews).toBe(false); // news ON by default
  });

  it('EP4: disableBinanceWs is true iff noWs === true (strict)', async () => {
    await runRealtimeWatchSensor(store, { noWs: true });
    expect(internals(captured!).disableBinanceWs).toBe(true);

    await runRealtimeWatchSensor(store, { noWs: false });
    expect(internals(captured!).disableBinanceWs).toBe(false);

    await runRealtimeWatchSensor(store, {});
    expect(internals(captured!).disableBinanceWs).toBe(false); // binance ON by default
  });

  it('EP5: silentLogs is ALWAYS true regardless of input', async () => {
    await runRealtimeWatchSensor(store, { noWs: true, enableNews: false });
    expect(internals(captured!).silentLogs).toBe(true);
    await runRealtimeWatchSensor(store, {});
    expect(internals(captured!).silentLogs).toBe(true);
  });

  // ─── EP6: fetcher injection by reference identity ──────────────────────────

  it('EP6: marketFetcher and batchBooksFetcher pass through by reference', async () => {
    const marketFetcher = vi.fn(async () => []);
    const batchBooksFetcher = vi.fn(async () => new Map());
    await runRealtimeWatchSensor(store, { marketFetcher, batchBooksFetcher });
    const i = internals(captured!);
    expect(i.marketFetcher).toBe(marketFetcher);
    expect(i.batchBooksFetcher).toBe(batchBooksFetcher);
  });

  it('EP6b: absent fetchers stay undefined (no placeholder injection)', async () => {
    await runRealtimeWatchSensor(store, {});
    const i = internals(captured!);
    expect(i.marketFetcher).toBeUndefined();
    expect(i.batchBooksFetcher).toBeUndefined();
  });

  // ─── EP7: runWatchWindow delegation contract ───────────────────────────────

  it('EP7: runWatchWindow receives the ORIGINAL opts object by identity, unmutated', async () => {
    const opts: WatchSensorOptions = Object.freeze({
      timeoutSec: 7,
      warmupMs: 250,
      topK: 3,
      now: 1_800_000_000_000,
      handoffPath: '/tmp/wave198-handoff.json',
      noWs: true,
    });
    const before = { ...opts };
    await runRealtimeWatchSensor(store, opts);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(capturedOpts).toBe(opts); // identity, not a copy
    expect(opts).toEqual(before); // no mutation (frozen: a write would throw)
  });

  // ─── EP8-EP9: report passthrough + fail-loud ───────────────────────────────

  it('EP8: the WatchSensorReport is returned by reference identity', async () => {
    const sentinel = mkSentinelReport();
    runSpy.mockImplementation(() => Promise.resolve(sentinel));
    const rep = await runRealtimeWatchSensor(store, {});
    expect(rep).toBe(sentinel); // no wrapping/cloning at the boundary
  });

  it('EP9: a runWatchWindow rejection propagates unchanged (fail-loud)', async () => {
    const boom = new Error('watch-window-boom');
    runSpy.mockImplementation(() => Promise.reject(boom));
    await expect(runRealtimeWatchSensor(store, {})).rejects.toBe(boom);
  });

  // ─── EP10: no timer/socket leak from construction ──────────────────────────

  it('EP10: the constructed engine holds zero timers and null WS handles', async () => {
    await runRealtimeWatchSensor(store, { noWs: true });
    const i = internals(captured!);
    // Construction is side-effect-free: only start() registers timers or
    // connects sockets. The entrypoint must not pre-warm either.
    expect(i.timers).toHaveLength(0);
    expect(i.polyWs).toBeNull();
    expect(i.binanceWs).toBeNull();
    expect(i.stopped).toBe(false); // fresh engine: constructed, never started
  });

  // ─── EP11: module export surface ───────────────────────────────────────────

  it('EP11: the entrypoint module exports exactly two runtime bindings', async () => {
    const mod = await import('../poly-realtime-streamer-engine');
    expect(Object.keys(mod).sort()).toEqual(['PolyRealtimeStreamer', 'runRealtimeWatchSensor']);
  });

  // ─── EP12: pure subclass ───────────────────────────────────────────────────

  it('EP12: PolyRealtimeStreamer.prototype has NO own properties (pure passthrough)', () => {
    // `class X extends Y {}` adds nothing to the prototype beyond the implicit
    // `constructor`. Any OWN method would SHADOW the mixin-chain implementation
    // and silently fork behavior between the entrypoint name and companions.
    expect(Object.getOwnPropertyNames(PolyRealtimeStreamer.prototype)).toEqual(['constructor']);
    // The subclass prototype's [[Prototype]] IS the chain terminus — the
    // entrypoint inserts no intermediate link.
    expect(Object.getPrototypeOf(PolyRealtimeStreamer.prototype)).toBe(StreamerLifecycle.prototype);
    // The historical public surface still resolves through the chain.
    const s = new PolyRealtimeStreamer(store, { silentLogs: true });
    expect(typeof s.runWatchWindow).toBe('function');
    expect(typeof s.start).toBe('function');
    expect(typeof s.stop).toBe('function');
    s.stop();
  });
});