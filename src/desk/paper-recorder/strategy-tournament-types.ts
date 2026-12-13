/**
 * PolyKit v2 — Tournament types, constants, and default strategy arms.
 *
 * Cohesive companion to `strategy-tournament.ts`: keeps the public contract
 * (exports, interfaces, default arms) separate from the bandit math and
 * orchestration logic so the main module stays focused on execution.
 */

import type { ClobMarketMeta, RawBookLevel } from './poly-desk-inspector';
import type { MarketResolutionFetcher, ResolutionReport } from './resolution-tracker';

export const DEFAULT_STRATEGY_ARMS: Array<{ name: string; ruleDirective: string }> = [
  {
    name: 'catalyst-news-lag',
    ruleDirective:
      'Breaking primary-source catalyst (<24h) not yet reflected in CLOB effPrice; require >=6% net edge and verified factual event.',
  },
  {
    name: 'barrier-vol-quant',
    ruleDirective:
      'First-passage barrier touch probability from 1m/1h realized volatility (Binance/Coinbase klines) diverging >=6% from CLOB effPrice.',
  },
  {
    name: 'endgame-bond',
    ruleDirective:
      'High-probability (0.80..0.94) contract expiring <=7d with LOW UMA risk and structural resolution lock.',
  },
  {
    name: 'overreaction-fade',
    ruleDirective:
      'Mean-reversion fade of >=12% 24h retail panic spike where primary sources show procedural bottleneck or exaggerated headline.',
  },
  {
    name: 'macro-consensus-arb',
    ruleDirective:
      'Institutional consensus (Reuters economist poll, central-bank calendar, legislative whip count) diverging >=7% from retail Polymarket odds.',
  },
  {
    name: 'negrisk-structural-arb',
    ruleDirective:
      'NegRisk overround fade (sumYes>=1.045 -> BUY NO hype leg) or intra-event strike/calendar monotonicity inversion (>=5% net edge, <=60d).',
  },
  {
    name: 'smart-money-flow',
    ruleDirective:
      'Top-leaderboard binary Yes/No consensus (>=$2.5k net, age<=72h) inside [-350, +250] bps alpha-decay window verified by L2 OBI/tape flow.',
  },
  {
    name: 'cross-venue-price-transfer',
    ruleDirective:
      'Non-candle L2 microprice transfer & structural parity from Kalshi/Deribit/CEX into Polymarket with fail-closed resolution equivalence, basis buffer, and 0%-fee Maker-first toxicity control.',
  },
  {
    name: 'calibration-hold',
    ruleDirective:
      'Hold-to-resolution calibration sleeve (<=$15 stake, <=72h expiry, LOW UMA, --prob required): skips early TP/SL/rotation to accumulate genuine 0/1 binary resolutions for ALPHA-07 Brier calibration.',
  },
];

export interface ExitAlert {
  tradeId: string;
  marketId: string;
  strategy: string;
  mode: 'active' | 'shadow';
  side: 'YES' | 'NO';
  entryPrice: number;
  liqPrice: number;
  mtmPnl: number;
  clvBps: number;
  signal: 'TAKE_PROFIT' | 'AUTO_EXITED_TP' | 'STOP_LOSS_WARNING' | 'CAPITAL_ROTATION';
  note: string;
}

export interface StrategyLeaderboardEntry {
  name: string;
  status: 'active' | 'pruned';
  kellyMultiplier: number;
  generation: number;
  alpha: number;
  beta: number;
  activeTrades: number;
  evaluatedTrades: number;
  shadowGenTrades: number;
  combinedPnl: number;
  shadowGenPnl: number;
  avgClvBps: number | null;
  shadowGenAvgClvBps: number | null;
  brierScore: number | null;
  brierSkill: number | null;
  pruneReason: string | null;
  ruleDirective: string;
  transition: 'PRUNED_NOW' | 'PROMOTED_NOW' | null;
}

export interface TournamentTickReport {
  timestamp: string;
  resolution: ResolutionReport;
  mtmMarked: number;
  autoExited: number;
  exitAlerts: ExitAlert[];
  leaderboard: StrategyLeaderboardEntry[];
}

export interface TournamentOptions {
  now?: number;
  autoExit?: boolean;
  pruneMinTrades?: number;
  pruneMaxLossUsd?: number;
  pruneMinClvBps?: number;
  promoteShadowTrades?: number;
  promoteMinClvBps?: number;
  resolutionFetcher?: MarketResolutionFetcher;
  clobMarketFetcher?: (conditionId: string) => Promise<ClobMarketMeta | null>;
  clobBookFetcher?: (tokenId: string) => Promise<{ bids?: RawBookLevel[]; asks?: RawBookLevel[] } | null>;
}