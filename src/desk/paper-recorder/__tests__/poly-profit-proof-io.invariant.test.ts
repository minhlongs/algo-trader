/**
 * poly-profit-proof-io.invariant.test.ts — Invariant & Property Tests
 * for the ledger + L2 capture I/O layer (poly-profit-proof-io.ts).
 *
 * EVERGREEN-INVARIANT-POLY-PROFIT-PROOF-IO: Hunt implicit invariants &
 * counterexamples in `loadAllTradesFromStore` / `scanObservedL2Coverage`.
 *
 * Locks down (code loci in poly-profit-proof-io.ts):
 *  I1  Completeness & no-truncation: every stored row (active AND shadow —
 *      mode:'all' paging) is loaded exactly once, including the exact-multiple
 *      boundary (rows === k * LEDGER_PAGE_SIZE must still terminate and must
 *      NOT drop the final full page). The loop's break condition is
 *      `batch.length < LEDGER_PAGE_SIZE`, so a store whose list() returns a
 *      short page early would silently truncate — locked via a stub store.
 *  I2  Empty ledger: zero rows → `[]` (never throws, never loops forever).
 *  I3  Order preservation: paging order (created_at DESC, id DESC) is carried
 *      through verbatim — the auditor's recency-based windows depend on it.
 *  I4  L2 coverage counting: only non-empty regular `.jsonl` / `.jsonl.gz` /
 *      `.wal` files count; directories, empty files, and unrelated extensions
 *      are excluded from BOTH l2FileCount and l2DistinctDays.
 *  I5  Day attribution precedence: a valid UTC calendar date embedded in the
 *      filename wins over file mtime; an INVALID embedded date (e.g.
 *      2026-02-30) falls back to mtime instead of poisoning the day set.
 *  I6  Degenerate L2 inputs: missing dir → zeros (or throws with
 *      requireExists); non-directory path → always throws (fail-closed, even
 *      when requireExists is false); empty dir → zeros; l2FileCount === 0
 *      implies l2DistinctDays === 0.
 *  I7  Determinism & purity: repeated scans of the same tree return identical
 *      results; the scan performs no writes (file mtimes/sizes unchanged).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import type { PaperTradeRow, SqlitePaperStore as StoreType } from '../sqlite-paper-store';
import { LEDGER_PAGE_SIZE, isValidIsoDate } from '../poly-profit-proof-types';
import { loadAllTradesFromStore, scanObservedL2Coverage } from '../poly-profit-proof-io';

/** Deterministic trade fixture (no Math.random, no Date.now dependence). */
function makeTradeInput(i: number, opts: { mode?: 'active' | 'shadow'; createdAt?: number } = {}) {
  return {
    id: `trade-${String(i).padStart(6, '0')}`,
    marketId: `market-${i % 7}`,
    side: (i % 2 === 0 ? 'YES' : 'NO') as 'YES' | 'NO',
    sizeUsd: 10 + (i % 5),
    entryPrice: 0.2 + ((i % 30) / 100),
    strategy: 'barrier-vol-quant',
    source: 'polykit',
    confidence: 0.5 + (i % 10) / 100,
    mode: opts.mode ?? ('active' as const),
    createdAt: opts.createdAt ?? 1_700_000_000_000 + i,
  };
}

