/**
 * strategy-tournament-exit.invariant.test.ts — Invariant & Property Tests
 * for `strategy-tournament-exit.ts` (`closeTradeEarlyLive` / `evolveStrategyArm`).
 *
 * Locks down every guard, threshold boundary, arithmetic invariant, edge case,
 * purity guarantee, and export contract in `strategy-tournament-exit.ts`:
 *  EI1  Export contract & constants: exact exported symbol set (no default),
 *       exact constant values (`MIN_STOP_LOSS_HOLD_MS`, `EXTREME_SL_CLV_BPS`,
 *       `EXTREME_SL_LOSS_RATIO`, `EVOLVE_COOLDOWN_MS`), and reference-identical
 *       barrel re-exports in `strategy-tournament.ts`.
 *  EI2  Fail-fast pre-fetch guards (ZERO CLOB fetches): missing trade, already
 *       closed trade, corrupted ledger rows (`entry_price <= 0`, `size_usd <= 0`,
 *       SQLite NULL/NaN), and strict guard ordering before any network call.
 *  EI3  Guard 1 (Calibration-hold lock): blocks both `isCalibrationHoldPosition`
 *       (`size_usd <= 15`) and oversized `calibration-hold` rows (case/whitespace
 *       insensitive) with 0 CLOB fetches; unlocked only when
 *       `allowCalibrationHoldOverride: true`.
 *  EI4  CLOB market, token & book validation: null/missing-tokens market,
 *       case/whitespace-insensitive token matching, missing outcome token,
 *       null/empty/NaN/zero/negative/>=1 bids, malformed asks filtered with
 *       `mid` fallback to `bestBid`, and multi-ask `Math.min` mid persisted as
 *       realized `clv_bps`.
 *  EI5  Exit price, fee, floor, rounding, clock & reason math: fee-exempt vs
 *       fee-bearing category classification (`question + theme`), 0.001 floor,
 *       exact `round4`/`round2` PnL, `holdMs` clamped to 0 on clock rewind,
 *       and whitespace reason fallback to `'manual-early-exit'`.
 *  EI6  Guard 2 (Inverted-exit anomaly): blocks when `|entry+exit-1| < 0.05`
 *       AND `holdMs < 10m` AND `clvBps < -2000`; strict `<` boundaries at
 *       `holdMs === 10m` and `clvBps === -2000`; fires before Guards 3 & 4.
 *  EI7  Guard 3 (Barrier-owned trade protection): `qwen-poly` (case/whitespace
 *       insensitive) cannot stop-loss barrier-owned trades (`strategy='barrier-vol-quant'`
 *       OR `source='ws-barrier-quant'`) without extreme adverse move; fires
 *       before Guard 4; bypassed by non-`qwen-poly` caller, non-`stop-loss`
 *       reasons (`thesis-broken`, `take-profit`, `auto-tp-95c`), or extreme
 *       adverse move with `holdMs >= 2h`.
 *  EI8  Guard 4 (Binary anti-whipsaw stop-loss): exact boundaries at
 *       `MIN_STOP_LOSS_HOLD_MS` (`2h - 1ms` blocked vs `2h` allowed),
 *       `EXTREME_SL_CLV_BPS` (`-1499` blocked vs `-1500` allowed),
 *       `EXTREME_SL_LOSS_RATIO` (`-0.34` blocked vs `-0.35` allowed),
 *       AND-conjunction requirement, case/whitespace-insensitive `'stop-loss'`,
 *       and immediate bypass for `take-profit`, `thesis-broken`, `auto-tp-95c`.
 *  EI9  Persistence failure & input purity: `store.closeEarly` returning `false`
 *       throws; deep-frozen `opts`, `meta`, and `book` are never mutated.
 *  EI10 `evolveStrategyArm` invariants: whitespace/control-char sanitization
 *       before min-length checks (14 vs 15 for rule, 9 vs 10 for hypothesis),
 *       24h `EVOLVE_COOLDOWN_MS` exact boundary on active gen >= 2 arms (bypassed
 *       for gen 1 and pruned arms), 8-column TSV header/append/no-column-shift
 *       contract, default `tsvPath`, unknown new arm defaults, and frozen `params`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { calcTakerFee, classifyMarketCategory } from '../../polymarket/polymarket-fee-calculator';
import type { ClobMarketMeta, RawBookLevel } from '../poly-desk-inspector-types';
import { SqlitePaperStore } from '../sqlite-paper-store';
import * as exitModule from '../strategy-tournament-exit';
import {
  MIN_STOP_LOSS_HOLD_MS,
  EXTREME_SL_CLV_BPS,
  EXTREME_SL_LOSS_RATIO,
  EVOLVE_COOLDOWN_MS,
  closeTradeEarlyLive,
  evolveStrategyArm,
} from '../strategy-tournament-exit';
import * as barrel from '../strategy-tournament';

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const TEN_MIN_MS = 10 * 60_000;

/** Fee-exempt geopolitics question so `calcTakerFee` is deterministically 0. */
const EXEMPT_QUESTION = 'Will NATO and Ukraine agree to a ceasefire before year end?';
const CRYPTO_QUESTION = 'Will Bitcoin exceed $150,000 before December 31?';

function makeMarket(
  cid: string,
  question = EXEMPT_QUESTION,
  tokens: ClobMarketMeta['tokens'] = [
    { token_id: `${cid}-yes`, outcome: 'Yes' },
    { token_id: `${cid}-no`, outcome: 'No' },
  ],
): ClobMarketMeta {
  return { condition_id: cid, question, tokens };
}

