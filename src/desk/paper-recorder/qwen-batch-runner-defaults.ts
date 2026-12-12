/**
 * Qwen Batch Runner — resolved configuration defaults companion
 * (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts.
 */

import type { QwenBatchOptions } from './qwen-batch-runner-types';

export const DEFAULT_LLM_URL = 'http://127.0.0.1:8088/v1';
export const DEFAULT_LLM_MODEL = 'Qwen4-35B-A3B';

/** Merge caller options with env overrides and hard defaults. */
export function resolveDefaults(opts: QwenBatchOptions) {
  return {
    llmUrl:
      opts.llmUrl ??
      process.env['LLM_QWEN_URL'] ??
      process.env['LLM_PRIMARY_URL'] ??
      DEFAULT_LLM_URL,
    llmModel:
      opts.llmModel ??
      process.env['LLM_QWEN_MODEL'] ??
      process.env['LLM_PRIMARY_MODEL'] ??
      DEFAULT_LLM_MODEL,
    maxMarkets: opts.maxMarkets ?? 24,
    deepK: opts.deepK ?? 8,
    minVolume24h: opts.minVolume24h ?? 10_000,
    minLiquidity: opts.minLiquidity ?? 5_000,
    maxSpread: opts.maxSpread ?? 0.04,
    minEdge: opts.minEdge ?? 0.055,
    minConfidence: opts.minConfidence ?? 0.65,
    maxDaysToExpiry: opts.maxDaysToExpiry ?? 45,
    maxOpenPositions: opts.maxOpenPositions ?? 20,
    bankrollUsd: opts.bankrollUsd ?? 1_000,
    maxTradeUsd: opts.maxTradeUsd ?? 50,
    minTradeUsd: opts.minTradeUsd ?? 10,
    source: opts.source ?? 'qwen',
    strategy: opts.strategy ?? 'qwen-calibration-v1',
    dryRun: opts.dryRun ?? false,
    enableNews: opts.enableNews ?? true,
    now: opts.now ?? Date.now(),
  };
}