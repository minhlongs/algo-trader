/**
 * Engine 3: High-Velocity Low-UMA Endgame Bonds (expiring 3h..168h, mid 0.80..0.94).
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 *
 * Starvation combat (wave 74): daily-resolving markets (24h..72h) get relaxed
 * volume/spread/ask-ceiling floors so the pipeline keeps emitting candidates
 * when the strict 10k-vol / 0.955-ask gates would otherwise starve the desk.
 * Edge/UMA floors remain intact for non-daily markets.
 *
 * Deep starvation combat (wave 86, PM-LIVE-LINTER): when the live handoff
 * reports `starvationMode` (consecutiveZeroTradeTurns >= 20, the L4_ZERO_STREAK
 * threshold), daily-resolving markets get a deeper liquidity/volume floor
 * relaxation (2.5k vs 5k) so the discovery pipeline keeps feeding the shadow-
 * probe / maker-ambush ranking during prolonged zero-trade streaks. Spread,
 * ask ceiling, UMA and side-band gates stay fully intact — no edge floor is
 * weakened and `poly-risk-guard.cjs` invariants are untouched.
 */

import { scanUmaResolutionTraps } from './poly-desk-inspector';
import { round4 } from './poly-western-alpha-math';
import { parseBinaryMarket } from './poly-western-alpha-parse';
import type {
  RawGammaEvent,
  ScanContext,
  WesternAlphaSignal,
} from './poly-western-alpha-types';

/** Engine 3: High-Velocity Low-UMA Endgame Bonds (expiring 3h..168h, mid 0.80..0.94). */
export function scanHighVelocityEndgame(
  events: RawGammaEvent[],
  ctx: ScanContext,
): WesternAlphaSignal[] {
  const signals: WesternAlphaSignal[] = [];

  for (const ev of events) {
    const eventTitle = (ev.title || '').trim();
    for (const rm of ev.markets ?? []) {
      const m = parseBinaryMarket(rm, eventTitle, ev.endDate, ctx.now);
      if (!m || ctx.openMarketIds.has(m.conditionId)) continue;
      if (m.hoursToExpiry < 3 || m.hoursToExpiry > 168) continue;

      // Starvation combat: daily-resolving markets (24h..72h) get relaxed floors.
      // Wave 86 (PM-LIVE-LINTER): under an active starvation streak the daily
      // liquidity/volume floor deepens to 2.5k so discovery keeps feeding the
      // pipeline; non-daily markets keep the strict 5k/10k floors untouched.
      // The deep relaxation only applies at the default scan floor (ctx.minLiquidity
      // <= 3000), so an explicit caller floor always wins.
      const isDailyResolving = m.hoursToExpiry >= 24 && m.hoursToExpiry <= 72;
      const deepStarvation = ctx.starvationMode === true && ctx.minLiquidity <= 3000;
      const dailyFloor = deepStarvation ? 2_500 : 5_000;
      const minLiquidity = isDailyResolving
        ? (deepStarvation ? dailyFloor : Math.max(ctx.minLiquidity, dailyFloor))
        : Math.max(ctx.minLiquidity, 5_000);
      const minVolume = isDailyResolving ? dailyFloor : 10_000;
      if (m.liquidity < minLiquidity || m.volume24hr < minVolume) continue;

      const spreadThreshold = isDailyResolving ? 0.05 : 0.03;
      if (m.spread !== null && m.spread > spreadThreshold) continue;

      let side: 'YES' | 'NO' | null = null;
      let favoredAsk: number | null = null;
      if (m.yesMid >= 0.8 && m.yesMid <= 0.94) {
        side = 'YES';
        favoredAsk = m.bestAsk ?? m.yesMid;
      } else if (m.yesMid >= 0.06 && m.yesMid <= 0.2) {
        side = 'NO';
        favoredAsk = m.bestBid !== null ? round4(1 - m.bestBid) : m.noMid;
      }
      if (!side || favoredAsk === null || favoredAsk <= 0.5) continue;
      // Daily-resolving markets tolerate a higher ask ceiling (0.965 vs 0.955)
      const askCeiling = isDailyResolving ? 0.965 : 0.955;
      if (favoredAsk >= askCeiling) continue;
      const sideMid = side === 'YES' ? m.yesMid : m.noMid;
      if (Math.abs(favoredAsk - sideMid) > 0.05) continue;

      const uma = scanUmaResolutionTraps(m.question, m.description, m.endDateIso, ctx.now);
      if (
        uma.riskLevel === 'HIGH' ||
        uma.flags.some((f) => f.code === 'INTRADAY_CANDLE_TOUCH' || f.code === 'MULTI_CONDITION_OR_INDEX')
      ) {
        continue;
      }

      const netUpTo97 = Math.max(0.02, round4(0.97 - favoredAsk));
      const days = Math.max(0.25, m.hoursToExpiry / 24);
      const velocityBpsPerDay = Math.round((netUpTo97 * 10_000) / days);
      const capped = ctx.saturatedThemes.has(m.theme);
      const cd = ctx.cooldownIds.has(m.conditionId);

      signals.push({
        kind: 'ENDGAME_VEL',
        strategyArm: 'endgame-bond',
        conditionId: m.conditionId,
        question: m.question,
        eventTitle,
        theme: m.theme,
        themeCapped: capped,
        alreadyOpen: false,
        onCooldown: cd,
        recommendedSide: side,
        marketMidPrice: round4(favoredAsk),
        estimatedEdge: netUpTo97,
        hoursToExpiry: m.hoursToExpiry,
        velocityBpsPerDay,
        liquidityUsd: Math.round(m.liquidity),
        volume24hr: Math.round(m.volume24hr),
        alphaSummary: `${uma.riskLevel}-UMA ${side}@${favoredAsk.toFixed(3)} exp=${m.hoursToExpiry}h -> ${velocityBpsPerDay}bps/day carry`,
        rankScore: velocityBpsPerDay * (capped || cd ? 0.25 : 1),
      });
    }
  }

  return signals;
}
