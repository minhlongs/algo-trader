/**
 * Engine entrypoint for the PolyKit real-time streamer family
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). The 1586-LOC monolith was
 * modularized into a linear mixin chain, each companion under the 320-LOC
 * threshold:
 *   StreamerCore → StreamerUniverse → StreamerExecution → StreamerTick →
 *   StreamerWs → StreamerBrain → StreamerMaintenance → StreamerWatch →
 *   StreamerLifecycle
 * `PolyRealtimeStreamer` keeps its exact public surface (constructor, start,
 * stop, registerTrackedMarket, handlePolymarketMessage, flushPendingOps,
 * runWatchWindow) by extending the chain; `runRealtimeWatchSensor` stays here
 * because it instantiates `PolyRealtimeStreamer` (keeping it out of the
 * companions would create a circular import). The barrel
 * poly-realtime-streamer.ts re-exports both names 100% unchanged.
 */
import { StreamerLifecycle } from './poly-realtime-streamer-engine-lifecycle';
import type { SqlitePaperStore } from './sqlite-paper-store';
import type { WatchSensorOptions, WatchSensorReport } from './poly-realtime-streamer-watch-types';

/**
 * Continuous PolyKit real-time multi-bot engine. All behavior lives in the
 * mixin companions above; this subclass exists to preserve the historical
 * public export name and constructor signature.
 */
export class PolyRealtimeStreamer extends StreamerLifecycle {}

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