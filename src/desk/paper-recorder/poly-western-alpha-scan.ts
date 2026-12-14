/**
 * Top-level orchestrator: run full Western 24/7 Alpha discovery across active
 * Polymarket books & Data API v2, dedupe + rank signals into a WesternAlphaReport.
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 */

import { readPolySessionHandoff } from './poly-realtime-streamer-handoff';
import { L4_ZERO_STREAK_THRESHOLD } from './poly-realtime-streamer-starvation';
import type { SqlitePaperStore } from './sqlite-paper-store';
import { defaultEventsFetcher } from './poly-western-alpha-fetchers';
import { scanHighVelocityEndgame } from './poly-western-alpha-endgame';
import { scanNegRiskAndMonotonicity } from './poly-western-alpha-negrisk';
import { scanSmartMoneyWhaleFlow } from './poly-western-alpha-whale-flow';
import type {
  ScanContext,
  WesternAlphaOptions,
  WesternAlphaReport,
  WesternAlphaSignal,
} from './poly-western-alpha-types';

/** Run full Western 24/7 Alpha discovery across active Polymarket books & Data API v2. */
export async function runWesternAlphaScan(
  store: SqlitePaperStore,
  opts: WesternAlphaOptions = {},
): Promise<WesternAlphaReport> {
  const now = opts.now ?? Date.now();
  const deep = opts.deep !== false;
  const topK = Math.max(1, Math.min(20, opts.topK ?? 8));
  const maxDaysToExpiry = Math.max(1, opts.maxDaysToExpiry ?? 60);
  const minLiquidity = Math.max(0, opts.minLiquidity ?? 3000);

  const scorecard = store.scorecard(now);
  const openTrades = store.list({ status: 'open', mode: 'active', limit: 200 });
  const handoff = readPolySessionHandoff();
  const activeCooldowns = new Set<string>(
    Object.entries(handoff?.skipMarkets ?? {})
      .filter(([, e]) => e.expiresAt > now)
      .map(([cid]) => cid),
  );

  // PM-LIVE-LINTER (wave 86): starvation streak detection. The live handoff's
  // `consecutiveZeroTradeTurns` crosses the L4_ZERO_STREAK threshold (15 as of
  // wave 169); engines then apply their deeper daily-resolving discovery
  // relaxation so the pipeline keeps feeding candidates during prolonged
  // zero-trade streaks.
  const starvationMode = (handoff?.consecutiveZeroTradeTurns ?? 0) >= L4_ZERO_STREAK_THRESHOLD;

  const ctx: ScanContext = {
    now,
    maxDaysToExpiry,
    minLiquidity,
    saturatedThemes: new Set(scorecard.saturatedThemes.map((t) => t.toLowerCase())),
    openMarketIds: new Set(openTrades.map((t) => t.market_id)),
    cooldownIds: activeCooldowns,
    starvationMode,
  };

  const fetchEvents = opts.eventsFetcher ?? defaultEventsFetcher;
  const [events, whaleResult] = await Promise.all([
    fetchEvents(),
    deep
      ? scanSmartMoneyWhaleFlow(ctx, {
          maxWhales: opts.maxWhales,
          maxWhaleEventAgeHours: opts.maxWhaleEventAgeHours,
          minWhaleEntryUsd: opts.minWhaleEntryUsd,
          leaderboardFetcher: opts.leaderboardFetcher,
          positionsFetcher: opts.positionsFetcher,
        })
      : Promise.resolve({ signals: [] as WesternAlphaSignal[], whalesScanned: 0, positionsInspected: 0 }),
  ]);

  const negRes = scanNegRiskAndMonotonicity(events, ctx);
  const endgameSignals = scanHighVelocityEndgame(events, ctx);

  // Deduplicate keeping highest rankScore per (conditionId, recommendedSide)
  const bestByKey = new Map<string, WesternAlphaSignal>();
  for (const sig of [...negRes.signals, ...whaleResult.signals, ...endgameSignals]) {
    const k = `${sig.conditionId}:${sig.recommendedSide}`;
    const prev = bestByKey.get(k);
    if (!prev || sig.rankScore > prev.rankScore) {
      bestByKey.set(k, sig);
    }
  }

  const ranked = Array.from(bestByKey.values())
    .sort((a, b) => b.rankScore - a.rankScore || a.hoursToExpiry - b.hoursToExpiry)
    .slice(0, topK);

  return {
    timestamp: new Date(now).toISOString(),
    deep,
    eventsScanned: events.length,
    negriskEventsChecked: negRes.negriskEventsChecked,
    whalesScanned: whaleResult.whalesScanned,
    positionsInspected: whaleResult.positionsInspected,
    signalsFound: bestByKey.size,
    saturatedThemes: scorecard.saturatedThemes,
    signals: ranked,
  };
}