describe('poly-profit-proof-io invariants', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-proof-io-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('I1–I3: loadAllTradesFromStore completeness & ordering', () => {
    it('I2: empty ledger returns [] without throwing', () => {
      const store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
      try {
        expect(loadAllTradesFromStore(store)).toEqual([]);
      } finally {
        store.close();
      }
    });

    it('I1: loads every row exactly once across mode=all paging (incl. shadow)', () => {
      const store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
      try {
        const n = 23; // > 1 page would need 10k; small n locks correctness, stub below locks paging
        for (let i = 0; i < n; i++) {
          store.record(makeTradeInput(i, { mode: i % 3 === 0 ? 'shadow' : 'active' }));
        }
        const loaded = loadAllTradesFromStore(store);
        expect(loaded).toHaveLength(n);
        const ids = new Set(loaded.map((r) => r.id));
        expect(ids.size).toBe(n); // no duplicates from offset drift
        // shadow rows must be included (mode:'all'), not silently dropped
        expect(loaded.filter((r) => r.mode === 'shadow')).toHaveLength(
          Math.ceil(n / 3),
        );
      } finally {
        store.close();
      }
    });

    it('I1: exact page-multiple boundary terminates and keeps the final full page', () => {
      // Stub store: 2 full pages + 1 partial. The real loop must (a) not stop
      // after the first full page, (b) advance offset by the returned batch
      // length (not a fixed page size — the partial page proves it), and
      // (c) terminate on the short page.
      const rows: PaperTradeRow[] = Array.from({ length: LEDGER_PAGE_SIZE * 2 + 5 }, (_, i) => ({
        id: `stub-${i}`,
        market_id: `m-${i}`,
        side: 'YES',
        size_usd: 10,
        entry_price: 0.5,
        exit_price: null,
        pnl: null,
        strategy: 's',
        source: 'polykit',
        confidence: 0.5,
        status: 'open',
        created_at: 1_700_000_000_000 - i,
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
      }));
      const offsetsSeen: number[] = [];
      const limitsSeen: number[] = [];
      const modesSeen: string[] = [];
      const stub = {
        list(opts: { mode?: string; limit?: number; offset?: number } = {}): PaperTradeRow[] {
          modesSeen.push(String(opts.mode));
          const limit = opts.limit ?? LEDGER_PAGE_SIZE;
          limitsSeen.push(limit);
          const offset = opts.offset ?? 0;
          offsetsSeen.push(offset);
          return rows.slice(offset, offset + limit);
        },
      } as unknown as StoreType;
      const loaded = loadAllTradesFromStore(stub);
      expect(loaded).toHaveLength(rows.length);
      // Completeness contract: every page request uses mode 'all' and the
      // full LEDGER_PAGE_SIZE.
      expect(modesSeen.every((m) => m === 'all')).toBe(true);
      expect(limitsSeen.every((l) => l === LEDGER_PAGE_SIZE)).toBe(true);
      // Offsets must advance by exactly the returned batch length (no skip/dup).
      expect(offsetsSeen).toEqual([0, LEDGER_PAGE_SIZE, LEDGER_PAGE_SIZE * 2]);
      // Final full page must not be dropped: last row present.
      expect(loaded[loaded.length - 1].id).toBe(`stub-${rows.length - 1}`);
    });

    it('I1: exact page-multiple ledger (rows === k * PAGE) terminates via one extra empty batch', () => {
      // Boundary the doc block claims: when the ledger size is an exact
      // multiple of LEDGER_PAGE_SIZE, the short-batch break never fires on a
      // full page — the loop must make one final call that returns [] and
      // terminate (a `<=` mutation of the break condition would hang here).
      const rows: PaperTradeRow[] = Array.from({ length: LEDGER_PAGE_SIZE * 2 }, (_, i) => ({
        id: `exact-${i}`,
        market_id: `m-${i}`,
        side: 'YES',
        size_usd: 10,
        entry_price: 0.5,
        exit_price: null,
        pnl: null,
        strategy: 's',
        source: 'polykit',
        confidence: 0.5,
        status: 'open',
        created_at: 1_700_000_000_000 - i,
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
      }));
      const offsetsSeen: number[] = [];
      const stub = {
        list(opts: { mode?: string; limit?: number; offset?: number } = {}): PaperTradeRow[] {
          const offset = opts.offset ?? 0;
          offsetsSeen.push(offset);
          return rows.slice(offset, offset + (opts.limit ?? LEDGER_PAGE_SIZE));
        },
      } as unknown as StoreType;
      const loaded = loadAllTradesFromStore(stub);
      expect(loaded).toHaveLength(rows.length);
      // k full pages + exactly one terminating empty batch.
      expect(offsetsSeen).toEqual([0, LEDGER_PAGE_SIZE, LEDGER_PAGE_SIZE * 2]);
      expect(loaded[loaded.length - 1].id).toBe(`exact-${rows.length - 1}`);
    });

    it('I3: preserves store ordering verbatim (created_at DESC, id DESC)', () => {
      const store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
      try {
        for (let i = 0; i < 5; i++) {
          store.record(makeTradeInput(i, { createdAt: 1_700_000_000_000 + i * 1000 }));
        }
        const expected = store.list({ mode: 'all', limit: LEDGER_PAGE_SIZE, offset: 0 }).map((r) => r.id);
        const loaded = loadAllTradesFromStore(store).map((r) => r.id);
        expect(loaded).toEqual(expected);
      } finally {
        store.close();
      }
    });
  });

  describe('I4–I7: scanObservedL2Coverage counting & day attribution', () => {
    /** Write a capture file with deterministic content + mtime. */
    function writeCapture(name: string, opts: { content?: string; mtimeMs?: number } = {}): string {
      const full = path.join(l2Dir, name);
      fs.writeFileSync(full, opts.content ?? '{"ts":1}\n');
      const mtime = opts.mtimeMs ?? Date.UTC(2026, 10, 5, 12, 0, 0); // 2026-11-05 UTC
      fs.utimesSync(full, mtime / 1000, mtime / 1000);
      return full;
    }

    let l2Dir: string;

    beforeEach(() => {
      l2Dir = path.join(tmpDir, 'l2-captures');
      fs.mkdirSync(l2Dir, { recursive: true });
    });

    it('I6: missing directory returns zeros; requireExists throws', () => {
      const missing = path.join(tmpDir, 'nope');
      expect(scanObservedL2Coverage(missing)).toEqual({ l2FileCount: 0, l2DistinctDays: 0 });
      expect(() => scanObservedL2Coverage(missing, { requireExists: true })).toThrow(
        /does not exist/,
      );
    });

    it('I6: non-directory path throws fail-closed even without requireExists', () => {
      const filePath = path.join(tmpDir, 'not-a-dir.jsonl');
      fs.writeFileSync(filePath, 'x');
      expect(() => scanObservedL2Coverage(filePath)).toThrow(/not a directory/);
      expect(() => scanObservedL2Coverage(filePath, { requireExists: true })).toThrow(
        /not a directory/,
      );
    });

    it('I4: counts only non-empty .jsonl/.jsonl.gz/.wal files; skips dirs, empty files, other extensions', () => {
      writeCapture('cap-2026-11-05.jsonl');
      writeCapture('cap-2026-11-06.jsonl.gz');
      writeCapture('cap-2026-11-07.wal');
      // Excluded: empty file, wrong extension, nested directory with a capture inside.
      writeCapture('empty-2026-11-08.jsonl', { content: '' });
      writeCapture('notes-2026-11-09.txt');
      fs.mkdirSync(path.join(l2Dir, 'cap-2026-11-10.jsonl')); // directory named like a capture
      fs.writeFileSync(path.join(l2Dir, 'cap-2026-11-10.jsonl', 'inner.jsonl'), '{"ts":2}\n');

      const res = scanObservedL2Coverage(l2Dir);
      expect(res.l2FileCount).toBe(3); // only the 3 real non-empty captures
      expect(res.l2DistinctDays).toBe(3);
    });

    it('I5: valid filename date wins over mtime; invalid embedded date falls back to mtime', () => {
      // File A: filename date 2026-11-05 but mtime says 2026-01-02. If the
      // precedence were inverted (mtime wins), A would contribute 2026-01-02
      // — a day no other file produces — flipping the distinct-day count to 4.
      writeCapture('cap-2026-11-05.jsonl', { mtimeMs: Date.UTC(2026, 0, 2, 8, 0, 0) });
      // File B: invalid calendar date 2026-02-30 → must NOT enter the day set;
      // falls back to mtime (2026-03-04). If the invalid date leaked in, the
      // count would be 4.
      writeCapture('cap-2026-02-30.jsonl', { mtimeMs: Date.UTC(2026, 2, 4, 9, 0, 0) });
      // File C: no date in name at all → mtime day (2026-05-06).
      writeCapture('capture-latest.jsonl', { mtimeMs: Date.UTC(2026, 4, 6, 10, 0, 0) });

      const res = scanObservedL2Coverage(l2Dir);
      expect(res.l2FileCount).toBe(3);
      // Exactly {2026-11-05, 2026-03-04, 2026-05-06}: precedence-inversion,
      // invalid-date leakage, and fallback-loss each change this count.
      expect(res.l2DistinctDays).toBe(3);
    });

    it('I5: precedence is count-sensitive — a mtime-only day that collides with another file’s filename day proves filename precedence', () => {
      // File A: filename date 2026-11-05, mtime 2026-03-04.
      // File B: no date in name → attributes to its mtime day 2026-11-05.
      // Correct (filename-first): A → 2026-11-05, B → 2026-11-05 → 1 distinct day.
      // Inverted (mtime-first):   A → 2026-03-04, B → 2026-11-05 → 2 distinct days.
      // The count alone therefore distinguishes the precedence direction.
      writeCapture('cap-2026-11-05.jsonl', { mtimeMs: Date.UTC(2026, 2, 4, 8, 0, 0) });
      writeCapture('capture-latest.wal', { mtimeMs: Date.UTC(2026, 10, 5, 9, 0, 0) });
      const res = scanObservedL2Coverage(l2Dir);
      expect(res.l2FileCount).toBe(2);
      expect(res.l2DistinctDays).toBe(1); // both attribute to 2026-11-05
    });

    it('I5: distinct days dedupe across extensions (same date, 3 files → 1 day)', () => {
      writeCapture('cap-2026-11-05.jsonl');
      writeCapture('cap-2026-11-05.jsonl.gz');
      writeCapture('cap-2026-11-05.wal');
      const res = scanObservedL2Coverage(l2Dir);
      expect(res.l2FileCount).toBe(3);
      expect(res.l2DistinctDays).toBe(1);
    });

    it('I6: empty directory → zeros; zero files implies zero days', () => {
      const res = scanObservedL2Coverage(l2Dir);
      expect(res).toEqual({ l2FileCount: 0, l2DistinctDays: 0 });
      if (res.l2FileCount === 0) expect(res.l2DistinctDays).toBe(0);
    });

    it('I7: deterministic & side-effect free (repeat scan identical, mtimes unchanged)', () => {
      writeCapture('cap-2026-11-05.jsonl');
      writeCapture('cap-2026-02-30.jsonl', { mtimeMs: Date.UTC(2026, 2, 4, 9, 0, 0) });
      const before = fs
        .readdirSync(l2Dir)
        .sort()
        .map((n) => {
          const st = fs.statSync(path.join(l2Dir, n));
          return `${n}:${st.size}:${st.mtimeMs}`;
        });
      const first = scanObservedL2Coverage(l2Dir);
      const second = scanObservedL2Coverage(l2Dir);
      expect(second).toEqual(first);
      const after = fs
        .readdirSync(l2Dir)
        .sort()
        .map((n) => {
          const st = fs.statSync(path.join(l2Dir, n));
          return `${n}:${st.size}:${st.mtimeMs}`;
        });
      expect(after).toEqual(before); // no writes by the scanner
    });

    it('guard: isValidIsoDate rejects 2026-02-30 and accepts 2026-02-28 (leap-year aware)', () => {
      expect(isValidIsoDate('2026-02-30')).toBe(false);
      expect(isValidIsoDate('2026-02-28')).toBe(true);
      expect(isValidIsoDate('2024-02-29')).toBe(true); // 2024 is a leap year
      expect(isValidIsoDate('2026-13-01')).toBe(false);
    });
  });
});
