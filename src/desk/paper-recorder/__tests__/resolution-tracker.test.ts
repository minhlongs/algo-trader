/**
 * Resolution Tracker — unit tests.
 * Payout math is verified exactly; resolution passes run against a fixture
 * fetcher (no network). Temp DB per test.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { SqlitePaperStore, type PaperTradeRecordInput } from '../sqlite-paper-store';
import {
  computeResolution,
  resolveOpenPaperTrades,
  backfillClosedTradeResolutions,
  clobResolutionFetcher,
  type MarketResolutionFetcher,
} from '../resolution-tracker';

let tmpDir: string;
let store: SqlitePaperStore;

function makeTrade(overrides: Partial<PaperTradeRecordInput> = {}): PaperTradeRecordInput {
  return {
    id: `paper-test-${Math.random().toString(36).slice(2, 8)}`,
    marketId: '0xmarket-alpha',
    side: 'YES',
    sizeUsd: 100,
    entryPrice: 0.4,
    strategy: 'endgame-v2',
    source: 'qwen',
    confidence: 0.8,
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolution-test-'));
  store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('computeResolution', () => {
  it('YES side winning: pays $1/share minus cost', () => {
    // $100 at 0.40 → 250 shares → payout 250 → pnl +150
    const m = computeResolution('YES', 0.4, 100, 'YES');
    expect(m.won).toBe(true);
    expect(m.exitPrice).toBe(1);
    expect(m.shares).toBeCloseTo(250, 10);
    expect(m.pnl).toBeCloseTo(150, 10);
  });

  it('NO side winning: entryPrice is the NO token price (producer convention)', () => {
    // NO token at 0.35 (YES at 0.65) → $70 buys 200 shares → payout 200 → pnl +130
    const m = computeResolution('NO', 0.35, 70, 'NO');
    expect(m.won).toBe(true);
    expect(m.shares).toBeCloseTo(200, 10);
    expect(m.pnl).toBeCloseTo(130, 10);
  });

  it('NO win never overstates: cost per share is the NO price, not 1 - entryPrice', () => {
    // Endgame-style NO at 0.97, $10 → 10.31 shares → payout 10.31 → pnl +0.31.
    // The old 1-entryPrice math would give 333 shares → +3232 (~1000x overstatement).
    const m = computeResolution('NO', 0.97, 10, 'NO');
    expect(m.shares).toBeCloseTo(10.3093, 3);
    expect(m.pnl).toBeCloseTo(0.3093, 3);
  });

  it('losing trade: full size lost, exit price 0', () => {
    const m = computeResolution('YES', 0.4, 100, 'NO');
    expect(m.won).toBe(false);
    expect(m.exitPrice).toBe(0);
    expect(m.pnl).toBeCloseTo(-100, 10);
  });

  it('rejects invalid inputs', () => {
    expect(() => computeResolution('MAYBE' as 'YES', 0.4, 100, 'YES')).toThrow();
    expect(() => computeResolution('YES', 0, 100, 'YES')).toThrow();
    expect(() => computeResolution('YES', 1, 100, 'YES')).toThrow();
    expect(() => computeResolution('YES', 0.4, 0, 'YES')).toThrow();
    expect(() => computeResolution('YES', 0.4, -5, 'YES')).toThrow();
  });
});

describe('resolveOpenPaperTrades', () => {
  const fixtureFetcher: MarketResolutionFetcher = async (conditionId) => {
    if (conditionId === '0xmarket-alpha') return { outcome: 'YES', settledAt: 1700000000000 };
    if (conditionId === '0xmarket-beta') return { outcome: 'NO', settledAt: 1700100000000 };
    return null; // gamma + unknown markets stay open
  };

  it('settles resolved markets, leaves open ones untouched', async () => {
    store.record(makeTrade({ id: 't-win', marketId: '0xmarket-alpha', side: 'YES', entryPrice: 0.4, sizeUsd: 100 }));
    store.record(makeTrade({ id: 't-loss', marketId: '0xmarket-alpha', side: 'NO', entryPrice: 0.65, sizeUsd: 70 }));
    store.record(makeTrade({ id: 't-loss2', marketId: '0xmarket-beta', side: 'YES', entryPrice: 0.55, sizeUsd: 80 }));
    store.record(makeTrade({ id: 't-open', marketId: '0xmarket-gamma', side: 'NO', entryPrice: 0.3, sizeUsd: 20 }));

    const report = await resolveOpenPaperTrades(store, { fetcher: fixtureFetcher, resolutionSource: 'fixture', now: 1700200000000 });

    expect(report.checked).toBe(4);
    expect(report.resolved).toBe(3);
    expect(report.stillOpen).toBe(1);

    const win = store.get('t-win')!;
    expect(win.status).toBe('closed');
    expect(win.pnl).toBeCloseTo(150, 10);
    expect(win.exit_price).toBe(1);
    expect(win.resolved_outcome).toBe('YES');
    expect(win.resolution_source).toBe('fixture');
    expect(win.closed_at).toBe(1700000000000); // market settledAt wins

    expect(store.get('t-loss')!.pnl).toBeCloseTo(-70, 10);
    expect(store.get('t-loss2')!.pnl).toBeCloseTo(-80, 10);
    expect(store.get('t-open')!.status).toBe('open');
  });

  it('is idempotent — second pass resolves nothing new', async () => {
    store.record(makeTrade({ id: 't1', marketId: '0xmarket-alpha' }));
    await resolveOpenPaperTrades(store, { fetcher: fixtureFetcher });
    const second = await resolveOpenPaperTrades(store, { fetcher: fixtureFetcher });
    expect(second.checked).toBe(0);
    expect(second.resolved).toBe(0);
  });

  it('fetcher failure keeps trades open (never settles on error)', async () => {
    store.record(makeTrade({ id: 't-err' }));
    const throwingFetcher: MarketResolutionFetcher = async () => { throw new Error('network down'); };
    const report = await resolveOpenPaperTrades(store, { fetcher: throwingFetcher });
    expect(report.resolved).toBe(0);
    expect(report.stillOpen).toBe(1);
    expect(store.get('t-err')!.status).toBe('open');
  });

  it('skips trades with invalid ledger values instead of settling them', async () => {
    // Simulate a legacy corrupted row (entry_price 0) that predates the
    // record()-boundary guard — raw SQL insert bypasses validation, and the
    // tracker must still refuse to settle it.
    store.record(makeTrade({ id: 't-good', marketId: '0xmarket-alpha' }));
    // Raw SQL insert into the same temp DB file via a second handle — bypasses
    // the record() guard exactly like a legacy corrupted row would.
    const raw = new DatabaseSync(path.join(tmpDir, 'paper-trades.db'));
    raw.exec(
      `INSERT INTO paper_trades_v3
       (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at, venue, mode)
       VALUES ('t-bad', '0xmarket-alpha', 'YES', 100, 0, 'endgame-v2', 'qwen', 0.8, 'open', 1000, 'polymarket', 'active')`,
    );
    raw.close();
    const report = await resolveOpenPaperTrades(store, { fetcher: fixtureFetcher });
    expect(report.resolved).toBe(1); // only the valid row settles
    expect(report.stillOpen).toBe(1);
    expect(store.get('t-bad')!.status).toBe('open');
  });

  it('one lookup per unique market even with multiple trades on it', async () => {
    const seen: string[] = [];
    const countingFetcher: MarketResolutionFetcher = async (id) => {
      seen.push(id);
      return fixtureFetcher(id);
    };
    store.record(makeTrade({ id: 'm1', marketId: '0xmarket-alpha' }));
    store.record(makeTrade({ id: 'm2', marketId: '0xmarket-alpha' }));
    store.record(makeTrade({ id: 'm3', marketId: '0xmarket-beta' }));
    await resolveOpenPaperTrades(store, { fetcher: countingFetcher });
    expect(seen.sort()).toEqual(['0xmarket-alpha', '0xmarket-beta']);
  });

  it('empty ledger → empty report, no fetcher calls', async () => {
    let calls = 0;
    const report = await resolveOpenPaperTrades(store, {
      fetcher: async () => { calls++; return null; },
    });
    expect(report).toMatchObject({ checked: 0, resolved: 0, stillOpen: 0 });
    expect(calls).toBe(0);
  });
});

describe('backfillClosedTradeResolutions', () => {
  const bfFixtureFetcher: MarketResolutionFetcher = async (marketId) => {
    if (marketId === '0xmarket-alpha') return { outcome: 'YES', settledAt: 1700200000000 };
    if (marketId === '0xmarket-beta') return { outcome: 'NO', settledAt: 1700200000000 };
    return null;
  };

  it('populates resolved_outcome on early-closed trades without modifying pnl/exit_price/exit_reason and unlocks Brier score', async () => {
    store.record(makeTrade({ id: 'sl-1', marketId: '0xmarket-alpha', side: 'YES', entryPrice: 0.45, estProb: 0.70 }));
    store.closeEarly('sl-1', { exitPrice: 0.35, pnl: -22.22, reason: 'stop-loss', closedAt: 1700150000000, mid: 0.36 });

    store.record(makeTrade({ id: 'tp-1', marketId: '0xmarket-beta', side: 'NO', entryPrice: 0.40, estProb: 0.25 }));
    store.closeEarly('tp-1', { exitPrice: 0.55, pnl: 37.50, reason: 'take-profit', closedAt: 1700160000000, mid: 0.54 });

    // Open trade must NEVER be touched by backfill
    store.record(makeTrade({ id: 'open-1', marketId: '0xmarket-alpha', side: 'YES', entryPrice: 0.50, estProb: 0.65 }));

    expect(store.scorecard().brierScore).toBeNull();

    const bf = await backfillClosedTradeResolutions(store, {
      fetcher: bfFixtureFetcher,
      resolutionSource: 'clob-backfill',
    });

    expect(bf).toEqual({ checked: 2, marketsQueried: 2, backfilled: 2, stillUnresolved: 0 });

    const sl = store.get('sl-1')!;
    expect(sl.status).toBe('closed');
    expect(sl.resolved_outcome).toBe('YES');
    // Preserves existing 'clob-early-exit' provenance when already set
    expect(sl.resolution_source).toBe('clob-early-exit');
    expect(sl.pnl).toBeCloseTo(-22.22, 6);
    expect(sl.exit_price).toBeCloseTo(0.35, 6);
    expect(sl.exit_reason).toBe('stop-loss');
    expect(sl.closed_at).toBe(1700150000000);

    const tp = store.get('tp-1')!;
    expect(tp.resolved_outcome).toBe('NO');
    expect(tp.pnl).toBeCloseTo(37.50, 6);
    expect(tp.exit_reason).toBe('take-profit');

    // Open trade untouched
    expect(store.get('open-1')!.status).toBe('open');
    expect(store.get('open-1')!.resolved_outcome).toBeNull();

    // Brier score unlocked: sl-1 (estProb=0.70, y=1 -> 0.09), tp-1 (estProb=0.25, y=0 -> 0.0625) -> mean 0.07625 rounded to 0.0763
    expect(store.scorecard().brierScore).toBeCloseTo(0.0763, 4);

    // Idempotent second run: 0 rows left to check, 0 fetcher calls
    let calls = 0;
    const second = await backfillClosedTradeResolutions(store, {
      fetcher: async () => { calls++; return null; },
    });
    expect(second).toEqual({ checked: 0, marketsQueried: 0, backfilled: 0, stillUnresolved: 0 });
    expect(calls).toBe(0);
  });

  it('deduplicates market lookups, respects maxMarkets, and fails closed on invalid backfill values', async () => {
    store.record(makeTrade({ id: 'c1', marketId: '0xmarket-alpha' }));
    store.closeEarly('c1', { exitPrice: 0.5, pnl: 0, reason: 'capital-rotation', closedAt: 1700150000000 });
    store.record(makeTrade({ id: 'c2', marketId: '0xmarket-alpha' }));
    store.closeEarly('c2', { exitPrice: 0.5, pnl: 0, reason: 'capital-rotation', closedAt: 1700150001000 });
    store.record(makeTrade({ id: 'c3', marketId: '0xmarket-beta' }));
    store.closeEarly('c3', { exitPrice: 0.5, pnl: 0, reason: 'capital-rotation', closedAt: 1700150002000 });

    const seen: string[] = [];
    const bf = await backfillClosedTradeResolutions(store, {
      fetcher: async (id) => { seen.push(id); return bfFixtureFetcher(id); },
      maxMarkets: 1,
    });
    expect(seen).toHaveLength(1);
    expect(bf.marketsQueried).toBe(1);
    expect(bf.backfilled).toBeGreaterThanOrEqual(1);

    expect(() =>
      store.backfillResolvedOutcome('c3', { outcome: 'MAYBE' as 'YES', resolutionSource: 'clob-api' }),
    ).toThrow(/Invalid backfill resolution outcome/);
    expect(() =>
      store.backfillResolvedOutcome('c3', { outcome: 'YES', resolutionSource: '   ' }),
    ).toThrow(/Invalid backfill resolutionSource/);
  });

  it('resolveOpenPaperTrades automatically backfills early-closed trades when open=0', async () => {
    store.record(makeTrade({ id: 'rot-1', marketId: '0xmarket-alpha', estProb: 0.80 }));
    store.closeEarly('rot-1', { exitPrice: 0.60, pnl: 10, reason: 'capital-rotation', closedAt: 1700150000000 });

    const rep = await resolveOpenPaperTrades(store, { fetcher: bfFixtureFetcher });
    expect(rep.checked).toBe(0);
    expect(rep.resolved).toBe(0);
    expect(rep.backfilledClosed).toBe(1);
    expect(store.get('rot-1')!.resolved_outcome).toBe('YES');
    expect(store.get('rot-1')!.pnl).toBeCloseTo(10, 6);
  });

  it('prioritizes active closed trades ahead of newer shadow closed trades under maxMarkets cap', async () => {
    // Older active closed trade
    store.record(makeTrade({ id: 'act-old', marketId: '0xmarket-alpha', mode: 'active', createdAt: 1700100000000 }));
    store.closeEarly('act-old', { exitPrice: 0.4, pnl: -5, reason: 'stop-loss', closedAt: 1700105000000 });

    // Newer shadow closed trade
    store.record(makeTrade({ id: 'shd-new', marketId: '0xmarket-beta', mode: 'shadow', createdAt: 1700190000000 }));
    store.closeEarly('shd-new', { exitPrice: 0.4, pnl: -5, reason: 'stop-loss', closedAt: 1700195000000 });

    const queried: string[] = [];
    const bf = await backfillClosedTradeResolutions(store, {
      fetcher: async (id) => {
        queried.push(id);
        return bfFixtureFetcher(id);
      },
      maxMarkets: 1,
    });

    expect(bf.marketsQueried).toBe(1);
    expect(bf.backfilled).toBe(1);
    expect(queried).toEqual(['0xmarket-alpha']);
    expect(store.get('act-old')!.resolved_outcome).toBe('YES');
    expect(store.get('shd-new')!.resolved_outcome).toBeNull();
  });
});

describe('clobResolutionFetcher (live CLOB API shape)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function stubClob(body: unknown, ok = true) {
    vi.stubGlobal('fetch', async () => ({ ok, json: async () => body }));
  }

  it('reads the winner from tokens[] — there is no top-level winner field', async () => {
    stubClob({
      condition_id: '0xmarket-alpha',
      closed: true,
      end_date_iso: '2026-12-01T12:00:00Z',
      tokens: [
        { outcome: 'Yes', winner: false },
        { outcome: 'No', winner: true },
      ],
    });
    const res = await clobResolutionFetcher('0xmarket-alpha');
    expect(res).toEqual({ outcome: 'NO', settledAt: new Date('2026-12-01T12:00:00Z').getTime() });
  });

  it('returns null when closed but no token is flagged winner yet', async () => {
    stubClob({
      condition_id: '0xmarket-alpha',
      closed: true,
      tokens: [{ outcome: 'Yes', winner: false }, { outcome: 'No', winner: false }],
    });
    expect(await clobResolutionFetcher('0xmarket-alpha')).toBeNull();
  });

  it('returns null for an open market even with stale winner flags', async () => {
    stubClob({
      condition_id: '0xmarket-alpha',
      closed: false,
      tokens: [{ outcome: 'Yes', winner: true }],
    });
    expect(await clobResolutionFetcher('0xmarket-alpha')).toBeNull();
  });

  it('returns null on a non-ok response and never throws', async () => {
    stubClob({ error: 'market not found' }, false);
    expect(await clobResolutionFetcher('0xmarket-bad')).toBeNull();
    vi.stubGlobal('fetch', async () => { throw new Error('network down'); });
    expect(await clobResolutionFetcher('0xmarket-alpha')).toBeNull();
  });
});