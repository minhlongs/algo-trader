/**
 * poly-live-daemon-wiring.ts — Runtime wiring connecting PolyExecutionRouter,
 * PolyLiveOrdersStore, LiveClobPostOnlyAdapter, and PolyAutoRedeemWorker to
 * `scripts/polykit-metal/poly-quant-daemon.mjs`.
 *
 * Defaults strictly to `paper` mode ($0 real capital, dry-run auto-redeem).
 * Live mode requires BOTH `executionMode === 'live'` AND `liveTradingEnabled === true`
 * plus a verified license check and passing startup reconciliation.
 */

import * as path from 'node:path';
import type { GraduationEvaluation } from '../paper-recorder/poly-graduation-gate';
import type { ClobV2TransportPayload } from './clob-v2-order-surface';
import {
  LiveClobPostOnlyAdapter,
  fetchPolymarketGeoblockStatus,
  type LivePostOnlyOrderRequest,
  type LivePostOnlySubmitResult,
  type PositionBalanceMap,
} from './poly-live-clob-post-only-adapter';
import {
  PolyLiveOrdersStore,
  type ExchangeOpenOrderSnapshot,
  type StartupReconcileResult,
} from './poly-live-orders-store';
import {
  PolyExecutionRouter,
  DEFAULT_GLOBAL_KILL_FLAG_PATH,
  type PolyExecutionMode,
} from './poly-execution-router';
import {
  PolyAutoRedeemWorker,
  type AutoRedeemRunReport,
  type RedeemablePosition,
  type RedeemSubmissionResult,
} from './poly-auto-redeem-worker';
import { PolymarketSettlementRegistry, type OrderFillVoidedAction, type SettlementTradeRecord } from '../execution/polymarket-settlement-registry';
import { PolymarketFillTracker } from '../execution/polymarket-fill-tracker';
import { PolymarketCollateralLocks } from '../execution/polymarket-collateral-locks';
import type { PolymarketOrderReconciler, ReconciledOrderRecord } from '../execution/polymarket-order-reconciler';
import { PolyOwnOrderBook } from './poly-own-orderbook';
import { PolyBookIntegrityGate } from './poly-book-integrity';
import { PolyMarketWsPool } from './poly-ws-connection-pool';
import { PolyResolveWatchlist } from './poly-resolve-watchlist';
import { PreTradeRiskThrottler } from '../risk/pre-trade-risk-throttler';
import {
  CompositeRiskManagementPipeline,
  PreTradeThrottleRiskModel,
} from '../../shared/portfolio-targets/index';

export {
  PolyBookIntegrityGate,
  PolyMarketWsPool,
  PolyResolveWatchlist,
  PreTradeRiskThrottler,
  CompositeRiskManagementPipeline,
  PreTradeThrottleRiskModel,
};

export interface SettlementVoidFillInput {
  readonly orderId: string;
  readonly fillSize: number;
  readonly fillPrice?: number;
  readonly feeUsdc?: number;
  readonly rebateUsdc?: number;
  readonly liquidityRewardUsdc?: number;
  readonly originalEventId?: string;
  readonly voidEventId?: string;
  readonly timestamp?: number;
}

export interface ApplySettlementRestVerdictResult {
  readonly record: SettlementTradeRecord;
  readonly voidAction: OrderFillVoidedAction | null;
  readonly voidedOrder: ReconciledOrderRecord | null;
  readonly releasedCollateralUsdc: number;
}

