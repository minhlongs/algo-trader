/**
 * Atomic L2 orderbook-verified entry gate for the PolyKit real-time streamer
 * family: `attemptLiveOrderbookEntry` walks real CLOB asks, charges dynamic
 * taker fee, scales sizing by Bandit kelly_multiplier, routes PRUNED arms to
 * shadow mode, and enforces the PM-01/PM-03/PM-04 + ALPHA-02 risk guards.
 * Extracted verbatim from poly-realtime-streamer.ts (EVERGREEN-MOD-POLY-REALTIME-
 * STREAMER). The gate orchestration stays atomic; pure sizing/edge-floor math lives
 * in poly-realtime-streamer-sizing.ts (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENTRY).
 */
import { classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import {
  computeOrderbookVwap,
  inferMarketTheme,
  scanUmaResolutionTraps,
} from './poly-desk-inspector';
import { ensureTournamentStrategies } from './strategy-tournament';
import {
  computeReferenceMid,
  evaluateLongshotCalibrationGuard,
  formatLongshotCalibrationLine,
} from './poly-longshot-guard';
import { checkPostStopLossCooldown } from './poly-post-sl-cooldown-guard';
import type { SqlitePaperStore } from './sqlite-paper-store';
import { resolveShortHorizonBarrierGuard, round4 } from './poly-realtime-streamer-quant';
import {
  extractBarrierSignature,
  hasDuplicateBarrierStrike,
  isOpposingObi4c,
  isWeatherEnsembleCdfThesis,
  MAX_PLAUSIBLE_RAW_EDGE,
  MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE,
  OPPOSING_OBI4C_BLOCK_THRESHOLD,
  validateThesisSideConsistency,
  WEATHER_ENSEMBLE_CDF_MAX_STAKE_USD,
} from './poly-realtime-streamer-risk-guards';
import {
  armMinEdgeFloor,
  computeActiveSizingUsd,
  computeConfidenceEdgePremium,
} from './poly-realtime-streamer-sizing';
import { computeWarPosture } from './poly-binh-phap-engine';
import type { WarPostureState } from './poly-binh-phap-types';
import { fetchBatchClobBooks } from './poly-realtime-streamer-ws';
import type {
  EntryCandidate,
  EntryGateOptions,
  EntryOutcome,
} from './poly-realtime-streamer-types';

/**
 * Atomic L2 Orderbook-Verified Entry Gate for paper execution.
 * Walks real CLOB asks (`computeOrderbookVwap`), charges dynamic taker fee,
 * scales sizing by Bandit `kelly_multiplier`, routes PRUNED arms to `shadow` ($25),
 * and enforces strict theme/open/daily drawdown caps matching `poly-risk-guard.cjs`.
 */
export async function attemptLiveOrderbookEntry(
  store: SqlitePaperStore,
  candidate: EntryCandidate,
  opts: EntryGateOptions = {},
): Promise<EntryOutcome> {
  const now = opts.now ?? Date.now();
  const baseMinEdge = opts.minEdge ?? 0.05;
  const minConf = opts.minConfidence ?? 0.6;
  const bankroll = opts.bankrollUsd ?? 1000;
  const minTradeUsd = opts.minTradeUsd ?? 10;
  const maxTradeUsd = opts.maxTradeUsd ?? 50;
  const maxOpen = opts.maxOpenPositions ?? 20;
  const maxPerTheme = opts.maxPerTheme ?? 2;
  const maxDailyLoss = opts.maxDailyDrawdownUsd ?? 50;
  const maxShadowOpen = opts.maxShadowOpen ?? 40;
  const maxSlippageBps = opts.maxSlippageBps ?? 180;
  const cooldownMs = opts.cooldownMs ?? 5 * 60_000;

  if (!Number.isFinite(candidate.pYes) || candidate.pYes <= 0.01 || candidate.pYes >= 0.99) {
    return { entered: false, reason: 'invalid pYes' };
  }
  if (!Number.isFinite(candidate.confidence) || candidate.confidence < minConf) {
    return { entered: false, reason: `confidence ${candidate.confidence.toFixed(2)} < ${minConf}` };
  }

  ensureTournamentStrategies(store, now);
  const armName = candidate.strategyArm.trim().toLowerCase();
  const arm = store.getStrategy(armName);
  const theme = inferMarketTheme(candidate.question, candidate.description);
  // Post-72h Sprint fix: route barrier-vol-quant on eth-crypto strictly to shadow-only
  const forcedShadowTheme = armName === 'barrier-vol-quant' && theme === 'eth-crypto';
  const mode: 'active' | 'shadow' = arm?.status === 'pruned' || forcedShadowTheme ? 'shadow' : 'active';
  const banditMult =
    mode === 'active' && arm && Number.isFinite(arm.kelly_multiplier) && arm.kelly_multiplier > 0
      ? arm.kelly_multiplier
      : 1.0;

  let warPosture: WarPostureState | null = null;
  if (mode === 'active') {
    if (store.hasOpenTradeForMarket(candidate.conditionId)) {
      return { entered: false, reason: 'duplicate open active market' };
    }
    // PM-04 guard: two distinct markets/tenors on the exact same underlying asset+strike
    // barrier (e.g. BTC:40000) must not consume both slots of the 2-slot theme cap.
    // The per-conditionId check above cannot see this — barrier identity lives only in
    // the recorded thesis text, so match the candidate's signature against open rows.
    const candidateBarrierSig =
      extractBarrierSignature(candidate.thesis) ?? extractBarrierSignature(candidate.question);
    if (hasDuplicateBarrierStrike(store, candidateBarrierSig)) {
      return {
        entered: false,
        reason: `duplicate barrier strike ${candidateBarrierSig} already open (PM-04 theme-cap lockout guard)`,
      };
    }
    const slCooldown = checkPostStopLossCooldown(store.getDb(), {
      marketId: candidate.conditionId,
      barrierSig: candidateBarrierSig ?? undefined,
      nowMs: now,
    });
    if (slCooldown.blocked) {
      return {
        entered: false,
        reason: slCooldown.reason ?? 'post-stop-loss cooldown active',
      };
    }
    if (store.countOpen() >= maxOpen) {
      return { entered: false, reason: `max active open (${maxOpen}) reached` };
    }
    if (store.countOpenForTheme(theme) >= maxPerTheme) {
      return { entered: false, reason: `theme cap ${maxPerTheme}/2 reached (${theme})` };
    }
    const dailyRealizedPnl = store.getDailyRealizedPnl(now);
    if (dailyRealizedPnl <= -Math.abs(maxDailyLoss)) {
      return { entered: false, reason: 'daily drawdown halt active' };
    }
    const openActiveRows = store.list({ status: 'open', mode: 'active', limit: 100 });
    const openMtmPnl = openActiveRows.reduce((acc, r) => acc + (r.mtm_pnl ?? 0), 0);
    const brierScore = store.scorecard(now).brierScore;
    warPosture = computeWarPosture({
      dailyRealizedPnl,
      openMtmPnl,
      maxDailyDrawdownUsd: maxDailyLoss,
      brierScore,
    });
    if (warPosture.mode === 'AN_BINH' || warPosture.maxStakeUsd <= 0) {
      return { entered: false, reason: `WarPosture ${warPosture.mode} halt active` };
    }
  } else {
    if (store.hasOpenTradeForStrategy(candidate.conditionId, armName, 'shadow')) {
      return { entered: false, reason: 'duplicate open shadow strategy market' };
    }
    const openShadowCount = store.list({ status: 'open', mode: 'shadow', limit: 200 }).length;
    if (openShadowCount >= maxShadowOpen) {
      return { entered: false, reason: `max shadow open (${maxShadowOpen}) reached` };
    }
  }

  const prevCool = opts.cooldownMap?.get(`${candidate.conditionId}:${mode}`);
  if (
    prevCool &&
    now - prevCool.at < cooldownMs &&
    Math.abs(candidate.pYes - prevCool.pYes) < 0.04
  ) {
    return { entered: false, reason: 'entry cooldown active' };
  }

  const fetchBooks = opts.batchBooksFetcher ?? ((ids: string[]) => fetchBatchClobBooks(ids));
  const books = await fetchBooks([candidate.yesTokenId, candidate.noTokenId]);
  const yesBook = books.get(candidate.yesTokenId);
  const noBook = books.get(candidate.noTokenId);
  if (!yesBook && !noBook) {
    return { entered: false, reason: 'live CLOB /books unreachable or empty' };
  }

  const category = classifyMarketCategory(`${candidate.question} ${candidate.description}`);
  const prelimUsd = mode === 'shadow' ? 25 : 40;
  const yPrelim = computeOrderbookVwap(yesBook?.asks ?? [], prelimUsd, {
    rawBids: yesBook?.bids ?? [],
    category,
    minEdge: baseMinEdge,
  });
  const nPrelim = computeOrderbookVwap(noBook?.asks ?? [], prelimUsd, {
    rawBids: noBook?.bids ?? [],
    category,
    minEdge: baseMinEdge,
  });

  const yEdge =
    yPrelim.effectiveCostWithFee !== null ? candidate.pYes - yPrelim.effectiveCostWithFee : -1;
  const nEdge =
    nPrelim.effectiveCostWithFee !== null ? 1 - candidate.pYes - nPrelim.effectiveCostWithFee : -1;

  const side: 'YES' | 'NO' | null =
    yEdge >= nEdge && yEdge > 0 ? 'YES' : nEdge > 0 ? 'NO' : null;
  if (!side) {
    return { entered: false, reason: 'no positive side vs live CLOB asks' };
  }
  // Post-fetch dedupe guard prevents duplicate millisecond entries across async book fetches
  if (mode === 'active' && store.hasOpenTradeForMarket(candidate.conditionId)) {
    return { entered: false, reason: `duplicate open active market (${candidate.conditionId}, ${side})` };
  }

  const uma = scanUmaResolutionTraps(candidate.question, candidate.description, candidate.endDateIso, now);
  const hasSubjective = uma.flags.some((f) => f.code === 'SUBJECTIVE_WORDING');
  const armEdgeFloor = armMinEdgeFloor(armName, baseMinEdge);
  // PM-LIVE-F5P2J: confidence-scaled edge premium, ADDITIVE on top of the risk-scalar max.
  // It must NOT be folded into the Math.max below: the arm floor (6.0% for catalyst-news-lag)
  // already exceeds any sane absolute premium, so a fourth competitor would be silently
  // swallowed and the guard would be a no-op. Additive keeps the tightening monotone for
  // every arm and every confidence >= minConfidence.
  const confidencePremium = computeConfidenceEdgePremium(armEdgeFloor, candidate.confidence, minConf);
  const requiredEdge =
    Math.max(
      armEdgeFloor,
      hasSubjective ? 0.09 : baseMinEdge,
      warPosture ? warPosture.minNetEdge : baseMinEdge,
    ) + confidencePremium;
  const isWeatherEnsembleCdf = isWeatherEnsembleCdfThesis(armName, candidate.thesis);
  const effectiveMaxTradeUsd = Math.min(
    maxTradeUsd,
    warPosture ? warPosture.maxStakeUsd : maxTradeUsd,
    armName === 'calibration-hold' ? 15 : maxTradeUsd,
    isWeatherEnsembleCdf ? WEATHER_ENSEMBLE_CDF_MAX_STAKE_USD : maxTradeUsd,
  );

  // PM-03 guard: short-horizon (<24h) barrier entries carry fat-tail jump risk that the
  // zero-drift Brownian model ignores. Haircut the modelled edge before sizing/gating and
  // cap the stake at SHORT_HORIZON_BARRIER_MAX_USD so one jump cannot breach the daily halt.
  const shGuard = resolveShortHorizonBarrierGuard(candidate, now);
  const hairCutEdge = (rawEdge: number): number => rawEdge * shGuard.edgeMultiplier;

  const chosenBook = side === 'YES' ? yesBook : noBook;
  const prelimSummary = side === 'YES' ? yPrelim : nPrelim;
  const pWin = side === 'YES' ? candidate.pYes : 1 - candidate.pYes;
  if (!prelimSummary.effectiveCostWithFee || prelimSummary.effectiveCostWithFee >= 0.96) {
    return { entered: false, reason: 'prelim ask missing or >= 0.96' };
  }

  let targetUsd = 25;
  if (mode === 'active') {
    // PM-03 + PM-LIVE-EEAM1: size on the post-haircut Kelly for short-horizon (<24h) or
    // long-horizon (>48h) barrier entries. Short-horizon also hard-caps the stake at
    // SHORT_HORIZON_BARRIER_MAX_USD to prevent a single jump from breaching the daily halt.
    const sized = computeActiveSizingUsd({
      pWin,
      entryPrice: prelimSummary.effectiveCostWithFee,
      bankrollUsd: bankroll,
      banditMult,
      minTradeUsd,
      maxTradeUsd: effectiveMaxTradeUsd,
      shGuard,
    });
    if (sized === null) return { entered: false, reason: 'non-positive Kelly' };
    targetUsd = sized;
  }

  let finalVwap = computeOrderbookVwap(chosenBook?.asks ?? [], targetUsd, {
    rawBids: chosenBook?.bids ?? [],
    category,
    minEdge: requiredEdge,
  });
  if (
    mode === 'active' &&
    (!finalVwap.sufficientDepth || finalVwap.slippageBps > maxSlippageBps) &&
    targetUsd > 15
  ) {
    targetUsd = 15;
    finalVwap = computeOrderbookVwap(chosenBook?.asks ?? [], targetUsd, {
      rawBids: chosenBook?.bids ?? [],
      category,
      minEdge: requiredEdge,
    });
  }

  if (!finalVwap.sufficientDepth || finalVwap.effectiveCostWithFee === null) {
    return { entered: false, reason: `insufficient L2 depth for $${targetUsd}` };
  }
  if (finalVwap.slippageBps > maxSlippageBps) {
    return { entered: false, reason: `slippage ${finalVwap.slippageBps}bps > ${maxSlippageBps}bps` };
  }
  if (finalVwap.effectiveCostWithFee <= 0.01 || finalVwap.effectiveCostWithFee >= 0.96) {
    return { entered: false, reason: `effPrice ${finalVwap.effectiveCostWithFee} out of range` };
  }
  // PM-LIVE-X2UWS: hard-block entries into a strongly opposing 4c order book. The gate
  // already MEASURES finalVwap.obi4c (ask depth within 4c of the best ask vs bid depth
  // within 4c of the best bid) but previously discarded it — `paper-1797138451912-x2uws`
  // lifted 0.60 asks into an obi4c=-0.442 stacked book (its own thesis recorded "OBI4c=-0.44
  // opposes") and stopped at -1072bps CLV. Threshold aligned with the devil gate's
  // calibrated opposing-OB level (-0.35); fail-closed on non-finite measurements.
  // POSTURE (code-review MEDIUM-1, confirmed intentional): mode-AGNOSTIC — applies to shadow
  // entries too, consistent with the netEdge/depth/slippage/longshot/thesis guard family.
  // Shadow must measure how an arm performs UNDER the current gate (same tape-quality filter
  // bandit promotion consumes), not under a hypothetical looser gate.
  if (isOpposingObi4c(finalVwap.obi4c)) {
    return {
      entered: false,
      reason: `opposing OBI4c ${finalVwap.obi4c} <= -${OPPOSING_OBI4C_BLOCK_THRESHOLD} (ask-dominated book against ${side} entry; PM-LIVE-X2UWS opposing-tape block)`,
    };
  }
  // Gen-5 deterministic directive: barrier-vol-quant YES entries require entryPrice >= 0.30
  if (armName === 'barrier-vol-quant' && side === 'YES' && finalVwap.effectiveCostWithFee < 0.3) {
    return {
      entered: false,
      reason: `barrier-vol-quant YES effPrice ${finalVwap.effectiveCostWithFee.toFixed(3)} < 0.30 floor`,
    };
  }

  const netEdge = pWin - finalVwap.effectiveCostWithFee;
  if (netEdge < requiredEdge - 1e-6) {
    return {
      entered: false,
      reason: `netEdge ${(netEdge * 100).toFixed(2)}% < ${(requiredEdge * 100).toFixed(2)}%`,
    };
  }

  // PM-03 + PM-LIVE-EEAM1 + PM-LIVE-R9N34 guard: after the haircut, a short-horizon (<24h),
  // mid-horizon (24h-47.95h) or long-horizon (>=48h) barrier entry must still clear the arm
  // edge floor on residual edge — otherwise the model edge was almost entirely jump-risk or
  // model-error premium, not alpha. The mid-horizon band previously carried NO haircut, so
  // `paper-1797078251960-r9n34` (40.6h, 9.0% raw edge) passed uncut and stopped at -784bps.
  const hairCutNetEdge = hairCutEdge(netEdge);
  const needsHaircutEnforcement =
    shGuard.isShortHorizon || shGuard.isLongHorizon || shGuard.isMidHorizon;
  if (needsHaircutEnforcement && hairCutNetEdge < requiredEdge - 1e-6) {
    const horizonLabel = shGuard.isShortHorizon
      ? 'short-horizon'
      : shGuard.isLongHorizon
        ? 'long-horizon'
        : 'mid-horizon';
    const riskLabel = shGuard.isShortHorizon ? 'jump risk' : 'model error';
    return {
      entered: false,
      reason: `${horizonLabel} barrier hairCutEdge ${(hairCutNetEdge * 100).toFixed(2)}% < ${(requiredEdge * 100).toFixed(2)}% (${shGuard.hoursLeft?.toFixed(1)}h left, ${riskLabel})`,
    };
  }

  // PM-01 guard: reject implausible raw edges (>35%) — almost always a thesis/probability
  // side inversion (e.g. Qwen P(NO)=0.82 mislabelled as pYes=0.82 on a 0.19-YES market).
  // Runs before evaluateLongshotCalibrationGuard so PM-01 inversions are classified as
  // plausible cap violations rather than longshot blocks.
  if (netEdge > MAX_PLAUSIBLE_RAW_EDGE) {
    return {
      entered: false,
      reason: `rawEdge ${(netEdge * 100).toFixed(1)}% > ${(MAX_PLAUSIBLE_RAW_EDGE * 100).toFixed(0)}% plausible cap (prob/side inversion suspected)`,
    };
  }
  if (isWeatherEnsembleCdf && netEdge > MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE) {
    return {
      entered: false,
      reason: `weather-metar ENSEMBLE_CDF netEdge ${(netEdge * 100).toFixed(1)}% > ${(MAX_WEATHER_ENSEMBLE_CDF_RAW_EDGE * 100).toFixed(0)}% forecast divergence cap`,
    };
  }

  // ALPHA-02 + P0-A: Jon-Becker favorite-longshot calibration guard & entry-vs-mid cap.
  // Ensure preTradeMid is strictly inside (0, 1) and uncrossed before passing as referenceMid.
  const preTradeMid = computeReferenceMid(finalVwap.bestBid, finalVwap.bestAsk);
  // PM-LIVE-CALIBRATION (wave 222): pass the SAME `requiredEdge` bar the raw netEdge check
  // above enforced as the guard's `minEdgeFloor`, so the Jon-Becker confidence-shrunk edge
  // must ALSO clear it — a high-extremity claim whose shrink discount pulls it below the arm
  // floor is routed PASSIVE_MAKER_ONLY (allowTaker=false) instead of being taken at face
  // value. The devil gate / devil review do not pass the field, so their behavior is unchanged.
  // Tolerance note (reviewer LOW-1): the raw check above allows netEdge >= requiredEdge - 1e-6
  // while the guard's floor gate is strict `<` with no epsilon — an entry in that 1e-6-wide
  // window passes the raw check but can still be floor-blocked. Tightening direction only, and
  // calibratedNetEdge lives on a round4 (1e-4) grid, so the window is absorbed by rounding.
  const longshotGuard = evaluateLongshotCalibrationGuard({
    side,
    entryPrice: finalVwap.effectiveCostWithFee,
    rawNetEdge: netEdge,
    executionStyle: 'TAKER',
    hasPrimarySourceOracle: candidate.hasPrimarySourceOracle === true,
    referenceMid: preTradeMid,
    minEdgeFloor: requiredEdge,
  });
  if (!longshotGuard.allowTaker) {
    return {
      entered: false,
      reason: formatLongshotCalibrationLine(longshotGuard),
    };
  }

  // PM-01 guard: thesis explicitly claims edge on NO side but pYes is high against a low
  // YES ask — the exact `44hzt` BoE inversion pattern. Reject before recording.
  const rawYesAsk = side === 'YES' ? finalVwap.effectiveCostWithFee : yesBook?.asks?.[0]?.price;
  const yesAskForGuard = rawYesAsk !== undefined && rawYesAsk !== null ? Number(rawYesAsk) : null;
  const thesisInversion = validateThesisSideConsistency(candidate.thesis, candidate.pYes, yesAskForGuard);
  if (thesisInversion) {
    return { entered: false, reason: thesisInversion };
  }

  const prefix = mode === 'shadow' ? `[SHADOW] ` : '';
  const thesisText = `${prefix}[${candidate.triggerSource}] ${candidate.thesis} (edge=${(netEdge * 100).toFixed(1)}%)`;
  const tradeId = `paper-${now}-${Math.random().toString(36).slice(2, 7)}`;

  store.record({
    id: tradeId,
    marketId: candidate.conditionId,
    side,
    sizeUsd: targetUsd,
    entryPrice: finalVwap.effectiveCostWithFee,
    strategy: armName,
    source: 'qwen',
    confidence: candidate.confidence,
    estProb: candidate.pYes,
    thesis: thesisText,
    theme,
    takerFee: finalVwap.takerFeeRate,
    slippageBps: finalVwap.slippageBps,
    mode,
    createdAt: now,
  });

  opts.cooldownMap?.set(`${candidate.conditionId}:${mode}`, { at: now, pYes: candidate.pYes });

  return {
    entered: true,
    tradeId,
    mode,
    side,
    sizeUsd: targetUsd,
    effPrice: finalVwap.effectiveCostWithFee,
    netEdge: round4(netEdge),
    slippageBps: finalVwap.slippageBps,
    takerFeeRate: finalVwap.takerFeeRate,
  };
}
