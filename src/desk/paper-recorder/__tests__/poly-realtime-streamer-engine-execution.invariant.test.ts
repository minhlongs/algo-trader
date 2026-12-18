/**
 * Invariant / property suite for the EXECUTION layer of the PolyKit
 * real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN).
 *
 * StreamerExecution holds the serialized per-conditionId fill dispatcher
 * (`fireEntryFromBot`) and the verified early-exit path
 * (`executeVerifiedEarlyExit`) used by every bot trigger source. Its implicit
 * contracts:
 *   I1      fireEntryFromBot serialization: concurrent same-conditionId calls
 *           never race the gate — the duplicate returns
 *           {entered:false, reason:'entry already in flight'} and the gate is
 *           invoked exactly once
 *   I2      the inFlightEntries lock is released in `finally` even when the
 *           gate throws; the rejection propagates to the caller and the next
 *           call for the same condition reaches the gate again (no deadlock)
 *   I3      sniperEntriesCount / barrierEntriesCount increment ONLY on
 *           entered:true for the matching triggerSource — never on rejection
 *   I4      the openTrades cache is populated from store.get(tradeId) on
 *           entry; a missing row is a null-safe no-op (no crash, no cache entry)
 *   I5      onWatchEvent fires only on entry, with execution.kind === 'ENTRY'
 *   I6      executeVerifiedEarlyExit serialization: concurrent same-trade exits
 *           close the row at most once (inFlightExits + DB status='open' guard)
 *   I7      side→token mapping: a YES trade fetches yesTokenId, a NO trade
 *           noTokenId — exactly one token id, no cross-side leakage
 *   I8      fail-closed on missing/empty book: bestBid null or <= 0 means the
 *           trade is NEVER closed (stays open, closeEarly not called, counters
 *           untouched)
 *   I9      exitPrice = round4(max(0.001, bestBid*(1-feeRate))) is always
 *           finite and inside (0, 1) — the persisted row satisfies the
 *           validateEarlyExit contract
 *   I10     the realized CLV mid carries the documented PM-LIVE-V5TIE ADVERSE
 *           bias (bid <= mid): no valid asks → mid = bestBid; a corrupt ask
 *           (>= 1, impossible on real CLOB ticks) is dropped fail-closed so it
 *           can never inflate mid into a favorable CLV that hides a loss
 *           (D1 regression); a legitimate ask yields (bestBid + bestAsk) / 2
 *   I11     side effects (openTrades.delete, earlyExitsCount++, watch event)
 *           are gated on store.closeEarly returning true — an already-closed
 *           row produces no double-count and no event
 *   I12     a corrupt entry_price = 0 row yields shares = Infinity →
 *           pnl = Infinity → validateEarlyExit THROWS (fail-closed: garbage
 *           economics are never written), the inFlightExits lock is still
 *           released, and the row stays open
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { StreamerExecution } from '../poly-realtime-streamer-engine-execution';
import { attemptLiveOrderbookEntry } from '../poly-realtime-streamer-entry-gate';
import type {
  BatchBooksFetcher,
  BookSnapshot,
  EntryCandidate,
  EntryOutcome,
  TrackedMarket,
} from '../poly-realtime-streamer-types';
import type { PaperTradeRecordInput } from '../sqlite-paper-store-record';
import type { PaperTradeRow } from '../sqlite-paper-store-types';

// Capture log output (the store + core both import the named logger).
vi.mock('../../../shared/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
// The entry gate is the only external surface fireEntryFromBot touches; mock
// it so the dispatcher's lock/counter/cache/event contracts are tested in
// isolation from the 400-LOC gate itself (covered by entry-gate.test.ts).
vi.mock('../poly-realtime-streamer-entry-gate', () => ({
  attemptLiveOrderbookEntry: vi.fn(),
}));

const gate = vi.mocked(attemptLiveOrderbookEntry);

const t0 = Date.UTC(2026, 11, 14, 8, 0, 0);

/** Internal-shape accessor for the protected StreamerExecution fields under test. */
type ExecInternals = {
  inFlightEntries: Set<string>;
  inFlightExits: Set<string>;
  openTrades: Map<string, PaperTradeRow>;
  sniperEntriesCount: number;
  barrierEntriesCount: number;
  earlyExitsCount: number;
  onWatchEvent?: (ev: unknown) => void;
  fireEntryFromBot(candidate: EntryCandidate, now?: number): Promise<EntryOutcome>;
  executeVerifiedEarlyExit(trade: PaperTradeRow, tm: TrackedMarket, reason: string, now: number): Promise<void>;
};