export interface PolyDaemonExecutionRuntimeOptions {
  readonly repoRoot: string;
  readonly executionMode?: PolyExecutionMode;
  readonly liveTradingEnabled?: boolean;
  readonly globalKillFlagPath?: string;
  readonly liveOrdersDbPath?: string;
  readonly owner?: string;
  readonly clobApiBaseUrl?: string;
  readonly licenseCheck: () => { allowEntries: boolean; reason: string };
  readonly graduationProvider?: () => GraduationEvaluation;
  readonly paperSubmit?: (req: LivePostOnlyOrderRequest) => Promise<LivePostOnlySubmitResult>;
  readonly fetchExchangeOpenOrders?: () => Promise<readonly ExchangeOpenOrderSnapshot[]>;
  readonly fetchOnChainBalances?: () => Promise<PositionBalanceMap>;
  readonly localPositions?: PositionBalanceMap;
  readonly listRedeemable?: () => Promise<readonly RedeemablePosition[]>;
  readonly submitRedeem?: (pos: RedeemablePosition) => Promise<RedeemSubmissionResult>;
  readonly fetchImpl?: typeof fetch;
  readonly settlementRegistry?: PolymarketSettlementRegistry;
  readonly fillTracker?: PolymarketFillTracker;
  readonly collateralLocks?: PolymarketCollateralLocks;
  readonly ownOrderBook?: PolyOwnOrderBook;
  readonly reconciler?: PolymarketOrderReconciler;
  readonly bookIntegrityGate?: PolyBookIntegrityGate;
  readonly marketWsPool?: PolyMarketWsPool;
  readonly resolveWatchlist?: PolyResolveWatchlist;
  readonly preTradeRiskThrottler?: PreTradeRiskThrottler;
  readonly riskPipeline?: CompositeRiskManagementPipeline;
}

export interface PolyDaemonExecutionRuntime {
  readonly mode: PolyExecutionMode;
  readonly router: PolyExecutionRouter;
  readonly redeemWorker: PolyAutoRedeemWorker;
  readonly liveOrdersStore: PolyLiveOrdersStore | null;
  readonly liveAdapter: LiveClobPostOnlyAdapter | null;
  readonly settlementRegistry: PolymarketSettlementRegistry;
  readonly fillTracker: PolymarketFillTracker;
  readonly collateralLocks: PolymarketCollateralLocks;
  readonly ownOrderBook: PolyOwnOrderBook;
  readonly bookIntegrityGate: PolyBookIntegrityGate;
  readonly marketWsPool: PolyMarketWsPool;
  readonly resolveWatchlist: PolyResolveWatchlist;
  readonly preTradeRiskThrottler: PreTradeRiskThrottler;
  readonly riskPipeline: CompositeRiskManagementPipeline;
  applySettlementRestVerdict: (
    tradeId: string,
    verdict: 'REST_CONFIRMED' | 'REST_FAILED',
    voidFill?: SettlementVoidFillInput,
    now?: number,
  ) => ApplySettlementRestVerdictResult;
  reconcileStartup: () => Promise<StartupReconcileResult | null>;
  runAutoRedeemPass: () => Promise<AutoRedeemRunReport>;
  emergencyCancelAll: (reason: string) => Promise<{ ok: boolean; cancelledCount: number }>;
  close: () => void;
}

const DEFAULT_CLOB_URL = 'https://clob.polymarket.com';

function createFailClosedGraduation(): GraduationEvaluation {
  return {
    passed: false,
    passedCount: 0,
    totalGates: 7,
    cleanEpochSinceMs: 0,
    resolvedN: 0,
    distinctAnchorArms: 0,
    brier: null,
    brierSkillScore: null,
    avgClvBps: null,
    realizedPnlUsd: 0,
    roiPct: 0,
    maxDrawdownPct: 0,
    gates: [],
  };
}

