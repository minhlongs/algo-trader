import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PolyBookIntegrityGate } from '../poly-book-integrity';
import { OrderBookStream } from '../orderbook-stream';
import { parseWsMessage } from '../orderbook-stream-parse';

describe('PolyBookIntegrityGate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops price_change deltas until an authoritative book snapshot is accepted', () => {
    const gate = new PolyBookIntegrityGate();
    gate.subscribe('asset-1');

    const preDelta = gate.evaluate({ assetId: 'asset-1', kind: 'price_change', timestampMs: 1000 });
    expect(preDelta).toEqual({ accepted: false, reason: 'pre_snapshot' });

    const snap = gate.evaluate({ assetId: 'asset-1', kind: 'book', timestampMs: 1001 });
    expect(snap).toEqual({ accepted: true });

    const postDelta = gate.evaluate({ assetId: 'asset-1', kind: 'price_change', timestampMs: 1002 });
    expect(postDelta).toEqual({ accepted: true });

    expect(gate.getHealthSnapshot()).toEqual({
      trackedAssets: 1,
      syncedAssets: 1,
      droppedPreSnapshot: 1,
      droppedStaleSeq: 0,
      droppedRetiredEpoch: 0,
      recoveryTriggers: 0,
    });
    gate.dispose();
  });

  it('enforces epoch and sequence monotonicity and drops retired epochs', () => {
    const gate = new PolyBookIntegrityGate();
    gate.subscribe('asset-1');

    expect(gate.evaluate({ assetId: 'asset-1', kind: 'book', publisherEpoch: 'e1', seq: 10 })).toEqual({ accepted: true });
    expect(gate.evaluate({ assetId: 'asset-1', kind: 'price_change', publisherEpoch: 'e1', seq: 10 })).toEqual({ accepted: true });
    expect(gate.evaluate({ assetId: 'asset-1', kind: 'price_change', publisherEpoch: 'e1', seq: 11 })).toEqual({ accepted: true });
    expect(gate.evaluate({ assetId: 'asset-1', kind: 'price_change', publisherEpoch: 'e1', seq: 10 })).toEqual({
      accepted: false,
      reason: 'stale_seq',
    });

    // Reconnect retires epoch e1 and requires a new snapshot
    gate.onReconnect();
    expect(gate.evaluate({ assetId: 'asset-1', kind: 'book', publisherEpoch: 'e1', seq: 12 })).toEqual({
      accepted: false,
      reason: 'retired_epoch',
    });
    expect(gate.evaluate({ assetId: 'asset-1', kind: 'price_change', publisherEpoch: 'e2', seq: 1 })).toEqual({
      accepted: false,
      reason: 'pre_snapshot',
    });
    expect(gate.evaluate({ assetId: 'asset-1', kind: 'book', publisherEpoch: 'e2', seq: 1 })).toEqual({ accepted: true });
    expect(gate.evaluate({ assetId: 'asset-1', kind: 'price_change', publisherEpoch: 'e2', seq: 2 })).toEqual({ accepted: true });

    const health = gate.getHealthSnapshot();
    expect(health.droppedStaleSeq).toBe(1);
    expect(health.droppedRetiredEpoch).toBe(1);
    expect(health.droppedPreSnapshot).toBe(1);
    gate.dispose();
  });

  it('falls back to monotonic timestampMs when epoch and seq are omitted', () => {
    const gate = new PolyBookIntegrityGate();
    gate.subscribe('asset-unpos');

    expect(gate.evaluate({ assetId: 'asset-unpos', kind: 'book', timestampMs: 2000 })).toEqual({ accepted: true });
    expect(gate.evaluate({ assetId: 'asset-unpos', kind: 'price_change', timestampMs: 1999 })).toEqual({
      accepted: false,
      reason: 'stale_timestamp',
    });
    expect(gate.evaluate({ assetId: 'asset-unpos', kind: 'price_change', timestampMs: 2000 })).toEqual({ accepted: true });
    expect(gate.evaluate({ assetId: 'asset-unpos', kind: 'price_change', timestampMs: 2050 })).toEqual({ accepted: true });
    expect(gate.getHealthSnapshot().droppedStaleSeq).toBe(1);
    gate.dispose();
  });

  it('arms snapshot-deadline recovery with exponential backoff and cleans up timers', () => {
    const recoveries: Array<{ assetId: string; attempt: number }> = [];
    const gate = new PolyBookIntegrityGate({
      snapshotTimeoutMs: 1000,
      maxRecoveryRetries: 3,
      maxRecoveryBackoffMs: 3000,
      onRecoveryNeeded: (assetId, attempt) => recoveries.push({ assetId, attempt }),
    });

    gate.subscribe('asset-slow');
    vi.advanceTimersByTime(1000);
    expect(recoveries).toEqual([{ assetId: 'asset-slow', attempt: 1 }]);

    // Exponential backoff: next attempt at 2000ms
    vi.advanceTimersByTime(1999);
    expect(recoveries).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(recoveries).toEqual([
      { assetId: 'asset-slow', attempt: 1 },
      { assetId: 'asset-slow', attempt: 2 },
    ]);

    // Capped backoff: next attempt at min(4000, 3000) = 3000ms
    vi.advanceTimersByTime(3000);
    expect(recoveries).toHaveLength(3);

    // Max retries reached — no further triggers
    vi.advanceTimersByTime(10_000);
    expect(recoveries).toHaveLength(3);
    expect(gate.getHealthSnapshot().recoveryTriggers).toBe(3);

    // Unsubscribe and dispose clean up pending timers without firing
    gate.subscribe('asset-unsub');
    gate.unsubscribe('asset-unsub');
    gate.subscribe('asset-dispose');
    gate.dispose();
    vi.advanceTimersByTime(10_000);
    expect(recoveries).toHaveLength(3);
  });

  it('gates pre-snapshot deltas when wired into OrderBookStream', () => {
    const stream = new OrderBookStream();
    const updates: Array<{ tokenId: string; bestBid: number; bestAsk: number }> = [];
    stream.on('update', (u) => updates.push(u));
    stream.subscribe('tok-1');

    // Pre-snapshot price_change is dropped
    stream.onMessage(JSON.stringify({
      event_type: 'price_change',
      asset_id: 'tok-1',
      bids: [{ price: '0.45', size: '10' }],
      asks: [{ price: '0.47', size: '10' }],
      timestamp: 1000,
    }));
    expect(updates).toHaveLength(0);

    // Authoritative book snapshot unlocks stream
    stream.onMessage(JSON.stringify({
      event_type: 'book',
      asset_id: 'tok-1',
      bids: [{ price: '0.46', size: '10' }],
      asks: [{ price: '0.48', size: '10' }],
      timestamp: 1001,
    }));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({ tokenId: 'tok-1', bestBid: 0.46, bestAsk: 0.48 });

    // Subsequent price_change passes
    stream.onMessage(JSON.stringify({
      event_type: 'price_change',
      asset_id: 'tok-1',
      bids: [{ price: '0.47', size: '10' }],
      asks: [{ price: '0.49', size: '10' }],
      timestamp: 1002,
    }));
    expect(updates).toHaveLength(2);
    expect(stream.getIntegrityHealth().droppedPreSnapshot).toBe(1);
    stream.disconnect();
  });

  it('does not double-arm or leak timers when onRecoveryNeeded re-enters onReconnect() or unsubscribe()+subscribe()', () => {
    let reconnectCalls = 0;
    const gateReconnect = new PolyBookIntegrityGate({
      snapshotTimeoutMs: 1000,
      maxRecoveryRetries: 3,
      onRecoveryNeeded: () => {
        reconnectCalls++;
        if (reconnectCalls === 1) gateReconnect.onReconnect();
      },
    });

    gateReconnect.subscribe('asset-reenter-1');
    vi.advanceTimersByTime(1000);
    expect(reconnectCalls).toBe(1);

    // onReconnect() reset attempts to 0 and armed a single fresh 1000ms timer
    vi.advanceTimersByTime(1000);
    expect(reconnectCalls).toBe(2);
    gateReconnect.dispose();

    let resubCalls = 0;
    const gateResub = new PolyBookIntegrityGate({
      snapshotTimeoutMs: 1000,
      maxRecoveryRetries: 3,
      onRecoveryNeeded: (assetId) => {
        resubCalls++;
        if (resubCalls === 1) {
          gateResub.unsubscribe(assetId);
          gateResub.subscribe(assetId);
        }
      },
    });

    gateResub.subscribe('asset-reenter-2');
    vi.advanceTimersByTime(1000);
    expect(resubCalls).toBe(1);

    // Only the new subscription's timer should fire at 1000ms (no orphaned old timer)
    vi.advanceTimersByTime(1000);
    expect(resubCalls).toBe(2);
    gateResub.dispose();
  });

  it('does not coerce empty-string timestamps to 0 in parseWsMessage()', () => {
    const events = parseWsMessage(JSON.stringify({
      event_type: 'book',
      asset_id: 'tok-empty-ts',
      bids: [{ price: '0.50', size: '5' }],
      asks: [{ price: '0.52', size: '5' }],
      timestamp: '',
    }));
    expect(events).toHaveLength(1);
    expect(events[0].timestampMs).toBeUndefined();
  });
});
