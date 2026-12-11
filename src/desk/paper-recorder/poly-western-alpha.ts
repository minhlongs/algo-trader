/**
 * PolyKit v3 — Western 24/7 Quantitative Alpha Engines (0-LLM, deterministic).
 *
 * Implements the three empirical edges filtered through Fable 5.1 live API spikes:
 *   1. NegRisk Overround Fade & Intra-Event Monotonicity Arb (`negrisk-structural-arb`)
 *   2. Filtered Smart-Money Whale Flow w/ [-350, +250] bps alpha-decay guard (`smart-money-flow`)
 *   3. High-Velocity Low-UMA Endgame Bonds (`endgame-bond`)
 */

import { inferMarketTheme, scanUmaResolutionTraps } from './poly-desk-inspector';
import { readPolySessionHandoff } from './poly-realtime-streamer';
import type { SqlitePaperStore } from './sqlite-paper-store';

export interface RawGammaMarket {
  conditionId?: string;
  question?: string;
  description?: string;
  endDate?: string;
  outcomes?: string | string[];
  outcomePrices?: string | Array<string | number>;
  bestBid?: number | string | null;
  bestAsk?: number | string | null;
  volume24hr?: number | string | null;
  liquidity?: number | string | null;
  active?: boolean;
  closed?: boolean;
  negRisk?: boolean;
  enableNegRisk?: boolean;
  groupItemTitle?: string;
}

export interface RawGammaEvent {
  id?: string;
  title?: string;
  slug?: string;
  negRisk?: boolean;
  enableNegRisk?: boolean;
  endDate?: string;
  markets?: RawGammaMarket[];
}

export interface RawLeaderboardEntry {
  rank?: number;
  user_id?: string;
  pnl?: number;
  volume?: number;
  user_name?: string;
}

export interface RawWhalePosition {
  proxy_wallet?: string;
  condition_id?: string;
  entry_cost_usdc?: number | string;
  avg_price?: number | string;
  current_price?: number | string;
  status?: string;
  outcome?: string;
  title?: string;
  end_date?: string;
  last_event_at?: number | string;
}

export type WesternAlphaKind =
  | 'NEGRISK_OVERROUND_FADE'
  | 'MONOTONIC_ARB'
  | 'SMART_MONEY'
  | 'ENDGAME_VEL';

export type WesternStrategyArm =
  | 'negrisk-structural-arb'
  | 'smart-money-flow'
  | 'endgame-bond';

export interface WesternAlphaSignal {
  kind: WesternAlphaKind;
  strategyArm: WesternStrategyArm;
  conditionId: string;
  question: string;
  eventTitle: string;
  theme: string;
  themeCapped: boolean;
  alreadyOpen: boolean;
  onCooldown: boolean;
  recommendedSide: 'YES' | 'NO';
  marketMidPrice: number;
  estimatedEdge: number;
  hoursToExpiry: number;
  velocityBpsPerDay: number;
  liquidityUsd: number;
  volume24hr: number;
  alphaSummary: string;
  rankScore: number;
}

export interface WesternAlphaOptions {
  deep?: boolean;
  topK?: number;
  maxDaysToExpiry?: number;
  minLiquidity?: number;
  maxWhales?: number;
  maxWhaleEventAgeHours?: number;
  minWhaleEntryUsd?: number;
  now?: number;
  eventsFetcher?: () => Promise<RawGammaEvent[]>;
  leaderboardFetcher?: (limit: number) => Promise<RawLeaderboardEntry[]>;
  positionsFetcher?: (wallet: string) => Promise<RawWhalePosition[]>;
}

export interface WesternAlphaReport {
  timestamp: string;
  deep: boolean;
  eventsScanned: number;
  negriskEventsChecked: number;
  whalesScanned: number;
  positionsInspected: number;
  signalsFound: number;
  saturatedThemes: string[];
  signals: WesternAlphaSignal[];
}

interface ParsedBinaryMarket {
  conditionId: string;
  question: string;
  description: string;
  eventTitle: string;
  theme: string;
  yesMid: number;
  noMid: number;
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  liquidity: number;
  volume24hr: number;
  endDateIso: string;
  endMs: number;
  hoursToExpiry: number;
}

