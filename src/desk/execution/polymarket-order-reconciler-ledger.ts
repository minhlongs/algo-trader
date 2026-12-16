/**
 * Polymarket Order Reconciler — Micro-Unit FIFO Ledger Integration (`POLY-ALPHA-HUNTER-V4` §13.2)
 *
 * Bridges `PolymarketOrderReconciler` lifecycle fill/settlement events into
 * `IntegerMicroUnitFifoLedger` and handles backward-compatible snapshot
 * serialization and hydration.
 */

import {
  IntegerMicroUnitFifoLedger,
  MICRO_PER_PUSD,
  mulDivMicro,
  type OpenLot,
  type UnrealizedMtmResult,
} from './integer-micro-unit-fifo-ledger';
import type { OrderLifecycleEvent, ReconciledOrderRecord } from './polymarket-order-reconciler';

export interface SellDisposalRecord {
  eventId: string;
  orderId: string;
  sharesMicro: number;
  disposedLots: OpenLot[];
  disposedCostMicro: number;
}

export interface FifoLedgerSnapshot {
  realizableCashMicro: number;
  realizedTradingPnlMicro: number;
  accruedRebateIncomeMicro: number;
  accruedLiquidityRewardMicro: number;
  settledRedemptionPnlMicro: number;
  totalTakerFeesPaidMicro: number;
  openLotsByToken: Record<string, OpenLot[]>;
  sellDisposals?: SellDisposalRecord[];
}

export interface ReconcilerFifoSummary {
  realizedTradingPnlMicro: number;
  accruedRebateIncomeMicro: number;
  accruedLiquidityRewardMicro: number;
  settledRedemptionPnlMicro: number;
  totalTakerFeesPaidMicro: number;
  totalRealizedNetPnlMicro: number;
  openSharesMicroByToken: Record<string, number>;
  openCostBasisMicroByToken: Record<string, number>;
}

const MAX_SELL_DISPOSALS = 500;
const sellDisposalsByLedger = new WeakMap<IntegerMicroUnitFifoLedger, SellDisposalRecord[]>();

function previewFifoDisposal(ledger: IntegerMicroUnitFifoLedger, tokenId: string, sharesMicro: number) {
  const lots = ledger.openLots.get(tokenId) ?? [];
  const disposedLots: OpenLot[] = [];
  let remaining = sharesMicro;
  let disposedCostMicro = 0;
  for (let i = 0; i < lots.length && remaining > 0; i++) {
    const lot = lots[i]!;
    const take = Math.min(lot.sharesMicro, remaining);
    const allocatedEntryFeeMicro = Math.floor((lot.entryFeeMicro * take) / lot.sharesMicro);
    disposedLots.push({ sharesMicro: take, priceMicro: lot.priceMicro, entryFeeMicro: allocatedEntryFeeMicro });
    disposedCostMicro += mulDivMicro(take, lot.priceMicro) + allocatedEntryFeeMicro;
    remaining -= take;
  }
  return { disposedLots, disposedCostMicro };
}

/**
 * Record a `PARTIALLY_FILLED` or `FILLED` lifecycle event into `IntegerMicroUnitFifoLedger`.
 * Any uncovered `SELL` shortfall is seeded via an open lot so legacy positions never throw.
 */