function createClobHttpSubmitTransport(
  baseUrl: string,
  fetchImpl: typeof fetch,
): (payload: ClobV2TransportPayload) => Promise<{ ok: boolean; orderId?: string; error?: string }> {
  return async (payload) => {
    const apiKey = process.env.POLY_CLOB_API_KEY?.trim();
    if (!apiKey) {
      return { ok: false, error: 'POLY_CLOB_API_KEY_MISSING' };
    }
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/order`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'poly-api-key': apiKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return { ok: false, error: `CLOB_HTTP_${res.status}` };
    }
    const data = (await res.json()) as { orderID?: string; id?: string };
    return { ok: true, orderId: data.orderID ?? data.id ?? 'clob-accepted' };
  };
}

function createClobHttpCancelAllTransport(
  baseUrl: string,
  fetchImpl: typeof fetch,
): (reason: string) => Promise<{ ok: boolean; cancelledCount?: number }> {
  return async () => {
    const apiKey = process.env.POLY_CLOB_API_KEY?.trim();
    if (!apiKey) {
      return { ok: false, cancelledCount: 0 };
    }
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/cancel-all`, {
        method: 'DELETE',
        headers: { 'poly-api-key': apiKey },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, cancelledCount: 0 };
      const data = (await res.json()) as { canceled?: unknown[] };
      return { ok: true, cancelledCount: Array.isArray(data.canceled) ? data.canceled.length : 0 };
    } catch {
      return { ok: false, cancelledCount: 0 };
    }
  };
}

