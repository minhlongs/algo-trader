/**
 * Engine 1a: NegRisk Overround Fade (sumYesMid >= 1.045) + the structural
 * orchestrator composing it with the monotonicity arb engine.
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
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
    .sort((a, b) => b.yesMid * Math.log10(b.liquidity + 10) - a.yesMid * Math.log10(a.liquidity + 10));

  const target = eligible[0];
  if (!target) return { checked: true, signal: null };

  const rawEdge = Math.min(
    0.14,
    round4((sumYesMid - 1.0) * (target.yesMid / sumYesMid) * 1.35),
  );
  if (rawEdge < 0.03) return { checked: true, signal: null };

  const overroundBps = Math.round((sumYesMid - 1.0) * 10_000);
  const days = Math.max(0.25, target.hoursToExpiry / 24);
  const velocityBpsPerDay = Math.round((rawEdge * 10_000) / days);
  const capped = ctx.saturatedThemes.has(target.theme);
  const cd = ctx.cooldownIds.has(target.conditionId);
  const signal: WesternAlphaSignal = {
    kind: 'NEGRISK_OVERROUND_FADE',
    strategyArm: 'negrisk-structural-arb',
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
