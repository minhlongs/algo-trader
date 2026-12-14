/**
 * poly-western-alpha-scan — EVERGREEN invariant lock (SI1–SI9).
 *
 * Deterministic invariant tests for the TOP-LEVEL orchestrator `runWesternAlphaScan`
 * (src/desk/paper-recorder/poly-western-alpha-scan.ts). The engine internals
 * (negrisk/monotonicity/endgame/whale-flow arithmetic) are already locked by their
 * own invariant suites; this suite locks ONLY the orchestrator's own contracts:
 * option normalization, store/handoff wiring, deep gating, dedupe, rank+slice,
 * report shape, purity and the export contract.
 *
 * Every asserted value below was captured empirically against the LIVE implementation
 * via probe1/probe2/probe3/probe4/probe5/probe6 ground-truth runs (`node --import tsx`,
 * 2026-12-14) BEFORE being locked, so these tests pin actual behaviour (including
 * dedupe-collapse surprises and clamp interactions) rather than an idealized reading
 * of the source.
 *
 * Mocking strategy:
 *   - `../poly-realtime-streamer-handoff` is mocked (importOriginal spread keeps
 *     DEFAULT_POLY_HANDOFF_PATH / writePolySessionHandoff intact) so the live
 *     data/poly-next-input.json is NEVER read; consecutiveZeroTradeTurns and
 *     skipMarkets are set per test. The scan imports the reader through the
 *     poly-realtime-streamer barrel re-export — the module mock intercepts there.
 *   - `../poly-western-alpha-whale-flow` is mocked to inject synthetic signals
 *     (dedupe/rank/tiebreak) and to capture the exact (ctx, opts) the orchestrator
 *     hands the whale engine (deep gating + passthrough).
 *   - The SqlitePaperStore is REAL (temp DB), matching poly-western-alpha.test.ts.
 *
 * Loci (src/desk/paper-recorder/poly-western-alpha-scan.ts):
 *   SI1  option normalization  L26-30  deep=opts.deep!==false (null/undefined->true,
 *        ONLY literal false disables); topK=Math.max(1,Math.min(20,??8));
 *        maxDaysToExpiry=Math.max(1,??60) — clamp locked behaviorally by SI1f2
 *        (12h market survives 0/-5) and via ctx by SI4f; minLiquidity=Math.max(0,??3000)
 *        — clamp UNOBSERVABLE behaviorally (parse clamps raw liquidity >= 0), locked
 *        via ctx by SI4f; now=NULLISH (0 PRESERVED -> epoch, undefined -> Date.now()).
 *   SI2  store wiring          L32-33  open ACTIVE trades -> ctx.openMarketIds
 *        (open 0xnB moves the fade to 0xnA @615 and COLLAPSES the rank-0 fallback
 *        onto the same 0xnA:NO key -> found=1); SHADOW and CLOSED trades never block
 *        (SI2e locks the status:'open' filter via closeEarly). The `limit: 200`
 *        itself is NOT behaviorally locked (reviewer LOW-1: would need a 201-trade
 *        fixture). scorecard.saturatedThemes are echoed as-is, but the scorecard
 *        lowercases themes at aggregation (sqlite-paper-store-analytics.ts), so a
 *        report-side lowercase mutant is unobservable (reviewer NIT-1); ctx
 *        lowercases independently (theme cap 0.25).
 *   SI3  handoff/cooldown      L34-46  skipMarkets `expiresAt > now` STRICT (==now drops,
 *        +1 -> onCooldown + rank 246*0.25+400=461.5); starvationMode = streak >=
 *        L4_ZERO_STREAK_THRESHOLD (15): 14 -> endgame floor 5000 excludes liq3000
 *        (only rank-0 fallback survives), 15 -> floor 2500 admits it (rank 550 wins
 *        dedupe vs the fallback's 0 on the same key); explicit minLiquidity>3000
 *        disables deepStarvation even at streak 15 (found=0).
 *   SI4  deep gating           L58-70  deep=false NEVER calls the whale engine and
 *        zeroes whalesScanned/positionsInspected; deep=true passes ctx + EXACTLY
 *        {maxWhales,maxWhaleEventAgeHours,minWhaleEntryUsd,leaderboardFetcher,
 *        positionsFetcher} (undefined keys PRESENT); eventsFetcher called once.
 *   SI5  dedupe                L76-83  key `${conditionId}:${recommendedSide}`;
 *        strict `>` keeps FIRST-wins on rank ties; concat order negrisk->whale->
 *        endgame but rank DOMINATES order (both directions locked); opposite sides
 *        of one cid BOTH survive (fade NO @1100 + endgame YES @600 + fallback @0).
 *   SI6  rank+slice            L85-87  sort desc rankScore, tiebreak ASC hoursToExpiry;
 *        slice(0,topK); signalsFound = bestByKey.size PRE-slice (42 vs 20/8/2/1).
 *   SI7  report shape          L89-99  EXACTLY 9 keys; timestamp=new Date(now).ISO;
 *        eventsScanned=events.length; negriskEventsChecked=0/1/21 per event count.
 *   SI8  purity/determinism    events never mutated (frozen deep-freeze), byte-identical
 *        repeats, fetcher exactly once per scan.
 *   SI9  export contract       module EXACTLY [runWesternAlphaScan], no default;
 *        barrel re-export reference-identical.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { runWesternAlphaScan } from '../poly-western-alpha-scan';
import * as scanModule from '../poly-western-alpha-scan';
import * as barrel from '../poly-western-alpha';
import { L4_ZERO_STREAK_THRESHOLD } from '../poly-realtime-streamer-starvation';
import type {
  RawGammaEvent,
  ScanContext,
  WesternAlphaSignal,
} from '../poly-western-alpha-types';

// ── Handoff mock: the scan reads via the poly-realtime-streamer barrel re-export;
// mocking the underlying handoff module intercepts that binding. importOriginal
// keeps DEFAULT_POLY_HANDOFF_PATH / writePolySessionHandoff intact for the barrel.
const handoffMock = vi.hoisted(() => ({
  value: null as null | {
    consecutiveZeroTradeTurns: number;
    skipMarkets?: Record<string, { expiresAt: number; reason: string }>;
  },
}));
vi.mock('../poly-realtime-streamer-handoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../poly-realtime-streamer-handoff')>();
  return { ...actual, readPolySessionHandoff: vi.fn(() => handoffMock.value) };
});

// ── Whale-flow mock: inject synthetic signals + capture (ctx, opts) passthrough.
const whaleMock = vi.hoisted(() => ({
  calls: [] as Array<{ ctx: ScanContext; opts: Record<string, unknown> }>,
  result: null as null | { signals: WesternAlphaSignal[]; whalesScanned: number; positionsInspected: number },
}));
vi.mock('../poly-western-alpha-whale-flow', () => ({
  scanSmartMoneyWhaleFlow: vi.fn(async (ctx: ScanContext, opts: Record<string, unknown>) => {
    whaleMock.calls.push({ ctx, opts });
    return whaleMock.result ?? { signals: [], whalesScanned: 0, positionsInspected: 0 };
  }),
}));

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const H = 3_600_000;
const LONG_DESC = 'Resolution description long enough to avoid the sparse rules flag entirely ok.';

// ── Fixtures (probe1/probe4 ground truth) ──────────────────────────────────────

/** Single daily 48h bitcoin market, liq/vol 6000 -> endgame fires @ rank 550 (P3). */
function endgameEvent(): RawGammaEvent[] {
  return [{
    title: 'Bitcoin 100k?',
    endDate: new Date(NOW + 48 * H).toISOString(),
    markets: [{
      conditionId: '0xeg1',
      question: 'Will bitcoin hit 100k by December 20?',
      description: LONG_DESC,
      outcomes: '["Yes","No"]',
      outcomePrices: '["0.85","0.15"]',
      bestBid: 0.84,
      bestAsk: 0.86,
      liquidity: 6000,
      volume24hr: 6000,
      active: true,
    }],
  }];
}

