import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  CLV_CONVERGENCE_HIGH,
  CLV_CONVERGENCE_LOW,
  deriveRealizedClvBps,
  isClvConvergenceZone,
} from '../sqlite-paper-store-clv';
import { backfillClosedTradeResolutions } from '../resolution-tracker';
import { StreamerCore } from '../poly-realtime-streamer-engine-core';

class TestHeartbeatEngine extends StreamerCore {
  public emitHeartbeat(now: number): void {
    this.openTrades.clear();
    for (const row of this.store.list({ status: 'open', mode: 'all', limit: 500 })) {
      this.openTrades.set(row.id, row);
    }
    this.writeHeartbeat(now);
  }
}

describe('PolyKit Active/Shadow Equity, Early-Exit Backfill, and CLV Convergence Freeze', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-equity-clv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('Active vs Shadow Equity Accounting', () => {
    it('excludes shadow open MTM from active equityUsd and exposes active/shadow splits in heartbeat and blotter', () => {
      const t0 = 1_797_400_000_000;
      // 1 closed active trade with +$47.18 realized PnL
      store.record({
        id: 'active-closed-1',
        marketId: '0xactive-closed',
        side: 'NO',
        sizeUsd: 40,
        entryPrice: 0.61,
        strategy: 'weather-metar',
        source: 'binh-phap-maker',
        confidence: 0.75,
        theme: 'weather',
        mode: 'active',
        createdAt: t0,
      });
      store.markResolved('active-closed-1', {
        exitPrice: 1,
        pnl: 47.18,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: t0 + 1000,
      });

      // 1 open active trade with -$5.34 MTM
      store.record({
        id: 'active-open-1',
        marketId: '0xactive-open',
        side: 'NO',
        sizeUsd: 40,
        entryPrice: 0.46,
        strategy: 'weather-metar',
        source: 'binh-phap-maker',
        confidence: 0.72,
        theme: 'weather',
        mode: 'active',
        createdAt: t0 + 2000,
      });
      store.updateTradeMtm('active-open-1', {
        mtmPrice: 0.40,
        mtmPnl: -5.34,
        clvBps: -600,
        updatedAt: t0 + 3000,
      });

      // 2 open shadow trades with +$73.48 total MTM (must NOT inflate active equityUsd)
      store.record({
        id: 'shadow-open-1',
        marketId: '0xshadow-open-1',
        side: 'NO',
        sizeUsd: 25,
        entryPrice: 0.70,
        strategy: 'overreaction-fade',
        source: 'quant-daemon-maker',
        confidence: 0.55,
        theme: 'crypto',
        mode: 'shadow',
        createdAt: t0 + 4000,
      });
      store.updateTradeMtm('shadow-open-1', {
        mtmPrice: 0.85,
        mtmPnl: 52.20,
        clvBps: 1500,
        updatedAt: t0 + 5000,
      });

      store.record({
        id: 'shadow-open-2',
        marketId: '0xshadow-open-2',
        side: 'YES',
        sizeUsd: 25,
        entryPrice: 0.21,
        strategy: 'macro-consensus-arb',
        source: 'quant-daemon-maker',
        confidence: 0.52,
        theme: 'macro',
        mode: 'shadow',
        createdAt: t0 + 6000,
      });
      store.updateTradeMtm('shadow-open-2', {
        mtmPrice: 0.39,
        mtmPnl: 21.28,
        clvBps: 1800,
        updatedAt: t0 + 7000,
      });

      const heartbeatFile = path.join(tmpDir, 'quant-daemon.json');
      const engine = new TestHeartbeatEngine(store, {
        bankrollUsd: 1000,
        heartbeatFile,
        silentLogs: true,
      });

      engine.emitHeartbeat(t0 + 20_000);

      const hb = JSON.parse(fs.readFileSync(heartbeatFile, 'utf8')) as Record<string, unknown>;
      expect(hb.bankrollUsd).toBe(1000);
      expect(hb.realizedPnlUsd).toBe(47.18);
      expect(hb.openMtmUsd).toBe(-5.34);
      expect(hb.activeOpenMtmUsd).toBe(-5.34);
      expect(hb.shadowOpenMtmUsd).toBe(73.48);
      expect(hb.equityUsd).toBe(1041.84);
      expect(hb.openTrades).toBe(3);
      expect(hb.activeOpenTrades).toBe(1);
      expect(hb.shadowOpenTrades).toBe(2);

      const blotter = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'poly-blotter.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(blotter.openCount).toBe(3);
      expect(blotter.activeOpenTrades).toBe(1);
      expect(blotter.shadowOpenTrades).toBe(2);
      expect(blotter.openTotalMtmUsd).toBe(-5.34);
      expect(blotter.activeOpenMtmUsd).toBe(-5.34);
      expect(blotter.shadowOpenMtmUsd).toBe(73.48);
    });
  });

  describe('Early-Exit resolved_outcome Backfill', () => {
    it('backfills resolved_outcome on auto-tp-95c and ws-take-profit closed trades without mutating pnl or exit_price', async () => {
      const t0 = 1_797_400_000_000;
      store.record({
        id: 'tp-95c-1',
        marketId: '0xmarket-tp-95c',
        side: 'NO',
        sizeUsd: 40,
        entryPrice: 0.803,
        strategy: 'barrier-vol-quant',
        source: 'binh-phap-maker',
        confidence: 0.85,
        theme: 'crypto',
        mode: 'active',
        createdAt: t0,
      });
      store.closeEarly('tp-95c-1', {
        exitPrice: 0.9791,
        pnl: 8.77,
        reason: 'auto-tp-95c',
        closedAt: t0 + 10_000,
        mid: 0.9791,
      });

      store.record({
        id: 'ws-tp-1',
        marketId: '0xmarket-ws-tp',
        side: 'NO',
        sizeUsd: 40,
        entryPrice: 0.70,
        strategy: 'barrier-vol-quant',
        source: 'binh-phap-maker',
        confidence: 0.80,
        theme: 'crypto',
        mode: 'active',
        createdAt: t0 + 1000,
      });
      store.closeEarly('ws-tp-1', {
        exitPrice: 0.9247,
        pnl: 12.84,
        reason: 'ws-take-profit',
        closedAt: t0 + 11_000,
        mid: 0.9247,
      });

      expect(store.get('tp-95c-1')?.resolved_outcome).toBeNull();
      expect(store.get('ws-tp-1')?.resolved_outcome).toBeNull();

      const report = await backfillClosedTradeResolutions(store, {
        fetcher: async (marketId) => {
          if (marketId === '0xmarket-tp-95c') return { outcome: 'NO', settledAt: t0 + 20_000 };
          if (marketId === '0xmarket-ws-tp') return { outcome: 'NO', settledAt: t0 + 21_000 };
          return null;
        },
      });

      expect(report.backfilled).toBe(2);

      const row1 = store.get('tp-95c-1')!;
      expect(row1.resolved_outcome).toBe('NO');
      expect(row1.pnl).toBe(8.77);
      expect(row1.exit_price).toBe(0.9791);
      expect(row1.exit_reason).toBe('auto-tp-95c');

      const row2 = store.get('ws-tp-1')!;
      expect(row2.resolved_outcome).toBe('NO');
      expect(row2.pnl).toBe(12.84);
      expect(row2.exit_price).toBe(0.9247);
      expect(row2.exit_reason).toBe('ws-take-profit');
    });
  });

  describe('CLV Convergence Freeze', () => {
    it('flags prices <= 0.05 or >= 0.95 as convergence zone and returns null from deriveRealizedClvBps', () => {
      expect(isClvConvergenceZone(CLV_CONVERGENCE_HIGH)).toBe(true);
      expect(isClvConvergenceZone(0.9791)).toBe(true);
      expect(isClvConvergenceZone(CLV_CONVERGENCE_LOW)).toBe(true);
      expect(isClvConvergenceZone(0.02)).toBe(true);
      expect(isClvConvergenceZone(0.94)).toBe(false);
      expect(isClvConvergenceZone(0.06)).toBe(false);

      expect(deriveRealizedClvBps(0.70, 0.95, { priorClvBps: 1200 })).toBeNull();
      expect(deriveRealizedClvBps(0.70, 0.9791, { priorClvBps: 1200 })).toBeNull();
      expect(deriveRealizedClvBps(0.70, 0.05, { priorClvBps: -500 })).toBeNull();
      expect(deriveRealizedClvBps(0.70, 0.02, { priorClvBps: -500 })).toBeNull();
      expect(deriveRealizedClvBps(0.70, 0.85, { priorClvBps: 1200 })).toBe(1500);
      expect(deriveRealizedClvBps(0.70, 0.55, { priorClvBps: 1200 })).toBe(-1500);
    });

    it('freezes clv_bps at the last pre-convergence MTM mark across updateTradeMtm and closeEarly for YES and NO legs', () => {
      const t0 = 1_797_400_000_000;
      for (const side of ['YES', 'NO'] as const) {
        const id = `conv-${side}`;
        store.record({
          id,
          marketId: `0xconv-${side}`,
          side,
          sizeUsd: 40,
          entryPrice: 0.70,
          strategy: 'barrier-vol-quant',
          source: 'binh-phap-maker',
          confidence: 0.82,
          theme: 'crypto',
          mode: 'active',
          createdAt: t0,
        });

        // Pre-convergence MTM mark at 0.82 -> +1200 bps
        store.updateTradeMtm(id, {
          mtmPrice: 0.82,
          mtmPnl: 6.86,
          clvBps: 1200,
          updatedAt: t0 + 1000,
        });
        expect(store.get(id)?.clv_bps).toBe(1200);

        // Convergence MTM tick at 0.97 -> updates mtm_price & mtm_pnl, freezes clv_bps at 1200
        store.updateTradeMtm(id, {
          mtmPrice: 0.97,
          mtmPnl: 15.43,
          clvBps: 2700,
          updatedAt: t0 + 2000,
        });
        const midRow = store.get(id)!;
        expect(midRow.mtm_price).toBe(0.97);
        expect(midRow.mtm_pnl).toBe(15.43);
        expect(midRow.clv_bps).toBe(1200);

        // auto-tp-95c close at 0.9791 -> keeps clv_bps frozen at 1200 instead of +2791 bps
        store.closeEarly(id, {
          exitPrice: 0.9791,
          pnl: 15.95,
          reason: 'auto-tp-95c',
          closedAt: t0 + 3000,
          mid: 0.9791,
        });
        expect(store.get(id)?.clv_bps).toBe(1200);
      }
    });
  });
});
