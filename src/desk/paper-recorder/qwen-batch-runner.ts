/**
 * Qwen Batch Runner (Turbo V2) — public barrel (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Standalone Polymarket paper-trading scanner for direct Colab / local
 * OpenAI-compatible Qwen endpoints (default: http://127.0.0.1:8088/v1, model
 * Qwen4-35B-A3B) without requiring Postgres or NATS. Each cycle executes a
 * 2-stage funnel:
 *   0. Settle any resolved open trades in data/paper-trades.db via CLOB API.
 *   1. Parallel multi-page Gamma sweep (300 top-volume active markets) filtered
 *      down to tight-spread binary Yes/No markets, enriched with live breaking
 *      news RSS headlines (15m cache).
 *   2. Fast non-thinking batch triage selecting top `deepK` catalyst markets.
 *   3. Deep 4096-token calibration per finalist (with zero-drop non-thinking
 *      retry fallback) + spread-aware executable ask edge gate + Quarter-Kelly sizing.
 *
 * The original 1036-LOC implementation was split into focused companions; this
 * file re-exports 100% of the original public surface verbatim so every caller
 * (CLI paper-recorder commands, realtime streamer engine companions, tests)
 * keeps working against `./qwen-batch-runner` unchanged:
 *
 * - qwen-batch-runner-types.ts        — 12 public interfaces/types
 * - qwen-batch-runner-defaults.ts     — resolveDefaults + LLM endpoint defaults
 * - qwen-batch-runner-gamma.ts        — Gamma sweep + strict binary-market filter
 * - qwen-batch-runner-news.ts         — Google News RSS enrichment + keyword extraction
 * - qwen-batch-runner-triage.ts       — Stage 2 fast non-thinking batch triage
 * - qwen-batch-runner-calibration.ts  — Stage 3 deep calibration + JSON parsing
 * - qwen-batch-runner-sizing.ts       — executable entry pricing + Quarter-Kelly
 * - qwen-batch-runner-cycle.ts        — runQwenBatchCycle orchestrator
 * - qwen-batch-runner-radar.ts        — zero-LLM market radar + Coinbase spots
 */

export type {
  NewsHeadline,
  GammaBinaryMarket,
  CalibrationVerdict,
  EvaluationAction,
  MarketEvaluationItem,
  QwenBatchOptions,
  QwenBatchCycleReport,
  CryptoSpotSnapshot,
  MarketRadarCandidate,
  MarketRadarOptions,
  MarketRadarReport,
} from './qwen-batch-runner-types';

export { resolveDefaults, DEFAULT_LLM_URL, DEFAULT_LLM_MODEL } from './qwen-batch-runner-defaults';
export { parseGammaMarkets, fetchLiquidBinaryMarkets } from './qwen-batch-runner-gamma';
export {
  extractSearchKeywords,
  fetchMarketNewsHeadlines,
  enrichMarketsWithNews,
} from './qwen-batch-runner-news';
export { computeCatalystScore, createFastTriageRunner } from './qwen-batch-runner-triage';
export { parseCalibrationJson, createQwenCalibrator } from './qwen-batch-runner-calibration';
export { computeExecutableEntry, computeQuarterKellySize } from './qwen-batch-runner-sizing';
export { runQwenBatchCycle } from './qwen-batch-runner-cycle';
export { fetchCryptoSpotPrices, runMarketRadar } from './qwen-batch-runner-radar';