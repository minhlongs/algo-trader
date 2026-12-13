/**
 * Invariant / property suite for the Qwen 4 brain layer of the PolyKit
 * real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN).
 *
 * The brain consumes two externally-sourced numeric surfaces that are NOT
 * validated at the source:
 *   (a) the live CLOB inspection report (`report.yes/no.bestBid|bestAsk`), and
 *   (b) the tracked-market `lastMid`.
 * Neither `round4` nor the `??` operator guards against NaN/Infinity, so an
 * unsanitized value leaks into the persisted `fairValues.calibrated_mid`
 * (REAL NOT NULL) and — critically — into the thesis-broken re-audit
 * comparison, where `pWin < NaN` is always false and the early-exit silently
 * never fires (fail-OPEN on a bleeding position).
 *
 * These tests lock the fail-closed sanitizers (finiteOr / finiteOrNull, mirroring
 * poly-quant-mentor-explainer.ts) and the already-fail-closed verdict parser:
 *   I1-I6   parseBrainVerdict bounds (probability (0.01,0.99), confidence [0,1])
 *   I7      calibrated_mid stays finite when the live book carries NaN
 *   I8      calibrated_mid stays finite when lastMid is NaN (fallback prior)
 *   I9      thesis-broken re-audit exit fires on a valid adverse liveBid
 *   I10     thesis-broken re-audit exit is SKIPPED (fail-closed) on NaN liveBid
 *   I11     calibration-hold positions are exempt from the re-audit exit
 *   I12     isolates the NaN-liveBid skip (valid YES book + NO-side trade)
 *   I13     calibrated_mid stays finite when the book carries +Infinity
 *   I14     thesis-broken re-audit exit is SKIPPED on +Infinity liveBid
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer-engine';
import { parseBrainVerdict } from '../poly-realtime-streamer-engine-parse';
import type { TrackedMarket } from '../poly-realtime-streamer-types';
import type { PaperTradeRow } from '../sqlite-paper-store-types';

// ── Mocked external surfaces ────────────────────────────────────────────────
// The brain calls inspectMarketLive (live CLOB report) and fetchMarketNewsHeadlines.
// Both are module-level singletons, so we mock the modules and drive the returned
// fixture through a mutable holder set per-test.
const inspectState: { report: unknown } = { report: null };
vi.mock('../poly-desk-inspector', () => ({
  inspectMarketLive: vi.fn(async () => inspectState.report),
}));
vi.mock('../qwen-batch-runner', () => ({
  fetchMarketNewsHeadlines: vi.fn(async () => []),
}));

const t0 = Date.UTC(2026, 11, 14, 8, 0, 0);

const mkMarket = (conditionId: string, overrides: Partial<TrackedMarket> = {}): TrackedMarket => ({
  conditionId,
  question: `Will ${conditionId} happen?`,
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

/** Minimal live inspection report; only the fields the brain reads are present. */
const mkReport = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  theme: 'us-fiscal',
  endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
  hoursToExpiry: 24,
  question: 'Will TEST happen?',
  description: 'Resolves Yes if the official source confirms.',
  yes: {
    bestBid: 0.47,
    bestAsk: 0.49,
    vwapPrice: 0.48,
    effectiveCostWithFee: 0.49,
    slippageBps: 10,
  },
  no: {
    bestBid: 0.51,
    bestAsk: 0.53,
    vwapPrice: 0.52,
    effectiveCostWithFee: 0.53,
    slippageBps: 10,
  },
  uma: { riskLevel: 'LOW', flags: [] },
  ...overrides,
});

/** Open-trade row factory for the re-audit tests. */
const mkOpenTrade = (overrides: Partial<PaperTradeRow> = {}): PaperTradeRow =>
  ({
    id: 'trade-1',
    market_id: 'cond-1',
    condition_id: 'cond-1',
    side: 'YES',
    strategy: 'momentum',
    size_usd: 40,
    entry_price: 0.5,
    ...overrides,
  }) as unknown as PaperTradeRow;

