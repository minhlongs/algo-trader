/**
 * poly-live-clob-post-only-adapter.ts — Fail-Closed Live CLOB V2 Post-Only Canary Adapter.
 *
 * Strictly locked in Paper Mode (`liveTradingEnabled: false`) until BOTH:
 *   1. Operator explicitly sets `liveTradingEnabled: true`, AND
 *   2. All 7/7 Clean Epoch Graduation Gates pass (`graduation.passed === true`, N >= 50).
 *
 * Enforces:
 *   - 100% Post-Only GTC Maker orders (`postOnly: true`, BUY `< bestAsk`, SELL `> bestBid`).
 *   - Signed-order integrity verification (tokenId, side, postOnly, zero builder, amounts/price).
 *   - Canary stake cap (`maxCanaryStakeUsd`, default $15, ceiling $25).
 *   - Periodic Exchange Position Reconciliation (auto-halts + `cancelAll` on share drift).
 *   - Dead-Man's Switch (`cancelAll` < 30s on heartbeat loss or >= 2 consecutive misses).
 *   - Hard USD Daily-Loss Kill-Switch (`cancelAll` + halt when daily drawdown breaches limit).
 */

import type { GraduationEvaluation } from '../paper-recorder/poly-graduation-gate';
import {
  buildClobV2TransportPayload,
  validateClobV2Order,
  ZERO_BUILDER_CODE,
  type ClobV2OrderIntent,
  type ClobV2SignedOrder,
  type ClobV2TransportPayload,
} from './clob-v2-order-surface';

export interface GeoblockCheckResult {
  readonly blocked: boolean;
  readonly country?: string;
  readonly region?: string;
  readonly reason: string;
}