function parseJsonOrArray(val: unknown): unknown[] {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return [];
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function toNum(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function parseBinaryMarket(
  m: RawGammaMarket,
  eventTitle: string,
  fallbackEndDate: string | undefined,
  now: number,
): ParsedBinaryMarket | null {
  if (!m.active || m.closed || !m.conditionId) return null;
  const outcomes = parseJsonOrArray(m.outcomes).map((o) => String(o).trim().toLowerCase());
  if (outcomes.length !== 2 || outcomes[0] !== 'yes' || outcomes[1] !== 'no') return null;

  const prices = parseJsonOrArray(m.outcomePrices).map((p) => Number(p));
  if (prices.length < 2 || !Number.isFinite(prices[0]) || prices[0] <= 0.005 || prices[0] >= 0.995) {
    return null;
  }

  const endDateIso = (m.endDate || fallbackEndDate || '').trim();
  const endMs = endDateIso ? Date.parse(endDateIso) : NaN;
  if (!Number.isFinite(endMs) || endMs <= now) return null;

  const hoursToExpiry = Number(((endMs - now) / 3_600_000).toFixed(1));
  if (hoursToExpiry <= 2) return null;

  const question = (m.question || '').trim();
  const description = (m.description || '').trim();
  if (!question) return null;

  const yesMid = round4(prices[0]);
  const rawNoPrice = prices[1];
  const noMid = round4(
    Number.isFinite(rawNoPrice) && rawNoPrice > 0.005 && rawNoPrice < 0.995
      ? rawNoPrice
      : 1 - yesMid,
  );
  const rawBid = toNum(m.bestBid);
  const rawAsk = toNum(m.bestAsk);
  const bestBid = rawBid !== null && rawBid > 0 && rawBid < 1 ? rawBid : null;
  const bestAsk = rawAsk !== null && rawAsk > 0 && rawAsk < 1 ? rawAsk : null;
  const spread =
    bestBid !== null && bestAsk !== null && bestAsk >= bestBid
      ? round4(bestAsk - bestBid)
      : null;

  return {
    conditionId: m.conditionId.trim(),
    question,
    description,
    eventTitle: eventTitle.trim() || question,
    theme: inferMarketTheme(question, description),
    yesMid,
    noMid,
    bestBid,
    bestAsk,
    spread,
    liquidity: Math.max(0, toNum(m.liquidity) ?? 0),
    volume24hr: Math.max(0, toNum(m.volume24hr) ?? 0),
    endDateIso,
    endMs,
    hoursToExpiry,
  };
}

function extractUpwardThreshold(question: string): { stem: string; strike: number } | null {
  if (/\b(?:below|under|dip|drop|less than|at most|lower than|not reach|never reach|not exceed|fail to)\b|<=/i.test(question)) {
    return null;
  }
  const re = /(?:above|over|reach|hit|exceed|>=|>)\s*\$?\s*([\d,]+(?:\.\d+)?)\s*([kmb])?\b/i;
  const m = re.exec(question);
  if (!m) return null;
  const base = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(base) || base <= 0) return null;
  const unit = (m[2] || '').toLowerCase();
  const mult = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : unit === 'b' ? 1_000_000_000 : 1;
  const strike = base * mult;
  const stem = question
    .replace(m[0], '<THRESHOLD>')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return { stem, strike };
}

function extractCalendarStem(question: string): string | null {
  const re = /\b(?:by|before|on or before)\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:,?\s*\d{4})?\b/i;
  const m = re.exec(question);
  if (!m) return null;
  return question
    .replace(m[0], '<DEADLINE>')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const defaultEventsFetcher = async (): Promise<RawGammaEvent[]> => {
  try {
    const resp = await fetch(
      'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=100&order=volume24hr&ascending=false',
      { headers: { 'User-Agent': 'algo-trader/3.1' }, signal: AbortSignal.timeout(8_000) },
    );
    if (!resp.ok) return [];
    const data = (await resp.json()) as unknown;
    return Array.isArray(data) ? (data as RawGammaEvent[]) : [];
  } catch {
    return [];
  }
};

const LEADERBOARD_CATEGORIES = ['POLITICS', 'ECONOMICS', 'FINANCE', 'CRYPTO', 'TECH'] as const;

const defaultLeaderboardFetcher = async (limit: number): Promise<RawLeaderboardEntry[]> => {
  const perCat = Math.max(3, Math.ceil(limit / 3));
  const results = await Promise.allSettled(
    LEADERBOARD_CATEGORIES.map(async (cat) => {
      const resp = await fetch(
        `https://data-api.polymarket.com/v2/leaderboard?limit=${perCat}&timePeriod=week&category=${cat}`,
        { headers: { 'User-Agent': 'algo-trader/3.1' }, signal: AbortSignal.timeout(6_000) },
      );
      if (!resp.ok) return [] as RawLeaderboardEntry[];
      const body = (await resp.json()) as { data?: RawLeaderboardEntry[] } | RawLeaderboardEntry[];
      return Array.isArray(body) ? body : Array.isArray(body.data) ? body.data : [];
    }),
  );

  const byWallet = new Map<string, RawLeaderboardEntry>();
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const row of r.value) {
      if (typeof row.user_id !== 'string' || !row.user_id.startsWith('0x')) continue;
      const key = row.user_id.toLowerCase();
      const prev = byWallet.get(key);
      if (!prev || (row.pnl ?? 0) > (prev.pnl ?? 0)) {
        byWallet.set(key, row);
      }
    }
  }

  return Array.from(byWallet.values())
    .sort((a, b) => (b.pnl ?? 0) - (a.pnl ?? 0))
    .slice(0, Math.max(limit, 15));
};

