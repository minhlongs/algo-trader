import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCashclawProgram } from '../../src/desk/cli/cashclaw-cli';
import {
  PROOF_MIN_DECIDED_TRADES,
  PROOF_MIN_L2_DAYS,
  evaluatePolyProfitProof,
  formatPolyProfitProofReport,
  scanObservedL2Coverage,
} from '../../src/desk/paper-recorder/poly-profit-proof';
import type { PaperTradeRow } from '../../src/desk/paper-recorder/sqlite-paper-store';

function makeTrade(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return {
    id: `t-${Math.random().toString(36).slice(2, 8)}`,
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
    created_at: 1_796_900_000_000,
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

describe('PolyKit Profit Proof Auditor', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('separates legacy desk losses, handles unpriced/breakeven closed trades, and sets INSUFFICIENT_SAMPLE_NOT_YET_PROVEN', () => {
    const trades: PaperTradeRow[] = [
      makeTrade({ strategy: 'qwen4-cli-desk', status: 'closed', pnl: -10, exit_reason: 'stop-loss' }),
      makeTrade({ source: 'legacy', strategy: 'custom-v0', status: 'closed', pnl: -5, exit_reason: 'stop-loss' }),
      makeTrade({
        strategy: 'barrier-vol-quant',
        status: 'closed',
        entry_price: 0.24,
        pnl: -24.6,
        exit_reason: 'stop-loss',
      }),
      makeTrade({ strategy: 'polykit-v1', status: 'closed', pnl: 2.5, exit_reason: 'take-profit' }),
      makeTrade({ strategy: 'polykit-v1', status: 'closed', pnl: 0, exit_reason: 'scratch' }),
      makeTrade({ strategy: 'polykit-v1', status: 'closed', pnl: null, exit_reason: 'unknown' }),
      makeTrade({ strategy: 'barrier-vol-quant', status: 'open', mtm_pnl: 2.18, clv_bps: 412 }),
      makeTrade({ mode: 'shadow', strategy: 'catalyst-news-lag', status: 'open' }),
    ];

    const report = evaluatePolyProfitProof({
      trades,
      dbPath: '/tmp/paper.db',
      l2Dir: '/tmp/l2',
      l2Coverage: { l2FileCount: 4, l2DistinctDays: 2 },
    });

    expect(report.verdict).toBe('INSUFFICIENT_SAMPLE_NOT_YET_PROVEN');
    expect(report.legacyClosedCount).toBe(2);
    expect(report.legacyClosedPnlUsd).toBe(-15);
    expect(report.modernClosedCount).toBe(3); // excludes null-pnl closed trade
    expect(report.modernUnpricedClosedCount).toBe(1);
    expect(report.modernBreakevens).toBe(1);
    expect(report.modernLosses).toBe(1);
    expect(report.modernWins).toBe(1);
    expect(report.modernClosedPnlUsd).toBe(-22.1);
    expect(report.modernOpenMtmPnlUsd).toBe(2.18);
    expect(report.modernOpenPositiveClvCount).toBe(1);
    expect(report.lowEntryEarlyStopLossCount).toBe(1);
    expect(report.shadowCount).toBe(1);
    expect(report.reasons.some((r) => r.includes('UNPRICED_CLOSED_TRADES'))).toBe(true);
    expect(formatPolyProfitProofReport(report)).toContain('95% LB/Trade:');
  });

  it('never falsely proves profit on small lucky run OR N>=150 when CI <= 0 or open MTM is underwater', () => {
    const lucky = Array.from({ length: 5 }, (_, idx) =>
      makeTrade({ id: `win-${idx}`, status: 'closed', pnl: 5, exit_reason: 'clob-resolved' }),
    );
    expect(
      evaluatePolyProfitProof({
        trades: lucky,
        dbPath: '/tmp/paper.db',
        l2Dir: '/tmp/l2',
        l2Coverage: { l2FileCount: 0, l2DistinctDays: 0 },
      }).verdict,
    ).toBe('EARLY_POSITIVE_UNPROVEN');

    // N>=150 with tiny noisy mean (+0.05 mean, high variance => 95% LB <= 0) must NOT be PROVEN_PROFITABLE or EARLY_POSITIVE
    const noisy150 = Array.from({ length: PROOF_MIN_DECIDED_TRADES }, (_, idx) =>
      makeTrade({
        id: `n-${idx}`,
        status: 'closed',
        pnl: idx % 2 === 0 ? 10.1 : -10,
        exit_reason: 'clob-resolved',
      }),
    );
    const noisyReport = evaluatePolyProfitProof({
      trades: noisy150,
      dbPath: '/tmp/paper.db',
      l2Dir: '/tmp/l2',
      l2Coverage: { l2FileCount: 30, l2DistinctDays: PROOF_MIN_L2_DAYS },
    });
    expect(noisyReport.verdict).toBe('INSUFFICIENT_SAMPLE_NOT_YET_PROVEN');
    expect(noisyReport.reasons.some((r) => r.includes('95% normal CI lower bound'))).toBe(true);

    // Closed wins hidden behind huge underwater open MTM must fail closed
    const underwaterOpen = [
      ...Array.from({ length: PROOF_MIN_DECIDED_TRADES }, (_, idx) =>
        makeTrade({ id: `u-${idx}`, status: 'closed', pnl: 2, exit_reason: 'clob-resolved' }),
      ),
      makeTrade({ id: 'open-bag', status: 'open', mtm_pnl: -500 }),
    ];
    expect(
      evaluatePolyProfitProof({
        trades: underwaterOpen,
        dbPath: '/tmp/paper.db',
        l2Dir: '/tmp/l2',
        l2Coverage: { l2FileCount: 30, l2DistinctDays: PROOF_MIN_L2_DAYS },
      }).verdict,
    ).toBe('NET_NEGATIVE_STOP_AND_RECALIBRATE');
  });

  it('grants PROVEN_PROFITABLE only when all #POLY-G10.5 sample, L2 day, combined equity, and 95% CI floors hold', () => {
    const proven = Array.from({ length: PROOF_MIN_DECIDED_TRADES }, (_, idx) =>
      makeTrade({
        id: `p-${idx}`,
        status: 'closed',
        pnl: idx % 3 === 0 ? -1 : 4,
        exit_reason: 'clob-resolved',
      }),
    );
    const report = evaluatePolyProfitProof({
      trades: proven,
      dbPath: '/tmp/paper.db',
      l2Dir: '/tmp/l2',
      l2Coverage: { l2FileCount: 30, l2DistinctDays: PROOF_MIN_L2_DAYS },
    });
    expect(report.verdict).toBe('PROVEN_PROFITABLE');
    expect(report.modernClosedLower95Usd).toBeGreaterThan(0);
    expect(report.modernCombinedPnlUsd).toBeGreaterThan(0);
  });

  it('ignores 0-byte files, directories, and invalid dates in scanObservedL2Coverage and fails closed on missing --db in CLI', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-proof-l2-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'empty-2026-12-01.jsonl'), '');
      fs.mkdirSync(path.join(tmpDir, 'fake-2026-12-02.jsonl'));
      fs.writeFileSync(path.join(tmpDir, 'bad-9999-99-99.jsonl'), '{"ok":true}\n');
      fs.writeFileSync(path.join(tmpDir, 'clob-2026-12-10.jsonl'), '{"ok":true}\n');
      fs.writeFileSync(path.join(tmpDir, 'clob-2026-12-11.wal'), 'walbytes');

      const cov = scanObservedL2Coverage(tmpDir, { requireExists: true });
      // valid files: bad-9999-99-99.jsonl (uses mtime date), clob-2026-12-10.jsonl, clob-2026-12-11.wal
      expect(cov.l2FileCount).toBe(3);
      expect(cov.l2DistinctDays).toBeGreaterThanOrEqual(2);

      const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const prog = createCashclawProgram();
      const missingDb = path.join(tmpDir, 'does-not-exist.db');
      await prog.parseAsync(['node', 'cashclaw', 'paper-ledger', 'proof', '--db', missingDb]);
      expect(process.exitCode).toBe(1);
      expect(fs.existsSync(missingDb)).toBe(false);
      expect(errSpy.mock.calls.map((c) => String(c[0])).join('')).toContain('Missing SQLite ledger file');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
