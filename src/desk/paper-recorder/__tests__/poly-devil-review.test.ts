import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import type { MarketInspectionReport } from '../poly-desk-inspector';
import { computeDevilAbReport } from '../poly-devil-ab-report';
import {
  DEVIL_SYSTEM_PROMPT,
  assignDevilArm,
  buildDevilEvidence,
  ensureDevilTable,
  parseDevilVerdict,
  runDevilReview,
} from '../poly-devil-review';
import { resolveDevilModelEndpoint } from '../poly-devil-deterministic-gate';
import { SqlitePaperStore } from '../sqlite-paper-store';

const requireCjs = createRequire(import.meta.url);
const GUARD_PATH = path.resolve(__dirname, '../../../../scripts/polykit-metal/hooks/poly-risk-guard.cjs');

function makeReport(conditionId: string): MarketInspectionReport {
  const s = {
    bestBid: 0.4, bestAsk: 0.42, spread: 0.02, vwapPrice: 0.42, filledUsd: 25, filledShares: 59.5,
    unfilledUsd: 0, sufficientDepth: true, depthWithin4cUsd: 1200, bidDepthWithin4cUsd: 900,
    obi4c: 0.14, microPrice: 0.415, microLeadBps: 50, executionRegime: 'TIGHT' as const,
    slippageBps: 0, takerFeeRate: 0, effectiveCostWithFee: 0.42, minRequiredWinProb: 0.45,
  };
  return {
    conditionId,
    question: 'Will Test Event X happen before deadline?',
    description: 'Resolution rules.',
    endDateIso: '2026-12-31T23:59:59Z',
    hoursToExpiry: 48,
    velocityDays: 2,
    category: 'macro',
    theme: 'macro',
    targetSizeUsd: 25,
    yes: s,
    no: { ...s, bestBid: 0.58, bestAsk: 0.6, vwapPrice: 0.6, microPrice: 0.585, effectiveCostWithFee: 0.6 },
    uma: { riskLevel: 'LOW', flags: [], theme: 'macro' },
    tape: {
      tradeCount: 10, yesAggressiveUsd: 300, noAggressiveUsd: 100, tapeImbalance: 0.5,
      whalePrints500Count: 0, largestPrintUsd: 200, dominantSide: 'YES', lastTradeAgeSec: 30,
    },
  } as MarketInspectionReport;
}

