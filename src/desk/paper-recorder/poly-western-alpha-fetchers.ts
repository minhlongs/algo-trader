/**
 * Default keyless public-API fetchers for the Western alpha engines
 * (Gamma events, Data API v2 leaderboard + whale positions).
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 */

import type {
  RawGammaEvent,
  RawLeaderboardEntry,
  RawWhalePosition,
} from './poly-western-alpha-types';

export const defaultEventsFetcher = async (): Promise<RawGammaEvent[]> => {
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

export const defaultLeaderboardFetcher = async (limit: number): Promise<RawLeaderboardEntry[]> => {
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

export const defaultPositionsFetcher = async (wallet: string): Promise<RawWhalePosition[]> => {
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
