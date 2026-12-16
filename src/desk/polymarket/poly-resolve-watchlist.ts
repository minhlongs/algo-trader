/**
 * poly-resolve-watchlist.ts — Expiration-driven Polymarket resolution watchlist.
 *
 * Tracks conditions by expiration timestamp, polls due conditions with exponential
 * backoff, separates pending oracle waits from error retries, validates payloads
 * strictly, and marks resolved only after the handler succeeds.
 */

export interface ResolutionPayload {
  readonly conditionId: string;
  readonly winningOutcome: string;
  readonly winningTokenId: string;
  readonly winningOutcomeIndex?: number;
  readonly payout: number;
  readonly resolvedAtMs?: number;
}

export interface WatchedCondition {
  readonly conditionId: string;
  readonly expirationMs: number;
  readonly attempts: number;
  readonly pendingPolls: number;
  readonly nextPollAtMs: number;
  readonly resolved: boolean;
}

export interface PolyResolveWatchlistOptions {
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxAttempts?: number;
  readonly maxPendingMs?: number;
}

export interface PollDueResult {
  readonly polled: number;
  readonly resolved: readonly ResolutionPayload[];
  readonly failed: readonly string[];
  readonly pending: readonly string[];
}

export type ResolutionFetcher = (conditionId: string) => Promise<ResolutionPayload | null | undefined>;
export type ResolutionHandler = (payload: ResolutionPayload) => void | Promise<void>;

interface MutableWatchEntry {
  conditionId: string; expirationMs: number; attempts: number; pendingPolls: number; nextPollAtMs: number;
}

const DEFAULT_BASE_BACKOFF_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 300_000;
const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_MAX_PENDING_MS = 72 * 3_600_000;

function isValidResolutionPayload(expectedConditionId: string, payload: unknown): payload is ResolutionPayload {
  if (!payload || typeof payload !== 'object') return false;
  const c = payload as Partial<ResolutionPayload>;
  if (typeof c.conditionId !== 'string' || c.conditionId !== expectedConditionId) return false;
  if (typeof c.winningOutcome !== 'string' || c.winningOutcome.trim().length === 0) return false;
  if (typeof c.winningTokenId !== 'string' || c.winningTokenId.trim().length === 0) return false;
  if (c.winningOutcomeIndex !== undefined && (!Number.isInteger(c.winningOutcomeIndex) || c.winningOutcomeIndex < 0)) return false;
  if (typeof c.payout !== 'number' || !Number.isFinite(c.payout) || c.payout < 0) return false;
  if (c.resolvedAtMs !== undefined && (typeof c.resolvedAtMs !== 'number' || !Number.isFinite(c.resolvedAtMs))) return false;
  return true;
}

export class PolyResolveWatchlist {
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;
  private readonly maxPendingMs: number;
  private readonly watched = new Map<string, MutableWatchEntry>();
  private readonly resolvedIds = new Set<string>();
  private readonly inFlight = new Set<string>();

  constructor(opts: PolyResolveWatchlistOptions = {}) {
    this.baseBackoffMs = typeof opts.baseBackoffMs === 'number' && Number.isFinite(opts.baseBackoffMs) && opts.baseBackoffMs > 0
      ? opts.baseBackoffMs : DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = typeof opts.maxBackoffMs === 'number' && Number.isFinite(opts.maxBackoffMs) && opts.maxBackoffMs >= this.baseBackoffMs
      ? opts.maxBackoffMs : Math.max(DEFAULT_MAX_BACKOFF_MS, this.baseBackoffMs);
    this.maxAttempts = typeof opts.maxAttempts === 'number' && Number.isInteger(opts.maxAttempts) && opts.maxAttempts > 0
      ? opts.maxAttempts : DEFAULT_MAX_ATTEMPTS;
    this.maxPendingMs = typeof opts.maxPendingMs === 'number' && Number.isFinite(opts.maxPendingMs) && opts.maxPendingMs > 0
      ? opts.maxPendingMs : DEFAULT_MAX_PENDING_MS;
  }

