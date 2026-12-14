/**
 * Invariant / property suite for the market-universe sync layer of the PolyKit
 * real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN).
 *
 * StreamerUniverse holds tracked-market registration, store cache loading,
 * Binance sigma/spot refresh, and the liquid-binary-market universe sync.
 * Its implicit contracts:
 *
 *   I1   registerTrackedMarket no-ops when yesTokenId or noTokenId is falsy
 *   I2   lastMid = round4((yesPrice + (bestAsk ?? yesPrice)) / 2) — bounded [0,1]
 *   I3   NO-side prices derived as round4(1 - bestAsk/bestBid); null when source null
 *   I4   Token mapping sets BOTH YES and NO entries in tokenToMarket
 *   I5   loadCachesFromStore clears fairValues + openTrades before reload
 *   I6   Fair value keys = condition_id.trim().toLowerCase()
 *   I7   syncOpenTradesCache stores only status='open' rows
 *   I8   Spot price only updated when Number.isFinite(p) && p > 0
 *   I9   passesCalibrationVolumeGate: strict 10k floor; starvation relaxes to 2.5k for 24h-72h
 *   I10  Universe capped at maxMarkets after starvation-aware sort
 *   I11  Brain task enqueue: no barrierSpec AND gate pass AND (no fv OR fv expiring <=3min)
 *
 * Counterexamples probed:
 *   - NaN/Infinity in yesPrice, volume24hr
 *   - Empty/falsy token IDs
 *   - Boundary volumes at exactly 10k and 2.5k
 *   - 23.99h / 24h / 72h / 72.01h expiry boundaries
 *   - bestAsk/bestBid at 0 and 1 extremes
 *   - Case/whitespace variance in condition IDs
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { StreamerUniverse } from '../poly-realtime-streamer-engine-universe';
import { parseCryptoBarrierSpec } from '../poly-realtime-streamer-quant';
import type { GammaBinaryMarket } from '../qwen-batch-runner';
import type { TrackedMarket, BrainTask } from '../poly-realtime-streamer-types';
import type { FairValueRow, PaperTradeRow } from '../sqlite-paper-store-types';

// Mock the logger to suppress output
const { loggerInfo } = vi.hoisted(() => ({ loggerInfo: vi.fn() }));
vi.mock('../../../shared/utils/logger', () => ({
  logger: { info: loggerInfo, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

// Mock external fetchers
vi.mock('../poly-realtime-streamer-ws', () => ({
  fetchBinance1mSigma: vi.fn().mockResolvedValue(0.001),
  fetchClobMarketMeta: vi.fn().mockResolvedValue(null),
}));

vi.mock('../qwen-batch-runner', () => ({
  fetchLiquidBinaryMarkets: vi.fn().mockResolvedValue([]),
}));

vi.mock('../poly-desk-inspector', () => ({
  inferMarketTheme: vi.fn().mockReturnValue('crypto'),
}));

vi.mock('../poly-realtime-streamer-handoff', () => ({
  DEFAULT_POLY_HANDOFF_PATH: '/tmp/test-handoff.json',
  readPolySessionHandoff: vi.fn().mockReturnValue({ consecutiveZeroTradeTurns: 0 }),
}));

// Mock parseCryptoBarrierSpec (default null; overridden per-test for barrier tests)
vi.mock('../poly-realtime-streamer-quant', async () => {
  const actual = await vi.importActual<typeof import('../poly-realtime-streamer-quant')>('../poly-realtime-streamer-quant');
  return {
    ...actual,
    parseCryptoBarrierSpec: vi.fn().mockReturnValue(null),
  };
});

const t0 = Date.UTC(2026, 11, 14, 12, 0, 0);

/** Internal-shape accessor for protected StreamerUniverse fields */
type UniverseInternals = {
  store: SqlitePaperStore;
  marketsByCondition: Map<string, TrackedMarket>;
  tokenToMarket: Map<string, { conditionId: string; side: 'YES' | 'NO' }>;
  fairValues: Map<string, FairValueRow>;
  openTrades: Map<string, PaperTradeRow>;
  brainQueue: BrainTask[];
  spotPrices: Record<'BTC' | 'ETH' | 'SOL', number>;
  sigma1m: Record<'BTC' | 'ETH' | 'SOL', number>;
  maxMarkets: number;
  loadCachesFromStore(now?: number): void;
  syncOpenTradesCache(): void;
  passesCalibrationVolumeGate(tm: TrackedMarket, now: number, starvation: boolean): boolean;
  refreshMarketUniverse(now?: number): Promise<void>;
};