describe('StreamerBrain invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-brain-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    inspectState.report = mkReport();
    // LLM JSON endpoint stub: returns a valid verdict by default.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  probability: 0.55,
                  confidence: 0.7,
                  strategyArm: 'catalyst-news-lag',
                  reasoning: 'test',
                }),
              },
            },
          ],
        }),
      })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Build a streamer, seed a market + brain task, stub the entry/exit paths. */
  const setup = (tm: TrackedMarket, taskReason = 'tick') => {
    const streamer = new PolyRealtimeStreamer(store, { silentLogs: true, disableNews: true });
    const s = streamer as unknown as {
      marketsByCondition: Map<string, TrackedMarket>;
      brainQueue: Array<{ conditionId: string; priority: number; reason: string; queuedAt: number; tradeId?: string }>;
      openTrades: Map<string, PaperTradeRow>;
      stopped: boolean;
      fireEntryFromBot: ReturnType<typeof vi.fn>;
      executeVerifiedEarlyExit: ReturnType<typeof vi.fn>;
    };
    s.marketsByCondition.set(tm.conditionId, tm);
    s.brainQueue.push({ conditionId: tm.conditionId, priority: 1, reason: taskReason, queuedAt: t0 });
    s.fireEntryFromBot = vi.fn(async () => ({ status: 'skipped' })) as unknown as ReturnType<typeof vi.fn>;
    s.executeVerifiedEarlyExit = vi.fn(async () => undefined) as unknown as ReturnType<typeof vi.fn>;
    return { streamer, s };
  };

  /**
   * Run exactly one brain-loop iteration, then stop. The loop checks `stopped`
   * at the top of each iteration; with all external surfaces mocked the first
   * iteration completes in milliseconds and then sleeps 250ms. Setting `stopped`
   * immediately after start lets the loop finish iteration #1 and exit at the
   * next condition check. A watchdog forces the stop so a hung iteration can
   * never wedge the suite.
   */
  const runOneIteration = async (streamer: PolyRealtimeStreamer, s: { stopped: boolean }) => {
    const loop = streamer['runQwenBrainLoop']();
    s.stopped = true;
    const watchdog = setTimeout(() => {
      s.stopped = true;
    }, 2_000);
    let raceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        loop,
        new Promise((_, reject) => {
          raceTimer = setTimeout(() => reject(new Error('brain loop did not exit')), 3_000);
        }),
      ]);
    } finally {
      clearTimeout(watchdog);
      if (raceTimer !== undefined) clearTimeout(raceTimer);
    }
  };

  // ── I1-I6: parseBrainVerdict bounds (already fail-closed; lock the contract) ──
  describe('parseBrainVerdict bounds', () => {
    it('I1: accepts a valid verdict and normalizes the arm to lower-case', () => {
      const v = parseBrainVerdict(
        '{"probability":0.55,"confidence":0.7,"strategyArm":"Catalyst-News-Lag","reasoning":"x"}',
      );
      expect(v).not.toBeNull();
      expect(v!.probability).toBe(0.55);
      expect(v!.confidence).toBe(0.7);
      expect(v!.strategyArm).toBe('catalyst-news-lag');
    });

    it('I2: rejects NaN / Infinity / non-numeric probability', () => {
      expect(parseBrainVerdict('{"probability":NaN,"confidence":0.5}')).toBeNull();
      expect(parseBrainVerdict('{"probability":Infinity,"confidence":0.5}')).toBeNull();
      expect(parseBrainVerdict('{"probability":"abc","confidence":0.5}')).toBeNull();
      expect(parseBrainVerdict('{"confidence":0.5}')).toBeNull(); // missing probability
    });

    it('I3: rejects probability outside the open interval (0.01, 0.99)', () => {
      expect(parseBrainVerdict('{"probability":0.01,"confidence":0.5}')).toBeNull();
      expect(parseBrainVerdict('{"probability":0.99,"confidence":0.5}')).toBeNull();
      expect(parseBrainVerdict('{"probability":0,"confidence":0.5}')).toBeNull();
      expect(parseBrainVerdict('{"probability":1,"confidence":0.5}')).toBeNull();
      expect(parseBrainVerdict('{"probability":1.5,"confidence":0.5}')).toBeNull();
    });

    it('I4: rejects confidence outside [0,1] and non-finite confidence', () => {
      expect(parseBrainVerdict('{"probability":0.5,"confidence":-0.1}')).toBeNull();
      expect(parseBrainVerdict('{"probability":0.5,"confidence":1.1}')).toBeNull();
      expect(parseBrainVerdict('{"probability":0.5,"confidence":NaN}')).toBeNull();
      expect(parseBrainVerdict('{"probability":0.5,"confidence":Infinity}')).toBeNull();
    });

    it('I5: falls back to catalyst-news-lag for an unknown strategy arm', () => {
      const v = parseBrainVerdict('{"probability":0.5,"confidence":0.5,"strategyArm":"not-an-arm"}');
      expect(v!.strategyArm).toBe('catalyst-news-lag');
    });

    it('I6: rejects malformed / brace-less / empty input', () => {
      expect(parseBrainVerdict('')).toBeNull();
      expect(parseBrainVerdict('no json here')).toBeNull();
      expect(parseBrainVerdict('{invalid}')).toBeNull();
    });
  });

  // ── I7-I8: calibrated_mid finiteness under NaN book / lastMid ──
  describe('calibrated_mid finiteness (I-A / I-C)', () => {
    it('I7: keeps calibrated_mid finite when the live book carries NaN bestBid/bestAsk', async () => {
      const tm = mkMarket('cond-nan', { lastMid: 0.48 });
      inspectState.report = mkReport({
        yes: { bestBid: NaN, bestAsk: NaN, vwapPrice: 0.48, effectiveCostWithFee: 0.49, slippageBps: 10 },
      });
      const { streamer, s } = setup(tm);
      await runOneIteration(streamer, s);

      const fv = store.getFairValue('cond-nan');
      expect(fv).not.toBeNull();
      expect(Number.isFinite(fv!.calibrated_mid)).toBe(true);
      // NaN book -> falls back to the finite lastMid (0.48).
      expect(fv!.calibrated_mid).toBeCloseTo(0.48, 4);
      expect(s.fireEntryFromBot).toHaveBeenCalledTimes(1);
    });

    it('I8: keeps calibrated_mid finite when lastMid is NaN and the book is empty', async () => {
      const tm = mkMarket('cond-nan-mid', { lastMid: NaN, yesBestBid: null, yesBestAsk: null });
      inspectState.report = mkReport({
        yes: { bestBid: null, bestAsk: null, vwapPrice: null, effectiveCostWithFee: null, slippageBps: 0 },
      });
      const { streamer, s } = setup(tm);
      await runOneIteration(streamer, s);

      const fv = store.getFairValue('cond-nan-mid');
      expect(fv).not.toBeNull();
      expect(Number.isFinite(fv!.calibrated_mid)).toBe(true);
      // NaN lastMid -> falls back to the 0.5 prior.
      expect(fv!.calibrated_mid).toBeCloseTo(0.5, 4);
      expect(s.fireEntryFromBot).toHaveBeenCalledTimes(1);
    });
  });

  // ── I9-I11: thesis-broken re-audit exit (I-B) ──
  describe('thesis-broken re-audit exit (I-B)', () => {
    it('I9: fires the re-audit exit when a valid liveBid is far above pWin', async () => {
      const tm = mkMarket('cond-reaudit');
      // verdict probability = 0.55 (YES side) -> pWin = 0.55; liveBid = 0.90.
      // 0.55 < 0.90 - 0.02 -> exit must fire.
      inspectState.report = mkReport({
        yes: { bestBid: 0.9, bestAsk: 0.92, vwapPrice: 0.91, effectiveCostWithFee: 0.92, slippageBps: 10 },
      });
      const { streamer, s } = setup(tm, 'reaudit');
      s.openTrades.set('trade-1', mkOpenTrade({ id: 'trade-1', side: 'YES', strategy: 'momentum' }));
      // The task carries a tradeId so the re-audit block runs.
      s.brainQueue[0].tradeId = 'trade-1';

      await runOneIteration(streamer, s);

      expect(s.executeVerifiedEarlyExit).toHaveBeenCalledTimes(1);
      expect(s.executeVerifiedEarlyExit).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'trade-1' }),
        expect.objectContaining({ conditionId: 'cond-reaudit' }),
        'thesis-broken-reaudit',
        expect.any(Number),
      );
      // Exit path returns before entry evaluation.
      expect(s.fireEntryFromBot).not.toHaveBeenCalled();
    });

    it('I10: skips the re-audit exit (fail-closed) when liveBid is NaN', async () => {
      const tm = mkMarket('cond-reaudit-nan');
      // pWin = 0.55 but liveBid = NaN -> `0.55 < NaN` is false; the exit must NOT
      // fire, and the flow must continue to entry evaluation (no crash, no leak).
      inspectState.report = mkReport({
        yes: { bestBid: NaN, bestAsk: NaN, vwapPrice: null, effectiveCostWithFee: null, slippageBps: 0 },
      });
      const { streamer, s } = setup(tm, 'reaudit');
      s.openTrades.set('trade-1', mkOpenTrade({ id: 'trade-1', side: 'YES', strategy: 'momentum' }));
      s.brainQueue[0].tradeId = 'trade-1';

      await runOneIteration(streamer, s);

      expect(s.executeVerifiedEarlyExit).not.toHaveBeenCalled();
      expect(s.fireEntryFromBot).toHaveBeenCalledTimes(1);
      // calibrated_mid must still be finite despite the NaN book.
      const fv = store.getFairValue('cond-reaudit-nan');
      expect(fv).not.toBeNull();
      expect(Number.isFinite(fv!.calibrated_mid)).toBe(true);
    });

    it('I11: exempts calibration-hold positions from the re-audit exit', async () => {
      const tm = mkMarket('cond-calhold');
      // Even with a strongly adverse valid liveBid (0.90 >> pWin 0.55), a
      // calibration-hold position holds to settle and must NOT be re-audited.
      inspectState.report = mkReport({
        yes: { bestBid: 0.9, bestAsk: 0.92, vwapPrice: 0.91, effectiveCostWithFee: 0.92, slippageBps: 10 },
      });
      const { streamer, s } = setup(tm, 'reaudit');
      s.openTrades.set('trade-1', mkOpenTrade({ id: 'trade-1', side: 'YES', strategy: 'calibration-hold' }));
      s.brainQueue[0].tradeId = 'trade-1';

      await runOneIteration(streamer, s);

      expect(s.executeVerifiedEarlyExit).not.toHaveBeenCalled();
      // calibration-hold returns before entry evaluation too.
      expect(s.fireEntryFromBot).not.toHaveBeenCalled();
    });

    it('I12: isolates the NaN-liveBid skip with a valid YES book and a NO-side trade', async () => {
      // I10's NaN book also poisons calibrated_mid, so the iteration would die at
      // the upsert before reaching the re-audit. Here the YES book is finite (the
      // upsert succeeds) while the NO book's bestBid is NaN and the open trade is
      // NO-side — so the re-audit reads report.no.bestBid (NaN) in isolation.
      const tm = mkMarket('cond-reaudit-no-nan');
      inspectState.report = mkReport({
        yes: { bestBid: 0.47, bestAsk: 0.49, vwapPrice: 0.48, effectiveCostWithFee: 0.49, slippageBps: 10 },
        no: { bestBid: NaN, bestAsk: 0.53, vwapPrice: 0.52, effectiveCostWithFee: 0.53, slippageBps: 10 },
      });
      const { streamer, s } = setup(tm, 'reaudit');
      // NO-side trade: pWin = 1 - verdict.probability = 1 - 0.55 = 0.45; liveBid = NaN.
      s.openTrades.set('trade-1', mkOpenTrade({ id: 'trade-1', side: 'NO', strategy: 'momentum' }));
      s.brainQueue[0].tradeId = 'trade-1';

      await runOneIteration(streamer, s);

      // NaN liveBid must short-circuit the re-audit (no exit), and the flow must
      // continue to entry evaluation with a finite calibrated_mid.
      expect(s.executeVerifiedEarlyExit).not.toHaveBeenCalled();
      expect(s.fireEntryFromBot).toHaveBeenCalledTimes(1);
      const fv = store.getFairValue('cond-reaudit-no-nan');
      expect(fv).not.toBeNull();
      expect(Number.isFinite(fv!.calibrated_mid)).toBe(true);
    });

    it('I13: keeps calibrated_mid finite when the live book carries +Infinity', async () => {
      // round4(Infinity) = Infinity and SQLite accepts an Infinity REAL bind, so
      // pre-fix this persisted garbage silently (unlike NaN, which throws). The
      // finiteOrNull guard rejects ±Infinity and falls back to the finite lastMid.
      const tm = mkMarket('cond-inf', { lastMid: 0.48 });
      inspectState.report = mkReport({
        yes: { bestBid: Infinity, bestAsk: 0.49, vwapPrice: 0.48, effectiveCostWithFee: 0.49, slippageBps: 10 },
      });
      const { streamer, s } = setup(tm);
      await runOneIteration(streamer, s);

      const fv = store.getFairValue('cond-inf');
      expect(fv).not.toBeNull();
      expect(Number.isFinite(fv!.calibrated_mid)).toBe(true);
      expect(fv!.calibrated_mid).toBeCloseTo(0.48, 4);
      expect(s.fireEntryFromBot).toHaveBeenCalledTimes(1);
    });

    it('I14: skips the re-audit exit when liveBid is +Infinity (fail-closed)', async () => {
      // Pre-fix `pWin < Infinity - 0.02` is true, so the exit FIRED on a garbage
      // infinite bid. Post-fix finiteOrNull coerces Infinity to null and skips.
      const tm = mkMarket('cond-reaudit-inf');
      inspectState.report = mkReport({
        yes: { bestBid: 0.47, bestAsk: 0.49, vwapPrice: 0.48, effectiveCostWithFee: 0.49, slippageBps: 10 },
        no: { bestBid: Infinity, bestAsk: 0.53, vwapPrice: 0.52, effectiveCostWithFee: 0.53, slippageBps: 10 },
      });
      const { streamer, s } = setup(tm, 'reaudit');
      s.openTrades.set('trade-1', mkOpenTrade({ id: 'trade-1', side: 'NO', strategy: 'momentum' }));
      s.brainQueue[0].tradeId = 'trade-1';

      await runOneIteration(streamer, s);

      expect(s.executeVerifiedEarlyExit).not.toHaveBeenCalled();
      expect(s.fireEntryFromBot).toHaveBeenCalledTimes(1);
    });
  });
});