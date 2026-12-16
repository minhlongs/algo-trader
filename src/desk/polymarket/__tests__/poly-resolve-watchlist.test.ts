import { describe, expect, it, vi } from 'vitest';
import { PolyResolveWatchlist, type ResolutionPayload } from '../poly-resolve-watchlist';
import { PolymarketSettlementListener } from '../polymarket-settlement-listener';

describe('PolyResolveWatchlist', () => {
  it('skips non-expired conditions and polls only expired ones', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000, maxBackoffMs: 8_000 });
    watchlist.watch('cond-future', 20_000);
    watchlist.watch('cond-due', 10_000);

    expect(watchlist.selectDue(5_000)).toEqual([]);
    expect(watchlist.selectDue(10_000).map((c) => c.conditionId)).toEqual(['cond-due']);

    const fetcher = vi.fn(async (conditionId: string): Promise<ResolutionPayload | null> => ({
      conditionId,
      winningOutcome: 'YES',
      winningTokenId: 'tok-yes-1',
      payout: 1,
      resolvedAtMs: 10_000,
    }));
    const onResolved = vi.fn();

    const res = await watchlist.pollDue(10_000, fetcher, onResolved);
    expect(res.polled).toBe(1);
    expect(res.resolved).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith('cond-due');
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(watchlist.isResolved('cond-due')).toBe(true);
    expect(watchlist.getWatched().map((w) => w.conditionId)).toEqual(['cond-future']);
  });

  it('applies per-condition exponential backoff on fetcher error or unresolved response', async () => {
    const watchlist = new PolyResolveWatchlist({
      baseBackoffMs: 1_000,
      maxBackoffMs: 4_000,
      maxAttempts: 5,
    });
    watchlist.watch('cond-err', 1_000);
    watchlist.watch('cond-ok', 1_000);

    let errCalls = 0;
    const fetcher = vi.fn(async (cid: string): Promise<ResolutionPayload | null> => {
      if (cid === 'cond-err') {
        errCalls += 1;
        throw new Error('upstream timeout');
      }
      return {
        conditionId: cid,
        winningOutcome: 'NO',
        winningTokenId: 'tok-no',
        payout: 1,
      };
    });
    const onResolved = vi.fn();

    // Attempt 1 at t=1000: cond-err fails -> backoff 1000ms (nextPollAtMs=2000)
    const r1 = await watchlist.pollDue(1_000, fetcher, onResolved);
    expect(r1.failed).toEqual(['cond-err']);
    expect(r1.resolved.map((p) => p.conditionId)).toEqual(['cond-ok']);

    // At t=1500: cond-err still in backoff
    expect(watchlist.selectDue(1_500)).toEqual([]);

    // Attempt 2 at t=2000: cond-err fails -> backoff 2000ms (nextPollAtMs=4000)
    const r2 = await watchlist.pollDue(2_000, fetcher, onResolved);
    expect(r2.failed).toEqual(['cond-err']);
    expect(watchlist.selectDue(3_999)).toEqual([]);
    expect(watchlist.selectDue(4_000).map((c) => c.conditionId)).toEqual(['cond-err']);

    // Attempt 3 at t=4000: cond-err fails -> backoff 4000ms (capped at maxBackoffMs=4000 -> nextPollAtMs=8000)
    await watchlist.pollDue(4_000, fetcher, onResolved);
    expect(watchlist.selectDue(7_999)).toEqual([]);
    expect(watchlist.selectDue(8_000).map((c) => c.conditionId)).toEqual(['cond-err']);
    expect(errCalls).toBe(3);
  });

  it('rejects malformed resolution payloads strictly without invoking onResolved', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000 });
    watchlist.watch('cond-bad', 1_000);

    const onResolved = vi.fn();
    const invalidPayloads: unknown[] = [
      { conditionId: 'wrong-id', winningOutcome: 'YES', winningTokenId: 't1', payout: 1 },
      { conditionId: 'cond-bad', winningOutcome: '', winningTokenId: 't1', payout: 1 },
      { conditionId: 'cond-bad', winningOutcome: 'YES', winningTokenId: '', payout: 1 },
      { conditionId: 'cond-bad', winningOutcome: 'YES', winningTokenId: 't1', payout: Number.NaN },
      { conditionId: 'cond-bad', winningOutcome: 'YES', winningTokenId: 't1', payout: -1 },
    ];

    let now = 1_000;
    for (const bad of invalidPayloads) {
      const res = await watchlist.pollDue(
        now,
        async () => bad as ResolutionPayload,
        onResolved,
      );
      expect(res.failed).toEqual(['cond-bad']);
      expect(res.resolved).toHaveLength(0);
      now += 600_000; // jump past backoff
    }

    expect(onResolved).not.toHaveBeenCalled();
    expect(watchlist.isResolved('cond-bad')).toBe(false);
  });

  it('guarantees zero double-settlement even if re-watched or polled again', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000 });
    watchlist.watch('cond-once', 1_000);

    const onResolved = vi.fn();
    const fetcher = vi.fn(async (cid: string): Promise<ResolutionPayload> => ({
      conditionId: cid,
      winningOutcome: 'YES',
      winningTokenId: 'tok-yes',
      payout: 1,
    }));

    await watchlist.pollDue(1_000, fetcher, onResolved);
    // Attempting to re-watch an already-resolved condition is a no-op
    watchlist.watch('cond-once', 1_000);
    const second = await watchlist.pollDue(2_000, fetcher, onResolved);

    expect(second.polled).toBe(0);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('integrates with PolymarketSettlementListener.pollDueResolutions', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000 });
    watchlist.watch('cond-settle', 5_000);

    const listener = new PolymarketSettlementListener({ resolveWatchlist: watchlist });
    listener.trackPosition({
      positionId: 'pos-1',
      conditionId: 'cond-settle',
      tokenId: 'tok-yes',
      outcomeIndex: 0,
      entryPrice: 0.4,
      size: 100,
    });

    const realizedEvents: number[] = [];
    listener.on('payout_realized', (s) => {
      realizedEvents.push(s.realizedPnlUsd);
    });

    const result = await listener.pollDueResolutions(5_000, async (cid) => ({
      conditionId: cid,
      winningOutcome: 'YES',
      winningTokenId: 'tok-yes',
      payout: 1,
      resolvedAtMs: 5_000,
    }));

    expect(result.resolved).toHaveLength(1);
    expect(realizedEvents).toEqual([60]);
    expect(listener.getTrackedPositions()).toHaveLength(0);
    expect(watchlist.isResolved('cond-settle')).toBe(true);
  });
});
