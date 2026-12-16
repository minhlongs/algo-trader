/**
 * PolyBookIntegrityGate — Polymarket CLOB order book data-plane integrity gate.
 * Enforces snapshot-before-delta ordering, epoch/sequence monotonicity, unpositioned
 * timestamp fallback, and snapshot-deadline recovery with bounded exponential backoff.
 */
export type BookFrameKind = 'book' | 'price_change';
export type BookDropReason = 'pre_snapshot' | 'retired_epoch' | 'stale_seq' | 'stale_timestamp';

export interface BookIntegrityFrame {
  assetId: string;
  kind: BookFrameKind;
  publisherEpoch?: string | number;
  seq?: number;
  timestampMs?: number;
}

export type BookGateDecision = { accepted: true } | { accepted: false; reason: BookDropReason };

export interface PolyBookIntegrityOptions {
  snapshotTimeoutMs?: number;
  maxRecoveryRetries?: number;
  maxRecoveryBackoffMs?: number;
  onRecoveryNeeded?: (assetId: string, attempt: number) => void;
}

export interface BookIntegrityHealthSnapshot {
  readonly trackedAssets: number;
  readonly syncedAssets: number;
  readonly droppedPreSnapshot: number;
  readonly droppedStaleSeq: number;
  readonly droppedRetiredEpoch: number;
  readonly recoveryTriggers: number;
}

interface AssetBookState {
  synced: boolean;
  activeEpoch?: string;
  retiredEpochs: Set<string>;
  floorSeq?: number;
  lastTimestampMs?: number;
  recoveryAttempts: number;
  recoveryTimer: ReturnType<typeof setTimeout> | null;
}

export class PolyBookIntegrityGate {
  private readonly snapshotTimeoutMs: number;
  private readonly maxRecoveryRetries: number;
  private readonly maxRecoveryBackoffMs: number;
  private readonly onRecoveryNeeded?: (assetId: string, attempt: number) => void;
  private readonly assets = new Map<string, AssetBookState>();
  private disposed = false;
  private droppedPreSnapshot = 0;
  private droppedStaleSeq = 0;
  private droppedRetiredEpoch = 0;
  private recoveryTriggers = 0;

  constructor(options: PolyBookIntegrityOptions = {}) {
    this.snapshotTimeoutMs = options.snapshotTimeoutMs ?? 5_000;
    this.maxRecoveryRetries = options.maxRecoveryRetries ?? 5;
    this.maxRecoveryBackoffMs = options.maxRecoveryBackoffMs ?? 60_000;
    this.onRecoveryNeeded = options.onRecoveryNeeded;
  }

  subscribe(assetId: string): void {
    if (!assetId || this.disposed) return;
    let state = this.assets.get(assetId);
    if (!state) {
      state = { synced: false, retiredEpochs: new Set<string>(), recoveryAttempts: 0, recoveryTimer: null };
      this.assets.set(assetId, state);
    }
    if (!state.synced && !state.recoveryTimer) this.armRecoveryTimer(assetId, state);
  }

  unsubscribe(assetId: string): void {
    const state = this.assets.get(assetId);
    if (!state) return;
    this.clearTimer(state);
    this.assets.delete(assetId);
  }