  watch(conditionId: string, expirationMs: number): void {
    if (!conditionId || conditionId.trim().length === 0) throw new RangeError('Invalid conditionId: must be a non-empty string');
    if (typeof expirationMs !== 'number' || !Number.isFinite(expirationMs) || expirationMs < 0) throw new RangeError(`Invalid expirationMs: ${String(expirationMs)}`);
    if (this.resolvedIds.has(conditionId)) return;
    const existing = this.watched.get(conditionId);
    if (existing) {
      existing.expirationMs = expirationMs;
      if (existing.attempts === 0 && existing.pendingPolls === 0) existing.nextPollAtMs = expirationMs;
      return;
    }
    this.watched.set(conditionId, { conditionId, expirationMs, attempts: 0, pendingPolls: 0, nextPollAtMs: expirationMs });
  }

  unwatch(conditionId: string): boolean { return this.watched.delete(conditionId); }
  isResolved(conditionId: string): boolean { return this.resolvedIds.has(conditionId); }
  getWatched(): WatchedCondition[] { return Array.from(this.watched.values(), (e) => ({ ...e, resolved: false })); }

  markResolved(conditionId: string): void {
    if (!conditionId) return;
    this.resolvedIds.add(conditionId);
    this.watched.delete(conditionId);
  }

  selectDue(nowMs: number): WatchedCondition[] {
    if (!Number.isFinite(nowMs)) return [];
    const due: WatchedCondition[] = [];
    for (const e of this.watched.values()) {
      if (
        !this.resolvedIds.has(e.conditionId) &&
        !this.inFlight.has(e.conditionId) &&
        e.attempts < this.maxAttempts &&
        nowMs >= e.expirationMs &&
        nowMs <= e.expirationMs + this.maxPendingMs &&
        nowMs >= e.nextPollAtMs
      ) {
        due.push({ ...e, resolved: false });
      }
    }
    return due;
  }

  async pollDue(nowMs: number, fetcher: ResolutionFetcher, onResolved: ResolutionHandler): Promise<PollDueResult> {
    const due = this.selectDue(nowMs);
    const resolved: ResolutionPayload[] = [];
    const failed: string[] = [];
    const pending: string[] = [];
    let polled = 0;

    for (const item of due) {
      if (this.resolvedIds.has(item.conditionId) || this.inFlight.has(item.conditionId)) continue;
      const entry = this.watched.get(item.conditionId);
      if (!entry) continue;

      this.inFlight.add(item.conditionId);
      polled += 1;
      try {
        let payload: ResolutionPayload | null | undefined;
        try {
          payload = await fetcher(item.conditionId);
        } catch {
          this.scheduleErrorBackoff(entry, nowMs);
          failed.push(item.conditionId);
          continue;
        }
        if (this.resolvedIds.has(item.conditionId)) continue;
        if (payload === null || payload === undefined) {
          this.schedulePendingPoll(entry, nowMs);
          pending.push(item.conditionId);
          continue;
        }
        if (!isValidResolutionPayload(item.conditionId, payload)) {
          this.scheduleErrorBackoff(entry, nowMs);
          failed.push(item.conditionId);
          continue;
        }
        try {
          await onResolved(payload);
        } catch {
          this.scheduleErrorBackoff(entry, nowMs);
          failed.push(item.conditionId);
          continue;
        }
        this.markResolved(item.conditionId);
        resolved.push(payload);
      } finally {
        this.inFlight.delete(item.conditionId);
      }
    }
    return { polled, resolved, failed, pending };
  }

  private scheduleErrorBackoff(entry: MutableWatchEntry, nowMs: number): void {
    entry.attempts += 1;
    entry.nextPollAtMs = nowMs + Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, entry.attempts - 1));
  }

  private schedulePendingPoll(entry: MutableWatchEntry, nowMs: number): void {
    entry.pendingPolls += 1;
    entry.nextPollAtMs = nowMs + Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.min(entry.pendingPolls - 1, 30)));
  }
}
