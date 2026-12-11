/**
 * Paper Recorder — end-to-end fixture-verified flow.
 *
 * Full lifecycle on a temp DB: record 4 trades → list → resolve via the
 * CLOB-shaped fixture file (fixtures/clob-resolutions.json) → exact P&L
 * verification → stats consistency → idempotent re-resolve. No network.
 *
 * Scenario (all numbers hand-computed, no fees — Polymarket binary payout):
 *   T1 YES @0.40 $100 on alpha → alpha winner=Yes → WIN  pnl=+150.00
 *   T2 NO  @0.65 $50  on alpha → alpha winner=Yes → LOSS pnl=-50.00
 *   T3 YES @0.55 $80  on beta  → beta  winner=No  → LOSS pnl=-80.00
 *   T4 NO  @0.30 $20  on gamma → gamma still open → stays open
 *   After resolve: resolved=3, stillOpen=1, totalPnl=+20, wins=1, losses=2,
 *   winRate=1/3. Second pass: resolved=0 (idempotent).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { resolveOpenPaperTrades, type MarketResolutionFetcher } from '../resolution-tracker';
import { scanWeatherOracleBestEffort } from '../../cli/paper-recorder-commands';
import { runWeatherMetarAlphaScan, type WeatherOracleScanReport } from '../poly-weather-oracle';

// ALPHA-01: scout-packet wires the Clean-Room METAR/Weather oracle through
// scanWeatherOracleBestEffort(). Mock the oracle module so the wiring contract
// (scan options, offline tolerance, timeout tolerance) is verified deterministically.
vi.mock('../poly-weather-oracle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../poly-weather-oracle')>();
  return { ...actual, runWeatherMetarAlphaScan: vi.fn() };
});

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'clob-resolutions.json');

interface ClobFixture {
  closed: boolean;
  winner?: string;
  end_date_iso?: string;
}

/** Fetcher that reads the CLOB-shaped fixture file and maps it to MarketResolution. */
function fixtureFetcher(): MarketResolutionFetcher {
  const fixtures = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf-8')) as Record<string, ClobFixture>;
  return async (conditionId) => {
    const f = fixtures[conditionId];
    if (!f || !f.closed || !f.winner) return null;
    const outcome = f.winner.toUpperCase();
    if (outcome !== 'YES' && outcome !== 'NO') return null;
    return {
      outcome,
      settledAt: f.end_date_iso ? new Date(f.end_date_iso).getTime() : Date.now(),
    };
  };
}