describe('poly-devil independent reviewer, A/B telemetry, and risk guard', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-devil-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('assigns deterministic 50/50 arms, bounds prompt & evidence, and parses verdicts safely', () => {
    expect(DEVIL_SYSTEM_PROMPT.length).toBeLessThanOrEqual(700);
    const armA = assignDevilArm('0xdeadbeef1234');
    expect(assignDevilArm('0xdeadbeef1234')).toBe(armA);

    const arms = Array.from({ length: 40 }, (_, i) => assignDevilArm(`0xmkt-${i}`));
    expect(arms.filter((a) => a === 'subagent').length).toBeGreaterThan(5);
    expect(arms.filter((a) => a === 'inline').length).toBeGreaterThan(5);

    const longNews = Array.from({ length: 6 }, (_, i) => ({ title: `Long ${i} ${'x'.repeat(200)}`, source: 'Reuters' }));
    expect(buildDevilEvidence(makeReport('0xabc'), longNews, 'YES', 0.58).length).toBeLessThanOrEqual(2000);

    expect(parseDevilVerdict('```json\n{"verdict":"CAUTION","adjPYes":1.5,"reason":"thin book"}\n```', 0.6)).toEqual({
      verdict: 'CAUTION', adjPYes: 0.99, reason: 'thin book',
    });
    expect(parseDevilVerdict('Note {meta} {"verdict":"PROCEED","adjPYes":null,"reason":"ok"}', 0.6)).toEqual({
      verdict: 'PROCEED', adjPYes: 0.6, reason: 'ok',
    });
    expect(parseDevilVerdict('not json', 0.6).verdict).toBe('ERROR');
  });

  it('runs subagent and inline arms cleanly and computes clean A/B telemetry', async () => {
    const dbPath = path.join(tmpDir, 'paper.db');
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    let fetchCalls = 0;

    const inlineRes = await runDevilReview({
      dbPath, marketId: '0xinline', side: 'YES', priorProbYes: 0.56, forceArm: 'inline', nowMs: now - 10_000,
      inspectFn: async (id) => makeReport(id), newsFn: async () => [{ title: 'Neutral news', source: 'AP' }],
      fetchImpl: (async () => { fetchCalls += 1; throw new Error('inline must not call fetch'); }) as typeof fetch,
    });
    expect(inlineRes.row.arm).toBe('inline');
    expect(inlineRes.row.verdict).toBe('CAUTION');
    expect(fetchCalls).toBe(0);

    const subRes = await runDevilReview({
      dbPath, marketId: '0xsub', side: 'YES', priorProbYes: 0.62, forceArm: 'subagent', nowMs: now - 9_000,
      inspectFn: async (id) => makeReport(id), newsFn: async () => [{ title: 'Delay rumored', source: 'Bloomberg' }],
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({ content: [{ type: 'text', text: '{"verdict":"CAUTION","adjPYes":0.52,"reason":"Delay risk"}' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    expect(subRes.row.arm).toBe('subagent');
    expect(subRes.row.verdict).toBe('CAUTION');
    expect(subRes.row.adj_p_yes).toBeCloseTo(0.52, 4);
    expect(fetchCalls).toBe(1);

    await runDevilReview({
      dbPath, marketId: '0xprobe', side: 'NO', isProbe: true, forceArm: 'subagent', nowMs: now - 8_000,
      inspectFn: async (id) => makeReport(id), newsFn: async () => [],
      fetchImpl: (async () => new Response('err', { status: 500 })) as typeof fetch,
    });

    const store = new SqlitePaperStore(dbPath);
    store.record({
      id: 'tr-1', marketId: '0xsub', side: 'YES', sizeUsd: 20, entryPrice: 0.42, estProb: 0.52,
      strategy: 'momentum', source: 'qwen', confidence: 0.8, mode: 'active', createdAt: now - 5_000,
    });
    store.markResolved('tr-1', {
      outcome: 'YES',
      pnl: 27.6,
      exitPrice: 1.0,
      resolutionSource: 'gamma',
      resolvedAt: now - 1_000,
    });
    store.close();

    const report = computeDevilAbReport(dbPath);
    expect(report.subagent.reviews).toBe(1);
    expect(report.subagent.caution).toBe(1);
    expect(report.subagent.linkedTrades).toBe(1);
    expect(report.subagent.wins).toBe(1);
    expect(report.subagent.closedBrier).toBeCloseTo((0.52 - 1) ** 2, 4);
    expect(report.inline.reviews).toBe(1);
    expect(report.inline.error).toBe(0);
  });

  it('enforces P3_DEVIL_REVIEW_REQUIRED and P3_DEVIL_KILL on active entries while sparing shadow mode', () => {
    const { evaluateToolCall } = requireCjs(GUARD_PATH);
    const dbPath = path.join(tmpDir, 'guard.db');
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    new SqlitePaperStore(dbPath).close();
    const db = new DatabaseSync(dbPath);
    ensureDevilTable(db);

    const addCmd =
      'poly-ledger add --mode active --market 0xmkt1 --side YES --size 15 --price 0.45 --prob 0.60 --confidence 0.80 --strategy momentum --theme macro --fee 0 --slippage-bps 5 --source qwen --thesis "Macro catalyst verified cleanly"';
    expect(evaluateToolCall({ tool_name: 'Bash', tool_input: { command: addCmd } }, { dbPath, now, requireDevilReview: true })).toMatchObject({
      blocked: true, code: 'P3_DEVIL_REVIEW_REQUIRED',
    });
    expect(
      evaluateToolCall({ tool_name: 'Bash', tool_input: { command: addCmd.replace('--mode active', '--mode shadow') } }, { dbPath, now, requireDevilReview: true }),
    ).toEqual({ blocked: false });

    const ins = db.prepare(
      'INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    ins.run('d-kill', '0xmkt1', 'Q', 'YES', 'subagent', 'KILL', 0.25, 'UMA high ambiguity', 0, 400, now - 60_000);
    expect(evaluateToolCall({ tool_name: 'Bash', tool_input: { command: addCmd } }, { dbPath, now, requireDevilReview: true })).toMatchObject({
      blocked: true, code: 'P3_DEVIL_KILL',
    });

    ins.run('d-ok', '0xmkt1', 'Q', 'YES', 'subagent', 'CAUTION', 0.56, 'Minor delay risk', 0, 400, now - 10_000);
    expect(evaluateToolCall({ tool_name: 'Bash', tool_input: { command: addCmd } }, { dbPath, now, requireDevilReview: true })).toEqual({
      blocked: false,
    });

    const legs = JSON.stringify([
      { marketId: '0xmkt1', side: 'YES', sizeUsd: 12, entryPrice: 0.45, estProbYes: 0.6, role: 'CHINH' },
      { marketId: '0xmkt2', side: 'NO', sizeUsd: 10, entryPrice: 0.5, estProbYes: 0.35, role: 'KY' },
    ]);
    const basketCmd = `poly-ledger add-basket --theme macro --strategy momentum --confidence 0.80 --thesis "Coupled macro basket" --legs '${legs}'`;
    expect(evaluateToolCall({ tool_name: 'Bash', tool_input: { command: basketCmd } }, { dbPath, now, requireDevilReview: true })).toMatchObject({
      blocked: true, code: 'P3_DEVIL_REVIEW_REQUIRED',
    });
    ins.run('d-kill2', '0xmkt2', 'Q2', 'NO', 'subagent', 'KILL', 0.8, 'Counter-news', 0, 400, now - 5_000);
    expect(evaluateToolCall({ tool_name: 'Bash', tool_input: { command: basketCmd } }, { dbPath, now, requireDevilReview: true })).toMatchObject({
      blocked: true, code: 'P3_DEVIL_KILL',
    });
    ins.run('d-ok2', '0xmkt2', 'Q2', 'NO', 'inline', 'PROCEED', 0.35, 'inline', 0, 0, now - 2_000);
    db.close();
    expect(evaluateToolCall({ tool_name: 'Bash', tool_input: { command: basketCmd } }, { dbPath, now, requireDevilReview: true })).toEqual({
      blocked: false,
    });
  });

  it('Desk 4 deterministic-first pre-gate kills YES<0.25 longshot & UMA HIGH on inline arm with 0 LLM calls and supports opt-in cross-model committee', async () => {
    const dbPath = path.join(tmpDir, 'det-gate.db');
    const now = Date.UTC(2026, 11, 12, 12, 0, 0);
    let fetchCalls = 0;

    // 1. Retail YES longshot (<0.25) with positive adjusted edge -> deterministic CAUTION (MAKER_ONLY)
    // with 0 LLM calls: blocks Taker `add` (P3_DEVIL_MAKER_ONLY) while unblocking Maker `ambush` (P0-2).
    const longshotReport = makeReport('0xlongshot');
    longshotReport.yes = { ...longshotReport.yes, bestBid: 0.15, bestAsk: 0.16, vwapPrice: 0.16, effectiveCostWithFee: 0.16 };
    const makerOnlyLongshot = await runDevilReview({
      dbPath, marketId: '0xlongshot', side: 'YES', priorProbYes: 0.22, sizeUsd: 30, forceArm: 'inline', nowMs: now,
      inspectFn: async () => longshotReport, newsFn: async () => [],
      fetchImpl: (async () => { fetchCalls += 1; throw new Error('must not call LLM'); }) as typeof fetch,
    });
    expect(makerOnlyLongshot.row.verdict).toBe('CAUTION');
    expect(makerOnlyLongshot.row.reason).toContain('MAKER_ONLY');
    expect(fetchCalls).toBe(0);

    // Risk guard MUST still block Taker `add` with P3_DEVIL_MAKER_ONLY, while allowing Maker `ambush`!
    const { evaluateToolCall } = requireCjs(GUARD_PATH);
    const takerAddCmd = `poly-ledger add --market 0xlongshot --side YES --size 15 --price 0.16 --prob 0.22 --confidence 0.75 --strategy catalyst-news-lag --theme crypto --thesis "Longshot taker must stay blocked"`;
    const takerBlocked = evaluateToolCall(
      { tool_name: 'Bash', tool_input: { command: takerAddCmd } },
      { dbPath, now, requireDevilReview: true },
    );
    expect(takerBlocked.blocked).toBe(true);
    expect(takerBlocked.code).toBe('P3_DEVIL_MAKER_ONLY');

    const makerAmbushCmd = `poly-ledger ambush --market 0xlongshot --side YES --size 15 --limit-price 0.15 --prob 0.22 --confidence 0.75 --strategy catalyst-news-lag --theme crypto --thesis "Longshot passive maker ambush allowed"`;
    const makerAllowed = evaluateToolCall(
      { tool_name: 'Bash', tool_input: { command: makerAmbushCmd } },
      { dbPath, now, requireDevilReview: true },
    );
    expect(makerAllowed.blocked).toBe(false);

    // Subagent arm MUST also preserve deterministic MAKER_ONLY (hardVeto: true, 0 LLM calls)
    const subagentMakerOnly = await runDevilReview({
      dbPath, marketId: '0xlongshot-sub', side: 'YES', priorProbYes: 0.22, sizeUsd: 30, forceArm: 'subagent', nowMs: now + 500,
      inspectFn: async () => longshotReport, newsFn: async () => [],
      fetchImpl: (async () => { fetchCalls += 1; throw new Error('must not call LLM on subagent MAKER_ONLY'); }) as typeof fetch,
    });
    expect(subagentMakerOnly.row.verdict).toBe('CAUTION');
    expect(subagentMakerOnly.row.reason).toContain('MAKER_ONLY');
    expect(fetchCalls).toBe(0);

    // Thin-book KILL (Step 3) MUST still take precedence over MAKER_ONLY (<0.25 with thin depth -> KILL)
    const thinLongshot = makeReport('0xthinlong');
    thinLongshot.yes = { ...thinLongshot.yes, bestBid: 0.15, bestAsk: 0.16, vwapPrice: 0.16, effectiveCostWithFee: 0.16, sufficientDepth: false, depthWithin4cUsd: 5 };
    const thinKilled = await runDevilReview({
      dbPath, marketId: '0xthinlong', side: 'YES', priorProbYes: 0.22, sizeUsd: 30, forceArm: 'subagent', nowMs: now + 700,
      inspectFn: async () => thinLongshot, newsFn: async () => [],
      fetchImpl: (async () => { fetchCalls += 1; throw new Error('must not call LLM'); }) as typeof fetch,
    });
    expect(thinKilled.row.verdict).toBe('KILL');
    expect(thinKilled.row.reason).toContain('thin book');
    expect(fetchCalls).toBe(0);

    // 2. UMA HIGH risk -> deterministic KILL on subagent arm with 0 LLM calls
    const umaReport = makeReport('0xuma');
    umaReport.uma = { riskLevel: 'HIGH', flags: [{ code: 'SUBJECTIVE_WORDING', severity: 'HIGH', detail: 'ambiguous' }], theme: 'macro' };
    const killUma = await runDevilReview({
      dbPath, marketId: '0xuma', side: 'YES', priorProbYes: 0.6, sizeUsd: 25, forceArm: 'subagent', nowMs: now + 1000,
      inspectFn: async () => umaReport, newsFn: async () => [],
      fetchImpl: (async () => { fetchCalls += 1; throw new Error('must not call LLM'); }) as typeof fetch,
    });
    expect(killUma.row.verdict).toBe('KILL');
    expect(killUma.row.reason).toContain('UMA HIGH');
    expect(fetchCalls).toBe(0);

    // 3. Opt-in cross-model committee router: offline local by default, cross-model only when env configured & sizeUsd >= minUsd
    const localDefault = resolveDevilModelEndpoint({ sizeUsd: 40 }, {});
    expect(localDefault.route).toBe('local-metal');
    expect(localDefault.baseUrl).toBe('http://127.0.0.1:8091');

    const crossEnv = {
      POLYKIT_DEVIL_CROSS_MODEL_URL: 'http://127.0.0.1:20129/api',
      POLYKIT_DEVIL_CROSS_MODEL: 'claude-sonnet-5-5',
      POLYKIT_DEVIL_CROSS_MODEL_MIN_USD: '30',
    };
    expect(resolveDevilModelEndpoint({ sizeUsd: 20 }, crossEnv).route).toBe('local-metal');
    const crossPicked = resolveDevilModelEndpoint({ sizeUsd: 35 }, crossEnv);
    expect(crossPicked.route).toBe('cross-model');
    expect(crossPicked.baseUrl).toBe('http://127.0.0.1:20129/api');
    expect(crossPicked.model).toBe('claude-sonnet-5-5');

    // 4. NO-side inverted --prob hint: passing pNo=0.88 instead of pYes=0.12 triggers deterministic KILL with actionable hint
    const noInvertReport = makeReport('0xnoinv');
    noInvertReport.no = { ...noInvertReport.no, bestBid: 0.78, bestAsk: 0.80, vwapPrice: 0.80, effectiveCostWithFee: 0.80 };
    const killInvert = await runDevilReview({
      dbPath, marketId: '0xnoinv', side: 'NO', priorProbYes: 0.88, sizeUsd: 15, forceArm: 'inline', nowMs: now + 2000,
      inspectFn: async () => noInvertReport, newsFn: async () => [],
      fetchImpl: (async () => { fetchCalls += 1; throw new Error('must not call LLM'); }) as typeof fetch,
    });
    expect(killInvert.row.verdict).toBe('KILL');
    expect(killInvert.row.reason).toContain('did you pass pNo=');
    expect(fetchCalls).toBe(0);

    // 5. PM-LIVE-CALIBRATION: NO-side retail longshot (<0.25) mirrors YES parity:
    // positive adjusted edge (NO @ 0.16, pYes=0.80 -> +1% adj edge > 0) returns
    // deterministic CAUTION (MAKER_ONLY) so passive Maker `ambush` works while Taker `add` stays blocked,
    // and non-positive adjusted edge (pYes=0.83 -> -2% adj edge <= 0) returns deterministic KILL.
    const noLongshotReport = makeReport('0xnolongshot');
    noLongshotReport.no = { ...noLongshotReport.no, bestBid: 0.15, bestAsk: 0.16, vwapPrice: 0.16, effectiveCostWithFee: 0.16 };
    const makerNoLongshot = await runDevilReview({
      dbPath, marketId: '0xnolongshot', side: 'NO', priorProbYes: 0.80, sizeUsd: 30, forceArm: 'inline', nowMs: now + 3000,
      inspectFn: async () => noLongshotReport, newsFn: async () => [],
      fetchImpl: (async () => { fetchCalls += 1; throw new Error('must not call LLM'); }) as typeof fetch,
    });
    expect(makerNoLongshot.row.verdict).toBe('CAUTION');
    expect(makerNoLongshot.row.reason).toContain('MAKER_ONLY');
    expect(makerNoLongshot.row.reason).toContain('PASSIVE_MAKER_ONLY');

    const killNoReport = makeReport('0xnolongshot-kill');
    killNoReport.no = { ...noLongshotReport.no };
    const killNoNegEdge = await runDevilReview({
      dbPath, marketId: '0xnolongshot-kill', side: 'NO', priorProbYes: 0.83, sizeUsd: 30, forceArm: 'inline', nowMs: now + 3500,
      inspectFn: async () => killNoReport, newsFn: async () => [],
      fetchImpl: (async () => { fetchCalls += 1; throw new Error('must not call LLM'); }) as typeof fetch,
    });
    expect(killNoNegEdge.row.verdict).toBe('KILL');
    expect(killNoNegEdge.row.reason).toContain('deterministic-veto');
    expect(killNoNegEdge.row.reason).toContain('SKIP_NEGATIVE_EDGE');
    expect(killNoNegEdge.row.reason).toContain('RETAIL_LONGSHOT_NO');
    expect(fetchCalls).toBe(0);
  });
});
