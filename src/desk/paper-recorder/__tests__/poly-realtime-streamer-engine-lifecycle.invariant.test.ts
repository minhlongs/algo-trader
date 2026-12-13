/**
 * Invariant / property suite for the LIFECYCLE layer (start()) of the PolyKit
 * real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN).
 *
 * StreamerLifecycle.start() is the continuous run entry point: seed
 * tournaments -> load caches -> allSettled(refresh sigma/spots + market
 * universe) -> connect WS -> register timers -> race(brain loop, stop promise).
 * Its implicit contracts:
 *   I1-I3   startup ORDER: ensureTournamentStrategies BEFORE loadCachesFromStore
 *           BEFORE any WS connect / timer registration (the caches are the
 *           read-model the brain loop consumes; connecting first would let a
 *           tick race an unseeded store)
 *   I4-I5   the two refreshes run CONCURRENTLY under Promise.allSettled — one
 *           rejecting (network down) must not abort start() nor skip the other
 *   I6-I7   WS policy: polyWs ALWAYS connects; binanceWs only when
 *           !disableBinanceWs
 *   I8      timer policy: exactly 3 base intervals (15s MTM flush, 30s
 *           heartbeat, 60s maintenance) + 1 news interval (45s) iff !disableNews,
 *           verified BEHAVIORALLY by advancing the fake clock and observing
 *           which callback fires at which tick
 *   I9-I10  runDurationMs timer only when a positive finite duration is set;
 *           when it fires, stop() runs and start() resolves; zero/negative
 *           schedules NO finish timer (infinite run)
 *   I11-I12 SIGINT/SIGTERM trigger stop() exactly once (stop() is idempotent)
 *           and start() resolves through the race
 *   I13     start() ALWAYS ends with a stopped engine — even when the brain
 *           loop REJECTS (no timer/socket leak on the error path)
 *   I14     no listener/timer leak: after start() settles, the SIGINT/SIGTERM
 *           listeners and the duration timeout are removed/cleared (D1/D2)
 *   I15     stop() is idempotent (double-call safe: finish + the post-race
 *           stop() must not double-flush or double-close)
 *
 * D1 (regression, I14): `process.once('SIGINT'/'SIGTERM', finish)` were never
 * removed when start() settled via the brain loop or the duration timer. The
 * stale listeners kept the process event loop alive and a later SIGINT fired
 * finish() on a dead engine — and on a re-started engine they could stop the
 * WRONG generation.
 * D2 (regression, I14): the runDurationMs setTimeout was never cleared when
 * the brain loop finished early, so the timer kept the event loop alive for
 * the full duration (CLI never exits cleanly).
 * D3 (regression, I13): a rejecting runQwenBrainLoop propagated through
 * Promise.race BEFORE the trailing this.stop(), leaking every interval timer
 * and both sockets (fail-open shutdown).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { StreamerLifecycle } from '../poly-realtime-streamer-engine-lifecycle';

// Capture log output (the store imports the named logger).
const { loggerInfo } = vi.hoisted(() => ({ loggerInfo: vi.fn() }));
vi.mock('../../../shared/utils/logger', () => ({
  logger: { info: loggerInfo, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

/** Internal-shape accessor for the protected StreamerCore/Lifecycle fields. */
type LifecycleInternals = {
  store: SqlitePaperStore;
  stopped: boolean;
  timers: ReturnType<typeof setInterval>[];
  stop(): void;
};

type TestStreamerOpts = {
  /** Controls what runQwenBrainLoop does when start() races it. */
  brain?: 'hang' | 'resolve' | 'reject';
  brainError?: Error;
  refreshSigma?: 'ok' | 'reject';
  refreshUniverse?: 'ok' | 'reject';
};

/**
 * Test subclass: stubs every network/IO-touching layer method so start()
 * exercises ONLY the lifecycle orchestration. Call order is recorded in
 * `calls` for the ordering invariants. The 'hang' brain loop mirrors the
 * REAL loop's contract (poly-realtime-streamer-engine-brain.ts): it polls
 * `stopped` and exits when the engine is stopped, so an external stop()
 * always resolves start() — a stub that hung forever would test a contract
 * the production brain loop does not have.
 */
class TestStreamer extends StreamerLifecycle {
  readonly calls: string[] = [];
  private readonly brainMode: 'hang' | 'resolve' | 'reject';
  private readonly brainError: Error;
  private readonly refreshSigmaMode: 'ok' | 'reject';
  private readonly refreshUniverseMode: 'ok' | 'reject';

