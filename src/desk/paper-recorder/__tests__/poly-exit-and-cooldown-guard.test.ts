import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import { DatabaseSync } from 'node:sqlite';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  closeTradeEarlyLive,
  MIN_STOP_LOSS_HOLD_MS,
  EXTREME_SL_CLV_BPS,
  EXTREME_SL_LOSS_RATIO,
} from '../strategy-tournament';
import {
  POST_SL_COOLDOWN_MS,
  checkPostStopLossCooldown,
} from '../poly-post-sl-cooldown-guard';
import type { ClobMarketMeta } from '../poly-desk-inspector';

const requireFromHere = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RISK_GUARD_PATH = path.join(REPO_ROOT, 'scripts/polykit-metal/hooks/poly-risk-guard.cjs');
const MANIFEST_PATH = path.join(REPO_ROOT, 'scripts/polykit-metal/harness/manifest.json');

interface RiskGuardModule {
  evaluateToolCall: (
    hookData: { tool_name: string; tool_input: { command: string } },
    opts?: { dbPath?: string; now?: number },
  ) => { blocked: boolean; code?: string; reason?: string };
}

describe('P0-B Hard Exit Guard, Post-SL Cooldown & Risk Guard Hook', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 13, 10, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-exit-cooldown-test-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeClobMarket = (cid: string): ClobMarketMeta => ({
    condition_id: cid,
    question: 'Will BTC exceed $120k by Dec 31?',
    tokens: [
      { token_id: `${cid}-yes`, outcome: 'Yes' },
      { token_id: `${cid}-no`, outcome: 'No' },
    ],
  });

  describe('closeTradeEarlyLive hard exit guards', () => {
    it('exports expected stop-loss guard constants', () => {
      expect(MIN_STOP_LOSS_HOLD_MS).toBe(2 * 60 * 60_000);
      expect(EXTREME_SL_CLV_BPS).toBe(-1500);
      expect(EXTREME_SL_LOSS_RATIO).toBe(-0.35);
    });

    it.each([
      { label: '12s', holdMs: 12_000 },
      { label: '5m', holdMs: 5 * 60_000 },
      { label: '29m', holdMs: 29 * 60_000 },
    ])('blocks stop-loss at $label with clv = 0', async ({ holdMs }) => {
      store.record({
        id: 'sl-early',
        marketId: '0xsl1',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.8,
        estProb: 0.62,
        theme: 'btc',
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.49', size: '500' }],
        asks: [{ price: '0.51', size: '500' }],
      });

      await expect(
        closeTradeEarlyLive(store, 'sl-early', {
          reason: 'stop-loss',
          now: t0 + holdMs,
          clobMarketFetcher,
          clobBookFetcher,
        }),
      ).rejects.toThrow(/Stop-loss blocked/i);

      expect(store.get('sl-early')?.status).toBe('open');
    });

    it('allows stop-loss ONLY at >= 2h AND clv_bps <= -1500 AND lossRatio <= -0.35', async () => {
      store.record({
        id: 'sl-extreme',
        marketId: '0xsl2',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.8,
        estProb: 0.62,
        theme: 'btc',
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      // mid = 0.31 => clvBps = -1900 <= -1500; exitPrice <= 0.30 => lossRatio <= -0.40 <= -0.35
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.30', size: '500' }],
        asks: [{ price: '0.32', size: '500' }],
      });

      // Blocked at 5m even on extreme adverse (must hold >= 2h or use thesis-broken)
      await expect(
        closeTradeEarlyLive(store, 'sl-extreme', {
          reason: 'stop-loss',
          now: t0 + 5 * 60_000,
          clobMarketFetcher,
          clobBookFetcher,
        }),
      ).rejects.toThrow(/Stop-loss blocked/i);

      // Allowed at >= 2h when extreme adverse threshold is breached
      const res = await closeTradeEarlyLive(store, 'sl-extreme', {
        reason: 'stop-loss',
        now: t0 + MIN_STOP_LOSS_HOLD_MS,
        clobMarketFetcher,
        clobBookFetcher,
      });

      expect(res.trade.status).toBe('closed');
      expect(res.pnl / 40).toBeLessThanOrEqual(-0.35);
    });

    it('blocks non-extreme stop-loss even at >= 2h (binary anti-whipsaw)', async () => {
      store.record({
        id: 'sl-2h-noise',
        marketId: '0xsl3',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.8,
        estProb: 0.62,
        theme: 'btc',
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.45', size: '500' }],
        asks: [{ price: '0.47', size: '500' }],
      });

      await expect(
        closeTradeEarlyLive(store, 'sl-2h-noise', {
          reason: 'stop-loss',
          now: t0 + MIN_STOP_LOSS_HOLD_MS,
          clobMarketFetcher,
          clobBookFetcher,
        }),
      ).rejects.toThrow(/binary anti-whipsaw/i);
      expect(store.get('sl-2h-noise')?.status).toBe('open');
    });

    it('hard-blocks close-early on calibration-hold regardless of hold time', async () => {
      store.record({
        id: 'cal-hold-1',
        marketId: '0xcal1',
        side: 'YES',
        sizeUsd: 15,
        entryPrice: 0.5,
        strategy: 'calibration-hold',
        source: 'qwen',
        confidence: 0.75,
        estProb: 0.6,
        theme: 'us-macro',
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.90', size: '500' }],
        asks: [{ price: '0.92', size: '500' }],
      });

      await expect(
        closeTradeEarlyLive(store, 'cal-hold-1', {
          reason: 'take-profit',
          now: t0 + 12_000,
          clobMarketFetcher,
          clobBookFetcher,
        }),
      ).rejects.toThrow(/calibration-hold/i);

      await expect(
        closeTradeEarlyLive(store, 'cal-hold-1', {
          reason: 'stop-loss',
          now: t0 + 4 * 60 * 60_000,
          clobMarketFetcher,
          clobBookFetcher,
        }),
      ).rejects.toThrow(/calibration-hold/i);

      expect(store.get('cal-hold-1')?.status).toBe('open');
    });
  });

  describe('checkPostStopLossCooldown', () => {
    it('blocks re-entry on same market_id within 24h of stop-loss or thesis-broken', () => {
      store.record({
        id: 'sl-closed',
        marketId: '0xcd1',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.8,
        estProb: 0.62,
        theme: 'btc',
        thesis: 'BTC breakout above 120k barrier',
        createdAt: t0,
      });
      store.closeEarly('sl-closed', {
        exitPrice: 0.4,
        pnl: -6,
        reason: 'stop-loss',
        closedAt: t0 + 60 * 60_000,
      });

      store.record({
        id: 'tb-closed',
        marketId: '0xcd2',
        side: 'NO',
        sizeUsd: 30,
        entryPrice: 0.4,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.8,
        estProb: 0.25,
        theme: 'fed-rates',
        thesis: 'FOMC hold barrier-sig-42',
        createdAt: t0,
      });
      store.closeEarly('tb-closed', {
        exitPrice: 0.35,
        pnl: -3.75,
        reason: 'thesis-broken',
        closedAt: t0 + 2 * 60 * 60_000,
      });

      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const slRes = checkPostStopLossCooldown(db, {
          marketId: '0xcd1',
          nowMs: t0 + 12 * 60 * 60_000,
        });
        expect(slRes.blocked).toBe(true);
        expect(slRes.lastClosedAt).toBe(t0 + 60 * 60_000);
        expect(slRes.remainingMs).toBeGreaterThan(0);

        const tbRes = checkPostStopLossCooldown(db, {
          marketId: '0xcd2',
          nowMs: t0 + 12 * 60 * 60_000,
        });
        expect(tbRes.blocked).toBe(true);

        const barrierRes = checkPostStopLossCooldown(db, {
          marketId: '0xother',
          barrierSig: 'barrier-sig-42',
          nowMs: t0 + 12 * 60 * 60_000,
        });
        expect(barrierRes.blocked).toBe(true);

        // After 24h elapsed => allowed
        const expiredRes = checkPostStopLossCooldown(db, {
          marketId: '0xcd1',
          nowMs: t0 + 60 * 60_000 + POST_SL_COOLDOWN_MS + 1000,
        });
        expect(expiredRes.blocked).toBe(false);
      } finally {
        db.close();
      }
    });

    it('allows re-entry after take-profit and handles empty/missing tables gracefully', () => {
      store.record({
        id: 'tp-closed',
        marketId: '0xtp1',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.8,
        estProb: 0.65,
        theme: 'btc',
        createdAt: t0,
      });
      store.closeEarly('tp-closed', {
        exitPrice: 0.85,
        pnl: 21,
        reason: 'take-profit',
        closedAt: t0 + 60 * 60_000,
      });

      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const res = checkPostStopLossCooldown(db, {
          marketId: '0xtp1',
          nowMs: t0 + 2 * 60 * 60_000,
        });
        expect(res.blocked).toBe(false);
      } finally {
        db.close();
      }

      const emptyDb = new DatabaseSync(':memory:');
      try {
        expect(
          checkPostStopLossCooldown(emptyDb, { marketId: '0xmissing', nowMs: t0 }).blocked,
        ).toBe(false);
      } finally {
        emptyDb.close();
      }
    });

    it('matches normalized live barrier-vol-quant thesis ("BTC spot=... barrier=40000 ABOVE") across tenors', () => {
      store.record({
        id: 'barrier-sl-1',
        marketId: '0xbarrierA',
        side: 'NO',
        sizeUsd: 15,
        entryPrice: 0.75,
        strategy: 'barrier-vol-quant',
        source: 'ws-barrier-quant',
        confidence: 0.74,
        estProb: 0.2,
        theme: 'crypto',
        thesis: 'BTC spot=$85000 sigma1m=0.050% barrier=40000 ABOVE (24.0h left); risk: volatility regime jump',
        createdAt: t0,
      });
      store.closeEarly('barrier-sl-1', {
        exitPrice: 0.72,
        pnl: -0.6,
        reason: 'stop-loss',
        closedAt: t0 + 40 * 60_000,
      });

      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const res = checkPostStopLossCooldown(db, {
          marketId: '0xbarrierB-different-tenor',
          barrierSig: 'BTC:40000',
          nowMs: t0 + 2 * 60 * 60_000,
        });
        expect(res.blocked).toBe(true);
      } finally {
        db.close();
      }
    });
  });

  describe('poly-risk-guard.cjs syntax, manifest SHA-256, and close-early hook guards', () => {
    it('passes node --check and matches manifest.json SHA-256', () => {
      execFileSync(process.execPath, ['--check', RISK_GUARD_PATH], { stdio: 'pipe' });

      const actualHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(RISK_GUARD_PATH))
        .digest('hex');
      const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
        files: Record<string, string>;
      };
      expect(manifest.files['hooks/poly-risk-guard.cjs']).toBe(actualHash);
    });

    it('blocks calibration-hold and <30m stop-loss in evaluateToolCall', () => {
      const riskGuard = requireFromHere(RISK_GUARD_PATH) as RiskGuardModule;

      store.record({
        id: 'hook-cal-1',
        marketId: '0xhc1',
        side: 'YES',
        sizeUsd: 15,
        entryPrice: 0.5,
        strategy: 'calibration-hold',
        source: 'qwen',
        confidence: 0.75,
        estProb: 0.6,
        theme: 'us-macro',
        createdAt: t0,
      });
      store.record({
        id: 'hook-sl-1',
        marketId: '0xhsl1',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.8,
        estProb: 0.62,
        theme: 'btc',
        createdAt: t0,
      });
      store.updateTradeMtm('hook-sl-1', {
        mtmPrice: 0.49,
        mtmPnl: -0.8,
        clvBps: 0,
        updatedAt: t0 + 60_000,
      });

      const calByFlag = riskGuard.evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger close-early --id some-id --strategy calibration-hold --reason take-profit' },
        },
        { dbPath, now: t0 + 60 * 60_000 },
      );
      expect(calByFlag.blocked).toBe(true);
      expect(calByFlag.code).toBe('P3_CALIBRATION_HOLD_LOCK');

      const calByDb = riskGuard.evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger close-early --id hook-cal-1 --reason take-profit' },
        },
        { dbPath, now: t0 + 60 * 60_000 },
      );
      expect(calByDb.blocked).toBe(true);
      expect(calByDb.code).toBe('P3_CALIBRATION_HOLD_LOCK');

      // Boolean --json before positional <tradeId> must NOT bypass guard
      const calWithJsonFlag = riskGuard.evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger close-early --json hook-cal-1 --reason stop-loss' },
        },
        { dbPath, now: t0 + 5 * 60_000 },
      );
      expect(calWithJsonFlag.blocked).toBe(true);
      expect(calWithJsonFlag.code).toBe('P3_CALIBRATION_HOLD_LOCK');

      // Missing tradeId fails closed
      const missingId = riskGuard.evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger close-early --json --reason stop-loss' },
        },
        { dbPath, now: t0 + 5 * 60_000 },
      );
      expect(missingId.blocked).toBe(true);
      expect(missingId.code).toBe('P3_CLOSE_EARLY_MISSING_ID');

      const slBlocked = riskGuard.evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger close-early --id hook-sl-1 --reason stop-loss' },
        },
        { dbPath, now: t0 + 5 * 60_000 },
      );
      expect(slBlocked.blocked).toBe(true);
      expect(slBlocked.code).toBe('P3_STOP_LOSS_MIN_HOLD');

      // After 30m => allowed
      const slAllowedAfter30m = riskGuard.evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger close-early --id hook-sl-1 --reason stop-loss' },
        },
        { dbPath, now: t0 + 30 * 60_000 },
      );
      expect(slAllowedAfter30m.blocked).toBe(false);

      // Extreme adverse event at 5m => allowed
      store.updateTradeMtm('hook-sl-1', {
        mtmPrice: 0.35,
        mtmPnl: -12,
        clvBps: -1400,
        updatedAt: t0 + 5 * 60_000,
      });
      const slAllowedExtreme = riskGuard.evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger close-early --id hook-sl-1 --reason stop-loss' },
        },
        { dbPath, now: t0 + 5 * 60_000 },
      );
      expect(slAllowedExtreme.blocked).toBe(false);
    });
  });
});