  evaluate(frame: BookIntegrityFrame): BookGateDecision {
    let state = this.assets.get(frame.assetId);
    if (!state) {
      state = { synced: false, retiredEpochs: new Set<string>(), recoveryAttempts: 0, recoveryTimer: null };
      this.assets.set(frame.assetId, state);
    }

    const epochKey = frame.publisherEpoch !== undefined ? String(frame.publisherEpoch) : undefined;
    if (epochKey !== undefined) {
      if (state.retiredEpochs.has(epochKey)) {
        this.droppedRetiredEpoch++;
        return { accepted: false, reason: 'retired_epoch' };
      }
      if (frame.kind === 'book') {
        if (state.activeEpoch !== undefined && state.activeEpoch !== epochKey) {
          state.retiredEpochs.add(state.activeEpoch);
          state.activeEpoch = epochKey;
          state.floorSeq = undefined;
          state.lastTimestampMs = undefined;
        } else if (state.activeEpoch === undefined) {
          state.activeEpoch = epochKey;
        }
      } else if (!state.synced || (state.activeEpoch !== undefined && state.activeEpoch !== epochKey)) {
        this.droppedPreSnapshot++;
        return { accepted: false, reason: 'pre_snapshot' };
      }
    } else if (frame.kind === 'price_change' && !state.synced) {
      this.droppedPreSnapshot++;
      return { accepted: false, reason: 'pre_snapshot' };
    }

    if (frame.seq !== undefined && Number.isFinite(frame.seq)) {
      if (state.floorSeq !== undefined && frame.seq < state.floorSeq) {
        this.droppedStaleSeq++;
        return { accepted: false, reason: 'stale_seq' };
      }
      state.floorSeq = frame.seq;
    } else if (frame.timestampMs !== undefined && Number.isFinite(frame.timestampMs)) {
      if (state.lastTimestampMs !== undefined && frame.timestampMs < state.lastTimestampMs) {
        this.droppedStaleSeq++;
        return { accepted: false, reason: 'stale_timestamp' };
      }
      state.lastTimestampMs = frame.timestampMs;
    }

    if (frame.kind === 'book') {
      state.synced = true;
      state.recoveryAttempts = 0;
      this.clearTimer(state);
    }
    return { accepted: true };
  }

  onReconnect(): void {
    if (this.disposed) return;
    for (const [assetId, state] of this.assets.entries()) {
      if (state.activeEpoch !== undefined) {
        state.retiredEpochs.add(state.activeEpoch);
        state.activeEpoch = undefined;
      }
      state.synced = false;
      state.floorSeq = undefined;
      state.lastTimestampMs = undefined;
      state.recoveryAttempts = 0;
      this.clearTimer(state);
      this.armRecoveryTimer(assetId, state);
    }
  }

  reset(): void {
    for (const state of this.assets.values()) this.clearTimer(state);
    this.assets.clear();
    this.droppedPreSnapshot = 0;
    this.droppedStaleSeq = 0;
    this.droppedRetiredEpoch = 0;
    this.recoveryTriggers = 0;
  }

  dispose(): void {
    this.disposed = true;
    for (const state of this.assets.values()) this.clearTimer(state);
    this.assets.clear();
  }

  getHealthSnapshot(): BookIntegrityHealthSnapshot {
    let syncedAssets = 0;
    for (const state of this.assets.values()) if (state.synced) syncedAssets++;
    return {
      trackedAssets: this.assets.size,
      syncedAssets,
      droppedPreSnapshot: this.droppedPreSnapshot,
      droppedStaleSeq: this.droppedStaleSeq,
      droppedRetiredEpoch: this.droppedRetiredEpoch,
      recoveryTriggers: this.recoveryTriggers,
    };
  }

  private armRecoveryTimer(assetId: string, state: AssetBookState): void {
    if (this.disposed || !this.onRecoveryNeeded || this.snapshotTimeoutMs <= 0) return;
    if (state.recoveryAttempts >= this.maxRecoveryRetries) return;
    this.clearTimer(state);
    const delayMs = Math.min(this.snapshotTimeoutMs * 2 ** state.recoveryAttempts, this.maxRecoveryBackoffMs);
    state.recoveryTimer = setTimeout(() => {
      state.recoveryTimer = null;
      if (this.disposed || state.synced || this.assets.get(assetId) !== state) return;
      state.recoveryAttempts++;
      this.recoveryTriggers++;
      this.onRecoveryNeeded?.(assetId, state.recoveryAttempts);
      if (!state.synced && !state.recoveryTimer && this.assets.get(assetId) === state) this.armRecoveryTimer(assetId, state);
    }, delayMs);
    if (typeof state.recoveryTimer.unref === 'function') state.recoveryTimer.unref();
  }

  private clearTimer(state: AssetBookState): void {
    if (!state.recoveryTimer) return;
    clearTimeout(state.recoveryTimer);
    state.recoveryTimer = null;
  }
}