  constructor(store: SqlitePaperStore, opts: TestStreamerOpts = {}) {
    super(store, { silentLogs: true });
    this.brainMode = opts.brain ?? 'hang';
    this.brainError = opts.brainError ?? new Error('brain-loop-boom');
    this.refreshSigmaMode = opts.refreshSigma ?? 'ok';
    this.refreshUniverseMode = opts.refreshUniverse ?? 'ok';
  }

  protected override loadCachesFromStore(): void {
    this.calls.push('loadCaches');
    // Real behavior is store-read-only; stub keeps the test hermetic.
  }

  protected override async refreshSigmaAndSpots(): Promise<void> {
    this.calls.push('refreshSigma');
    if (this.refreshSigmaMode === 'reject') throw new Error('sigma-down');
  }

  protected override async refreshMarketUniverse(): Promise<void> {
    this.calls.push('refreshUniverse');
    if (this.refreshUniverseMode === 'reject') throw new Error('universe-down');
  }

  protected override connectPolymarketWs(): void {
    this.calls.push('connectPoly');
  }

  protected override connectBinanceWs(): void {
    this.calls.push('connectBinance');
  }

  protected override flushMtmSnapshot(): void {
    this.calls.push('flushMtm');
  }

  /**
   * MEDIUM-fix (review of c8913724): the REAL periodicMaintenance calls
   * autoMutatePrunedArms, which fetches the local Qwen LLM endpoint for any
   * pruned arm. A freshly seeded store has none, so I8 is hermetic today —
   * but a future tournament change that prunes an arm would make this suite
   * issue a real (slow, store-mutating) network call. Stub it to a no-op so
   * the lifecycle suite can NEVER reach the LLM, regardless of store state.
   * (`private` in StreamerMaintenance is compile-time only; cast to override.)
   */
  protected override autoMutatePrunedArms(): Promise<void> {
    return Promise.resolve();
  }