export function recordFillInFifoLedger(
  ledger: IntegerMicroUnitFifoLedger,
  order: ReconciledOrderRecord,
  event: OrderLifecycleEvent,
): void {
  const deltaSize = event.fillSize ?? 0;
  if (deltaSize <= 0) return;

  const fillPrice = event.fillPrice ?? order.limitPrice;
  const rawFeeUsdc = event.feeUsdc ?? 0;
  const positiveFeeUsdc = rawFeeUsdc > 0 ? rawFeeUsdc : 0;
  const implicitMakerRebateUsdc = rawFeeUsdc < 0 ? -rawFeeUsdc : 0;
  const sharesMicro = Math.round(deltaSize * MICRO_PER_PUSD);
  const priceMicro = Math.round(fillPrice * MICRO_PER_PUSD);
  const feeMicro = Math.round(positiveFeeUsdc * MICRO_PER_PUSD);
  const rebateMicro = Math.round(((event.rebateUsdc ?? 0) + implicitMakerRebateUsdc) * MICRO_PER_PUSD);
  const liquidityRewardMicro = Math.round((event.liquidityRewardUsdc ?? 0) * MICRO_PER_PUSD);

  if (order.side === 'BUY') {
    ledger.apply({ kind: 'buy', tokenId: order.tokenId, sharesMicro, priceMicro, feeMicro, rebateMicro, liquidityRewardMicro });
    return;
  }

  ensureSufficientLots(ledger, order.tokenId, sharesMicro, priceMicro);
  const { disposedLots, disposedCostMicro } = previewFifoDisposal(ledger, order.tokenId, sharesMicro);
  ledger.apply({ kind: 'sell', tokenId: order.tokenId, sharesMicro, priceMicro, feeMicro, rebateMicro, liquidityRewardMicro });
  const records = sellDisposalsByLedger.get(ledger) ?? [];
  records.push({ eventId: event.eventId, orderId: order.orderId, sharesMicro, disposedLots, disposedCostMicro });
  if (records.length > MAX_SELL_DISPOSALS) {
    records.splice(0, records.length - MAX_SELL_DISPOSALS);
  }
  sellDisposalsByLedger.set(ledger, records);
}

export interface VoidFillFifoParams {
  fillSize: number;
  fillPrice?: number;
  feeUsdc?: number;
  rebateUsdc?: number;
  liquidityRewardUsdc?: number;
  originalEventId?: string;
}

/**
 * Compensating reversal of a previously recorded fill in `IntegerMicroUnitFifoLedger`.
 * Reverses cash, fee/rebate/reward accruals, realized PnL, and FIFO open lots cleanly.
 */
export function voidFillInFifoLedger(
  ledger: IntegerMicroUnitFifoLedger,
  order: ReconciledOrderRecord,
  params: VoidFillFifoParams,
): void {
  if (!Number.isFinite(params.fillSize) || params.fillSize <= 0) return;

  const fillPrice = params.fillPrice ?? (order.avgFillPrice || order.limitPrice);
  const rawFeeUsdc = params.feeUsdc ?? 0;
  const positiveFeeUsdc = rawFeeUsdc > 0 ? rawFeeUsdc : 0;
  const implicitMakerRebateUsdc = rawFeeUsdc < 0 ? -rawFeeUsdc : 0;
  const sharesMicro = Math.round(params.fillSize * MICRO_PER_PUSD);
  const priceMicro = Math.round(fillPrice * MICRO_PER_PUSD);
  const feeMicro = Math.round(positiveFeeUsdc * MICRO_PER_PUSD);
  const rebateMicro = Math.round(((params.rebateUsdc ?? 0) + implicitMakerRebateUsdc) * MICRO_PER_PUSD);
  const liquidityRewardMicro = Math.round((params.liquidityRewardUsdc ?? 0) * MICRO_PER_PUSD);
  const notionalMicro = mulDivMicro(sharesMicro, priceMicro);

  if (order.side === 'BUY') {
    const openSharesMicro = ledger.openSharesMicro(order.tokenId);
    if (openSharesMicro < sharesMicro) {
      throw new Error(`Cannot void BUY fill of ${sharesMicro} micro-shares for ${order.tokenId}: only ${openSharesMicro} open`);
    }
    ledger.totalTakerFeesPaidMicro -= feeMicro;
    ledger.accruedRebateIncomeMicro -= rebateMicro;
    ledger.accruedLiquidityRewardMicro -= liquidityRewardMicro;
    ledger.realizableCashMicro -= rebateMicro + liquidityRewardMicro - notionalMicro - feeMicro;
    removeBuyLotsPreferringPrice(ledger, order.tokenId, sharesMicro, priceMicro);
    return;
  }

  ledger.totalTakerFeesPaidMicro -= feeMicro;
  ledger.accruedRebateIncomeMicro -= rebateMicro;
  ledger.accruedLiquidityRewardMicro -= liquidityRewardMicro;
  ledger.realizableCashMicro -= notionalMicro - feeMicro + rebateMicro + liquidityRewardMicro;

  const disposal = consumeSellDisposal(ledger, order.orderId, sharesMicro, params.originalEventId);
  const lots = ledger.openLots.get(order.tokenId) ?? [];
  if (disposal) {
    lots.unshift(...disposal.disposedLots.map((l) => ({ ...l })));
    ledger.openLots.set(order.tokenId, lots);
    ledger.realizedTradingPnlMicro -= notionalMicro - feeMicro - disposal.disposedCostMicro;
  } else {
    lots.unshift({ sharesMicro, priceMicro, entryFeeMicro: 0 });
    ledger.openLots.set(order.tokenId, lots);
    ledger.realizedTradingPnlMicro -= -feeMicro;
  }
}

