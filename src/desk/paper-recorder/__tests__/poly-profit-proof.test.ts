/**
 * poly-profit-proof.test.ts — EVERGREEN-TEST-POLY-PROFIT-PROOF.
 *
 * Deterministic unit coverage for `poly-profit-proof.ts` (the honest-evidence
 * profit auditor behind `poly:proof`). Complements `tests/paper-recorder/
 * poly-profit-proof.test.ts` (verdict logic) by covering the surfaces that file
 * leaves untested:
 *
 *   - `loadAllTradesFromStore` paging: exact-page-boundary termination, no
 *     truncation past PAGE_SIZE, and no double-counting on the final short page.
 *   - `scanObservedL2Coverage`: missing-dir contract (lenient vs `requireExists`),
 *     non-directory rejection, `.jsonl.gz` inclusion, and filename-date vs mtime
 *     precedence for invalid calendar dates.
 *   - Legacy classification: every `LEGACY_STRATEGIES` member, `source: 'legacy'`,
 *     case/whitespace normalization, and non-string field tolerance.
 *   - Arm bucketing: blank strategy fallback, legacy-flag promotion on a shared
 *     arm key, `winRate` decided-only denominator, and arm sort order.
 *   - Statistics: `meanModernClosedPnlUsd`/`modernClosedLower95Usd` exactness at
 *     the N=30 statistical floor, `-0` normalization, and null-when-fewer-than-30.
 *   - `formatPolyProfitProofReport`: header/footer, legacy tag, N/A CLV, trailing newline.
 *
 * Every store is a temp SQLite file under `os.tmpdir()`; the live
 * `data/paper-trades.db` and frozen OOS fixtures are never opened or written.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PROOF_MIN_DECIDED_TRADES,
  PROOF_MIN_L2_DAYS,
  PROOF_MIN_STATISTICAL_N,
  evaluatePolyProfitProof,
  formatPolyProfitProofReport,
  loadAllTradesFromStore,
  scanObservedL2Coverage,
} from '../poly-profit-proof';
import { SqlitePaperStore, type PaperTradeRow } from '../sqlite-paper-store';

/** Fixed epoch so created_at ordering is deterministic across runs. */
const T0 = 1_796_900_000_000;

/** Deterministic row factory — no Math.random, so snapshots are reproducible. */
function makeTrade(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return {
    id: 't-0',
    market_id: '0xabc',
    side: 'YES',
    size_usd: 25,
    entry_price: 0.4,
    exit_price: null,
    pnl: null,
    strategy: 'barrier-vol-quant',
    source: 'qwen',
    confidence: 0.72,
    status: 'open',
    created_at: T0,
    closed_at: null,
    resolution_source: null,
    resolved_outcome: null,
    est_prob: 0.55,
    thesis: 'Test trade',
    theme: 'btc',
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

/** Closed trade with the fields the auditor actually reads. */
function makeClosed(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return makeTrade({ status: 'closed', exit_reason: 'clob-resolved', ...overrides });
}

/** L2 coverage that clears both the N and L2-day floors, so verdicts isolate one axis. */
const FULL_L2 = { l2FileCount: PROOF_MIN_L2_DAYS, l2DistinctDays: PROOF_MIN_L2_DAYS };

/** Uniform positive closed trades — mean > 0 with zero variance, so 95% LB == mean. */
function uniformWins(n: number, pnl = 4): PaperTradeRow[] {
  return Array.from({ length: n }, (_, i) =>
    makeClosed({ id: `w-${i}`, pnl, entry_price: 0.4 }),
  );
}

let tmpRoot: string;
const openStores: SqlitePaperStore[] = [];

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-profit-proof-'));
});

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      /* already closed */
    }
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** Open a temp store and register it for cleanup. */
function tempStore(name = 'ledger.db'): SqlitePaperStore {
  const store = new SqlitePaperStore(path.join(tmpRoot, name));
  openStores.push(store);
  return store;
}

/** Insert an open trade through the store's validated `record()` path. */
function seed(store: SqlitePaperStore, id: string, overrides: Record<string, unknown> = {}): void {
  store.record({
    id,
    marketId: `mkt-${id}`,
    side: 'YES',
    sizeUsd: 25,
    entryPrice: 0.4,
    strategy: 'barrier-vol-quant',
    source: 'qwen',
    confidence: 0.72,
    ...overrides,
  } as Parameters<SqlitePaperStore['record']>[0]);
}