let tmpDir: string;
let store: SqlitePaperStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-recorder-e2e-'));
  store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('paper recorder end-to-end (fixture-verified)', () => {
  it('records, resolves, and reports the full 4-trade scenario exactly', async () => {
    // ── 1. Record four trades ──────────────────────────────────────────────
    store.record({
      id: 'e2e-t1', marketId: '0xfixture-market-alpha', side: 'YES',
      sizeUsd: 100, entryPrice: 0.4, strategy: 'endgame-v2', source: 'qwen',
      confidence: 0.9, createdAt: 1000,
    });
    store.record({
      id: 'e2e-t2', marketId: '0xfixture-market-alpha', side: 'NO',
      sizeUsd: 50, entryPrice: 0.65, strategy: 'endgame-v2', source: 'qwen',
      confidence: 0.75, createdAt: 2000,
    });
    store.record({
      id: 'e2e-t3', marketId: '0xfixture-market-beta', side: 'YES',
      sizeUsd: 80, entryPrice: 0.55, strategy: 'vwap-deviation-sniper-v2', source: 'deepseek',
      confidence: 0.7, createdAt: 3000,
    });
    store.record({
      id: 'e2e-t4', marketId: '0xfixture-market-gamma', side: 'NO',
      sizeUsd: 20, entryPrice: 0.3, strategy: 'manual', source: 'manual',
      confidence: 0.5, createdAt: 4000,
    });
    expect(store.list()).toHaveLength(4);
    expect(store.list({ status: 'open' })).toHaveLength(4);

    // ── 2. Resolve against fixtures ────────────────────────────────────────
    const report = await resolveOpenPaperTrades(store, {
      fetcher: fixtureFetcher(),
      resolutionSource: 'fixture',
      now: 9999999999999,
    });
    expect(report.checked).toBe(4);
    expect(report.resolved).toBe(3);
    expect(report.stillOpen).toBe(1);

    // ── 3. Exact P&L verification (hand-computed) ──────────────────────────
    // T1: YES@0.40 $100 → 250 shares → payout 250 → pnl = 250*(1-0.40) = +150
    const t1 = store.get('e2e-t1')!;
    expect(t1.status).toBe('closed');
    expect(t1.exit_price).toBe(1);
    expect(t1.pnl).toBeCloseTo(150, 10);
    expect(t1.resolved_outcome).toBe('YES');
    expect(t1.resolution_source).toBe('fixture');
    expect(t1.closed_at).toBe(new Date('2026-12-01T12:00:00Z').getTime());

    // T2: NO@0.65 $50 → cost/share 0.35 → 142.857 shares → alpha won by Yes → LOSS pnl = -50
    const t2 = store.get('e2e-t2')!;
    expect(t2.status).toBe('closed');
    expect(t2.exit_price).toBe(0);
    expect(t2.pnl).toBeCloseTo(-50, 10);

    // T3: YES@0.55 $80 → beta won by No → LOSS pnl = -80
    const t3 = store.get('e2e-t3')!;
    expect(t3.status).toBe('closed');
    expect(t3.pnl).toBeCloseTo(-80, 10);
    expect(t3.resolved_outcome).toBe('NO');

    // T4: gamma still open → untouched
    const t4 = store.get('e2e-t4')!;
    expect(t4.status).toBe('open');
    expect(t4.pnl).toBeNull();
    expect(t4.exit_price).toBeNull();
    expect(t4.closed_at).toBeNull();
    expect(t4.resolution_source).toBeNull();

    // ── 4. Stats consistency ───────────────────────────────────────────────
    const s = store.stats();
    expect(s.total).toBe(4);
    expect(s.open).toBe(1);
    expect(s.closed).toBe(3);
    expect(s.wins).toBe(1);
    expect(s.losses).toBe(2);
    expect(s.totalPnl).toBeCloseTo(20, 10); // +150 - 50 - 80
    expect(s.winRate).toBeCloseTo(1 / 3, 10);
    expect(s.bySource['qwen']).toEqual({ trades: 2, closed: 2, pnl: 100 }); // +150 - 50
    expect(s.bySource['deepseek']).toEqual({ trades: 1, closed: 1, pnl: -80 });
    expect(s.bySource['manual']).toEqual({ trades: 1, closed: 0, pnl: 0 });

    // ── 5. Idempotent re-resolve ───────────────────────────────────────────
    const second = await resolveOpenPaperTrades(store, {
      fetcher: fixtureFetcher(),
      resolutionSource: 'fixture',
    });
    expect(second.checked).toBe(1); // only the still-open gamma trade
    expect(second.resolved).toBe(0);
    expect(second.stillOpen).toBe(1);

    // Re-running must not mutate settled rows
    const t1Again = store.get('e2e-t1')!;
    expect(t1Again.pnl).toBeCloseTo(150, 10);
    expect(t1Again.closed_at).toBe(new Date('2026-12-01T12:00:00Z').getTime());
  });

  it('settles a NO win using the NO token price (producer convention)', async () => {
    // beta winner=No → a NO trade bought at the NO token price wins.
    store.record({
      id: 'e2e-novwin', marketId: '0xfixture-market-beta', side: 'NO',
      sizeUsd: 65, entryPrice: 0.65, strategy: 'manual', source: 'manual',
      confidence: 0.5, createdAt: 5000,
    });
    const report = await resolveOpenPaperTrades(store, {
      fetcher: fixtureFetcher(),
      resolutionSource: 'fixture',
    });
    expect(report.resolved).toBe(1);
    const row = store.get('e2e-novwin')!;
    // $65 at 0.65/share → 100 shares → payout 100 → pnl +35
    expect(row.status).toBe('closed');
    expect(row.exit_price).toBe(1);
    expect(row.pnl).toBeCloseTo(35, 10);
    expect(row.resolved_outcome).toBe('NO');
  });

  it('duplicate record attempts never double-count', () => {
    const trade = {
      id: 'e2e-dup', marketId: '0xfixture-market-alpha', side: 'YES' as const,
      sizeUsd: 100, entryPrice: 0.4, strategy: 'manual', source: 'manual',
      confidence: 0.5, createdAt: 1000,
    };
    store.record(trade);
    store.record({ ...trade, sizeUsd: 999 }); // same id, different size — ignored
    expect(store.list()).toHaveLength(1);
    expect(store.get('e2e-dup')!.size_usd).toBe(100);
    expect(store.stats().total).toBe(1);
  });

  it('ledger survives close/reopen with resolutions intact', async () => {
    store.record({
      id: 'e2e-persist', marketId: '0xfixture-market-alpha', side: 'YES',
      sizeUsd: 100, entryPrice: 0.4, strategy: 'manual', source: 'manual',
      confidence: 0.5, createdAt: 1000,
    });
    await resolveOpenPaperTrades(store, { fetcher: fixtureFetcher() });
    store.close();

    const reopened = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    try {
      const row = reopened.get('e2e-persist')!;
      expect(row.status).toBe('closed');
      expect(row.pnl).toBeCloseTo(150, 10);
      expect(reopened.stats().totalPnl).toBeCloseTo(150, 10);
    } finally {
      reopened.close();
      // Rebuild the beforeEach handle so afterEach cleanup stays safe
      store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    }
  });
});

describe('ALPHA-01: scout-packet Clean-Room METAR/Weather oracle wiring (best-effort)', () => {
  const mockedScan = vi.mocked(runWeatherMetarAlphaScan);

  beforeEach(() => {
    mockedScan.mockReset();
  });

  const emptyReport: WeatherOracleScanReport = {
    timestamp: '2026-12-11T13:00:00.000Z',
    eventsScanned: 3,
    stationsMatched: 2,
    signals: [],
  };

  it('invokes runWeatherMetarAlphaScan with the ALPHA-01 contract and passes the report through', async () => {
    mockedScan.mockResolvedValueOnce(emptyReport);
    await expect(scanWeatherOracleBestEffort()).resolves.toBe(emptyReport);
    expect(mockedScan).toHaveBeenCalledWith({
      minEdgeBps: 600,
      minLiquidityUsd: 500,
      maxSignals: 4,
    });
  });

  it('returns null when the oracle rejects (offline Gamma/METAR upstream never fails the packet)', async () => {
    mockedScan.mockRejectedValueOnce(new Error('ENOTFOUND: gamma-api.polymarket.com'));
    await expect(scanWeatherOracleBestEffort()).resolves.toBeNull();
  });

  it('returns null when the scan exceeds the short timeout instead of blocking scout-packet', async () => {
    mockedScan.mockImplementationOnce(() => new Promise<never>(() => {})); // never settles
    await expect(scanWeatherOracleBestEffort(5)).resolves.toBeNull();
  });
});