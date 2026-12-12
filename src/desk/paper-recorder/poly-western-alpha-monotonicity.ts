/**
 * Engine 1b: Intra-Event Strike Ladder & Calendar Deadline Monotonicity Arb.
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 */

import { round4 } from './poly-western-alpha-math';
import {
  extractCalendarStem,
  extractUpwardThreshold,
  type ParsedBinaryMarket,
} from './poly-western-alpha-parse';
import type { ScanContext, WesternAlphaSignal } from './poly-western-alpha-types';

/**
 * Flags monotonicity inversions within one event: a harder strike (or later
 * deadline) priced >= 1.5c richer than an easier one (or earlier deadline) is a
 * structural mispricing — fade the richer leg via its cheaper side.
 */
export function scanMonotonicityArbs(
  parsedAll: ParsedBinaryMarket[],
  eventTitle: string,
  ctx: ScanContext,
): WesternAlphaSignal[] {
  const signals: WesternAlphaSignal[] = [];

  const liquidInWindow = parsedAll.filter(
    (m) =>
      m.liquidity >= ctx.minLiquidity &&
      m.hoursToExpiry / 24 <= ctx.maxDaysToExpiry,
  );
  if (liquidInWindow.length < 2) return signals;

  // Strike ladder pairs sharing stem & expiry day
  const byStrikeStem = new Map<string, Array<{ m: ParsedBinaryMarket; strike: number }>>();
  const byCalStem = new Map<string, ParsedBinaryMarket[]>();
  for (const m of liquidInWindow) {
    const th = extractUpwardThreshold(m.question);
    if (th) {
      const key = `${th.stem}::${m.endDateIso.slice(0, 10)}`;
      const arr = byStrikeStem.get(key) ?? [];
      arr.push({ m, strike: th.strike });
      byStrikeStem.set(key, arr);
    }
    const cal = extractCalendarStem(m.question);
    if (cal) {
      const arr = byCalStem.get(cal) ?? [];
      arr.push(m);
      byCalStem.set(cal, arr);
    }
  }

  for (const group of byStrikeStem.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.strike - b.strike);
    for (let i = 0; i < group.length - 1; i++) {
      const easier = group[i]; // smaller strike K1 -> must have >= yesMid
      for (let j = i + 1; j < group.length; j++) {
        const harder = group[j]; // larger strike K2 -> must have <= yesMid
        if (harder.strike <= easier.strike) continue;
        if (easier.m.yesMid < 0.03 || easier.m.yesMid > 0.97 || harder.m.yesMid < 0.03 || harder.m.yesMid > 0.97) {
          continue;
        }
        const diff = round4(harder.m.yesMid - easier.m.yesMid);
        if (diff >= 0.015) {
          const pickHarderNo = harder.m.liquidity >= easier.m.liquidity;
          const target = pickHarderNo ? harder.m : easier.m;
          if (ctx.openMarketIds.has(target.conditionId)) continue;
          const sidePrice = pickHarderNo ? target.noMid : target.yesMid;
          if (sidePrice < 0.04 || sidePrice > 0.96) continue;
          const estEdge = Math.min(0.18, round4(Math.max(0.05, diff + 0.02)));
          const days = Math.max(0.25, target.hoursToExpiry / 24);
          const velocityBpsPerDay = Math.round((estEdge * 10_000) / days);
          const capped = ctx.saturatedThemes.has(target.theme);
          const cd = ctx.cooldownIds.has(target.conditionId);
          signals.push({
            kind: 'MONOTONIC_ARB',
            strategyArm: 'negrisk-structural-arb',
            conditionId: target.conditionId,
            question: target.question,
            eventTitle,
            theme: target.theme,
            themeCapped: capped,
            alreadyOpen: false,
            onCooldown: cd,
            recommendedSide: pickHarderNo ? 'NO' : 'YES',
            marketMidPrice: pickHarderNo ? target.noMid : target.yesMid,
            estimatedEdge: estEdge,
            hoursToExpiry: target.hoursToExpiry,
            velocityBpsPerDay,
            liquidityUsd: Math.round(target.liquidity),
            volume24hr: Math.round(target.volume24hr),
            alphaSummary: `Strike inversion K=${harder.strike} (${harder.m.yesMid.toFixed(3)}) vs K=${easier.strike} (${easier.m.yesMid.toFixed(3)})`,
            rankScore: velocityBpsPerDay * (capped || cd ? 0.25 : 1) + 200,
          });
        }
      }
    }
  }

  for (const group of byCalStem.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.endMs - b.endMs);
    for (let i = 0; i < group.length - 1; i++) {
      const earlier = group[i];
      const later = group[i + 1];
      if (later.endMs - earlier.endMs < 12 * 3_600_000) continue;
      if (earlier.yesMid < 0.03 || earlier.yesMid > 0.97 || later.yesMid < 0.03 || later.yesMid > 0.97) {
        continue;
      }
      const diff = round4(earlier.yesMid - later.yesMid);
      if (diff >= 0.015) {
        const pickLaterYes = later.liquidity >= earlier.liquidity;
        const target = pickLaterYes ? later : earlier;
        if (ctx.openMarketIds.has(target.conditionId)) continue;
        const sidePrice = pickLaterYes ? target.yesMid : target.noMid;
        if (sidePrice < 0.04 || sidePrice > 0.96) continue;
        const estEdge = Math.min(0.18, round4(Math.max(0.05, diff + 0.02)));
        const days = Math.max(0.25, target.hoursToExpiry / 24);
        const velocityBpsPerDay = Math.round((estEdge * 10_000) / days);
        const capped = ctx.saturatedThemes.has(target.theme);
        const cd = ctx.cooldownIds.has(target.conditionId);
        signals.push({
          kind: 'MONOTONIC_ARB',
          strategyArm: 'negrisk-structural-arb',
          conditionId: target.conditionId,
          question: target.question,
          eventTitle,
          theme: target.theme,
          themeCapped: capped,
          alreadyOpen: false,
          onCooldown: cd,
          recommendedSide: pickLaterYes ? 'YES' : 'NO',
          marketMidPrice: sidePrice,
          estimatedEdge: estEdge,
          hoursToExpiry: target.hoursToExpiry,
          velocityBpsPerDay,
          liquidityUsd: Math.round(target.liquidity),
          volume24hr: Math.round(target.volume24hr),
          alphaSummary: `Calendar inversion ${earlier.endDateIso.slice(0, 10)} (${earlier.yesMid.toFixed(3)}) >= ${later.endDateIso.slice(0, 10)} (${later.yesMid.toFixed(3)})`,
          rankScore: velocityBpsPerDay * (capped || cd ? 0.25 : 1) + 200,
        });
      }
    }
  }

  return signals;
}
