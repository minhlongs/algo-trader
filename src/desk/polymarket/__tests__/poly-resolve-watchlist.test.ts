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

  it('prevents duplicate onResolved when overlapping pollDue calls run concurrently', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000 });
    watchlist.watch('cond-race', 1_000);

    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const fetcher = vi.fn(async (cid: string): Promise<ResolutionPayload> => {
      await gate;
      return { conditionId: cid, winningOutcome: 'YES', winningTokenId: 'tok-yes', payout: 1 };
    });
    const onResolved = vi.fn();

    const p1 = watchlist.pollDue(1_000, fetcher, onResolved);
    const p2 = watchlist.pollDue(1_000, fetcher, onResolved);
    releaseFetch();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(r1.polled + r2.polled).toBe(1);
    expect(r1.resolved.length + r2.resolved.length).toBe(1);
  });

  it('skips onResolved if markResolved is called mid-fetch', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000 });
    watchlist.watch('cond-mid', 1_000);

    const onResolved = vi.fn();
    const res = await watchlist.pollDue(
      1_000,
      async (cid) => {
        watchlist.markResolved(cid);
        return { conditionId: cid, winningOutcome: 'YES', winningTokenId: 'tok-yes', payout: 1 };
      },
      onResolved,
    );

    expect(res.polled).toBe(1);
    expect(res.resolved).toHaveLength(0);
    expect(onResolved).not.toHaveBeenCalled();
  });

  it('stops selecting condition after maxAttempts error limit is reached', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 100, maxBackoffMs: 100, maxAttempts: 2 });
    watchlist.watch('cond-max', 1_000);

    const onResolved = vi.fn();
    await watchlist.pollDue(1_000, async () => { throw new Error('rpc down'); }, onResolved);
    await watchlist.pollDue(1_100, async () => { throw new Error('rpc down'); }, onResolved);

    expect(watchlist.selectDue(10_000)).toEqual([]);
    const finalRes = await watchlist.pollDue(10_000, async () => null, onResolved);
    expect(finalRes.polled).toBe(0);
  });

  it('keeps polling null pending oracle responses for 24h without exhausting maxAttempts', async () => {
    const watchlist = new PolyResolveWatchlist({
      baseBackoffMs: 60_000,
      maxBackoffMs: 3_600_000,
      maxAttempts: 3,
      maxPendingMs: 72 * 3_600_000,
    });
    const expMs = 1_000;
    watchlist.watch('cond-uma', expMs);

    const onResolved = vi.fn();
    for (let hour = 0; hour < 24; hour++) {
      const res = await watchlist.pollDue(expMs + hour * 3_600_000, async () => null, onResolved);
      expect(res.pending).toEqual(['cond-uma']);
    }

    const finalRes = await watchlist.pollDue(
      expMs + 24 * 3_600_000,
      async (cid) => ({ conditionId: cid, winningOutcome: 'YES', winningTokenId: 'tok-yes', payout: 1 }),
      onResolved,
    );
    expect(finalRes.resolved).toHaveLength(1);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(watchlist.isResolved('cond-uma')).toBe(true);
  });

  it('retries cleanly when onResolved throws without aborting other due conditions', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000, maxBackoffMs: 4_000 });
    watchlist.watch('cond-fail-cb', 1_000);
    watchlist.watch('cond-ok-cb', 1_000);

    let failOnce = true;
    const resolvedIds: string[] = [];
    const fetcher = async (cid: string): Promise<ResolutionPayload> => ({
      conditionId: cid,
      winningOutcome: 'YES',
      winningTokenId: `tok-${cid}`,
      payout: 1,
    });
    const onResolved = async (payload: ResolutionPayload) => {
      if (payload.conditionId === 'cond-fail-cb' && failOnce) {
        failOnce = false;
        throw new Error('transient downstream error');
      }
      resolvedIds.push(payload.conditionId);
    };

    const r1 = await watchlist.pollDue(1_000, fetcher, onResolved);
    expect(r1.failed).toEqual(['cond-fail-cb']);
    expect(r1.resolved.map((p) => p.conditionId)).toEqual(['cond-ok-cb']);
    expect(watchlist.isResolved('cond-fail-cb')).toBe(false);
    expect(watchlist.isResolved('cond-ok-cb')).toBe(true);

    const r2 = await watchlist.pollDue(2_000, fetcher, onResolved);
    expect(r2.resolved.map((p) => p.conditionId)).toEqual(['cond-fail-cb']);
    expect(watchlist.isResolved('cond-fail-cb')).toBe(true);
    expect(resolvedIds).toEqual(['cond-ok-cb', 'cond-fail-cb']);
  });

  it('settles non-YES/NO markets by winningTokenId so losing Up position is never falsely marked winner', async () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000 });
    watchlist.watch('cond-updown', 5_000);

    const listener = new PolymarketSettlementListener({ resolveWatchlist: watchlist });
    listener.trackPosition({
      positionId: 'pos-up',
      conditionId: 'cond-updown',
      tokenId: 'tok-up',
      outcomeIndex: 0,
      entryPrice: 0.55,
      size: 100,
    });

    const settled: Array<{ won: boolean; payoutUsd: number; realizedPnlUsd: number }> = [];
    listener.on('payout_realized', (s) => {
      settled.push({ won: s.won, payoutUsd: s.payoutUsd, realizedPnlUsd: s.realizedPnlUsd });
    });

    await listener.pollDueResolutions(5_000, async (cid) => ({
      conditionId: cid,
      winningOutcome: 'Down',
      winningTokenId: 'tok-down',
      payout: 1,
      resolvedAtMs: 5_000,
    }));

    expect(settled).toHaveLength(1);
    expect(settled[0]?.won).toBe(false);
    expect(settled[0]?.payoutUsd).toBe(0);
    expect(settled[0]?.realizedPnlUsd).toBeCloseTo(-55, 9);
  });

  it('makes handleMarketResolved idempotent on repeated calls', () => {
    const watchlist = new PolyResolveWatchlist({ baseBackoffMs: 1_000 });
    watchlist.watch('cond-idem', 1_000);

    const listener = new PolymarketSettlementListener({ resolveWatchlist: watchlist });
    listener.trackPosition({
      positionId: 'pos-idem',
      conditionId: 'cond-idem',
      tokenId: 'tok-no',
      outcomeIndex: 1,
      entryPrice: 0.3,
      size: 50,
    });

    const resolvedEvents: string[] = [];
    listener.on('market_resolved', (e) => resolvedEvents.push(e.conditionId));

    const event = {
      conditionId: 'cond-idem',
      winningOutcomeIndex: 1,
      winningTokenId: 'tok-no',
      payoutNumerators: [0, 1],
      payoutDenominator: 1,
      timestamp: 1_000,
    };

    const first = listener.handleMarketResolved(event);
    const second = listener.handleMarketResolved(event);

    expect(first).toHaveLength(1);
    expect(second).toEqual([]);
    expect(resolvedEvents).toEqual(['cond-idem']);
    expect(watchlist.isResolved('cond-idem')).toBe(true);
  });
});
