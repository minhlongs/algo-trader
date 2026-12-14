/**
 * poly-quant-daemon-maker-router.ts — 100% Maker-Only Entry Router for Direct Qwen4 Quant Daemon.
 *
 * Replaces Taker market sweeps in `StreamerExecution.fireEntryFromBot` when `makerOnly: true`:
 *   1. Enforces anchor-arm active gating (`DEFAULT_ANCHOR_ACTIVE_ARMS`); non-anchor arms record
 *      shadow-only maker telemetry without risking active paper capital.
 *   2. Rejects UMA HIGH resolution traps, implausible raw edges (>35%), thesis-side inversions,
 *      and Jon-Becker calibration failures fail-closed.
 *   3. Places 0%-fee resting post-only Maker Ambushes (`placeMakerAmbush`) strictly below live
 *      CLOB bestAsk, sized by WarPosture + Quarter-Kelly.
 */

import { resolveEffectiveBankrollUsd } from './poly-binh-phap-engine';
import {
  computeCompetitiveAmbushLimitPrice,
  currentPostureForStore,
  placeMakerAmbush,
} from './poly-binh-phap-ambush';
import {
  computeBestBid,
  inferMarketTheme,
  scanUmaResolutionTraps,
} from './poly-desk-inspector';
import { evaluateLongshotCalibrationGuard } from './poly-longshot-guard';
import { round4 } from './poly-realtime-streamer-quant';
import {
  MAX_PLAUSIBLE_RAW_EDGE,
  validateThesisSideConsistency,
} from './poly-realtime-streamer-risk-guards';
import type {
  BatchBooksFetcher,
  EntryCandidate,
  EntryOutcome,
} from './poly-realtime-streamer-types';
import { fetchBatchClobBooks } from './poly-realtime-streamer-ws';
import type { SqlitePaperStore } from './sqlite-paper-store';

/** Arms backed by hard external anchors or verified positive CLV eligible for active paper capital. */
export const DEFAULT_ANCHOR_ACTIVE_ARMS = [
  'cross-venue-price-transfer',
  'catalyst-news-lag',
  'negrisk-structural-arb',
  'weather-metar',
] as const;

export interface MakerDaemonRouterOptions {
  readonly now?: number;
  readonly minEdge?: number;
  readonly minConfidence?: number;
  readonly bankrollUsd?: number;
  readonly activeAnchorArms?: readonly string[];
  readonly cooldownMap?: Map<string, { at: number; pYes: number }>;
  readonly batchBooksFetcher?: BatchBooksFetcher;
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

  if (!Number.isFinite(candidate.pYes) || candidate.pYes <= 0.01 || candidate.pYes >= 0.99) {
    return { entered: false, reason: `invalid pYes=${candidate.pYes}` };
  }
  if (!Number.isFinite(candidate.confidence) || candidate.confidence < minConfidence) {
    return { entered: false, reason: `confidence ${candidate.confidence} < ${minConfidence}` };
  }

  const uma = scanUmaResolutionTraps(candidate.question, candidate.description, candidate.endDateIso, now);
  if (uma.riskLevel === 'HIGH') {
    return { entered: false, reason: `UMA HIGH veto (${uma.flags.map((f) => f.code).join(',')})` };
  }

  const mode = resolveDaemonEntryMode(armName, opts.activeAnchorArms ?? DEFAULT_ANCHOR_ACTIVE_ARMS);
  const cooldownKey = `${candidate.conditionId}:${mode}`;
  const prevCd = opts.cooldownMap?.get(cooldownKey);
  if (prevCd && now - prevCd.at < 15 * 60_000 && Math.abs(candidate.pYes - prevCd.pYes) < 0.04) {
    return { entered: false, reason: 'cooldown active' };
  }

  const fetcher = opts.batchBooksFetcher ?? fetchBatchClobBooks;
  const books = await fetcher([candidate.yesTokenId, candidate.noTokenId]);
  const yesBook = books.get(candidate.yesTokenId);
  const noBook = books.get(candidate.noTokenId);
  const yesAsk = computeBestAsk(yesBook?.asks);
  const noAsk = computeBestAsk(noBook?.asks);
  if (yesAsk === null && noAsk === null) {
    return { entered: false, reason: 'no live CLOB asks available' };
  }

  const yesGap = yesAsk !== null ? candidate.pYes - yesAsk : -1;
  const noGap = noAsk !== null ? 1 - candidate.pYes - noAsk : -1;
  const side: 'YES' | 'NO' = yesGap >= noGap ? 'YES' : 'NO';
  const sideBook = side === 'YES' ? yesBook : noBook;
  const bestBid = computeBestBid(sideBook?.bids ?? []);
  const bestAsk = side === 'YES' ? yesAsk : noAsk;
  if (bestAsk === null || bestAsk <= 0.02 || bestAsk >= 0.99) {
    return { entered: false, reason: `invalid ${side} bestAsk=${bestAsk}` };
  }

