/**
 * Qwen Batch Runner — cycle runner companion
 * (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts.
 */

import type { SqlitePaperStore } from './sqlite-paper-store';
import { resolveOpenPaperTrades } from './resolution-tracker';
import { inferMarketTheme } from './poly-desk-inspector';
import type { GammaBinaryMarket, QwenBatchCycleReport, QwenBatchOptions } from './qwen-batch-runner-types';
import { resolveDefaults } from './qwen-batch-runner-defaults';
import { fetchLiquidBinaryMarkets } from './qwen-batch-runner-gamma';
import { enrichMarketsWithNews, fetchMarketNewsHeadlines } from './qwen-batch-runner-news';
import { createFastTriageRunner } from './qwen-batch-runner-triage';
import { createQwenCalibrator } from './qwen-batch-runner-calibration';
import { computeExecutableEntry, computeQuarterKellySize } from './qwen-batch-runner-sizing';

export async function runQwenBatchCycle(
  store: SqlitePaperStore,
  opts: QwenBatchOptions = {},
): Promise<QwenBatchCycleReport> {
  const cfg = resolveDefaults(opts);
  const resolution = await resolveOpenPaperTrades(store, {
    fetcher: opts.resolutionFetcher,
    now: cfg.now,
  });

  const openBefore = store.countOpen();
  const remainingSlots = Math.max(0, cfg.maxOpenPositions - openBefore);
  const baseReport: QwenBatchCycleReport = {
    timestamp: new Date(cfg.now).toISOString(),
    resolution,
    openBefore,
    openLimitReached: remainingSlots === 0,
    candidatesFetched: 0,
    newsEnrichedCount: 0,
    triagedCount: 0,
    marketsEvaluated: 0,
    recorded: 0,
    signalsFound: 0,
    items: [],
  };

  if (remainingSlots === 0) {
    return baseReport;
  }

  const fetched = opts.marketFetcher
    ? await opts.marketFetcher()
    : await fetchLiquidBinaryMarkets(cfg);
  baseReport.candidatesFetched = fetched.length;

  const candidates = fetched
    .filter((m) => !store.hasOpenTradeForMarket(m.conditionId))
    .slice(0, cfg.maxMarkets);

  // Skip live Google News HTTP calls during offline unit tests where marketFetcher is injected
  const shouldFetchNews =
    cfg.enableNews &&
    (opts.newsFetcher !== undefined || opts.marketFetcher === undefined);
  if (shouldFetchNews && candidates.length > 0) {
    const nFetcher =
      opts.newsFetcher ?? ((m: GammaBinaryMarket) => fetchMarketNewsHeadlines(m, cfg.now));
    baseReport.newsEnrichedCount = await enrichMarketsWithNews(candidates, nFetcher);
  }

  const triageFn =
    opts.triageRunner ?? createFastTriageRunner({ llmUrl: cfg.llmUrl, llmModel: cfg.llmModel });
  const finalists =
    candidates.length > cfg.deepK ? await triageFn(candidates, cfg.deepK) : candidates;
  baseReport.triagedCount = finalists.length;

  const calibrator =
    opts.llmCalibrator ??
    createQwenCalibrator({ llmUrl: cfg.llmUrl, llmModel: cfg.llmModel, now: cfg.now });

  let openSlotsUsed = 0;
  for (const m of finalists) {
    if (openSlotsUsed >= remainingSlots) break;

    const est = await calibrator(m);
    baseReport.marketsEvaluated++;

    if (!est) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: null,
        confidence: null,
        edge: null,
        side: null,
        sizeUsd: null,
        action: 'llm-failed',
        reasoning: 'LLM returned null/invalid JSON',
      });
      continue;
    }

    const exec = computeExecutableEntry(m, est.probability);
    const displayEdge = Math.max(0, exec.netEdge);

    if (est.confidence < cfg.minConfidence) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: est.probability,
        confidence: est.confidence,
        edge: displayEdge,
        side: null,
        sizeUsd: null,
        action: 'low-confidence',
        reasoning: est.reasoning,
      });
      continue;
    }

    if (exec.netEdge < cfg.minEdge) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: est.probability,
        confidence: est.confidence,
        edge: displayEdge,
        side: null,
        sizeUsd: null,
        action: 'no-edge',
        reasoning: est.reasoning,
      });
      continue;
    }

    const sizeUsd = computeQuarterKellySize(
      exec.pWin,
      exec.entryPrice,
      cfg.bankrollUsd,
      cfg.minTradeUsd,
      cfg.maxTradeUsd,
    );

    if (sizeUsd <= 0) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: est.probability,
        confidence: est.confidence,
        edge: displayEdge,
        side: exec.side,
        sizeUsd: 0,
        action: 'no-edge',
        reasoning: est.reasoning,
      });
      continue;
    }

    baseReport.signalsFound++;
    if (cfg.dryRun) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: est.probability,
        confidence: est.confidence,
        edge: displayEdge,
        side: exec.side,
        sizeUsd,
        action: 'dry-run-signal',
        reasoning: est.reasoning,
      });
      continue;
    }

    const id = `qwen-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    store.record({
      id,
      marketId: m.conditionId,
      side: exec.side,
      sizeUsd,
      entryPrice: exec.entryPrice,
      strategy: cfg.strategy,
      source: cfg.source,
      confidence: est.confidence,
      estProb: est.probability,
      thesis: est.reasoning,
      theme: inferMarketTheme(m.question, m.description),
      createdAt: cfg.now,
    });
    baseReport.recorded++;
    openSlotsUsed++;

    baseReport.items.push({
      conditionId: m.conditionId,
      question: m.question,
      yesPrice: m.yesPrice,
      estimatedProbability: est.probability,
      confidence: est.confidence,
      edge: displayEdge,
      side: exec.side,
      sizeUsd,
      action: 'recorded',
      reasoning: est.reasoning,
    });
  }

  return baseReport;
}