const mkCandidate = (overrides: Partial<EntryCandidate> = {}): EntryCandidate => ({
  conditionId: 'cond-1',
  question: 'Will BTC close above 100k on Dec 31?',
  description: 'Resolves Yes if the official source confirms.',
  endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
  yesTokenId: 'tok-y',
  noTokenId: 'tok-n',
  pYes: 0.55,
  confidence: 0.7,
  strategyArm: 'momentum',
  thesis: 'edge on YES',
  triggerSource: 'ws-fair-sniper',
  ...overrides,
});

const mkEntered = (
  tradeId: string,
  overrides: Partial<Extract<EntryOutcome, { entered: true }>> = {},
): Extract<EntryOutcome, { entered: true }> => ({
  entered: true,
  tradeId,
  mode: 'active',
  side: 'YES',
  sizeUsd: 40,
  effPrice: 0.5,
  netEdge: 0.06,
  slippageBps: 10,
  takerFeeRate: 0.01,
  ...overrides,
});

const mkMarket = (conditionId: string, overrides: Partial<TrackedMarket> = {}): TrackedMarket => ({
  conditionId,
  question: 'Will TEST happen?',
  description: 'Resolves Yes if the official source confirms.',
  endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
  yesTokenId: `tok-${conditionId}-y`,
  noTokenId: `tok-${conditionId}-n`,
  theme: 'us-fiscal',
  volume24hr: 95_000,
  liquidity: 30_000,
  yesBestBid: 0.47,
  yesBestAsk: 0.49,
  noBestBid: 0.51,
  noBestAsk: 0.53,
  lastMid: 0.48,
  lastUpdateAt: t0,
  midHistory: [],
  barrierSpec: null,
  headlines: [],
  ...overrides,
});