/** Create a minimal GammaBinaryMarket for testing */
const mkMarket = (overrides: Partial<GammaBinaryMarket> = {}): GammaBinaryMarket => ({
  conditionId: 'cond-0x123',
  question: 'Will BTC > 100k?',
  description: 'BTC price at end of day',
  yesPrice: 0.55,
  noPrice: 0.45,
  volume24hr: 50_000,
  liquidity: 10_000,
  endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
  bestBid: 0.54,
  bestAsk: 0.56,
  yesTokenId: 'token-yes-001',
  noTokenId: 'token-no-001',
  ...overrides,
});

/** Create a minimal TrackedMarket for gate testing */
const mkTracked = (overrides: Partial<TrackedMarket> = {}): TrackedMarket => ({
  conditionId: 'cond-0x456',
  question: 'Test market',
  description: 'Test',
  endDateIso: new Date(t0 + 36 * 3_600_000).toISOString(),
  yesTokenId: 'token-y',
  noTokenId: 'token-n',
  theme: 'crypto',
  volume24hr: 15_000,
  liquidity: 5_000,
  yesBestBid: 0.54,
  yesBestAsk: 0.56,
  noBestBid: 0.44,
  noBestAsk: 0.46,
  lastMid: 0.55,
  lastUpdateAt: t0,
  midHistory: [{ ts: t0, mid: 0.55 }],
  barrierSpec: null,
  headlines: [],
  ...overrides,
});