function removeBuyLotsPreferringPrice(
  ledger: IntegerMicroUnitFifoLedger,
  tokenId: string,
  sharesMicro: number,
  priceMicro: number,
): void {
  const lots = ledger.openLots.get(tokenId);
  if (!lots || lots.length === 0) return;
  let remaining = sharesMicro;
  for (const matchPriceOnly of [true, false]) {
    for (let i = lots.length - 1; i >= 0 && remaining > 0; i--) {
      const lot = lots[i]!;
      if (matchPriceOnly && lot.priceMicro !== priceMicro) continue;
      const remove = Math.min(lot.sharesMicro, remaining);
      const removeFee = Math.floor((lot.entryFeeMicro * remove) / lot.sharesMicro);
      lot.sharesMicro -= remove;
      lot.entryFeeMicro -= removeFee;
      remaining -= remove;
      if (lot.sharesMicro === 0) lots.splice(i, 1);
    }
  }
  if (lots.length === 0) ledger.openLots.delete(tokenId);
}

function consumeSellDisposal(
  ledger: IntegerMicroUnitFifoLedger,
  orderId: string,
  sharesMicro: number,
  originalEventId?: string,
): SellDisposalRecord | undefined {
  const records = sellDisposalsByLedger.get(ledger);
  if (!records || records.length === 0) return undefined;
  let idx = -1;
  if (originalEventId) {
    idx = records.findIndex((r) => r.eventId === originalEventId && r.sharesMicro >= sharesMicro);
  }
  if (idx === -1) {
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i]!.orderId === orderId && records[i]!.sharesMicro >= sharesMicro) {
        idx = i;
        break;
      }
    }
  }
  if (idx === -1) return undefined;
  const record = records[idx]!;
  if (record.sharesMicro === sharesMicro) {
    return records.splice(idx, 1)[0];
  }

  let remaining = sharesMicro;
  const takenLots: OpenLot[] = [];
  let takenCostMicro = 0;
  while (remaining > 0 && record.disposedLots.length > 0) {
    const lot = record.disposedLots[0]!;
    const take = Math.min(lot.sharesMicro, remaining);
    const allocatedEntryFeeMicro = Math.floor((lot.entryFeeMicro * take) / lot.sharesMicro);
    takenLots.push({ sharesMicro: take, priceMicro: lot.priceMicro, entryFeeMicro: allocatedEntryFeeMicro });
    takenCostMicro += mulDivMicro(take, lot.priceMicro) + allocatedEntryFeeMicro;
    lot.sharesMicro -= take;
    lot.entryFeeMicro -= allocatedEntryFeeMicro;
    if (lot.sharesMicro === 0) record.disposedLots.shift();
    remaining -= take;
  }
  record.sharesMicro -= sharesMicro;
  record.disposedCostMicro -= takenCostMicro;
  return {
    eventId: record.eventId,
    orderId: record.orderId,
    sharesMicro,
    disposedLots: takenLots,
    disposedCostMicro: takenCostMicro,
  };
}

