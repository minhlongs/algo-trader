/**
 * Engine 2: Fresh Binary Smart-Money Whale Flow w/ [-350, +250] bps alpha-decay guard.
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 */

import { inferMarketTheme } from './poly-desk-inspector';
import {
  defaultLeaderboardFetcher,
  defaultPositionsFetcher,
} from './poly-western-alpha-fetchers';
import { round4, toNum } from './poly-western-alpha-math';
import type {
  RawLeaderboardEntry,
  RawWhalePosition,
  ScanContext,
  WesternAlphaSignal,
} from './poly-western-alpha-types';

/** Engine 2: Fresh Binary Smart-Money Whale Flow w/ [-350, +250] bps alpha-decay guard. */
export async function scanSmartMoneyWhaleFlow(
  ctx: ScanContext,
  opts: {
    maxWhales?: number;
    maxWhaleEventAgeHours?: number;
    minWhaleEntryUsd?: number;
    leaderboardFetcher?: (limit: number) => Promise<RawLeaderboardEntry[]>;
    positionsFetcher?: (wallet: string) => Promise<RawWhalePosition[]>;
  } = {},
): Promise<{ signals: WesternAlphaSignal[]; whalesScanned: number; positionsInspected: number }> {
  const maxWhales = opts.maxWhales ?? 12;
  const maxAgeHours = opts.maxWhaleEventAgeHours ?? 72;
  const minEntryUsd = opts.minWhaleEntryUsd ?? 1500;
  const fetchLb = opts.leaderboardFetcher ?? defaultLeaderboardFetcher;
  const fetchPos = opts.positionsFetcher ?? defaultPositionsFetcher;

  const lb = await fetchLb(Math.max(maxWhales + 3, 15));
  const wallets = lb
    .filter((w) => typeof w.user_id === 'string' && w.user_id.startsWith('0x') && (w.pnl ?? 0) >= 5_000)
    .slice(0, maxWhales);

  const posResults = await Promise.allSettled(wallets.map((w) => fetchPos(w.user_id!)));
  let positionsInspected = 0;

  interface WhaleMarketAgg {
    conditionId: string;
    title: string;
    endDateIso: string;
    hoursToExpiry: number;
    currentYesPrice: number;
    yesUsd: number;
    noUsd: number;
    yesCostAvgSum: number;
    noCostAvgSum: number;
    yesWallets: Set<string>;
    noWallets: Set<string>;
    latestAgeHours: number;
  }

  const aggMap = new Map<string, WhaleMarketAgg>();

  for (let i = 0; i < posResults.length; i++) {
    const r = posResults[i];
    if (r.status !== 'fulfilled') continue;
    const wallet = wallets[i].user_id!.toLowerCase();
    for (const p of r.value) {
      positionsInspected++;
      if (String(p.status ?? '').toUpperCase() !== 'OPEN' || !p.condition_id) continue;
      const outcome = String(p.outcome ?? '').trim().toLowerCase();
      if (outcome !== 'yes' && outcome !== 'no') continue;

      const entryCost = toNum(p.entry_cost_usdc) ?? 0;
      const avgPrice = toNum(p.avg_price);
      const curPrice = toNum(p.current_price);
      if (entryCost < minEntryUsd || avgPrice === null || curPrice === null) continue;
      if (curPrice < 0.08 || curPrice > 0.92) continue;

      const endDateIso = (p.end_date || '').trim();
      const endMs = endDateIso ? Date.parse(endDateIso) : NaN;
      if (!Number.isFinite(endMs) || endMs <= ctx.now) continue;
      const hoursToExpiry = Number(((endMs - ctx.now) / 3_600_000).toFixed(1));
      if (hoursToExpiry <= 2 || hoursToExpiry / 24 > ctx.maxDaysToExpiry) continue;

      const rawEventAt = toNum(p.last_event_at);
      let lastEventMs = NaN;
      if (rawEventAt !== null && rawEventAt > 0) {
        lastEventMs = rawEventAt < 1e12 ? rawEventAt * 1000 : rawEventAt;
      } else if (typeof p.last_event_at === 'string' && p.last_event_at.trim()) {
        lastEventMs = Date.parse(p.last_event_at.trim());
      }
      if (!Number.isFinite(lastEventMs) || lastEventMs <= 0) continue;
      const ageHours = Math.max(0, (ctx.now - lastEventMs) / 3_600_000);
      if (ageHours > maxAgeHours) continue;

      const cid = p.condition_id.trim();
      const curYesPrice = outcome === 'yes' ? curPrice : round4(1 - curPrice);
      const existing = aggMap.get(cid) ?? {
        conditionId: cid,
        title: (p.title || cid).trim(),
        endDateIso,
        hoursToExpiry,
        currentYesPrice: curYesPrice,
        yesUsd: 0,
        noUsd: 0,
        yesCostAvgSum: 0,
        noCostAvgSum: 0,
        yesWallets: new Set<string>(),
        noWallets: new Set<string>(),
        latestAgeHours: ageHours,
      };
      if (ageHours < existing.latestAgeHours) existing.latestAgeHours = ageHours;
      if (outcome === 'yes') {
        existing.yesUsd += entryCost;
        existing.yesCostAvgSum += entryCost * avgPrice;
        existing.yesWallets.add(wallet);
      } else {
        existing.noUsd += entryCost;
        existing.noCostAvgSum += entryCost * avgPrice;
        existing.noWallets.add(wallet);
      }
      aggMap.set(cid, existing);
    }
  }

  const signals: WesternAlphaSignal[] = [];
  for (const m of aggMap.values()) {
    if (ctx.openMarketIds.has(m.conditionId)) continue;
    const dominantSide: 'YES' | 'NO' = m.yesUsd >= m.noUsd ? 'YES' : 'NO';
    const dominantUsd = dominantSide === 'YES' ? m.yesUsd : m.noUsd;
    const opposingUsd = dominantSide === 'YES' ? m.noUsd : m.yesUsd;
    const netConvictionUsd = dominantUsd - opposingUsd;
    if (netConvictionUsd < 2500 || dominantUsd < 2.5 * Math.max(1, opposingUsd)) continue;

    const avgEntry =
      dominantSide === 'YES'
        ? m.yesCostAvgSum / Math.max(1, m.yesUsd)
        : m.noCostAvgSum / Math.max(1, m.noUsd);
    const curSidePrice = dominantSide === 'YES' ? m.currentYesPrice : round4(1 - m.currentYesPrice);
    const alphaDecayBps = Math.round((curSidePrice - avgEntry) * 10_000);
    // Golden window: avoid chasing late (+250bps) and avoid catching dead falling knives (<-350bps)
    if (alphaDecayBps < -350 || alphaDecayBps > 250) continue;

    const whaleCount = dominantSide === 'YES' ? m.yesWallets.size : m.noWallets.size;
    const estEdge = Math.min(
      0.14,
      round4(
        0.055 +
          Math.min(0.05, netConvictionUsd / 200_000) +
          Math.max(0, -alphaDecayBps / 10_000),
      ),
    );
    const theme = inferMarketTheme(m.title);
    const days = Math.max(0.25, m.hoursToExpiry / 24);
    const velocityBpsPerDay = Math.round((estEdge * 10_000) / days);
    const capped = ctx.saturatedThemes.has(theme);
    const cd = ctx.cooldownIds.has(m.conditionId);

    signals.push({
      kind: 'SMART_MONEY',
      strategyArm: 'smart-money-flow',
      conditionId: m.conditionId,
      question: m.title,
      eventTitle: m.title,
      theme,
      themeCapped: capped,
      alreadyOpen: false,
      onCooldown: cd,
      recommendedSide: dominantSide,
      marketMidPrice: round4(curSidePrice),
      estimatedEdge: estEdge,
      hoursToExpiry: m.hoursToExpiry,
      velocityBpsPerDay,
      liquidityUsd: 0,
      volume24hr: Math.round(netConvictionUsd),
      alphaSummary: `${whaleCount} whale(s) $${Math.round(netConvictionUsd).toLocaleString('en-US')} net ${dominantSide} (avg=${avgEntry.toFixed(3)} cur=${curSidePrice.toFixed(3)} decay=${alphaDecayBps >= 0 ? '+' : ''}${alphaDecayBps}bps age=${Math.round(m.latestAgeHours)}h)`,
      rankScore:
        velocityBpsPerDay * (capped || cd ? 0.25 : 1) +
        whaleCount * 180 +
        Math.min(350, netConvictionUsd / 500),
    });
  }

  return { signals, whalesScanned: wallets.length, positionsInspected };
}
