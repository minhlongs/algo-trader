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
}