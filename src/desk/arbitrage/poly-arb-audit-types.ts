/**
 * Types for the read-only PolyKit NegRisk arbitrage + L2 WAL replay empirical audit.
 */

import type { ClobClient } from '../polymarket/clob-client';
import type { FeeScheduleResolver } from '../polymarket/fee-schedule-resolver';
import type { GammaEvent } from '../polymarket/gamma-client';
import type {
  PublicCaptureDrillOptions,
  PublicCaptureDrillReport,
} from '../polymarket/l2/l2-public-capture-drill';
import type {
  ConnectedReplayPipelineOptions,
  ConnectedReplayPipelineSummary,
} from '../polymarket/l2/l2-wal-replay-pipeline';
import type { BundleDirection } from '../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-types';
import type { GasConfig } from './profitability/profitability-types';

export type PolyArbAuditVerdict =
  | 'GO'
  | 'NO_EDGE_AFTER_COSTS'
  | 'HOLD_CAPTURE_FAILED';

export interface PolyArbAuditOptions {
  /** Number of active Gamma events to scan (default: 50). */
  readonly eventScanLimit?: number;
  /** Target bundle size in USD notional per event check (default: 100). */
  readonly targetNotionalUsd?: number;
  /** Bounded public L2 capture duration in seconds (default: 30). */
  readonly captureDurationSec?: number;
  /** Skip L2 capture + WAL replay when running quick scan-only diagnostics (default: false). */
  readonly skipL2Capture?: boolean;
  /** Keep temporary L2 capture directory instead of deleting it in finally (default: false). */
  readonly keepTempDir?: boolean;
  /** Override Gamma API base URL. */
  readonly gammaUrl?: string;
  /** Override Polygon gas model parameters. */
  readonly gasConfig?: Partial<GasConfig>;
  /** Repo root used by public capture drill when locating optional poly-book binary. */
  readonly repoRoot?: string;
}

export interface PolyArbEventOpportunity {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly direction: BundleDirection;
  readonly outcomeCount: number;
  readonly bundleShares: number;
  readonly guaranteedPayoutPerSharePusd: number;
  readonly totalCostPerSharePusd: number;
  readonly grossSpreadPerSharePusd: number;
  readonly takerFeePerSharePusd: number;
  readonly netEdgePerSharePusd: number;
  readonly maxSlippageBps: number;
  readonly guaranteedNetProfitUsd: number;
  readonly estimatedGasUsd: number;
  readonly netProfitAfterGasUsd: number;
  readonly makerOptimisationApplies: boolean;
}

export interface PolyArbScanSummary {
  readonly eventsFetched: number;
  readonly negRiskEligibleEvents: number;
  readonly excludedFiveMinuteEvents: number;
  readonly excludedOutcomeCountEvents: number;
  readonly pricedOpportunities: number;
  readonly netPositiveAfterGasCount: number;
  readonly bestNetProfitAfterGasUsd: number;
  readonly opportunities: readonly PolyArbEventOpportunity[];
}

export interface PolyArbL2AuditSummary {
  readonly skipped: boolean;
  readonly captureStatus: 'CAPTURE_READY' | 'HOLD' | 'SKIPPED';
  readonly holdReason: string | null;
  readonly backend: string | null;
  readonly tokensSubscribed: number;
  readonly framesWritten: number;
  readonly corruptFrames: number;
  readonly restoreVerified: boolean;
  readonly stepsReplayed: number;
  readonly simulatedMakerFills: number;
  readonly simulatedNegRiskRebalances: number;
  readonly qualifyingMakerFills: number;
  readonly baseNetPnlPusd: number;
  readonly stress15xCostCancelNetPnlPusd: number;
  readonly deflatedSharpe: number;
}

export interface PolyArbAuditReport {
  readonly readOnly: true;
  readonly startedAtIso: string;
  readonly finishedAtIso: string;
  readonly durationMs: number;
  readonly verdict: PolyArbAuditVerdict;
  readonly verdictReason: string;
  readonly scan: PolyArbScanSummary;
  readonly l2: PolyArbL2AuditSummary;
}

export interface PolyArbAuditDeps {
  readonly fetchActiveEvents?: (limit: number, gammaUrl: string) => Promise<GammaEvent[]>;
  readonly clob?: ClobClient;
  readonly feeResolver?: FeeScheduleResolver;
  readonly runCaptureDrill?: (opts: PublicCaptureDrillOptions) => Promise<PublicCaptureDrillReport>;
  readonly runWalReplay?: (
    walDir: string,
    opts?: ConnectedReplayPipelineOptions,
  ) => Promise<ConnectedReplayPipelineSummary>;
  readonly now?: () => number;
}