function ensureSufficientLots(
  ledger: IntegerMicroUnitFifoLedger,
  tokenId: string,
  requiredSharesMicro: number,
  fallbackPriceMicro: number,
): void {
  const availableMicro = ledger.openSharesMicro(tokenId);
  if (availableMicro < requiredSharesMicro) {
    const lots = ledger.openLots.get(tokenId) ?? [];
    lots.push({ sharesMicro: requiredSharesMicro - availableMicro, priceMicro: fallbackPriceMicro, entryFeeMicro: 0 });
    ledger.openLots.set(tokenId, lots);
  }
}

/** Settle an open token position at binary market resolution (`$0.00` or `$1.00` per share) into `settledRedemptionPnlMicro`. */
export function recordSettlementInFifoLedger(
  ledger: IntegerMicroUnitFifoLedger,
  tokenId: string,
  shares: number,
  payoutPerShareUsdc: 0 | 1,
): { settledSharesMicro: number; settledRedemptionPnlDeltaMicro: number; settledRedemptionPnlUsdc: number } {
  const sharesMicro = Math.round(shares * MICRO_PER_PUSD);
  if (sharesMicro <= 0) return { settledSharesMicro: 0, settledRedemptionPnlDeltaMicro: 0, settledRedemptionPnlUsdc: 0 };
  ensureSufficientLots(ledger, tokenId, sharesMicro, Math.round(0.5 * MICRO_PER_PUSD));
  const beforeMicro = ledger.settledRedemptionPnlMicro;
  ledger.apply({ kind: 'settle', tokenId, sharesMicro, priceMicro: payoutPerShareUsdc * MICRO_PER_PUSD });
  const deltaMicro = ledger.settledRedemptionPnlMicro - beforeMicro;
  return { settledSharesMicro: sharesMicro, settledRedemptionPnlDeltaMicro: deltaMicro, settledRedemptionPnlUsdc: deltaMicro / MICRO_PER_PUSD };
}

/** Mark an open token position to market against Bid book depth (PnL tier 5). */
export function computeUnrealizedMtmFromFifoLedger(
  ledger: IntegerMicroUnitFifoLedger,
  tokenId: string,
  bidLevels: Array<{ price: number; size: number }>,
  exitFeeBps = 0,
): UnrealizedMtmResult & { unrealizedMtmUsdc: number } {
  const bidLevelsMicro = bidLevels.map((b) => ({
    priceMicro: Math.round(b.price * MICRO_PER_PUSD),
    sharesMicro: Math.round(b.size * MICRO_PER_PUSD),
  }));
  const res = ledger.computeUnrealizedMtmMicro(tokenId, bidLevelsMicro, exitFeeBps);
  return { ...res, unrealizedMtmUsdc: res.unrealizedMtmMicro / MICRO_PER_PUSD };
}

export function buildFifoSummary(ledger: IntegerMicroUnitFifoLedger): ReconcilerFifoSummary {
  const openSharesMicroByToken: Record<string, number> = {};
  const openCostBasisMicroByToken: Record<string, number> = {};
  for (const tokenId of ledger.openLots.keys()) {
    openSharesMicroByToken[tokenId] = ledger.openSharesMicro(tokenId);
    openCostBasisMicroByToken[tokenId] = ledger.openCostBasisMicro(tokenId);
  }
  return {
    realizedTradingPnlMicro: ledger.realizedTradingPnlMicro,
    accruedRebateIncomeMicro: ledger.accruedRebateIncomeMicro,
    accruedLiquidityRewardMicro: ledger.accruedLiquidityRewardMicro,
    settledRedemptionPnlMicro: ledger.settledRedemptionPnlMicro,
    totalTakerFeesPaidMicro: ledger.totalTakerFeesPaidMicro,
    totalRealizedNetPnlMicro: ledger.totalRealizedNetPnlMicro(),
    openSharesMicroByToken,
    openCostBasisMicroByToken,
  };
}

