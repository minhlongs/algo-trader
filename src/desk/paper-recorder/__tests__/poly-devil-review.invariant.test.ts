/**
 * poly-devil-review.invariant.test.ts — Invariant & Property Tests
 * for the PolyKit Desk 4 Devil-Advocate reviewer (evidence builder, verdict
 * parser, arm assignment, and deterministic-first orchestration).
 *
 * EVERGREEN-INVARIANT-POLY-DEVIL-REVIEW: hunt implicit invariants & boundary
 * counterexamples (NaN / ±Infinity, 0/1 bounds, cross-side winProb leakage,
 * nested-JSON hijack, malformed news) and lock them as deterministic
 * regression guards.
 *
 * These tests LOCK existing (correct) behavior; the single production change
 * made alongside this file is the `buildDevilEvidence` entryPx fall-through
 * (I9), which aligns the evidence builder with the EVERGREEN-INVARIANT
 * non-finite sanitization already established in
 * `poly-devil-deterministic-gate.ts`.
 *
 * Locks down (code loci in poly-devil-review.ts):
 *  I1  clampProb non-finite fallback sanitization: NaN/±Infinity -> 0.5
 *  I2  clampProb bounds: adjPYes always inside [0.01, 0.99]
 *  I3  clampProb rounds to 4 decimals
 *  I4  assignDevilArm determinism: same marketId -> same arm (nowMs ignored)
 *  I5  assignDevilArm case/whitespace normalization
 *  I6  assignDevilArm empty/whitespace-only id -> 'inline' (sha256('')[0]&1===1)
 *  I7  assignDevilArm produces BOTH arms across a sample (no constant degeneration)
 *  I8  buildDevilEvidence cross-side winProb: YES=cleanPrior, NO=1-cleanPrior
 *  I9  buildDevilEvidence entryPx falls through non-finite values (NaN effCost -> vwap)
 *  I10 buildDevilEvidence entry boundary: 0 / 1 / negative / >1 -> entry-price-unavailable
 *  I11 buildDevilEvidence news truncated to 4, title whitespace-collapsed + sliced, source sliced
 *  I12 buildDevilEvidence final evidence capped at 2000 chars
 *  I13 buildDevilEvidence UMA flags sliced to 4, empty -> 'none'
 *  I14 parseDevilVerdict verdict case/whitespace normalization
 *  I15 parseDevilVerdict adjPYes coercion (numeric string, boolean/null/''/missing, NaN string, array)
 *  I16 parseDevilVerdict reason normalization (escaped \n, number/whitespace/missing, 220 cap)
 *  I17 parseDevilVerdict fenced JSON takes precedence over flat candidates
 *  I18 parseDevilVerdict last valid flat candidate wins (documents the hijack vector)
 *  I19 parseDevilVerdict nested-JSON false-negative -> ERROR (gate-first path mitigates in live flow)
 *  I20 parseDevilVerdict no valid verdict -> ERROR with sanitized fallback prior
 *  I21 runDevilReview hardVeto -> 0 LLM calls on the subagent arm
 *  I22 runDevilReview inline arm without a deterministic gate -> default CAUTION, 0 LLM calls
 *  I23 runDevilReview subagent arm with unparseable LLM text -> ERROR + sanitized prior, 1 LLM call
 *
 * Known fragility (NOT locked, documented per Evidence Contract): `buildDevilEvidence`
 * throws a TypeError on a news item whose `title`/`source` is null/undefined. The
 * `Array<{ title: string; source: string }>` signature guarantees well-formed input,
 * so this is a type-contract violation rather than a runtime path; left unfixed to keep
 * the wave surgical.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MarketInspectionReport } from '../poly-desk-inspector';
import type { VwapSideSummary, MarketTapeSummary, UmaResolutionScan } from '../poly-desk-inspector-types';
import {
  assignDevilArm,
  buildDevilEvidence,
  parseDevilVerdict,
  runDevilReview,
} from '../poly-devil-review';

// --- Helpers ---

function makeVwapSide(overrides: Partial<VwapSideSummary> = {}): VwapSideSummary {
  return {
    bestBid: 0.4,
    bestAsk: 0.42,
    spread: 0.02,
    vwapPrice: 0.42,
    filledUsd: 0,
    filledShares: 0,
    unfilledUsd: 0,
    sufficientDepth: true,
    depthWithin4cUsd: 1200,
    bidDepthWithin4cUsd: 900,
    obi4c: 0.14,
    microPrice: 0.415,
    microLeadBps: 50,
    executionRegime: 'TAKER_OK',
    slippageBps: 0,
    takerFeeRate: 0,
    effectiveCostWithFee: 0.42,
    minRequiredWinProb: 0.45,
    ...overrides,
  };
}

function makeUmaScan(overrides: Partial<UmaResolutionScan> = {}): UmaResolutionScan {
  return { riskLevel: 'LOW', flags: [], theme: 'macro', ...overrides } as UmaResolutionScan;
}

function makeTape(overrides: Partial<MarketTapeSummary> = {}): MarketTapeSummary {
  return {
    tradeCount: 10,
    yesAggressiveUsd: 300,
    noAggressiveUsd: 100,
    tapeImbalance: 0.5,
    whalePrints500Count: 0,
    largestPrintUsd: 200,
    dominantSide: 'YES',
    lastTradeAgeSec: 30,
    ...overrides,
  };
}

function makeReport(overrides: Partial<MarketInspectionReport> = {}): MarketInspectionReport {
  return {
    conditionId: '0xabc123',
    question: 'Will Test Event X happen before deadline?',
    description: 'Resolution rules.',
    endDateIso: '2026-12-31T23:59:59Z',
    hoursToExpiry: 48,
    velocityDays: 2,
    category: 'macro',
    theme: 'macro',
    targetSizeUsd: 25,
    yes: makeVwapSide(),
    no: makeVwapSide({ bestBid: 0.58, bestAsk: 0.6, vwapPrice: 0.6, effectiveCostWithFee: 0.6 }),
    uma: makeUmaScan(),
    tape: makeTape(),
    ...overrides,
  } as MarketInspectionReport;
}

const calibLine = (evidence: string): string =>
  evidence.split('\n').find((l) => l.startsWith('Calibration')) ?? '<missing>';

// ===========================================================================
// I1–I3: clampProb sanitization (exercised through parseDevilVerdict's
// fallback prior and buildDevilEvidence's cleanPrior)
// ===========================================================================
describe('I1–I3 — clampProb sanitization via parseDevilVerdict fallback', () => {
  it('I1 — non-finite fallback prior (NaN/±Infinity) sanitizes adjPYes to 0.5 on the ERROR path', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const r = parseDevilVerdict('not json at all', bad);
      expect(r.verdict).toBe('ERROR');
      expect(r.adjPYes).toBe(0.5);
    }
  });

  it('I2 — adjPYes is clamped into [0.01, 0.99] regardless of model output', () => {
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":1.5,"reason":"x"}', 0.6).adjPYes).toBe(0.99);
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":-0.5,"reason":"x"}', 0.6).adjPYes).toBe(0.01);
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":999,"reason":"x"}', 0.6).adjPYes).toBe(0.99);
  });

  it('I3 — adjPYes is rounded to 4 decimals', () => {
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":0.123456789,"reason":"x"}', 0.6).adjPYes).toBe(0.1235);
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":0.5,"reason":"x"}', 0.6).adjPYes).toBe(0.5);
  });
});

// ===========================================================================
// I4–I7: assignDevilArm determinism & normalization
// ===========================================================================
describe('I4–I7 — assignDevilArm determinism', () => {
  it('I4 — same marketId always maps to the same arm; nowMs is ignored', () => {
    const a = assignDevilArm('0xstable-market', 1_000);
    expect(assignDevilArm('0xstable-market', 999_999_999_999)).toBe(a);
    expect(assignDevilArm('0xstable-market')).toBe(a);
  });

  it('I5 — case and surrounding whitespace are normalized before hashing', () => {
    const canonical = assignDevilArm('0xstable-market');
    expect(assignDevilArm('  0xSTABLE-MARKET  ')).toBe(canonical);
    expect(assignDevilArm('0xstable-market')).toBe(canonical);
  });

  it("I6 — empty / whitespace-only marketId hashes to the 'inline' arm (sha256('')[0] & 1 === 1)", () => {
    expect(assignDevilArm('')).toBe('inline');
    expect(assignDevilArm('   ')).toBe('inline');
    expect(assignDevilArm('\t\n')).toBe('inline');
  });

  it('I7 — a sample of distinct ids produces BOTH arms (no constant degeneration)', () => {
    const arms = Array.from({ length: 200 }, (_, i) => assignDevilArm(`0xmkt-${i}`));
    const subagent = arms.filter((a) => a === 'subagent').length;
    expect(subagent).toBeGreaterThan(0);
    expect(subagent).toBeLessThan(200);
  });
});

// ===========================================================================
// I8–I13: buildDevilEvidence invariants
// ===========================================================================
describe('I8 — cross-side winProb (YES=cleanPrior, NO=1-cleanPrior)', () => {
  it('NO side with a high YES prior yields a negative edge -> SKIP_NEGATIVE_EDGE', () => {
    // priorPYes=0.7 -> winProb_NO = 0.3; NO entry=0.6 -> edge = 0.3 - 0.6 = -0.3
    const ev = buildDevilEvidence(makeReport(), [], 'NO', 0.7);
    expect(calibLine(ev)).toContain('SKIP_NEGATIVE_EDGE');
  });

  it('YES side with the same prior yields a positive edge -> ALLOW', () => {
    // priorPYes=0.7 -> winProb_YES = 0.7; YES entry=0.42 -> edge = 0.7 - 0.42 = +0.28
    const ev = buildDevilEvidence(makeReport(), [], 'YES', 0.7);
    expect(calibLine(ev)).toContain('ALLOW');
  });
});

describe('I9 — entryPx falls through non-finite values (aligns evidence with the deterministic gate)', () => {
  it('NaN effectiveCostWithFee falls through to vwapPrice instead of rendering entry-price-unavailable', () => {
    const report = makeReport({
      yes: makeVwapSide({ effectiveCostWithFee: NaN, vwapPrice: 0.42, bestAsk: 0.42 }),
    });
    const ev = buildDevilEvidence(report, [], 'YES', 0.58);
    // 0.42 is a valid MID_RANGE entry with priorPYes=0.58 -> positive edge -> ALLOW (not "unavailable")
    expect(calibLine(ev)).not.toContain('entry-price-unavailable');
    expect(calibLine(ev)).toContain('ALLOW');
  });

  it('Infinity effectiveCostWithFee falls through to the next finite price', () => {
    const report = makeReport({
      yes: makeVwapSide({ effectiveCostWithFee: Infinity, vwapPrice: 0.5, bestAsk: 0.5 }),
    });
    const ev = buildDevilEvidence(report, [], 'YES', 0.58);
    expect(calibLine(ev)).not.toContain('entry-price-unavailable');
  });

  it('all-non-finite prices (NaN/Infinity/null) -> entry-price-unavailable', () => {
    const report = makeReport({
      yes: makeVwapSide({ effectiveCostWithFee: NaN, vwapPrice: null, bestAsk: Infinity }),
    });
    const ev = buildDevilEvidence(report, [], 'YES', 0.58);
    expect(calibLine(ev)).toContain('entry-price-unavailable');
  });
});

describe('I10 — entry price boundary (0 / 1 / negative / >1 -> unavailable)', () => {
  it.each([0, 1, -0.5, 1.001])('entryPx=%p renders entry-price-unavailable', (px) => {
    const report = makeReport({ yes: makeVwapSide({ effectiveCostWithFee: px }) });
    const ev = buildDevilEvidence(report, [], 'YES', 0.58);
    expect(calibLine(ev)).toContain('entry-price-unavailable');
  });

  it('a finite price strictly inside (0,1) still computes a calibration line', () => {
    const report = makeReport({ yes: makeVwapSide({ effectiveCostWithFee: 0.999 }) });
    const ev = buildDevilEvidence(report, [], 'YES', 0.58);
    expect(calibLine(ev)).not.toContain('entry-price-unavailable');
  });
});

describe('I11–I13 — buildDevilEvidence truncation & normalization', () => {
  it('I11 — news is truncated to 4 items with whitespace-collapsed titles and sliced sources', () => {
    const news = Array.from({ length: 6 }, (_, i) => ({
      title: `  News   item ${i}  with   spaces `,
      source: 'A very long source name here',
    }));
    const ev = buildDevilEvidence(makeReport(), news, 'YES', 0.58);
    const headlines = ev.split('News:\n')[1].split('\n');
    expect(headlines).toHaveLength(4);
    expect(headlines[0]).toBe('1. [A very long source name ]  News item 0 with spaces ');
  });

  it('I12 — final evidence is capped at 2000 chars even with oversized inputs', () => {
    const hugeNews = Array.from({ length: 50 }, (_, i) => ({
      title: 'x'.repeat(200),
      source: 'y'.repeat(50),
    }));
    const report = makeReport({ question: 'q'.repeat(500) });
    expect(buildDevilEvidence(report, hugeNews, 'YES', 0.58).length).toBeLessThanOrEqual(2000);
  });

  it('I13 — UMA flags are sliced to 4 codes; an empty flag list renders "none"', () => {
    const flags = ['A', 'B', 'C', 'D', 'E'].map((code) => ({ code, detail: '' }));
    const ev = buildDevilEvidence(makeReport({ uma: makeUmaScan({ riskLevel: 'MEDIUM', flags }) }), [], 'YES', 0.58);
    expect(ev.split('\n').find((l) => l.startsWith('UMA'))).toContain('flags=A,B,C,D');

    const noFlags = buildDevilEvidence(makeReport({ uma: makeUmaScan({ flags: [] }) }), [], 'YES', 0.58);
    expect(noFlags.split('\n').find((l) => l.startsWith('UMA'))).toContain('flags=none');
  });
});

// ===========================================================================
// I14–I20: parseDevilVerdict invariants
// ===========================================================================
describe('I14 — verdict case/whitespace normalization', () => {
  it.each([
    ['proceed', 'PROCEED'],
    ['  KILL  ', 'KILL'],
    ['Caution', 'CAUTION'],
    ['Proceed', 'PROCEED'],
  ])('verdict %p normalizes to %s', (raw, expected) => {
    const r = parseDevilVerdict(`{"verdict":"${raw}","adjPYes":0.5,"reason":"x"}`, 0.6);
    expect(r.verdict).toBe(expected);
  });

  it('a non-string verdict (number/boolean/object) is rejected -> ERROR', () => {
    expect(parseDevilVerdict('{"verdict":42,"adjPYes":0.5,"reason":"x"}', 0.6).verdict).toBe('ERROR');
    expect(parseDevilVerdict('{"verdict":true,"adjPYes":0.5,"reason":"x"}', 0.6).verdict).toBe('ERROR');
  });
});

describe('I15 — adjPYes coercion', () => {
  it('numeric string coerces to a number', () => {
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":"0.7","reason":"x"}', 0.6).adjPYes).toBe(0.7);
  });

  it.each([
    ['boolean', 'true'],
    ['null', 'null'],
    ['empty string', '""'],
    ['missing', undefined],
  ])('%s adjPYes falls back to the sanitized prior (0.6)', (_label, rawVal) => {
    const json =
      rawVal === undefined
        ? '{"verdict":"PROCEED","reason":"x"}'
        : `{"verdict":"PROCEED","adjPYes":${rawVal},"reason":"x"}`;
    expect(parseDevilVerdict(json, 0.6).adjPYes).toBe(0.6);
  });

  it('a NaN-producing string falls back to the prior', () => {
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":"abc","reason":"x"}', 0.6).adjPYes).toBe(0.6);
  });

  it('a single-element array coerces to its element (Number([0.5]) === 0.5)', () => {
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":[0.5],"reason":"x"}', 0.6).adjPYes).toBe(0.5);
  });
});

describe('I16 — reason normalization', () => {
  it('escaped \\n collapses to a space', () => {
    const r = parseDevilVerdict('{"verdict":"PROCEED","adjPYes":0.5,"reason":"line1\\nline2"}', 0.6);
    expect(r.reason).toBe('line1 line2');
  });

  it('a raw newline makes the JSON invalid -> ERROR', () => {
    // A literal control character inside a JSON string is invalid; JSON.parse throws.
    expect(parseDevilVerdict('{"verdict":"PROCEED","adjPYes":0.5,"reason":"line1\nline2"}', 0.6).verdict).toBe(
      'ERROR',
    );
  });

  it.each([
    ['number', '42'],
    ['whitespace-only', '"   "'],
    ['missing', undefined],
  ])('%s reason normalizes to "no-reason"', (_label, rawVal) => {
    const json =
      rawVal === undefined ? '{"verdict":"PROCEED","adjPYes":0.5}' : `{"verdict":"PROCEED","adjPYes":0.5,"reason":${rawVal}}`;
    expect(parseDevilVerdict(json, 0.6).reason).toBe('no-reason');
  });

  it('reason is capped at 220 chars', () => {
    const r = parseDevilVerdict(`{"verdict":"PROCEED","adjPYes":0.5,"reason":"${'x'.repeat(300)}"}`, 0.6);
    expect(r.reason).toHaveLength(220);
  });
});

describe('I17 — fenced JSON takes precedence over flat candidates', () => {
  it('a fenced verdict wins even when a conflicting flat object follows', () => {
    const raw =
      '```json\n{"verdict":"KILL","adjPYes":0.1,"reason":"fenced"}\n``` and {"verdict":"PROCEED","adjPYes":0.9,"reason":"flat"}';
    const r = parseDevilVerdict(raw, 0.6);
    expect(r.verdict).toBe('KILL');
    expect(r.adjPYes).toBe(0.1);
  });
});

describe('I18 — last valid flat candidate wins (documents the hijack vector)', () => {
  it('a trailing verdict object overrides an earlier one', () => {
    const raw =
      'preamble {"verdict":"KILL","adjPYes":0.1,"reason":"bad"} then {"verdict":"PROCEED","adjPYes":0.9,"reason":"good"}';
    expect(parseDevilVerdict(raw, 0.6).verdict).toBe('PROCEED');
  });

  it('a trailing KILL overrides an earlier PROCEED', () => {
    const raw = '{"verdict":"PROCEED","adjPYes":0.9,"reason":"good"} then {"verdict":"KILL","adjPYes":0.1,"reason":"bad"}';
    expect(parseDevilVerdict(raw, 0.6).verdict).toBe('KILL');
  });
});

describe('I19 — nested-JSON false-negative (gate-first path mitigates in the live flow)', () => {
  it('a realistic reply with a nested factors object parses to ERROR (flat regex cannot span inner braces)', () => {
    const raw = 'Verdict: {"verdict":"CAUTION","adjPYes":0.42,"reason":"thin book","factors":{"obi":-0.4}}';
    const r = parseDevilVerdict(raw, 0.6);
    // The flat regex extracts only the innermost brace-free fragment; the valid CAUTION is lost.
    // In the live path the deterministic gate runs BEFORE the LLM, so a hijacked/unparseable
    // verdict cannot override a quantitative veto — this characterizes the parser limitation.
    expect(r.verdict).toBe('ERROR');
    expect(r.adjPYes).toBe(0.6);
  });

  it('an array-of-factors reply (no inner braces) still parses correctly', () => {
    const raw = '{"verdict":"CAUTION","adjPYes":0.5,"reason":"x","flags":["a","b"]}';
    expect(parseDevilVerdict(raw, 0.6).verdict).toBe('CAUTION');
  });
});

describe('I20 — no valid verdict -> ERROR with sanitized fallback prior', () => {
  it.each(['', 'not json', '{}', '{"nope":1}'])('raw=%p -> ERROR', (raw) => {
    const r = parseDevilVerdict(raw, 0.55);
    expect(r.verdict).toBe('ERROR');
    expect(r.adjPYes).toBe(0.55);
  });
});

// ===========================================================================
// I21–I23: runDevilReview deterministic-first orchestration
// (complements — does not duplicate — poly-devil-review.test.ts)
// ===========================================================================
describe('I21–I23 — runDevilReview deterministic-first orchestration', () => {
  let tmpDir: string;
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-devil-inv-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('I21 — a deterministic hard veto (UMA HIGH) makes 0 LLM calls on the subagent arm', async () => {
    const dbPath = path.join(tmpDir, 'veto.db');
    let fetchCalls = 0;
    const umaReport = makeReport({
      uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'SUBJECTIVE_WORDING', detail: 'ambiguous' }] }),
    });
    const res = await runDevilReview({
      dbPath,
      marketId: '0xuma-veto',
      side: 'YES',
      priorProbYes: 0.6,
      sizeUsd: 25,
      forceArm: 'subagent',
      nowMs: now,
      inspectFn: async () => umaReport,
      newsFn: async () => [],
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('hard veto must not call the LLM');
      }) as typeof fetch,
    });
    expect(res.row.verdict).toBe('KILL');
    expect(res.row.reason).toContain('UMA HIGH');
    expect(fetchCalls).toBe(0);
  });

  it('I22 — the inline arm without a deterministic gate returns the default CAUTION with 0 LLM calls', async () => {
    const dbPath = path.join(tmpDir, 'inline.db');
    let fetchCalls = 0;
    // A clean mid-range book with no veto and no opposing OBI/tape -> gate returns null.
    const cleanReport = makeReport({
      yes: makeVwapSide({ bestBid: 0.48, effectiveCostWithFee: 0.5, vwapPrice: 0.5, bestAsk: 0.5, obi4c: 0.1 }),
      tape: makeTape({ dominantSide: 'YES', tapeImbalance: 0.2 }),
    });
    const res = await runDevilReview({
      dbPath,
      marketId: '0xinline-clean',
      side: 'YES',
      priorProbYes: 0.55,
      sizeUsd: 25,
      forceArm: 'inline',
      nowMs: now,
      inspectFn: async () => cleanReport,
      newsFn: async () => [],
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('inline arm must not call fetch');
      }) as typeof fetch,
    });
    expect(res.row.arm).toBe('inline');
    expect(res.row.verdict).toBe('CAUTION');
    expect(res.row.reason).toContain('inline-arm: no deterministic veto');
    expect(fetchCalls).toBe(0);
  });

  it('I23 — the subagent arm with unparseable LLM text returns ERROR + sanitized prior after 1 LLM call', async () => {
    const dbPath = path.join(tmpDir, 'sub-err.db');
    let fetchCalls = 0;
    const cleanReport = makeReport({
      yes: makeVwapSide({ bestBid: 0.48, effectiveCostWithFee: 0.5, vwapPrice: 0.5, bestAsk: 0.5, obi4c: 0.1 }),
      tape: makeTape({ dominantSide: 'YES', tapeImbalance: 0.2 }),
    });
    const res = await runDevilReview({
      dbPath,
      marketId: '0xsub-err',
      side: 'YES',
      priorProbYes: 0.62,
      sizeUsd: 25,
      forceArm: 'subagent',
      nowMs: now,
      inspectFn: async () => cleanReport,
      newsFn: async () => [],
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'I cannot decide.' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    expect(res.row.arm).toBe('subagent');
    expect(res.row.verdict).toBe('ERROR');
    expect(res.row.adj_p_yes).toBe(0.62);
    expect(fetchCalls).toBe(1);
  });
});