function makeBook(bid: number | string, ask?: number | string): { bids: RawBookLevel[]; asks: RawBookLevel[] } {
  return {
    bids: [{ price: String(bid), size: '500' }],
    asks: ask !== undefined ? [{ price: String(ask), size: '500' }] : [],
  };
}

describe('strategy-tournament-exit invariants', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tournament-exit-inv-'));
    dbPath = path.join(tmpDir, 'paper.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function seedTrade(overrides: Partial<Parameters<SqlitePaperStore['record']>[0]> = {}): string {
    const id = overrides.id ?? 'tr-1';
    store.record({
      id,
      marketId: overrides.marketId ?? '0xmkt-1',
      side: overrides.side ?? 'YES',
      sizeUsd: overrides.sizeUsd ?? 100,
      entryPrice: overrides.entryPrice ?? 0.5,
      strategy: overrides.strategy ?? 'catalyst-news-lag',
      source: overrides.source ?? 'unit-test',
      confidence: overrides.confidence ?? 0.75,
      theme: overrides.theme ?? 'geopolitics',
      createdAt: overrides.createdAt ?? T0,
      ...overrides,
    });
    return id;
  }

  // ---------------------------------------------------------------------------
  // EI1 — Export contract & constants
  // ---------------------------------------------------------------------------
  describe('EI1 — Export contract & constants', () => {
    it('exports exact symbol set with no default export', () => {
      const keys = Object.keys(exitModule).sort();
      expect(keys).toEqual([
        'EVOLVE_COOLDOWN_MS',
        'EXTREME_SL_CLV_BPS',
        'EXTREME_SL_LOSS_RATIO',
        'MIN_STOP_LOSS_HOLD_MS',
        'closeTradeEarlyLive',
        'evolveStrategyArm',
      ]);
      expect('default' in exitModule).toBe(false);
    });

    it('locks exact threshold constant values', () => {
      expect(MIN_STOP_LOSS_HOLD_MS).toBe(2 * 60 * 60_000);
      expect(EXTREME_SL_CLV_BPS).toBe(-1500);
      expect(EXTREME_SL_LOSS_RATIO).toBe(-0.35);
      expect(EVOLVE_COOLDOWN_MS).toBe(24 * 60 * 60_000);
    });

    it('barrel re-exports are reference-identical', () => {
      expect(barrel.MIN_STOP_LOSS_HOLD_MS).toBe(MIN_STOP_LOSS_HOLD_MS);
      expect(barrel.EXTREME_SL_CLV_BPS).toBe(EXTREME_SL_CLV_BPS);
      expect(barrel.EXTREME_SL_LOSS_RATIO).toBe(EXTREME_SL_LOSS_RATIO);
      expect(barrel.closeTradeEarlyLive).toBe(closeTradeEarlyLive);
      expect(barrel.evolveStrategyArm).toBe(evolveStrategyArm);
    });
  });

  // ---------------------------------------------------------------------------
  // EI2 — Fail-fast pre-fetch ledger & status guards
  // ---------------------------------------------------------------------------
  describe('EI2 — Fail-fast pre-fetch ledger & status guards', () => {
    it('throws for missing tradeId with zero CLOB fetches', async () => {
      const marketSpy = vi.fn(async () => makeMarket('0xmissing'));
      const bookSpy = vi.fn(async () => makeBook(0.5, 0.52));

      await expect(
        closeTradeEarlyLive(store, 'does-not-exist', {
          reason: 'take-profit',
          now: T0 + 1000,
          clobMarketFetcher: marketSpy,
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Trade "does-not-exist" not found');

      expect(marketSpy).not.toHaveBeenCalled();
      expect(bookSpy).not.toHaveBeenCalled();
    });

    it('throws for already-closed trade with zero CLOB fetches', async () => {
      seedTrade({ id: 'closed-1' });
      store.closeEarly('closed-1', {
        exitPrice: 0.6,
        pnl: 20,
        reason: 'take-profit',
        closedAt: T0 + 5000,
      });

      const marketSpy = vi.fn(async () => makeMarket('0xmkt-1'));
      const bookSpy = vi.fn(async () => makeBook(0.6, 0.62));

      await expect(
        closeTradeEarlyLive(store, 'closed-1', {
          reason: 'take-profit',
          now: T0 + 10_000,
          clobMarketFetcher: marketSpy,
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Trade "closed-1" is already closed');

      expect(marketSpy).not.toHaveBeenCalled();
      expect(bookSpy).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'entry_price = 0', sql: 'UPDATE paper_trades_v3 SET entry_price = 0 WHERE id = ?' },
      { label: 'entry_price = -0.25', sql: 'UPDATE paper_trades_v3 SET entry_price = -0.25 WHERE id = ?' },
      { label: 'size_usd = 0', sql: 'UPDATE paper_trades_v3 SET size_usd = 0 WHERE id = ?' },
      { label: 'size_usd = -50', sql: 'UPDATE paper_trades_v3 SET size_usd = -50 WHERE id = ?' },
    ])('rejects corrupted ledger row ($label) BEFORE calibration-hold or CLOB fetch', async ({ sql }) => {
      // Use calibration-hold strategy to prove ledger-integrity guard precedes Guard 1.
      seedTrade({ id: 'corrupt-1', strategy: 'calibration-hold', sizeUsd: 10 });
      const rawDb = new DatabaseSync(dbPath);
      rawDb.prepare(sql).run('corrupt-1');
      rawDb.close();

      const marketSpy = vi.fn(async () => makeMarket('0xmkt-1'));
      const bookSpy = vi.fn(async () => makeBook(0.55, 0.57));

      await expect(
        closeTradeEarlyLive(store, 'corrupt-1', {
          reason: 'take-profit',
          now: T0 + 1000,
          clobMarketFetcher: marketSpy,
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Invalid stored ledger entry_price/size_usd for "corrupt-1"');

      expect(marketSpy).not.toHaveBeenCalled();
      expect(bookSpy).not.toHaveBeenCalled();
    });

    it('rejects NaN entry_price/size_usd row from store.get before CLOB fetch', async () => {
      seedTrade({ id: 'nan-1' });
      const realRow = store.get('nan-1')!;
      const stubStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        get: () => ({ ...realRow, entry_price: Number.NaN }),
      }) as SqlitePaperStore;

      const marketSpy = vi.fn(async () => makeMarket('0xmkt-1'));
      const bookSpy = vi.fn(async () => makeBook(0.55, 0.57));

      await expect(
        closeTradeEarlyLive(stubStore, 'nan-1', {
          reason: 'take-profit',
          now: T0 + 1000,
          clobMarketFetcher: marketSpy,
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Invalid stored ledger entry_price/size_usd for "nan-1"');

      expect(marketSpy).not.toHaveBeenCalled();
      expect(bookSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // EI3 — Guard 1: Calibration-Hold Lock
  // ---------------------------------------------------------------------------
  describe('EI3 — Guard 1: Calibration-Hold Lock', () => {
    it('blocks calibration-hold trade (size <= $15) before CLOB fetch when override omitted', async () => {
      seedTrade({ id: 'cal-small', strategy: 'calibration-hold', sizeUsd: 15 });
      const marketSpy = vi.fn(async () => makeMarket('0xmkt-1'));
      const bookSpy = vi.fn(async () => makeBook(0.9, 0.92));

      await expect(
        closeTradeEarlyLive(store, 'cal-small', {
          reason: 'take-profit',
          now: T0 + 60_000,
          clobMarketFetcher: marketSpy,
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Early close blocked for calibration-hold trade "cal-small"');

      expect(marketSpy).not.toHaveBeenCalled();
      expect(bookSpy).not.toHaveBeenCalled();
      expect(store.get('cal-small')?.status).toBe('open');
    });

    it('blocks oversized calibration-hold trade (size > $15, mixed case + whitespace) via strategy string fallback', async () => {
      seedTrade({ id: 'cal-big', strategy: '  CALIBRATION-HOLD  ', sizeUsd: 50 });
      const marketSpy = vi.fn(async () => makeMarket('0xmkt-1'));
      const bookSpy = vi.fn(async () => makeBook(0.9, 0.92));

      await expect(
        closeTradeEarlyLive(store, 'cal-big', {
          reason: 'thesis-broken',
          now: T0 + 60_000,
          clobMarketFetcher: marketSpy,
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Early close blocked for calibration-hold trade "cal-big"');

      expect(marketSpy).not.toHaveBeenCalled();
      expect(bookSpy).not.toHaveBeenCalled();
    });

    it('permits calibration-hold close when allowCalibrationHoldOverride is true', async () => {
      seedTrade({ id: 'cal-override', strategy: 'calibration-hold', sizeUsd: 10, entryPrice: 0.4 });

      const res = await closeTradeEarlyLive(store, 'cal-override', {
        reason: 'take-profit',
        now: T0 + 60_000,
        allowCalibrationHoldOverride: true,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.8, 0.82),
      });

      expect(res.trade.status).toBe('closed');
      expect(res.exitPrice).toBe(0.8);
      expect(res.pnl).toBe(10);
    });
  });

  // ---------------------------------------------------------------------------
  // EI4 — CLOB market, token & book validation
  // ---------------------------------------------------------------------------
  describe('EI4 — CLOB market, token & orderbook validation', () => {
    it('throws when clobMarketFetcher returns null or market without tokens (0 book calls)', async () => {
      seedTrade({ id: 'meta-null' });
      const bookSpy = vi.fn(async () => makeBook(0.6, 0.62));

      await expect(
        closeTradeEarlyLive(store, 'meta-null', {
          reason: 'take-profit',
          now: T0 + 1000,
          clobMarketFetcher: async () => null,
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Unable to fetch CLOB market metadata for 0xmkt-1');

      await expect(
        closeTradeEarlyLive(store, 'meta-null', {
          reason: 'take-profit',
          now: T0 + 1000,
          clobMarketFetcher: async () => ({ condition_id: '0xmkt-1', question: EXEMPT_QUESTION }),
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Unable to fetch CLOB market metadata for 0xmkt-1');

      expect(bookSpy).not.toHaveBeenCalled();
    });

    it('matches outcome token case-insensitively with trim, and throws if side token missing', async () => {
      seedTrade({ id: 'tok-no', side: 'NO', entryPrice: 0.4 });
      let requestedToken = '';

      const res = await closeTradeEarlyLive(store, 'tok-no', {
        reason: 'take-profit',
        now: T0 + 1000,
        clobMarketFetcher: async (cid) =>
          makeMarket(cid, EXEMPT_QUESTION, [
            { token_id: 'tok-yes-id', outcome: '  yEs ' },
            { token_id: 'tok-no-id', outcome: '  nO  ' },
          ]),
        clobBookFetcher: async (tokenId) => {
          requestedToken = tokenId;
          return makeBook(0.6, 0.62);
        },
      });

      expect(requestedToken).toBe('tok-no-id');
      expect(res.trade.status).toBe('closed');

      seedTrade({ id: 'tok-missing', side: 'NO' });
      const bookSpy = vi.fn(async () => makeBook(0.6, 0.62));
      await expect(
        closeTradeEarlyLive(store, 'tok-missing', {
          reason: 'take-profit',
          now: T0 + 1000,
          clobMarketFetcher: async (cid) =>
            makeMarket(cid, EXEMPT_QUESTION, [{ token_id: 'only-yes', outcome: 'Yes' }]),
          clobBookFetcher: bookSpy,
        }),
      ).rejects.toThrow('Outcome token NO not found for 0xmkt-1');
      expect(bookSpy).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'null book', book: null },
      { label: 'missing bids', book: {} },
      { label: 'empty bids', book: { bids: [] } },
      { label: 'NaN bid price', book: { bids: [{ price: 'NaN', size: '100' }] } },
      { label: 'zero bid price', book: { bids: [{ price: '0', size: '100' }] } },
      { label: 'negative bid price', book: { bids: [{ price: '-0.2', size: '100' }] } },
      { label: 'bid price >= 1', book: { bids: [{ price: '1.0', size: '100' }] } },
      { label: 'zero bid size', book: { bids: [{ price: '0.5', size: '0' }] } },
    ])('throws when bid liquidity is unavailable ($label)', async ({ book }) => {
      seedTrade({ id: 'no-liq' });

      await expect(
        closeTradeEarlyLive(store, 'no-liq', {
          reason: 'take-profit',
          now: T0 + 1000,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => book,
        }),
      ).rejects.toThrow('No live CLOB bid liquidity available to exit no-liq');
      expect(store.get('no-liq')?.status).toBe('open');
    });

    it('filters malformed asks (NaN/0/negative/empty) and falls back mid to bestBid', async () => {
      seedTrade({ id: 'bad-asks', entryPrice: 0.4, sizeUsd: 100 });

      const res = await closeTradeEarlyLive(store, 'bad-asks', {
        reason: 'take-profit',
        now: T0 + 1000,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => ({
          bids: [
            { price: 'NaN', size: '100' },
            { price: '0.55', size: '100' },
            { price: '0.60', size: '50' },
          ],
          asks: [
            { price: 'NaN', size: '100' },
            { price: '0', size: '100' },
            { price: '-0.1', size: '100' },
            { price: '', size: '100' },
          ],
        }),
      });

      // bestBid = 0.60, no valid asks -> mid = 0.60 -> clvBps = round((0.60 - 0.40) * 10_000) = 2000
      expect(res.exitPrice).toBe(0.6);
      expect(res.trade.clv_bps).toBe(2000);
    });

    it('uses minimum valid ask to compute mid and persists realized clv_bps', async () => {
      seedTrade({ id: 'multi-asks', entryPrice: 0.4, sizeUsd: 100 });

      const res = await closeTradeEarlyLive(store, 'multi-asks', {
        reason: 'take-profit',
        now: T0 + 1000,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => ({
          bids: [{ price: '0.60', size: '100' }],
          asks: [
            { price: '0.70', size: '100' },
            { price: '0.64', size: '100' },
            { price: 'NaN', size: '100' },
          ],
        }),
      });

      // bestBid = 0.60, bestAsk = 0.64 -> mid = 0.62 -> clvBps = round((0.62 - 0.40) * 10_000) = 2200
      expect(res.trade.clv_bps).toBe(2200);
    });
  });

  // ---------------------------------------------------------------------------
  // EI5 — Exit price, taker fee, floor, rounding, clock & reason normalization
  // ---------------------------------------------------------------------------
  describe('EI5 — Exit price, taker fee, floor, rounding, clock & reason', () => {
    it('applies category taker fee from question+theme and rounds exitPrice (4dp) and pnl (2dp)', async () => {
      seedTrade({ id: 'crypto-fee', entryPrice: 0.4, sizeUsd: 100, theme: 'crypto' });
      const bestBid = 0.55;
      const cat = classifyMarketCategory(`${CRYPTO_QUESTION} crypto`);
      const feeRate = calcTakerFee(cat, bestBid);
      expect(feeRate).toBeGreaterThan(0);

      const expectedExit = Math.round(Math.max(0.001, bestBid * (1 - feeRate)) * 10_000) / 10_000;
      const expectedPnl = Math.round(((100 / 0.4) * expectedExit - 100) * 100) / 100;

      const res = await closeTradeEarlyLive(store, 'crypto-fee', {
        reason: 'take-profit',
        now: T0 + 60_000,
        clobMarketFetcher: async (cid) => makeMarket(cid, CRYPTO_QUESTION),
        clobBookFetcher: async () => makeBook(bestBid, 0.57),
      });

      expect(res.exitPrice).toBe(expectedExit);
      expect(res.pnl).toBe(expectedPnl);
      expect(res.trade.exit_price).toBe(expectedExit);
      expect(res.trade.pnl).toBe(expectedPnl);
      expect(res.trade.mtm_price).toBe(expectedExit);
      expect(res.trade.mtm_pnl).toBe(expectedPnl);
    });

    it('floors exitPrice at 0.001 when bestBid * (1 - feeRate) < 0.001', async () => {
      seedTrade({ id: 'floor-1', entryPrice: 0.1, sizeUsd: 10 });

      const res = await closeTradeEarlyLive(store, 'floor-1', {
        reason: 'thesis-broken',
        oracleEvidence: 'Primary exchange feed invalidated contract threshold',
        now: T0 + 60_000,
        clobMarketFetcher: async (cid) => makeMarket(cid, CRYPTO_QUESTION),
        clobBookFetcher: async () => makeBook(0.0005, 0.001),
      });

      expect(res.exitPrice).toBe(0.001);
      // shares = 10 / 0.1 = 100; pnl = round2(100 * 0.001 - 10) = -9.9
      expect(res.pnl).toBe(-9.9);
      // Persisted taker_fee remains a dimensionless rate in [0, 0.2), never USD dollars
      expect(res.trade.taker_fee).toBeGreaterThanOrEqual(0);
      expect(res.trade.taker_fee).toBeLessThan(0.2);
    });

    it('trims reason and falls back to manual-early-exit when reason is whitespace-only', async () => {
      seedTrade({ id: 'reason-trim', entryPrice: 0.4 });
      const resTrim = await closeTradeEarlyLive(store, 'reason-trim', {
        reason: '  auto-tp-95c  ',
        now: T0 + 1000,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.96, 0.97),
      });
      expect(resTrim.trade.exit_reason).toBe('auto-tp-95c');

      seedTrade({ id: 'reason-blank', entryPrice: 0.4 });
      const resBlank = await closeTradeEarlyLive(store, 'reason-blank', {
        reason: '   \t\n  ',
        now: T0 + 1000,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.55, 0.57),
      });
      expect(resBlank.trade.exit_reason).toBe('manual-early-exit');
    });

    it('clamps holdMs to 0 on clock rewind (now < created_at) without failing non-SL exit', async () => {
      seedTrade({ id: 'rewind-1', entryPrice: 0.4, createdAt: T0 });

      const res = await closeTradeEarlyLive(store, 'rewind-1', {
        reason: 'take-profit',
        now: T0 - 60_000,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.6, 0.62),
      });

      expect(res.trade.status).toBe('closed');
      expect(res.trade.closed_at).toBe(T0 - 60_000);
    });
  });

  // ---------------------------------------------------------------------------
  // EI6 — Guard 2: Inverted-Exit Anomaly Detection
  // ---------------------------------------------------------------------------
  describe('EI6 — Guard 2: Inverted-Exit Anomaly Detection', () => {
    it('blocks when |entry + exit - 1| < 0.05 AND holdMs < 10m AND clvBps < -2000 (runs before Guards 3 & 4)', async () => {
      // entry=0.70, bid=0.30, ask=0.30 -> entry+exit=1.00 (gap 0 < 0.05), clv=-4000 (<-2000), hold=5m (<10m)
      seedTrade({
        id: 'inv-anom',
        entryPrice: 0.7,
        sizeUsd: 100,
        strategy: 'barrier-vol-quant',
      });

      await expect(
        closeTradeEarlyLive(store, 'inv-anom', {
          reason: 'stop-loss',
          caller: 'qwen-poly',
          now: T0 + 5 * 60_000,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.3, 0.3),
        }),
      ).rejects.toThrow('Inverted-exit anomaly blocked for "inv-anom"');

      expect(store.get('inv-anom')?.status).toBe('open');
    });

    it('does NOT block at exact holdMs === 10m boundary (strict < 10m)', async () => {
      seedTrade({ id: 'inv-10m', entryPrice: 0.7, sizeUsd: 100 });

      const res = await closeTradeEarlyLive(store, 'inv-10m', {
        reason: 'thesis-broken',
        oracleEvidence: 'Primary source release invalidated thesis cleanly',
        now: T0 + TEN_MIN_MS,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.3, 0.3),
      });

      expect(res.trade.status).toBe('closed');
    });

    it('does NOT block at exact clvBps === -2000 boundary (strict < -2000)', async () => {
      // entry=0.60, bid=0.40, ask=0.40 -> sum=1.00 (gap=0 < 0.05), holdMs=1m (<10m), clvBps=-2000 (NOT < -2000)
      seedTrade({ id: 'inv-clv-eq', entryPrice: 0.6, sizeUsd: 100 });

      const res = await closeTradeEarlyLive(store, 'inv-clv-eq', {
        reason: 'thesis-broken',
        oracleEvidence: 'Primary source release invalidated thesis cleanly',
        now: T0 + 60_000,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.4, 0.4),
      });

      expect(res.trade.status).toBe('closed');
      expect(res.trade.clv_bps).toBe(-2000);
    });
  });

  // ---------------------------------------------------------------------------
  // EI7 — Guard 3: Barrier-Owned Trade Protection (`qwen-poly`)
  // ---------------------------------------------------------------------------
  describe('EI7 — Guard 3: Barrier-Owned Trade Protection', () => {
    it.each([
      { label: 'strategy=barrier-vol-quant', overrides: { strategy: 'barrier-vol-quant', source: 'manual' } },
      { label: 'source=ws-barrier-quant', overrides: { strategy: 'catalyst-news-lag', source: 'ws-barrier-quant' } },
    ])('blocks qwen-poly non-extreme stop-loss on barrier-owned trade ($label) BEFORE Guard 4', async ({ overrides }) => {
      // entry=0.50, bid=0.45 -> clv=-500bps, lossRatio=-0.10 (non-extreme), holdMs=30m (<2h)
      // Must emit Guard 3 error (barrier-vol-quant), NOT Guard 4 error (anti-whipsaw).
      seedTrade({ id: 'bar-1', entryPrice: 0.5, sizeUsd: 100, ...overrides });

      await expect(
        closeTradeEarlyLive(store, 'bar-1', {
          reason: '  STOP-LOSS ',
          caller: '  QWEN-POLY  ',
          now: T0 + 30 * 60_000,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.45, 0.45),
        }),
      ).rejects.toThrow('Stop-loss blocked for barrier-vol-quant trade "bar-1"');

      expect(store.get('bar-1')?.status).toBe('open');
    });

    it('falls through to Guard 4 when caller is not qwen-poly', async () => {
      seedTrade({ id: 'bar-op', entryPrice: 0.5, sizeUsd: 100, strategy: 'barrier-vol-quant' });

      await expect(
        closeTradeEarlyLive(store, 'bar-op', {
          reason: 'stop-loss',
          caller: 'operator',
          now: T0 + 30 * 60_000,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.45, 0.45),
        }),
      ).rejects.toThrow('binary anti-whipsaw requires hold >= 2h AND extreme adverse');
    });

    it('allows qwen-poly stop-loss on barrier-owned trade when extreme adverse AND hold >= 2h', async () => {
      // entry=0.60, bid=0.39 -> clv=-2100bps (<= -1500), lossRatio=-0.35 (<= -0.35), hold=2h
      seedTrade({ id: 'bar-ext', entryPrice: 0.6, sizeUsd: 100, strategy: 'barrier-vol-quant' });

      const res = await closeTradeEarlyLive(store, 'bar-ext', {
        reason: 'stop-loss',
        caller: 'qwen-poly',
        now: T0 + MIN_STOP_LOSS_HOLD_MS,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.39, 0.39),
      });

      expect(res.trade.status).toBe('closed');
      expect(res.pnl).toBe(-35);
    });

    it('allows qwen-poly thesis-broken on barrier-owned trade immediately (even with mild loss and 0 hold)', async () => {
      seedTrade({ id: 'bar-thesis', entryPrice: 0.5, sizeUsd: 100, strategy: 'barrier-vol-quant' });

      const res = await closeTradeEarlyLive(store, 'bar-thesis', {
        reason: 'thesis-broken',
        oracleEvidence: 'Official oracle statement invalidated barrier thesis',
        caller: 'qwen-poly',
        now: T0,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.45, 0.45),
      });

      expect(res.trade.status).toBe('closed');
      expect(res.trade.exit_reason).toBe('thesis-broken');
    });
  });

  // ---------------------------------------------------------------------------
  // EI8 — Guard 4: Binary Anti-Whipsaw Stop-Loss Boundaries
  // ---------------------------------------------------------------------------
  describe('EI8 — Guard 4: Binary Anti-Whipsaw Stop-Loss Threshold Boundaries', () => {
    it('enforces exact MIN_STOP_LOSS_HOLD_MS boundary (2h - 1ms blocked, 2h allowed)', async () => {
      // entry=0.60, bid=0.39 -> clv=-2100bps (<= -1500), lossRatio=-0.35 (<= -0.35)
      seedTrade({ id: 'sl-hold-under', entryPrice: 0.6, sizeUsd: 100 });
      await expect(
        closeTradeEarlyLive(store, 'sl-hold-under', {
          reason: 'stop-loss',
          now: T0 + MIN_STOP_LOSS_HOLD_MS - 1,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.39, 0.39),
        }),
      ).rejects.toThrow('binary anti-whipsaw requires hold >= 2h AND extreme adverse');
      expect(store.get('sl-hold-under')?.status).toBe('open');

      seedTrade({ id: 'sl-hold-exact', entryPrice: 0.6, sizeUsd: 100 });
      const res = await closeTradeEarlyLive(store, 'sl-hold-exact', {
        reason: 'stop-loss',
        now: T0 + MIN_STOP_LOSS_HOLD_MS,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.39, 0.39),
      });
      expect(res.trade.status).toBe('closed');
    });

    it('enforces exact EXTREME_SL_CLV_BPS boundary (-1499 blocked, -1500 allowed)', async () => {
      // entry=0.40, bid=0.25 -> exit=0.25, lossRatio=(0.25-0.40)/0.40 = -0.375 (<= -0.35)
      // For clvBps = -1499: mid = 0.2501 -> bid=0.25, ask=0.2502 -> mid=0.2501 -> round((0.2501-0.40)*10000)=-1499
      seedTrade({ id: 'sl-clv-under', entryPrice: 0.4, sizeUsd: 100 });
      await expect(
        closeTradeEarlyLive(store, 'sl-clv-under', {
          reason: 'stop-loss',
          now: T0 + MIN_STOP_LOSS_HOLD_MS,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.25, 0.2502),
        }),
      ).rejects.toThrow('clv=-1499bps');
      expect(store.get('sl-clv-under')?.status).toBe('open');

      // For clvBps = -1500: bid=0.25, ask=0.25 -> mid=0.25 -> clvBps=-1500
      seedTrade({ id: 'sl-clv-exact', entryPrice: 0.4, sizeUsd: 100 });
      const res = await closeTradeEarlyLive(store, 'sl-clv-exact', {
        reason: 'stop-loss',
        now: T0 + MIN_STOP_LOSS_HOLD_MS,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.25, 0.25),
      });
      expect(res.trade.status).toBe('closed');
      expect(res.trade.clv_bps).toBe(-1500);
    });

    it('enforces exact EXTREME_SL_LOSS_RATIO boundary (-0.34 blocked, -0.35 allowed)', async () => {
      // entry=0.50, bid=0.33 -> clv=-1700bps (<= -1500), lossRatio=(0.33-0.50)/0.50 = -0.34 (> -0.35)
      seedTrade({ id: 'sl-loss-under', entryPrice: 0.5, sizeUsd: 100 });
      await expect(
        closeTradeEarlyLive(store, 'sl-loss-under', {
          reason: 'stop-loss',
          now: T0 + MIN_STOP_LOSS_HOLD_MS,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.33, 0.33),
        }),
      ).rejects.toThrow('lossRatio=-34.0%');
      expect(store.get('sl-loss-under')?.status).toBe('open');

      // entry=0.60, bid=0.39 -> clv=-2100bps (<= -1500), lossRatio=(0.39-0.60)/0.60 = -0.35 (<= -0.35)
      seedTrade({ id: 'sl-loss-exact', entryPrice: 0.6, sizeUsd: 100 });
      const res = await closeTradeEarlyLive(store, 'sl-loss-exact', {
        reason: 'stop-loss',
        now: T0 + MIN_STOP_LOSS_HOLD_MS,
        clobMarketFetcher: async (cid) => makeMarket(cid),
        clobBookFetcher: async () => makeBook(0.39, 0.39),
      });
      expect(res.trade.status).toBe('closed');
      expect(res.pnl).toBe(-35);
    });

    it('matches stop-loss case-insensitively with surrounding whitespace', async () => {
      seedTrade({ id: 'sl-case', entryPrice: 0.5, sizeUsd: 100 });

      await expect(
        closeTradeEarlyLive(store, 'sl-case', {
          reason: '  Stop-Loss  ',
          now: T0 + 1000,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.45, 0.45),
        }),
      ).rejects.toThrow('binary anti-whipsaw');
    });

    it.each(['take-profit', 'thesis-broken', 'auto-tp-95c', 'stop-loss-manual'])(
      'allows non-stop-loss reason "%s" immediately at holdMs = 0 with mild loss (when oracleEvidence supplied for thesis-broken)',
      async (reason) => {
        const id = `bypass-${reason}`;
        seedTrade({ id, entryPrice: 0.5, sizeUsd: 100 });

        const res = await closeTradeEarlyLive(store, id, {
          reason,
          oracleEvidence: reason === 'thesis-broken' ? 'Official primary source invalidated thesis' : undefined,
          now: T0,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.45, 0.45),
        });

        expect(res.trade.status).toBe('closed');
        expect(res.trade.exit_reason).toBe(reason);
      },
    );

    it('blocks capital-rotation under 12h and thesis-broken under 2h without oracleEvidence', async () => {
      seedTrade({ id: 'churn-rot', entryPrice: 0.5, sizeUsd: 100 });
      await expect(
        closeTradeEarlyLive(store, 'churn-rot', {
          reason: 'capital-rotation',
          now: T0 + 30 * 60_000,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.48, 0.49),
        }),
      ).rejects.toThrow(/Capital-rotation blocked/i);

      seedTrade({ id: 'churn-thesis', entryPrice: 0.5, sizeUsd: 100 });
      await expect(
        closeTradeEarlyLive(store, 'churn-thesis', {
          reason: 'thesis-broken',
          now: T0 + 15 * 60_000,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.48, 0.49),
        }),
      ).rejects.toThrow(/Thesis-broken < 2h blocked/i);
    });
  });

  // ---------------------------------------------------------------------------
  // EI9 — Persistence failure & input purity
  // ---------------------------------------------------------------------------
  describe('EI9 — Persistence failure & input purity', () => {
    it('throws when store.closeEarly returns false (e.g. concurrent close race)', async () => {
      seedTrade({ id: 'race-1', entryPrice: 0.4 });
      vi.spyOn(store, 'closeEarly').mockReturnValue(false);

      await expect(
        closeTradeEarlyLive(store, 'race-1', {
          reason: 'take-profit',
          now: T0 + 1000,
          clobMarketFetcher: async (cid) => makeMarket(cid),
          clobBookFetcher: async () => makeBook(0.6, 0.62),
        }),
      ).rejects.toThrow('Failed to close trade "race-1"');
    });

    it('never mutates opts, market metadata, or orderbook payloads (deep-frozen)', async () => {
      seedTrade({ id: 'pure-1', entryPrice: 0.4 });
      const frozenMarket = Object.freeze({
        condition_id: '0xmkt-1',
        question: EXEMPT_QUESTION,
        tokens: Object.freeze([
          Object.freeze({ token_id: 't-yes', outcome: 'Yes' }),
          Object.freeze({ token_id: 't-no', outcome: 'No' }),
        ]) as ClobMarketMeta['tokens'],
      });
      const frozenBook = Object.freeze({
        bids: Object.freeze([Object.freeze({ price: '0.60', size: '100' })]) as unknown as RawBookLevel[],
        asks: Object.freeze([Object.freeze({ price: '0.62', size: '100' })]) as unknown as RawBookLevel[],
      });
      const frozenOpts = Object.freeze({
        reason: '  take-profit  ',
        now: T0 + 1000,
        caller: 'operator',
        clobMarketFetcher: async () => frozenMarket,
        clobBookFetcher: async () => frozenBook,
      });

      const res = await closeTradeEarlyLive(store, 'pure-1', frozenOpts);
      expect(res.trade.status).toBe('closed');
      expect(res.exitPrice).toBe(0.6);
    });
  });

  // ---------------------------------------------------------------------------
  // EI10 — evolveStrategyArm validation, cooldown, TSV lineage & purity
  // ---------------------------------------------------------------------------
  describe('EI10 — evolveStrategyArm invariants', () => {
    it('enforces min-length boundaries AFTER collapsing tabs/newlines and trimming (rule 14 vs 15, hyp 9 vs 10)', () => {
      // 14 chars after collapsing tabs/newlines -> throws
      expect(() =>
        evolveStrategyArm(store, {
          strategy: 'catalyst-news-lag',
          newRule: '\t12345678901234\n\r',
          hypothesis: 'Valid hypothesis here',
          now: T0,
        }),
      ).toThrow('--rule must be at least 15 characters');

      // 9 chars hypothesis -> throws
      expect(() =>
        evolveStrategyArm(store, {
          strategy: 'catalyst-news-lag',
          newRule: '123456789012345',
          hypothesis: '  123456789 \t',
          now: T0,
        }),
      ).toThrow('--hypothesis must be at least 10 characters');

      // Exact 15-char rule & 10-char hypothesis -> succeeds
      const res = evolveStrategyArm(store, {
        strategy: '  CATALYST-NEWS-LAG  ',
        newRule: '123456789012345',
        hypothesis: '1234567890',
        now: T0,
      });
      expect(res.updated.name).toBe('catalyst-news-lag');
      expect(res.updated.generation).toBe(2);
      expect(res.updated.rule_directive).toBe('123456789012345');
    });

    it('enforces exact 24h EVOLVE_COOLDOWN_MS on active gen >= 2 arms (gen 1 and pruned arms exempt)', () => {
      // Gen 1 -> Gen 2 succeeds immediately (no cooldown for gen 1)
      const g2 = evolveStrategyArm(store, {
        strategy: 'endgame-bond',
        newRule: 'Require >=8% net edge and <=5d expiry',
        hypothesis: 'Tighten endgame horizon',
        now: T0,
      });
      expect(g2.updated.generation).toBe(2);
      expect(g2.updated.status).toBe('active');

      // Gen 2 at 24h - 1ms -> RATE LIMITED
      expect(() =>
        evolveStrategyArm(store, {
          strategy: 'endgame-bond',
          newRule: 'Require >=9% net edge and <=4d expiry',
          hypothesis: 'Second tweak too soon',
          now: T0 + EVOLVE_COOLDOWN_MS - 1,
        }),
      ).toThrow('EVOLVE_RATE_LIMITED: strategy "endgame-bond" (gen 2)');

      // Gen 2 at exact 24h -> ALLOWED, bumps to Gen 3
      const g3 = evolveStrategyArm(store, {
        strategy: 'endgame-bond',
        newRule: 'Require >=9% net edge and <=4d expiry',
        hypothesis: 'Cooldown expired cleanly',
        now: T0 + EVOLVE_COOLDOWN_MS,
      });
      expect(g3.updated.generation).toBe(3);

      // Pruned arm at gen 3 within 24h -> ALLOWED (exempt from active-arm cooldown)
      const rawDb = new DatabaseSync(dbPath);
      rawDb.prepare(`UPDATE poly_strategies SET status = 'pruned' WHERE name = 'endgame-bond'`).run();
      rawDb.close();

      const g4 = evolveStrategyArm(store, {
        strategy: 'endgame-bond',
        newRule: 'Require >=10% net edge and <=3d expiry',
        hypothesis: 'Pruned arm enters shadow proof',
        now: T0 + EVOLVE_COOLDOWN_MS + 1000,
      });
      expect(g4.updated.generation).toBe(4);
    });

    it('writes 8-column TSV header once, sanitizes tabs/newlines, resolves default tsvPath, handles unknown arms, and keeps params pure', () => {
      const frozenParams = Object.freeze({
        strategy: 'custom-alpha-arm',
        newRule: 'Require\t>=7%\nedge\rand\tLOW UMA',
        hypothesis: 'Diagnosed\tfee\ndrag\ron fills',
        now: T0,
      });

      const first = evolveStrategyArm(store, frozenParams);
      expect(first.tsvPath).toBe(path.join(path.dirname(store.dbPath), 'strategy-evolution.tsv'));

      const second = evolveStrategyArm(store, {
        strategy: 'overreaction-fade',
        newRule: 'Require >=15% 24h retail panic spike',
        hypothesis: 'Filter mild noise spikes',
        now: T0 + 1000,
      });
      expect(second.tsvPath).toBe(first.tsvPath);

      const lines = fs.readFileSync(first.tsvPath, 'utf8').trimEnd().split('\n');
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe(
        'timestamp\tstrategy\tgeneration\tprev_status\tavg_clv_bps\tcombined_pnl\thypothesis\tnew_rule_directive',
      );

      const cols1 = lines[1].split('\t');
      expect(cols1).toEqual([
        new Date(T0).toISOString(),
        'custom-alpha-arm',
        String(first.updated.generation),
        'new',
        'na',
        '0.00',
        'Diagnosed fee drag on fills',
        'Require >=7% edge and LOW UMA',
      ]);

      const cols2 = lines[2].split('\t');
      expect(cols2).toHaveLength(8);
      expect(cols2[1]).toBe('overreaction-fade');
      expect(cols2[3]).toBe('active');
    });
  });
});
