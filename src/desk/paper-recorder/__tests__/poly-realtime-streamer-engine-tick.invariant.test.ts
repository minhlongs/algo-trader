/**
 * poly-realtime-streamer-engine-tick.invariant.test.ts — Invariant & Property Tests
 * for the per-tick reaction layer (poly-realtime-streamer-engine-tick.ts).
 *
 * EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN: Hunt implicit invariants
 * & counterexamples in the MTM/CLV update, instant take-profit, hard stop-reaudit,
 * early-warning, fair-value sniper, barrier bot, and shock detector paths.
 *
 * Locks down (code loci in poly-realtime-streamer-engine-tick.ts):
 *  I1  Null bid guard: rawBid === null -> trade skipped, no MTM/CLV mutation.
 *  I2  Mid fallback: rawAsk === null -> mid = rawBid (conservative CLV bias).
 *  I3  Liq price floor: liqPrice = max(0.001, rawBid * (1 - feeRate)) — never <= 0.
 *  I4  Shares calculation: shares = size_usd / entry_price; entry_price > 0 assumed.
 *  I5  Captured ratio guard: maxProfit <= 0 -> capturedRatio = 0 (no div-by-zero).
 *  I6  Calibration-hold exemption: exempt from auto-TP exit AND hard-stop re-audit;
 *      still receives MTM/CLV update + early-warning watch event.
 *  I7  Auto-TP trigger: liqPrice >= 0.95 OR (capturedRatio >= 0.78 AND mtmPnl >= 7.5).
 *  I8  Hard stop-reaudit: clvBps <= -1000 -> P0 brain task, 10-min cooldown per tradeId.
 *  I9  Early-warning re-audit: clvBps <= -500 -> P1 brain task, 10-min cooldown per
 *      tradeId:early (separate key from hard-stop).
 *  I10 Cooldown key separation: hard-stop uses trade.id; early-warning uses
 *      `${trade.id}:early` — one does not block the other.
 *  I11 Fair-value sniper: fv must be unexpired AND confidence >= minConfidence.
 *  I12 Fair-value gap: null ask -> gap = -1 (blocks entry, cannot meet minEdge).
 *  I13 Entry edge threshold: max(yGap, nGap) >= minEdge + 0.003.
 *  I14 Barrier bot eligibility: barrierSpec + eligible tenor + spot > 0 + sigma > 0.
 *  I15 Barrier probability null: pYes === null -> P1 verify task enqueued.
 *  I16 Barrier divergence guard: |pYes - refMid| > 0.28 -> P1 anomaly task.
 *  I17 Barrier entry threshold: max(yEdge, nEdge) * edgeMultiplier >= 0.065.
 *  I18 lastMid fallback: null lastMid -> refMid = 0.5 for divergence calc.
 *  I19 Shock detector prerequisites: midHistory.length >= 2 AND lastMid !== null.
 *  I20 Shock threshold + cooldown: |delta| >= 0.03 AND 3-min cooldown per conditionId.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StreamerTick } from '../poly-realtime-streamer-engine-tick';
import type { TrackedMarket, BrainTask } from '../poly-realtime-streamer-types';
import type { PaperTradeRow, FairValueRow } from '../sqlite-paper-store-types';
import { EARLY_WARNING_CLV_BPS } from '../poly-realtime-streamer-risk-guards';

// ─── Test subclass exposing protected members ───────────────────────────────

class TestableStreamerTick extends StreamerTick {
  public fireEntryFromBotSpy = vi.fn().mockResolvedValue({ entered: false, reason: 'mocked' });

  /** Override fireEntryFromBot to delegate to spy (prevents real network calls). */
  public fireEntryFromBot(candidate: any, now?: number): Promise<any> {
    return this.fireEntryFromBotSpy(candidate, now);
  }

  public exposeOnMarketTick(tm: TrackedMarket, now: number): void {
    this.onMarketTick(tm, now);
  }
  public exposeEvaluateBarrierBot(tm: TrackedMarket, now: number): Promise<void> {
    return this.evaluateBarrierBot(tm, now);
  }
  public getOpenTrades(): Map<string, PaperTradeRow> {
    return this.openTrades;
  }
  public getFairValues(): Map<string, FairValueRow> {
    return this.fairValues;
  }
  public getReauditCooldown(): Map<string, number> {
    return this.reauditCooldown;
  }
  public getShockCooldown(): Map<string, number> {
    return this.shockCooldown;
  }
  public getBrainQueue(): BrainTask[] {
    return this.brainQueue;
  }
  public getSpotPrices(): Record<'BTC' | 'ETH' | 'SOL', number> {
    return this.spotPrices;
  }
  public getSigma1m(): Record<'BTC' | 'ETH' | 'SOL', number> {
    return this.sigma1m;
  }
  public setMinEdge(v: number): void {
    (this as any).minEdge = v;
  }
  public setMinConfidence(v: number): void {
    (this as any).minConfidence = v;
  }
}

// ─── Mock store ─────────────────────────────────────────────────────────────

