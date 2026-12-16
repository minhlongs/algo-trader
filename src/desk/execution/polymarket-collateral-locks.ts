/**
 * Polymarket Collateral Locks & Epoch-Fenced Balance Refresh
 *
 * Tracks open-order collateral reservations AND unsettled BUY fill spend during
 * Polygon's on-chain settlement window, and fences async REST balance refreshes
 * with monotonic `(session, epoch)` tickets so stale responses cannot overwrite
 * newer free USDC.
 */

export interface RefreshTicket { readonly session: number; readonly epoch: number; }
export type BalanceRefreshResult =
  | { readonly status: 'FRESH'; readonly freeUsdc: number; readonly totalUsdc: number; readonly lockedUsdc: number; }
  | { readonly status: 'STALE'; };

export class PolymarketCollateralLocks {
  private readonly orderReservations = new Map<string, number>();
  private readonly unsettledBuySpend = new Map<string, number>();
  private session = 1;
  private nextEpoch = 1;
  private appliedEpoch = 0;
  private lastVenueTotalUsdc = 0;

  reserveOrder(orderId: string, usdcAmount: number): void {
    if (!Number.isFinite(usdcAmount) || usdcAmount < 0) throw new Error(`Invalid reservation amount for ${orderId}: ${usdcAmount}`);
    this.orderReservations.set(orderId, usdcAmount);
  }

  releaseOrder(orderId: string): number {
    const prev = this.orderReservations.get(orderId) ?? 0;
    this.orderReservations.delete(orderId);
    return prev;
  }

  noteUnsettledBuySpend(tradeId: string, usdcAmount: number): void {
    if (!Number.isFinite(usdcAmount) || usdcAmount < 0) throw new Error(`Invalid unsettled BUY spend for ${tradeId}: ${usdcAmount}`);
    this.unsettledBuySpend.set(tradeId, usdcAmount);
  }

  releaseOnSettlementConfirmed(tradeId: string): number {
    const prev = this.unsettledBuySpend.get(tradeId) ?? 0;
    this.unsettledBuySpend.delete(tradeId);
    if (prev > 0) this.appliedEpoch = Math.max(this.appliedEpoch, this.nextEpoch - 1);
    return prev;
  }

  releaseOnSettlementVoided(tradeId: string): number {
    const prev = this.unsettledBuySpend.get(tradeId) ?? 0;
    this.unsettledBuySpend.delete(tradeId);
    return prev;
  }

  getReservedOrdersUsdc(): number {
    let sum = 0;
    for (const amount of this.orderReservations.values()) sum += amount;
    return sum;
  }

  getUnsettledBuySpendUsdc(): number {
    let sum = 0;
    for (const amount of this.unsettledBuySpend.values()) sum += amount;
    return sum;
  }

  getTotalLockedUsdc(): number { return this.getReservedOrdersUsdc() + this.getUnsettledBuySpendUsdc(); }
  computeFreeUsdc(venueTotalUsdc: number): number { return Math.max(0, venueTotalUsdc - this.getTotalLockedUsdc()); }
  beginRefresh(): RefreshTicket { return { session: this.session, epoch: this.nextEpoch++ }; }

  applyRefresh(ticket: RefreshTicket, venueTotalUsdc: number): BalanceRefreshResult {
    if (!Number.isFinite(venueTotalUsdc) || venueTotalUsdc < 0) throw new Error(`Invalid venueTotalUsdc in applyRefresh: ${venueTotalUsdc}`);
    if (ticket.session !== this.session || ticket.epoch <= this.appliedEpoch) return { status: 'STALE' };
    this.appliedEpoch = ticket.epoch;
    this.lastVenueTotalUsdc = venueTotalUsdc;
    const lockedUsdc = this.getTotalLockedUsdc();
    return { status: 'FRESH', freeUsdc: Math.max(0, venueTotalUsdc - lockedUsdc), totalUsdc: venueTotalUsdc, lockedUsdc };
  }

  resetSession(): number { this.session += 1; this.appliedEpoch = 0; return this.session; }
  getLastVenueTotalUsdc(): number { return this.lastVenueTotalUsdc; }
}
