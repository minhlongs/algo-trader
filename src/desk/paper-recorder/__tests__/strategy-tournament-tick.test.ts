/**
 * Unit tests for strategy-tournament-tick.ts
 *
 * Deterministic coverage for `runTournamentTick`:
 * - Happy path: MTM/CLV marking, book cache, fee math, leaderboard integration
 * - Auto-exit: >=95c TP harvest with autoExit=true, alert emission
 * - Exit alerts: TAKE_PROFIT (>=93c or capturedRatio>=0.72 && pnl>=8), STOP_LOSS_WARNING (CLV<=-1200 or drawdown<=-25%), CAPITAL_ROTATION (held>=12h/18h + conditions)
 * - Edge cases: missing market metadata, empty books, invalid trades (entry=0, size=0), shadow mode exclusion
 * - Book cache: unique markets fetched once, Promise.allSettled resilience
 * - Resolution integration: resolveOpenPaperTrades called with injected fetcher
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { runTournamentTick } from '../strategy-tournament-tick';
import type { ClobMarketMeta } from '../poly-desk-inspector';
import type { MarketResolution } from '../resolution-tracker';

describe('strategy-tournament-tick', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 12, 10, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tournament-tick-'));
    dbPath = path.join(tmpDir, 'test.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeClobMarket = (cid: string, question = 'Will Bank of England hold rates?'): ClobMarketMeta => ({
    condition_id: cid,
    question,
    tokens: [
      { token_id: `${cid}-yes`, outcome: 'Yes' },
      { token_id: `${cid}-no`, outcome: 'No' },
    ],
  });

  const makeBook = (bestBid: number, bestAsk: number) => ({
    bids: [{ price: bestBid.toFixed(2), size: '500' }],
    asks: [{ price: bestAsk.toFixed(2), size: '500' }],
  });

  describe('runTournamentTick — happy path MTM/CLV marking', () => {
    it('marks open trades with MTM price, P&L, and CLV bps', async () => {
      store.record({
        id: 'tick-1',
        marketId: '0xtick',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.75,
        theme: 'central-banks',
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.55, 0.57);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.mtmMarked).toBe(1);
      expect(report.autoExited).toBe(0);

      const trade = store.get('tick-1')!;
      expect(trade.mtm_price).toBeGreaterThan(0);
      expect(trade.mtm_pnl).toBeGreaterThan(0); // profitable (exit > entry)
      expect(trade.clv_bps).toBeGreaterThan(0); // mid > entry
      expect(trade.mtm_updated_at).toBe(t0 + 60_000);
    });

    it('computes CLV bps correctly (mid - entry) * 10000', async () => {
      store.record({
        id: 'tick-clv',
        marketId: '0xclv',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.5,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.8,
        createdAt: t0,
      });

      // Book: bid=0.48, ask=0.52 → mid=0.50 → CLV=0 bps
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.48, 0.52);

      await runTournamentTick(store, {
        now: t0 + 30_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      const trade = store.get('tick-clv')!;
      expect(trade.clv_bps).toBe(0); // mid=0.50, entry=0.50 → 0 bps
    });

    it('handles YES vs NO side selection correctly', async () => {
      store.record({
        id: 'tick-no',
        marketId: '0xno',
        side: 'NO',
        sizeUsd: 30,
        entryPrice: 0.3,
        strategy: 'barrier-vol-quant',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      let fetchedTokenId = '';
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async (tokenId: string) => {
        fetchedTokenId = tokenId;
        return makeBook(0.42, 0.44);
      };

      await runTournamentTick(store, {
        now: t0 + 45_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(fetchedTokenId).toBe('0xno-no'); // NO token selected
    });

    it('uses book cache for duplicate markets (fetches once per unique market)', async () => {
      store.record({
        id: 'tick-cache-1',
        marketId: '0xcached',
        side: 'YES',
        sizeUsd: 25,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });
      store.record({
        id: 'tick-cache-2',
        marketId: '0xcached', // same market
        side: 'NO',
        sizeUsd: 20,
        entryPrice: 0.45,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: t0 + 1000,
      });

      let marketFetchCount = 0;
      const clobMarketFetcher = async (cid: string) => {
        marketFetchCount++;
        return makeClobMarket(cid);
      };
      const clobBookFetcher = async () => makeBook(0.55, 0.57);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(marketFetchCount).toBe(1); // only 1 market fetched despite 2 trades
      expect(report.mtmMarked).toBe(2); // both trades marked
    });
  });

  describe('runTournamentTick — auto-exit TP >=95c', () => {
    it('auto-exits trade when liqPrice >=0.95 and autoExit=true', async () => {
      store.record({
        id: 'tick-autotp',
        marketId: '0xautotp',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: t0,
      });

      // Book: bid=0.96, ask=0.97 → liqPrice will be >=0.95 after fee
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.96, 0.97);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        autoExit: true,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.autoExited).toBe(1);
      const trade = store.get('tick-autotp')!;
      expect(trade.status).toBe('closed');
      expect(trade.exit_reason).toBe('auto-tp-95c');
      // PM-LIVE-V5TIE: the closed row must carry the realized closing line, not
      // a stale pre-close mark. Book mid = (0.96 + 0.97)/2 = 0.965, entry 0.40
      // -> (0.965 - 0.40) * 10_000 = +5650 bps.
      //
      // Note this path is redundant by construction: `updateTradeMtm` runs just
      // before the close and writes the identical value while the row is still
      // open, so this assertion holds even if the close path stops passing its
      // mid. It pins the observable ledger contract, not the plumbing — the
      // paths that genuinely need the mid are the ones that close WITHOUT a
      // preceding mark (closeTradeEarlyLive, executeVerifiedEarlyExit), and
      // those are pinned in poly-realtime-streamer.test.ts.
      expect(trade.clv_bps).toBe(5650);
      expect(report.exitAlerts).toHaveLength(1);
      expect(report.exitAlerts[0].signal).toBe('AUTO_EXITED_TP');
    });

    it('does NOT auto-exit when autoExit=false (default)', async () => {
      store.record({
        id: 'tick-noauto',
        marketId: '0xnoauto',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.8,
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.96, 0.97);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        autoExit: false,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.autoExited).toBe(0);
      const trade = store.get('tick-noauto')!;
      expect(trade.status).toBe('open');
    });

    it('emits TAKE_PROFIT alert when liqPrice >=0.93 (no auto-exit)', async () => {
      store.record({
        id: 'tick-tp93',
        marketId: '0xtp93',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'barrier-vol-quant',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      // Book: bid=0.94, ask=0.95 → liqPrice ~0.93-0.94 (fee-adjusted)
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.94, 0.95);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        autoExit: false,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.autoExited).toBe(0);
      expect(report.exitAlerts.some((a) => a.signal === 'TAKE_PROFIT')).toBe(true);
      const trade = store.get('tick-tp93')!;
      expect(trade.status).toBe('open'); // not closed, only alert
    });
  });

  describe('runTournamentTick — STOP_LOSS_WARNING', () => {
    it('emits STOP_LOSS_WARNING when CLV <= -1200 bps', async () => {
      store.record({
        id: 'tick-sl-clv',
        marketId: '0xslclv',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.6,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: t0,
      });

      // Book: bid=0.45, ask=0.47 → mid=0.46 → CLV=(0.46-0.6)*10000=-1400 bps
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.45, 0.47);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.exitAlerts.some((a) => a.signal === 'STOP_LOSS_WARNING')).toBe(true);
      const alert = report.exitAlerts.find((a) => a.signal === 'STOP_LOSS_WARNING')!;
      expect(alert.clvBps).toBeLessThanOrEqual(-1200);
    });

    it('emits STOP_LOSS_WARNING when relative drawdown <= -25% (CLV > -1200)', async () => {
      store.record({
        id: 'tick-sl-drawdown',
        marketId: '0xsldraw',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.6, // higher entry to make CLV less negative
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.8,
        createdAt: t0,
      });

      // To isolate the drawdown branch (else-clause after CLV check), need:
      // 1. CLV > -1200 bps (so the CLV branch doesn't fire)
      // 2. Relative drawdown <= -25% (mtmPnl / size_usd <= -0.25)
      //
      // With entry=0.6, bid=0.44, ask=0.56:
      // - mid=0.50 → CLV=(0.50-0.60)*10000=-1000 bps (above -1200, CLV branch skipped)
      // - exitBidBase=0.44, fee-adjusted liqPrice≈0.4387
      // - mtmPnl = (0.4387/0.6 - 1)*100 = -26.9% → drawdown <= -0.25 ✓
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.44', size: '500' }],
        asks: [{ price: '0.56', size: '500' }],
      });

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.exitAlerts.some((a) => a.signal === 'STOP_LOSS_WARNING')).toBe(true);
      const alert = report.exitAlerts.find((a) => a.signal === 'STOP_LOSS_WARNING')!;
      expect(alert.note).toContain('Relative drawdown');
    });
  });

  describe('runTournamentTick — CAPITAL_ROTATION', () => {
    it('emits CAPITAL_ROTATION when held >=12h and capturedRatio >=0.55 and mtmPnl >=3', async () => {
      store.record({
        id: 'tick-rotation-12h',
        marketId: '0xrot12',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'barrier-vol-quant',
        source: 'unit-test',
        confidence: 0.7,
        theme: 'central-banks',
        estProb: 0.4,
        createdAt: t0,
      });

      // Book: bid=0.75, ask=0.77 → mid=0.76
      // capturedRatio ≈ 0.576 (margin 0.026 above 0.55 threshold), mtmPnl ≈ $43.2
      // liqPrice ≈ 0.7455 (stays below 0.93 TAKE_PROFIT threshold)
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.75, 0.77);

      const now = t0 + 12 * 3_600_000; // 12 hours later
      const report = await runTournamentTick(store, {
        now,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.exitAlerts.some((a) => a.signal === 'CAPITAL_ROTATION')).toBe(true);
      const alert = report.exitAlerts.find((a) => a.signal === 'CAPITAL_ROTATION')!;
      expect(alert.note).toContain('Held 12.0h');
    });

    it('emits CAPITAL_ROTATION when held >=12h and isUntagged (no theme or est_prob)', async () => {
      store.record({
        id: 'tick-rotation-untagged',
        marketId: '0xrotuntagged',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: t0,
        // theme omitted → untagged
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.55, 0.57);

      const now = t0 + 12 * 3_600_000; // 12 hours later
      const report = await runTournamentTick(store, {
        now,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.exitAlerts.some((a) => a.signal === 'CAPITAL_ROTATION')).toBe(true);
      const alert = report.exitAlerts.find((a) => a.signal === 'CAPITAL_ROTATION')!;
      expect(alert.note).toContain('untagged legacy');
    });

    it('does NOT emit CAPITAL_ROTATION for shadow mode trades', async () => {
      store.record({
        id: 'tick-rotation-shadow',
        marketId: '0xrotshadow',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.8,
        theme: 'central-banks',
        estProb: 0.4,
        mode: 'shadow',
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.70, 0.72);

      const now = t0 + 12 * 3_600_000;
      const report = await runTournamentTick(store, {
        now,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.exitAlerts.some((a) => a.signal === 'CAPITAL_ROTATION')).toBe(false);
    });
  });

  describe('runTournamentTick — edge cases & missing data', () => {
    it('skips trades when market metadata is null', async () => {
      store.record({
        id: 'tick-null-meta',
        marketId: '0xnull',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      const clobMarketFetcher = async () => null;
      const clobBookFetcher = async () => makeBook(0.55, 0.57);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.mtmMarked).toBe(0);
      const trade = store.get('tick-null-meta')!;
      expect(trade.mtm_price).toBeNull();
    });

    it('skips trades when book has no bids or asks', async () => {
      store.record({
        id: 'tick-empty-book',
        marketId: '0xempty',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.8,
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({ bids: [], asks: [] });

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.mtmMarked).toBe(0);
    });

    it('skips trades with invalid entry_price=0 (legacy corrupted rows)', async () => {
      // Insert corrupted row via raw SQL (record() now rejects invalid economics)
      const { DatabaseSync } = await import('node:sqlite');
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare(
          `INSERT INTO paper_trades_v3
           (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at, venue, mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 'polymarket', 'active')`,
        )
        .run('tick-corrupt-entry', '0xcorrupt', 'YES', 50, 0, 'barrier-vol-quant', 'unit-test', 0.75, t0);
      raw.close();

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.55, 0.57);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.mtmMarked).toBe(0); // skipped
    });

    it('handles Promise.allSettled resilience (one market fails, others succeed)', async () => {
      store.record({
        id: 'tick-resilient-1',
        marketId: '0xfail',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });
      store.record({
        id: 'tick-resilient-2',
        marketId: '0xsuccess',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.45,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: t0 + 1000,
      });

      const clobMarketFetcher = async (cid: string) => {
        if (cid === '0xfail') throw new Error('Network timeout');
        return makeClobMarket(cid);
      };
      const clobBookFetcher = async () => makeBook(0.55, 0.57);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher: async () => null,
      });

      expect(report.mtmMarked).toBe(1); // only the successful market marked
    });
  });

  describe('runTournamentTick — integration with resolution tracker', () => {
    it('calls resolveOpenPaperTrades with injected fetcher', async () => {
      store.record({
        id: 'tick-resolve',
        marketId: '0xresolve',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      let resolutionFetcherCalled = false;
      const resolutionFetcher = async (cid: string): Promise<MarketResolution | null> => {
        resolutionFetcherCalled = true;
        return { outcome: 'YES', settledAt: t0 + 120_000 };
      };

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.55, 0.57);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher,
      });

      expect(resolutionFetcherCalled).toBe(true);
      expect(report.resolution.checked).toBe(1);
      expect(report.resolution.resolved).toBe(1);
    });

    it('includes resolution report in tick report', async () => {
      store.record({
        id: 'tick-res-report',
        marketId: '0xresreport',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.8,
        createdAt: t0,
      });

      const resolutionFetcher = async () => null; // still open
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => makeBook(0.55, 0.57);

      const report = await runTournamentTick(store, {
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher,
      });

      expect(report.resolution).toBeDefined();
      expect(report.resolution.checked).toBe(1);
      expect(report.resolution.stillOpen).toBe(1);
    });
  });

  describe('runTournamentTick — leaderboard integration', () => {
    it('returns leaderboard with all 8 strategy arms', async () => {
      const clobMarketFetcher = async () => null;
      const clobBookFetcher = async () => null;
      const resolutionFetcher = async () => null;

      const report = await runTournamentTick(store, {
        now: t0,
        clobMarketFetcher,
        clobBookFetcher,
        resolutionFetcher,
      });

      expect(report.leaderboard).toHaveLength(9);
      expect(report.leaderboard.every((entry) => entry.name)).toBe(true);
    });

    it('propagates timestamp from now option', async () => {
      const now = t0 + 60_000;
      const report = await runTournamentTick(store, {
        now,
        clobMarketFetcher: async () => null,
        clobBookFetcher: async () => null,
        resolutionFetcher: async () => null,
      });

      expect(report.timestamp).toBe(new Date(now).toISOString());
    });
  });
});