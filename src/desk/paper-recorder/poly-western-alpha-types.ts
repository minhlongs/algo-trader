/**
 * Shared type vocabulary for the Western 24/7 Quantitative Alpha Engines.
 * Extracted verbatim from poly-western-alpha.ts (EVERGREEN-MOD-POLY-WESTERN-ALPHA).
 */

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
  | 'negrisk-structural-arb-starvation'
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

/** Shared scan window + risk context threaded through every Western alpha engine. */
export interface ScanContext {
  now: number;
  maxDaysToExpiry: number;
  minLiquidity: number;
  saturatedThemes: Set<string>;
  openMarketIds: Set<string>;
  cooldownIds: Set<string>;
  /**
   * PM-LIVE-LINTER (wave 86): true when the live handoff reports a starvation
   * streak (`consecutiveZeroTradeTurns >= 20`, the L4_ZERO_STREAK threshold).
   * Engines may then apply a deeper discovery relaxation for daily-resolving
   * (24h..72h) markets ONLY — spread/ask-ceiling/UMA/edge floors stay intact,
   * so `poly-risk-guard.cjs` invariants are never weakened.
   */
  starvationMode?: boolean;
}
