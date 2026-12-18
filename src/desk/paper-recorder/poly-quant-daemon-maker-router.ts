/**
 * poly-quant-daemon-maker-router.ts — 100% Maker-Only Entry Router for Direct Qwen4 Quant Daemon.
 *
 * Replaces Taker market sweeps in `StreamerExecution.fireEntryFromBot` when `makerOnly: true`:
 *   1. Enforces anchor-arm active gating (`DEFAULT_ANCHOR_ACTIVE_ARMS`); non-anchor arms record
 *      shadow-only maker telemetry without risking active paper capital.
 *   2. Applies Bayesian probability shrinkage toward live market mid + walk-forward Brier
 *      reliability penalty before edge & Quarter-Kelly sizing.
 *   3. Rejects UMA HIGH traps, implausible raw edges (>35%), thesis-side inversions, Jon-Becker
 *      calibration failures, correlated macro cluster pile-ups, and Devil's Advocate KILL/ERROR
 *      verdicts fail-closed.
 *   4. Places 0%-fee resting post-only Maker Ambushes (`placeMakerAmbush`) strictly below live
 *      CLOB bestAsk, sized by WarPosture + Bandit + Quarter-Kelly.
 */

import type { BrierObservation } from './poly-brier-calibration';
import { resolveEffectiveBankrollUsd } from './poly-binh-phap-engine';
import {
  computeCompetitiveAmbushLimitPrice,
  currentPostureForStore,
  hasOpenNonBenchmarkShadowTrade,
  listMakerAmbushes,
  placeMakerAmbush,
} from './poly-binh-phap-ambush';
import {
  computeBestBid,
  inferMarketTheme,
  scanUmaResolutionTraps,
} from './poly-desk-inspector';
import { HARD_SUBJECTIVE_WORDING_RE } from './poly-desk-inspector-types';
import { runDevilReview, type RunDevilReviewOpts, type RunDevilReviewResult } from './poly-devil-review';
import { evaluateClusterExposure, type ExposureNode } from './poly-exposure-graph';
import { checkMakerCalibrationFloor, computeReferenceMid, evaluateLongshotCalibrationGuard } from './poly-longshot-guard';
import { shrinkProbabilityToMid } from './poly-quant-daemon-calibration';
import { round4 } from './poly-realtime-streamer-quant';
import {
  isWeatherEnsembleCdfThesis,
  MAX_PLAUSIBLE_RAW_EDGE,
  MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE,
  validateThesisSideConsistency,
  WEATHER_ENSEMBLE_CDF_MAX_STAKE_USD,
} from './poly-realtime-streamer-risk-guards';
import type {
  BatchBooksFetcher,
  EntryCandidate,
  EntryOutcome,
} from './poly-realtime-streamer-types';
import { fetchBatchClobBooks } from './poly-realtime-streamer-ws';
import {
  evaluateDualShadowFill,
  FAVORITE_ONLY_MIN_ENTRY_PRICE,
  FAVORITE_ONLY_QUANT_ARMS,
  isNegativeClvMakerArmEnabled,
  QUANT_MATH_DEVIL_EXEMPT_ARMS,
  SPORTS_FLB_MAX_PRICE,
  SPORTS_FLB_MIN_PRICE,
  UNCAPPED_REA_SHADOW_ARMS,
} from './poly-rea-fast-fail';
import { calcTakerFee, classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import { lookupUmaSemanticCache } from './poly-uma-semantic-cache';
import { computeDisplayedDepthUsd } from './poly-vwap-book-walker';
import type { SqlitePaperStore } from './sqlite-paper-store';

/** Arms backed by hard external anchors or verified positive CLV eligible for active paper capital. */
export const DEFAULT_ANCHOR_ACTIVE_ARMS = [
  'barrier-vol-quant',
  'cross-venue-price-transfer',
  'weather-metar',
] as const;

export type DaemonDevilReviewer = (opts: RunDevilReviewOpts) => Promise<RunDevilReviewResult>;

export interface MakerDaemonRouterOptions {
  readonly now?: number;
  readonly minEdge?: number;
  readonly minConfidence?: number;
  readonly bankrollUsd?: number;
  readonly activeAnchorArms?: readonly string[];
  readonly enableResearchMakers?: boolean;
  readonly cooldownMap?: Map<string, { at: number; pYes: number }>;
  readonly batchBooksFetcher?: BatchBooksFetcher;
  readonly devilReviewer?: DaemonDevilReviewer;
  readonly llmUrl?: string;
  readonly llmApiKey?: string;
  readonly llmModel?: string;
}

export const MIN_EXEC_FILL_PROB = 0.05;
export const MAX_BOOK_DEPTH_FRACTION = 0.5;

/**
 * Estimate maker execution fill probability `p_exec ∈ [0.05, 1.0]` from book spread
 * and displayed order-book depth relative to target order size.
 */
export function estimateExecutionFillProb(
  spread: number | null,
  displayedDepthUsd: number,
  targetOrderUsd: number,
): number {
  const spreadFactor =
    spread !== null && Number.isFinite(spread) && spread >= 0
      ? Math.max(0.1, Math.min(1.0, 1 - spread / 0.1))
      : 0.5;
  const depthFactor =
    Number.isFinite(displayedDepthUsd) && displayedDepthUsd > 0
      ? Math.min(1.0, displayedDepthUsd / Math.max(10, targetOrderUsd * 2))
      : MIN_EXEC_FILL_PROB;
  return Math.max(MIN_EXEC_FILL_PROB, Math.min(1.0, spreadFactor * depthFactor));
}

export interface ExecutionRiskKellyResult {
  readonly sizeUsd: number;
  readonly pExec: number;
  readonly kellyMultiplier: number;
  readonly depthCapUsd: number;
}

/**
 * Apply Modified Execution-Risk Kelly multiplier `sqrt(p_exec)` (with `p_exec ∈ [0.05, 1.0]`)
 * and enforce a hard cap at `<= 50%` of displayed order-book depth (`displayedDepthUsd * 0.5`).
 */
export function applyExecutionRiskKellySizing(params: {
  readonly kellyRawUsd: number;
  readonly maxStakeUsd: number;
  readonly minStakeUsd?: number;
  readonly pExec: number;
  readonly displayedDepthUsd: number;
}): ExecutionRiskKellyResult {
  const pExec = Math.max(
    MIN_EXEC_FILL_PROB,
    Math.min(1.0, Number.isFinite(params.pExec) ? params.pExec : 0.5),
  );
  const kellyMultiplier = Math.sqrt(pExec);
  const scaledKelly = Math.round(params.kellyRawUsd * kellyMultiplier * 100) / 100;
  const hasDepth = Number.isFinite(params.displayedDepthUsd) && params.displayedDepthUsd > 0;
  const depthCapUsd = hasDepth
    ? Math.round(params.displayedDepthUsd * MAX_BOOK_DEPTH_FRACTION * 100) / 100
    : params.maxStakeUsd;
  const hardCap = Math.min(params.maxStakeUsd, depthCapUsd);
  const minStake = params.minStakeUsd ?? 10;
  const sizeUsd =
    hardCap < minStake
      ? Math.max(0, hardCap)
      : Math.max(minStake, Math.min(hardCap, scaledKelly));
  return { sizeUsd, pExec, kellyMultiplier, depthCapUsd };
}

/** Determine whether a strategy arm may deploy active paper capital or must stay shadow-only. */
export function resolveDaemonEntryMode(
  strategyArm: string,
  activeAnchorArms: readonly string[] = DEFAULT_ANCHOR_ACTIVE_ARMS,
): 'active' | 'shadow' {
  const norm = String(strategyArm || '').trim().toLowerCase();
  const allowed = activeAnchorArms.map((a) => String(a).trim().toLowerCase());
  return allowed.includes(norm) ? 'active' : 'shadow';
}

function computeBestAsk(rawAsks: Array<{ price: string | number }> = []): number | null {
  let best = Number.POSITIVE_INFINITY;
  for (const lv of rawAsks) {
    const p = Number(lv.price);
    if (Number.isFinite(p) && p > 0 && p < 1 && p < best) best = p;
  }
  return Number.isFinite(best) ? best : null;
}

function parseResolvedOutcomeBinary(raw: unknown): 0 | 1 | null {
  if (raw === 1 || raw === '1' || raw === 'YES' || raw === 'yes') return 1;
  if (raw === 0 || raw === '0' || raw === 'NO' || raw === 'no') return 0;
  return null;
}

function collectRecentBrierObservations(store: SqlitePaperStore): BrierObservation[] {
  const closed = store.list({ status: 'closed', limit: 200 });
  const obs: BrierObservation[] = [];
  for (const t of closed) {
    const outcome = parseResolvedOutcomeBinary(t.resolved_outcome);
    if (
      outcome !== null &&
      typeof t.est_prob === 'number' &&
      Number.isFinite(t.est_prob) &&
      t.est_prob > 0 &&
      t.est_prob < 1
    ) {
      const mktYes =
        Number.isFinite(t.entry_price) && t.entry_price > 0 && t.entry_price < 1
          ? t.side === 'YES'
            ? t.entry_price
            : 1 - t.entry_price
          : null;
      obs.push({ prob: t.est_prob, outcome, marketProb: mktYes });
    }
  }
  return obs;
}

/**
 * Route a real-time streamer candidate into a 0%-fee resting Maker Ambush (active anchor arms)
 * or shadow paper record (unanchored arms). Never crosses the spread as a Taker.
 */
export async function attemptMakerOnlyDaemonEntry(
  store: SqlitePaperStore,
  candidate: EntryCandidate,
  opts: MakerDaemonRouterOptions = {},
): Promise<EntryOutcome> {
  const now = opts.now ?? Date.now();
  const minEdge = opts.minEdge ?? 0.05;
  const minConfidence = opts.minConfidence ?? 0.62;
  const armName = String(candidate.strategyArm || 'unknown').trim().toLowerCase();

  if (!isNegativeClvMakerArmEnabled(armName, { enableResearchMakers: opts.enableResearchMakers })) {
    return {
      entered: false,
      reason: `paused_negative_clv_maker_arm (${armName}; set POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS=1 to opt in)`,
    };
  }

  if (!Number.isFinite(candidate.pYes) || candidate.pYes <= 0.01 || candidate.pYes >= 0.99) {
    return { entered: false, reason: `invalid pYes=${candidate.pYes}` };
  }
  if (!Number.isFinite(candidate.confidence) || candidate.confidence < minConfidence) {
    return { entered: false, reason: `confidence ${candidate.confidence} < ${minConfidence}` };
  }

  const mode = resolveDaemonEntryMode(armName, opts.activeAnchorArms ?? DEFAULT_ANCHOR_ACTIVE_ARMS);
  const uma = scanUmaResolutionTraps(candidate.question, candidate.description, candidate.endDateIso, now);
  // Polymarket sports/esports match descriptions routinely append standard fallback boilerplate
  // ("Otherwise, this market will resolve based on a consensus of credible reporting"), which hits
  // SUBJECTIVE_WORDING. Exempt only that boilerplate for shadow `sports-flb-passive-maker` while
  // still blocking hard subjective terms (`HARD_SUBJECTIVE_WORDING_RE`) and preserving 100% strict
  // UMA HIGH vetoes for all active arms.
  const hasHardSubjectiveWording = HARD_SUBJECTIVE_WORDING_RE.test(
    `${candidate.question}\n${candidate.description ?? ''}`,
  );
  const umaOnlyBenignSportsFlb =
    mode === 'shadow' &&
    armName === 'sports-flb-passive-maker' &&
    !hasHardSubjectiveWording &&
    uma.flags.every(
      (f) => f.code === 'IMMINENT_EXPIRY_24H' || f.code === 'TIMEZONE_CUTOFF' || f.code === 'SUBJECTIVE_WORDING',
    );
  const umaOnlyImminentRea =
    (mode === 'shadow' &&
      UNCAPPED_REA_SHADOW_ARMS.has(armName) &&
      uma.flags.every((f) => f.code === 'IMMINENT_EXPIRY_24H' || f.code === 'TIMEZONE_CUTOFF')) ||
    umaOnlyBenignSportsFlb;
  if (uma.riskLevel === 'HIGH' && !umaOnlyImminentRea) {
    return { entered: false, reason: `UMA HIGH veto (${uma.flags.map((f) => f.code).join(',')})` };
  }

  // <1ms SQLite lookup for offline Qwen 4 semantic UMA audit (cache miss enqueues non-blocking)
  const semanticUma = lookupUmaSemanticCache(store.getDb(), {
    conditionId: candidate.conditionId,
    question: candidate.question,
    description: candidate.description,
    nowMs: now,
  });
  if (semanticUma.veto) {
    return { entered: false, reason: semanticUma.reason };
  }

  const cooldownKey = `${candidate.conditionId}:${mode}`;
  const prevCd = opts.cooldownMap?.get(cooldownKey);
  if (prevCd && now - prevCd.at < 15 * 60_000 && Math.abs(candidate.pYes - prevCd.pYes) < 0.04) {
    return { entered: false, reason: 'cooldown active' };
  }

  const fetcher = opts.batchBooksFetcher ?? fetchBatchClobBooks;
  const books = await fetcher([candidate.yesTokenId, candidate.noTokenId]);
  const yesBook = books.get(candidate.yesTokenId);
  const noBook = books.get(candidate.noTokenId);
  const yesBid = computeBestBid(yesBook?.bids ?? []);
  const yesAsk = computeBestAsk(yesBook?.asks);
  const noAsk = computeBestAsk(noBook?.asks);
  if (yesAsk === null && noAsk === null) {
    return { entered: false, reason: 'no live CLOB asks available' };
  }

  // Bayesian shrinkage toward live YES mid + walk-forward Brier reliability damping
  const isUncappedReaArm = UNCAPPED_REA_SHADOW_ARMS.has(armName);
  const yesMarketMid = computeReferenceMid(yesBid, yesAsk) ?? yesAsk;
  let effectivePYes = isUncappedReaArm
    ? candidate.pYes
    : shrinkProbabilityToMid({
        rawPYes: candidate.pYes,
        marketMid: yesMarketMid,
        strategyArm: armName,
        hasPrimarySourceOracle: candidate.hasPrimarySourceOracle,
        brierObservations: collectRecentBrierObservations(store),
      }).calibratedPYes;

  const yesGap = yesAsk !== null ? effectivePYes - yesAsk : -1;
  const noGap = noAsk !== null ? 1 - effectivePYes - noAsk : -1;
  const side: 'YES' | 'NO' = yesGap >= noGap ? 'YES' : 'NO';
  const sideBook = side === 'YES' ? yesBook : noBook;
  const bestBid = computeBestBid(sideBook?.bids ?? []);
  const bestAsk = side === 'YES' ? yesAsk : noAsk;
  if (bestAsk === null || bestAsk <= 0.02 || bestAsk >= 0.99) {
    return { entered: false, reason: `invalid ${side} bestAsk=${bestAsk}` };
  }

  const scorecard = store.scorecard(now);
  const posture = currentPostureForStore(store, now);
  const requiredEdge = isUncappedReaArm ? Math.min(minEdge, 0.03) : Math.max(minEdge, posture.minNetEdge);
  const computeLimitAndEdge = (probYes: number) => {
    const pWin = side === 'YES' ? probYes : 1 - probYes;
    const limitPrice = computeCompetitiveAmbushLimitPrice({
      bestBid,
      bestAsk,
      fairProb: pWin,
      minEdge: requiredEdge,
      fallbackLimitPrice: round4(Math.max(0.02, bestAsk - 0.01)),
    });
    return { pWin, limitPrice, netEdge: round4(pWin - limitPrice) };
  };

  let { pWin, limitPrice, netEdge } = computeLimitAndEdge(effectivePYes);
  if (FAVORITE_ONLY_QUANT_ARMS.has(armName) && limitPrice < FAVORITE_ONLY_MIN_ENTRY_PRICE) {
    return {
      entered: false,
      reason: `favorite-only floor: ${armName} limit ${limitPrice.toFixed(3)} < ${FAVORITE_ONLY_MIN_ENTRY_PRICE.toFixed(2)}`,
    };
  }
  if (
    armName === 'sports-flb-passive-maker' &&
    (limitPrice < SPORTS_FLB_MIN_PRICE || limitPrice > SPORTS_FLB_MAX_PRICE)
  ) {
    return {
      entered: false,
      reason: `sports-flb band veto: limit ${limitPrice.toFixed(3)} outside [${SPORTS_FLB_MIN_PRICE.toFixed(2)}, ${SPORTS_FLB_MAX_PRICE.toFixed(2)}]`,
    };
  }
  if (limitPrice >= bestAsk) {
    return { entered: false, reason: `maker limit ${limitPrice} not below bestAsk ${bestAsk}` };
  }
  if (netEdge < requiredEdge - 1e-6) {
    return { entered: false, reason: `maker netEdge ${(netEdge * 100).toFixed(2)}% < ${(requiredEdge * 100).toFixed(1)}%` };
  }
  const isWeatherEnsembleCdf = isWeatherEnsembleCdfThesis(armName, candidate.thesis);
  if (netEdge > MAX_PLAUSIBLE_RAW_EDGE) {
    return { entered: false, reason: `rawEdge ${(netEdge * 100).toFixed(1)}% > ${(MAX_PLAUSIBLE_RAW_EDGE * 100).toFixed(0)}% plausible cap` };
  }
  if (isWeatherEnsembleCdf && netEdge > MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE) {
    return {
      entered: false,
      reason: `weather-metar ENSEMBLE_CDF netEdge ${(netEdge * 100).toFixed(1)}% > ${(MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE * 100).toFixed(0)}% forecast divergence cap`,
    };
  }

  const refMid = computeReferenceMid(bestBid, bestAsk);
  const guard = evaluateLongshotCalibrationGuard({
    side,
    entryPrice: limitPrice,
    rawNetEdge: netEdge,
    executionStyle: 'MAKER',
    hasPrimarySourceOracle: candidate.hasPrimarySourceOracle === true,
    referenceMid: refMid,
  });
  if (guard.action === 'SKIP_NEGATIVE_EDGE') {
    return { entered: false, reason: guard.reason };
  }
  const makerFloor = checkMakerCalibrationFloor(guard, requiredEdge, candidate.hasPrimarySourceOracle === true);
  if (!makerFloor.allowed) {
    return { entered: false, reason: makerFloor.reason ?? 'maker calibration floor veto' };
  }

  const yesProxy = side === 'YES' ? limitPrice : 1 - limitPrice;
  const invErr = validateThesisSideConsistency(candidate.thesis, effectivePYes, yesProxy);
  if (invErr) return { entered: false, reason: invErr };

  const theme = inferMarketTheme(candidate.question, candidate.description);
  const strat = store.getStrategy(armName);
  const banditMult = strat && strat.kelly_multiplier > 0 ? strat.kelly_multiplier : 1.0;
  const bankrollUsd = resolveEffectiveBankrollUsd(opts.bankrollUsd ?? 1000, scorecard.totalRealizedPnl);
  const sizingEdge = candidate.hasPrimarySourceOracle === true ? netEdge : makerFloor.effectiveEdge;
  const kellyRaw = Math.round(bankrollUsd * 0.25 * banditMult * (sizingEdge / (1 - limitPrice)) * 100) / 100;
  const sideDisplayedDepthUsd = computeDisplayedDepthUsd(sideBook?.asks ?? [], 0.05);
  const bookSpread = bestBid !== null && bestAsk > bestBid ? bestAsk - bestBid : null;
  const pExec = estimateExecutionFillProb(bookSpread, sideDisplayedDepthUsd, Math.max(10, kellyRaw));
  const effectiveMaxStakeUsd = isWeatherEnsembleCdf
    ? Math.min(posture.maxStakeUsd, WEATHER_ENSEMBLE_CDF_MAX_STAKE_USD)
    : posture.maxStakeUsd;
  const execKelly = applyExecutionRiskKellySizing({
    kellyRawUsd: kellyRaw,
    maxStakeUsd: effectiveMaxStakeUsd,
    minStakeUsd: 10,
    pExec,
    displayedDepthUsd: sideDisplayedDepthUsd,
  });
  let sizeUsd = execKelly.sizeUsd;
  const depthCapUsd = execKelly.depthCapUsd;
  if (!(sizeUsd > 0)) {
    return { entered: false, reason: 'insufficient displayed book depth' };
  }
  const hoursToExpiry = candidate.endDateIso
    ? Math.max(0.5, (Date.parse(candidate.endDateIso) - now) / 3_600_000)
    : undefined;

  if (mode === 'shadow') {
    // Eliminate instant-fill & single-market stacking: enforce DB-backed per-conditionId dedup,
    // cluster exposure cap, and resting shadow ambush verification via sweepAndFillMakerAmbushes().
    // Exclude Book A benchmark rows (`sports-flb-taker-benchmark`) so Book B maker ambushes coexist on the same market.
    if (hasOpenNonBenchmarkShadowTrade(store, candidate.conditionId)) {
      return { entered: false, reason: `shadow position already open for ${candidate.conditionId}` };
    }
    const isUncappedReaShadow = UNCAPPED_REA_SHADOW_ARMS.has(armName);
    const uncappedShadowUsd = Math.max(10, Math.min(sizeUsd, 25));
    const shadowSizeUsd = isUncappedReaShadow
      ? 1
      : depthCapUsd !== null
        ? Math.min(uncappedShadowUsd, depthCapUsd)
        : uncappedShadowUsd;
    if (!isUncappedReaShadow) {
      const openShadow = store.list({ status: 'open', mode: 'shadow', limit: 200 });
      const restingShadow = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' });
      const cappedOpenShadow = openShadow.filter((t) => !UNCAPPED_REA_SHADOW_ARMS.has((t.strategy ?? '').trim().toLowerCase()));
      const cappedRestingShadow = restingShadow.filter((a) => !UNCAPPED_REA_SHADOW_ARMS.has((a.strategy_arm ?? '').trim().toLowerCase()));
      const shadowNodes: ExposureNode[] = [
        ...cappedOpenShadow.map((t) => ({ id: t.id, theme: t.theme || t.strategy || 'general', sizeUsd: t.size_usd })),
        ...cappedRestingShadow.map((a) => ({ id: a.id, theme: a.theme || a.strategy_arm || 'general', sizeUsd: a.size_usd })),
      ];
      const shadowCluster = evaluateClusterExposure({
        openPositions: shadowNodes,
        candidate: { id: candidate.conditionId, theme, sizeUsd: shadowSizeUsd },
        maxEffectiveCount: 3.0,
        maxClusterExposureUsd: Math.max(75, Math.round(bankrollUsd * 0.25)),
      });
      if (!shadowCluster.allowed) {
        return { entered: false, reason: `shadow cluster cap veto: ${shadowCluster.reason}` };
      }
    }
    try {
      const prevExistingId = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' })
        .find((a) => a.condition_id === candidate.conditionId && a.side === side)?.id;
      const rawRemainingSec = candidate.endDateIso ? (Date.parse(candidate.endDateIso) - now) / 1_000 : NaN;
      const validHoursToExpiry =
        typeof hoursToExpiry === 'number' && Number.isFinite(hoursToExpiry) && hoursToExpiry > 0
          ? hoursToExpiry
          : null;
      const ttlSeconds =
        armName === 'crypto-candle-favorite-maker' && Number.isFinite(rawRemainingSec) && rawRemainingSec > 0
          ? Math.max(30, Math.round(rawRemainingSec - 5))
          : undefined;
      const ttlMinutes =
        armName === 'sports-flb-passive-maker' && validHoursToExpiry !== null
          ? Math.min(120, Math.max(30, Math.round(validHoursToExpiry * 60 * 0.8)))
          : undefined;
      const ambush = placeMakerAmbush(store, {
        conditionId: candidate.conditionId,
        question: candidate.question,
        tokenId: side === 'YES' ? candidate.yesTokenId : candidate.noTokenId,
        side,
        limitPrice,
        currentBestBid: bestBid,
        currentBestAsk: bestAsk,
        sizeUsd: shadowSizeUsd,
        estProbYes: effectivePYes,
        confidence: candidate.confidence,
        strategyArm: armName,
        theme,
        thesis: `[SHADOW][MAKER_DAEMON][${candidate.triggerSource}] ${candidate.thesis}`,
        ttlMinutes,
        ttlSeconds,
        hoursToExpiry,
        nowMs: now,
        bankrollUsd,
        mode: 'shadow',
      });
      opts.cooldownMap?.set(cooldownKey, { at: now, pYes: candidate.pYes });

      // Dual Shadow Book A (Taker Benchmark) alongside Book B (Strict-Cross Maker) for Bot 5 Sports FLB:
      // records 1 uncapped $1 shadow trade at bestAsk + taker fee per market so we measure pure alpha vs maker adverse selection.
      // Runs BEFORE `existing_ambush_unchanged` early-return so pre-existing resting ambushes still record Book A once.
      if (armName === 'sports-flb-passive-maker') {
        try {
          const existingBookA = Boolean(
            store
              .getDb()
              .prepare(
                "SELECT 1 FROM paper_trades_v3 WHERE market_id = ? AND COALESCE(mode, 'active') = 'shadow' AND LOWER(TRIM(COALESCE(strategy, ''))) = 'sports-flb-taker-benchmark' LIMIT 1",
              )
              .get(candidate.conditionId),
          );
          if (!existingBookA) {
            const cat = classifyMarketCategory(`${candidate.question} ${theme}`);
            const feeRate = calcTakerFee(cat, bestAsk);
            const dual = evaluateDualShadowFill({
              limitPrice: ambush.limit_price,
              bestAsk,
              takerFeeRate: feeRate,
              minSubsequentTradePrice: null,
              outcomeWon: false,
            });
            store.record({
              id: `paper-booka-${now}-${Math.random().toString(36).slice(2, 6)}`,
              marketId: candidate.conditionId,
              side,
              sizeUsd: 1,
              entryPrice: dual.takerFillPrice,
              strategy: 'sports-flb-taker-benchmark',
              source: 'rea-dual-shadow-book-a',
              confidence: candidate.confidence,
              estProb: effectivePYes,
              thesis: `[SHADOW][DUAL_BOOK_A_TAKER] ${candidate.thesis}`,
              theme,
              takerFee: feeRate,
              slippageBps: 0,
              mode: 'shadow',
              createdAt: now,
            });
          }
        } catch (bookAErr) {
          // Non-fatal: Book A benchmark failure must never block Book B maker ambush, but log for visibility
          console.warn(
            `[BOOK_A:ERR] ${candidate.conditionId.slice(0, 12)} ${bookAErr instanceof Error ? bookAErr.message : String(bookAErr)}`,
          );
        }
      }
      if (prevExistingId && ambush.id === prevExistingId) {
        return { entered: false, reason: 'existing_ambush_unchanged' };
      }
      return {
        entered: true,
        tradeId: ambush.id,
        mode: 'shadow',
        side,
        sizeUsd: ambush.size_usd,
        effPrice: ambush.limit_price,
        netEdge: round4(pWin - ambush.limit_price),
        slippageBps: 0,
        takerFeeRate: 0,
      };
    } catch (err) {
      return { entered: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  if (posture.mode === 'AN_BINH' || posture.maxStakeUsd < 10) {
    return { entered: false, reason: `WarPosture ${posture.mode} halts new active Maker ambushes` };
  }

  // Correlation Cluster Exposure Cap across open active trades + resting Maker ambushes
  const openActive = store.list({ status: 'open', mode: 'active', limit: 100 });
  const restingAmbushes = listMakerAmbushes(store, { restingOnly: true, nowMs: now });
  const openNodes: ExposureNode[] = [
    ...openActive.map((t) => ({ id: t.id, theme: t.theme || t.strategy || 'general', sizeUsd: t.size_usd })),
    ...restingAmbushes.map((a) => ({ id: a.id, theme: a.theme || a.strategy_arm || 'general', sizeUsd: a.size_usd })),
  ];
  const clusterVerdict = evaluateClusterExposure({
    openPositions: openNodes,
    candidate: { id: candidate.conditionId, theme, sizeUsd },
    maxEffectiveCount: 2.0,
    maxClusterExposureUsd: Math.max(40, Math.round(bankrollUsd * 0.15)),
  });
  if (!clusterVerdict.allowed) {
    return { entered: false, reason: `cluster cap veto: ${clusterVerdict.reason}` };
  }

  // Adversarial Devil's Advocate Veto — bypassed ONLY for pure quant-math & hard-oracle arms
  // from verified quant/oracle trigger sources (blocks LLM-spoofed barrier-vol-quant from bypassing Devil).
  const isTrustedQuantSource =
    candidate.triggerSource === 'ws-barrier-quant' ||
    candidate.triggerSource === 'ws-crypto-candle-maker' ||
    candidate.triggerSource === 'ws-sports-flb-maker' ||
    candidate.hasPrimarySourceOracle === true;
  if (!(QUANT_MATH_DEVIL_EXEMPT_ARMS.has(armName) && isTrustedQuantSource)) {
    const reviewer = opts.devilReviewer ?? runDevilReview;
    try {
      const devilRes = await reviewer({
        dbPath: store.dbPath,
        marketId: candidate.conditionId,
        side,
        priorProbYes: effectivePYes,
        sizeUsd,
        nowMs: now,
        apiToken: opts.llmApiKey || undefined,
        extraEvidence: `MakerDaemon arm=${armName} rawPYes=${candidate.pYes.toFixed(3)} shrunkPYes=${effectivePYes.toFixed(3)} limit=${limitPrice.toFixed(3)}`,
      });
      const dv = devilRes.row.verdict;
      if (dv !== 'PROCEED' && dv !== 'CAUTION') {
        return { entered: false, reason: `Devil ${dv} veto: ${devilRes.row.reason}` };
      }
      if (dv === 'CAUTION') {
        const adj = devilRes.row.adj_p_yes;
        if (adj !== null && Number.isFinite(adj) && adj > 0.01 && adj < 0.99) {
          effectivePYes = side === 'YES' ? Math.min(effectivePYes, adj) : Math.max(effectivePYes, adj);
          ({ pWin, limitPrice, netEdge } = computeLimitAndEdge(effectivePYes));
          if (limitPrice >= bestAsk || netEdge < requiredEdge - 1e-6 || netEdge > MAX_PLAUSIBLE_RAW_EDGE) {
            return { entered: false, reason: `Devil CAUTION reduced netEdge to ${(netEdge * 100).toFixed(2)}%` };
          }
        }
        const halved = Math.round(sizeUsd * 0.5 * 100) / 100;
        const cautionFloor = depthCapUsd !== null ? Math.min(10, depthCapUsd) : 10;
        sizeUsd = Math.max(cautionFloor, halved);
      }
    } catch (err) {
      return {
        entered: false,
        reason: `Devil review error (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  try {
    const prevExistingId = restingAmbushes
      .find((a) => a.condition_id === candidate.conditionId && a.side === side)?.id;
    const ambush = placeMakerAmbush(store, {
      conditionId: candidate.conditionId,
      question: candidate.question,
      tokenId: side === 'YES' ? candidate.yesTokenId : candidate.noTokenId,
      side,
      limitPrice,
      sizeUsd,
      estProbYes: effectivePYes,
      confidence: candidate.confidence,
      strategyArm: armName,
      theme,
      thesis: `[MAKER_DAEMON][${candidate.triggerSource}] ${candidate.thesis}`,
      currentBestAsk: bestAsk,
      hoursToExpiry: Number.isFinite(hoursToExpiry) ? hoursToExpiry : undefined,
      bankrollUsd: opts.bankrollUsd,
      nowMs: now,
    });
    opts.cooldownMap?.set(cooldownKey, { at: now, pYes: candidate.pYes });
    if (prevExistingId && ambush.id === prevExistingId) {
      return { entered: false, reason: 'existing_ambush_unchanged' };
    }
    return {
      entered: true,
      tradeId: ambush.id,
      mode: 'active',
      side,
      sizeUsd: ambush.size_usd,
      effPrice: ambush.limit_price,
      netEdge: round4(pWin - ambush.limit_price),
      slippageBps: 0,
      takerFeeRate: 0,
    };
  } catch (err) {
    return { entered: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