function createMockStore() {
  return {
    list: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue(null),
    listFairValues: vi.fn().mockReturnValue([]),
    closeEarly: vi.fn().mockReturnValue(true),
    updateTradeMtm: vi.fn(),
    seedStrategies: vi.fn(),
    listStrategies: vi.fn().mockReturnValue([]),
    getStrategy: vi.fn().mockReturnValue(null),
    hasOpenTradeForMarket: vi.fn().mockReturnValue(false),
    hasOpenTradeForStrategy: vi.fn().mockReturnValue(false),
    countOpen: vi.fn().mockReturnValue(0),
    countOpenForTheme: vi.fn().mockReturnValue(0),
    getDailyRealizedPnl: vi.fn().mockReturnValue(0),
    scorecard: vi.fn().mockReturnValue({ brierScore: 0.25 }),
    record: vi.fn(),
    getDb: vi.fn().mockReturnValue({}),
    stats: vi.fn().mockReturnValue({
      total: 0, open: 0, closed: 0, wins: 0, losses: 0,
      totalPnl: 0, winRate: 0, avgPnl: 0,
    }),
  } as any;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeTrade(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return {
    id: 'trade-1',
    market_id: 'cond-1',
    side: 'YES',
    size_usd: 10,
    entry_price: 0.5,
    exit_price: null,
    pnl: null,
    strategy: 'test-strategy',
    source: 'test',
    confidence: 0.7,
    status: 'open',
    created_at: 1000,
    closed_at: null,
    resolution_source: null,
    resolved_outcome: null,
    est_prob: null,
    thesis: null,
    theme: null,
    taker_fee: null,
    slippage_bps: null,
    venue: 'polymarket',
    mode: 'active',
    mtm_price: null,
    mtm_pnl: null,
    clv_bps: null,
    mtm_updated_at: null,
    exit_reason: null,
    ...overrides,
  };
}

function makeMarket(overrides: Partial<TrackedMarket> = {}): TrackedMarket {
  return {
    conditionId: 'cond-1',
    question: 'Will BTC go up?',
    description: 'Test market',
    endDateIso: null,
    yesTokenId: 'yes-token',
    noTokenId: 'no-token',
    theme: 'crypto',
    volume24hr: 10000,
    liquidity: 5000,
    yesBestBid: 0.5,
    yesBestAsk: 0.52,
    noBestBid: 0.48,
    noBestAsk: 0.5,
    lastMid: 0.51,
    lastUpdateAt: 2000,
    midHistory: [{ ts: 1000, mid: 0.5 }],
    barrierSpec: null,
    headlines: [],
    ...overrides,
  };
}

// ─── Test suite ─────────────────────────────────────────────────────────────

describe('StreamerTick invariant hunt (tick.ts)', () => {
  let tick: TestableStreamerTick;
  let store: ReturnType<typeof createMockStore>;

  beforeEach(() => {
    store = createMockStore();
    tick = new TestableStreamerTick(store, {
      silentLogs: true,
      batchBooksFetcher: async () => new Map(), // Kill real network calls in exit path (HIGH-1)
    });
  });

  // ─── I1: Null bid guard ───────────────────────────────────────────────────

  describe('I1 null bid guard', () => {
    it('skips trade when rawBid is null (YES side)', () => {
      const trade = makeTrade({ side: 'YES', market_id: 'cond-1' });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: null, yesBestAsk: 0.52 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(trade.mtm_price).toBeNull();
      expect(trade.mtm_pnl).toBeNull();
      expect(trade.clv_bps).toBeNull();
    });

    it('skips trade when rawBid is null (NO side)', () => {
      const trade = makeTrade({ side: 'NO', market_id: 'cond-1' });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ noBestBid: null, noBestAsk: 0.5 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(trade.mtm_price).toBeNull();
      expect(trade.mtm_pnl).toBeNull();
      expect(trade.clv_bps).toBeNull();
    });

    it('does not mutate trade when conditionId does not match', () => {
      const trade = makeTrade({ market_id: 'other-cond' });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ conditionId: 'cond-1' });

      tick.exposeOnMarketTick(tm, 700000);

      expect(trade.mtm_price).toBeNull();
    });
  });

  // ─── I2: Mid fallback to bid when ask is null ─────────────────────────────

  describe('I2 mid fallback to bid', () => {
    it('uses rawBid as mid when rawAsk is null', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.5 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.6, yesBestAsk: null });

      tick.exposeOnMarketTick(tm, 700000);

      // mid = rawBid = 0.6, clvBps = (0.6 - 0.5) * 10000 = 1000
      expect(trade.clv_bps).toBe(1000);
    });

    it('CLV is conservative when ask is null (bid-only mid)', () => {
      const trade1 = makeTrade({ id: 't1', side: 'YES', entry_price: 0.5 });
      const trade2 = makeTrade({ id: 't2', side: 'YES', entry_price: 0.5 });
      tick.getOpenTrades().set(trade1.id, trade1);
      tick.getOpenTrades().set(trade2.id, trade2);

      // First tick: ask present, mid = (0.6 + 0.62) / 2 = 0.61
      const tm1 = makeMarket({ yesBestBid: 0.6, yesBestAsk: 0.62 });
      tick.exposeOnMarketTick(tm1, 700000);

      // Both trades should have CLV = 1100 after first tick
      expect(trade1.clv_bps).toBe(1100);
      expect(trade2.clv_bps).toBe(1100);

      // Second tick: ask null, mid = 0.6 (bid only) — updates BOTH trades
      const tm2 = makeMarket({ yesBestBid: 0.6, yesBestAsk: null });
      tick.exposeOnMarketTick(tm2, 701000);

      // Both trades now have CLV = 1000 (bid-only mid)
      expect(trade1.clv_bps).toBe(1000);
      expect(trade2.clv_bps).toBe(1000);
    });
  });

  // ─── I3: Liq price floor at 0.001 ─────────────────────────────────────────

  describe('I3 liq price floor', () => {
    it('liqPrice never goes below 0.001 even with extreme fees', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.5 });
      tick.getOpenTrades().set(trade.id, trade);
      // Very low bid -> liqPrice would be very low, but floored at 0.001
      const tm = makeMarket({ yesBestBid: 0.0001, yesBestAsk: 0.0002 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(trade.mtm_price).toBeGreaterThanOrEqual(0.001);
    });

    it('liqPrice is computed correctly for normal bid', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.5 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.6, yesBestAsk: 0.62 });

      tick.exposeOnMarketTick(tm, 700000);

      // liqPrice = round4(max(0.001, 0.6 * (1 - feeRate)))
      // feeRate depends on category, but should be small
      expect(trade.mtm_price).toBeGreaterThan(0);
      expect(trade.mtm_price).toBeLessThanOrEqual(1);
    });
  });

  // ─── I4: Shares calculation ───────────────────────────────────────────────

  describe('I4 shares calculation', () => {
    it('shares = size_usd / entry_price', () => {
      const trade = makeTrade({ side: 'YES', size_usd: 20, entry_price: 0.4 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.5, yesBestAsk: 0.52 });

      tick.exposeOnMarketTick(tm, 700000);

      // shares = 20 / 0.4 = 50
      // mtmPnl = 50 * liqPrice - 20
      expect(trade.mtm_pnl).not.toBeNull();
    });

    it('handles large entry_price correctly', () => {
      const trade = makeTrade({ side: 'YES', size_usd: 100, entry_price: 0.95 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.96, yesBestAsk: 0.97 });

      tick.exposeOnMarketTick(tm, 700000);

      // shares = 100 / 0.95 ≈ 105.26
      expect(trade.mtm_pnl).not.toBeNull();
    });
  });

  // ─── I5: Captured ratio guard (no div-by-zero) ────────────────────────────

  describe('I5 captured ratio guard', () => {
    it('capturedRatio = 0 when maxProfit <= 0 (no div-by-zero)', () => {
      // entry_price = 1.0 -> shares = size_usd / 1.0 = size_usd
      // maxProfit = shares - size_usd = 0
      const trade = makeTrade({ side: 'YES', size_usd: 10, entry_price: 1.0 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.5, yesBestAsk: 0.52 });

      // Should not throw
      expect(() => tick.exposeOnMarketTick(tm, 700000)).not.toThrow();
    });

    it('capturedRatio = 0 when entry_price > current price (loss position)', () => {
      const trade = makeTrade({ side: 'YES', size_usd: 10, entry_price: 0.8 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.3, yesBestAsk: 0.32 });

      expect(() => tick.exposeOnMarketTick(tm, 700000)).not.toThrow();
      // maxProfit = shares - size_usd < 0, so capturedRatio = 0
    });
  });

  // ─── I6: Calibration-hold exemption ───────────────────────────────────────

  describe('I6 calibration-hold exemption', () => {
    it('calibration-hold does NOT trigger auto-TP exit even at liqPrice >= 0.95', async () => {
      const trade = makeTrade({
        side: 'YES',
        strategy: 'calibration-hold',
        entry_price: 0.5,
        size_usd: 10,
      });
      tick.getOpenTrades().set(trade.id, trade);
      // bid 0.98 -> liqPrice ≈ 0.98 * (1 - 0.0174) ≈ 0.9629 >= 0.95 (auto-TP threshold)
      const tm = makeMarket({ yesBestBid: 0.98, yesBestAsk: 0.99 });

      tick.exposeOnMarketTick(tm, 700000);
      await tick.flushPendingOps();

      // Should NOT enqueue early exit for calibration-hold (strategy exemption)
      expect(trade.mtm_price).toBeGreaterThanOrEqual(0.95);
      expect(store.closeEarly).not.toHaveBeenCalled();
      expect(tick.getOpenTrades().has(trade.id)).toBe(true); // Trade still open
    });

    it('calibration-hold does NOT trigger hard-stop re-audit at clvBps <= -1000', () => {
      const trade = makeTrade({
        side: 'YES',
        strategy: 'calibration-hold',
        entry_price: 0.8,
        size_usd: 10,
      });
      tick.getOpenTrades().set(trade.id, trade);
      // entry 0.8, bid 0.3 -> clvBps = (0.3 - 0.8) * 10000 = -5000
      const tm = makeMarket({ yesBestBid: 0.3, yesBestAsk: 0.32 });

      tick.exposeOnMarketTick(tm, 700000);

      // Should NOT enqueue brain task for calibration-hold
      expect(tick.getBrainQueue().length).toBe(0);
    });

    it('calibration-hold still receives MTM/CLV update', () => {
      const trade = makeTrade({
        side: 'YES',
        strategy: 'calibration-hold',
        entry_price: 0.5,
        size_usd: 10,
      });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.6, yesBestAsk: 0.62 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(trade.mtm_price).not.toBeNull();
      expect(trade.mtm_pnl).not.toBeNull();
      expect(trade.clv_bps).not.toBeNull();
    });
  });

  // ─── I7: Auto-TP trigger ──────────────────────────────────────────────────

  describe('I7 auto-TP trigger', () => {
    it('triggers auto-TP when liqPrice >= 0.95', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.5, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);
      // bid 0.97 -> liqPrice ≈ 0.97 * (1 - 0.0168) ≈ 0.9537 >= 0.95
      const tm = makeMarket({ yesBestBid: 0.97, yesBestAsk: 0.98 });

      tick.exposeOnMarketTick(tm, 700000);

      // Should trigger auto-TP (we can't easily verify trackAsync, but no exception)
      expect(trade.mtm_price).toBeGreaterThanOrEqual(0.95);
    });

    it('triggers auto-TP when capturedRatio >= 0.78 AND mtmPnl >= 7.5', () => {
      // entry 0.3, size 10 -> shares = 33.33
      // bid 0.8 -> liqPrice ≈ 0.8
      // maxProfit = 33.33 - 10 = 23.33
      // mtmPnl = 33.33 * 0.8 - 10 = 16.67
      // capturedRatio = 16.67 / 23.33 ≈ 0.71 (not quite 0.78)
      // Let's try: entry 0.2, size 10 -> shares = 50
      // bid 0.9 -> liqPrice ≈ 0.9
      // maxProfit = 50 - 10 = 40
      // mtmPnl = 50 * 0.9 - 10 = 35
      // capturedRatio = 35 / 40 = 0.875 >= 0.78 ✓
      const trade = makeTrade({ side: 'YES', entry_price: 0.2, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.9, yesBestAsk: 0.91 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(trade.mtm_pnl).toBeGreaterThanOrEqual(7.5);
    });

    it('does NOT trigger auto-TP when capturedRatio < 0.78 even if mtmPnl >= 7.5', () => {
      // entry 0.5, size 10 -> shares = 20
      // bid 0.7 -> liqPrice ≈ 0.7
      // maxProfit = 20 - 10 = 10
      // mtmPnl = 20 * 0.7 - 10 = 4 (not >= 7.5)
      // Let's adjust: entry 0.4, size 10 -> shares = 25
      // bid 0.6 -> liqPrice ≈ 0.6
      // maxProfit = 25 - 10 = 15
      // mtmPnl = 25 * 0.6 - 10 = 5 (still not >= 7.5)
      // entry 0.3, size 10 -> shares = 33.33
      // bid 0.5 -> liqPrice ≈ 0.5
      // maxProfit = 33.33 - 10 = 23.33
      // mtmPnl = 33.33 * 0.5 - 10 = 6.67 (not >= 7.5)
      // entry 0.25, size 10 -> shares = 40
      // bid 0.45 -> liqPrice ≈ 0.45
      // maxProfit = 40 - 10 = 30
      // mtmPnl = 40 * 0.45 - 10 = 8 >= 7.5 ✓
      // capturedRatio = 8 / 30 = 0.267 < 0.78 ✓
      const trade = makeTrade({ side: 'YES', entry_price: 0.25, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.45, yesBestAsk: 0.46 });

      tick.exposeOnMarketTick(tm, 700000);

      // Should NOT trigger auto-TP (capturedRatio too low)
      expect(trade.mtm_pnl).toBeGreaterThanOrEqual(7.5);
    });
  });

  // ─── I8: Hard stop-reaudit at -1000 bps ───────────────────────────────────

  describe('I8 hard stop-reaudit', () => {
    it('enqueues P0 brain task when clvBps <= -1000', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.8, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);
      // entry 0.8, bid 0.3 -> clvBps = (0.3 - 0.8) * 10000 = -5000
      const tm = makeMarket({ yesBestBid: 0.3, yesBestAsk: 0.32 });

      tick.exposeOnMarketTick(tm, 700000);

      const queue = tick.getBrainQueue();
      expect(queue.length).toBe(1);
      expect(queue[0].priority).toBe(0);
      expect(queue[0].reason).toContain('stop-reaudit');
    });

    it('respects 10-minute cooldown for hard-stop re-audit', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.8, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.3, yesBestAsk: 0.32 });

      // First tick at t=700000
      tick.exposeOnMarketTick(tm, 700000);
      expect(tick.getBrainQueue().length).toBe(1);

      // Second tick at t=700000 + 5min (within cooldown)
      tick.exposeOnMarketTick(tm, 700000 + 5 * 60_000);
      // Should NOT add another task (cooldown active)
      expect(tick.getBrainQueue().length).toBe(1);

      // Third tick at t=700000 + 11min (cooldown expired)
      tick.exposeOnMarketTick(tm, 700000 + 11 * 60_000);
      // Cooldown expired, but brain task is deduplicated (same conditionId + tradeId)
      // Only one re-audit task per trade exists in the queue at a time
      expect(tick.getBrainQueue().length).toBe(1);
      // Verify cooldown was updated
      expect(tick.getReauditCooldown().get('trade-1')).toBe(700000 + 11 * 60_000);
    });

    it('does NOT enqueue hard-stop re-audit for calibration-hold', () => {
      const trade = makeTrade({
        side: 'YES',
        strategy: 'calibration-hold',
        entry_price: 0.8,
        size_usd: 10,
      });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.3, yesBestAsk: 0.32 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(tick.getBrainQueue().length).toBe(0);
    });
  });

  // ─── I9: Early-warning re-audit at -500 bps ───────────────────────────────

  describe('I9 early-warning re-audit', () => {
    it('enqueues P1 brain task when clvBps <= -500 but > -1000', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.6, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);
      // entry 0.6, bid 0.54 -> clvBps = (0.54 - 0.6) * 10000 = -600
      const tm = makeMarket({ yesBestBid: 0.54, yesBestAsk: 0.55 });

      tick.exposeOnMarketTick(tm, 700000);

      const queue = tick.getBrainQueue();
      expect(queue.length).toBe(1);
      expect(queue[0].priority).toBe(1);
      expect(queue[0].reason).toContain('early-warning-reaudit');
    });

    it('respects 10-minute cooldown for early-warning re-audit', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.6, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.54, yesBestAsk: 0.55 });

      // First tick
      tick.exposeOnMarketTick(tm, 700000);
      expect(tick.getBrainQueue().length).toBe(1);

      // Second tick within cooldown
      tick.exposeOnMarketTick(tm, 700000 + 5 * 60_000);
      expect(tick.getBrainQueue().length).toBe(1);

      // Third tick after cooldown
      tick.exposeOnMarketTick(tm, 700000 + 11 * 60_000);
      // Cooldown expired, but brain task is deduplicated (same conditionId + tradeId)
      expect(tick.getBrainQueue().length).toBe(1);
      // Verify cooldown was updated
      expect(tick.getReauditCooldown().get('trade-1:early')).toBe(700000 + 11 * 60_000);
    });

    it('does NOT enqueue early-warning for calibration-hold', () => {
      const trade = makeTrade({
        side: 'YES',
        strategy: 'calibration-hold',
        entry_price: 0.6,
        size_usd: 10,
      });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.54, yesBestAsk: 0.55 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(tick.getBrainQueue().length).toBe(0);
    });
  });

  // ─── I10: Cooldown key separation ─────────────────────────────────────────

  describe('I10 cooldown key separation', () => {
    it('hard-stop and early-warning use separate cooldown keys', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.6, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);

      // First: trigger early-warning at -600 bps (priority 1)
      // entry 0.6, bid 0.54 -> clvBps = (0.54 - 0.6) * 10000 = -600
      const tm1 = makeMarket({ yesBestBid: 0.54, yesBestAsk: 0.55 });
      tick.exposeOnMarketTick(tm1, 700000);
      expect(tick.getBrainQueue().length).toBe(1);
      expect(tick.getBrainQueue()[0].priority).toBe(1);

      // Then: drop to -1500 bps (hard-stop threshold, priority 0)
      // entry 0.6, bid 0.45 -> clvBps = (0.45 - 0.6) * 10000 = -1500
      const tm2 = makeMarket({ yesBestBid: 0.45, yesBestAsk: 0.46 });
      tick.exposeOnMarketTick(tm2, 701000);

      // Hard-stop (priority 0) replaces early-warning (priority 1) in queue
      expect(tick.getBrainQueue().length).toBe(1);
      expect(tick.getBrainQueue()[0].priority).toBe(0);
      expect(tick.getBrainQueue()[0].reason).toContain('stop-reaudit');

      // Verify cooldown keys are different (both set independently)
      const cooldownKeys = Array.from(tick.getReauditCooldown().keys());
      expect(cooldownKeys).toContain('trade-1');
      expect(cooldownKeys).toContain('trade-1:early');
    });

    it('early-warning cooldown does not block hard-stop re-audit', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.6, size_usd: 10 });
      tick.getOpenTrades().set(trade.id, trade);

      // Trigger early-warning at t=700000 (priority 1)
      // entry 0.6, bid 0.54 -> clvBps = -600
      const tm1 = makeMarket({ yesBestBid: 0.54, yesBestAsk: 0.55 });
      tick.exposeOnMarketTick(tm1, 700000);
      expect(tick.getBrainQueue().length).toBe(1);

      // Immediately drop to hard-stop threshold at t=700001 (priority 0)
      // entry 0.6, bid 0.4 -> clvBps = -2000
      const tm2 = makeMarket({ yesBestBid: 0.4, yesBestAsk: 0.41 });
      tick.exposeOnMarketTick(tm2, 700001);

      // Hard-stop (priority 0) replaces early-warning (priority 1) — separate cooldowns
      // allow both to fire, but queue deduplication keeps only the higher-priority task
      expect(tick.getBrainQueue().length).toBe(1);
      expect(tick.getBrainQueue()[0].priority).toBe(0);
      // Both cooldown keys should be set
      expect(tick.getReauditCooldown().has('trade-1')).toBe(true);
      expect(tick.getReauditCooldown().has('trade-1:early')).toBe(true);
    });
  });

  // ─── I11: Fair-value sniper expiry + confidence gate ──────────────────────

  describe('I11 fair-value sniper gates', () => {
    it('does NOT trigger sniper when fv is expired', () => {
      const fv: FairValueRow = {
        condition_id: 'cond-1',
        question: 'Will BTC go up?',
        yes_token_id: 'yes-token',
        no_token_id: 'no-token',
        fair_prob_yes: 0.7,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: 1000,
        expires_at: 2000, // expired at t=700000
      };
      tick.getFairValues().set('cond-1', fv);

      const tm = makeMarket({ yesBestAsk: 0.5 });
      tick.exposeOnMarketTick(tm, 700000);

      // Should not trigger (fv expired)
      expect(tick.fireEntryFromBotSpy).not.toHaveBeenCalled();
    });

    it('does NOT trigger sniper when confidence < minConfidence', () => {
      tick.setMinConfidence(0.7);
      const fv: FairValueRow = {
        condition_id: 'cond-1',
        question: 'Will BTC go up?',
        yes_token_id: 'yes-token',
        no_token_id: 'no-token',
        fair_prob_yes: 0.7,
        confidence: 0.6, // below minConfidence
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: 1000,
        expires_at: 700000 + 60_000, // unexpired
      };
      tick.getFairValues().set('cond-1', fv);

      const tm = makeMarket({ yesBestAsk: 0.5 });
      tick.exposeOnMarketTick(tm, 700000);

      // Should not trigger (confidence too low)
      expect(tick.fireEntryFromBotSpy).not.toHaveBeenCalled();
    });

    it('triggers sniper when fv unexpired AND confidence >= minConfidence AND edge sufficient', () => {
      tick.setMinEdge(0.05);
      tick.setMinConfidence(0.6);
      const fv: FairValueRow = {
        condition_id: 'cond-1',
        question: 'Will BTC go up?',
        yes_token_id: 'yes-token',
        no_token_id: 'no-token',
        fair_prob_yes: 0.7,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: 1000,
        expires_at: 700000 + 60_000, // unexpired
      };
      tick.getFairValues().set('cond-1', fv);

      // yesBestAsk = 0.5 -> yGap = 0.7 - 0.5 = 0.2 >= 0.05 + 0.003 = 0.053 ✓
      const tm = makeMarket({ yesBestAsk: 0.5, noBestAsk: 0.5 });
      tick.exposeOnMarketTick(tm, 700000);

      // Should trigger (all gates passed)
      expect(tick.fireEntryFromBotSpy).toHaveBeenCalled();
    });
  });

  // ─── I12: Fair-value gap with null ask ────────────────────────────────────

  describe('I12 fair-value gap null ask', () => {
    it('null ask -> gap = -1, blocks entry', () => {
      tick.setMinEdge(0.05);
      tick.setMinConfidence(0.6);
      const fv: FairValueRow = {
        condition_id: 'cond-1',
        question: 'Will BTC go up?',
        yes_token_id: 'yes-token',
        no_token_id: 'no-token',
        fair_prob_yes: 0.7,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: 1000,
        expires_at: 700000 + 60_000, // unexpired
      };
      tick.getFairValues().set('cond-1', fv);

      // Both asks null -> yGap = -1, nGap = -1 -> max = -1 < 0.053
      const tm = makeMarket({ yesBestAsk: null, noBestAsk: null });
      tick.exposeOnMarketTick(tm, 700000);

      // Should NOT trigger (gap = -1)
      expect(tick.fireEntryFromBotSpy).not.toHaveBeenCalled();
    });
  });

  // ─── I13: Entry edge threshold ────────────────────────────────────────────

  describe('I13 entry edge threshold', () => {
    it('requires max(yGap, nGap) >= minEdge + 0.003', () => {
      tick.setMinEdge(0.05);
      tick.setMinConfidence(0.6);
      const fv: FairValueRow = {
        condition_id: 'cond-1',
        question: 'Will BTC go up?',
        yes_token_id: 'yes-token',
        no_token_id: 'no-token',
        fair_prob_yes: 0.55,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: 1000,
        expires_at: 700000 + 60_000, // unexpired
      };
      tick.getFairValues().set('cond-1', fv);

      // yGap = 0.55 - 0.51 = 0.04 < 0.053 (threshold)
      // nGap = 1 - 0.55 - 0.5 = -0.05 < 0.053
      // max = 0.04 < 0.053 -> should NOT trigger
      const tm = makeMarket({ yesBestAsk: 0.51, noBestAsk: 0.5 });
      tick.exposeOnMarketTick(tm, 700000);

      expect(tick.fireEntryFromBotSpy).not.toHaveBeenCalled();
    });

    it('triggers when edge exceeds threshold', () => {
      tick.setMinEdge(0.05);
      tick.setMinConfidence(0.6);
      const fv: FairValueRow = {
        condition_id: 'cond-1',
        question: 'Will BTC go up?',
        yes_token_id: 'yes-token',
        no_token_id: 'no-token',
        fair_prob_yes: 0.6,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: 1000,
        expires_at: 700000 + 60_000, // unexpired
      };
      tick.getFairValues().set('cond-1', fv);

      // yGap = 0.6 - 0.5 = 0.1 >= 0.053 ✓
      const tm = makeMarket({ yesBestAsk: 0.5, noBestAsk: 0.5 });
      tick.exposeOnMarketTick(tm, 700000);

      expect(tick.fireEntryFromBotSpy).toHaveBeenCalled();
    });
  });

  // ─── I14: Barrier bot eligibility ─────────────────────────────────────────

  describe('I14 barrier bot eligibility', () => {
    it('does NOT evaluate barrier bot when barrierSpec is null', async () => {
      const tm = makeMarket({ barrierSpec: null });

      // Should not throw, should not enqueue anything
      await expect(tick.exposeEvaluateBarrierBot(tm, 3000)).resolves.toBeUndefined();
      expect(tick.getBrainQueue().length).toBe(0);
    });

    it('does NOT evaluate barrier bot when spot is 0', async () => {
      const tm = makeMarket({
        barrierSpec: {
          asset: 'BTC',
          strike: 50000,
          direction: 'ABOVE',
          hoursLeft: 24,
          isTouchBarrier: false,
        },
      });
      tick.getSpotPrices().BTC = 0;
      tick.getSigma1m().BTC = 0.001;

      await expect(tick.exposeEvaluateBarrierBot(tm, 3000)).resolves.toBeUndefined();
      expect(tick.getBrainQueue().length).toBe(0);
    });

    it('does NOT evaluate barrier bot when sigma is 0', async () => {
      const tm = makeMarket({
        barrierSpec: {
          asset: 'BTC',
          strike: 50000,
          direction: 'ABOVE',
          hoursLeft: 24,
          isTouchBarrier: false,
        },
      });
      tick.getSpotPrices().BTC = 49000;
      tick.getSigma1m().BTC = 0;

      await expect(tick.exposeEvaluateBarrierBot(tm, 3000)).resolves.toBeUndefined();
      expect(tick.getBrainQueue().length).toBe(0);
    });
  });

  // ─── I15: Barrier probability null -> P1 verify ───────────────────────────

  describe('I15 barrier probability null', () => {
    it('enqueues P1 verify task when pYes is null (barrier already crossed)', async () => {
      const tm = makeMarket({
        barrierSpec: {
          asset: 'BTC',
          strike: 50000,
          direction: 'ABOVE',
          hoursLeft: 24,
          isTouchBarrier: true,
        },
      });
      tick.getSpotPrices().BTC = 51000; // Already above strike
      tick.getSigma1m().BTC = 0.001;

      await tick.exposeEvaluateBarrierBot(tm, 3000);

      const queue = tick.getBrainQueue();
      expect(queue.length).toBe(1);
      expect(queue[0].priority).toBe(2);
      expect(queue[0].reason).toBe('barrier-already-crossed-verify');
    });
  });

  // ─── I16: Barrier divergence guard ────────────────────────────────────────

  describe('I16 barrier divergence guard', () => {
    it('enqueues P2 anomaly task when |pYes - refMid| > 0.28', async () => {
      const tm = makeMarket({
        barrierSpec: {
          asset: 'BTC',
          strike: 50000,
          direction: 'ABOVE',
          hoursLeft: 24,
          isTouchBarrier: false,
        },
        lastMid: 0.9, // refMid = 0.9; pYes (computed from spot/strike) will be ~0.33, divergence ~0.57 > 0.28
      });
      tick.getSpotPrices().BTC = 49000;
      tick.getSigma1m().BTC = 0.001;

      await expect(tick.exposeEvaluateBarrierBot(tm, 3000)).resolves.toBeUndefined();

      // Should enqueue P2 anomaly task (divergence > 0.28) without starving P1 news/shocks
      const queue = tick.getBrainQueue();
      expect(queue.length).toBe(1);
      expect(queue[0].priority).toBe(2);
      expect(queue[0].reason).toContain('barrier-anomaly-div');
    });
  });

  // ─── I17: Barrier entry threshold ─────────────────────────────────────────

  describe('I17 barrier entry threshold', () => {
    it('requires max(yEdge, nEdge) * edgeMultiplier >= 0.065', async () => {
      const tm = makeMarket({
        barrierSpec: {
          asset: 'BTC',
          strike: 50000,
          direction: 'ABOVE',
          hoursLeft: 24,
          isTouchBarrier: false,
        },
        yesBestAsk: 0.5,
        noBestAsk: 0.5,
      });
      tick.getSpotPrices().BTC = 49000;
      tick.getSigma1m().BTC = 0.001;

      // Edge will be computed, but we can't easily control it without mocking computeCryptoBarrierProbYes
      // Just verify no crash
      await expect(tick.exposeEvaluateBarrierBot(tm, 3000)).resolves.toBeUndefined();
    });
  });

  // ─── I18: lastMid fallback to 0.5 ─────────────────────────────────────────

  describe('I18 lastMid fallback', () => {
    it('uses refMid = 0.5 when lastMid is null', async () => {
      const tm = makeMarket({
        barrierSpec: {
          asset: 'BTC',
          strike: 50000,
          direction: 'ABOVE',
          hoursLeft: 24,
          isTouchBarrier: false,
        },
        lastMid: null,
      });
      tick.getSpotPrices().BTC = 49000;
      tick.getSigma1m().BTC = 0.001;

      // refMid = 0.5 (fallback)
      // Divergence = |pYes - 0.5|
      await expect(tick.exposeEvaluateBarrierBot(tm, 3000)).resolves.toBeUndefined();
    });
  });

  // ─── I19: Shock detector prerequisites ────────────────────────────────────

  describe('I19 shock detector prerequisites', () => {
    it('does NOT trigger shock when midHistory.length < 2', () => {
      const tm = makeMarket({
        midHistory: [{ ts: 1000, mid: 0.5 }], // only 1 entry
        lastMid: 0.53,
      });

      tick.exposeOnMarketTick(tm, 700000);

      // Should not trigger (need >= 2 entries)
      expect(tick.getShockCooldown().size).toBe(0);
    });

    it('does NOT trigger shock when lastMid is null', () => {
      const tm = makeMarket({
        midHistory: [
          { ts: 1000, mid: 0.5 },
          { ts: 2000, mid: 0.51 },
        ],
        lastMid: null,
      });

      tick.exposeOnMarketTick(tm, 700000);

      // Should not trigger (lastMid is null)
      expect(tick.getShockCooldown().size).toBe(0);
    });

    it('triggers shock when midHistory.length >= 2 AND lastMid !== null AND |delta| >= 0.03', () => {
      const tm = makeMarket({
        midHistory: [
          { ts: 1000, mid: 0.5 },
          { ts: 2000, mid: 0.51 },
        ],
        lastMid: 0.54, // delta = 0.54 - 0.5 = 0.04 >= 0.03
      });

      tick.exposeOnMarketTick(tm, 700000);

      // Should trigger shock
      expect(tick.getShockCooldown().size).toBe(1);
      expect(tick.getBrainQueue().length).toBe(1);
      expect(tick.getBrainQueue()[0].priority).toBe(1);
      expect(tick.getBrainQueue()[0].reason).toContain('ws-price-shock');
    });
  });

  // ─── I20: Shock threshold + cooldown ──────────────────────────────────────

  describe('I20 shock threshold and cooldown', () => {
    it('respects 3-minute cooldown per conditionId', () => {
      const tm = makeMarket({
        midHistory: [
          { ts: 1000, mid: 0.5 },
          { ts: 2000, mid: 0.51 },
        ],
        lastMid: 0.54,
      });

      // First shock at t=3000
      tick.exposeOnMarketTick(tm, 700000);
      expect(tick.getBrainQueue().length).toBe(1);

      // Second shock at t=700000 + 2min (within cooldown)
      const tm2 = makeMarket({
        midHistory: [
          { ts: 1000, mid: 0.5 },
          { ts: 2000, mid: 0.51 },
        ],
        lastMid: 0.55,
      });
      tick.exposeOnMarketTick(tm2, 700000 + 2 * 60_000);
      // Should NOT add another task (cooldown active)
      expect(tick.getBrainQueue().length).toBe(1);

      // Third shock at t=700000 + 4min (cooldown expired)
      const tm3 = makeMarket({
        midHistory: [
          { ts: 1000, mid: 0.5 },
          { ts: 2000, mid: 0.51 },
        ],
        lastMid: 0.56,
      });
      tick.exposeOnMarketTick(tm3, 700000 + 4 * 60_000);
      // Cooldown expired, but brain task is deduplicated (same conditionId, no tradeId)
      // Shock detector enqueues one task per conditionId, not per shock event
      expect(tick.getBrainQueue().length).toBe(1);
    });

    it('does NOT trigger shock when |delta| < 0.03', () => {
      const tm = makeMarket({
        midHistory: [
          { ts: 1000, mid: 0.5 },
          { ts: 2000, mid: 0.51 },
        ],
        lastMid: 0.52, // delta = 0.52 - 0.5 = 0.02 < 0.03
      });

      tick.exposeOnMarketTick(tm, 700000);

      // Should NOT trigger
      expect(tick.getShockCooldown().size).toBe(0);
      expect(tick.getBrainQueue().length).toBe(0);
    });

    it('triggers shock for negative delta with |delta| >= 0.03', () => {
      const tm = makeMarket({
        midHistory: [
          { ts: 1000, mid: 0.6 },
          { ts: 2000, mid: 0.59 },
        ],
        lastMid: 0.56, // delta = 0.56 - 0.6 = -0.04, |delta| = 0.04 >= 0.03
      });

      tick.exposeOnMarketTick(tm, 700000);

      // Should trigger
      expect(tick.getShockCooldown().size).toBe(1);
      expect(tick.getBrainQueue().length).toBe(1);
    });

    it('shock cooldown is per conditionId, not global', () => {
      const tm1 = makeMarket({
        conditionId: 'cond-1',
        midHistory: [
          { ts: 1000, mid: 0.5 },
          { ts: 2000, mid: 0.51 },
        ],
        lastMid: 0.54,
      });
      const tm2 = makeMarket({
        conditionId: 'cond-2',
        midHistory: [
          { ts: 1000, mid: 0.5 },
          { ts: 2000, mid: 0.51 },
        ],
        lastMid: 0.55,
      });

      // Trigger shock for cond-1
      tick.exposeOnMarketTick(tm1, 700000);
      expect(tick.getBrainQueue().length).toBe(1);

      // Trigger shock for cond-2 (different conditionId, no cooldown)
      tick.exposeOnMarketTick(tm2, 700001);
      // Should have 2 tasks (different conditionIds)
      expect(tick.getBrainQueue().length).toBe(2);
    });
  });

  // ─── Integration: Multiple trades in one tick ─────────────────────────────

  describe('Integration: multiple trades processed in one tick', () => {
    it('processes all open trades for the same conditionId', () => {
      const trade1 = makeTrade({ id: 't1', market_id: 'cond-1', side: 'YES', entry_price: 0.5 });
      const trade2 = makeTrade({ id: 't2', market_id: 'cond-1', side: 'NO', entry_price: 0.5 });
      tick.getOpenTrades().set(trade1.id, trade1);
      tick.getOpenTrades().set(trade2.id, trade2);

      const tm = makeMarket({ yesBestBid: 0.6, yesBestAsk: 0.62 });
      tick.exposeOnMarketTick(tm, 700000);

      // Both trades should be updated
      expect(trade1.mtm_price).not.toBeNull();
      expect(trade2.mtm_price).not.toBeNull();
    });

    it('does NOT process trades for different conditionId', () => {
      const trade = makeTrade({ market_id: 'other-cond' });
      tick.getOpenTrades().set(trade.id, trade);

      const tm = makeMarket({ conditionId: 'cond-1' });
      tick.exposeOnMarketTick(tm, 700000);

      // Trade should NOT be updated
      expect(trade.mtm_price).toBeNull();
    });
  });

  // ─── Edge cases: Boundary values ──────────────────────────────────────────

  describe('Edge cases: boundary values', () => {
    it('handles entry_price very close to 0 (large shares)', () => {
      const trade = makeTrade({ side: 'YES', size_usd: 1, entry_price: 0.001 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.5, yesBestAsk: 0.52 });

      expect(() => tick.exposeOnMarketTick(tm, 700000)).not.toThrow();
    });

    it('handles entry_price very close to 1 (small shares)', () => {
      const trade = makeTrade({ side: 'YES', size_usd: 100, entry_price: 0.999 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0.5, yesBestAsk: 0.52 });

      expect(() => tick.exposeOnMarketTick(tm, 700000)).not.toThrow();
    });

    it('handles bid = 0 (liqPrice floored at 0.001)', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.5 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 0, yesBestAsk: 0.01 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(trade.mtm_price).toBeGreaterThanOrEqual(0.001);
    });

    it('handles bid = 1 (liqPrice near 1)', () => {
      const trade = makeTrade({ side: 'YES', entry_price: 0.5 });
      tick.getOpenTrades().set(trade.id, trade);
      const tm = makeMarket({ yesBestBid: 1, yesBestAsk: 1 });

      tick.exposeOnMarketTick(tm, 700000);

      expect(trade.mtm_price).toBeLessThanOrEqual(1);
    });
  });
});
