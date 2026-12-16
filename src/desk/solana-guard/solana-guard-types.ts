import type { FailClosedGateResult, TripwireAction } from '../guard-core';

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface SolanaGuardConfig {
  paperMode: boolean;
  ticketUsd: number;
  dailyLossLimitUsd: number;
  maxOpenPositions: number;
  minLiquidityUsd: number;
  minAgeMinutes: number;
  maxAgeHours: number;
  maxDevHoldPct: number;
  maxTop10HoldPct: number;
  minLpLockedPct: number;
  devSellArmMinPct: number;
  devSellTriggerDropPct: number;
  top10ExitTriggerDropPct: number;
  lpDropTriggerPct: number;
  priceStopLossPct: number;
  timeStopHours: number;
  pollIntervalSec: number;
  reactionDelaySec: number;
  priorityFeeSol: number;
  dailyXaiBudgetUsd: number;
  qwenBaseUrl: string;
  qwenTimeoutMs: number;
}

export interface SolanaGuardEnv {
  solanaRpcUrl: string;
  solanaWsUrl: string;
  xaiApiKey?: string;
  dailyXaiBudgetUsd?: number;
  qwenBaseUrl?: string;
}

export interface RugCheckHolder {
  address: string;
  owner?: string;
  pct: number;
  amount?: number;
  uiAmount?: number;
}

export interface RugCheckKnownAccount {
  name?: string;
  type?: string;
}

export interface RugCheckRisk {
  name: string;
  level: string;
  description?: string;
  score?: number;
}

export interface RugCheckReport {
  mint: string;
  creator?: string | null;
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  tokenMeta?: {
    mutable?: boolean;
    name?: string;
    symbol?: string;
  };
  risks?: RugCheckRisk[];
  graphInsidersDetected?: number;
  topHolders?: RugCheckHolder[];
  knownAccounts?: Record<string, RugCheckKnownAccount>;
  markets?: Array<{
    lp?: {
      lpLockedPct?: number;
    };
  }>;
  lpLockedPct?: number;
  devHoldPct?: number;
}

export interface DexScreenerPair {
  chainId?: string;
  pairAddress?: string;
  baseToken?: {
    address?: string;
    symbol?: string;
    name?: string;
  };
  priceUsd?: string | number;
  liquidity?: {
    usd?: number;
  };
  volume?: {
    h24?: number;
    h1?: number;
  };
  txns?: {
    h1?: {
      buys?: number;
      sells?: number;
    };
  };
  fdv?: number;
  pairCreatedAt?: number;
}

export interface DoorEvaluationInput {
  mint: string;
  symbol?: string;
  mintAuthorityRevoked?: boolean | null;
  freezeAuthorityRevoked?: boolean | null;
  creator?: string | null;
  mutableMetadata?: boolean | null;
  rugcheckDangerRiskCount?: number | null;
  graphInsidersDetected?: number | null;
  lpLockedPct?: number | null;
  devHoldPct?: number | null;
  top10HoldPct?: number | null;
  liquidityUsd?: number | null;
  ageMinutes?: number | null;
  ageHours?: number | null;
  priceUsd?: number | null;
  volume24hUsd?: number | null;
  txnsH1Count?: number | null;
  buySellRatioH1?: number | null;
  fdvToLiquidityRatio?: number | null;
}

export interface DoorCheckRecord {
  timestamp: string;
  mint: string;
  symbol?: string;
  passed: boolean;
  verdict: FailClosedGateResult['verdict'];
  failedRuleIds: string[];
  input: DoorEvaluationInput;
}

export interface DexScreenerCandidate {
  mint: string;
  symbol?: string;
  description?: string;
  source: 'token-profiles' | 'token-boosts';
}

export interface OnChainSnapshot {
  mint: string;
  creator: string;
  capturedAt: string;
  devBalanceRaw: string;
  devEntryPct: number;
  topHolderAccounts: string[];
  topHolderBalancesRaw: Record<string, string>;
  top10TotalRaw: string;
}

export interface SnapshotDiff {
  mint: string;
  polledAt: string;
  devBalanceRaw: string;
  devDropPct: number;
  top10TotalRaw: string;
  top10DropPct: number;
  closedTopHolderAccounts: string[];
}

export type SocialPulseLabel = 'surging' | 'steady' | 'fading' | 'dead';

export interface SocialPulseMetrics {
  mint: string;
  symbol?: string;
  priceChangeH1Pct?: number;
  volumeH1Usd?: number;
  txnsH1Count?: number;
  buySellRatioH1?: number;
  devDropPct?: number;
  top10DropPct?: number;
}

export interface SocialPulseResult {
  label: SocialPulseLabel;
  provider: 'qwen4-onchain' | 'xai-search';
  costUsd: number;
  degraded: boolean;
  summary: string;
  checkedAt: string;
}

export interface JupiterPaperFill {
  side: 'BUY' | 'SELL';
  mint: string;
  notionalUsd: number;
  screenPriceUsd: number;
  effectivePriceUsd: number;
  tokenAmount: number;
  priceImpactPct: number;
  reactionDelaySlippagePct: number;
  priorityFeeSol: number;
  priorityFeeUsd: number;
  quotedAt: string;
}

export interface OpenPosition {
  id: string;
  mint: string;
  symbol: string;
  mode: 'paper' | 'manual';
  openedAt: string;
  entryPriceUsd: number;
  screenEntryPriceUsd: number;
  notionalUsd: number;
  remainingNotionalUsd: number;
  tokenAmount: number;
  entryLiquidityUsd: number;
  entryPriorityFeeUsd: number;
  snapshot: OnChainSnapshot;
  lastPulse?: SocialPulseResult;
  halfSold?: boolean;
}

export interface ClosedTrade {
  id: string;
  positionId: string;
  mint: string;
  symbol: string;
  mode: 'paper' | 'manual';
  openedAt: string;
  closedAt: string;
  exitReason: string;
  exitAction: Exclude<TripwireAction, 'HOLD'>;
  entryPriceUsd: number;
  exitPriceUsd: number;
  notionalUsd: number;
  grossPnlUsd: number;
  netPnlUsd: number;
  priorityFeesUsd: number;
  postExit1hPriceUsd?: number;
  postExit1hReturnPct?: number;
}

export interface ReaScorecard {
  screenedCount: number;
  doorPassCount: number;
  doorPassRatePct: number;
  closedTradesCount: number;
  reaGateTarget: number;
  reaGateProgress: string;
  reaGateReached: boolean;
  exitCauses: Record<string, number>;
  medianStructuralPostExit1hReturnPct: number | null;
  netJupiterPnlUsd: number;
  todayApiCostUsd: number;
  dailyBudgetUsd: number;
}