describe('StreamerUniverse invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  let savedFetch: typeof global.fetch;

  beforeEach(() => {
    savedFetch = global.fetch;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-universe-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'test-store.db'));
    // Reset parseCryptoBarrierSpec mock to default (null) before each test
    vi.mocked(parseCryptoBarrierSpec).mockReturnValue(null);
  });

  afterEach(() => {
    global.fetch = savedFetch;
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const mkUniverse = (opts = {}): { universe: StreamerUniverse; s: UniverseInternals } => {
    const universe = new StreamerUniverse(store, { silentLogs: true, ...opts });
    return { universe, s: universe as unknown as UniverseInternals };
  };

  // ─── I1: Token completeness gate ─────────────────────────────────────────────

  describe('I1: registerTrackedMarket token completeness gate', () => {
    it('registers market when both token IDs present', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket();
      universe.registerTrackedMarket(m, t0);
      expect(s.marketsByCondition.has(m.conditionId)).toBe(true);
    });

    it('no-ops when yesTokenId is empty string', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesTokenId: '' });
      universe.registerTrackedMarket(m, t0);
      expect(s.marketsByCondition.size).toBe(0);
    });

    it('no-ops when noTokenId is null', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ noTokenId: null as any });
      universe.registerTrackedMarket(m, t0);
      expect(s.marketsByCondition.size).toBe(0);
    });

    it('no-ops when both token IDs undefined', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesTokenId: undefined, noTokenId: undefined });
      universe.registerTrackedMarket(m, t0);
      expect(s.marketsByCondition.size).toBe(0);
    });
  });

  // ─── I2: Mid computation bounded ─────────────────────────────────────────────

  describe('I2: lastMid computation bounded [0,1]', () => {
    it('mid = round4((yesPrice + bestAsk) / 2) when bestAsk present', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesPrice: 0.6, bestAsk: 0.7 });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      // round4((0.6 + 0.7) / 2) = round4(0.65) = 0.65
      expect(tm.lastMid).toBe(0.65);
    });

    it('mid = round4(yesPrice) when bestAsk is null', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesPrice: 0.42, bestAsk: null });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      // round4((0.42 + 0.42) / 2) = round4(0.42) = 0.42
      expect(tm.lastMid).toBe(0.42);
    });

    it('mid stays bounded when yesPrice = 0 and bestAsk = 0', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesPrice: 0, bestAsk: 0 });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      expect(tm.lastMid).toBe(0);
    });

    it('mid stays bounded when yesPrice = 1 and bestAsk = 1', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesPrice: 1, bestAsk: 1 });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      expect(tm.lastMid).toBe(1);
    });

    it('midHistory initialized with one entry', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket();
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      expect(tm.midHistory).toHaveLength(1);
      expect(tm.midHistory[0]).toEqual({ ts: t0, mid: tm.lastMid });
    });
  });

  // ─── I3: NO-side price derivation ────────────────────────────────────────────

  describe('I3: NO-side price derivation (no cross-side leakage)', () => {
    it('noBestBid = round4(1 - bestAsk) when bestAsk present', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ bestAsk: 0.6 });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      // round4(1 - 0.6) = 0.4
      expect(tm.noBestBid).toBe(0.4);
    });

    it('noBestAsk = round4(1 - bestBid) when bestBid present', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ bestBid: 0.55 });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      // round4(1 - 0.55) = 0.45
      expect(tm.noBestAsk).toBe(0.45);
    });

    it('noBestBid = null when bestAsk is null', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ bestAsk: null });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      expect(tm.noBestBid).toBeNull();
    });

    it('noBestAsk = null when bestBid is null', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ bestBid: null });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      expect(tm.noBestAsk).toBeNull();
    });

    it('NO-side prices bounded when bestAsk = 1 (noBestBid = 0)', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ bestAsk: 1 });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      expect(tm.noBestBid).toBe(0);
    });

    it('NO-side prices bounded when bestBid = 0 (noBestAsk = 1)', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ bestBid: 0 });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      expect(tm.noBestAsk).toBe(1);
    });
  });

  // ─── I4: Token mapping bidirectional ─────────────────────────────────────────

  describe('I4: token mapping sets BOTH YES and NO entries', () => {
    it('registers both YES and NO token mappings', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesTokenId: 'yes-tok', noTokenId: 'no-tok' });
      universe.registerTrackedMarket(m, t0);
      expect(s.tokenToMarket.get('yes-tok')).toEqual({ conditionId: m.conditionId, side: 'YES' });
      expect(s.tokenToMarket.get('no-tok')).toEqual({ conditionId: m.conditionId, side: 'NO' });
    });

    it('no token mapping when market not registered (I1 gate)', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesTokenId: '' });
      universe.registerTrackedMarket(m, t0);
      expect(s.tokenToMarket.size).toBe(0);
    });
  });

  // ─── I5-I6: Cache loading ────────────────────────────────────────────────────

  describe('I5-I6: loadCachesFromStore clears and normalizes', () => {
    it('clears fairValues before reload', () => {
      const { universe, s } = mkUniverse();
      // Pre-populate with stale data
      s.fairValues.set('stale', { condition_id: 'stale', expires_at: t0 } as any);
      s.loadCachesFromStore(t0);
      // Should not contain stale entry (store is empty)
      expect(s.fairValues.has('stale')).toBe(false);
    });

    it('normalizes fair value keys to lowercase trimmed', () => {
      const { universe, s } = mkUniverse();
      // Insert a fair value with mixed case
      const fv: FairValueRow = {
        condition_id: '  0xABC123  ',
        question: 'Test',
        yes_token_id: 'y',
        no_token_id: 'n',
        fair_prob_yes: 0.5,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: t0,
        expires_at: t0 + 60_000,
      };
      store.upsertFairValue(fv);
      s.loadCachesFromStore(t0);
      // Key should be trimmed and lowercased
      expect(s.fairValues.has('0xabc123')).toBe(true);
      expect(s.fairValues.get('0xabc123')?.condition_id).toBe('  0xABC123  ');
    });

    it('clears openTrades before reload', () => {
      const { universe, s } = mkUniverse();
      // Pre-populate with stale data
      s.openTrades.set('stale-trade', { id: 'stale-trade', status: 'open' });
      s.loadCachesFromStore(t0);
      expect(s.openTrades.has('stale-trade')).toBe(false);
    });
  });

  // ─── I7: Open trades cache scope ─────────────────────────────────────────────

  describe('I7: syncOpenTradesCache stores only open trades', () => {
    it('loads only status=open trades from store', () => {
      const { universe, s } = mkUniverse();
      // Insert an open trade via store.record (PaperTradeRecordInput format)
      store.record({
        id: 'open-1',
        marketId: 'm1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'invariant-test',
        confidence: 0.7,
        mode: 'active',
        createdAt: t0,
      });
      // Insert a trade then close it so status='closed'
      store.record({
        id: 'closed-1',
        marketId: 'm2',
        side: 'NO',
        sizeUsd: 20,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'invariant-test',
        confidence: 0.7,
        mode: 'active',
        createdAt: t0,
      });
      // Close the second trade
      store.markResolved('closed-1', {
        exitPrice: 0.7,
        pnl: 3.33,
        outcome: 'NO',
        resolutionSource: 'fixture',
        resolvedAt: t0 + 1000,
      });
      s.syncOpenTradesCache();
      expect(s.openTrades.has('open-1')).toBe(true);
      expect(s.openTrades.has('closed-1')).toBe(false);
    });
  });

  // ─── I8: Spot price validation ───────────────────────────────────────────────

  describe('I8: spot price only updated when finite and positive', () => {
    it('does not update spot when price is NaN', async () => {
      const { universe, s } = mkUniverse();
      s.spotPrices.BTC = 100_000;
      // Mock fetch to return NaN
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ price: 'NaN' }),
      });
      await (universe as any).refreshSigmaAndSpots();
      // Spot should remain unchanged (NaN rejected)
      expect(s.spotPrices.BTC).toBe(100_000);
    });

    it('does not update spot when price is zero', async () => {
      const { universe, s } = mkUniverse();
      s.spotPrices.ETH = 3000;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ price: '0' }),
      });
      await (universe as any).refreshSigmaAndSpots();
      expect(s.spotPrices.ETH).toBe(3000);
    });

    it('does not update spot when price is negative', async () => {
      const { universe, s } = mkUniverse();
      s.spotPrices.SOL = 150;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ price: '-10' }),
      });
      await (universe as any).refreshSigmaAndSpots();
      expect(s.spotPrices.SOL).toBe(150);
    });

    it('updates spot when price is finite and positive', async () => {
      const { universe, s } = mkUniverse();
      s.spotPrices.BTC = 0; // Will trigger fetch
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ price: '95000' }),
      });
      await (universe as any).refreshSigmaAndSpots();
      expect(s.spotPrices.BTC).toBe(95_000);
    });
  });

  // ─── I9: Calibration volume gate ─────────────────────────────────────────────

  describe('I9: passesCalibrationVolumeGate logic', () => {
    it('passes when volume >= 10k (non-starvation)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({ volume24hr: 10_000 });
      expect(s.passesCalibrationVolumeGate(tm, t0, false)).toBe(true);
    });

    it('fails when volume < 10k (non-starvation)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({ volume24hr: 9_999 });
      expect(s.passesCalibrationVolumeGate(tm, t0, false)).toBe(false);
    });

    it('fails when volume < 10k (starvation, but not daily-resolving)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({
        volume24hr: 5_000,
        endDateIso: new Date(t0 + 100 * 3_600_000).toISOString(), // 100h away, not daily
      });
      expect(s.passesCalibrationVolumeGate(tm, t0, true)).toBe(false);
    });

    it('passes when starvation + daily-resolving (24h-72h) + volume >= 2.5k', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({
        volume24hr: 2_500,
        endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(), // 48h away
      });
      expect(s.passesCalibrationVolumeGate(tm, t0, true)).toBe(true);
    });

    it('fails when starvation + daily-resolving but volume < 2.5k', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({
        volume24hr: 2_499,
        endDateIso: new Date(t0 + 48 * 3_600_000).toISOString(),
      });
      expect(s.passesCalibrationVolumeGate(tm, t0, true)).toBe(false);
    });

    it('fails when starvation + hoursLeft < 24 (too soon)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({
        volume24hr: 5_000,
        endDateIso: new Date(t0 + 23 * 3_600_000).toISOString(), // 23h away
      });
      expect(s.passesCalibrationVolumeGate(tm, t0, true)).toBe(false);
    });

    it('fails when starvation + hoursLeft > 72 (too far)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({
        volume24hr: 5_000,
        endDateIso: new Date(t0 + 73 * 3_600_000).toISOString(), // 73h away
      });
      expect(s.passesCalibrationVolumeGate(tm, t0, true)).toBe(false);
    });

    it('boundary: exactly 24h passes (starvation)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({
        volume24hr: 3_000,
        endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
      });
      expect(s.passesCalibrationVolumeGate(tm, t0, true)).toBe(true);
    });

    it('boundary: exactly 72h passes (starvation)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({
        volume24hr: 3_000,
        endDateIso: new Date(t0 + 72 * 3_600_000).toISOString(),
      });
      expect(s.passesCalibrationVolumeGate(tm, t0, true)).toBe(true);
    });

    it('fails when endDateIso is null', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({
        volume24hr: 5_000,
        endDateIso: null,
      });
      expect(s.passesCalibrationVolumeGate(tm, t0, true)).toBe(false);
    });
  });

  // ─── I10: Universe cap ───────────────────────────────────────────────────────

  describe('I10: universe capped at maxMarkets', () => {
    it('caps universe at maxMarkets after sort', async () => {
      const { universe, s } = mkUniverse({ maxMarkets: 3 });
      const markets: GammaBinaryMarket[] = Array.from({ length: 10 }, (_, i) =>
        mkMarket({
          conditionId: `cond-${i}`,
          yesTokenId: `yes-${i}`,
          noTokenId: `no-${i}`,
          volume24hr: 10_000 + i * 1000,
        }),
      );
      (universe as any).marketFetcher = () => Promise.resolve(markets);
      await s.refreshMarketUniverse(t0);
      expect(s.marketsByCondition.size).toBe(3);
    });

    it('sorts by volume descending (non-starvation)', async () => {
      const { universe, s } = mkUniverse({ maxMarkets: 2 });
      const markets: GammaBinaryMarket[] = [
        mkMarket({ conditionId: 'low', yesTokenId: 'y1', noTokenId: 'n1', volume24hr: 5_000 }),
        mkMarket({ conditionId: 'high', yesTokenId: 'y2', noTokenId: 'n2', volume24hr: 50_000 }),
        mkMarket({ conditionId: 'mid', yesTokenId: 'y3', noTokenId: 'n3', volume24hr: 20_000 }),
      ];
      (universe as any).marketFetcher = () => Promise.resolve(markets);
      await s.refreshMarketUniverse(t0);
      // Should have high and mid (top 2 by volume), not low
      expect(s.marketsByCondition.has('high')).toBe(true);
      expect(s.marketsByCondition.has('mid')).toBe(true);
      expect(s.marketsByCondition.has('low')).toBe(false);
    });
  });

  // ─── I11: Brain task enqueue conditions ──────────────────────────────────────

  describe('I11: brain task enqueue conditions', () => {
    it('enqueues task when no barrierSpec, gate passes, no fair value', async () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ volume24hr: 15_000 });
      (universe as any).marketFetcher = () => Promise.resolve([m]);
      await s.refreshMarketUniverse(t0);
      // Should enqueue brain task (no fv, gate passes)
      expect(s.brainQueue.length).toBeGreaterThan(0);
      expect(s.brainQueue[0].conditionId).toBe(m.conditionId);
      expect(s.brainQueue[0].priority).toBe(3);
    });

    it('does not enqueue when barrierSpec present', async () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ volume24hr: 15_000 });
      (universe as any).marketFetcher = () => Promise.resolve([m]);
      // Override the module-level mock to return a barrier spec
      vi.mocked(parseCryptoBarrierSpec).mockReturnValue({
        asset: 'BTC',
        strike: 100_000,
        direction: 'ABOVE',
        hoursLeft: 48,
        isTouchBarrier: false,
      });
      await s.refreshMarketUniverse(t0);
      // Should NOT enqueue (barrierSpec present)
      expect(s.brainQueue.length).toBe(0);
    });

    it('does not enqueue when volume gate fails', async () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ volume24hr: 5_000 }); // Below 10k
      (universe as any).marketFetcher = () => Promise.resolve([m]);
      await s.refreshMarketUniverse(t0);
      // Should NOT enqueue (gate fails)
      expect(s.brainQueue.length).toBe(0);
    });

    it('does not enqueue when fair value exists and not expiring soon', async () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ volume24hr: 15_000 });
      // Insert a fair value that expires far in the future
      const fv: FairValueRow = {
        condition_id: m.conditionId,
        question: m.question,
        yes_token_id: m.yesTokenId!,
        no_token_id: m.noTokenId!,
        fair_prob_yes: 0.5,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: t0,
        expires_at: t0 + 10 * 60_000, // 10 minutes from now (> 3 min threshold)
      };
      store.upsertFairValue(fv);
      // refreshMarketUniverse does NOT call loadCachesFromStore internally —
      // the live loop calls it elsewhere. Load caches explicitly for the test.
      s.loadCachesFromStore(t0);
      (universe as any).marketFetcher = () => Promise.resolve([m]);
      await s.refreshMarketUniverse(t0);
      // Should NOT enqueue (fv exists and not expiring soon)
      expect(s.brainQueue.length).toBe(0);
    });

    it('enqueues when fair value expiring within 3 minutes', async () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ volume24hr: 15_000 });
      // Insert a fair value that expires soon
      const fv: FairValueRow = {
        condition_id: m.conditionId,
        question: m.question,
        yes_token_id: m.yesTokenId!,
        no_token_id: m.noTokenId!,
        fair_prob_yes: 0.5,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'crypto',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: t0,
        expires_at: t0 + 2 * 60_000, // 2 minutes from now (< 3 min threshold)
      };
      store.upsertFairValue(fv);
      // Load caches so the fair value is available for the enqueue check
      s.loadCachesFromStore(t0);
      (universe as any).marketFetcher = () => Promise.resolve([m]);
      await s.refreshMarketUniverse(t0);
      // Should enqueue (fv expiring soon)
      expect(s.brainQueue.length).toBeGreaterThan(0);
    });
  });

  // ─── Counterexample: NaN/Infinity in inputs ──────────────────────────────────

  describe('Counterexamples: NaN/Infinity inputs', () => {
    it('handles NaN in yesPrice gracefully (mid becomes NaN, not crash)', () => {
      const { universe, s } = mkUniverse();
      const m = mkMarket({ yesPrice: NaN, bestAsk: 0.5 });
      universe.registerTrackedMarket(m, t0);
      const tm = s.marketsByCondition.get(m.conditionId)!;
      // round4((NaN + 0.5) / 2) = NaN, but should not crash
      expect(tm.lastMid).toBeNaN();
    });

    it('handles Infinity in volume24hr (gate still works)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({ volume24hr: Infinity });
      expect(s.passesCalibrationVolumeGate(tm, t0, false)).toBe(true);
    });

    it('handles negative volume (gate fails)', () => {
      const { universe, s } = mkUniverse();
      const tm = mkTracked({ volume24hr: -1000 });
      expect(s.passesCalibrationVolumeGate(tm, t0, false)).toBe(false);
    });
  });
});