export async function fetchPolymarketGeoblockStatus(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<GeoblockCheckResult> {
  try {
    const resp = await fetchImpl('https://polymarket.com/api/geoblock', {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      return { blocked: true, reason: `GEOBLOCK_HTTP_${resp.status}` };
    }
    const body = (await resp.json()) as { blocked?: boolean; country?: string; region?: string };
    const blocked = body?.blocked !== false;
    return {
      blocked,
      country: typeof body?.country === 'string' ? body.country : undefined,
      region: typeof body?.region === 'string' ? body.region : undefined,
      reason: blocked ? `GEOBLOCKED_${body?.country ?? 'UNKNOWN'}` : 'ok',
    };
  } catch (err) {
    return {
      blocked: true,
      reason: `GEOBLOCK_FETCH_ERROR: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface LivePostOnlyOrderRequest {
  readonly tokenId: string;
  readonly conditionId?: string;
  readonly side: 'BUY' | 'SELL';
  readonly limitPrice: number;
  readonly bestAsk?: number;
  readonly bestBid?: number;
  readonly sizeUsd: number;
  readonly tickSize?: number;
  readonly currentMarketExposureUsd?: number;
  readonly currentTotalDeployedUsd?: number;
  readonly signedOrder?: ClobV2SignedOrder;
}

export interface LivePostOnlySubmitResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly orderId?: string;
  readonly payload?: ClobV2TransportPayload;
}

export interface PositionBalanceMap {
  readonly [tokenId: string]: number;
}

export interface ReconciliationMismatch {
  readonly tokenId: string;
  readonly localShares: number;
  readonly exchangeShares: number;
  readonly driftShares: number;
}

export interface ReconciliationResult {
  readonly ok: boolean;
  readonly halted: boolean;
  readonly cancelledAll: boolean;
  readonly mismatches: readonly ReconciliationMismatch[];
}

export interface DeadManCheckResult {
  readonly triggered: boolean;
  readonly halted: boolean;
  readonly cancelledAll: boolean;
  readonly heartbeatAgeMs: number;
  readonly reason: string;
}

export interface LiveClobPostOnlyAdapterOptions {
  /** Must be explicitly true AND graduation.passed === true for live submission; defaults to false. */
  readonly liveTradingEnabled?: boolean;
  readonly owner: string;
  readonly graduationProvider: () => GraduationEvaluation;
  readonly maxCanaryStakeUsd?: number;
  readonly maxDailyLossUsd?: number;
  readonly maxPerMarketExposureUsd?: number;
  readonly maxTotalDeployedCapitalUsd?: number;
  readonly deadmanTimeoutMs?: number;
  readonly maxMissedHeartbeats?: number;
  readonly maxDriftShares?: number;
  readonly nowMs?: () => number;
  readonly submitTransport: (payload: ClobV2TransportPayload) => Promise<{ ok: boolean; orderId?: string; error?: string }>;
  readonly cancelAllTransport: (reason: string) => Promise<{ ok: boolean; cancelledCount?: number }>;
  readonly signOrder?: (intent: ClobV2OrderIntent) => Promise<ClobV2SignedOrder>;
  readonly fetchExchangePositions?: () => Promise<PositionBalanceMap>;
  readonly fetchAvailableUsdc?: () => Promise<number>;
  readonly geoblockFetcher?: () => Promise<GeoblockCheckResult>;
}

const HARD_CANARY_CEILING_USD = 25;
const MICRO_UNITS = 1e6;

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function parseMicroAmount(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n / MICRO_UNITS : null;
}

function verifySignedOrderMatchesIntent(
  signed: ClobV2SignedOrder,
  intent: ClobV2OrderIntent,
  maxCanaryStakeUsd: number,
  req: LivePostOnlyOrderRequest,
): string | null {
  if (signed.order.tokenId !== intent.tokenId || signed.signedMessage.tokenId !== intent.tokenId) {
    return 'SIGNED_ORDER_MISMATCH: tokenId differs from validated intent';
  }
  const expectedSideNum = intent.side === 'BUY' ? 0 : 1;
  if (signed.order.side !== intent.side || signed.signedMessage.side !== expectedSideNum) {
    return 'SIGNED_ORDER_MISMATCH: side differs from validated intent';
  }
  if (signed.order.postOnly !== true || signed.order.orderType !== 'GTC') {
    return 'SIGNED_ORDER_MISMATCH: signed order must be postOnly GTC';
  }
  if (signed.signedMessage.builder.toLowerCase() !== ZERO_BUILDER_CODE) {
    return 'SIGNED_ORDER_MISMATCH: non-zero builder fee code forbidden';
  }

  const makerAmt = parseMicroAmount(signed.signedMessage.makerAmount);
  const takerAmt = parseMicroAmount(signed.signedMessage.takerAmount);
  if (makerAmt === null || takerAmt === null) {
    return 'SIGNED_ORDER_MISMATCH: invalid makerAmount or takerAmount';
  }

  const collateral = intent.side === 'BUY' ? makerAmt : takerAmt;
  const shares = intent.side === 'BUY' ? takerAmt : makerAmt;
  if (collateral > maxCanaryStakeUsd + 1e-4) {
    return `SIGNED_ORDER_MISMATCH: collateral $${collateral.toFixed(2)} exceeds $${maxCanaryStakeUsd} canary cap`;
  }
  const impliedPrice = collateral / shares;
  const tickTol = Math.max(intent.tickSize * 0.5, 0.002);
  if (Math.abs(impliedPrice - intent.price) > tickTol) {
    return `SIGNED_ORDER_MISMATCH: implied price ${impliedPrice.toFixed(4)} differs from limit ${intent.price}`;
  }
  if (Math.abs(shares - intent.size) > Math.max(0.05, intent.size * 0.01)) {
    return `SIGNED_ORDER_MISMATCH: shares ${shares.toFixed(2)} differs from intent ${intent.size}`;
  }
  if (intent.side === 'BUY' && typeof req.bestAsk === 'number' && impliedPrice >= req.bestAsk) {
    return `SIGNED_ORDER_MISMATCH: implied BUY price ${impliedPrice.toFixed(4)} >= bestAsk ${req.bestAsk}`;
  }
  if (intent.side === 'SELL' && typeof req.bestBid === 'number' && impliedPrice <= req.bestBid) {
    return `SIGNED_ORDER_MISMATCH: implied SELL price ${impliedPrice.toFixed(4)} <= bestBid ${req.bestBid}`;
  }
  return null;
}

export class LiveClobPostOnlyAdapter {
  private readonly liveTradingEnabled: boolean;
  private readonly owner: string;
  private readonly graduationProvider: () => GraduationEvaluation;
  private readonly maxCanaryStakeUsd: number;
  private readonly maxDailyLossUsd: number;
  private readonly maxPerMarketExposureUsd: number;
  private readonly maxTotalDeployedCapitalUsd: number;
  private readonly deadmanTimeoutMs: number;
  private readonly maxMissedHeartbeats: number;
  private readonly maxDriftShares: number;
  private readonly clock: () => number;
  private readonly submitTransport: LiveClobPostOnlyAdapterOptions['submitTransport'];
  private readonly cancelAllTransport: LiveClobPostOnlyAdapterOptions['cancelAllTransport'];
  private readonly signOrder?: LiveClobPostOnlyAdapterOptions['signOrder'];
  private readonly fetchExchangePositions?: LiveClobPostOnlyAdapterOptions['fetchExchangePositions'];
  private readonly fetchAvailableUsdc?: LiveClobPostOnlyAdapterOptions['fetchAvailableUsdc'];
  private readonly geoblockFetcher?: LiveClobPostOnlyAdapterOptions['geoblockFetcher'];

  private halted = false;
  private haltReason: string | null = null;
  private lastHeartbeatAckMs: number;
  private consecutiveMissedHeartbeats = 0;
  private dailyRealizedPnlUsd = 0;
  private dailyUnrealizedPnlUsd = 0;
  private cancelAllInvocations = 0;

  constructor(opts: LiveClobPostOnlyAdapterOptions) {
    this.liveTradingEnabled = opts.liveTradingEnabled === true;
    this.owner = opts.owner;
    this.graduationProvider = opts.graduationProvider;
    this.maxCanaryStakeUsd = Math.min(HARD_CANARY_CEILING_USD, Math.max(5, finiteOr(opts.maxCanaryStakeUsd, 15)));
    this.maxDailyLossUsd = Math.max(5, finiteOr(opts.maxDailyLossUsd, 25));
    this.maxPerMarketExposureUsd = Math.max(5, finiteOr(opts.maxPerMarketExposureUsd, 50));
    this.maxTotalDeployedCapitalUsd = Math.max(15, finiteOr(opts.maxTotalDeployedCapitalUsd, 250));
    this.deadmanTimeoutMs = Math.min(29_000, Math.max(5_000, finiteOr(opts.deadmanTimeoutMs, 25_000)));
    this.maxMissedHeartbeats = Math.max(1, Math.trunc(finiteOr(opts.maxMissedHeartbeats, 2)));
    this.maxDriftShares = Math.max(0.001, finiteOr(opts.maxDriftShares, 0.01));
    this.clock = opts.nowMs ?? (() => Date.now());
    this.submitTransport = opts.submitTransport;
    this.cancelAllTransport = opts.cancelAllTransport;
    this.signOrder = opts.signOrder;
    this.fetchExchangePositions = opts.fetchExchangePositions;
    this.fetchAvailableUsdc = opts.fetchAvailableUsdc;
    this.geoblockFetcher = opts.geoblockFetcher;
    this.lastHeartbeatAckMs = this.clock();
  }

  getState() {
    return {
      liveTradingEnabled: this.liveTradingEnabled,
      halted: this.halted,
      haltReason: this.haltReason,
      dailyPnlUsd: Math.round((this.dailyRealizedPnlUsd + this.dailyUnrealizedPnlUsd) * 100) / 100,
      consecutiveMissedHeartbeats: this.consecutiveMissedHeartbeats,
      cancelAllInvocations: this.cancelAllInvocations,
    };
  }

  recordHeartbeatAck(nowMs = this.clock()): void {
    this.lastHeartbeatAckMs = nowMs;
    this.consecutiveMissedHeartbeats = 0;
  }

  async recordHeartbeatMiss(nowMs = this.clock()): Promise<DeadManCheckResult> {
    this.consecutiveMissedHeartbeats += 1;
    return this.checkDeadManSwitch(nowMs);
  }

  async checkDeadManSwitch(nowMs = this.clock()): Promise<DeadManCheckResult> {
    const ageMs = Math.max(0, nowMs - this.lastHeartbeatAckMs);
    if (ageMs <= this.deadmanTimeoutMs && this.consecutiveMissedHeartbeats < this.maxMissedHeartbeats) {
      return { triggered: false, halted: this.halted, cancelledAll: false, heartbeatAgeMs: ageMs, reason: 'ok' };
    }
    const reason =
      this.consecutiveMissedHeartbeats >= this.maxMissedHeartbeats
        ? `DEADMAN_MISSED_HEARTBEATS (${this.consecutiveMissedHeartbeats}/${this.maxMissedHeartbeats})`
        : `DEADMAN_HEARTBEAT_TIMEOUT (${ageMs}ms > ${this.deadmanTimeoutMs}ms)`;
    const cancelledAll = await this.triggerEmergencyHalt(reason);
    return { triggered: true, halted: true, cancelledAll, heartbeatAgeMs: ageMs, reason };
  }

  async updateDailyPnl(realizedUsd: number, unrealizedUsd = 0): Promise<{ halted: boolean; cancelledAll: boolean }> {
    if (!Number.isFinite(realizedUsd) || !Number.isFinite(unrealizedUsd)) {
      const cancelledAll = await this.triggerEmergencyHalt('CORRUPT_PNL_TELEMETRY');
      return { halted: true, cancelledAll };
    }
    this.dailyRealizedPnlUsd = realizedUsd;
    this.dailyUnrealizedPnlUsd = unrealizedUsd;
    const totalPnl = this.dailyRealizedPnlUsd + this.dailyUnrealizedPnlUsd;
    if (totalPnl <= -this.maxDailyLossUsd) {
      const cancelledAll = await this.triggerEmergencyHalt(
        `DAILY_LOSS_LIMIT_BREACHED ($${totalPnl.toFixed(2)} <= -$${this.maxDailyLossUsd.toFixed(2)})`,
      );
      return { halted: true, cancelledAll };
    }
    return { halted: this.halted, cancelledAll: false };
  }

  async reconcileWithExchange(localPositions: PositionBalanceMap): Promise<ReconciliationResult> {
    if (!this.fetchExchangePositions) {
      return { ok: false, halted: true, cancelledAll: await this.triggerEmergencyHalt('RECONCILIATION_FETCHER_MISSING'), mismatches: [] };
    }
    let exchangePositions: PositionBalanceMap;
    try {
      exchangePositions = await this.fetchExchangePositions();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const cancelledAll = await this.triggerEmergencyHalt(`RECONCILIATION_FETCH_ERROR: ${msg}`);
      return { ok: false, halted: true, cancelledAll, mismatches: [] };
    }

    const tokenIds = new Set([...Object.keys(localPositions), ...Object.keys(exchangePositions)]);
    const mismatches: ReconciliationMismatch[] = [];
    for (const tokenId of tokenIds) {
      const localShares = Number(localPositions[tokenId] ?? 0);
      const exchangeShares = Number(exchangePositions[tokenId] ?? 0);
      const driftShares = Math.abs(localShares - exchangeShares);
      if (!Number.isFinite(localShares) || !Number.isFinite(exchangeShares) || driftShares > this.maxDriftShares) {
        mismatches.push({ tokenId, localShares, exchangeShares, driftShares: Math.round(driftShares * 10_000) / 10_000 });
      }
    }

    if (mismatches.length > 0) {
      const cancelledAll = await this.triggerEmergencyHalt(
        `RECONCILIATION_MISMATCH (${mismatches.length} token(s): ${mismatches[0]!.tokenId})`,
      );
      return { ok: false, halted: true, cancelledAll, mismatches };
    }
    return { ok: true, halted: this.halted, cancelledAll: false, mismatches: [] };
  }

  async submitPostOnlyMakerOrder(req: LivePostOnlyOrderRequest): Promise<LivePostOnlySubmitResult> {
    if (!this.liveTradingEnabled) {
      return { accepted: false, reason: 'PAPER_MODE_LOCKED: LIVE_TRADING_ENABLED is false' };
    }
    if (this.halted) {
      return { accepted: false, reason: `ADAPTER_HALTED: ${this.haltReason ?? 'unknown'}` };
    }

    let grad: GraduationEvaluation;
    try {
      grad = this.graduationProvider();
    } catch (err) {
      return { accepted: false, reason: `GRADUATION_PROVIDER_ERROR: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!grad.passed || grad.passedCount < 7 || grad.totalGates < 7 || grad.resolvedN < 50) {
      return {
        accepted: false,
        reason: `GRADUATION_LOCKED: ${grad.passedCount}/${grad.totalGates} gates passed (N=${grad.resolvedN}/50)`,
      };
    }

    const deadman = await this.checkDeadManSwitch();
    if (deadman.triggered) {
      return { accepted: false, reason: deadman.reason };
    }
    if (this.dailyRealizedPnlUsd + this.dailyUnrealizedPnlUsd <= -this.maxDailyLossUsd) {
      await this.triggerEmergencyHalt('DAILY_LOSS_LIMIT_BREACHED');
      return { accepted: false, reason: `ADAPTER_HALTED: ${this.haltReason}` };
    }

    if (!Number.isFinite(req.sizeUsd) || req.sizeUsd <= 0 || req.sizeUsd > this.maxCanaryStakeUsd) {
      return { accepted: false, reason: `CANARY_STAKE_CAP: $${req.sizeUsd} exceeds $${this.maxCanaryStakeUsd} limit` };
    }
    const existingMarketExp = finiteOr(req.currentMarketExposureUsd, 0);
    if (existingMarketExp + req.sizeUsd > this.maxPerMarketExposureUsd + 1e-6) {
      return {
        accepted: false,
        reason: `PER_MARKET_CAP: $${(existingMarketExp + req.sizeUsd).toFixed(2)} exceeds $${this.maxPerMarketExposureUsd.toFixed(2)} limit`,
      };
    }
    const existingTotalExp = finiteOr(req.currentTotalDeployedUsd, 0);
    if (existingTotalExp + req.sizeUsd > this.maxTotalDeployedCapitalUsd + 1e-6) {
      return {
        accepted: false,
        reason: `TOTAL_CAPITAL_CAP: $${(existingTotalExp + req.sizeUsd).toFixed(2)} exceeds $${this.maxTotalDeployedCapitalUsd.toFixed(2)} limit`,
      };
    }
    if (this.geoblockFetcher) {
      let geo: GeoblockCheckResult;
      try {
        geo = await this.geoblockFetcher();
      } catch (err) {
        return { accepted: false, reason: `GEOBLOCK_ERROR: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (geo.blocked) {
        return { accepted: false, reason: `GEOBLOCK_VETO: ${geo.reason}` };
      }
    }
    if (this.fetchAvailableUsdc && req.side === 'BUY') {
      let avail: number;
      try {
        avail = await this.fetchAvailableUsdc();
      } catch (err) {
        return { accepted: false, reason: `USDC_BALANCE_ERROR: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (!Number.isFinite(avail) || avail < req.sizeUsd) {
        return {
          accepted: false,
          reason: `INSUFFICIENT_USDC: available $${Number.isFinite(avail) ? avail.toFixed(2) : 'NaN'} < $${req.sizeUsd.toFixed(2)}`,
        };
      }
    }
    if (!Number.isFinite(req.limitPrice) || req.limitPrice <= 0 || req.limitPrice >= 1) {
      return { accepted: false, reason: `INVALID_LIMIT_PRICE: ${req.limitPrice}` };
    }
    if (req.side === 'BUY') {
      if (typeof req.bestAsk !== 'number' || !Number.isFinite(req.bestAsk) || req.bestAsk <= 0 || req.limitPrice >= req.bestAsk) {
        return { accepted: false, reason: `POST_ONLY_WOULD_CROSS: BUY limit ${req.limitPrice} >= bestAsk ${req.bestAsk}` };
      }
    } else {
      if (typeof req.bestBid !== 'number' || !Number.isFinite(req.bestBid) || req.bestBid <= 0 || req.limitPrice <= req.bestBid) {
        return { accepted: false, reason: `POST_ONLY_WOULD_CROSS: SELL limit ${req.limitPrice} <= bestBid ${req.bestBid}` };
      }
    }

    const shares = Math.round((req.sizeUsd / req.limitPrice) * 100) / 100;
    const intent: ClobV2OrderIntent = {
      tokenId: req.tokenId,
      side: req.side,
      price: req.limitPrice,
      size: shares,
      tickSize: req.tickSize ?? 0.01,
      orderType: 'GTC',
      postOnly: true,
      builderCode: ZERO_BUILDER_CODE,
    };
    const validation = validateClobV2Order(intent, true);
    if (!validation.ok) {
      return { accepted: false, reason: `CLOB_V2_VALIDATION: ${validation.code} (${validation.detail})` };
    }

    let signed: ClobV2SignedOrder;
    try {
      if (req.signedOrder) {
        signed = req.signedOrder;
      } else if (this.signOrder) {
        signed = await this.signOrder(intent);
      } else {
        return { accepted: false, reason: 'SIGNER_MISSING: no signedOrder or signOrder callback provided' };
      }
    } catch (err) {
      return { accepted: false, reason: `SIGNER_ERROR: ${err instanceof Error ? err.message : String(err)}` };
    }

    const mismatchErr = verifySignedOrderMatchesIntent(signed, intent, this.maxCanaryStakeUsd, req);
    if (mismatchErr) {
      return { accepted: false, reason: mismatchErr };
    }

    let payload: ClobV2TransportPayload;
    try {
      payload = buildClobV2TransportPayload(signed, {
        owner: this.owner,
        orderType: 'GTC',
        postOnly: true,
        deferExec: false,
      });
    } catch (err) {
      return { accepted: false, reason: `TRANSPORT_SERIALIZE_ERROR: ${err instanceof Error ? err.message : String(err)}` };
    }

    if (this.halted) {
      return { accepted: false, reason: `ADAPTER_HALTED: ${this.haltReason ?? 'unknown'}` };
    }

    try {
      const resp = await this.submitTransport(payload);
      if (!resp.ok) {
        return { accepted: false, reason: `CLOB_SUBMIT_REJECTED: ${resp.error ?? 'unknown'}` };
      }
      return { accepted: true, reason: 'submitted-post-only', orderId: resp.orderId, payload };
    } catch (err) {
      return { accepted: false, reason: `CLOB_SUBMIT_ERROR: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  async emergencyCancelAll(reason: string): Promise<{ ok: boolean; cancelledCount: number }> {
    this.halted = true;
    this.haltReason = reason;
    this.cancelAllInvocations += 1;
    try {
      const res = await this.cancelAllTransport(reason);
      return { ok: res.ok, cancelledCount: res.cancelledCount ?? 0 };
    } catch {
      return { ok: false, cancelledCount: 0 };
    }
  }

  private async triggerEmergencyHalt(reason: string): Promise<boolean> {
    const res = await this.emergencyCancelAll(reason);
    return res.ok;
  }
}
