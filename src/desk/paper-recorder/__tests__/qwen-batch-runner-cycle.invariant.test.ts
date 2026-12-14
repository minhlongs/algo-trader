/**
 * qwen-batch-runner-cycle.invariant.test.ts — Invariant & Property Tests
 * for the cycle orchestrator companion (qwen-batch-runner-cycle.ts →
 * runQwenBatchCycle).
 *
 * EVERGREEN-INVARIANT-QWEN-BATCH-RUNNER-CYCLE: hunt implicit invariants &
 * counterexamples. runQwenBatchCycle is the top-level PolyKit cycle: it
 * settles open paper trades, gates candidate markets through news enrichment,
 * LLM triage, calibration, edge & Kelly gates, and writes the trades that
 * feed qwen-poly's ledger. A silent reordering (e.g. countOpen before
 * resolution), a gate flip (< vs <=), or a lost dedupe changes WHICH markets
 * get traded — so every ordering, boundary, and counterexample is locked.
 *
 * All expectations were derived from the live implementation source
 * (qwen-batch-runner-cycle.ts + deps: resolution-tracker, news, sizing,
 * defaults) and verified empirically with probe runs BEFORE locking.
 *
 * Isolation: every external dependency (resolution, gamma, news, triage,
 * calibration, LLM) is injected via QwenBatchOptions; the paper store lives
 * in a temp directory. These tests NEVER touch data/paper-trades.db and make
 * NO network calls (the default-calibrator test mocks the calibration module
 * so the real 127.0.0.1:8088 endpoint is never dialed).
 *
 * Locks down (code loci in qwen-batch-runner-cycle.ts):
 *  CY1  Resolution-first ordering: resolveOpenPaperTrades runs BEFORE
 *       countOpen() — a trade settled THIS pass frees a slot in the SAME
 *       cycle (CY1a discriminator: maxOpenPositions=1 with 1 open trade
 *       proceeds only because resolution closed it first). opts.
 *       resolutionFetcher passes through verbatim (called with the open
 *       trade's market_id); report.resolution embeds the ResolutionReport.
 *  CY2  Slot math: remainingSlots = max(0, maxOpenPositions - openBefore);
 *       openLimitReached = remainingSlots === 0 (openBefore > limit ALSO
 *       true via the clamp; maxOpenPositions=0 with an EMPTY store is
 *       limit-reached). Early return: exact 11-key report shape, zeroed
 *       counters, items [], and marketFetcher/newsFetcher/triageRunner/
 *       calibrator NEVER invoked.
 *  CY3  Fetch accounting: candidatesFetched = fetched.length PRE-dedupe/
 *       slice; dedupe (hasOpenTradeForMarket) THEN slice(0, maxMarkets) —
 *       order-sensitive; all-fetched-already-open → zero-candidate path
 *       (news + calibrator never run). QUIRK: NO intra-batch dedupe —
 *       duplicate conditionIds in one fetch BOTH evaluate AND BOTH record
 *       (the store re-check never happens inside the loop).
 *  CY4  News gating: enableNews && (newsFetcher !== undefined ||
 *       marketFetcher === undefined) — an injected newsFetcher SHORT-CIRCUITS
 *       the offline guard even with marketFetcher injected; enrichMarketsWith
 *       News MUTATES market objects (headlines assigned by reference; a
 *       REJECTED newsFetcher is caught → headlines = []); count = markets
 *       with headlines.length > 0.
 *  CY5  Triage boundary: strict candidates.length > deepK (EQUALITY bypasses);
 *       triage receives the post-dedupe/post-slice array BY REFERENCE with
 *       cfg.deepK; output NOT re-clamped (triagedCount = whatever triage
 *       returns); a throwing triageRunner → uncaught cycle rejection.
 *  CY6  Gate order & boundaries: llm-failed (FIXED reasoning string, all 5
 *       fields null) → low-confidence (confidence < minConfidence STRICT —
 *       equality passes) → no-edge (netEdge < minEdge STRICT — equality
 *       passes) → Kelly-zero (sizeUsd <= 0, keeps side) → dry-run → record.
 *       displayEdge = max(0, netEdge) computed BEFORE the gates; dry-run
 *       signals do NOT consume slots; signalsFound counts dry-run, recorded
 *       does not.
 *  CY7  Runtime boundaries: side = est > yesPrice STRICT (equality → NO);
 *       NaN probability → NO side, NaN netEdge passes the < gate, Kelly
 *       guard collapses to 0, displayed edge NaN (Math.max(0, NaN)); NaN or
 *       out-of-range confidence passes the cycle gates but THROWS at
 *       store.record (validateTradeRecord) — the cycle has NO try/catch, so
 *       the whole cycle REJECTS; trade id uses WALL-CLOCK Date.now() +
 *       Math.random (NOT cfg.now — asymmetric with createdAt: cfg.now);
 *       id collision (frozen clock + constant random) → INSERT OR IGNORE
 *       silently drops the 2nd row while recorded++ overcounts.
 *  CY8  Default calibrator: created ONCE per cycle with {llmUrl, llmModel,
 *       now} when opts.llmCalibrator is absent; NEVER created when one is
 *       injected; its return value is the per-market calibrator.
 *  CY9  Recorded-row wiring: theme = inferMarketTheme(question, description)
 *       argument order; strategy/source/createdAt/confidence/estProb/thesis
 *       flow verbatim from cfg + verdict.
 *  CY10 Report shape: EXACTLY 11 keys in fixed order; timestamp =
 *       new Date(cfg.now).toISOString() (now=0 → 1970-01-01); items carry
 *       EXACTLY 10 keys in fixed order; one item per evaluated market.
 *  CY11 Purity & determinism: fetched market objects never mutated by the
 *       cycle itself (only news enrichment assigns .headlines); two identical
 *       cycles produce byte-identical reports (the wall-clock trade id lives
 *       only in the DB row, never in the report).
 *  CY12 Export contract: module exports EXACTLY [runQwenBatchCycle] — no
 *       default; barrel qwen-batch-runner re-exports it REFERENCE-IDENTICAL.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { runQwenBatchCycle } from '../qwen-batch-runner-cycle';
import * as cycleModule from '../qwen-batch-runner-cycle';
import * as barrel from '../qwen-batch-runner';
import { inferMarketTheme } from '../poly-desk-inspector-types';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

// Default-calibrator spy: the cycle imports createQwenCalibrator from the
// calibration companion; mocking it keeps the real 127.0.0.1:8088 endpoint
// undialed. Tests that inject opts.llmCalibrator never touch this mock.
const { createQwenCalibratorMock } = vi.hoisted(() => ({
  createQwenCalibratorMock: vi.fn(
    (_opts: { llmUrl: string; llmModel: string; now: number }) =>
      async (_m: GammaBinaryMarket) => ({
        probability: 0.56,
        confidence: 0.8,
        reasoning: 'mock-default-cal',
      }),
  ),
}));

// NOTE: the barrel (qwen-batch-runner.ts) re-exports parseCalibrationJson
// from this module too, so the mock must preserve the actual exports —
// spread importOriginal and override ONLY createQwenCalibrator.
vi.mock('../qwen-batch-runner-calibration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../qwen-batch-runner-calibration')>();
  return { ...actual, createQwenCalibrator: createQwenCalibratorMock };
});

const NOW = new Date('2026-12-12T03:00:00Z').getTime();
const END_ISO = new Date(NOW + 10 * 86_400_000).toISOString();

/** Default market: yes 0.50 / no 0.50, 10d to expiry — neutral book. */
function mkMarket(
  conditionId: string,
  overrides: Partial<GammaBinaryMarket> = {},
): GammaBinaryMarket {
  return {
    conditionId,
    question: `Will ${conditionId} resolve YES?`,
    description: '',
    yesPrice: 0.5,
    noPrice: 0.5,
    volume24hr: 50_000,
    liquidity: 20_000,
    endDateIso: END_ISO,
    ...overrides,
  };
}

