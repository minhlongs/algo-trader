/**
 * poly-desk-cockpit-data.invariant.test.ts — Invariant & Property Tests for
 * the Read-Only Bloomberg Web Cockpit Snapshot Builder (poly-desk-cockpit-data.ts).
 *
 * EVERGREEN-INVARIANT-POLY-DESK-COCKPIT-DATA: hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-desk-cockpit-data.ts):
 *  I1  Read-only contract: never creates missing DB files or directories on disk.
 *  I2  liveTradingEnabled always false (hardcoded literal).
 *  I3  finiteOr sanitization: all numeric fields finite or fallback (no NaN/Infinity).
 *  I4  Position view hygiene: entryPrice/sizeUsd finite, mtmPrice/clvBps null-or-finite,
 *      mtmPnl finite & rounded to 2 decimals, shortId truncated to 8 chars.
 *  I5  Scorecard hygiene: all fields finite, brierScore null-or-finite.
 *  I6  Handoff sanitization: sessionSeq/consecutiveZeroTradeTurns finite, strings non-null.
 *  I7  HyperForest portfolio: available flag matches file existence, cashBalanceUsd finite
 *      & rounded to 2 decimals, openPositions/tradeHistoryCount non-negative integers.
 *  I8  Watchdog staleness: status 'STALE' when timestampIso missing or >120s old.
 *  I9  Position sort order: positions sorted by clvBps descending (null => -9999).
 *  I10 Mentor pillars: always 5 lines (slice(1) drops header from 6-line output).
 *  I11 Glossary extraction: decodes posture mode + handoff summary for signal codes.
 *  I12 Multi-asset summary: undefined when no multi-asset-latest.json in dataDir.
 *  I13 Counterexample: NaN/Infinity in DB fields sanitized to fallback (0 for most).
 *  I14 Counterexample: missing handoff file => fallback defaults (sessionSeq=0, lastMode='watch').
 *  I15 Counterexample: missing DB => empty positions/strategies, posture from zero PnL.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDeskCockpitSnapshot, resolveLivePolyPaths } from '../poly-desk-cockpit-data';
import { SqlitePaperStore } from '../sqlite-paper-store';

describe('poly-desk-cockpit-data (Read-Only Cockpit Snapshot Invariants)', () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  function setupFixture(overrides?: {
    withDb?: boolean;
    withHandoff?: boolean;
    withHyperforest?: boolean;
    withWatchdog?: boolean;
    withMultiAsset?: boolean;
    trades?: Array<{
      id: string;
      side: 'YES' | 'NO';
      entryPrice: number;
      sizeUsd: number;
      mtmPrice?: number | null;
      mtmPnl?: number | null;
      clvBps?: number | null;
    }>;
  }): { dbPath: string; hfPath: string; handoffPath: string; watchdogPath: string } {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-inv-'));
    const dbPath = path.join(tmpDir, 'paper-trades.db');
    const handoffPath = path.join(tmpDir, 'poly-next-input.json');
    const hfPath = path.join(tmpDir, 'paper_portfolio.json');
    const watchdogPath = path.join(tmpDir, 'watchdog-status.json');

    const withDb = overrides?.withDb !== false;
    const withHandoff = overrides?.withHandoff !== false;
    const withHyperforest = overrides?.withHyperforest !== false;
    const withWatchdog = overrides?.withWatchdog !== false;
    const withMultiAsset = overrides?.withMultiAsset !== false;

    if (withDb) {
      const store = new SqlitePaperStore(dbPath);
      store.seedStrategies([
        { name: 'cross-venue-price-transfer', ruleDirective: 'Non-candle L2 transfer' },
        { name: 'news-catalyst-calibration', ruleDirective: 'Primary oracle catalyst' },
      ]);

      const trades = overrides?.trades ?? [
        {
          id: 'paper-1700000000-test01',
          side: 'YES' as const,
          entryPrice: 0.42,
          sizeUsd: 25,
          mtmPrice: 0.56,
          mtmPnl: 4.1,
          clvBps: 210,
        },
      ];

      for (const t of trades) {
        store.record({
          id: t.id,
          createdAt: Date.now(),
          marketId: 'mkt-1',
          thesis: 'Will test market resolve YES?',
          side: t.side,
          entryPrice: t.entryPrice,
          sizeUsd: t.sizeUsd,
          confidence: 0.72,
          source: 'test-fixture',
          strategy: 'cross-venue-price-transfer',
          theme: 'macro',
          mode: 'active',
        });
        if (t.mtmPrice != null && t.mtmPnl != null) {
          store.updateTradeMtm(t.id, {
            mtmPrice: t.mtmPrice,
            mtmPnl: t.mtmPnl,
            clvBps: t.clvBps ?? 0,
            updatedAt: Date.now(),
          });
        }
      }
      store.close();
    }

    if (withHandoff) {
      fs.writeFileSync(
        handoffPath,
        JSON.stringify({
          sessionSeq: 530,
          lastMode: 'deep-tournament',
          lastSummary: 'AN_BINH VETO TUYET_DIA test summary',
          firstSafeStep: 'Run paper-ledger watch --top 2',
          consecutiveZeroTradeTurns: 12,
          updatedAt: '2026-12-11T16:30:00.000Z',
        }),
      );
    }

    if (withHyperforest) {
      fs.writeFileSync(
        hfPath,
        JSON.stringify({
          cash_balance: 50000,
          positions: { 'BTC/USDT': { qty: 0.1 } },
          trade_history: [{ id: 1 }],
        }),
      );
    }

    if (withWatchdog) {
      fs.writeFileSync(
        watchdogPath,
        JSON.stringify({
          status: 'HEALTHY',
          restartsLastHourTotal: 2,
          failClosedTriggered: false,
          timestampIso: new Date().toISOString(),
        }),
      );
    }

    if (withMultiAsset) {
      const latestPath = path.join(tmpDir, 'multi-asset-latest.json');
      fs.writeFileSync(
        latestPath,
        JSON.stringify({
          timestampIso: new Date().toISOString(),
          liveTradingEnabled: false,
          dataMode: 'DEMO_FIXTURE',
          regime: {
            source: 'local-fallback',
            state: 'LOW_VOL_BULL',
            crisisProb: 0.1,
            sizingMultiplier: 1.0,
          },
          allocation: {
            liveTradingEnabled: false,
            globalDailyPnlUsd: 0,
            globalFloorUsd: 100,
            regimeState: 'LOW_VOL_BULL',
            postureMode: 'CHINH_CHIEN',
            totalWeight: 1.0,
            sleeves: [],
          },
          fundingBasis: {
            source: 'local-fallback',
            symbol: 'BTC',
            shortVenueId: 'binance',
            longVenueId: 'bybit',
            netAnnualYield: 0.05,
            status: 'HOLD',
          },
          statArbPair: {
            source: 'local-fallback',
            pair: 'BTC/ETH',
            beta: 1.0,
            spreadError: 0.01,
            zScore: 0.5,
            halfLifeBars: 10,
            signal: 'NEUTRAL',
          },
          actionableCount: 1,
        }),
      );
    }

    return { dbPath, hfPath, handoffPath, watchdogPath };
  }

  describe('I1: Read-Only Contract', () => {
    it('never creates missing DB files or directories on disk', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-ro-'));
      const missingDb = path.join(tmpDir, 'nested', 'does-not-exist.db');
      const snap = buildDeskCockpitSnapshot({
        dbPath: missingDb,
        hyperforestPath: path.join(tmpDir, 'missing.json'),
      });

      expect(fs.existsSync(missingDb)).toBe(false);
      expect(fs.existsSync(path.dirname(missingDb))).toBe(false);
      expect(snap.scorecard.open).toBe(0);
      expect(snap.positions).toEqual([]);
    });

    it('never creates missing handoff or hyperforest files', () => {
      const { dbPath, hfPath } = setupFixture({ withHandoff: false, withHyperforest: false });
      buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(fs.existsSync(hfPath)).toBe(false);
      // Handoff path should not be created either
      const handoffPath = path.join(path.dirname(dbPath), 'poly-next-input.json');
      expect(fs.existsSync(handoffPath)).toBe(false);
    });
  });

  describe('I2: liveTradingEnabled Always False', () => {
    it('hardcoded false in all code paths', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });
      expect(snap.liveTradingEnabled).toBe(false);
    });

    it('false even when DB missing', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-ro-'));
      const missingDb = path.join(tmpDir, 'missing.db');
      const snap = buildDeskCockpitSnapshot({
        dbPath: missingDb,
        hyperforestPath: path.join(tmpDir, 'missing.json'),
      });
      expect(snap.liveTradingEnabled).toBe(false);
    });
  });

  describe('I3: finiteOr Sanitization', () => {
    it('all numeric scorecard fields finite (no NaN/Infinity)', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(Number.isFinite(snap.scorecard.total)).toBe(true);
      expect(Number.isFinite(snap.scorecard.open)).toBe(true);
      expect(Number.isFinite(snap.scorecard.closed)).toBe(true);
      expect(Number.isFinite(snap.scorecard.winRate)).toBe(true);
      expect(Number.isFinite(snap.scorecard.dailyRealizedPnl)).toBe(true);
      expect(Number.isFinite(snap.scorecard.totalRealizedPnl)).toBe(true);
      expect(Number.isFinite(snap.scorecard.openMtmPnl)).toBe(true);
      expect(Number.isFinite(snap.scorecard.totalOpenExposureUsd)).toBe(true);
      expect(snap.scorecard.brierScore === null || Number.isFinite(snap.scorecard.brierScore)).toBe(true);
    });

    it('all numeric position fields finite', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      for (const pos of snap.positions) {
        expect(Number.isFinite(pos.entryPrice)).toBe(true);
        expect(Number.isFinite(pos.sizeUsd)).toBe(true);
        expect(pos.mtmPrice === null || Number.isFinite(pos.mtmPrice)).toBe(true);
        expect(Number.isFinite(pos.mtmPnl)).toBe(true);
        expect(pos.clvBps === null || Number.isFinite(pos.clvBps)).toBe(true);
      }
    });

    it('all numeric strategy fields finite', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      for (const strat of snap.strategies) {
        expect(Number.isFinite(strat.kellyMultiplier)).toBe(true);
        expect(Number.isFinite(strat.alpha)).toBe(true);
        expect(Number.isFinite(strat.beta)).toBe(true);
        expect(Number.isFinite(strat.generation)).toBe(true);
      }
    });
  });

  describe('I4: Position View Hygiene', () => {
    it('shortId truncated to 8 chars', () => {
      const { dbPath, hfPath } = setupFixture({
        trades: [{ id: 'paper-1700000000-verylongid123', side: 'YES', entryPrice: 0.5, sizeUsd: 10 }],
      });
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.positions[0].shortId.length).toBeLessThanOrEqual(8);
    });

    it('mtmPnl rounded to 2 decimals', () => {
      const { dbPath, hfPath } = setupFixture({
        trades: [{
          id: 'paper-1700000000-test01',
          side: 'YES',
          entryPrice: 0.42,
          sizeUsd: 25,
          mtmPrice: 0.56,
          mtmPnl: 4.123456,
          clvBps: 210,
        }],
      });
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      const pnl = snap.positions[0].mtmPnl;
      expect(pnl).toBe(Math.round(pnl * 100) / 100);
    });

    it('side uppercased', () => {
      const { dbPath, hfPath } = setupFixture({
        trades: [{ id: 'paper-1700000000-test01', side: 'YES', entryPrice: 0.5, sizeUsd: 10 }],
      });
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.positions[0].side).toBe('YES');
    });
  });

  describe('I5: Scorecard Hygiene', () => {
    it('brierScore null-or-finite', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.scorecard.brierScore === null || Number.isFinite(snap.scorecard.brierScore)).toBe(true);
    });

    it('all counts non-negative', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.scorecard.total).toBeGreaterThanOrEqual(0);
      expect(snap.scorecard.open).toBeGreaterThanOrEqual(0);
      expect(snap.scorecard.closed).toBeGreaterThanOrEqual(0);
    });
  });

  describe('I6: Handoff Sanitization', () => {
    it('sessionSeq and consecutiveZeroTradeTurns finite', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(Number.isFinite(snap.handoff.sessionSeq)).toBe(true);
      expect(Number.isFinite(snap.handoff.consecutiveZeroTradeTurns)).toBe(true);
    });

    it('all string fields non-null', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(typeof snap.handoff.lastMode).toBe('string');
      expect(typeof snap.handoff.lastSummary).toBe('string');
      expect(typeof snap.handoff.firstSafeStep).toBe('string');
      expect(typeof snap.handoff.updatedAt).toBe('string');
    });
  });

  describe('I7: HyperForest Portfolio', () => {
    it('available flag matches file existence', () => {
      const { dbPath } = setupFixture({ withHyperforest: true });
      const hfPath = path.join(path.dirname(dbPath), 'paper_portfolio.json');
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.hyperforest.available).toBe(true);
    });

    it('available=false when file missing', () => {
      const { dbPath } = setupFixture({ withHyperforest: false });
      const hfPath = path.join(path.dirname(dbPath), 'missing.json');
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.hyperforest.available).toBe(false);
      expect(snap.hyperforest.cashBalanceUsd).toBe(0);
      expect(snap.hyperforest.openPositions).toBe(0);
      expect(snap.hyperforest.tradeHistoryCount).toBe(0);
    });

    it('cashBalanceUsd finite & rounded to 2 decimals', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(Number.isFinite(snap.hyperforest.cashBalanceUsd)).toBe(true);
      expect(snap.hyperforest.cashBalanceUsd).toBe(Math.round(snap.hyperforest.cashBalanceUsd * 100) / 100);
    });

    it('openPositions and tradeHistoryCount non-negative integers', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(Number.isInteger(snap.hyperforest.openPositions)).toBe(true);
      expect(snap.hyperforest.openPositions).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(snap.hyperforest.tradeHistoryCount)).toBe(true);
      expect(snap.hyperforest.tradeHistoryCount).toBeGreaterThanOrEqual(0);
    });
  });

  describe('I8: Watchdog Staleness', () => {
    it('status STALE when timestampIso missing', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-wd-'));
      const dbPath = path.join(tmpDir, 'paper-trades.db');
      const watchdogPath = path.join(tmpDir, 'watchdog-status.json');

      const store = new SqlitePaperStore(dbPath);
      store.close();

      fs.writeFileSync(watchdogPath, JSON.stringify({ status: 'HEALTHY', restartsLastHourTotal: 0, failClosedTriggered: false }));

      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: path.join(tmpDir, 'missing.json') });
      expect(snap.watchdog?.status).toBe('STALE');
    });

    it('status STALE when timestampIso >120s old', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-wd-'));
      const dbPath = path.join(tmpDir, 'paper-trades.db');
      const watchdogPath = path.join(tmpDir, 'watchdog-status.json');

      const store = new SqlitePaperStore(dbPath);
      store.close();

      const oldTs = new Date(Date.now() - 180_000).toISOString();
      fs.writeFileSync(watchdogPath, JSON.stringify({
        status: 'HEALTHY',
        restartsLastHourTotal: 0,
        failClosedTriggered: false,
        timestampIso: oldTs,
      }));

      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: path.join(tmpDir, 'missing.json') });
      expect(snap.watchdog?.status).toBe('STALE');
    });

    it('status preserved when timestampIso fresh', () => {
      const { dbPath, hfPath } = setupFixture({ withWatchdog: true });
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.watchdog?.status).toBe('HEALTHY');
    });

    it('undefined when watchdog file missing', () => {
      const { dbPath } = setupFixture({ withWatchdog: false });
      const hfPath = path.join(path.dirname(dbPath), 'paper_portfolio.json');
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.watchdog).toBeUndefined();
    });
  });

  describe('I9: Position Sort Order', () => {
    it('positions sorted by clvBps descending (null => -9999)', () => {
      const { dbPath, hfPath } = setupFixture({
        trades: [
          { id: 'paper-1700000000-low', side: 'YES', entryPrice: 0.4, sizeUsd: 10, mtmPrice: 0.45, mtmPnl: 1.0, clvBps: 50 },
          { id: 'paper-1700000000-high', side: 'NO', entryPrice: 0.6, sizeUsd: 15, mtmPrice: 0.65, mtmPnl: 2.0, clvBps: 300 },
          { id: 'paper-1700000000-mid', side: 'YES', entryPrice: 0.5, sizeUsd: 12, mtmPrice: 0.55, mtmPnl: 1.5, clvBps: 150 },
        ],
      });
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      const clvValues = snap.positions.map((p) => p.clvBps ?? -9999);
      for (let i = 0; i < clvValues.length - 1; i++) {
        expect(clvValues[i]).toBeGreaterThanOrEqual(clvValues[i + 1]);
      }
    });

    it('null clvBps sorted to end', () => {
      const { dbPath, hfPath } = setupFixture({
        trades: [
          { id: 'paper-1700000000-with', side: 'YES', entryPrice: 0.4, sizeUsd: 10, mtmPrice: 0.45, mtmPnl: 1.0, clvBps: 100 },
          { id: 'paper-1700000000-null', side: 'NO', entryPrice: 0.6, sizeUsd: 15 },
        ],
      });
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.positions[0].clvBps).toBe(100);
      expect(snap.positions[1].clvBps).toBeNull();
    });
  });

  describe('I10: Mentor Pillars', () => {
    it('5 pillar lines (slice(1) drops header from 6-line output)', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      // formatCompactQuantMentorLines returns 6 lines (header + 5 pillars), slice(1) drops header => 5 pillars
      expect(snap.mentorPillars).toHaveLength(5);
      // First line should be a pillar, not the header
      expect(snap.mentorPillars[0]).not.toMatch(/^--- GÓC QUANT MENTOR/);
    });

    it('5 pillar lines when DB missing', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-ro-'));
      const missingDb = path.join(tmpDir, 'missing.db');
      const snap = buildDeskCockpitSnapshot({
        dbPath: missingDb,
        hyperforestPath: path.join(tmpDir, 'missing.json'),
      });

      expect(snap.mentorPillars).toHaveLength(5);
    });
  });

  describe('I11: Glossary Extraction', () => {
    it('decodes posture mode + handoff summary for signal codes', () => {
      const { dbPath, hfPath } = setupFixture();
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      // Handoff summary contains AN_BINH and TUYET_DIA
      const codes = snap.glossary.map((g) => g.code);
      expect(codes).toContain('AN_BINH');
      expect(codes).toContain('TUYET_DIA');
    });

    it('empty glossary when no signal codes in text', () => {
      const { dbPath, hfPath } = setupFixture();
      // Overwrite handoff with no signal codes (posture CHINH_CHIEN is also not a glossary code)
      fs.writeFileSync(
        path.join(path.dirname(dbPath), 'poly-next-input.json'),
        JSON.stringify({
          sessionSeq: 100,
          lastMode: 'watch',
          lastSummary: 'Normal market conditions, no special signals',
          firstSafeStep: 'Continue monitoring',
          consecutiveZeroTradeTurns: 0,
          updatedAt: new Date().toISOString(),
        }),
      );

      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });
      expect(snap.glossary).toEqual([]);
    });
  });

  describe('I12: Multi-Asset Summary', () => {
    it('undefined when no multi-asset-latest.json in dataDir', () => {
      const { dbPath } = setupFixture({ withMultiAsset: false });
      const hfPath = path.join(path.dirname(dbPath), 'paper_portfolio.json');
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.multiAsset).toBeUndefined();
    });

    it('defined when multi-asset-latest.json exists', () => {
      const { dbPath, hfPath } = setupFixture({ withMultiAsset: true });
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.multiAsset).toBeDefined();
      expect(snap.multiAsset?.available).toBe(true);
    });
  });

  describe('I13: Counterexample - NaN/Infinity Sanitization', () => {
    it('NaN in DB fields sanitized to fallback', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-nan-'));
      const dbPath = path.join(tmpDir, 'paper-trades.db');

      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'paper-1700000000-nan-test',
        createdAt: Date.now(),
        marketId: 'mkt-1',
        thesis: 'Test NaN handling?',
        side: 'YES',
        entryPrice: 0.5,
        sizeUsd: 10,
        confidence: 0.7,
        source: 'test-fixture',
        strategy: 'test-strategy',
        theme: 'test',
        mode: 'active',
      });
      // Manually inject Infinity via raw SQL (simulating corrupted data)
      store.getDb().exec("UPDATE paper_trades_v3 SET mtm_pnl = 9e999 WHERE id = 'paper-1700000000-nan-test'");
      store.close();

      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: path.join(tmpDir, 'missing.json') });

      // Should not crash, and mtmPnl should be finite (Infinity sanitized to 0 by finiteOr)
      expect(Number.isFinite(snap.positions[0].mtmPnl)).toBe(true);
    });
  });

  describe('I14: Counterexample - Missing Handoff File', () => {
    it('fallback defaults when handoff file missing', () => {
      const { dbPath } = setupFixture({ withHandoff: false });
      const hfPath = path.join(path.dirname(dbPath), 'paper_portfolio.json');
      const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

      expect(snap.handoff.sessionSeq).toBe(0);
      expect(snap.handoff.lastMode).toBe('watch');
      expect(snap.handoff.consecutiveZeroTradeTurns).toBe(0);
    });
  });

  describe('I15: Counterexample - Missing DB', () => {
    it('empty positions/strategies when DB missing', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-nodb-'));
      const missingDb = path.join(tmpDir, 'missing.db');
      const snap = buildDeskCockpitSnapshot({
        dbPath: missingDb,
        hyperforestPath: path.join(tmpDir, 'missing.json'),
      });

      expect(snap.positions).toEqual([]);
      expect(snap.strategies).toEqual([]);
      expect(snap.scorecard.total).toBe(0);
      expect(snap.scorecard.open).toBe(0);
      expect(snap.scorecard.closed).toBe(0);
    });

    it('posture computed from zero PnL when DB missing', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-nodb-'));
      const missingDb = path.join(tmpDir, 'missing.db');
      const snap = buildDeskCockpitSnapshot({
        dbPath: missingDb,
        hyperforestPath: path.join(tmpDir, 'missing.json'),
      });

      // computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0, brierScore: null }) => CHINH_CHIEN
      expect(snap.postureMode).toBe('CHINH_CHIEN');
    });
  });

  describe('resolveLivePolyPaths', () => {
    it('returns absolute paths', () => {
      const result = resolveLivePolyPaths('/tmp/test.db');
      expect(path.isAbsolute(result.dbPath)).toBe(true);
      expect(path.isAbsolute(result.handoffPath)).toBe(true);
    });

    it('handoffPath in same directory as dbPath', () => {
      const result = resolveLivePolyPaths('/tmp/test.db');
      expect(path.dirname(result.dbPath)).toBe(path.dirname(result.handoffPath));
    });

    it('handoffPath filename is poly-next-input.json', () => {
      const result = resolveLivePolyPaths('/tmp/test.db');
      expect(path.basename(result.handoffPath)).toBe('poly-next-input.json');
    });
  });
});