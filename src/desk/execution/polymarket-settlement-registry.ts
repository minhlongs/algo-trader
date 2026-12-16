/**
 * Polymarket Settlement Evidence Registry
 *
 * Tracks dual-axis trade settlement state (`venueState` x `ledgerState`) so
 * first-admitted terminal REST verdicts are immutable against late stream events,
 * failed fills trigger at most one compensating `OrderFillVoided` action,
 * quarantined trades defer clearing, and capacity overflow evicts oldest terminal
 * records before failing closed.
 */

export type SettlementVenueState =
  | 'PROVISIONAL' | 'STREAM_CONFIRMED' | 'QUARANTINED' | 'REST_CONFIRMED' | 'REST_FAILED';

export type SettlementLedgerState =
  | 'ABSENT' | 'FILL_PENDING' | 'FILL_OBSERVED' | 'VOID_PENDING' | 'VOID_OBSERVED';

export interface SettlementTradeRecord {
  readonly tradeId: string; orderId?: string; venueState: SettlementVenueState;
  ledgerState: SettlementLedgerState; updatedAt: number;
}
export interface OrderFillVoidedAction {
  readonly type: 'OrderFillVoided'; readonly tradeId: string; readonly orderId?: string; readonly timestamp: number;
}
export interface SettlementRegistryOptions { readonly maxRecords?: number; }

const DEFAULT_MAX_RECORDS = 10_000;
const isTerminalRest = (s: SettlementVenueState): boolean => s === 'REST_CONFIRMED' || s === 'REST_FAILED';
const isTerminalRecord = (r: SettlementTradeRecord): boolean =>
  (r.venueState === 'REST_CONFIRMED' && r.ledgerState === 'FILL_OBSERVED') ||
  (r.venueState === 'REST_FAILED' && r.ledgerState === 'VOID_OBSERVED');

export class PolymarketSettlementRegistry {
  private readonly records = new Map<string, SettlementTradeRecord>();
  private readonly maxRecords: number;

  constructor(options: SettlementRegistryOptions = {}) {
    const cap = options.maxRecords ?? DEFAULT_MAX_RECORDS;
    if (!Number.isInteger(cap) || cap <= 0) throw new Error(`Invalid maxRecords capacity: ${cap}`);
    this.maxRecords = cap;
  }

  size(): number { return this.records.size; }
  shouldDeferClearing(tradeId: string): boolean { return this.records.get(tradeId)?.venueState === 'QUARANTINED'; }

  getRecord(tradeId: string): SettlementTradeRecord | undefined {
    const rec = this.records.get(tradeId);
    return rec ? { ...rec } : undefined;
  }

  pruneTerminal(): number {
    let pruned = 0;
    for (const [id, rec] of this.records.entries()) {
      if (isTerminalRecord(rec)) {
        this.records.delete(id);
        pruned += 1;
      }
    }
    return pruned;
  }

  canApplyFill(tradeId: string): boolean {
    const rec = this.records.get(tradeId);
    if (!rec) return this.records.size < this.maxRecords || this.findOldestTerminalId() !== undefined;
    if (rec.venueState === 'REST_FAILED') return false;
    return rec.ledgerState === 'ABSENT' || rec.ledgerState === 'FILL_PENDING';
  }

  recordStreamEvent(
    tradeId: string,
    state: 'PROVISIONAL' | 'STREAM_CONFIRMED' | 'QUARANTINED',
    orderId?: string,
    now: number = Date.now(),
  ): SettlementTradeRecord {
    const rec = this.getOrCreate(tradeId, orderId, now);
    if (isTerminalRest(rec.venueState) || rec.venueState === 'QUARANTINED') return { ...rec };
    if (rec.venueState === 'STREAM_CONFIRMED' && state === 'PROVISIONAL') return { ...rec };
    rec.venueState = state;
    if (orderId && !rec.orderId) rec.orderId = orderId;
    rec.updatedAt = Math.max(rec.updatedAt, now);
    return { ...rec };
  }