  protected override async runQwenBrainLoop(): Promise<void> {
    this.calls.push('brainLoop');
    if (this.brainMode === 'resolve') return;
    if (this.brainMode === 'reject') throw this.brainError;
    // 'hang': poll `stopped` like the real loop (while (!this.stopped)).
    while (!this.stopped) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

describe('StreamerLifecycle invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  /** Signal listeners present BEFORE each test, so we can assert full cleanup. */
  let sigintBefore: number;
  let sigtermBefore: number;
  /** Baseline listener references — the afterEach failsafe strips ONLY these-plus-one. */
  let sigintBaseline: NodeJS.SignalsListener[];
  let sigtermBaseline: NodeJS.SignalsListener[];

  beforeEach(() => {
    vi.useFakeTimers();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-lifecycle-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    sigintBefore = process.listenerCount('SIGINT');
    sigtermBefore = process.listenerCount('SIGTERM');
    sigintBaseline = process.listeners('SIGINT').slice();
    sigtermBaseline = process.listeners('SIGTERM').slice();
  });

  afterEach(() => {
    // Fail-safe: strip ONLY the listeners a test leaked (references not in
    // the baseline) so suites stay isolated WITHOUT touching baseline
    // handlers (e.g. vitest's own SIGINT hook).
    for (const [ev, baseline] of [
      ['SIGINT', sigintBaseline],
      ['SIGTERM', sigtermBaseline],
    ] as const) {
      for (const l of process.listeners(ev)) {
        if (!baseline.includes(l)) process.removeListener(ev, l);
      }
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const mk = (opts: TestStreamerOpts = {}): TestStreamer =>
    new TestStreamer(store, opts);

  const internals = (s: TestStreamer): LifecycleInternals => s as unknown as LifecycleInternals;

  /** Let all pending microtasks (allSettled, race resolution) drain. */
  const drain = async (): Promise<void> => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  };

  // ─── I1-I3: startup ordering ───────────────────────────────────────────────

  it('I1: seeds tournament strategies into the store before anything else', async () => {
    const s = mk({ brain: 'resolve' });
    await s.start();
    // ensureTournamentStrategies is the real seeding call — the store must
    // hold the default arms once start() has run.
    expect(store.listStrategies().length).toBeGreaterThan(0);
  });

  it('I2: loadCaches runs before any WS connect or brain loop', async () => {
    const s = mk({ brain: 'resolve' });
    await s.start();
    const order = s.calls;
    expect(order.indexOf('loadCaches')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('loadCaches')).toBeLessThan(order.indexOf('connectPoly'));
    expect(order.indexOf('loadCaches')).toBeLessThan(order.indexOf('brainLoop'));
  });

  it('I3: both refreshes complete before WS connect (allSettled barrier)', async () => {
    const s = mk({ brain: 'resolve' });
    await s.start();
    const order = s.calls;
    expect(order.indexOf('refreshSigma')).toBeLessThan(order.indexOf('connectPoly'));
    expect(order.indexOf('refreshUniverse')).toBeLessThan(order.indexOf('connectPoly'));
  });

  // ─── I4-I5: allSettled fail-soft refreshes ─────────────────────────────────

  it('I4: a rejecting refreshSigma does not abort start() nor skip refreshUniverse', async () => {
    const s = mk({ brain: 'resolve', refreshSigma: 'reject' });
    await expect(s.start()).resolves.toBeUndefined();
    expect(s.calls).toContain('refreshUniverse');
    expect(s.calls).toContain('connectPoly');
  });

  it('I5: a rejecting refreshUniverse does not abort start() nor skip refreshSigma', async () => {
    const s = mk({ brain: 'resolve', refreshUniverse: 'reject' });
    await expect(s.start()).resolves.toBeUndefined();
    expect(s.calls).toContain('refreshSigma');
    expect(s.calls).toContain('connectPoly');
  });

  // ─── I6-I7: WS connection policy ───────────────────────────────────────────

  it('I6: polymarket WS always connects', async () => {
    const s = mk({ brain: 'resolve' });
    await s.start();
    expect(s.calls).toContain('connectPoly');
  });

  it('I7: binance WS connects only when disableBinanceWs is false', async () => {
    const withBinance = mk({ brain: 'resolve' });
    // disableBinanceWs defaults to false -> connect.
    await withBinance.start();
    expect(withBinance.calls).toContain('connectBinance');

    const disabled = mk({ brain: 'resolve' });
    // Flip the protected flag the way the constructor option would.
    (disabled as unknown as { disableBinanceWs: boolean }).disableBinanceWs = true;
    await disabled.start();
    expect(disabled.calls).not.toContain('connectBinance');
    expect(disabled.calls).toContain('connectPoly');
  });

  // ─── I8: timer registration policy (behavioral: fire-and-observe) ──────────

  it('I8: default policy fires flush@15s, heartbeat@30s, news@45s, maintenance@60s', async () => {
    const s = mk({ brain: 'hang' });
    const flushSpy = vi.spyOn(s, 'flushMtmSnapshot' as never);
    const heartSpy = vi.spyOn(s, 'logHeartbeat' as never);
    const newsSpy = vi.spyOn(s, 'pollBreakingNewsDeltas' as never);
    const maintSpy = vi.spyOn(s, 'periodicMaintenance' as never);
    const p = s.start();
    await drain();
    expect(internals(s).timers.length).toBe(4);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(heartSpy).toHaveBeenCalledTimes(0);
    expect(newsSpy).toHaveBeenCalledTimes(0);
    expect(maintSpy).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(15_000); // t=30s
    expect(heartSpy).toHaveBeenCalledTimes(1);
    expect(newsSpy).toHaveBeenCalledTimes(0);
    expect(maintSpy).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(15_000); // t=45s
    expect(newsSpy).toHaveBeenCalledTimes(1);
    expect(maintSpy).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(15_000); // t=60s
    expect(maintSpy).toHaveBeenCalledTimes(1);

    // At t=60s the flush interval fired a 4th time AND periodicMaintenance
    // flushes MTM once more (maintenance.ts:18) — 5 total. Assert BEFORE
    // stop(): stop() would flush a 6th time (idempotent shutdown).
    expect(flushSpy).toHaveBeenCalledTimes(5);
    s.stop();
    // stop() alone does NOT resolve the stopPromise (only the duration timer
    // or a signal does) — emit SIGINT so the race settles and start() returns.
    process.emit('SIGINT');
    await p;
  });

  it('I8b: disableNews drops the 45s news interval (3 base timers only)', async () => {
    const s = mk({ brain: 'hang' });
    (s as unknown as { disableNews: boolean }).disableNews = true;
    const newsSpy = vi.spyOn(s, 'pollBreakingNewsDeltas' as never);
    const maintSpy = vi.spyOn(s, 'periodicMaintenance' as never);
    const p = s.start();
    await drain();
    expect(internals(s).timers.length).toBe(3);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(newsSpy).toHaveBeenCalledTimes(0);
    expect(maintSpy).toHaveBeenCalledTimes(1);

    s.stop();
    process.emit('SIGINT'); // resolve the stopPromise (see I8 note)
    await p;
  });

  // ─── I9-I10: runDurationMs timer ───────────────────────────────────────────

  it('I9: a positive runDurationMs schedules the finish timer and stops on fire', async () => {
    const s = mk({ brain: 'hang' });
    (s as unknown as { runDurationMs: number }).runDurationMs = 5_000;
    const p = s.start();
    await drain();
    const settled = vi.fn();
    void p.then(settled);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(settled).toHaveBeenCalled();
    expect(internals(s).stopped).toBe(true);
  });

  it('I10: zero/negative runDurationMs schedules NO finish timer (infinite run)', async () => {
    for (const dur of [0, -1]) {
      const s = mk({ brain: 'hang' });
      (s as unknown as { runDurationMs: number }).runDurationMs = dur;
      // Spy on setTimeout: the finish timer is the ONLY timeout start() may
      // schedule for a non-positive duration (the brain loop's own poll
      // timeouts are untracked and would inflate getTimerCount).
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const p = s.start();
      await drain();
      const finishTimeouts = timeoutSpy.mock.calls.filter(([, ms]) => ms === dur);
      expect(finishTimeouts.length).toBe(0);
      // External stop(): the real brain-loop contract exits on `stopped`,
      // so the race settles as soon as the stopPromise resolves. Emit SIGINT
      // (the only remaining resolver besides a duration timer, which must NOT
      // exist here) and let the loop drain.
      s.stop();
      process.emit('SIGINT');
      await vi.advanceTimersByTimeAsync(1_000);
      await p;
      expect(internals(s).stopped).toBe(true);
      timeoutSpy.mockRestore();
    }
  });

  // ─── I11-I12: signal handling ──────────────────────────────────────────────

  it('I11: SIGINT stops the engine exactly once and resolves start()', async () => {
    const s = mk({ brain: 'hang' });
    const stopSpy = vi.spyOn(s, 'stop');
    const p = s.start();
    await drain();
    process.emit('SIGINT');
    await p;
    expect(internals(s).stopped).toBe(true);
    // finish() is idempotent: the finally-path re-entry must NOT double-stop.
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('I12: SIGTERM stops the engine and resolves start()', async () => {
    const s = mk({ brain: 'hang' });
    const p = s.start();
    await drain();
    process.emit('SIGTERM');
    await p;
    expect(internals(s).stopped).toBe(true);
  });

  // ─── I13: brain-loop rejection must not leak (D3) ──────────────────────────

  it('I13: a rejecting brain loop propagates the error BUT still stops the engine', async () => {
    const boom = new Error('brain-loop-boom');
    const s = mk({ brain: 'reject', brainError: boom });
    const p = s.start();
    await expect(p).rejects.toBe(boom);
    // D3 regression: before the fix the trailing stop() was skipped on the
    // rejection path, leaking every interval + both sockets.
    expect(internals(s).stopped).toBe(true);
    expect(internals(s).timers.length).toBe(0);
  });

  // ─── I14: no listener/timer leak after start() settles (D1/D2) ─────────────

  it('I14a: signal listeners are removed after start() settles via the brain loop', async () => {
    const s = mk({ brain: 'resolve' });
    await s.start();
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  });

  it('I14b: signal listeners are removed after start() settles via the duration timer', async () => {
    const s = mk({ brain: 'hang' });
    (s as unknown as { runDurationMs: number }).runDurationMs = 1_000;
    const p = s.start();
    await drain();
    await vi.advanceTimersByTimeAsync(1_000);
    await p;
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  });

  it('I14c: the duration timeout is cleared when the brain loop finishes early (D2)', async () => {
    const s = mk({ brain: 'resolve' });
    (s as unknown as { runDurationMs: number }).runDurationMs = 60_000;
    const p = s.start();
    await drain();
    await p;
    // D2 regression: before the fix the 60s finish timeout stayed pending,
    // keeping the event loop alive long after the engine had stopped. After
    // start() settles the registry must be EMPTY: stop() cleared the 4
    // intervals, the 'resolve' brain loop returned immediately (no poll
    // timer), and the only possible leftover is the leaked duration timeout.
    expect(vi.getTimerCount()).toBe(0);
  });

  // ─── I15: stop() idempotency ───────────────────────────────────────────────

  it('I15: stop() is idempotent — double call flushes only once more at most', async () => {
    const s = mk({ brain: 'resolve' });
    await s.start();
    const t = internals(s);
    const flushesBefore = s.calls.filter((c) => c === 'flushMtm').length;
    t.stop(); // second call must be a no-op
    t.stop();
    const flushesAfter = s.calls.filter((c) => c === 'flushMtm').length;
    expect(flushesAfter).toBe(flushesBefore);
  });
});