  const pWin = side === 'YES' ? candidate.pYes : 1 - candidate.pYes;
  const scorecard = store.scorecard(now);
  const posture = currentPostureForStore(store, now);
  const requiredEdge = Math.max(minEdge, posture.minNetEdge);
  const limitPrice = computeCompetitiveAmbushLimitPrice({
    bestBid,
    bestAsk,
    fairProb: pWin,
    minEdge: requiredEdge,
    fallbackLimitPrice: round4(Math.max(0.02, bestAsk - 0.01)),
  });

  if (limitPrice >= bestAsk) {
    return { entered: false, reason: `maker limit ${limitPrice} not below bestAsk ${bestAsk}` };
  }
  const netEdge = round4(pWin - limitPrice);
  if (netEdge < requiredEdge - 1e-6) {
    return { entered: false, reason: `maker netEdge ${(netEdge * 100).toFixed(2)}% < ${(requiredEdge * 100).toFixed(1)}%` };
  }
  if (netEdge > MAX_PLAUSIBLE_RAW_EDGE) {
    return { entered: false, reason: `rawEdge ${(netEdge * 100).toFixed(1)}% > ${(MAX_PLAUSIBLE_RAW_EDGE * 100).toFixed(0)}% plausible cap` };
  }

  const guard = evaluateLongshotCalibrationGuard({
    side,
    entryPrice: limitPrice,
    rawNetEdge: netEdge,
    executionStyle: 'MAKER',
    hasPrimarySourceOracle: candidate.hasPrimarySourceOracle === true,
  });
  if (guard.action === 'SKIP_NEGATIVE_EDGE') {
    return { entered: false, reason: guard.reason };
  }

  const yesProxy = side === 'YES' ? limitPrice : 1 - limitPrice;
  const invErr = validateThesisSideConsistency(candidate.thesis, candidate.pYes, yesProxy);
  if (invErr) return { entered: false, reason: invErr };

  const theme = inferMarketTheme(candidate.question, candidate.description);
  const strat = store.getStrategy(armName);
  const banditMult = strat && strat.kelly_multiplier > 0 ? strat.kelly_multiplier : 1.0;
  const bankrollUsd = resolveEffectiveBankrollUsd(opts.bankrollUsd ?? 1000, scorecard.totalRealizedPnl);
  const kellyRaw = Math.round(bankrollUsd * 0.25 * banditMult * (netEdge / (1 - limitPrice)) * 100) / 100;
  const sizeUsd = Math.max(10, Math.min(posture.maxStakeUsd, kellyRaw));
  const hoursToExpiry = candidate.endDateIso
    ? Math.max(0.5, (Date.parse(candidate.endDateIso) - now) / 3_600_000)
    : undefined;

  if (mode === 'shadow') {
    const tradeId = `paper-${now}-${Math.random().toString(36).slice(2, 7)}`;
    store.record({
      id: tradeId,
      marketId: candidate.conditionId,
      side,
      sizeUsd: Math.min(sizeUsd, 25),
      entryPrice: limitPrice,
      strategy: armName,
      source: 'quant-daemon-maker',
      confidence: candidate.confidence,
      estProb: candidate.pYes,
      thesis: `[SHADOW][MAKER_DAEMON][${candidate.triggerSource}] ${candidate.thesis}`,
      theme,
      takerFee: 0,
      slippageBps: 0,
      mode: 'shadow',
      createdAt: now,
    });
    opts.cooldownMap?.set(cooldownKey, { at: now, pYes: candidate.pYes });
    return {
      entered: true,
      tradeId,
      mode: 'shadow',
      side,
      sizeUsd: Math.min(sizeUsd, 25),
      effPrice: limitPrice,
      netEdge,
      slippageBps: 0,
      takerFeeRate: 0,
    };
  }

  if (posture.mode === 'AN_BINH' || posture.maxStakeUsd < 10) {
    return { entered: false, reason: `WarPosture ${posture.mode} halts new active Maker ambushes` };
  }

  try {
    const ambush = placeMakerAmbush(store, {
      conditionId: candidate.conditionId,
      question: candidate.question,
      tokenId: side === 'YES' ? candidate.yesTokenId : candidate.noTokenId,
      side,
      limitPrice,
      sizeUsd,
      estProbYes: candidate.pYes,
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