  recordRestResult(
    tradeId: string,
    state: 'REST_CONFIRMED' | 'REST_FAILED',
    orderId?: string,
    now: number = Date.now(),
  ): { record: SettlementTradeRecord; voidAction: OrderFillVoidedAction | null } {
    const rec = this.getOrCreate(tradeId, orderId, now);
    if (isTerminalRest(rec.venueState)) return { record: { ...rec }, voidAction: null };
    rec.venueState = state;
    if (orderId && !rec.orderId) rec.orderId = orderId;
    rec.updatedAt = Math.max(rec.updatedAt, now);

    if (state === 'REST_FAILED' && rec.ledgerState === 'FILL_OBSERVED') {
      rec.ledgerState = 'VOID_PENDING';
      return { record: { ...rec }, voidAction: { type: 'OrderFillVoided', tradeId: rec.tradeId, orderId: rec.orderId, timestamp: now } };
    }
    return { record: { ...rec }, voidAction: null };
  }

  markFillPending(tradeId: string, orderId?: string, now: number = Date.now()): boolean {
    if (!this.canApplyFill(tradeId)) return false;
    const rec = this.getOrCreate(tradeId, orderId, now);
    rec.ledgerState = 'FILL_PENDING';
    if (orderId && !rec.orderId) rec.orderId = orderId;
    rec.updatedAt = Math.max(rec.updatedAt, now);
    return true;
  }

  markFillObserved(tradeId: string, orderId?: string, now: number = Date.now()): { record: SettlementTradeRecord; voidAction: OrderFillVoidedAction | null } {
    const rec = this.getOrCreate(tradeId, orderId, now);
    if (orderId && !rec.orderId) rec.orderId = orderId;
    if (rec.ledgerState === 'VOID_PENDING' || rec.ledgerState === 'VOID_OBSERVED') return { record: { ...rec }, voidAction: null };
    rec.ledgerState = 'FILL_OBSERVED';
    rec.updatedAt = Math.max(rec.updatedAt, now);

    if (rec.venueState === 'REST_FAILED') {
      rec.ledgerState = 'VOID_PENDING';
      return { record: { ...rec }, voidAction: { type: 'OrderFillVoided', tradeId: rec.tradeId, orderId: rec.orderId, timestamp: now } };
    }
    return { record: { ...rec }, voidAction: null };
  }

  markVoidObserved(tradeId: string, now: number = Date.now()): SettlementTradeRecord {
    const rec = this.records.get(tradeId);
    if (!rec) throw new Error(`Cannot mark void observed for unknown tradeId: ${tradeId}`);
    if (rec.ledgerState !== 'VOID_PENDING' && rec.ledgerState !== 'VOID_OBSERVED') {
      throw new Error(`Cannot mark void observed for tradeId ${tradeId} in ledgerState=${rec.ledgerState}`);
    }
    rec.ledgerState = 'VOID_OBSERVED';
    rec.updatedAt = Math.max(rec.updatedAt, now);
    return { ...rec };
  }

  private findOldestTerminalId(): string | undefined {
    let oldestId: string | undefined;
    let oldestTs = Infinity;
    for (const [id, rec] of this.records.entries()) {
      if (isTerminalRecord(rec) && rec.updatedAt < oldestTs) {
        oldestTs = rec.updatedAt;
        oldestId = id;
      }
    }
    return oldestId;
  }

  private getOrCreate(tradeId: string, orderId: string | undefined, now: number): SettlementTradeRecord {
    const existing = this.records.get(tradeId);
    if (existing) return existing;
    if (this.records.size >= this.maxRecords) {
      const evictId = this.findOldestTerminalId();
      if (evictId !== undefined) {
        this.records.delete(evictId);
      } else {
        throw new Error(`SettlementRegistry capacity exceeded (maxRecords=${this.maxRecords})`);
      }
    }
    const created: SettlementTradeRecord = {
      tradeId, orderId, venueState: 'PROVISIONAL', ledgerState: 'ABSENT', updatedAt: now,
    };
    this.records.set(tradeId, created);
    return created;
  }
}