const defaultPositionsFetcher = async (wallet: string): Promise<RawWhalePosition[]> => {
  try {
    const resp = await fetch(
      `https://data-api.polymarket.com/v2/positions?user=${encodeURIComponent(wallet)}&limit=20`,
      { headers: { 'User-Agent': 'algo-trader/3.1' }, signal: AbortSignal.timeout(5_000) },
    );
    if (!resp.ok) return [];
    const body = (await resp.json()) as { data?: RawWhalePosition[] } | RawWhalePosition[];
    return Array.isArray(body) ? body : Array.isArray(body.data) ? body.data : [];
  } catch {
    return [];
  }
};

interface ScanContext {
  now: number;
  maxDaysToExpiry: number;
  minLiquidity: number;
  saturatedThemes: Set<string>;
  openMarketIds: Set<string>;
  cooldownIds: Set<string>;
}

/** Engine 1: NegRisk Overround Fade (sumYesMid >= 1.045) + Monotonic Strike/Calendar Arbs. */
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
    if ((ev.negRisk || ev.enableNegRisk) && parsedAll.length >= 3) {
      negriskEventsChecked++;
      const sortedExp = [...parsedAll].sort((a, b) => a.hoursToExpiry - b.hoursToExpiry);
      const medianHours = sortedExp[Math.floor(sortedExp.length / 2)].hoursToExpiry;
      if (medianHours / 24 <= ctx.maxDaysToExpiry) {
        const sumYesMid = round4(parsedAll.reduce((s, m) => s + m.yesMid, 0));
        if (sumYesMid >= 1.045) {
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
          if (target) {
            const rawEdge = Math.min(
              0.14,
              round4((sumYesMid - 1.0) * (target.yesMid / sumYesMid) * 1.35),
            );
            if (rawEdge >= 0.03) {
              const overroundBps = Math.round((sumYesMid - 1.0) * 10_000);
              const days = Math.max(0.25, target.hoursToExpiry / 24);
              const velocityBpsPerDay = Math.round((rawEdge * 10_000) / days);
              const capped = ctx.saturatedThemes.has(target.theme);
              const cd = ctx.cooldownIds.has(target.conditionId);
              signals.push({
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
              });
            }
          }
        }
      }
    }

    // 1b. Intra-Event Strike & Calendar Monotonicity Inversions
    const liquidInWindow = parsedAll.filter(
      (m) =>
        m.liquidity >= ctx.minLiquidity &&
        m.hoursToExpiry / 24 <= ctx.maxDaysToExpiry,
    );
    if (liquidInWindow.length < 2) continue;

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
  }

  return { signals, negriskEventsChecked };
}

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
      if (m.liquidity < Math.max(ctx.minLiquidity, 5000) || m.volume24hr < 10_000) continue;
      if (m.spread !== null && m.spread > 0.03) continue;

      let side: 'YES' | 'NO' | null = null;
      let favoredAsk: number | null = null;
      if (m.yesMid >= 0.8 && m.yesMid <= 0.94) {
        side = 'YES';
        favoredAsk = m.bestAsk ?? m.yesMid;
      } else if (m.yesMid >= 0.06 && m.yesMid <= 0.2) {
        side = 'NO';
        favoredAsk = m.bestBid !== null ? round4(1 - m.bestBid) : m.noMid;
      }
      if (!side || favoredAsk === null || favoredAsk <= 0.5 || favoredAsk >= 0.955) continue;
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

  const ctx: ScanContext = {
    now,
    maxDaysToExpiry,
    minLiquidity,
    saturatedThemes: new Set(scorecard.saturatedThemes.map((t) => t.toLowerCase())),
    openMarketIds: new Set(openTrades.map((t) => t.market_id)),
    cooldownIds: activeCooldowns,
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

export { round2, round4 };
