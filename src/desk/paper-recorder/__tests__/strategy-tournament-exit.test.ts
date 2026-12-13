/**
 * Unit tests for strategy-tournament-exit.ts
 *
 * Deterministic coverage for:
 * - closeTradeEarlyLive: happy path, guard ordering, fee math, token lookup,
 *   bid liquidity edge cases, and reason normalization
 * - evolveStrategyArm: validation guards, TSV lineage append, generation bump,
 *   new-arm creation, and default tsvPath resolution
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { closeTradeEarlyLive, evolveStrategyArm } from '../strategy-tournament-exit';
import type { ClobMarketMeta } from '../poly-desk-inspector';

describe('strategy-tournament-exit', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 11, 4, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tournament-exit-'));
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

  describe('closeTradeEarlyLive — happy path', () => {
    it('closes open trade at live bestBid net of taker fee', async () => {
      store.record({
        id: 'exit-1',
        marketId: '0xexit',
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
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.55', size: '300' }],
        asks: [{ price: '0.57', size: '300' }],
      });

      const res = await closeTradeEarlyLive(store, 'exit-1', {
        reason: 'take-profit',
        now: t0 + 60_000,
        clobMarketFetcher,
        clobBookFetcher,
      });

      expect(res.trade.status).toBe('closed');
      expect(res.trade.exit_reason).toBe('take-profit');
      expect(res.trade.resolution_source).toBe('clob-early-exit');
      expect(res.exitPrice).toBeGreaterThan(0.4); // exit > entry
      expect(res.pnl).toBeGreaterThan(0); // profitable
      expect(res.trade.closed_at).toBe(t0 + 60_000);
    });

    it('selects correct token by side (YES vs NO)', async () => {
      store.record({
        id: 'exit-no',
        marketId: '0xno',
        side: 'NO',
        sizeUsd: 30,
        entryPrice: 0.3,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.8,
        createdAt: t0,
      });

      let fetchedTokenId = '';
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async (tokenId: string) => {
        fetchedTokenId = tokenId;
        return { bids: [{ price: '0.42', size: '200' }], asks: [{ price: '0.44', size: '200' }] };
      };

      await closeTradeEarlyLive(store, 'exit-no', {
        reason: 'manual-early-exit',
        now: t0 + 30_000,
        clobMarketFetcher,
        clobBookFetcher,
      });

      expect(fetchedTokenId).toBe('0xno-no'); // NO token selected
    });

    it('handles CLOB ascending bid order (worst first, best last)', async () => {
      store.record({
        id: 'exit-asc',
        marketId: '0xasc',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.5,
        strategy: 'barrier-vol-quant',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({
        bids: [
          { price: '0.02', size: '500' },
          { price: '0.45', size: '300' },
          { price: '0.68', size: '400' }, // best bid (highest)
        ],
        asks: [{ price: '0.70', size: '400' }],
      });

      const res = await closeTradeEarlyLive(store, 'exit-asc', {
        reason: 'manual-early-exit',
        now: t0 + 45_000,
        clobMarketFetcher,
        clobBookFetcher,
      });

      // Best bid 0.68 selected, not 0.02 or 0.45
      expect(res.exitPrice).toBeGreaterThan(0.6);
      expect(res.pnl).toBeGreaterThan(0);
    });
  });

  describe('closeTradeEarlyLive — guard ordering & fail-fast', () => {
    it('throws on missing trade id', async () => {
      await expect(
        closeTradeEarlyLive(store, 'nonexistent', {
          reason: 'test',
          now: t0,
          clobMarketFetcher: async () => null,
          clobBookFetcher: async () => null,
        }),
      ).rejects.toThrow(/Trade "nonexistent" not found/);
    });

    it('throws on already-closed trade', async () => {
      store.record({
        id: 'already-closed',
        marketId: '0xclosed',
        side: 'YES',
        sizeUsd: 25,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });
      store.closeEarly('already-closed', {
        exitPrice: 0.55,
        pnl: 2.5,
        reason: 'test',
        closedAt: t0 + 1000,
      });

      await expect(
        closeTradeEarlyLive(store, 'already-closed', {
          reason: 'test',
          now: t0 + 2000,
          clobMarketFetcher: async () => makeClobMarket('0xclosed'),
          clobBookFetcher: async () => ({ bids: [{ price: '0.6', size: '100' }] }),
        }),
      ).rejects.toThrow(/Trade "already-closed" is already closed/);
    });

    it('fails fast on corrupted entry_price=0 without burning CLOB fetches', async () => {
      // Insert legacy corrupted row via raw SQL (record() now rejects invalid economics)
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare(
          `INSERT INTO paper_trades_v3
           (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at, venue, mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 'polymarket', 'active')`,
        )
        .run('corrupt-entry', '0xcorrupt', 'YES', 50, 0, 'endgame-bond', 'unit-test', 0.8, t0);
      raw.close();

      let marketFetches = 0;
      let bookFetches = 0;
      const clobMarketFetcher = async (cid: string) => {
        marketFetches++;
        return makeClobMarket(cid);
      };
      const clobBookFetcher = async () => {
        bookFetches++;
        return { bids: [{ price: '0.55', size: '300' }] };
      };

      await expect(
        closeTradeEarlyLive(store, 'corrupt-entry', {
          reason: 'manual-early-exit',
          now: t0 + 60_000,
          clobMarketFetcher,
          clobBookFetcher,
        }),
      ).rejects.toThrow(/Invalid stored ledger entry_price\/size_usd/);

      expect(marketFetches).toBe(0); // fail-fast: no network consumed
      expect(bookFetches).toBe(0);
      expect(store.get('corrupt-entry')!.status).toBe('open'); // row untouched
    });

    it('fails fast on corrupted size_usd=0 without burning CLOB fetches', async () => {
      const raw = new DatabaseSync(dbPath);
      raw
        .prepare(
          `INSERT INTO paper_trades_v3
           (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at, venue, mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 'polymarket', 'active')`,
        )
        .run('corrupt-size', '0xcorrupt', 'NO', 0, 0.45, 'barrier-vol-quant', 'unit-test', 0.75, t0);
      raw.close();

      let marketFetches = 0;
      const clobMarketFetcher = async (cid: string) => {
        marketFetches++;
        return makeClobMarket(cid);
      };
      const clobBookFetcher = async () => ({ bids: [{ price: '0.5', size: '200' }] });

      await expect(
        closeTradeEarlyLive(store, 'corrupt-size', {
          reason: 'manual-early-exit',
          now: t0 + 60_000,
          clobMarketFetcher,
          clobBookFetcher,
        }),
      ).rejects.toThrow(/Invalid stored ledger entry_price\/size_usd/);

      expect(marketFetches).toBe(0);
    });
  });

  describe('closeTradeEarlyLive — CLOB fetch failure modes', () => {
    it('throws when CLOB market metadata is null', async () => {
      store.record({
        id: 'exit-null-meta',
        marketId: '0xnull',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      await expect(
        closeTradeEarlyLive(store, 'exit-null-meta', {
          reason: 'test',
          now: t0 + 1000,
          clobMarketFetcher: async () => null,
          clobBookFetcher: async () => ({ bids: [{ price: '0.55', size: '100' }] }),
        }),
      ).rejects.toThrow(/Unable to fetch CLOB market metadata/);
    });

    it('throws when CLOB market has no tokens array', async () => {
      store.record({
        id: 'exit-no-tokens',
        marketId: '0xnotokens',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: t0,
      });

      await expect(
        closeTradeEarlyLive(store, 'exit-no-tokens', {
          reason: 'test',
          now: t0 + 1000,
          clobMarketFetcher: async () => ({ condition_id: '0xnotokens', question: 'test?' }),
          clobBookFetcher: async () => ({ bids: [{ price: '0.55', size: '100' }] }),
        }),
      ).rejects.toThrow(/Unable to fetch CLOB market metadata/);
    });

    it('throws when side token not found in market', async () => {
      store.record({
        id: 'exit-no-token',
        marketId: '0xnotoken',
        side: 'YES',
        sizeUsd: 25,
        entryPrice: 0.4,
        strategy: 'barrier-vol-quant',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      await expect(
        closeTradeEarlyLive(store, 'exit-no-token', {
          reason: 'test',
          now: t0 + 1000,
          clobMarketFetcher: async () => ({
            condition_id: '0xnotoken',
            question: 'test?',
            tokens: [{ token_id: '0xnotoken-no', outcome: 'No' }], // missing YES
          }),
          clobBookFetcher: async () => ({ bids: [{ price: '0.5', size: '100' }] }),
        }),
      ).rejects.toThrow(/Outcome token YES not found/);
    });

    it('throws when book is null', async () => {
      store.record({
        id: 'exit-null-book',
        marketId: '0xnullbook',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      await expect(
        closeTradeEarlyLive(store, 'exit-null-book', {
          reason: 'test',
          now: t0 + 1000,
          clobMarketFetcher: async (cid) => makeClobMarket(cid),
          clobBookFetcher: async () => null,
        }),
      ).rejects.toThrow(/No live CLOB bid liquidity available/);
    });

    it('throws when book has empty bids array', async () => {
      store.record({
        id: 'exit-empty-bids',
        marketId: '0xempty',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: t0,
      });

      await expect(
        closeTradeEarlyLive(store, 'exit-empty-bids', {
          reason: 'test',
          now: t0 + 1000,
          clobMarketFetcher: async (cid) => makeClobMarket(cid),
          clobBookFetcher: async () => ({ bids: [], asks: [{ price: '0.6', size: '100' }] }),
        }),
      ).rejects.toThrow(/No live CLOB bid liquidity available/);
    });

    it('throws when best bid is 0 (no liquidity)', async () => {
      store.record({
        id: 'exit-zero-bid',
        marketId: '0xzero',
        side: 'YES',
        sizeUsd: 25,
        entryPrice: 0.4,
        strategy: 'barrier-vol-quant',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      await expect(
        closeTradeEarlyLive(store, 'exit-zero-bid', {
          reason: 'test',
          now: t0 + 1000,
          clobMarketFetcher: async (cid) => makeClobMarket(cid),
          clobBookFetcher: async () => ({ bids: [{ price: '0', size: '100' }] }),
        }),
      ).rejects.toThrow(/No live CLOB bid liquidity available/);
    });
  });

  describe('closeTradeEarlyLive — fee math & rounding', () => {
    it('applies taker fee and rounds exit price to 4 decimals', async () => {
      store.record({
        id: 'exit-fee',
        marketId: '0xfee',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.75,
        theme: 'central-banks', // politics category
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.61234567', size: '500' }], // 8 decimals
        asks: [{ price: '0.62', size: '500' }],
      });

      const res = await closeTradeEarlyLive(store, 'exit-fee', {
        reason: 'test',
        now: t0 + 1000,
        clobMarketFetcher,
        clobBookFetcher,
      });

      // bestBid=0.61234567, politics fee ~0.35% at p=0.61
      // exitPrice = round4(0.61234567 * (1 - 0.0035)) ≈ 0.6102
      expect(res.exitPrice).toBeLessThan(0.61234567); // fee deducted
      expect(res.exitPrice).toBeGreaterThan(0.6);
      expect(Number(res.exitPrice.toFixed(4))).toBe(res.exitPrice); // 4-decimal rounding
    });

    it('clamps exit price to 0.001 minimum', async () => {
      store.record({
        id: 'exit-clamp',
        marketId: '0xclamp',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.8,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.85,
        createdAt: t0,
      });

      // Simulate extreme fee scenario: bestBid very low
      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.0001', size: '100' }], // computeBestBid filters price < 1, but fee math could push below 0.001
        asks: [{ price: '0.0002', size: '100' }],
      });

      const res = await closeTradeEarlyLive(store, 'exit-clamp', {
        reason: 'test',
        now: t0 + 1000,
        clobMarketFetcher,
        clobBookFetcher,
      });

      // exitPrice clamped to 0.001 minimum
      expect(res.exitPrice).toBe(0.001);
      expect(res.pnl).toBeLessThan(0); // big loss
    });

    it('rounds P&L to 2 decimals', async () => {
      store.record({
        id: 'exit-pnl-round',
        marketId: '0xpnl',
        side: 'YES',
        sizeUsd: 33.33,
        entryPrice: 0.4567,
        strategy: 'barrier-vol-quant',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({
        bids: [{ price: '0.5678', size: '300' }],
        asks: [{ price: '0.58', size: '300' }],
      });

      const res = await closeTradeEarlyLive(store, 'exit-pnl-round', {
        reason: 'test',
        now: t0 + 1000,
        clobMarketFetcher,
        clobBookFetcher,
      });

      // pnl = round2(shares * exitPrice - sizeUsd)
      expect(Number(res.pnl.toFixed(2))).toBe(res.pnl); // 2-decimal rounding
    });
  });

  describe('closeTradeEarlyLive — reason normalization', () => {
    it('trims reason and defaults to manual-early-exit when empty', async () => {
      store.record({
        id: 'exit-reason-empty',
        marketId: '0xempty-reason',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({ bids: [{ price: '0.55', size: '100' }] });

      const res = await closeTradeEarlyLive(store, 'exit-reason-empty', {
        reason: '   ', // whitespace only
        now: t0 + 1000,
        clobMarketFetcher,
        clobBookFetcher,
      });

      expect(res.trade.exit_reason).toBe('manual-early-exit'); // fallback
    });

    it('trims leading/trailing whitespace from reason', async () => {
      store.record({
        id: 'exit-reason-trim',
        marketId: '0xtrim',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({ bids: [{ price: '0.55', size: '100' }] });

      const res = await closeTradeEarlyLive(store, 'exit-reason-trim', {
        reason: '  take-profit  ',
        now: t0 + 1000,
        clobMarketFetcher,
        clobBookFetcher,
      });

      expect(res.trade.exit_reason).toBe('take-profit'); // trimmed
    });
  });

  describe('closeTradeEarlyLive — timestamp handling', () => {
    it('uses provided now timestamp', async () => {
      store.record({
        id: 'exit-now',
        marketId: '0xnow',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'barrier-vol-quant',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({ bids: [{ price: '0.55', size: '100' }] });

      const customNow = t0 + 999_999;
      const res = await closeTradeEarlyLive(store, 'exit-now', {
        reason: 'test',
        now: customNow,
        clobMarketFetcher,
        clobBookFetcher,
      });

      expect(res.trade.closed_at).toBe(customNow);
    });

    it('defaults to Date.now() when now is omitted', async () => {
      store.record({
        id: 'exit-no-now',
        marketId: '0xno-now',
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: t0,
      });

      const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
      const clobBookFetcher = async () => ({ bids: [{ price: '0.55', size: '100' }] });

      const before = Date.now();
      const res = await closeTradeEarlyLive(store, 'exit-no-now', {
        reason: 'test',
        clobMarketFetcher,
        clobBookFetcher,
      });
      const after = Date.now();

      expect(res.trade.closed_at).toBeGreaterThanOrEqual(before);
      expect(res.trade.closed_at).toBeLessThanOrEqual(after);
    });
  });

  describe('evolveStrategyArm — validation guards', () => {
    it('throws when newRule is too short (<15 chars)', () => {
      expect(() =>
        evolveStrategyArm(store, {
          strategy: 'catalyst-news-lag',
          newRule: 'too short',
          hypothesis: 'Valid hypothesis for testing',
          now: t0,
        }),
      ).toThrow(/--rule must be at least 15 characters/);
    });

    it('throws when hypothesis is too short (<10 chars)', () => {
      expect(() =>
        evolveStrategyArm(store, {
          strategy: 'catalyst-news-lag',
          newRule: 'Valid rule with at least 15 characters',
          hypothesis: 'short',
          now: t0,
        }),
      ).toThrow(/--hypothesis must be at least 10 characters/);
    });

    it('normalizes strategy name to lowercase and trims whitespace', () => {
      const res = evolveStrategyArm(store, {
        strategy: '  CATALYST-NEWS-LAG  ',
        newRule: 'Valid rule with at least 15 characters',
        hypothesis: 'Valid hypothesis for testing',
        now: t0,
      });

      expect(res.updated.name).toBe('catalyst-news-lag');
    });

    it('strips tabs, CR, and LF from rule and hypothesis', () => {
      const res = evolveStrategyArm(store, {
        strategy: 'endgame-bond',
        newRule: 'Rule\twith\ttabs\r\nand newlines',
        hypothesis: 'Hypothesis\twith\ttabs\r\nand newlines',
        tsvPath: path.join(tmpDir, 'test.tsv'),
        now: t0,
      });

      expect(res.updated.rule_directive).toBe('Rule with tabs and newlines');
    });
  });

  describe('evolveStrategyArm — TSV lineage append', () => {
    it('creates TSV file with header when it does not exist', () => {
      const tsvPath = path.join(tmpDir, 'evolution.tsv');

      evolveStrategyArm(store, {
        strategy: 'catalyst-news-lag',
        newRule: 'Valid rule with at least 15 characters',
        hypothesis: 'Valid hypothesis for testing',
        tsvPath,
        now: t0,
      });

      expect(fs.existsSync(tsvPath)).toBe(true);
      const content = fs.readFileSync(tsvPath, 'utf8');
      expect(content).toContain('timestamp\tstrategy\tgeneration\tprev_status');
      // Seeded arm starts at generation 1; first evolve bumps it to 2.
      expect(content).toContain('catalyst-news-lag\t2\tactive');
    });

    it('appends lineage row on subsequent evolutions', () => {
      const tsvPath = path.join(tmpDir, 'evolution-append.tsv');

      // First evolution
      evolveStrategyArm(store, {
        strategy: 'endgame-bond',
        newRule: 'First rule with at least 15 characters',
        hypothesis: 'First hypothesis for testing',
        tsvPath,
        now: t0,
      });

      // Second evolution after 24h cooldown (generation bumps to 3)
      evolveStrategyArm(store, {
        strategy: 'endgame-bond',
        newRule: 'Second rule with at least 15 characters',
        hypothesis: 'Second hypothesis for testing',
        tsvPath,
        now: t0 + 24 * 3_600_000 + 60_000,
      });

      const content = fs.readFileSync(tsvPath, 'utf8');
      const lines = content.trim().split('\n');
      expect(lines).toHaveLength(3); // header + 2 rows
      // Seeded arm gen 1 → first evolve gen 2 → second evolve gen 3.
      expect(lines[1]).toContain('endgame-bond\t2\tactive');
      expect(lines[2]).toContain('endgame-bond\t3\tactive');
    });

    it('records previous status and CLV/PnL in TSV lineage', () => {
      const tsvPath = path.join(tmpDir, 'evolution-context.tsv');

      // Seed arm, then manually set it to pruned with some CLV history
      store.seedStrategies([{ name: 'test-arm', ruleDirective: 'initial' }], t0);
      store.updateStrategyBandit('test-arm', {
        status: 'pruned',
        kellyMultiplier: 0,
        alpha: 2,
        beta: 5,
        pruneReason: 'test',
        updatedAt: t0 + 1000,
      });

      evolveStrategyArm(store, {
        strategy: 'test-arm',
        newRule: 'Evolved rule with at least 15 characters',
        hypothesis: 'Evolved hypothesis for testing',
        tsvPath,
        now: t0 + 2000,
      });

      const content = fs.readFileSync(tsvPath, 'utf8');
      expect(content).toContain('test-arm\t2\tpruned'); // prev_status=pruned
    });

    it('uses default tsvPath when not provided', () => {
      const res = evolveStrategyArm(store, {
        strategy: 'barrier-vol-quant',
        newRule: 'Valid rule with at least 15 characters',
        hypothesis: 'Valid hypothesis for testing',
        now: t0,
      });

      // Default path: <dbDir>/strategy-evolution.tsv
      expect(res.tsvPath).toBe(path.join(path.dirname(dbPath), 'strategy-evolution.tsv'));
      expect(fs.existsSync(res.tsvPath)).toBe(true);
    });

    it('creates parent directories for tsvPath when needed', () => {
      const tsvPath = path.join(tmpDir, 'nested', 'dir', 'evolution.tsv');

      evolveStrategyArm(store, {
        strategy: 'catalyst-news-lag',
        newRule: 'Valid rule with at least 15 characters',
        hypothesis: 'Valid hypothesis for testing',
        tsvPath,
        now: t0,
      });

      expect(fs.existsSync(tsvPath)).toBe(true);
    });
  });

  describe('evolveStrategyArm — generation & arm creation', () => {
    it('bumps generation on existing arm', () => {
      store.seedStrategies([{ name: 'gen-test', ruleDirective: 'initial' }], t0);

      const res = evolveStrategyArm(store, {
        strategy: 'gen-test',
        newRule: 'Evolved rule with at least 15 characters',
        hypothesis: 'Evolved hypothesis for testing',
        now: t0 + 1000,
      });

      expect(res.updated.generation).toBe(2); // initial=1, evolved=2
    });

    it('creates new arm as pruned with generation=2 when arm does not exist', () => {
      const res = evolveStrategyArm(store, {
        strategy: 'new-arm-never-seen',
        newRule: 'Valid rule with at least 15 characters',
        hypothesis: 'Valid hypothesis for testing',
        now: t0,
      });

      expect(res.updated.name).toBe('new-arm-never-seen');
      expect(res.updated.status).toBe('pruned'); // new arms await shadow proof
      expect(res.updated.generation).toBe(2);
      expect(res.updated.prune_reason).toBe('evolved-new-arm-awaiting-shadow-proof');
    });

    it('updates strategy arm in database', () => {
      store.seedStrategies([{ name: 'db-update-test', ruleDirective: 'initial' }], t0);

      evolveStrategyArm(store, {
        strategy: 'db-update-test',
        newRule: 'Updated rule with at least 15 characters',
        hypothesis: 'Updated hypothesis for testing',
        now: t0 + 1000,
      });

      const arm = store.getStrategy('db-update-test');
      expect(arm!.rule_directive).toBe('Updated rule with at least 15 characters');
      expect(arm!.generation).toBe(2);
      expect(arm!.updated_at).toBe(t0 + 1000);
    });
  });

  describe('evolveStrategyArm — timestamp handling', () => {
    it('uses provided now timestamp for generation update', () => {
      store.seedStrategies([{ name: 'timestamp-test', ruleDirective: 'initial' }], t0);

      const customNow = t0 + 123_456;
      const res = evolveStrategyArm(store, {
        strategy: 'timestamp-test',
        newRule: 'Valid rule with at least 15 characters',
        hypothesis: 'Valid hypothesis for testing',
        now: customNow,
      });

      expect(res.updated.updated_at).toBe(customNow);
    });

    it('defaults to Date.now() when now is omitted', () => {
      const before = Date.now();
      const res = evolveStrategyArm(store, {
        strategy: 'catalyst-news-lag',
        newRule: 'Valid rule with at least 15 characters',
        hypothesis: 'Valid hypothesis for testing',
      });
      const after = Date.now();

      expect(res.updated.updated_at).toBeGreaterThanOrEqual(before);
      expect(res.updated.updated_at).toBeLessThanOrEqual(after);
    });
  });
});