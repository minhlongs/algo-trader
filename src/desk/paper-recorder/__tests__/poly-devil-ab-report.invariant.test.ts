/**
 * poly-devil-ab-report.invariant.test.ts — Invariant & Property Tests for
 * the PolyKit Devil A/B Report (poly-devil-ab-report.ts).
 *
 * EVERGREEN-INVARIANT-POLY-DEVIL-AB-REPORT: hunt implicit invariants &
 * counterexamples beyond the happy-path coverage in poly-devil-review.test.ts.
 *
 * Locks down (code loci in poly-devil-ab-report.ts):
 *  I1  Non-finite sanitization: latency_ms, pnl, clv_bps, est_prob must sanitize
 *      NaN/Infinity before aggregation — no NaN leakage into avgLatencyMs,
 *      realizedPnl, avgClvBps, or closedBrier.
 *  I2  Cross-arm trade deduplication: shared usedTradeIds set ensures each trade
 *      is linked to AT MOST ONE review (no double-counting across subagent/inline).
 *  I3  90-minute time-window constraint: only trades created within 90 minutes
 *      AFTER a review are linked; trades BEFORE or beyond 90m are skipped.
 *  I4  Verdict classification: case-insensitive PROCEED/CAUTION/KILL; unknown or
 *      null verdicts fall into `error` bucket (exhaustive classification).
 *  I5  Brier score guards: computed ONLY when trade is closed, est_prob is finite,
 *      and resolved_outcome is exactly 'YES' or 'NO' (strict equality).
 *  I6  Realized PnL rounding: 2-decimal rounding after accumulation prevents
 *      floating-point drift (0.1 + 0.2 = 0.30, not 0.30000000000000004).
 *  I7  Empty arm stats: zero reviews → early return emptyArmStats() (no division-
 *      by-zero on latencySum / reviews).
 *  I8  Null CLV/Brier semantics: avgClvBps and closedBrier are `null` (not 0)
 *      when no valid samples exist — distinguishes "no data" from "zero metric".
 *  I9  Database read-only: computeDevilAbReport NEVER mutates the ledger
 *      (readOnly: true at DB layer).
 *  I10 Missing table resilience: absent poly_devil_reviews or paper_trades_v3
 *      tables → empty arrays (no crash).
 *  I11 Probe exclusion: is_probe=1 reviews excluded from report.
 *  I12 Shadow mode exclusion: mode='shadow' trades excluded from report.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeDevilAbReport, formatDevilAbReport } from '../poly-devil-ab-report';
import { ensureDevilTable } from '../poly-devil-review';
import { SqlitePaperStore } from '../sqlite-paper-store';

describe('poly-devil-ab-report invariants', () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-devil-ab-invariant-'));
    dbPath = path.join(tmpDir, 'paper.db');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('I1 — non-finite sanitization', () => {
    it('sanitizes text-typed latency_ms to prevent NaN in avgLatencyMs', () => {
      // Counterexample: SQLite REAL affinity stores text as TEXT, so Number('abc') = NaN
      const store = new SqlitePaperStore(dbPath);
      store.close();
      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);

      const now = Date.UTC(2026, 11, 13, 12, 0, 0);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-text-latency', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now);

      // Inject text-typed latency via raw UPDATE (bypasses type coercion)
      db.prepare(`UPDATE poly_devil_reviews SET latency_ms = 'abc' WHERE id = ?`).run('d-text-latency');
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.reviews).toBe(1);
      expect(Number.isFinite(report.subagent.avgLatencyMs)).toBe(true);
      expect(report.subagent.avgLatencyMs).toBe(0); // NaN sanitized to 0
    });

    it('sanitizes text-typed pnl to prevent NaN in realizedPnl', () => {
      // Counterexample: SQLite REAL affinity stores text as TEXT, so Number('abc') = NaN
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      store.record({
        id: 'tr-text-pnl',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now,
      });
      store.markResolved('tr-text-pnl', {
        outcome: 'YES',
        pnl: 10.0,
        exitPrice: 1.0,
        resolutionSource: 'gamma',
        resolvedAt: now + 60_000,
      });
      store.close();

      // Inject text-typed pnl via raw UPDATE
      const db = new DatabaseSync(dbPath);
      db.prepare(`UPDATE paper_trades_v3 SET pnl = 'abc' WHERE id = ?`).run('tr-text-pnl');
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-text-pnl', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 10_000);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.closedTrades).toBe(1);
      expect(Number.isFinite(report.subagent.realizedPnl)).toBe(true);
      expect(report.subagent.realizedPnl).toBe(0); // NaN sanitized to 0
    });

    it('excludes text-typed clv_bps from avgClvBps (exercises isFinite guard)', () => {
      // Counterexample: SQLite REAL affinity stores text as TEXT, so Number('abc') = NaN.
      // This exercises the Number.isFinite(Number(clv_bps)) guard at poly-devil-ab-report.ts:95.
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      store.record({
        id: 'tr-text-clv',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now,
      });
      store.markResolved('tr-text-clv', {
        outcome: 'YES',
        pnl: 10.0,
        exitPrice: 1.0,
        resolutionSource: 'gamma',
        resolvedAt: now + 60_000,
      });
      store.close();

      // Inject text-typed clv_bps via raw UPDATE (bypasses type coercion)
      const db = new DatabaseSync(dbPath);
      db.prepare(`UPDATE paper_trades_v3 SET clv_bps = 'abc' WHERE id = ?`).run('tr-text-clv');
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-text-clv', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 10_000);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.linkedTrades).toBe(1);
      expect(report.subagent.avgClvBps).toBeNull(); // Text clv_bps excluded by isFinite guard
    });

    it('excludes text-typed est_prob from closedBrier', () => {
      // Counterexample: SQLite REAL affinity stores text as TEXT
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      store.record({
        id: 'tr-text-prob',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now,
      });
      store.markResolved('tr-text-prob', {
        outcome: 'YES',
        pnl: 10.0,
        exitPrice: 1.0,
        resolutionSource: 'gamma',
        resolvedAt: now + 60_000,
      });
      store.close();

      // Inject text-typed est_prob via raw UPDATE
      const db = new DatabaseSync(dbPath);
      db.prepare(`UPDATE paper_trades_v3 SET est_prob = 'invalid' WHERE id = ?`).run('tr-text-prob');
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-text-prob', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 10_000);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.closedTrades).toBe(1);
      expect(report.subagent.closedBrier).toBeNull(); // Text est_prob excluded
    });
  });

  describe('I2 — cross-arm trade deduplication', () => {
    it('links each trade to at most one review (shared usedTradeIds)', () => {
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      store.record({
        id: 'tr-shared',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now,
      });
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);

      // Two reviews on same market within 90m window
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-sub-1', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 20_000);

      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-inline-1', '0xmkt1', 'Q', 'YES', 'inline', 'PROCEED', 0.6, 'ok', 0, 0, now - 10_000);

      db.close();

      const report = computeDevilAbReport(dbPath);
      // Trade should be claimed by subagent (first in ORDER BY created_at ASC), not inline
      expect(report.subagent.linkedTrades).toBe(1);
      expect(report.inline.linkedTrades).toBe(0);
    });
  });

  describe('I3 — 90-minute time-window constraint', () => {
    it('links trade at exactly T+90min (boundary inclusive)', () => {
      const store = new SqlitePaperStore(dbPath);
      const reviewTime = Date.UTC(2026, 11, 13, 12, 0, 0);
      const tradeTime = reviewTime + 90 * 60 * 1000; // exactly 90 minutes

      store.record({
        id: 'tr-boundary-90',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: tradeTime,
      });
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-boundary', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, reviewTime);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.linkedTrades).toBe(1);
    });

    it('skips trade at T+91min (boundary exclusive)', () => {
      const store = new SqlitePaperStore(dbPath);
      const reviewTime = Date.UTC(2026, 11, 13, 12, 0, 0);
      const tradeTime = reviewTime + 91 * 60 * 1000; // 91 minutes

      store.record({
        id: 'tr-boundary-91',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: tradeTime,
      });
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-boundary-2', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, reviewTime);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.linkedTrades).toBe(0);
    });

    it('skips trade BEFORE review (temporal ordering)', () => {
      const store = new SqlitePaperStore(dbPath);
      const reviewTime = Date.UTC(2026, 11, 13, 12, 0, 0);
      const tradeTime = reviewTime - 60_000; // 1 minute BEFORE review

      store.record({
        id: 'tr-before',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: tradeTime,
      });
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-after', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, reviewTime);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.linkedTrades).toBe(0);
    });
  });

  describe('I4 — verdict classification', () => {
    it('classifies lowercase verdicts case-insensitively', () => {
      const store = new SqlitePaperStore(dbPath);
      store.close();
      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);

      const now = Date.UTC(2026, 11, 13, 12, 0, 0);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-lower-proceed', '0xmkt1', 'Q', 'YES', 'subagent', 'proceed', 0.6, 'ok', 0, 100, now);

      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-upper-kill', '0xmkt2', 'Q', 'YES', 'subagent', 'KILL', 0.2, 'risk', 0, 150, now);

      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.proceed).toBe(1);
      expect(report.subagent.kill).toBe(1);
    });

    it('classifies unknown verdicts as error', () => {
      const store = new SqlitePaperStore(dbPath);
      store.close();
      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);

      const now = Date.UTC(2026, 11, 13, 12, 0, 0);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-invalid', '0xmkt1', 'Q', 'YES', 'subagent', 'INVALID', 0.5, 'unknown', 0, 100, now);

      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.error).toBe(1);
    });
  });

  describe('I5 — Brier score guards', () => {
    it('excludes open trades from closedBrier', () => {
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      store.record({
        id: 'tr-open',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now,
      });
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-open', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 10_000);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.linkedTrades).toBe(1);
      expect(report.subagent.closedTrades).toBe(0);
      expect(report.subagent.closedBrier).toBeNull();
    });

    it('excludes invalid resolved_outcome (MAYBE) from closedBrier', () => {
      // Counterexample: SqlitePaperStore validation prevents 'MAYBE' at write time,
      // but legacy/corrupt data could have it — buildArmStats must guard.
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      store.record({
        id: 'tr-invalid-outcome',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now,
      });
      store.markResolved('tr-invalid-outcome', {
        outcome: 'YES',
        pnl: 10.0,
        exitPrice: 1.0,
        resolutionSource: 'gamma',
        resolvedAt: now + 60_000,
      });
      store.close();

      // Inject invalid outcome via raw UPDATE (bypasses validation)
      const db = new DatabaseSync(dbPath);
      db.prepare(`UPDATE paper_trades_v3 SET resolved_outcome = 'MAYBE' WHERE id = ?`).run('tr-invalid-outcome');
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-invalid-outcome', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 10_000);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.closedTrades).toBe(1);
      expect(report.subagent.closedBrier).toBeNull(); // Invalid outcome excluded from Brier
    });
  });

  describe('I6 — realized PnL rounding', () => {
    it('rounds realizedPnl to 2 decimal places', () => {
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      // Insert two trades on DIFFERENT markets to avoid dedup (I2)
      store.record({
        id: 'tr-round-1',
        marketId: '0xmkt-round-1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now,
      });
      store.markResolved('tr-round-1', {
        outcome: 'YES',
        pnl: 0.1,
        exitPrice: 1.0,
        resolutionSource: 'gamma',
        resolvedAt: now + 60_000,
      });

      store.record({
        id: 'tr-round-2',
        marketId: '0xmkt-round-2',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now + 1000,
      });
      store.markResolved('tr-round-2', {
        outcome: 'YES',
        pnl: 0.2,
        exitPrice: 1.0,
        resolutionSource: 'gamma',
        resolvedAt: now + 61_000,
      });
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);
      // Two reviews on the two different markets
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-round-1', '0xmkt-round-1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 10_000);

      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-round-2', '0xmkt-round-2', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 9_000);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.closedTrades).toBe(2);
      expect(report.subagent.realizedPnl).toBe(0.3);
    });
  });

  describe('I7 — empty arm stats', () => {
    it('returns emptyArmStats when no reviews exist', () => {
      const store = new SqlitePaperStore(dbPath);
      store.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.available).toBe(true);
      expect(report.subagent.reviews).toBe(0);
      expect(report.subagent.avgLatencyMs).toBe(0);
      expect(report.subagent.avgClvBps).toBeNull();
      expect(report.subagent.closedBrier).toBeNull();
    });

    it('returns available=false when DB file is missing', () => {
      const missingPath = path.join(tmpDir, 'no-such-db.db');
      const report = computeDevilAbReport(missingPath);
      expect(report.available).toBe(false);
      expect(report.dbPath).toBe(missingPath);
      expect(report.subagent.reviews).toBe(0);
      expect(report.inline.reviews).toBe(0);
    });
  });

  describe('I8 — null CLV/Brier semantics', () => {
    it('returns null avgClvBps when no valid CLV samples', () => {
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      store.record({
        id: 'tr-no-clv',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'active',
        createdAt: now,
      });
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-no-clv', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 10_000);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.linkedTrades).toBe(1);
      expect(report.subagent.avgClvBps).toBeNull();
    });
  });

  describe('I9 — database read-only', () => {
    it('computeDevilAbReport does not mutate the database', () => {
      const store = new SqlitePaperStore(dbPath);
      store.close();
      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);

      const now = Date.UTC(2026, 11, 13, 12, 0, 0);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-readonly', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now);
      db.close();

      const dbBefore = new DatabaseSync(dbPath, { readOnly: true });
      const beforeCount = dbBefore.prepare('SELECT COUNT(*) as cnt FROM poly_devil_reviews').get() as { cnt: number };
      dbBefore.close();

      computeDevilAbReport(dbPath);

      const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
      const afterCount = dbAfter.prepare('SELECT COUNT(*) as cnt FROM poly_devil_reviews').get() as { cnt: number };
      dbAfter.close();

      expect(beforeCount.cnt).toBe(afterCount.cnt);
    });
  });

  describe('I10 — missing table resilience', () => {
    it('returns empty stats when poly_devil_reviews table is absent', () => {
      const store = new SqlitePaperStore(dbPath);
      store.close();

      const db = new DatabaseSync(dbPath);
      db.exec('DROP TABLE IF EXISTS poly_devil_reviews');
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.available).toBe(true);
      expect(report.subagent.reviews).toBe(0);
      expect(report.inline.reviews).toBe(0);
    });

    it('returns empty stats when paper_trades_v3 table is absent', () => {
      const store = new SqlitePaperStore(dbPath);
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);
      db.exec('DROP TABLE IF EXISTS paper_trades_v3');
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.available).toBe(true);
      expect(report.subagent.linkedTrades).toBe(0);
    });
  });

  describe('I11 — probe exclusion', () => {
    it('excludes is_probe=1 reviews from report', () => {
      const store = new SqlitePaperStore(dbPath);
      store.close();
      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);

      const now = Date.UTC(2026, 11, 13, 12, 0, 0);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-probe', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 1, 100, now);

      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-real', '0xmkt2', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now);

      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.reviews).toBe(1);
    });
  });

  describe('I12 — shadow mode exclusion', () => {
    it('excludes mode=shadow trades from report', () => {
      const store = new SqlitePaperStore(dbPath);
      const now = Date.UTC(2026, 11, 13, 12, 0, 0);

      store.record({
        id: 'tr-shadow',
        marketId: '0xmkt1',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        estProb: 0.6,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.8,
        mode: 'shadow',
        createdAt: now,
      });
      store.close();

      const db = new DatabaseSync(dbPath);
      ensureDevilTable(db);
      db.prepare(
        `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('d-review-shadow', '0xmkt1', 'Q', 'YES', 'subagent', 'PROCEED', 0.6, 'ok', 0, 100, now - 10_000);
      db.close();

      const report = computeDevilAbReport(dbPath);
      expect(report.subagent.linkedTrades).toBe(0);
    });
  });

  describe('formatDevilAbReport null-safety', () => {
    it('formats report with null avgClvBps and closedBrier without throwing', () => {
      const report = computeDevilAbReport(dbPath);
      expect(() => formatDevilAbReport(report)).not.toThrow();
      const output = formatDevilAbReport(report);
      expect(output).toContain('avgClv=na');
      expect(output).toContain('brier=na');
    });
  });
});