export function createPolyDaemonExecutionRuntime(
  opts: PolyDaemonExecutionRuntimeOptions,
): PolyDaemonExecutionRuntime {
  const mode: PolyExecutionMode =
    opts.executionMode === 'live' && opts.liveTradingEnabled === true ? 'live' : 'paper';
  const globalKillFlagPath = opts.globalKillFlagPath ?? DEFAULT_GLOBAL_KILL_FLAG_PATH;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = opts.clobApiBaseUrl ?? process.env.POLY_CLOB_API_URL ?? DEFAULT_CLOB_URL;

  const defaultPaperSubmit = async (req: LivePostOnlyOrderRequest): Promise<LivePostOnlySubmitResult> => ({
    accepted: true,
    reason: 'PAPER_ACCEPTED',
    orderId: `paper-${req.tokenId.slice(0, 10)}-${Date.now()}`,
  });

  let liveOrdersStore: PolyLiveOrdersStore | null = null;
  let liveAdapter: LiveClobPostOnlyAdapter | null = null;

  if (mode === 'live') {
    const dbPath = opts.liveOrdersDbPath ?? path.join(opts.repoRoot, 'data', 'poly-live-orders.db');
    liveOrdersStore = new PolyLiveOrdersStore(dbPath);
    liveAdapter = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: opts.owner ?? process.env.POLY_WALLET_ADDRESS ?? 'unconfigured-owner',
      graduationProvider: opts.graduationProvider ?? createFailClosedGraduation,
      submitTransport: createClobHttpSubmitTransport(baseUrl, fetchImpl),
      cancelAllTransport: createClobHttpCancelAllTransport(baseUrl, fetchImpl),
      geoblockFetcher: () => fetchPolymarketGeoblockStatus(fetchImpl),
    });
  }

  const settlementRegistry = opts.settlementRegistry ?? new PolymarketSettlementRegistry();
  const fillTracker = opts.fillTracker ?? new PolymarketFillTracker({ settlementRegistry });
  const collateralLocks = opts.collateralLocks ?? new PolymarketCollateralLocks();
  const ownOrderBook = opts.ownOrderBook ?? new PolyOwnOrderBook();
  const bookIntegrityGate = opts.bookIntegrityGate ?? new PolyBookIntegrityGate();
  const marketWsPool = opts.marketWsPool ?? new PolyMarketWsPool();
  const resolveWatchlist = opts.resolveWatchlist ?? new PolyResolveWatchlist();
  const preTradeRiskThrottler = opts.preTradeRiskThrottler ?? new PreTradeRiskThrottler({
    maxOrdersPerWindow: 20,
    windowMs: 60_000,
    maxOrderNotionalUsdc: 250,
    maxTotalExposureUsdc: 2_500,
    binaryMarket: true,
  });
  const riskPipeline = opts.riskPipeline ?? new CompositeRiskManagementPipeline([
    new PreTradeThrottleRiskModel(preTradeRiskThrottler),
  ]);

  const router = new PolyExecutionRouter({
    executionMode: mode,
    globalKillFlagPath,
    licenseCheck: opts.licenseCheck,
    liveAdapter: liveAdapter ?? undefined,
    liveOrdersStore: liveOrdersStore ?? undefined,
    ownOrderBook,
    collateralLocks,
    paperSubmit: opts.paperSubmit ?? defaultPaperSubmit,
  });

  const redeemWorker = new PolyAutoRedeemWorker({
    dryRun: mode !== 'live',
    globalKillFlagPath,
    listRedeemable: opts.listRedeemable ?? (async () => []),
    submitRedeem: opts.submitRedeem ?? (async () => ({ ok: false, error: 'relayer_not_configured' })),
  });

  return {
    mode,
    router,
    redeemWorker,
    liveOrdersStore,
    liveAdapter,
    settlementRegistry,
    fillTracker,
    collateralLocks,
    ownOrderBook,
    bookIntegrityGate,
    marketWsPool,
    resolveWatchlist,
    preTradeRiskThrottler,
    riskPipeline,

    applySettlementRestVerdict(
      tradeId: string,
      verdict: 'REST_CONFIRMED' | 'REST_FAILED',
      voidFill?: SettlementVoidFillInput,
      now?: number,
    ): ApplySettlementRestVerdictResult {
      const ts = now ?? voidFill?.timestamp ?? Date.now();
      const { record, voidAction } = settlementRegistry.recordRestResult(
        tradeId,
        verdict,
        voidFill?.orderId,
        ts,
      );
      if (record.venueState === 'REST_CONFIRMED') {
        const releasedCollateralUsdc = collateralLocks.releaseOnSettlementConfirmed(tradeId);
        return { record, voidAction, voidedOrder: null, releasedCollateralUsdc };
      }

      let voidedOrder: ReconciledOrderRecord | null = null;
      let finalRecord = record;
      if (voidAction && opts.reconciler && voidFill) {
        voidedOrder = opts.reconciler.voidFill({
          voidEventId: voidFill.voidEventId ?? `void-${tradeId}`,
          orderId: voidFill.orderId,
          fillSize: voidFill.fillSize,
          fillPrice: voidFill.fillPrice,
          feeUsdc: voidFill.feeUsdc,
          rebateUsdc: voidFill.rebateUsdc,
          liquidityRewardUsdc: voidFill.liquidityRewardUsdc,
          originalEventId: voidFill.originalEventId,
          timestamp: ts,
        });
        finalRecord = settlementRegistry.markVoidObserved(tradeId, ts);
      }
      const releasedCollateralUsdc =
        record.venueState === 'REST_FAILED'
          ? collateralLocks.releaseOnSettlementVoided(tradeId)
          : 0;
      return { record: finalRecord, voidAction, voidedOrder, releasedCollateralUsdc };
    },

    async reconcileStartup(): Promise<StartupReconcileResult | null> {
      if (mode !== 'live' || !liveOrdersStore) {
        return null;
      }
      if (!opts.fetchExchangeOpenOrders || !opts.fetchOnChainBalances) {
        router.markStartupReconciled(false);
        return {
          ok: false,
          reconciledOpenOrders: 0,
          orphanedExchangeOrders: [],
          positionDriftTokens: [],
          reason: 'RECONCILE_FETCHERS_UNCONFIGURED',
        };
      }
      const result = await liveOrdersStore.reconcileOnStartup({
        fetchExchangeOpenOrders: opts.fetchExchangeOpenOrders,
        fetchOnChainBalances: opts.fetchOnChainBalances,
        localPositions: opts.localPositions ?? {},
      });
      router.markStartupReconciled(result.ok);
      return result;
    },

    async runAutoRedeemPass(): Promise<AutoRedeemRunReport> {
      return redeemWorker.runOnce();
    },

    async emergencyCancelAll(reason: string): Promise<{ ok: boolean; cancelledCount: number }> {
      if (mode !== 'live' || !liveAdapter) {
        return { ok: true, cancelledCount: 0 };
      }
      const res = await liveAdapter.emergencyCancelAll(reason);
      return { ok: res.ok, cancelledCount: res.cancelledCount ?? 0 };
    },

    close(): void {
      liveOrdersStore?.close();
    },
  };
}