/** Single daily 48h bitcoin market, liq/vol 3000 -> starvation-floor discriminator. */
function starvationEvent(): RawGammaEvent[] {
  return [{
    title: 'Bitcoin 100k?',
    endDate: new Date(NOW + 48 * H).toISOString(),
    markets: [{
      conditionId: '0xstarve',
      question: 'Will bitcoin hit 100k by December 20?',
      description: LONG_DESC,
      outcomes: '["Yes","No"]',
      outcomePrices: '["0.85","0.15"]',
      bestBid: 0.84,
      bestAsk: 0.86,
      liquidity: 3000,
      volume24hr: 3000,
      active: true,
    }],
  }];
}

/** 3-leg negRisk event; fade targets leg B (Q4/Q10: NO @646) + per-event fallback 0xnA @0. */
function negriskEvent(legBYes: number, legBEndH = 48): RawGammaEvent[] {
  return [{
    title: 'Election?',
    negRisk: true,
    endDate: new Date(NOW + 48 * H).toISOString(),
    markets: [
      { conditionId: '0xnA', question: 'Will A win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.35","0.65"]', liquidity: 10000, volume24hr: 10000, active: true },
      { conditionId: '0xnB', question: 'Will B win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: `["${legBYes}","${(1 - legBYes).toFixed(4)}"]`, liquidity: 10000, volume24hr: 10000, active: true, endDate: new Date(NOW + legBEndH * H).toISOString() },
      { conditionId: '0xnC', question: 'Will C win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.35","0.65"]', liquidity: 10000, volume24hr: 10000, active: true },
    ],
  }];
}

/** 3-leg negRisk event with ALL legs + event endDate at NOW+12h (sub-daily; probe7 Q1-Q3). */
function negriskEvent12h(): RawGammaEvent[] {
  return [{
    title: 'Election 12h?',
    negRisk: true,
    endDate: new Date(NOW + 12 * H).toISOString(),
    markets: [
      { conditionId: '0xnA', question: 'Will A win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.35","0.65"]', liquidity: 10000, volume24hr: 10000, active: true, endDate: new Date(NOW + 12 * H).toISOString() },
      { conditionId: '0xnB', question: 'Will B win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.4","0.6"]', liquidity: 10000, volume24hr: 10000, active: true, endDate: new Date(NOW + 12 * H).toISOString() },
      { conditionId: '0xnC', question: 'Will C win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.35","0.65"]', liquidity: 10000, volume24hr: 10000, active: true, endDate: new Date(NOW + 12 * H).toISOString() },
    ],
  }];
}

/** 3-leg negRisk event whose middle leg is 0xactive (cooldown target, P9/Q6). */
function cooldownEvent(): RawGammaEvent[] {
  return [{
    title: 'Election?',
    negRisk: true,
    endDate: new Date(NOW + 48 * H).toISOString(),
    markets: [
      { conditionId: '0xnA', question: 'Will A win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.35","0.65"]', liquidity: 10000, volume24hr: 10000, active: true },
      { conditionId: '0xactive', question: 'Will B win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.4","0.6"]', liquidity: 10000, volume24hr: 10000, active: true },
      { conditionId: '0xnC', question: 'Will C win?', description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.35","0.65"]', liquidity: 10000, volume24hr: 10000, active: true },
    ],
  }];
}

/** n distinct 3-leg negRisk events (legs a/b/c, B yes 0.4) -> 2 signals each (Q8/E2). */
function manyEvents(n: number): RawGammaEvent[] {
  return Array.from({ length: n }, (_, i) => ({
    title: `Election ${i}?`,
    negRisk: true,
    endDate: new Date(NOW + 48 * H).toISOString(),
    markets: [
      { conditionId: `0xa${i}`, question: `Will A${i} win?`, description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.35","0.65"]', liquidity: 10000, volume24hr: 10000, active: true },
      { conditionId: `0xb${i}`, question: `Will B${i} win?`, description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.4","0.6"]', liquidity: 10000, volume24hr: 10000, active: true, endDate: new Date(NOW + 48 * H).toISOString() },
      { conditionId: `0xc${i}`, question: `Will C${i} win?`, description: LONG_DESC, outcomes: '["Yes","No"]', outcomePrices: '["0.35","0.65"]', liquidity: 10000, volume24hr: 10000, active: true },
    ],
  }));
}

const noEvents = async (): Promise<RawGammaEvent[]> => [];

/** Synthetic whale signal for dedupe/rank injection (all fields explicit). */
function whaleSig(over: Partial<WesternAlphaSignal> & { conditionId: string; recommendedSide: 'YES' | 'NO'; rankScore: number }): WesternAlphaSignal {
  return {
    kind: 'SMART_MONEY',
    strategyArm: 'smart-money-flow',
    question: `Q ${over.conditionId}`,
    eventTitle: 'Whale Event',
    theme: 'other',
    themeCapped: false,
    alreadyOpen: false,
    onCooldown: false,
    marketMidPrice: 0.5,
    estimatedEdge: 0.05,
    hoursToExpiry: 48,
    velocityBpsPerDay: 100,
    liquidityUsd: 5000,
    volume24hr: 5000,
    alphaSummary: 'WHALE-MARKER',
    ...over,
  };
}

// ── Harness ────────────────────────────────────────────────────────────────────

let tmpDir: string;
let store: SqlitePaperStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwa-scan-inv-'));
  store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  handoffMock.value = null;
  whaleMock.calls = [];
  whaleMock.result = null;
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Scan with deterministic defaults: deep=false, injected empty events, fixed now. */
function runScan(over: Partial<Parameters<typeof runWesternAlphaScan>[1]> = {}) {
  return runWesternAlphaScan(store, { now: NOW, eventsFetcher: noEvents, deep: false, ...over });
}

describe('SI1 — option normalization (L26-30)', () => {
  it('SI1a: deep defaults to TRUE when omitted (whale engine runs)', async () => {
    const r = await runWesternAlphaScan(store, { now: NOW, eventsFetcher: noEvents });
    expect(r.deep).toBe(true);
    expect(whaleMock.calls).toHaveLength(1);
  });

  it('SI1b: deep=false is the ONLY value that disables the whale engine', async () => {
    const r = await runScan({ deep: false });
    expect(r.deep).toBe(false);
    expect(whaleMock.calls).toHaveLength(0);
    expect(r.whalesScanned).toBe(0);
    expect(r.positionsInspected).toBe(0);
  });

  it('SI1c: deep=null coerces to true via !== false (P15)', async () => {
    const r = await runScan({ deep: null as unknown as boolean });
    expect(r.deep).toBe(true);
    expect(whaleMock.calls).toHaveLength(1);
  });

  it('SI1d: now uses NULLISH coalescing — 0 is PRESERVED as epoch (P7)', async () => {
    const r = await runScan({ now: 0 });
    expect(r.timestamp).toBe('1970-01-01T00:00:00.000Z');
  });

  it('SI1d2: now=undefined falls back to Date.now() (P7b)', async () => {
    const before = Date.now();
    const r = await runScan({ now: undefined });
    expect(Math.abs(Date.parse(r.timestamp) - before)).toBeLessThan(5000);
  });

  it('SI1e: topK clamped to [1,20] — 0/-3 -> 1, 100 -> 20 (P6c/Q8)', async () => {
    const ev = [...negriskEvent(0.40), ...endgameEvent()]; // 3 unique keys (P6)
    const r0 = await runScan({ eventsFetcher: async () => ev, topK: 0 });
    expect(r0.signals).toHaveLength(1);
    expect(r0.signalsFound).toBe(3);
    expect(r0.signals[0]?.conditionId).toBe('0xnB'); // fade @646 is top (P6)
    const rm3 = await runScan({ eventsFetcher: async () => manyEvents(21), topK: -3 });
    expect(rm3.signals).toHaveLength(1); // Q8b
    const r100 = await runScan({ eventsFetcher: async () => manyEvents(21), topK: 100 });
    expect(r100.signals).toHaveLength(20); // Q8: upper clamp
    expect(r100.signalsFound).toBe(42);
  });

  it('SI1f: maxDaysToExpiry clamped >= 1 — 0/-5 exclude the 48h market (P13/P13b)', async () => {
    const r0 = await runScan({ eventsFetcher: async () => negriskEvent(0.40), maxDaysToExpiry: 0 });
    expect(r0.signals).toHaveLength(0);
    const rm5 = await runScan({ eventsFetcher: async () => negriskEvent(0.40), maxDaysToExpiry: -5 });
    expect(rm5.signals).toHaveLength(0);
  });

  it('SI1f2: the maxDays clamp >= 1 is OBSERVABLE — a 12h market survives 0/-5 (probe7 Q1/Q2)', async () => {
    // Reviewer MEDIUM-1: the 48h fixture in SI1f cannot discriminate the clamp
    // (2<=1 and 2<=0 both fail). A SUB-24h market does: clamped maxDays=1 keeps
    // 0.5<=1 -> fade fires @1382 (vel round(491/0.5)=982, no daily fallback since
    // 12h is outside the [24,72] window); an UNCLAMPED mutant (maxDays=0) drops
    // the event via the median gate (0.5 > 0) -> 0 signals.
    const r0 = await runScan({ eventsFetcher: async () => negriskEvent12h(), maxDaysToExpiry: 0 });
    expect(r0.signals).toHaveLength(1);
    expect(r0.signals[0]).toMatchObject({
      kind: 'NEGRISK_OVERROUND_FADE', conditionId: '0xnB', recommendedSide: 'NO',
      rankScore: 1382, velocityBpsPerDay: 982, estimatedEdge: 0.0491, hoursToExpiry: 12,
    });
    expect(r0.signalsFound).toBe(1);
    const rm5 = await runScan({ eventsFetcher: async () => negriskEvent12h(), maxDaysToExpiry: -5 });
    expect(rm5.signals).toHaveLength(1);
    expect(rm5.signals[0]?.rankScore).toBe(1382);
  });

  it('SI1g: minLiquidity — -5 fires endgame via the daily floor, 7000 excludes it (Q9/P14)', async () => {
    // Reviewer MEDIUM-2: the -5 half is a FLOOR passthrough lock, not a clamp lock —
    // the parse layer clamps every raw liquidity to >= 0, so ctx.minLiquidity -5 vs 0
    // is behaviorally IDENTICAL for all engines. The clamp itself is observed directly
    // in SI4f via the whale-mock ctx capture.
    const rNeg = await runScan({ eventsFetcher: async () => endgameEvent(), minLiquidity: -5 });
    expect(rNeg.signals).toHaveLength(1);
    expect(rNeg.signals[0]?.rankScore).toBe(550); // Q9: daily floor max(0,5000) admits liq 6000
    const rHi = await runScan({ eventsFetcher: async () => endgameEvent(), minLiquidity: 7000 });
    expect(rHi.signals).toHaveLength(0); // P14: floor max(7000,5000) excludes liq 6000
  });
});

describe('SI2 — store wiring: open trades + saturated themes (L32-33)', () => {
  it('SI2a: open ACTIVE trade on 0xnB moves the fade to 0xnA @615 and collapses the fallback (Q3)', async () => {
    store.record({ id: 't1', marketId: '0xnB', side: 'YES', sizeUsd: 10, entryPrice: 0.4, strategy: 'x', source: 'qwen', confidence: 0.5, mode: 'active', createdAt: NOW - 1000 });
    const r = await runScan({ eventsFetcher: async () => negriskEvent(0.40) });
    expect(r.signals).toHaveLength(1); // fade 0xnA @615 + fallback 0xnA @0 share key 0xnA:NO -> dedupe
    expect(r.signals[0]).toMatchObject({
      conditionId: '0xnA', recommendedSide: 'NO', rankScore: 615,
      estimatedEdge: 0.043, velocityBpsPerDay: 215, alphaSummary: 'sumYes=1.100 (+1000bps vig, 3 legs); fade hype YES=0.35 via NO',
    });
    expect(r.signalsFound).toBe(1);
    expect(r.negriskEventsChecked).toBe(1);
  });

  it('SI2b: SHADOW trade never blocks (list filters mode=active) (Q4)', async () => {
    store.record({ id: 't1', marketId: '0xnB', side: 'YES', sizeUsd: 10, entryPrice: 0.4, strategy: 'x', source: 'qwen', confidence: 0.5, mode: 'shadow', createdAt: NOW - 1000 });
    const r = await runScan({ eventsFetcher: async () => negriskEvent(0.40) });
    expect(r.signals).toHaveLength(2);
    expect(r.signals[0]).toMatchObject({ conditionId: '0xnB', recommendedSide: 'NO', rankScore: 646 });
    expect(r.signals[1]).toMatchObject({ conditionId: '0xnA', rankScore: 0 });
  });

  it('SI2c: saturated btc theme echoes verbatim and caps the btc signal to 137.5 (Q5)', async () => {
    store.record({ id: 't1', marketId: '0xsat1', side: 'YES', sizeUsd: 10, entryPrice: 0.5, strategy: 'x', source: 'qwen', confidence: 0.5, mode: 'active', theme: 'btc', createdAt: NOW - 1000 });
    store.record({ id: 't2', marketId: '0xsat2', side: 'YES', sizeUsd: 10, entryPrice: 0.5, strategy: 'x', source: 'qwen', confidence: 0.5, mode: 'active', theme: 'btc', createdAt: NOW - 2000 });
    const r = await runScan({ eventsFetcher: async () => endgameEvent() });
    expect(r.saturatedThemes).toEqual(['btc']);
    expect(r.signals[0]).toMatchObject({ conditionId: '0xeg1', theme: 'btc', themeCapped: true, rankScore: 137.5, velocityBpsPerDay: 550 });
  });

  it('SI2d: null handoff is tolerated (no cooldowns, no starvation)', async () => {
    handoffMock.value = null;
    const r = await runScan({ eventsFetcher: async () => negriskEvent(0.40) });
    expect(r.signals).toHaveLength(2);
    expect(r.signals[0]).toMatchObject({ rankScore: 646, onCooldown: false });
  });

  it('SI2e: CLOSED trade never blocks — the status:open filter keeps the fade on 0xnB (probe7 Q4)', async () => {
    // Reviewer MEDIUM-3: without the status filter a closed 0xnB row would enter
    // openMarketIds and redirect the fade to 0xnA @615, collapsing found to 1
    // (the SI2a signature). A closed row must be indistinguishable from no row.
    store.record({ id: 't1', marketId: '0xnB', side: 'YES', sizeUsd: 10, entryPrice: 0.4, strategy: 'x', source: 'qwen', confidence: 0.5, mode: 'active', createdAt: NOW - 2000 });
    expect(store.closeEarly('t1', { exitPrice: 0.42, pnl: -1.5, reason: 'test-exit', closedAt: NOW - 500, mid: 0.41 })).toBe(true);
    expect(store.list({ status: 'open', mode: 'active', limit: 200 })).toHaveLength(0);
    const r = await runScan({ eventsFetcher: async () => negriskEvent(0.40) });
    expect(r.signals).toHaveLength(2);
    expect(r.signals[0]).toMatchObject({ conditionId: '0xnB', recommendedSide: 'NO', rankScore: 646 });
    expect(r.signals[1]).toMatchObject({ conditionId: '0xnA', rankScore: 0 });
    expect(r.signalsFound).toBe(2);
  });
});

describe('SI3 — handoff cooldown + starvation threshold (L34-46)', () => {
  it('SI3a: cooldown expiry is STRICT > now — ==now drops, +1 engages (Q6a/Q6b)', async () => {
    handoffMock.value = { consecutiveZeroTradeTurns: 0, skipMarkets: { '0xactive': { expiresAt: NOW, reason: 'skipped-low-edge' } } };
    const rEq = await runScan({ eventsFetcher: async () => cooldownEvent() });
    expect(rEq.signals[0]).toMatchObject({ conditionId: '0xactive', rankScore: 646, onCooldown: false });

    handoffMock.value = { consecutiveZeroTradeTurns: 0, skipMarkets: { '0xactive': { expiresAt: NOW + 1, reason: 'skipped-low-edge' } } };
    const rPlus = await runScan({ eventsFetcher: async () => cooldownEvent() });
    expect(rPlus.signals[0]).toMatchObject({ conditionId: '0xactive', rankScore: 461.5, onCooldown: true }); // 246*0.25+400
  });

  it('SI3b: starvation threshold is INCLUSIVE at L4_ZERO_STREAK_THRESHOLD=15 (Q1/Q2)', async () => {
    expect(L4_ZERO_STREAK_THRESHOLD).toBe(15);
    // streak 14: endgame daily floor 5000 excludes liq/vol 3000 -> only rank-0 fallback
    handoffMock.value = { consecutiveZeroTradeTurns: 14, skipMarkets: {} };
    const r14 = await runScan({ eventsFetcher: async () => starvationEvent() });
    expect(r14.signals).toHaveLength(1);
    expect(r14.signals[0]).toMatchObject({
      conditionId: '0xstarve', recommendedSide: 'YES', rankScore: 0,
      alphaSummary: 'Daily-resolving fallback: YES@0.850 liq=$3,000 exp=48h',
    });
    // streak 15: floor deepens to 2500 -> endgame @550 wins dedupe vs fallback @0 (same key)
    handoffMock.value = { consecutiveZeroTradeTurns: 15, skipMarkets: {} };
    const r15 = await runScan({ eventsFetcher: async () => starvationEvent() });
    expect(r15.signals).toHaveLength(1);
    expect(r15.signalsFound).toBe(1);
    expect(r15.signals[0]).toMatchObject({
      conditionId: '0xstarve', recommendedSide: 'YES', rankScore: 550,
      alphaSummary: 'LOW-UMA YES@0.860 exp=48h -> 550bps/day carry',
    });
  });

  it('SI3c: explicit minLiquidity>3000 disables deepStarvation even at streak 15 (Q2b)', async () => {
    handoffMock.value = { consecutiveZeroTradeTurns: 15, skipMarkets: {} };
    const r = await runScan({ eventsFetcher: async () => starvationEvent(), minLiquidity: 5000 });
    expect(r.signals).toHaveLength(0); // endgame floor 5000 excludes 3000; fallback liq gate 5000 too
  });
});

describe('SI4 — deep gating + whale-engine ctx/opts passthrough (L58-70)', () => {
  it('SI4a: deep=false never calls the whale engine nor the injected fetchers (P2b)', async () => {
    let lbCalls = 0;
    let posCalls = 0;
    const r = await runScan({
      eventsFetcher: noEvents,
      leaderboardFetcher: async () => { lbCalls += 1; return []; },
      positionsFetcher: async () => { posCalls += 1; return []; },
    });
    expect(whaleMock.calls).toHaveLength(0);
    expect(lbCalls).toBe(0);
    expect(posCalls).toBe(0);
    expect(r.whalesScanned).toBe(0);
    expect(r.positionsInspected).toBe(0);
  });

  it('SI4b: deep=true passes EXACTLY the 5 whale opts through (undefined keys present)', async () => {
    await runScan({ eventsFetcher: noEvents, deep: true });
    expect(whaleMock.calls).toHaveLength(1);
    const opts = whaleMock.calls[0]!.opts;
    expect(Object.keys(opts).sort()).toEqual([
      'leaderboardFetcher', 'maxWhaleEventAgeHours', 'maxWhales', 'minWhaleEntryUsd', 'positionsFetcher',
    ]);
    expect(opts.maxWhales).toBeUndefined();
    expect(opts.maxWhaleEventAgeHours).toBeUndefined();
    expect(opts.minWhaleEntryUsd).toBeUndefined();
    expect(opts.leaderboardFetcher).toBeUndefined();
    expect(opts.positionsFetcher).toBeUndefined();
  });

  it('SI4b2: provided whale opts + fetchers pass through BY REFERENCE', async () => {
    const lb = async () => [];
    const pos = async () => [];
    await runScan({
      eventsFetcher: noEvents, deep: true,
      maxWhales: 5, maxWhaleEventAgeHours: 12, minWhaleEntryUsd: 2000,
      leaderboardFetcher: lb, positionsFetcher: pos,
    });
    expect(whaleMock.calls[0]!.opts).toEqual({
      maxWhales: 5, maxWhaleEventAgeHours: 12, minWhaleEntryUsd: 2000,
      leaderboardFetcher: lb, positionsFetcher: pos,
    });
    expect(whaleMock.calls[0]!.opts.leaderboardFetcher).toBe(lb);
    expect(whaleMock.calls[0]!.opts.positionsFetcher).toBe(pos);
  });

  it('SI4c: whale engine receives the normalized ctx (defaults + per-test overrides)', async () => {
    handoffMock.value = { consecutiveZeroTradeTurns: 15, skipMarkets: { '0xcool': { expiresAt: NOW + 60_000, reason: 'skipped-low-edge' } } };
    await runScan({ eventsFetcher: noEvents, deep: true, maxDaysToExpiry: 30, minLiquidity: 100 });
    const ctx = whaleMock.calls[0]!.ctx;
    expect(ctx.now).toBe(NOW);
    expect(ctx.maxDaysToExpiry).toBe(30);
    expect(ctx.minLiquidity).toBe(100);
    expect(ctx.starvationMode).toBe(true); // streak 15 >= 15
    expect(ctx.cooldownIds.has('0xcool')).toBe(true);
    expect(ctx.saturatedThemes).toBeInstanceOf(Set);
    expect(ctx.saturatedThemes.size).toBe(0);
    expect(ctx.openMarketIds.size).toBe(0);
  });

  it('SI4d: ctx defaults — maxDays 60, minLiquidity 3000, no starvation at streak 14', async () => {
    handoffMock.value = { consecutiveZeroTradeTurns: 14, skipMarkets: {} };
    await runScan({ eventsFetcher: noEvents, deep: true });
    const ctx = whaleMock.calls[0]!.ctx;
    expect(ctx.maxDaysToExpiry).toBe(60);
    expect(ctx.minLiquidity).toBe(3000);
    expect(ctx.starvationMode).toBe(false); // 14 < 15
  });

  it('SI4f: ctx exposes the CLAMPED maxDaysToExpiry/minLiquidity (reviewer MEDIUM-1/2)', async () => {
    // The whale-mock ctx capture observes the L29-30 normalization directly:
    // maxDaysToExpiry 0 -> 1, minLiquidity -5 -> 0. The minLiquidity clamp is
    // otherwise UNOBSERVABLE behaviorally (the parse layer clamps every raw
    // liquidity to >= 0, so -5 vs 0 passes every engine gate identically);
    // maxDaysToExpiry is additionally locked behaviorally by SI1f2.
    await runScan({ eventsFetcher: noEvents, deep: true, maxDaysToExpiry: 0, minLiquidity: -5 });
    const ctx = whaleMock.calls[0]!.ctx;
    expect(ctx.maxDaysToExpiry).toBe(1);
    expect(ctx.minLiquidity).toBe(0);
  });

  it('SI4e: eventsFetcher is called EXACTLY once per scan (P12)', async () => {
    let calls = 0;
    await runScan({ eventsFetcher: async () => { calls += 1; return []; } });
    expect(calls).toBe(1);
  });
});

describe('SI5 — dedupe: highest rankScore per (conditionId, recommendedSide) (L76-83)', () => {
  it('SI5a: lower-rank whale signal on the fade key is dropped (negrisk @646 wins)', async () => {
    whaleMock.result = {
      signals: [whaleSig({ conditionId: '0xnB', recommendedSide: 'NO', rankScore: 100, alphaSummary: 'WHALE-MARKER-A' })],
      whalesScanned: 3, positionsInspected: 7,
    };
    const r = await runScan({ eventsFetcher: async () => negriskEvent(0.40), deep: true });
    expect(r.signals).toHaveLength(2); // fade 0xnB @646 + fallback 0xnA @0
    expect(r.signals[0]).toMatchObject({ conditionId: '0xnB', rankScore: 646 });
    expect(r.signals[0]!.alphaSummary).toContain('fade hype');
    expect(r.whalesScanned).toBe(3);
    expect(r.positionsInspected).toBe(7);
  });

  it('SI5b: higher-rank whale signal on the fade key WINS (rank dominates engine order)', async () => {
    whaleMock.result = {
      signals: [whaleSig({ conditionId: '0xnB', recommendedSide: 'NO', rankScore: 700, alphaSummary: 'WHALE-MARKER-B' })],
      whalesScanned: 1, positionsInspected: 1,
    };
    const r = await runScan({ eventsFetcher: async () => negriskEvent(0.40), deep: true });
    expect(r.signals[0]).toMatchObject({ conditionId: '0xnB', rankScore: 700, alphaSummary: 'WHALE-MARKER-B' });
  });

  it('SI5c: rank tie keeps FIRST-wins — negrisk precedes whale in concat order', async () => {
    whaleMock.result = {
      signals: [whaleSig({ conditionId: '0xnB', recommendedSide: 'NO', rankScore: 646, alphaSummary: 'WHALE-MARKER-C' })],
      whalesScanned: 1, positionsInspected: 1,
    };
    const r = await runScan({ eventsFetcher: async () => negriskEvent(0.40), deep: true });
    expect(r.signals[0]).toMatchObject({ conditionId: '0xnB', rankScore: 646 });
    expect(r.signals[0]!.alphaSummary).toContain('fade hype'); // strict > keeps the negrisk original
  });

  it('SI5d: later engine (endgame) with higher rank beats earlier whale signal', async () => {
    whaleMock.result = {
      signals: [whaleSig({ conditionId: '0xeg1', recommendedSide: 'YES', rankScore: 100, alphaSummary: 'WHALE-MARKER-D' })],
      whalesScanned: 1, positionsInspected: 1,
    };
    const r = await runScan({ eventsFetcher: async () => endgameEvent(), deep: true });
    expect(r.signals).toHaveLength(1);
    expect(r.signals[0]).toMatchObject({ conditionId: '0xeg1', rankScore: 550 }); // endgame wins
    expect(r.signalsFound).toBe(1);
  });

  it('SI5e: opposite sides of one cid BOTH survive dedupe (Q7 collision @0.85)', async () => {
    const r = await runScan({ eventsFetcher: async () => negriskEvent(0.85) });
    expect(r.signalsFound).toBe(3);
    expect(r.signals.map((s) => `${s.conditionId}:${s.recommendedSide}`)).toEqual([
      '0xnB:NO', '0xnB:YES', '0xnA:NO',
    ]);
    expect(r.signals[0]).toMatchObject({ kind: 'NEGRISK_OVERROUND_FADE', rankScore: 1100, estimatedEdge: 0.14, velocityBpsPerDay: 700 });
    expect(r.signals[1]).toMatchObject({ kind: 'ENDGAME_VEL', recommendedSide: 'YES', rankScore: 600, estimatedEdge: 0.12, velocityBpsPerDay: 600 });
    expect(r.signals[2]).toMatchObject({ kind: 'MONOTONIC_ARB', rankScore: 0 });
  });
});

describe('SI6 — rank sort + topK slice + signalsFound pre-slice (L85-87)', () => {
  it('SI6a: sort is rankScore DESC, tiebreak hoursToExpiry ASC', async () => {
    whaleMock.result = {
      signals: [
        whaleSig({ conditionId: '0xw1', recommendedSide: 'YES', rankScore: 100, hoursToExpiry: 48 }),
        whaleSig({ conditionId: '0xw2', recommendedSide: 'YES', rankScore: 500, hoursToExpiry: 48 }),
        whaleSig({ conditionId: '0xw3', recommendedSide: 'YES', rankScore: 300, hoursToExpiry: 48 }),
      ],
      whalesScanned: 3, positionsInspected: 3,
    };
    const r = await runScan({ eventsFetcher: noEvents, deep: true, topK: 20 });
    expect(r.signals.map((s) => s.rankScore)).toEqual([500, 300, 100]);
  });

  it('SI6b: equal rankScore tiebreaks on ASCENDING hoursToExpiry', async () => {
    whaleMock.result = {
      signals: [
        whaleSig({ conditionId: '0xwLate', recommendedSide: 'YES', rankScore: 500, hoursToExpiry: 48 }),
        whaleSig({ conditionId: '0xwEarly', recommendedSide: 'YES', rankScore: 500, hoursToExpiry: 24 }),
      ],
      whalesScanned: 2, positionsInspected: 2,
    };
    const r = await runScan({ eventsFetcher: noEvents, deep: true, topK: 20 });
    expect(r.signals.map((s) => s.conditionId)).toEqual(['0xwEarly', '0xwLate']);
  });

  it('SI6c: signalsFound is bestByKey.size PRE-slice (Q8: 42 found vs 20/8/2 kept)', async () => {
    const ev = manyEvents(21); // 21 fades @646 + 21 fallbacks @0 = 42 unique keys (E2)
    const r100 = await runScan({ eventsFetcher: async () => ev, topK: 100 });
    expect(r100.signalsFound).toBe(42);
    expect(r100.signals).toHaveLength(20);
    const rDef = await runScan({ eventsFetcher: async () => ev });
    expect(rDef.signalsFound).toBe(42);
    expect(rDef.signals).toHaveLength(8); // default topK
    const r2 = await runScan({ eventsFetcher: async () => ev, topK: 2 });
    expect(r2.signalsFound).toBe(42);
    expect(r2.signals).toHaveLength(2);
    expect(r100.eventsScanned).toBe(21); // NIT-2: eventsScanned = events.length, non-zero
    // all-rank-646 ties keep input order (stable sort): fades 0xb0..0xb19 (Q8).
    // Coupling note (reviewer LOW-2): this exact order also depends on the negrisk
    // engine emitting fade-then-fallback per event in input order; an engine-internal
    // reorder would break this scan test without any orchestrator regression. The
    // orchestrator contract locked here is the stable sort itself.
    expect(r100.signals.map((s) => s.conditionId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `0xb${i}`),
    );
  });
});

describe('SI7 — report shape (L89-99)', () => {
  it('SI7a: report has EXACTLY the 9 contract keys', async () => {
    const r = await runScan({ eventsFetcher: noEvents });
    expect(Object.keys(r).sort()).toEqual([
      'deep', 'eventsScanned', 'negriskEventsChecked', 'positionsInspected',
      'saturatedThemes', 'signals', 'signalsFound', 'timestamp', 'whalesScanned',
    ]);
  });

  it('SI7b: negriskEventsChecked tracks parseable negRisk events (0/1/21)', async () => {
    expect((await runScan({ eventsFetcher: noEvents })).negriskEventsChecked).toBe(0);
    expect((await runScan({ eventsFetcher: async () => endgameEvent() })).negriskEventsChecked).toBe(0);
    expect((await runScan({ eventsFetcher: async () => negriskEvent(0.40) })).negriskEventsChecked).toBe(1);
    expect((await runScan({ eventsFetcher: async () => manyEvents(21) })).negriskEventsChecked).toBe(21);
  });

  it('SI7c: empty-events deep=false report is exactly the zero-state (P1)', async () => {
    const r = await runScan({ eventsFetcher: noEvents });
    expect(r).toEqual({
      timestamp: new Date(NOW).toISOString(),
      deep: false,
      eventsScanned: 0,
      negriskEventsChecked: 0,
      whalesScanned: 0,
      positionsInspected: 0,
      signalsFound: 0,
      saturatedThemes: [],
      signals: [],
    });
  });

  it('SI7d: timestamp echoes the injected now verbatim', async () => {
    const r = await runScan({ now: Date.UTC(2026, 0, 1, 0, 0, 0) });
    expect(r.timestamp).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('SI8 — purity & determinism', () => {
  it('SI8a: events array is never mutated (deep-frozen input passes through)', async () => {
    const ev = negriskEvent(0.40);
    const snapshot = JSON.stringify(ev);
    const frozen = JSON.parse(snapshot) as RawGammaEvent[];
    const deepFreeze = (o: unknown): unknown => {
      if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); }
      return o;
    };
    deepFreeze(frozen);
    const r = await runScan({ eventsFetcher: async () => frozen });
    expect(r.signals).toHaveLength(2);
    expect(JSON.stringify(frozen)).toBe(snapshot); // untouched
  });

  it('SI8b: identical inputs produce byte-identical reports (P11)', async () => {
    const ev = negriskEvent(0.40);
    const rA = await runScan({ eventsFetcher: async () => ev });
    const rB = await runScan({ eventsFetcher: async () => ev });
    expect(JSON.stringify(rA)).toBe(JSON.stringify(rB));
  });
});

describe('SI9 — export contract', () => {
  it('SI9a: module exports EXACTLY [runWesternAlphaScan], no default', async () => {
    expect(Object.keys(scanModule).sort()).toEqual(['runWesternAlphaScan']);
    expect('default' in scanModule).toBe(false);
  });

  it('SI9b: barrel re-export is REFERENCE-IDENTICAL to the direct import', () => {
    expect(barrel.runWesternAlphaScan).toBe(scanModule.runWesternAlphaScan);
  });
});