describe('StreamerExecution invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-exec-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    gate.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Books fetcher serving a single fixed snapshot (or nothing when undefined). */
  const mkBooksFetcher = (book: BookSnapshot | undefined) =>
    vi.fn(async (ids: string[]): Promise<Map<string, BookSnapshot>> => {
      const m = new Map<string, BookSnapshot>();
      if (book !== undefined) for (const id of ids) m.set(id, book);
      return m;
    });

  const mkExec = (fetcher?: BatchBooksFetcher): { exec: StreamerExecution; s: ExecInternals } => {
    const exec = new StreamerExecution(store, { silentLogs: true, batchBooksFetcher: fetcher });
    return { exec, s: exec as unknown as ExecInternals };
  };

  const recordTrade = (id: string, overrides: Partial<PaperTradeRecordInput> = {}): PaperTradeRow => {
    store.record({
      id,
      marketId: 'cond-1',
      side: 'YES',
      sizeUsd: 40,
      entryPrice: 0.5,
      strategy: 'momentum',
      source: 'qwen',
      confidence: 0.7,
      mode: 'active',
      createdAt: t0,
      ...overrides,
    });
    return store.get(id) as PaperTradeRow;
  };

  // ── I1-I5: fireEntryFromBot dispatcher contracts ──
  describe('fireEntryFromBot', () => {
    it('I1: concurrent same-conditionId calls serialize — gate invoked once, duplicate rejected', async () => {
      const { exec, s } = mkExec();
      let releaseGate: (o: EntryOutcome) => void = () => {};
      const deferred = new Promise<EntryOutcome>((res) => {
        releaseGate = res;
      });
      gate.mockReturnValueOnce(deferred);

      const first = exec.fireEntryFromBot(mkCandidate());
      // The gate is still awaiting the deferred for the first call — the second
      // call must short-circuit WITHOUT touching the gate (no race, no double fill).
      const second = await exec.fireEntryFromBot(mkCandidate());
      expect(second).toEqual({ entered: false, reason: 'entry already in flight' });
      expect(gate).toHaveBeenCalledTimes(1);
      expect(s.inFlightEntries.has('cond-1')).toBe(true);

      releaseGate({ entered: false, reason: 'test-done' });
      await first;
      expect(s.inFlightEntries.size).toBe(0);
    });

    it('I2: gate rejection propagates and releases the lock — next call reaches the gate again', async () => {
      const { exec, s } = mkExec();
      gate.mockRejectedValueOnce(new Error('gate-boom'));
      await expect(exec.fireEntryFromBot(mkCandidate())).rejects.toThrow('gate-boom');
      // finally released the lock — no deadlock on the conditionId.
      expect(s.inFlightEntries.size).toBe(0);

      gate.mockResolvedValueOnce({ entered: false, reason: 'second-attempt' });
      const out = await exec.fireEntryFromBot(mkCandidate());
      expect(out).toEqual({ entered: false, reason: 'second-attempt' });
      expect(gate).toHaveBeenCalledTimes(2);
    });

    it('I3: sniper/barrier counters increment only on entered:true for the matching triggerSource', async () => {
      const { exec, s } = mkExec();
      gate.mockResolvedValueOnce(mkEntered('paper-1'));
      await exec.fireEntryFromBot(mkCandidate({ triggerSource: 'ws-fair-sniper' }));
      expect(s.sniperEntriesCount).toBe(1);
      expect(s.barrierEntriesCount).toBe(0);

      gate.mockResolvedValueOnce(mkEntered('paper-2'));
      await exec.fireEntryFromBot(mkCandidate({ triggerSource: 'ws-barrier-quant' }));
      expect(s.barrierEntriesCount).toBe(1);
      expect(s.sniperEntriesCount).toBe(1);

      // Rejection must NOT increment either counter.
      gate.mockResolvedValueOnce({ entered: false, reason: 'no edge' });
      await exec.fireEntryFromBot(mkCandidate({ triggerSource: 'ws-fair-sniper' }));
      expect(s.sniperEntriesCount).toBe(1);

      // An unrelated trigger source increments neither.
      gate.mockResolvedValueOnce(mkEntered('paper-3'));
      await exec.fireEntryFromBot(mkCandidate({ triggerSource: 'ws-quant-momentum' }));
      expect(s.sniperEntriesCount).toBe(1);
      expect(s.barrierEntriesCount).toBe(1);
    });

    it('I4: openTrades cache is populated from store.get on entry; a missing row is a null-safe no-op', async () => {
      const { exec, s } = mkExec();
      recordTrade('paper-real');
      gate.mockResolvedValueOnce(mkEntered('paper-real'));
      await exec.fireEntryFromBot(mkCandidate());
      expect(s.openTrades.has('paper-real')).toBe(true);

      // store.get returns null for an unrecorded tradeId — no crash, no cache entry.
      gate.mockResolvedValueOnce(mkEntered('paper-missing'));
      await exec.fireEntryFromBot(mkCandidate());
      expect(s.openTrades.has('paper-missing')).toBe(false);
    });

    it('I5: onWatchEvent fires only on entry, with execution.kind === ENTRY', async () => {
      const { exec, s } = mkExec();
      const watch = vi.fn();
      s.onWatchEvent = watch;

      gate.mockResolvedValueOnce({ entered: false, reason: 'no edge' });
      await exec.fireEntryFromBot(mkCandidate());
      expect(watch).not.toHaveBeenCalled();

      gate.mockResolvedValueOnce(mkEntered('paper-x'));
      await exec.fireEntryFromBot(mkCandidate());
      expect(watch).toHaveBeenCalledTimes(1);
      const ev = watch.mock.calls[0]?.[0] as { trigger: string; execution: { kind: string; tradeId: string } };
      expect(ev.trigger).toBe('BOT_EXECUTION');
      expect(ev.execution.kind).toBe('ENTRY');
      expect(ev.execution.tradeId).toBe('paper-x');
    });
  });

  // ── I6-I12: executeVerifiedEarlyExit contracts ──
  describe('executeVerifiedEarlyExit', () => {
    it('I6: concurrent same-trade exits close the row at most once', async () => {
      const trade = recordTrade('trade-1');
      const tm = mkMarket('cond-1');
      const fetcher = mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.42, size: 100 }] });
      const { exec, s } = mkExec(fetcher);
      const closeSpy = vi.spyOn(store, 'closeEarly');

      const first = exec['executeVerifiedEarlyExit'](trade, tm, 'ws-take-profit', t0);
      const second = exec['executeVerifiedEarlyExit'](trade, tm, 'ws-take-profit', t0);
      await Promise.all([first, second]);

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(s.earlyExitsCount).toBe(1);
      expect(s.inFlightExits.size).toBe(0);
      expect(store.get('trade-1')?.status).toBe('closed');
    });

    it('I7: side→token mapping — YES fetches yesTokenId, NO fetches noTokenId (exactly one id)', async () => {
      const tm = mkMarket('cond-7');
      const fetcher = mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [] });
      const { exec } = mkExec(fetcher);

      const yesTrade = recordTrade('trade-yes', { side: 'YES', marketId: 'cond-7' });
      await exec['executeVerifiedEarlyExit'](yesTrade, tm, 'ws-take-profit', t0);
      expect(fetcher).toHaveBeenLastCalledWith([tm.yesTokenId]);

      const noTrade = recordTrade('trade-no', { side: 'NO', marketId: 'cond-7' });
      await exec['executeVerifiedEarlyExit'](noTrade, tm, 'ws-take-profit', t0);
      expect(fetcher).toHaveBeenLastCalledWith([tm.noTokenId]);
    });

    it('I8: fail-closed on missing/empty book — the trade is NEVER closed', async () => {
      const trade = recordTrade('trade-open');
      const tm = mkMarket('cond-1');
      const closeSpy = vi.spyOn(store, 'closeEarly');

      // Empty book (no bids at all) -> bestBid null -> early return.
      const { exec: execEmpty, s: sEmpty } = mkExec(mkBooksFetcher({ bids: [], asks: [] }));
      await execEmpty['executeVerifiedEarlyExit'](trade, tm, 'ws-take-profit', t0);
      expect(closeSpy).not.toHaveBeenCalled();
      expect(sEmpty.earlyExitsCount).toBe(0);
      expect(store.get('trade-open')?.status).toBe('open');

      // Book absent from the fetcher map entirely -> same fail-closed path.
      const { exec: execNoBook, s: sNoBook } = mkExec(mkBooksFetcher(undefined));
      await execNoBook['executeVerifiedEarlyExit'](trade, tm, 'ws-take-profit', t0);
      expect(closeSpy).not.toHaveBeenCalled();
      expect(sNoBook.earlyExitsCount).toBe(0);
      expect(store.get('trade-open')?.status).toBe('open');
    });

    it('I9: persisted exitPrice is finite and inside (0, 1)', async () => {
      recordTrade('trade-9');
      const tm = mkMarket('cond-1');
      const { exec } = mkExec(mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.42, size: 100 }] }));
      await exec['executeVerifiedEarlyExit'](store.get('trade-9') as PaperTradeRow, tm, 'ws-take-profit', t0);

      const row = store.get('trade-9');
      expect(row?.status).toBe('closed');
      expect(row?.exit_price).not.toBeNull();
      const exitPrice = row?.exit_price as number;
      expect(Number.isFinite(exitPrice)).toBe(true);
      expect(exitPrice).toBeGreaterThan(0);
      expect(exitPrice).toBeLessThan(1);
      // exitPrice = round4(max(0.001, bestBid * (1 - feeRate))) <= bestBid for feeRate >= 0.
      expect(exitPrice).toBeLessThanOrEqual(0.4);
    });

    it('I10: realized CLV mid carries the adverse bias — D1 regression: corrupt asks (>= 1) are dropped fail-closed', async () => {
      // (a) No valid asks -> mid falls back to bestBid (adverse: bid <= mid).
      recordTrade('trade-a');
      const tm = mkMarket('cond-1');
      const { exec: execA } = mkExec(mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [] }));
      await execA['executeVerifiedEarlyExit'](store.get('trade-a') as PaperTradeRow, tm, 'ws-take-profit', t0);
      // entry 0.5, mid = bestBid = 0.4 -> clv = round((0.4 - 0.5) * 10000) = -1000 bps (adverse).
      expect(store.get('trade-a')?.clv_bps).toBe(-1000);

      // (b) D1 regression: a corrupt ask of 1.5 (impossible on real CLOB ticks)
      // must be dropped — pre-fix it inflated mid to 0.95 and stamped a
      // FAVORABLE +4500bps CLV that hid the loss (the exact opposite of the
      // documented PM-LIVE-V5TIE adverse-bias intent).
      recordTrade('trade-b');
      const { exec: execB } = mkExec(mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 1.5, size: 100 }] }));
      await execB['executeVerifiedEarlyExit'](store.get('trade-b') as PaperTradeRow, tm, 'ws-take-profit', t0);
      expect(store.get('trade-b')?.clv_bps).toBe(-1000); // bid fallback, NOT +4500

      // (c) A legitimate ask yields the standard mid = (bestBid + bestAsk) / 2.
      recordTrade('trade-c');
      const { exec: execC } = mkExec(mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.44, size: 100 }] }));
      await execC['executeVerifiedEarlyExit'](store.get('trade-c') as PaperTradeRow, tm, 'ws-take-profit', t0);
      // mid = (0.4 + 0.44) / 2 = 0.42 -> clv = round((0.42 - 0.5) * 10000) = -800 bps.
      expect(store.get('trade-c')?.clv_bps).toBe(-800);

      // (d) Boundary pin (review MEDIUM-1): the filter is STRICTLY `p < 1`.
      // A legitimate max-tick ask 0.999 is KEPT (mid = (0.4 + 0.999)/2 = 0.6995
      // -> clv = +1995 bps), while an ask of exactly 1.0 — impossible on real
      // CLOB ticks — is DROPPED (mid falls back to bestBid 0.4 -> clv = -1000).
      // A future refactor to `p <= 1` would silently pass (b) but fail here.
      recordTrade('trade-d');
      const { exec: execD } = mkExec(mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.999, size: 100 }] }));
      await execD['executeVerifiedEarlyExit'](store.get('trade-d') as PaperTradeRow, tm, 'ws-take-profit', t0);
      expect(store.get('trade-d')?.clv_bps).toBe(1995);

      recordTrade('trade-e');
      const { exec: execE } = mkExec(mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 1.0, size: 100 }] }));
      await execE['executeVerifiedEarlyExit'](store.get('trade-e') as PaperTradeRow, tm, 'ws-take-profit', t0);
      expect(store.get('trade-e')?.clv_bps).toBe(-1000);
    });

    it('I11: an already-closed row produces no double-count, no cache delete, no watch event', async () => {
      const trade = recordTrade('trade-11');
      const tm = mkMarket('cond-1');
      const { exec, s } = mkExec(mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.42, size: 100 }] }));
      const watch = vi.fn();
      s.onWatchEvent = watch;
      s.openTrades.set('trade-11', trade);

      // Close the row out-of-band first (e.g. via markResolved) so closeEarly's
      // WHERE status='open' guard returns false.
      store.markResolved('trade-11', {
        exitPrice: 0.99,
        pnl: 19.2,
        resolvedAt: t0,
        resolutionSource: 'clob-resolved',
        outcome: 'YES',
      });

      await exec['executeVerifiedEarlyExit'](store.get('trade-11') as PaperTradeRow, tm, 'ws-take-profit', t0);
      expect(s.earlyExitsCount).toBe(0);
      expect(s.openTrades.has('trade-11')).toBe(true); // not deleted — closeEarly returned false
      expect(watch).not.toHaveBeenCalled();
      expect(s.inFlightExits.size).toBe(0);
    });

    it('I12: corrupt entry_price=0 throws fail-closed (never writes garbage), releases the lock, row stays open', async () => {
      const trade = recordTrade('trade-12');
      const tm = mkMarket('cond-1');
      const { exec, s } = mkExec(mkBooksFetcher({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.42, size: 100 }] }));

      // Corrupt the row directly (test-local tmp DB): shares = 40 / 0 = Infinity
      // -> pnl = Infinity -> validateEarlyExit must THROW rather than bind garbage.
      store.getDb()
        .prepare('UPDATE paper_trades_v3 SET entry_price = 0 WHERE id = ?')
        .run('trade-12');

      await expect(
        exec['executeVerifiedEarlyExit'](store.get('trade-12') as PaperTradeRow, tm, 'ws-take-profit', t0),
      ).rejects.toThrow(/Invalid early-exit pnl/);

      // Fail-closed: the row was NOT closed with garbage economics...
      expect(store.get('trade-12')?.status).toBe('open');
      expect(s.earlyExitsCount).toBe(0);
      // ...and the lock was released (finally), so a repaired row can retry.
      expect(s.inFlightExits.size).toBe(0);
    });

    it('skips ws-take-profit on overreaction-fade when L2 bid depth within 2c is thinner than exit notional, and executes when deep', async () => {
      const trade = recordTrade('trade-fade-tp', {
        strategy: 'overreaction-fade',
        entryPrice: 0.4,
        sizeUsd: 20, // 50 shares -> exit notional at 0.80 bid = $40
      });
      const tm = mkMarket('cond-1');

      // Thin book: $0.80 x 5 = $4 (plus a deep stale bid at $0.50 outside the 2c band) -> must skip
      const thinFetcher = mkBooksFetcher({
        bids: [
          { price: 0.8, size: 5 },
          { price: 0.5, size: 500 },
        ],
        asks: [{ price: 0.82, size: 100 }],
      });
      const { exec: thinExec, s: thinState } = mkExec(thinFetcher);
      await thinExec['executeVerifiedEarlyExit'](trade, tm, 'ws-take-profit', t0);
      expect(store.get('trade-fade-tp')?.status).toBe('open');
      expect(thinState.earlyExitsCount).toBe(0);

      // Sufficient L2 depth within 2c of bestBid ($0.80 x 30 + $0.78 x 30 = $47.40 >= $40) -> executes
      const deepFetcher = mkBooksFetcher({
        bids: [
          { price: 0.8, size: 30 },
          { price: 0.78, size: 30 },
        ],
        asks: [{ price: 0.82, size: 100 }],
      });
      const { exec: deepExec, s: deepState } = mkExec(deepFetcher);
      await deepExec['executeVerifiedEarlyExit'](trade, tm, 'ws-take-profit', t0);
      expect(store.get('trade-fade-tp')?.status).toBe('closed');
      expect(deepState.earlyExitsCount).toBe(1);
    });
  });
});