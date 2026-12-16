/**
 * poly-execution-router.ts — Unified Paper <-> Live Execution Router for PolyKit.
 *
 * Defaults strictly to `paper` ($0 real capital). Live routing requires ALL locks:
 *   1. `executionMode === 'live'`
 *   2. Global QuantKit `KILL_ALL.flag` absent
 *   3. `licenseCheck()` active (`allowEntries === true`)
 *   4. Startup reconciliation passed (`reconciled === true`)
 *   5. No duplicate active live order for the same `conditionId`
 *   6. `LiveClobPostOnlyAdapter` 7/7 Graduation Gate + Canary/Market/Total/Geoblock/USDC caps
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  LiveClobPostOnlyAdapter,
  LivePostOnlyOrderRequest,
  LivePostOnlySubmitResult,
} from './poly-live-clob-post-only-adapter';
import type { PolyLiveOrdersStore } from './poly-live-orders-store';
import type { PolyOwnOrderBook } from './poly-own-orderbook';
import type { PolymarketCollateralLocks } from '../execution/polymarket-collateral-locks';

export type PolyExecutionMode = 'paper' | 'live';

export interface PolyExecutionRouterOptions {
  readonly executionMode?: PolyExecutionMode;
  readonly globalKillFlagPath?: string;
  readonly licenseCheck?: () => { allowEntries: boolean; reason: string };
  readonly liveAdapter?: LiveClobPostOnlyAdapter;
  readonly liveOrdersStore?: PolyLiveOrdersStore;
  readonly ownOrderBook?: PolyOwnOrderBook;
  readonly collateralLocks?: PolymarketCollateralLocks;
  readonly paperSubmit: (req: LivePostOnlyOrderRequest) => Promise<LivePostOnlySubmitResult>;
  readonly nowMs?: () => number;
}

export const DEFAULT_GLOBAL_KILL_FLAG_PATH = path.join(
  os.homedir(),
  '.local',
  'share',
  'quantkit',
  'KILL_ALL.flag',
);

export class PolyExecutionRouter {
  private readonly mode: PolyExecutionMode;
  private readonly globalKillFlagPath: string;
  private readonly licenseCheck?: () => { allowEntries: boolean; reason: string };
  private readonly liveAdapter?: LiveClobPostOnlyAdapter;
  private readonly liveOrdersStore?: PolyLiveOrdersStore;
  private readonly ownOrderBook?: PolyOwnOrderBook;
  private readonly collateralLocks?: PolymarketCollateralLocks;
  private readonly paperSubmit: (req: LivePostOnlyOrderRequest) => Promise<LivePostOnlySubmitResult>;
  private readonly clock: () => number;
  private startupReconciled = false;
  private readonly inFlightConditions = new Set<string>();
  private tempIdSeq = 0;

  constructor(opts: PolyExecutionRouterOptions) {
    this.mode = opts.executionMode === 'live' ? 'live' : 'paper';
    this.globalKillFlagPath = opts.globalKillFlagPath ?? DEFAULT_GLOBAL_KILL_FLAG_PATH;
    this.licenseCheck = opts.licenseCheck;
    this.liveAdapter = opts.liveAdapter;
    this.liveOrdersStore = opts.liveOrdersStore;
    this.ownOrderBook = opts.ownOrderBook;
    this.collateralLocks = opts.collateralLocks;
    this.paperSubmit = opts.paperSubmit;
    this.clock = opts.nowMs ?? (() => Date.now());
  }

  releaseTrackedOrder(orderId: string): void {
    this.ownOrderBook?.removeOrder(orderId);
    this.collateralLocks?.releaseOrder(orderId);
  }

  getExecutionMode(): PolyExecutionMode {
    return this.mode;
  }

  isGlobalKillActive(): boolean {
    try {
      return fs.existsSync(this.globalKillFlagPath);
    } catch {
      return true; // Fail-closed on filesystem error
    }
  }

  markStartupReconciled(ok: boolean): void {
    this.startupReconciled = ok === true;
  }

  async submitMakerOrder(
    req: LivePostOnlyOrderRequest & { readonly clientOrderId?: string },
  ): Promise<LivePostOnlySubmitResult & { readonly routedMode: PolyExecutionMode }> {
    if (this.isGlobalKillActive()) {
      return {
        accepted: false,
        reason: `GLOBAL_KILL_SWITCH_ACTIVE: ${this.globalKillFlagPath}`,
        routedMode: this.mode,
      };
    }

    if (
      this.ownOrderBook &&
      Number.isFinite(req.limitPrice) &&
      req.limitPrice > 0 &&
      req.limitPrice < 1 &&
      this.ownOrderBook.wouldSelfCross(req.tokenId, req.side, req.limitPrice)
    ) {
      return {
        accepted: false,
        reason: `SELF_CROSS_BLOCKED: ${req.side} @ ${req.limitPrice} crosses own resting/in-flight order on ${req.tokenId}`,
        routedMode: this.mode,
      };
    }

    if (this.mode === 'paper') {
      const res = await this.executeTrackedSubmit(req, () => this.paperSubmit(req));
      return { ...res, routedMode: 'paper' };
    }

    if (!this.licenseCheck) {
      return { accepted: false, reason: 'LICENSE_CHECK_MISSING: live mode requires active license verification', routedMode: 'live' };
    }
    const lic = this.licenseCheck();
    if (!lic.allowEntries) {
      return { accepted: false, reason: `LICENSE_BLOCKED: ${lic.reason}`, routedMode: 'live' };
    }

    if (!this.startupReconciled) {
      return {
        accepted: false,
        reason: 'STARTUP_RECONCILIATION_REQUIRED: cannot submit live orders before startup reconcile passes',
        routedMode: 'live',
      };
    }

    if (!this.liveAdapter || !this.liveOrdersStore) {
      return {
        accepted: false,
        reason: 'LIVE_INFRA_MISSING: liveAdapter and liveOrdersStore are required in live mode',
        routedMode: 'live',
      };
    }

    const cid = req.conditionId ?? req.tokenId;
    if (this.inFlightConditions.has(cid) || this.liveOrdersStore.hasActiveOrderForCondition(cid)) {
      return {
        accepted: false,
        reason: `DUPLICATE_LIVE_ORDER_BLOCKED: active order already exists for ${cid}`,
        routedMode: 'live',
      };
    }

    const enrichedReq: LivePostOnlyOrderRequest = {
      ...req,
      conditionId: cid,
      currentMarketExposureUsd: req.currentMarketExposureUsd ?? this.liveOrdersStore.totalOpenExposureUsd(cid),
      currentTotalDeployedUsd: req.currentTotalDeployedUsd ?? this.liveOrdersStore.totalOpenExposureUsd(),
    };

    this.inFlightConditions.add(cid);
    try {
      const res = await this.executeTrackedSubmit(req, () =>
        this.liveAdapter!.submitPostOnlyMakerOrder(enrichedReq),
      );
      const now = this.clock();
      const clientOrderId = req.clientOrderId ?? `live-${cid.slice(0, 12)}-${now}`;
      this.liveOrdersStore.upsertOrder({
        clientOrderId,
        exchangeOrderId: res.orderId ?? null,
        conditionId: cid,
        tokenId: req.tokenId,
        side: req.side,
        price: req.limitPrice,
        sizeUsd: req.sizeUsd,
        filledSizeUsd: 0,
        status: res.accepted ? 'OPEN' : 'FAILED',
        createdAt: now,
        updatedAt: now,
      });

      return { ...res, routedMode: 'live' };
    } finally {
      this.inFlightConditions.delete(cid);
    }
  }

  private async executeTrackedSubmit(
    req: LivePostOnlyOrderRequest & { readonly clientOrderId?: string },
    submitFn: () => Promise<LivePostOnlySubmitResult & { readonly status?: string }>,
  ): Promise<LivePostOnlySubmitResult> {
    const now = this.clock();
    const tempId = req.clientOrderId ?? `inflight-${req.tokenId.slice(0, 12)}-${now}-${++this.tempIdSeq}`;
    const validPrice = Number.isFinite(req.limitPrice) && req.limitPrice > 0 && req.limitPrice < 1;
    const shareSize = validPrice && Number.isFinite(req.sizeUsd) && req.sizeUsd > 0 ? req.sizeUsd / req.limitPrice : 0;

    if (this.ownOrderBook && validPrice && shareSize > 0) {
      this.ownOrderBook.upsertOrder({
        orderId: tempId,
        tokenId: req.tokenId,
        side: req.side,
        price: req.limitPrice,
        size: shareSize,
        status: 'IN_FLIGHT',
        updatedAtMs: now,
      });
    }
    if (this.collateralLocks && req.side === 'BUY' && Number.isFinite(req.sizeUsd) && req.sizeUsd > 0) {
      this.collateralLocks.reserveOrder(tempId, req.sizeUsd);
    }

    try {
      const res = await submitFn();
      const status = typeof res.status === 'string' ? res.status.toLowerCase() : undefined;
      const isRestingAck =
        res.accepted &&
        typeof res.orderId === 'string' &&
        res.orderId.length > 0 &&
        (status === undefined || status === 'accepted' || status === 'resting' || status === 'open' || status === 'live');

      if (isRestingAck && res.orderId) {
        if (this.ownOrderBook && validPrice && shareSize > 0) {
          if (res.orderId !== tempId) this.ownOrderBook.removeOrder(tempId);
          this.ownOrderBook.upsertOrder({
            orderId: res.orderId,
            tokenId: req.tokenId,
            side: req.side,
            price: req.limitPrice,
            size: shareSize,
            status: 'RESTING',
            updatedAtMs: this.clock(),
          });
        }
        if (this.collateralLocks && req.side === 'BUY') {
          const reserved = this.collateralLocks.releaseOrder(tempId);
          if (reserved > 0) this.collateralLocks.reserveOrder(res.orderId, reserved);
        }
      } else {
        this.ownOrderBook?.removeOrder(tempId);
        this.collateralLocks?.releaseOrder(tempId);
      }
      return res;
    } catch (err) {
      this.ownOrderBook?.removeOrder(tempId);
      this.collateralLocks?.releaseOrder(tempId);
      throw err;
    }
  }
}