export function serializeFifoLedger(ledger: IntegerMicroUnitFifoLedger): FifoLedgerSnapshot {
  const openLotsByToken: Record<string, OpenLot[]> = {};
  for (const [tokenId, lots] of ledger.openLots.entries()) {
    openLotsByToken[tokenId] = lots.map((lot) => ({ ...lot }));
  }
  const disposals = sellDisposalsByLedger.get(ledger) ?? [];
  const sellDisposals = disposals.slice(-MAX_SELL_DISPOSALS).map((r) => ({
    eventId: r.eventId,
    orderId: r.orderId,
    sharesMicro: r.sharesMicro,
    disposedLots: r.disposedLots.map((l) => ({ ...l })),
    disposedCostMicro: r.disposedCostMicro,
  }));
  return {
    realizableCashMicro: ledger.realizableCashMicro,
    realizedTradingPnlMicro: ledger.realizedTradingPnlMicro,
    accruedRebateIncomeMicro: ledger.accruedRebateIncomeMicro,
    accruedLiquidityRewardMicro: ledger.accruedLiquidityRewardMicro,
    settledRedemptionPnlMicro: ledger.settledRedemptionPnlMicro,
    totalTakerFeesPaidMicro: ledger.totalTakerFeesPaidMicro,
    openLotsByToken,
    sellDisposals,
  };
}

export function hydrateFifoLedger(
  ledger: IntegerMicroUnitFifoLedger,
  fifoSnapshot: FifoLedgerSnapshot | undefined,
  fallbackPositions: Record<string, number>,
  orders: ReconciledOrderRecord[],
): void {
  ledger.openLots.clear();
  sellDisposalsByLedger.delete(ledger);
  if (fifoSnapshot) {
    ledger.realizableCashMicro = fifoSnapshot.realizableCashMicro;
    ledger.realizedTradingPnlMicro = fifoSnapshot.realizedTradingPnlMicro;
    ledger.accruedRebateIncomeMicro = fifoSnapshot.accruedRebateIncomeMicro;
    ledger.accruedLiquidityRewardMicro = fifoSnapshot.accruedLiquidityRewardMicro;
    ledger.settledRedemptionPnlMicro = fifoSnapshot.settledRedemptionPnlMicro;
    ledger.totalTakerFeesPaidMicro = fifoSnapshot.totalTakerFeesPaidMicro;
    for (const [tokenId, lots] of Object.entries(fifoSnapshot.openLotsByToken ?? {})) {
      if (lots.length > 0) ledger.openLots.set(tokenId, lots.map((l) => ({ ...l })));
    }
    if (Array.isArray(fifoSnapshot.sellDisposals) && fifoSnapshot.sellDisposals.length > 0) {
      sellDisposalsByLedger.set(
        ledger,
        fifoSnapshot.sellDisposals.slice(-MAX_SELL_DISPOSALS).map((r) => ({
          eventId: r.eventId,
          orderId: r.orderId,
          sharesMicro: r.sharesMicro,
          disposedLots: r.disposedLots.map((l) => ({ ...l })),
          disposedCostMicro: r.disposedCostMicro,
        })),
      );
    }
    return;
  }

  ledger.realizableCashMicro = 0;
  ledger.realizedTradingPnlMicro = 0;
  ledger.accruedRebateIncomeMicro = 0;
  ledger.accruedLiquidityRewardMicro = 0;
  ledger.settledRedemptionPnlMicro = 0;
  ledger.totalTakerFeesPaidMicro = 0;

  for (const [tokenId, posShares] of Object.entries(fallbackPositions)) {
    if (posShares <= 0) continue;
    const matchingBuy = orders.find((o) => o.tokenId === tokenId && o.side === 'BUY' && o.filledSize > 0);
    const avgPrice = matchingBuy?.avgFillPrice ?? 0.5;
    ledger.openLots.set(tokenId, [
      { sharesMicro: Math.round(posShares * MICRO_PER_PUSD), priceMicro: Math.round(avgPrice * MICRO_PER_PUSD), entryFeeMicro: 0 },
    ]);
  }
}
