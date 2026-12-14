/**
 * Lifecycle layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds `start()`: the
 * continuous run entry point that seeds tournaments, loads caches, connects
 * both WebSockets, registers the periodic timers, and races the Qwen brain
 * loop against a stop promise. Lives at the TOP of the mixin chain because
 * start() references downstream layers (brain + maintenance). Body verbatim
 * from poly-realtime-streamer-engine.ts.
 */
import { ensureTournamentStrategies } from './strategy-tournament';
import { StreamerWatch } from './poly-realtime-streamer-engine-watch';

export class StreamerLifecycle extends StreamerWatch {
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
    this.writeHeartbeat(now);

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

    // D1+D2+D3 fix (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN): ONE
    // idempotent `finish` owns the ENTIRE teardown — stop(), signal-listener
    // removal, and duration-timeout clearing — and runs whichever racer wins:
    //   - D1: the `process.once` handlers used to leak when start() settled
    //     via the brain loop or the duration timer (stale handlers kept the
    //     event loop alive and could stop the WRONG generation on re-start);
    //   - D2: the runDurationMs timeout used to stay pending when the brain
    //     loop finished early, pinning the CLI process open for the full
    //     duration after the engine had stopped;
    //   - D3: a rejecting brain loop used to propagate through Promise.race
    //     BEFORE the trailing stop(), leaking every interval timer and both
    //     sockets (fail-open shutdown). The finally below now routes through
    //     finish, so the error still propagates AFTER full cleanup.
    let durationTimer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;
    let settleStopPromise: (() => void) | null = null;
    // `finish` is THE registered listener (process.once) AND the teardown
    // entry point, so removeListener('SIGINT', finish) actually detaches it
    // (an arrow-wrapper would NOT match and would silently leak). Idempotent
    // via `finished`: stop() is guarded, resolve() is a no-op once settled,
    // and the finally-path re-entry is a no-op.
    const finish = (): void => {
      if (finished) return;
      finished = true;
      process.removeListener('SIGINT', finish);
      process.removeListener('SIGTERM', finish);
      if (durationTimer !== null) {
        clearTimeout(durationTimer);
        durationTimer = null;
      }
      this.stop();
      settleStopPromise?.();
    };
    const stopPromise = new Promise<void>((resolve) => {
      settleStopPromise = resolve;
      if (this.runDurationMs && this.runDurationMs > 0) {
        durationTimer = setTimeout(finish, this.runDurationMs);
      }
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });

    try {
      await Promise.race([this.runQwenBrainLoop(), stopPromise]);
    } finally {
      // Idempotent: a no-op when finish() already ran via signal/duration.
      finish();
    }
  }
}
