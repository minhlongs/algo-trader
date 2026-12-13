/**
 * Pure candidate-ranking helpers for the zero-LLM watch window of the PolyKit
 * real-time streamer engine (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE).
 * Extracted verbatim from the runWatchWindow closures in
 * poly-realtime-streamer-engine.ts so the watch window stays under the
 * 320-LOC module threshold; `this.*` reads became explicit parameters.
 */
import { computeCatalystScore } from './qwen-batch-runner';
import { compareWatchStarvationPriority } from './poly-realtime-streamer-starvation';
import type { FairValueRow } from './sqlite-paper-store';
import type { PolySkipEntry } from './poly-realtime-streamer-watch-types';
import type { TrackedMarket } from './poly-realtime-streamer-types';

/** Catalyst score of a tracked market (news/volume/liquidity/expiry aware). */
export function scoreTrackedCatalyst(tm: TrackedMarket): number {
  const mid = tm.lastMid ?? 0.5;
  return computeCatalystScore({
    conditionId: tm.conditionId,
    question: tm.question,
    description: tm.description,
    yesPrice: mid,
    noPrice: 1 - mid,
    volume24hr: tm.volume24hr,
    liquidity: tm.liquidity,
    endDateIso: tm.endDateIso,
    bestBid: tm.yesBestBid,
    bestAsk: tm.yesBestAsk,
    yesTokenId: tm.yesTokenId,
    noTokenId: tm.noTokenId,
    headlines: tm.headlines,
  });
}

/** True when a market is a fresh, actionable watch candidate (no open trade, no live skip, no fresh fair value, theme not saturated). */
export function isMarketActionableCandidate(
  tm: TrackedMarket,
  curNow: number,
  saturated: Set<string>,
  hasPrunedArm: boolean,
  activeSkipMap: Record<string, PolySkipEntry>,
  fairValues: Map<string, FairValueRow>,
  hasOpenTradeForMarket: (conditionId: string) => boolean,
): boolean {
  if (hasOpenTradeForMarket(tm.conditionId)) return false;
  const skip = activeSkipMap[tm.conditionId];
  if (skip && skip.expiresAt > curNow) return false;
  const fv = fairValues.get(tm.conditionId.trim().toLowerCase());
  if (fv && fv.expires_at > curNow + 180_000) return false;
  if (saturated.has(tm.theme) && !hasPrunedArm) return false;
  return true;
}

/**
 * PM-LIVE-LINTER (wave 108): catalyst-score comparison for two tracked markets
 * with the starvation-aware daily-resolving priority applied. Shared by
 * `rankWatchMarkets` and the watch window's uncalibrated-catalyst trigger sort
 * so both ranking stages stay consistent and `engine-watch.ts` stays lean.
 * Non-finite scores clamp to 0 (house EVERGREEN-INVARIANT sanitization style);
 * under starvation a daily-resolving market outranks any non-daily market,
 * otherwise the order is the prior catalyst-score-descending one.
 */
export function compareTrackedCatalyst(
  a: TrackedMarket,
  b: TrackedMarket,
  now: number,
  starvation: boolean,
): number {
  return compareWatchStarvationPriority(
    { catalystScore: scoreTrackedCatalyst(a), endDateIso: a.endDateIso },
    { catalystScore: scoreTrackedCatalyst(b), endDateIso: b.endDateIso },
    now,
    starvation,
  );
}

/**
 * Rank a candidate pool: triggered first (in trigger order), then uncapped
 * themes, then uncalibrated, then catalyst score.
 *
 * PM-LIVE-LINTER (wave 108): the final catalyst-score tier honours the
 * starvation-aware daily-resolving priority (`compareWatchStarvationPriority`)
 * so a low-volume daily-resolving market that survived the universe cap is not
 * buried under high-volume non-daily markets during a zero-trade streak.
 * Discovery-side only — when `starvation` is false (the default) the ordering
 * is byte-identical to the prior catalyst-score sort.
 */
export function rankWatchMarkets(
  poolMarkets: TrackedMarket[],
  triggeredConditionIds: string[],
  saturatedSet: Set<string>,
  fairValues: Map<string, FairValueRow>,
  starvation = false,
  now = Date.now(),
): TrackedMarket[] {
  return [...poolMarkets].sort((a, b) => {
    const aTrig = triggeredConditionIds.indexOf(a.conditionId);
    const bTrig = triggeredConditionIds.indexOf(b.conditionId);
    if (aTrig >= 0 && bTrig < 0) return -1;
    if (bTrig >= 0 && aTrig < 0) return 1;
    if (aTrig >= 0 && bTrig >= 0) return aTrig - bTrig;

    const aUncal = !fairValues.has(a.conditionId.trim().toLowerCase()) ? 1 : 0;
    const bUncal = !fairValues.has(b.conditionId.trim().toLowerCase()) ? 1 : 0;
    const aUncap = !saturatedSet.has(a.theme) ? 1 : 0;
    const bUncap = !saturatedSet.has(b.theme) ? 1 : 0;
    if (aUncap !== bUncap) return bUncap - aUncap;
    if (aUncal !== bUncal) return bUncal - aUncal;
    return compareTrackedCatalyst(a, b, now, starvation);
  });
}

/** Reserve at most 1 capped-theme candidate when a PRUNED arm needs shadow validation; fall back to the top-K ranked. */
export function pickWatchCandidates(
  ranked: TrackedMarket[],
  triggeredSet: Set<string>,
  saturatedSet: Set<string>,
  hasPrunedArm: boolean,
  topK: number,
): TrackedMarket[] {
  const picked: TrackedMarket[] = [];
  let cappedPicked = 0;
  for (const tm of ranked) {
    if (picked.length >= topK) break;
    const isTrig = triggeredSet.has(tm.conditionId);
    if (!isTrig && saturatedSet.has(tm.theme)) {
      if (!hasPrunedArm || cappedPicked >= 1) continue;
      cappedPicked++;
    }
    picked.push(tm);
  }
  return picked.length > 0 ? picked : ranked.slice(0, topK);
}