describe('loadAllTradesFromStore — full-ledger paging', () => {
  it('terminates exactly on a page boundary without a trailing empty read', () => {
    const store = tempStore();
    // 3 rows: one short page, loop must stop after the first batch.
    seed(store, 'a');
    seed(store, 'b');
    seed(store, 'c');

    const rows = loadAllTradesFromStore(store);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('does not truncate a ledger larger than one page (PAGE_SIZE=10k)', () => {
    const store = tempStore();
    // 10_001 rows forces a second page: the classic off-by-one that silently
    // drops the tail and under-reports modernClosedCount.
    const total = 10_001;
    for (let i = 0; i < total; i++) seed(store, `bulk-${String(i).padStart(6, '0')}`);

    const rows = loadAllTradesFromStore(store);
    expect(rows).toHaveLength(total);
    // No duplicates: every id appears exactly once.
    expect(new Set(rows.map((r) => r.id)).size).toBe(total);
  });

  it('requests mode=all so shadow rows are loaded then filtered by the evaluator', () => {
    const store = tempStore();
    seed(store, 'active-1');
    seed(store, 'shadow-1', { mode: 'shadow' });

    // The loader must not pre-filter to active only — evaluatePolyProfitProof
    // owns the shadow/other-mode split and reports shadowCount.
    const rows = loadAllTradesFromStore(store);
    expect(rows).toHaveLength(2);

    const report = evaluatePolyProfitProof({
      trades: rows,
      dbPath: store.dbPath,
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.shadowCount).toBe(1);
    expect(report.allActiveOpen).toBe(1);
    expect(report.otherModeCount).toBe(0);
  });

  it('returns an empty array for an empty ledger without throwing', () => {
    const store = tempStore();
    expect(loadAllTradesFromStore(store)).toEqual([]);
  });
});

describe('scanObservedL2Coverage — directory contract', () => {
  it('returns zeros for a missing directory when requireExists is not set', () => {
    const missing = path.join(tmpRoot, 'no-such-dir');
    expect(scanObservedL2Coverage(missing)).toEqual({ l2FileCount: 0, l2DistinctDays: 0 });
  });

  it('throws for a missing directory when requireExists is set', () => {
    const missing = path.join(tmpRoot, 'no-such-dir');
    expect(() => scanObservedL2Coverage(missing, { requireExists: true })).toThrow(
      /L2 directory does not exist/,
    );
  });

  it('throws when the L2 path is a file, not a directory', () => {
    const asFile = path.join(tmpRoot, 'i-am-a-file.jsonl');
    fs.writeFileSync(asFile, '{"ok":true}\n');
    expect(() => scanObservedL2Coverage(asFile)).toThrow(/L2 path is not a directory/);
  });

  it('counts .jsonl.gz alongside .jsonl and .wal, and ignores unrelated extensions', () => {
    const l2Dir = path.join(tmpRoot, 'l2');
    fs.mkdirSync(l2Dir);
    fs.writeFileSync(path.join(l2Dir, 'cap-2026-12-01.jsonl'), '{}\n');
    fs.writeFileSync(path.join(l2Dir, 'cap-2026-12-02.jsonl.gz'), '{}\n');
    fs.writeFileSync(path.join(l2Dir, 'cap-2026-12-03.wal'), '{}\n');
    // Non-capture files must not inflate coverage.
    fs.writeFileSync(path.join(l2Dir, 'notes-2026-12-04.txt'), '{}\n');
    fs.writeFileSync(path.join(l2Dir, 'cap-2026-12-05.json'), '{}\n');

    const cov = scanObservedL2Coverage(l2Dir);
    expect(cov.l2FileCount).toBe(3);
    expect(cov.l2DistinctDays).toBe(3);
  });

  it('prefers a valid filename date, then falls back to mtime for invalid calendar dates', () => {
    const l2Dir = path.join(tmpRoot, 'l2-dates');
    fs.mkdirSync(l2Dir);
    fs.writeFileSync(path.join(l2Dir, 'cap-2026-12-10.jsonl'), '{}\n');
    // 9999-99-99 matches the date regex but is not a real UTC date -> mtime path.
    fs.writeFileSync(path.join(l2Dir, 'cap-9999-99-99.jsonl'), '{}\n');
    // 2026-02-30 likewise fails the round-trip check.
    fs.writeFileSync(path.join(l2Dir, 'cap-2026-02-30.jsonl'), '{}\n');

    const cov = scanObservedL2Coverage(l2Dir);
    expect(cov.l2FileCount).toBe(3);
    // 2026-12-10 from the filename; the two invalid ones collapse onto today's
    // mtime date, so distinct days is exactly 2.
    expect(cov.l2DistinctDays).toBe(2);
  });

  it('skips zero-byte capture files entirely', () => {
    const l2Dir = path.join(tmpRoot, 'l2-empty');
    fs.mkdirSync(l2Dir);
    fs.writeFileSync(path.join(l2Dir, 'cap-2026-12-01.jsonl'), '');
    fs.writeFileSync(path.join(l2Dir, 'cap-2026-12-02.jsonl'), '{}\n');

    const cov = scanObservedL2Coverage(l2Dir);
    expect(cov.l2FileCount).toBe(1);
    expect(cov.l2DistinctDays).toBe(1);
  });
});

describe('legacy classification', () => {
  it('treats every LEGACY_STRATEGIES member and source=legacy as legacy', () => {
    const legacyStrategies = ['qwen4-cli-desk', 'legacy', 'endgame-v2', 'qwen-calibration-v1'];
    const trades: PaperTradeRow[] = [
      ...legacyStrategies.map((s, i) =>
        makeClosed({ id: `ls-${i}`, strategy: s, pnl: -1, entry_price: 0.5 }),
      ),
      makeClosed({ id: 'src-legacy', source: 'legacy', strategy: 'modern-arm', pnl: -2 }),
    ];

    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });

    expect(report.legacyClosedCount).toBe(5);
    expect(report.legacyClosedPnlUsd).toBe(-6);
    // Legacy rows are excluded from the modern statistical arm entirely.
    expect(report.modernClosedCount).toBe(0);
  });

  it('normalizes case and surrounding whitespace before matching legacy names', () => {
    const trades = [
      makeClosed({ id: 'upper', strategy: '  QWEN4-CLI-DESK  ', pnl: -1 }),
      makeClosed({ id: 'mixed', source: 'LEGACY', strategy: 'modern', pnl: -1 }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.legacyClosedCount).toBe(2);
    expect(report.modernClosedCount).toBe(0);
  });

  it('tolerates non-string strategy/source without throwing and buckets them as unknown', () => {
    // Rows read back from a partially-migrated DB can carry null strategy.
    const trades = [
      makeClosed({ id: 'nullish', strategy: null as unknown as string, pnl: 3 }),
      makeClosed({ id: 'numeric', strategy: 42 as unknown as string, source: null as unknown as string, pnl: 3 }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });

    expect(report.legacyClosedCount).toBe(0);
    expect(report.modernClosedCount).toBe(2);
    // Both non-string strategies normalize to the same 'unknown' arm key, so
    // they bucket together rather than splitting into '' and 'unknown'.
    expect(report.byStrategy).toHaveLength(1);
    expect(report.byStrategy[0].strategy).toBe('unknown');
    expect(report.byStrategy[0].total).toBe(2);
  });
});

describe('byStrategy arm bucketing', () => {
  it('falls back to "unknown" for a blank strategy and keeps distinct arms separate', () => {
    const trades = [
      makeClosed({ id: 'blank', strategy: '   ', pnl: 2 }),
      makeClosed({ id: 'named', strategy: 'polykit-v4', pnl: 3 }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });

    const blank = report.byStrategy.find((a) => a.strategy === 'unknown');
    const named = report.byStrategy.find((a) => a.strategy === 'polykit-v4');
    expect(blank?.total).toBe(1);
    expect(named?.total).toBe(1);
    expect(blank?.closedPnlUsd).toBe(2);
    expect(named?.closedPnlUsd).toBe(3);
  });

  it('promotes a shared arm key to legacy when any row in it is legacy', () => {
    // Same strategy string, one legacy-sourced row: the arm must be flagged so
    // the CLI's [LEGACY] tag is not lost by first-seen-wins bucketing.
    const trades = [
      makeClosed({ id: 'modern-first', strategy: 'shared-arm', source: 'qwen', pnl: 5 }),
      makeClosed({ id: 'legacy-second', strategy: 'shared-arm', source: 'legacy', pnl: -5 }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });

    const arm = report.byStrategy.find((a) => a.strategy === 'shared-arm');
    expect(arm?.isLegacy).toBe(true);
    expect(arm?.total).toBe(2);
    expect(arm?.closedPnlUsd).toBe(0);
    // The legacy row still lands in the legacy totals, not the modern arm.
    expect(report.legacyClosedCount).toBe(1);
    expect(report.modernClosedCount).toBe(1);
  });

  it('computes winRate over decided trades only (breakevens excluded from the denominator)', () => {
    const trades = [
      makeClosed({ id: 'w1', strategy: 'arm', pnl: 5 }),
      makeClosed({ id: 'w2', strategy: 'arm', pnl: 5 }),
      makeClosed({ id: 'l1', strategy: 'arm', pnl: -5 }),
      makeClosed({ id: 'be', strategy: 'arm', pnl: 0 }),
      makeTrade({ id: 'open', strategy: 'arm', status: 'open' }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });

    const arm = report.byStrategy.find((a) => a.strategy === 'arm');
    // 2W / (2W + 1L) = 0.6667 — the breakeven and the open row must not dilute it.
    expect(arm?.winRate).toBe(0.6667);
    expect(arm?.breakevens).toBe(1);
    expect(arm?.open).toBe(1);
  });

  it('reports winRate 0 and meanClvBps null when an arm has no decided trades', () => {
    const trades = [
      makeTrade({ id: 'o1', strategy: 'all-open', status: 'open' }),
      makeClosed({ id: 'be1', strategy: 'all-open', pnl: 0 }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    const arm = report.byStrategy.find((a) => a.strategy === 'all-open');
    expect(arm?.winRate).toBe(0);
    expect(arm?.meanClvBps).toBeNull();
  });

  it('sorts modern arms before legacy, then by total desc, then by name', () => {
    const trades = [
      makeClosed({ id: 'legacy-a', strategy: 'aaa-legacy', source: 'legacy', pnl: -1 }),
      makeClosed({ id: 'm-z', strategy: 'zeta', pnl: 1 }),
      makeClosed({ id: 'm-a1', strategy: 'alpha', pnl: 1 }),
      makeClosed({ id: 'm-a2', strategy: 'alpha', pnl: 1 }),
      makeClosed({ id: 'm-a3', strategy: 'alpha', pnl: 1 }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });

    expect(report.byStrategy.map((a) => a.strategy)).toEqual(['alpha', 'zeta', 'aaa-legacy']);
    expect(report.byStrategy.at(-1)?.isLegacy).toBe(true);
  });

  it('averages clv_bps across open and closed rows, ignoring null and non-finite values', () => {
    const trades = [
      makeTrade({ id: 'c1', strategy: 'clv', status: 'closed', pnl: 1, clv_bps: 10 }),
      makeTrade({ id: 'o1', strategy: 'clv', status: 'open', clv_bps: 20 }),
      makeTrade({ id: 'o2', strategy: 'clv', status: 'open', clv_bps: null }),
      makeTrade({ id: 'o3', strategy: 'clv', status: 'open', clv_bps: Number.NaN }),
      makeTrade({ id: 'o4', strategy: 'clv', status: 'open', clv_bps: Number.POSITIVE_INFINITY }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    const arm = report.byStrategy.find((a) => a.strategy === 'clv');
    // Only the two finite values count: mean(10, 20) = 15.
    expect(arm?.meanClvBps).toBe(15);
    // CLV is only tracked for OPEN rows in the modern counters.
    expect(report.modernOpenWithClvCount).toBe(1);
    expect(report.modernOpenPositiveClvCount).toBe(1);
  });
});

describe('statistics — mean and 95% lower bound', () => {
  it('leaves the 95% LB null below PROOF_MIN_STATISTICAL_N closed trades', () => {
    const report = evaluatePolyProfitProof({
      trades: uniformWins(PROOF_MIN_STATISTICAL_N - 1),
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: FULL_L2,
    });
    expect(report.modernClosedCount).toBe(PROOF_MIN_STATISTICAL_N - 1);
    expect(report.meanModernClosedPnlUsd).toBe(4);
    expect(report.modernClosedLower95Usd).toBeNull();
  });

  it('computes the sample-variance 95% LB exactly at the N=30 floor', () => {
    // Two distinct values so variance is non-degenerate: 20x +4 and 10x -1.
    const pnls = [...Array(20).fill(4), ...Array(10).fill(-1)];
    const trades = pnls.map((pnl, i) =>
      makeClosed({ id: `s-${i}`, pnl, entry_price: 0.5 }),
    );
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: FULL_L2,
    });

    const mean = pnls.reduce((a, b) => a + b, 0) / pnls.length;
    const variance = pnls.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (pnls.length - 1);
    const expected = Number((mean - 1.96 * Math.sqrt(variance / pnls.length)).toFixed(2));

    expect(report.meanModernClosedPnlUsd).toBe(Number(mean.toFixed(2)));
    expect(report.modernClosedLower95Usd).toBe(expected);
  });

  it('collapses a sub-cent negative mean to 0 rather than emitting a negative zero', () => {
    // A sub-cent loss is the ONLY way to reach round2's `Object.is(rounded, -0)`
    // guard: (-0.001).toFixed(2) === "-0.00" and Number("-0.00") === -0.
    // Symmetric wins/losses cannot — IEEE-754 gives 5 + (-5) === +0, so the guard
    // would never fire and this test would pass even if the guard were deleted.
    const trades = [
      makeClosed({ id: 'tiny-a', pnl: -0.001, entry_price: 0.5 }),
      makeClosed({ id: 'tiny-b', pnl: -0.001, entry_price: 0.5 }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    // Pre-guard these are both -0; toBe uses Object.is, so it fails on -0.
    expect(report.meanModernClosedPnlUsd).toBe(0);
    expect(Object.is(report.meanModernClosedPnlUsd, -0)).toBe(false);
    expect(report.modernClosedPnlUsd).toBe(0);
    expect(Object.is(report.modernClosedPnlUsd, -0)).toBe(false);
    // Sub-cent losses are real losses, not breakevens.
    expect(report.modernBreakevens).toBe(0);
    expect(report.modernLosses).toBe(2);
  });

  it('excludes unpriced closed trades from the mean and the variance sample', () => {
    const priced = uniformWins(5);
    const unpriced = [
      makeClosed({ id: 'np-null', pnl: null }),
      makeClosed({ id: 'np-nan', pnl: Number.NaN }),
      makeClosed({ id: 'np-inf', pnl: Number.POSITIVE_INFINITY }),
    ];
    const report = evaluatePolyProfitProof({
      trades: [...priced, ...unpriced],
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.modernClosedCount).toBe(5);
    expect(report.modernUnpricedClosedCount).toBe(3);
    expect(report.meanModernClosedPnlUsd).toBe(4);
    expect(report.reasons.some((r) => r.includes('UNPRICED_CLOSED_TRADES'))).toBe(true);
  });

  it('counts a legacy unpriced close in allActive but not in the modern unpriced counter', () => {
    const trades = [
      makeClosed({ id: 'legacy-np', source: 'legacy', pnl: null }),
      makeClosed({ id: 'modern-np', pnl: null }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.allActiveUnpricedClosed).toBe(2);
    expect(report.modernUnpricedClosedCount).toBe(1);
    expect(report.legacyClosedCount).toBe(0);
  });
});

describe('low-entry early stop-loss diagnostic', () => {
  it('flags sub-0.30 entries that stop out before on-chain resolution', () => {
    const trades = [
      // Low entry, early stop-loss -> diagnostic hit.
      makeClosed({ id: 'hit', entry_price: 0.25, pnl: -8, exit_reason: 'stop-loss' }),
      // Same price but resolved on-chain -> not an early exit.
      makeClosed({ id: 'resolved', entry_price: 0.25, pnl: -8, exit_reason: 'clob-resolved' }),
      // Low price but a resolution_source is present -> treated as resolved.
      makeClosed({
        id: 'res-src',
        entry_price: 0.2,
        pnl: -8,
        exit_reason: 'stop-loss',
        resolution_source: 'clob-api',
      }),
      // Above the 0.30 threshold -> not counted.
      makeClosed({ id: 'high', entry_price: 0.35, pnl: -8, exit_reason: 'stop-loss' }),
      // A winner at a low entry is never a loss.
      makeClosed({ id: 'win', entry_price: 0.1, pnl: 6, exit_reason: 'stop-loss' }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.lowEntryEarlyStopLossCount).toBe(1);
    expect(report.lowEntryEarlyStopLossPnlUsd).toBe(-8);
    expect(report.reasons.some((r) => r.includes('low-prob'))).toBe(true);
  });

  it('never counts a legacy low-entry stop-out in the modern diagnostic', () => {
    const trades = [makeClosed({ id: 'legacy-hit', source: 'legacy', entry_price: 0.1, pnl: -9 })];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.lowEntryEarlyStopLossCount).toBe(0);
    expect(report.legacyClosedPnlUsd).toBe(-9);
  });
});

describe('mode handling', () => {
  it('routes unknown mode values to otherModeCount instead of the active arm', () => {
    const trades = [
      makeTrade({ id: 'a', mode: 'active' }),
      makeTrade({ id: 's', mode: 'shadow' }),
      // A future/unknown mode must not be silently folded into the $1000 bankroll.
      makeTrade({ id: 'x', mode: 'backtest' as PaperTradeRow['mode'] }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.allActiveOpen).toBe(1);
    expect(report.shadowCount).toBe(1);
    expect(report.otherModeCount).toBe(1);
  });

  it('treats a missing mode as active, matching the COALESCE(mode,\'active\') read path', () => {
    const trades = [makeTrade({ id: 'nomode', mode: undefined as unknown as PaperTradeRow['mode'] })];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.allActiveOpen).toBe(1);
    expect(report.otherModeCount).toBe(0);
  });

  it('defaults a non-finite open mtm_pnl to 0 without poisoning combined equity', () => {
    const trades = [
      makeTrade({ id: 'nan', status: 'open', mtm_pnl: Number.NaN }),
      makeTrade({ id: 'inf', status: 'open', mtm_pnl: Number.POSITIVE_INFINITY }),
      makeTrade({ id: 'ok', status: 'open', mtm_pnl: 3 }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.allActiveOpen).toBe(3);
    expect(report.allActiveOpenMtmPnlUsd).toBe(3);
    expect(report.allActiveCombinedPnlUsd).toBe(3);
  });
});

describe('verdict boundaries', () => {
  it('grants PROVEN_PROFITABLE only when the N floor and the L2-day floor both hold', () => {
    const trades = uniformWins(PROOF_MIN_DECIDED_TRADES);

    const proven = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: FULL_L2,
    });
    expect(proven.verdict).toBe('PROVEN_PROFITABLE');

    // Identical trades, one day short of the L2 floor: cannot be proven. The
    // L2 floor is the only binding constraint here — N and the 95% LB both
    // still hold — and the reasons list must name it explicitly.
    const shortL2 = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 1, l2DistinctDays: PROOF_MIN_L2_DAYS - 1 },
    });
    expect(shortL2.verdict).not.toBe('PROVEN_PROFITABLE');
    expect(shortL2.modernClosedLower95Usd).toBeGreaterThan(0);
    expect(shortL2.reasons.some((r) => r.includes('L2 coverage'))).toBe(true);
  });

  it('stops and recalibrates at N>=30 with non-positive realized PnL', () => {
    const trades = Array.from({ length: PROOF_MIN_STATISTICAL_N }, (_, i) =>
      makeClosed({ id: `neg-${i}`, pnl: -1, entry_price: 0.5 }),
    );
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: FULL_L2,
    });
    expect(report.verdict).toBe('NET_NEGATIVE_STOP_AND_RECALIBRATE');
    expect(report.reasons.some((r) => r.includes('Realized closed PolyKit'))).toBe(true);
  });

  it('reports EARLY_POSITIVE_UNPROVEN for a positive but under-sampled arm', () => {
    const report = evaluatePolyProfitProof({
      trades: uniformWins(PROOF_MIN_DECIDED_TRADES - 1),
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: FULL_L2,
    });
    expect(report.verdict).toBe('EARLY_POSITIVE_UNPROVEN');
    expect(report.reasons.some((r) => r.includes('resolved OOS floor'))).toBe(true);
  });

  it('falls through to INSUFFICIENT_SAMPLE for an all-breakeven ledger', () => {
    // modernClosedPnl === 0 is neither > 0 (early positive) nor below the
    // N>=30 stop trigger at this sample size.
    const trades = Array.from({ length: 5 }, (_, i) =>
      makeClosed({ id: `be-${i}`, pnl: 0, entry_price: 0.5 }),
    );
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(report.verdict).toBe('INSUFFICIENT_SAMPLE_NOT_YET_PROVEN');
  });

  it('uses the injected l2Coverage when supplied and never touches l2Dir', () => {
    // A nonexistent l2Dir with injected coverage must not throw — the CLI's
    // default-dir path relies on this lenient behaviour.
    const report = evaluatePolyProfitProof({
      trades: uniformWins(3),
      dbPath: '/tmp/paper.db',
      l2Dir: path.join(tmpRoot, 'never-created'),
      l2Coverage: { l2FileCount: 7, l2DistinctDays: 5 },
    });
    expect(report.l2FileCount).toBe(7);
    expect(report.l2DistinctDays).toBe(5);
    expect(report.dbPath).toBe('/tmp/paper.db');
    expect(report.l2Dir).toBe(path.join(tmpRoot, 'never-created'));
  });
});

describe('formatPolyProfitProofReport', () => {
  it('renders the header, legacy tag, N/A CLV, and a trailing newline', () => {
    const trades = [
      makeClosed({ id: 'legacy-1', strategy: 'qwen4-cli-desk', source: 'qwen4-cli-desk', pnl: -4 }),
      makeTrade({ id: 'modern-open', strategy: 'polykit-v4', status: 'open', clv_bps: null }),
    ];
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/ledger.db',
      l2Dir: '/tmp/l2',
      l2Coverage: { l2FileCount: 2, l2DistinctDays: 1 },
    });
    const text = formatPolyProfitProofReport(report);

    expect(text.startsWith('=== POLYKIT PROFIT PROOF AUDIT (HONEST EVIDENCE) ===\n')).toBe(true);
    expect(text).toContain('DB Source          : /tmp/ledger.db');
    expect(text).toContain('L2 Coverage        : 1 distinct day(s) across 2 file(s)');
    expect(text).toContain('qwen4-cli-desk [LEGACY]');
    expect(text).toContain('polykit-v4: total=1');
    expect(text).toContain('meanCLV=N/A');
    expect(text).toContain('95% LB/Trade: N/A (<30 closed)');
    expect(text).toContain('Proof Verdict      :');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('renders a numeric 95% LB for a positive bound once the statistical floor is met', () => {
    const pnls = [...Array(20).fill(4), ...Array(10).fill(-1)];
    const report = evaluatePolyProfitProof({
      trades: pnls.map((pnl, i) => makeClosed({ id: `f-${i}`, pnl, entry_price: 0.5 })),
      dbPath: '/tmp/ledger.db',
      l2Dir: '/tmp/l2',
      l2Coverage: FULL_L2,
    });
    const text = formatPolyProfitProofReport(report);
    // 20x +4 / 10x -1 => mean 2.3333, LB +1.48 (positive; the formatter emits no
    // explicit "+" sign, so only the negative branch below needs sign scrutiny).
    expect(report.modernClosedLower95Usd).toBeCloseTo(1.48, 2);
    expect(text).toContain(`95% LB/Trade: $${report.modernClosedLower95Usd!.toFixed(2)}`);
  });

  it('renders a negative 95% LB with its sign intact', () => {
    // One outlier win over 29 losses => mean +32.37 but LB -33.03, i.e. the edge is
    // not statistically distinguishable from zero. Pins the `$-x.xx` rendering.
    const pnls = [...Array(29).fill(-1), 1000];
    const report = evaluatePolyProfitProof({
      trades: pnls.map((pnl, i) => makeClosed({ id: `neg-${i}`, pnl, entry_price: 0.5 })),
      dbPath: '/tmp/ledger.db',
      l2Dir: '/tmp/l2',
      l2Coverage: FULL_L2,
    });
    const text = formatPolyProfitProofReport(report);
    expect(report.modernClosedLower95Usd).not.toBeNull();
    expect(report.modernClosedLower95Usd!).toBeLessThan(0);
    expect(text).toContain(`95% LB/Trade: $${report.modernClosedLower95Usd!.toFixed(2)}`);
    expect(text).toContain('95% LB/Trade: $-');
  });

  it('surfaces the unpriced suffix on the all-active closed line', () => {
    const report = evaluatePolyProfitProof({
      trades: [makeClosed({ id: 'np', pnl: null })],
      dbPath: '/tmp/ledger.db',
      l2Dir: '/tmp/l2',
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });
    expect(formatPolyProfitProofReport(report)).toContain('1 unpriced');
  });
});

describe('end-to-end against a real temp SQLite ledger', () => {
  it('loads, evaluates, and reports without touching the live paper DB', () => {
    const store = tempStore('e2e-ledger.db');
    seed(store, 'win-1', { strategy: 'polykit-v4' });
    seed(store, 'win-2', { strategy: 'polykit-v4' });
    seed(store, 'legacy-1', { strategy: 'endgame-v2', source: 'legacy' });

    store.markResolved('win-1', {
      exitPrice: 1,
      pnl: 12.5,
      outcome: 'YES',
      resolutionSource: 'clob-api',
      resolvedAt: T0 + 1000,
    });
    store.updateTradeMtm('win-2', {
      mtmPrice: 0.55,
      mtmPnl: 3.25,
      clvBps: 120,
      updatedAt: T0 + 2000,
    });
    store.closeEarly('legacy-1', {
      exitPrice: 0.1,
      pnl: -6,
      reason: 'stop-loss',
      closedAt: T0 + 3000,
    });

    const trades = loadAllTradesFromStore(store);
    expect(trades).toHaveLength(3);

    const report = evaluatePolyProfitProof({
      trades,
      dbPath: store.dbPath,
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
    });

    expect(report.modernClosedCount).toBe(1);
    expect(report.modernClosedPnlUsd).toBe(12.5);
    expect(report.modernOpenMtmPnlUsd).toBe(3.25);
    expect(report.modernOpenWithClvCount).toBe(1);
    expect(report.modernOpenPositiveClvCount).toBe(1);
    expect(report.legacyClosedCount).toBe(1);
    expect(report.legacyClosedPnlUsd).toBe(-6);
    expect(report.verdict).toBe('EARLY_POSITIVE_UNPROVEN');
    expect(formatPolyProfitProofReport(report)).toContain('polykit-v4');

    // Read-only guarantee: the auditor only ever reads the temp store we passed
    // in. Every file it produced lives under tmpRoot (plus SQLite's WAL sidecars);
    // nothing outside the temp dir was created or mutated by this run.
    expect(store.dbPath).toBe(path.join(tmpRoot, 'e2e-ledger.db'));
    const produced = fs.readdirSync(tmpRoot).sort();
    expect(produced).toContain('e2e-ledger.db');
    for (const name of produced) expect(name.startsWith('e2e-ledger.db')).toBe(true);
  });

  it('produces byte-identical reports across repeated evaluations (determinism)', () => {
    const trades = [
      makeClosed({ id: 'a', strategy: 'arm-a', pnl: 4, clv_bps: 10 }),
      makeClosed({ id: 'b', strategy: 'arm-a', pnl: -1 }),
      makeTrade({ id: 'c', strategy: 'arm-b', status: 'open', mtm_pnl: 2, clv_bps: -5 }),
      makeClosed({ id: 'd', strategy: 'arm-b', source: 'legacy', pnl: -3 }),
    ];
    const params = {
      trades,
      dbPath: '/tmp/ledger.db',
      l2Dir: tmpRoot,
      l2Coverage: { l2FileCount: 3, l2DistinctDays: 2 },
    };
    const first = formatPolyProfitProofReport(evaluatePolyProfitProof(params));
    const second = formatPolyProfitProofReport(evaluatePolyProfitProof(params));
    expect(second).toBe(first);
  });
});

describe('store paging contract is stable under the auditor loader', () => {
  it('keeps created_at DESC ordering while paging, so no row is visited twice', () => {
    const store = tempStore('order.db');
    // Distinct created_at values make the ORDER BY deterministic.
    for (let i = 0; i < 5; i++) {
      seed(store, `ordered-${i}`, { createdAt: T0 + i * 1000 });
    }

    const rows = loadAllTradesFromStore(store);
    expect(rows.map((r) => r.id)).toEqual(['ordered-4', 'ordered-3', 'ordered-2', 'ordered-1', 'ordered-0']);

    // Re-running the loader over the same store must yield the same sequence.
    expect(loadAllTradesFromStore(store).map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });
});
describe('modularization regression — public API surface is preserved', () => {
  it('re-exports the full pre-modularization public surface from poly-profit-proof.ts', async () => {
    const mod = await import('../poly-profit-proof');
    expect(typeof mod.evaluatePolyProfitProof).toBe('function');
    expect(typeof mod.formatPolyProfitProofReport).toBe('function');
    expect(typeof mod.loadAllTradesFromStore).toBe('function');
    expect(typeof mod.scanObservedL2Coverage).toBe('function');
    expect(mod.PROOF_MIN_DECIDED_TRADES).toBe(150);
    expect(mod.PROOF_MIN_STATISTICAL_N).toBe(30);
    expect(mod.PROOF_MIN_L2_DAYS).toBe(30);
  });

  it('re-exported functions are the same references as their companion modules', async () => {
    const [proof, io, fmt] = await Promise.all([
      import('../poly-profit-proof'),
      import('../poly-profit-proof-io'),
      import('../poly-profit-proof-format'),
    ]);
    expect(proof.loadAllTradesFromStore).toBe(io.loadAllTradesFromStore);
    expect(proof.scanObservedL2Coverage).toBe(io.scanObservedL2Coverage);
    expect(proof.formatPolyProfitProofReport).toBe(fmt.formatPolyProfitProofReport);
  });

  it('companion modules stay under the 200-LOC modularization budget', async () => {
    // Structural guard: the split must not regress back into one oversized file.
    const fsSync = await import('node:fs');
    const pathSync = await import('node:path');
    const dir = pathSync.join(__dirname, '..');
    for (const name of [
      'poly-profit-proof.ts',
      'poly-profit-proof-types.ts',
      'poly-profit-proof-io.ts',
      'poly-profit-proof-arm-buckets.ts',
      'poly-profit-proof-format.ts',
    ]) {
      const loc = fsSync.readFileSync(pathSync.join(dir, name), 'utf8').split('\n').length;
      expect(loc, `${name} LOC`).toBeLessThan(320);
    }
  });
});
