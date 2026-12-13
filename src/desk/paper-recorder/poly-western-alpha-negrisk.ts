/**
 * Engine 1a: NegRisk Overround Fade (sumYesMid >= 1.045) + the structural
 * orchestrator composing it with the monotonicity arb engine.
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 *
 * Starvation combat (wave 74): when no leg clears the strict `edge >= 0.03`
 * gate, emit a starvation-fallback signal on the highest-liquidity daily-
 * resolving (24h..72h) leg with a small edge (>= 0.015) so the pipeline keeps
 * flowing. The fallback never fires on non-daily markets and preserves the
 * edge/UMA floors for the primary overround-fade path.
 */

import { round4 } from './poly-western-alpha-math';
import { parseBinaryMarket, type ParsedBinaryMarket } from './poly-western-alpha-parse';
import { scanMonotonicityArbs } from './poly-western-alpha-monotonicity';
import type {
  RawGammaEvent,
  ScanContext,
  WesternAlphaSignal,
} from './poly-western-alpha-types';

/**
 * Engine 1a: when a NegRisk event's Yes mids sum to >= 1.045 the basket carries
 * structural vig — fade the most-hyped eligible leg (yesMid in [0.12, 0.88])
 * via NO. `checked` mirrors the original negriskEventsChecked counter (a
 * negRisk event with >= 3 parseable legs), independent of whether a signal fires.
 */
export function scanNegRiskOverroundFade(
  negRiskEnabled: boolean,
  parsedAll: ParsedBinaryMarket[],
  eventTitle: string,
  ctx: ScanContext,
): { checked: boolean; signal: WesternAlphaSignal | null } {
  if (!negRiskEnabled || parsedAll.length < 3) return { checked: false, signal: null };

  const sortedExp = [...parsedAll].sort((a, b) => a.hoursToExpiry - b.hoursToExpiry);
  const medianHours = sortedExp[Math.floor(sortedExp.length / 2)].hoursToExpiry;
  if (medianHours / 24 > ctx.maxDaysToExpiry) return { checked: true, signal: null };

  const sumYesMid = round4(parsedAll.reduce((s, m) => s + m.yesMid, 0));
  if (sumYesMid < 1.045) return { checked: true, signal: null };

  const eligible = parsedAll
    .filter(
      (m) =>
        m.liquidity >= ctx.minLiquidity &&
        m.hoursToExpiry / 24 <= ctx.maxDaysToExpiry &&
        m.yesMid >= 0.12 &&
        m.yesMid <= 0.88 &&
        !ctx.openMarketIds.has(m.conditionId),
    )
    .sort((a, b) => {
      // Boost daily-resolving markets (24h..72h) to combat starvation while keeping edge/liquidity ranking
      const aDailyBoost = (a.hoursToExpiry >= 24 && a.hoursToExpiry <= 72) ? 1.3 : 1.0;
      const bDailyBoost = (b.hoursToExpiry >= 24 && b.hoursToExpiry <= 72) ? 1.3 : 1.0;
      return (b.yesMid * Math.log10(b.liquidity + 10) * bDailyBoost) - (a.yesMid * Math.log10(a.liquidity + 10) * aDailyBoost);
    });

  // Find first eligible leg with rawEdge >= 0.03 (fall through if boost flips to low-edge leg)
  let target: typeof eligible[0] | null = null;
  let rawEdge = 0;
  let isStarvationFallback = false;
  for (const candidate of eligible) {
    const edge = Math.min(0.14, round4((sumYesMid - 1.0) * (candidate.yesMid / sumYesMid) * 1.35));
    if (edge >= 0.03) {
      target = candidate;
      rawEdge = edge;
      break;
    }
  }

  // Starvation fallback: when no leg clears the strict 0.03 edge gate, emit a
  // small-edge signal on the highest-liquidity daily-resolving (24h..72h) leg
  // so the pipeline keeps flowing. Never fires on non-daily markets.
  // Tagged with `strategyArm: 'negrisk-structural-arb-starvation'` for downstream attribution.
  if (!target) {
    const dailyEligible = eligible
      .filter((m) => m.hoursToExpiry >= 24 && m.hoursToExpiry <= 72)
      .sort((a, b) => b.liquidity - a.liquidity);
    if (dailyEligible.length > 0) {
      const fallback = dailyEligible[0];
      const fallbackEdge = Math.min(0.14, round4((sumYesMid - 1.0) * (fallback.yesMid / sumYesMid) * 1.35));
      if (fallbackEdge >= 0.015) {
        target = fallback;
        rawEdge = fallbackEdge;
        // Mark as starvation fallback for downstream PnL attribution
        isStarvationFallback = true;
      }
    }
  }

  if (!target) return { checked: true, signal: null };

  const overroundBps = Math.round((sumYesMid - 1.0) * 10_000);
  const days = Math.max(0.25, target.hoursToExpiry / 24);
  const velocityBpsPerDay = Math.round((rawEdge * 10_000) / days);
  const capped = ctx.saturatedThemes.has(target.theme);
  const cd = ctx.cooldownIds.has(target.conditionId);
  const signal: WesternAlphaSignal = {
    kind: 'NEGRISK_OVERROUND_FADE',
    strategyArm: isStarvationFallback ? 'negrisk-structural-arb-starvation' : 'negrisk-structural-arb',
    conditionId: target.conditionId,
    question: target.question,
    eventTitle,
    theme: target.theme,
    themeCapped: capped,
    alreadyOpen: false,
    onCooldown: cd,
    recommendedSide: 'NO',
    marketMidPrice: target.noMid,
    estimatedEdge: rawEdge,
    hoursToExpiry: target.hoursToExpiry,
    velocityBpsPerDay,
    liquidityUsd: Math.round(target.liquidity),
    volume24hr: Math.round(target.volume24hr),
    alphaSummary: `sumYes=${sumYesMid.toFixed(3)} (+${overroundBps}bps vig, ${parsedAll.length} legs); fade hype YES=${target.yesMid.toFixed(2)} via NO`,
    rankScore:
      velocityBpsPerDay * (capped || cd ? 0.25 : 1) +
      Math.min(400, overroundBps * 0.4),
  };
  return { checked: true, signal };
}

/** Engine 1 orchestrator: NegRisk fade + strike/calendar monotonicity arbs per event. */
export function scanNegRiskAndMonotonicity(
  events: RawGammaEvent[],
  ctx: ScanContext,
): { signals: WesternAlphaSignal[]; negriskEventsChecked: number } {
  const signals: WesternAlphaSignal[] = [];
  let negriskEventsChecked = 0;

  for (const ev of events) {
    const eventTitle = (ev.title || '').trim();
    const rawMkts = Array.isArray(ev.markets) ? ev.markets : [];
    const parsedAll: ParsedBinaryMarket[] = [];
    for (const rm of rawMkts) {
      const p = parseBinaryMarket(rm, eventTitle, ev.endDate, ctx.now);
      if (p) parsedAll.push(p);
    }
    if (parsedAll.length === 0) continue;

    // 1a. NegRisk Overround Fade (never buy naive 2028 sumMid < 1.00 incomplete baskets)
    const fade = scanNegRiskOverroundFade(
      Boolean(ev.negRisk || ev.enableNegRisk),
      parsedAll,
      eventTitle,
      ctx,
    );
    if (fade.checked) negriskEventsChecked++;
    if (fade.signal) signals.push(fade.signal);

    // 1b. Intra-Event Strike & Calendar Monotonicity Inversions
    signals.push(...scanMonotonicityArbs(parsedAll, eventTitle, ctx));
  }

  return { signals, negriskEventsChecked };
}