/** Verdict that RECORDS on the default market: YES, netEdge 0.06, Kelly 30. */
const RECORDING_VERDICT = { probability: 0.56, confidence: 0.8, reasoning: 'edge' };

const REPORT_KEYS = [
  'timestamp',
  'resolution',
  'openBefore',
  'openLimitReached',
  'candidatesFetched',
  'newsEnrichedCount',
  'triagedCount',
  'marketsEvaluated',
  'recorded',
  'signalsFound',
  'items',
] as const;

const ITEM_KEYS = [
  'conditionId',
  'question',
  'yesPrice',
  'estimatedProbability',
  'confidence',
  'edge',
  'side',
  'sizeUsd',
  'action',
  'reasoning',
] as const;

function seedOpenTrade(
  store: SqlitePaperStore,
  id: string,
  marketId: string,
  createdAt = NOW - 10_000,
): void {
  store.record({
    id,
    marketId,
    side: 'YES',
    sizeUsd: 10,
    entryPrice: 0.4,
    strategy: 'qwen-calibration-v1',
    source: 'qwen',
    confidence: 0.7,
    createdAt,
  });
}

describe('runQwenBatchCycle (cycle invariants)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cycle-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    createQwenCalibratorMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ─── CY1: resolution-first ordering ───────────────────────────────────────

  it('CY1a: settles open trades BEFORE countOpen — a trade resolved this pass frees a slot in the same cycle', async () => {
    // Discriminator: maxOpenPositions=1 with 1 seeded open trade. If
    // countOpen ran BEFORE resolution, openBefore=1 → early return. Because
    // resolution runs FIRST, the settled trade closes → openBefore=0 → the
    // cycle proceeds and records.
    seedOpenTrade(store, 'fill-1', '0xsettles');

    const seenCids: string[] = [];
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxOpenPositions: 1,
      marketFetcher: async () => [mkMarket('0xnew')],
      newsFetcher: async () => [],
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async (cid) => {
        seenCids.push(cid);
        return cid === '0xsettles' ? { outcome: 'YES', settledAt: NOW } : null;
      },
    });

    // CY1b: resolutionFetcher passes through verbatim, called with market_id.
    expect(seenCids).toEqual(['0xsettles']);
    expect(report.openBefore).toBe(0); // counted AFTER resolution closed fill-1
    expect(report.openLimitReached).toBe(false);
    expect(report.resolution.checked).toBe(1);
    expect(report.resolution.resolved).toBe(1);
    expect(report.resolution.stillOpen).toBe(0);
    expect(report.recorded).toBe(1);
    // The settled trade is closed; only the new trade is open.
    expect(store.countOpen()).toBe(1);
    expect(store.get('fill-1')?.status).toBe('closed');
  });

  it('CY1c: report.resolution embeds the ResolutionReport object from resolveOpenPaperTrades', async () => {
    seedOpenTrade(store, 'fill-still', '0xopen-mkt');
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [],
      newsFetcher: async () => [],
      llmCalibrator: async () => null,
      resolutionFetcher: async () => null, // still open
    });
    expect(report.resolution.checked).toBe(1);
    expect(report.resolution.resolved).toBe(0);
    expect(report.resolution.stillOpen).toBe(1);
    expect(report.resolution.details).toHaveLength(1);
    expect(report.resolution.details[0]).toMatchObject({
      id: 'fill-still',
      marketId: '0xopen-mkt',
      outcome: null,
      pnl: null,
    });
  });

  // ─── CY2: slot math & early-return shape ──────────────────────────────────

  it('CY2a: maxOpenPositions=0 with an EMPTY store is limit-reached — exact 11-key zero-state report, no fetcher runs', async () => {
    let marketRan = false;
    let newsRan = false;
    let triageRan = false;
    let calibRan = false;

    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxOpenPositions: 0,
      marketFetcher: async () => {
        marketRan = true;
        return [mkMarket('0xnever')];
      },
      newsFetcher: async () => {
        newsRan = true;
        return [];
      },
      triageRunner: async () => {
        triageRan = true;
        return [];
      },
      llmCalibrator: async () => {
        calibRan = true;
        return RECORDING_VERDICT;
      },
      resolutionFetcher: async () => null,
    });

    expect(Object.keys(report)).toEqual([...REPORT_KEYS]);
    expect(report.timestamp).toBe(new Date(NOW).toISOString());
    expect(report.openBefore).toBe(0);
    expect(report.openLimitReached).toBe(true);
    expect(report.candidatesFetched).toBe(0);
    expect(report.newsEnrichedCount).toBe(0);
    expect(report.triagedCount).toBe(0);
    expect(report.marketsEvaluated).toBe(0);
    expect(report.recorded).toBe(0);
    expect(report.signalsFound).toBe(0);
    expect(report.items).toEqual([]);
    expect(report.resolution.checked).toBe(0); // resolution STILL ran (CY1)
    expect(marketRan).toBe(false);
    expect(newsRan).toBe(false);
    expect(triageRan).toBe(false);
    expect(calibRan).toBe(false);
  });

  it('CY2b: openBefore > maxOpenPositions clamps remainingSlots to 0 — openLimitReached stays true', async () => {
    seedOpenTrade(store, 'f1', '0xm1');
    seedOpenTrade(store, 'f2', '0xm2');
    seedOpenTrade(store, 'f3', '0xm3');

    let marketRan = false;
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxOpenPositions: 1, // openBefore=3 → max(0, 1-3)=0
      marketFetcher: async () => {
        marketRan = true;
        return [];
      },
      resolutionFetcher: async () => null,
    });

    expect(report.openBefore).toBe(3);
    expect(report.openLimitReached).toBe(true); // === 0 via clamp, not === 3
    expect(report.items).toEqual([]);
    expect(marketRan).toBe(false);
  });

  it('CY2c: openBefore === maxOpenPositions exactly is limit-reached (boundary)', async () => {
    seedOpenTrade(store, 'f1', '0xm1');
    seedOpenTrade(store, 'f2', '0xm2');

    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxOpenPositions: 2,
      marketFetcher: async () => [mkMarket('0xblocked')],
      resolutionFetcher: async () => null,
    });

    expect(report.openBefore).toBe(2);
    expect(report.openLimitReached).toBe(true);
    expect(report.candidatesFetched).toBe(0);
  });

  // ─── CY3: fetch accounting, dedupe/slice order, intra-batch quirk ─────────

  it('CY3a: candidatesFetched counts ALL fetched markets PRE-dedupe/slice; dedupe runs BEFORE slice(0, maxMarkets)', async () => {
    seedOpenTrade(store, 'dup-open', '0xalready-open');

    const evaluated: string[] = [];
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxMarkets: 2,
      marketFetcher: async () => [
        mkMarket('0xalready-open'),
        mkMarket('0xa'),
        mkMarket('0xb'),
        mkMarket('0xc'),
      ],
      newsFetcher: async () => [],
      llmCalibrator: async (m) => {
        evaluated.push(m.conditionId);
        return { probability: 0.5, confidence: 0.4, reasoning: 'fair' };
      },
      resolutionFetcher: async () => null,
    });

    // 4 fetched → candidatesFetched=4 (NOT 3 post-dedupe, NOT 2 post-slice).
    expect(report.candidatesFetched).toBe(4);
    // Filter-then-slice: [a, b, c] sliced to 2 → a, b. (Slice-first would
    // yield [0xalready-open, a] → filter → [a] only.)
    expect(evaluated).toEqual(['0xa', '0xb']);
    expect(report.triagedCount).toBe(2);
  });

  it('CY3b: all fetched markets already open → zero-candidate path (news + calibrator never run)', async () => {
    seedOpenTrade(store, 'open-a', '0xa');
    seedOpenTrade(store, 'open-b', '0xb');

    let newsRan = false;
    let calibRan = false;
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xa'), mkMarket('0xb')],
      newsFetcher: async () => {
        newsRan = true;
        return [{ title: 'x', pubDate: 'Fri, 12 Dec 2026', source: 'Reuters' }];
      },
      llmCalibrator: async () => {
        calibRan = true;
        return RECORDING_VERDICT;
      },
      resolutionFetcher: async () => null,
    });

    expect(report.candidatesFetched).toBe(2);
    expect(report.triagedCount).toBe(0);
    expect(report.marketsEvaluated).toBe(0);
    expect(report.items).toEqual([]);
    expect(report.signalsFound).toBe(0);
    expect(report.recorded).toBe(0);
    // candidates.length > 0 gate: news skipped even with an injected fetcher.
    expect(newsRan).toBe(false);
    expect(calibRan).toBe(false);
  });

  it('CY3c QUIRK: NO intra-batch dedupe — duplicate conditionIds in one fetch BOTH evaluate AND BOTH record', async () => {
    // Dedupe only checks the STORE's pre-existing state; the loop never
    // re-checks hasOpenTradeForMarket, so two same-cid markets in one fetch
    // both pass and both record → two open trades on one market.
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xdup'), mkMarket('0xdup')],
      newsFetcher: async () => [],
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });

    expect(report.marketsEvaluated).toBe(2);
    expect(report.signalsFound).toBe(2);
    expect(report.recorded).toBe(2);
    expect(report.items).toHaveLength(2);
    expect(report.items.map((i) => i.conditionId)).toEqual(['0xdup', '0xdup']);
    expect(report.items.map((i) => i.action)).toEqual(['recorded', 'recorded']);
    expect(store.countOpen()).toBe(2); // the quirk is observable in the ledger
  });

  // ─── CY4: news gating, mutation, rejection ────────────────────────────────

  it('CY4a: injected newsFetcher SHORT-CIRCUITS the offline guard even with marketFetcher injected; headlines assigned BY REFERENCE', async () => {
    const m1 = mkMarket('0xwith-news');
    const m2 = mkMarket('0xwithout-news');
    const h1 = [{ title: 'Big move', pubDate: 'Fri, 12 Dec 2026', source: 'Reuters' }];

    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [m1, m2],
      newsFetcher: async (m) => (m.conditionId === '0xwith-news' ? h1 : []),
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.4, reasoning: 'fair' }),
      resolutionFetcher: async () => null,
    });

    expect(report.newsEnrichedCount).toBe(1); // only markets with headlines > 0
    // enrichMarketsWithNews mutates: the fetcher's array is assigned verbatim.
    expect(m1.headlines).toBe(h1);
    expect(m2.headlines).toEqual([]);
  });

  it('CY4b: a REJECTED newsFetcher is caught inside enrichment → headlines=[], count excludes it, cycle completes', async () => {
    const m1 = mkMarket('0xnews-boom');
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [m1],
      newsFetcher: async () => {
        throw new Error('news-boom');
      },
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });

    expect(report.newsEnrichedCount).toBe(0);
    expect(m1.headlines).toEqual([]); // catch-branch assignment
    expect(report.marketsEvaluated).toBe(1);
    expect(report.recorded).toBe(1); // cycle survived the rejection
  });

  // ─── CY5: triage boundary, reference passthrough, no re-clamp, throw ──────

  it('CY5a: triage boundary is STRICT > — candidates.length === deepK BYPASSES triage', async () => {
    let triageCalls = 0;
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      deepK: 2,
      marketFetcher: async () => [mkMarket('0xe1'), mkMarket('0xe2')], // 2 === deepK
      newsFetcher: async () => [],
      triageRunner: async (ms) => {
        triageCalls++;
        return ms.slice(0, 2);
      },
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.4, reasoning: 'fair' }),
      resolutionFetcher: async () => null,
    });

    expect(triageCalls).toBe(0);
    expect(report.triagedCount).toBe(2);
  });

  it('CY5b: triage receives the post-dedupe/post-slice array BY REFERENCE with cfg.deepK; output NOT re-clamped to deepK', async () => {
    const fetched = [mkMarket('0xf1'), mkMarket('0xf2'), mkMarket('0xf3'), mkMarket('0xf4')];
    let capturedMarkets: GammaBinaryMarket[] | null = null;
    let capturedDeepK = -1;

    const report = await runQwenBatchCycle(store, {
      now: NOW,
      maxMarkets: 3, // slice to [f1, f2, f3]
      deepK: 2, // 3 > 2 → triage runs
      marketFetcher: async () => fetched,
      newsFetcher: async () => [],
      triageRunner: async (ms, deepK) => {
        capturedMarkets = ms;
        capturedDeepK = deepK;
        return ms; // return ALL — cycle must NOT re-clamp to deepK
      },
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.4, reasoning: 'fair' }),
      resolutionFetcher: async () => null,
    });

    expect(capturedDeepK).toBe(2);
    expect(capturedMarkets).toHaveLength(3); // post-slice, not all 4
    expect(capturedMarkets?.[0]).toBe(fetched[0]); // reference-identical
    expect(report.triagedCount).toBe(3); // = finalists.length, NOT deepK
    expect(report.marketsEvaluated).toBe(3);
  });

  it('CY5c: a throwing triageRunner rejects the whole cycle (uncaught — no try/catch around triage)', async () => {
    await expect(
      runQwenBatchCycle(store, {
        now: NOW,
        deepK: 1,
        marketFetcher: async () => [mkMarket('0xt1'), mkMarket('0xt2')], // 2 > 1 → triage runs
        newsFetcher: async () => [],
        triageRunner: async () => {
          throw new Error('triage-boom');
        },
        llmCalibrator: async () => RECORDING_VERDICT,
        resolutionFetcher: async () => null,
      }),
    ).rejects.toThrow('triage-boom');
  });

  it('CY5d: deepK=0 with 1 candidate → triage runs with deepK=0; an empty triage output evaluates nothing', async () => {
    let capturedDeepK = -1;
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      deepK: 0,
      marketFetcher: async () => [mkMarket('0xonly')], // 1 > 0 → triage runs
      newsFetcher: async () => [],
      triageRunner: async (_ms, deepK) => {
        capturedDeepK = deepK;
        return []; // triage rejected everything
      },
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });

    expect(capturedDeepK).toBe(0);
    expect(report.triagedCount).toBe(0);
    expect(report.marketsEvaluated).toBe(0);
    expect(report.items).toEqual([]);
  });

  // ─── CY6: gate order & strict boundaries ──────────────────────────────────

  it('CY6a: confidence === minConfidence PASSES the gate (strict <, equality records)', async () => {
    // est 0.625 vs yesPrice 0.5 → YES, netEdge 0.125 ≥ 0.055; Kelly raw 62.5
    // clamped to maxTradeUsd 50.
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      minConfidence: 0.65,
      marketFetcher: async () => [mkMarket('0xexact-conf')],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.625, confidence: 0.65, reasoning: 'at floor' }),
      resolutionFetcher: async () => null,
    });

    expect(report.items[0].action).toBe('recorded'); // NOT low-confidence
    expect(report.items[0].confidence).toBe(0.65);
    expect(report.items[0].sizeUsd).toBe(50);
    expect(report.recorded).toBe(1);
  });

  it('CY6b: netEdge === minEdge PASSES the edge gate (strict <); one tick below → no-edge', async () => {
    // 0.625 - 0.5 = 0.125 EXACT in binary floating point.
    const atFloor = await runQwenBatchCycle(store, {
      now: NOW,
      minEdge: 0.125,
      marketFetcher: async () => [mkMarket('0xexact-edge')],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.625, confidence: 0.8, reasoning: 'at floor' }),
      resolutionFetcher: async () => null,
    });
    expect(atFloor.items[0].action).toBe('recorded');
    expect(atFloor.items[0].edge).toBe(0.125);

    const justBelow = await runQwenBatchCycle(store, {
      now: NOW,
      minEdge: 0.1251,
      marketFetcher: async () => [mkMarket('0xjust-below')],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.625, confidence: 0.8, reasoning: 'thin' }),
      resolutionFetcher: async () => null,
    });
    expect(justBelow.items[0].action).toBe('no-edge');
    expect(justBelow.items[0].edge).toBe(0.125); // display edge UNclamped here (positive)
    expect(justBelow.recorded).toBe(0);
  });

  it('CY6c: displayEdge = max(0, netEdge) is computed BEFORE the gates — low-confidence items still show the clamped edge', async () => {
    // est 0.52 > yesPrice 0.5 → YES; bestAsk 0.53 within the 0.04 band and
    // < 0.96 → entry 0.53 → netEdge -0.01 → displayEdge 0. Confidence 0.3
    // fails the gate FIRST, but the item still carries edge 0 (not null).
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      minConfidence: 0.65,
      marketFetcher: async () => [mkMarket('0xneg-lowconf', { bestAsk: 0.53 })],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.52, confidence: 0.3, reasoning: 'neg' }),
      resolutionFetcher: async () => null,
    });

    expect(report.items[0].action).toBe('low-confidence');
    expect(report.items[0].edge).toBe(0); // clamped from -0.01, NOT null
    expect(report.items[0].side).toBeNull(); // low-confidence never exposes a side
    expect(report.items[0].sizeUsd).toBeNull();
  });

  it('CY6d: dry-run signals do NOT consume slots — all finalists evaluate even past remainingSlots', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      dryRun: true,
      maxOpenPositions: 1, // remainingSlots=1, but 2 dry-run signals never record
      marketFetcher: async () => [mkMarket('0xd1'), mkMarket('0xd2')],
      newsFetcher: async () => [],
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });

    expect(report.marketsEvaluated).toBe(2);
    expect(report.signalsFound).toBe(2); // dry-run signals COUNT as signals
    expect(report.recorded).toBe(0); // but never write
    expect(report.items.map((i) => i.action)).toEqual(['dry-run-signal', 'dry-run-signal']);
    expect(store.countOpen()).toBe(0);
  });

  it('CY6e: llm-failed items carry the FIXED reasoning string and EXACTLY 10 keys with 5 nulls', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xllm-null')],
      newsFetcher: async () => [],
      llmCalibrator: async () => null,
      resolutionFetcher: async () => null,
    });

    const item = report.items[0];
    expect(Object.keys(item)).toEqual([...ITEM_KEYS]);
    expect(item.action).toBe('llm-failed');
    expect(item.reasoning).toBe('LLM returned null/invalid JSON'); // FIXED, not est.reasoning
    expect(item.estimatedProbability).toBeNull();
    expect(item.confidence).toBeNull();
    expect(item.edge).toBeNull();
    expect(item.side).toBeNull();
    expect(item.sizeUsd).toBeNull();
    expect(report.marketsEvaluated).toBe(1); // evaluated even though it failed
    expect(report.signalsFound).toBe(0);
  });

  // ─── CY7: runtime boundaries & counterexamples ────────────────────────────

  it('CY7a: side = est > yesPrice STRICT — equality picks NO (cross-side boundary)', async () => {
    // est 0.5 === yesPrice 0.5 → NOT YES → NO side. pWin 0.5, entry noPrice
    // 0.5 → netEdge 0; minEdge -1 lets it reach Kelly, which collapses
    // (fullKelly = 0) → no-edge item keeping side 'NO'.
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      minEdge: -1,
      minConfidence: 0,
      marketFetcher: async () => [mkMarket('0xtie')],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.8, reasoning: 'tie' }),
      resolutionFetcher: async () => null,
    });

    expect(report.items[0].side).toBe('NO'); // a >= mutant would say YES
    expect(report.items[0].action).toBe('no-edge');
    expect(report.items[0].sizeUsd).toBe(0);
    expect(report.recorded).toBe(0);
  });

  it('CY7b: NaN probability → NO side, NaN netEdge PASSES the < gate, Kelly guard collapses to 0, displayed edge NaN', async () => {
    // NaN > 0.5 false → NO; pWin NaN → netEdge NaN; NaN < 0.055 false →
    // passes; computeQuarterKellySize(!(NaN > 0 && NaN < 1)) → 0;
    // Math.max(0, NaN) → NaN (display edge is NOT NaN-guarded).
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xnany')],
      newsFetcher: async () => [],
      llmCalibrator: async () => ({ probability: NaN, confidence: 0.8, reasoning: 'nan' }),
      resolutionFetcher: async () => null,
    });

    const item = report.items[0];
    expect(item.action).toBe('no-edge');
    expect(item.side).toBe('NO');
    expect(item.sizeUsd).toBe(0);
    expect(Number.isNaN(item.edge)).toBe(true); // Math.max(0, NaN) = NaN
    expect(Number.isNaN(item.estimatedProbability as number)).toBe(true);
    expect(report.signalsFound).toBe(0);
    expect(report.recorded).toBe(0);
    expect(store.countOpen()).toBe(0);
  });

  it('CY7c: NaN confidence passes the cycle gates but THROWS at store.record — the cycle REJECTS (no try/catch)', async () => {
    // NaN < 0.65 false → confidence gate passes; netEdge 0.06 passes;
    // Kelly 30 > 0; store.record → validateTradeRecord throws on non-finite
    // confidence. The throw escapes runQwenBatchCycle entirely.
    await expect(
      runQwenBatchCycle(store, {
        now: NOW,
        marketFetcher: async () => [mkMarket('0xnan-conf')],
        newsFetcher: async () => [],
        llmCalibrator: async () => ({ probability: 0.56, confidence: NaN, reasoning: 'nan conf' }),
        resolutionFetcher: async () => null,
      }),
    ).rejects.toThrow(/Invalid confidence NaN/);
  });

  it('CY7d: out-of-range confidence (1.5) passes the cycle gates but THROWS at store.record', async () => {
    await expect(
      runQwenBatchCycle(store, {
        now: NOW,
        marketFetcher: async () => [mkMarket('0xoob-conf')],
        newsFetcher: async () => [],
        llmCalibrator: async () => ({ probability: 0.56, confidence: 1.5, reasoning: 'percent-scale bug' }),
        resolutionFetcher: async () => null,
      }),
    ).rejects.toThrow(/Invalid confidence 1\.5/);
    expect(store.countOpen()).toBe(0); // throw precedes the INSERT
  });

  it('CY7e: trade id uses WALL-CLOCK Date.now() + Math.random — NOT cfg.now (asymmetric with createdAt: cfg.now)', async () => {
    const t0 = Date.now();
    const report = await runQwenBatchCycle(store, {
      now: NOW, // 2026-12-12 — the injected clock
      marketFetcher: async () => [mkMarket('0xid')],
      newsFetcher: async () => [],
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });
    const t1 = Date.now();

    expect(report.recorded).toBe(1);
    const row = store.list({ status: 'open' })[0];
    // id shape: qwen-<wallclock-ms>-<1..5 base36 chars>
    expect(row.id).toMatch(/^qwen-\d+-[0-9a-z]{1,5}$/);
    const idMs = Number(row.id.split('-')[1]);
    expect(idMs).toBeGreaterThanOrEqual(t0);
    expect(idMs).toBeLessThanOrEqual(t1);
    expect(idMs).not.toBe(NOW); // the injected clock is NOT used for the id
    expect(row.created_at).toBe(NOW); // but createdAt IS cfg.now
  });

  it('CY7f QUIRK: id collision (frozen clock + constant random) → INSERT OR IGNORE drops the 2nd row while recorded++ overcounts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // (0.5).toString(36) = '0.i' → suffix 'i'

    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xc1'), mkMarket('0xc2')],
      newsFetcher: async () => [],
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });

    // Both markets pass every gate → both "recorded" per the report…
    expect(report.signalsFound).toBe(2);
    expect(report.recorded).toBe(2);
    expect(report.items.map((i) => i.action)).toEqual(['recorded', 'recorded']);
    // …but identical ids (qwen-<NOW>-i) make the 2nd INSERT OR IGNORE a no-op.
    expect(store.countOpen()).toBe(1);
    expect(store.list({ status: 'open' })[0].id).toBe(`qwen-${NOW}-i`);
  });

  // ─── CY8: default calibrator creation ─────────────────────────────────────

  it('CY8a: without opts.llmCalibrator, createQwenCalibrator is created ONCE per cycle with {llmUrl, llmModel, now} and its return value calibrates every market', async () => {
    // Env-hardening: resolveDefaults prefers LLM_QWEN_URL / LLM_PRIMARY_URL /
    // LLM_QWEN_MODEL / LLM_PRIMARY_MODEL over the hard defaults, so a runner
    // exporting any of them would fail the literal assertions below for a
    // reason unrelated to the invariant. Delete them for this test (restored
    // by vi.unstubAllEnvs in afterEach).
    vi.stubEnv('LLM_QWEN_URL', undefined);
    vi.stubEnv('LLM_PRIMARY_URL', undefined);
    vi.stubEnv('LLM_QWEN_MODEL', undefined);
    vi.stubEnv('LLM_PRIMARY_MODEL', undefined);

    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xd1'), mkMarket('0xd2')],
      newsFetcher: async () => [],
      resolutionFetcher: async () => null,
      // NO llmCalibrator → default path
    });

    expect(createQwenCalibratorMock).toHaveBeenCalledTimes(1); // once per CYCLE, not per market
    expect(createQwenCalibratorMock).toHaveBeenCalledWith({
      llmUrl: 'http://127.0.0.1:8088/v1', // DEFAULT_LLM_URL
      llmModel: 'Qwen4-35B-A3B', // DEFAULT_LLM_MODEL
      now: NOW,
    });
    // The mock calibrator's verdict (0.56/0.8) recorded both markets.
    expect(report.marketsEvaluated).toBe(2);
    expect(report.recorded).toBe(2);
    expect(report.items[0].reasoning).toBe('mock-default-cal');
  });

  it('CY8b: with opts.llmCalibrator injected, createQwenCalibrator is NEVER created', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xinj')],
      newsFetcher: async () => [],
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });

    expect(createQwenCalibratorMock).not.toHaveBeenCalled();
    expect(report.recorded).toBe(1);
  });

  // ─── CY9: recorded-row wiring ─────────────────────────────────────────────

  it('CY9: recorded row wires theme=inferMarketTheme(question, description), strategy/source/createdAt/confidence/estProb/thesis verbatim', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      strategy: 'custom-strat',
      source: 'custom-src',
      marketFetcher: async () => [
        mkMarket('0xwire', {
          yesPrice: 0.7,
          noPrice: 0.3,
          // DIVERGENT-theme fixture (reviewer MEDIUM-1): question maps to
          // 'central-banks' (\bfed\b), description maps to 'btc' (bitcoin).
          // A mutant swapping the production call to
          // inferMarketTheme(description, question) would yield 'btc' and
          // FAIL the assertions below — the order lock is a real
          // discriminator, not a same-value coincidence.
          question: 'Will the Fed cut rates in March?',
          description: 'Resolves Yes if Bitcoin closes above $100k.',
        }),
      ],
      newsFetcher: async () => [],
      // est 0.5 → NO side (0.5 > 0.7 false), pWin 0.5, entry 0.3 →
      // netEdge 0.2 ≥ 0.055; Kelly raw ≈ 71.4 clamped to maxTradeUsd 50.
      llmCalibrator: async () => ({ probability: 0.5, confidence: 0.75, reasoning: 'overpriced YES' }),
      resolutionFetcher: async () => null,
    });

    expect(report.recorded).toBe(1);
    const row = store.list({ status: 'open' })[0];
    expect(row.market_id).toBe('0xwire');
    expect(row.side).toBe('NO');
    expect(row.entry_price).toBeCloseTo(0.3);
    expect(row.size_usd).toBe(50);
    expect(row.strategy).toBe('custom-strat');
    expect(row.source).toBe('custom-src');
    expect(row.confidence).toBe(0.75);
    expect(row.est_prob).toBe(0.5);
    expect(row.thesis).toBe('overpriced YES');
    expect(row.created_at).toBe(NOW);
    // theme wiring: inferMarketTheme(question, description) — 'central-banks'
    // via the question-title branch (\bfed\b). Locks the ARGUMENT ORDER
    // (question first): swapped args would read the description's 'Bitcoin'
    // first and produce 'btc'.
    expect(row.theme).toBe(inferMarketTheme('Will the Fed cut rates in March?', 'Resolves Yes if Bitcoin closes above $100k.'));
    expect(row.theme).toBe('central-banks');
  });

  // ─── CY10: report shape ───────────────────────────────────────────────────

  it('CY10a: a FULL cycle report carries EXACTLY the 11 keys in fixed order; items carry EXACTLY 10 keys in fixed order', async () => {
    const report = await runQwenBatchCycle(store, {
      now: NOW,
      marketFetcher: async () => [mkMarket('0xshape')],
      newsFetcher: async () => [],
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });

    expect(Object.keys(report)).toEqual([...REPORT_KEYS]);
    expect(report.items).toHaveLength(1);
    expect(Object.keys(report.items[0])).toEqual([...ITEM_KEYS]);
  });

  it('CY10b: timestamp = new Date(cfg.now).toISOString() — now=0 renders 1970-01-01 (no guard)', async () => {
    const report = await runQwenBatchCycle(store, {
      now: 0,
      marketFetcher: async () => [mkMarket('0sepoch')],
      newsFetcher: async () => [],
      llmCalibrator: async () => RECORDING_VERDICT,
      resolutionFetcher: async () => null,
    });

    expect(report.timestamp).toBe('1970-01-01T00:00:00.000Z');
    expect(report.recorded).toBe(1);
    expect(store.list({ status: 'open' })[0].created_at).toBe(0); // createdAt echoes cfg.now=0
  });

  // ─── CY11: purity & determinism ───────────────────────────────────────────

  it('CY11a: the cycle itself NEVER writes to fetched market objects (frozen market + enableNews=false records cleanly)', async () => {
    // A deep-frozen market would throw on ANY assignment inside the cycle
    // (ES modules are strict). News enrichment is disabled so the only
    // possible writer — enrichMarketsWithNews — stays out.
    const frozen = Object.freeze(
      mkMarket('0xfrozen', { yesPrice: 0.3, noPrice: 0.7 }),
    ) as GammaBinaryMarket;

    const report = await runQwenBatchCycle(store, {
      now: NOW,
      enableNews: false,
      marketFetcher: async () => [frozen],
      llmCalibrator: async () => ({ probability: 0.55, confidence: 0.8, reasoning: 'edge' }),
      resolutionFetcher: async () => null,
    });

    expect(report.recorded).toBe(1);
    expect(frozen.headlines).toBeUndefined(); // untouched
  });

  it('CY11b: two identical cycles on identical stores produce byte-identical reports (the wall-clock id lives only in the DB row)', async () => {
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cycle-inv2-'));
    const store2 = new SqlitePaperStore(path.join(tmp2, 'paper-trades.db'));
    try {
      const opts = {
        now: NOW,
        marketFetcher: async () => [mkMarket('0xdet')],
        newsFetcher: async () => [],
        llmCalibrator: async () => RECORDING_VERDICT,
        resolutionFetcher: async () => null,
      };
      const r1 = await runQwenBatchCycle(store, opts);
      const r2 = await runQwenBatchCycle(store2, opts);

      expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
      // The nondeterministic trade id never surfaces in the report…
      const id1 = store.list({ status: 'open' })[0].id;
      const id2 = store2.list({ status: 'open' })[0].id;
      expect(id1).toMatch(/^qwen-\d+-[0-9a-z]{1,5}$/);
      expect(id2).toMatch(/^qwen-\d+-[0-9a-z]{1,5}$/);
    } finally {
      store2.close();
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  });

  // ─── CY12: export contract ────────────────────────────────────────────────

  it('CY12: module exports EXACTLY [runQwenBatchCycle] (no default); barrel re-export is REFERENCE-IDENTICAL', async () => {
    expect(Object.keys(cycleModule)).toEqual(['runQwenBatchCycle']);
    expect((cycleModule as Record<string, unknown>)['default']).toBeUndefined();
    expect(barrel.runQwenBatchCycle).toBe(cycleModule.runQwenBatchCycle);
  });
});