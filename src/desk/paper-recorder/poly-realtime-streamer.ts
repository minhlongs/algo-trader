/**
 * PolyKit v3 — Real-Time Continuous Polymarket Multi-Bot Streaming Engine.
 *
 * Replaces 10-minute cron polling with continuous dual-WebSocket event-driven
 * paper execution backed by live Polymarket L2 orderbooks (`POST /books`) and
 * serial 1-slot Qwen 4 (`:8089`) fair-value calibration:
 *   - Bot 1 (`fair-value-sniper`): <500ms fill when WS ask crosses Qwen fair_prob_yes.
 *   - Bot 2 (`barrier-vol-quant`): real-time crypto spot + realized sigma first-passage
 *     mismatch firing on Binance/Polymarket WS ticks.
 *   - Bot 3 (`overreaction-fade` / `ws-shock-detector`): 5m rolling WS shock -> P1 Qwen.
 *   - Bot 4 (Continuous Qwen 4 Brain + 45s News Delta + autoresearch Mutator): feeds
 *     `poly_fair_values`, executes immediate entries on edge, re-audits adverse open
 *     positions (`clv <= -1000 bps`), and evolves pruned arms.
 *
 * Paper money only ($1,000 paper bankroll in data/paper-trades.db; zero live keys).
 *
 * Modularization (EVERGREEN-MOD-POLY-REALTIME-STREAMER, wave 43): this 2771-LOC
 * monolith was split into cohesive kebab-case companions holding verbatim code:
 *   - `poly-realtime-streamer-types.ts`        — core WS/entry/guard/tracked-market types
 *   - `poly-realtime-streamer-watch-types.ts`  — streamer options, watch-sensor + handoff contracts
 *   - `poly-realtime-streamer-quant.ts`        — PM-03 guard, normCdf, barrier math, clamp/round
 *   - `poly-realtime-streamer-risk-guards.ts`  — PM-05 CLV, PM-04 barrier dupes, PM-01 edge cap
 *   - `poly-realtime-streamer-ws.ts`           — endpoint URLs, WS payload parse, REST fetchers
 *   - `poly-realtime-streamer-entry-gate.ts`   — atomic L2-verified paper entry gate
 *   - `poly-realtime-streamer-handoff.ts`      — cross-session handoff reader/writer
 *   - `poly-realtime-streamer-fair-value.ts`   — armMarketFairValue calibration/persistence
 *   - `poly-realtime-streamer-engine.ts`       — PolyRealtimeStreamer class + watch sensor
 *
 * This module is now a pure re-export barrel: 100% of the original public API
 * (44 functions, classes, constants and types) is preserved unchanged, so every
 * existing caller (`paper-recorder-commands.ts`, `poly-desk-cockpit-data.ts`,
 * `poly-binh-phap-basket.ts`, `poly-binh-phap-ambush.ts`, `poly-western-alpha.ts`)
 * keeps working without edits. Zero behavior change.
 */

// ── Data plane (endpoints, WS payload normalization, REST fetchers) ──────────
export {
  BINANCE_WS_URL,
  POLY_WS_URL,
  fetchBatchClobBooks,
  parseWsPayload,
} from './poly-realtime-streamer-ws';

// ── Core shared types (WS updates, entry contracts, guard + tracked-market shapes) ──
export type {
  BatchBooksFetcher,
  BookSnapshot,
  CryptoBarrierSpec,
  EntryCandidate,
  EntryGateOptions,
  EntryOutcome,
  ShortHorizonBarrierGuard,
  WsBookUpdate,
} from './poly-realtime-streamer-types';

// ── Watch-sensor / streamer-options / handoff type contracts ─────────────────
export type {
  ArmFairValueInput,
  PolyRunMode,
  PolySessionHandoff,
  PolySkipEntry,
  PolyStreamerOptions,
  WatchAdverseAlert,
  WatchBotExecution,
  WatchCandidateBrief,
  WatchSensorOptions,
  WatchSensorReport,
  WatchTriggerEvent,
  WritePolyHandoffInput,
} from './poly-realtime-streamer-watch-types';

// ── Quant primitives (PM-03 guard, PM-LIVE-EEAM1 long-horizon guard, PM-LIVE-R9N34 mid-horizon guard, normal CDF, barrier math) ──
export {
  candidateHoursLeft,
  computeCryptoBarrierProbYes,
  LONG_HORIZON_BARRIER_EDGE_HAIRCUT,
  LONG_HORIZON_BARRIER_HOURS,
  LONG_HORIZON_BARRIER_TOLERANCE_HOURS,
  MID_HORIZON_BARRIER_EDGE_HAIRCUT,
  MID_HORIZON_BARRIER_HOURS,
  normCdf,
  parseCryptoBarrierSpec,
  resolveShortHorizonBarrierGuard,
  SHORT_HORIZON_BARRIER_EDGE_HAIRCUT,
  SHORT_HORIZON_BARRIER_HOURS,
  SHORT_HORIZON_BARRIER_MAX_USD,
} from './poly-realtime-streamer-quant';

// ── Deterministic risk guards (PM-05, PM-04, PM-01) ──────────────────────────
export {
  EARLY_WARNING_CLV_BPS,
  extractBarrierSignature,
  hasDuplicateBarrierStrike,
  isWeatherEnsembleCdfThesis,
  MAX_PLAUSIBLE_RAW_EDGE,
  MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE,
  validateThesisSideConsistency,
  WEATHER_ENSEMBLE_CDF_MAX_STAKE_USD,
} from './poly-realtime-streamer-risk-guards';

// ── Atomic L2-verified entry gate ────────────────────────────────────────────
export { attemptLiveOrderbookEntry } from './poly-realtime-streamer-entry-gate';

// ── ALPHA-02: Jon-Becker favorite-longshot calibration guard ─────────────────
// Enforced inside `attemptLiveOrderbookEntry` (entry-gate companion, wave 44+).
// Re-exported here so the barrel surface exposes the guard itself (callers can
// pre-screen candidates before invoking the entry gate; detector parity).
export {
  evaluateLongshotCalibrationGuard,
  formatLongshotCalibrationLine,
} from './poly-longshot-guard';

// ── Cross-session handoff contract ───────────────────────────────────────────
export {
  DEFAULT_POLY_HANDOFF_PATH,
  readPolySessionHandoff,
  writePolySessionHandoff,
} from './poly-realtime-streamer-handoff';

// ── PM-LIVE-LINTER (wave 90): live-loop starvation-mode constants ────────────
export {
  DAILY_RESOLVING_CALIBRATION_FLOOR_USD,
  DAILY_RESOLVING_UNIVERSE_FLOOR_USD,
  L4_ZERO_STREAK_THRESHOLD,
  resolveStarvationMode,
} from './poly-realtime-streamer-starvation';

// ── Fair-value arming ────────────────────────────────────────────────────────
export { armMarketFairValue } from './poly-realtime-streamer-fair-value';

// ── Engine core (streamer class + zero-LLM watch sensor) ─────────────────────
export { PolyRealtimeStreamer, runRealtimeWatchSensor } from './poly-realtime-streamer-engine';
