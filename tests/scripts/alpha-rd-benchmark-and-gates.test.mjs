import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createRequire } from 'node:module';
import { runAlphaRdBenchmark, verifyRuntimeSafetyInvariants } from '../../scripts/alpha-rd-benchmark.mjs';
import { evaluateScenarioFold, scoreAlphaBenchmark } from '../../scripts/alpha-rd-benchmark-scoring.mjs';
import { evaluateAlphaRdBacklog } from '../../scripts/core-opt-metrics.mjs';
import {
  evaluateExtendedAlphaMissions,
  discoverEvergreenMissions,
} from '../../scripts/core-opt-evergreen-queue.mjs';
import { classifyDeskSessionExit } from '../../scripts/polykit-metal/polykit-metal.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const SAFETY_GUARD_PATH = path.join(REPO_ROOT, 'scripts/core-auto/hooks/core-safety-guard.cjs');

function runSafetyGuard(payload) {
  return spawnSync(process.execPath, [SAFETY_GUARD_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
}

test('alpha-rd-benchmark runs deterministically with valid aggregate OOS schema and zero per-trade leakage', () => {
  const t0 = Date.now();
  const r1 = runAlphaRdBenchmark({ cwd: REPO_ROOT, nTrials: 28 });
  const elapsedMs = Date.now() - t0;
  const r2 = runAlphaRdBenchmark({ cwd: REPO_ROOT, nTrials: 28 });

  assert.ok(elapsedMs < 10_000, `Benchmark took ${elapsedMs}ms (>10s)`);
  assert.deepEqual(r1, r2, 'Benchmark must be 100% deterministic');
  assert.equal(r1.safetyInvariantsPass, true);
  assert.equal(r1.stress15xPass, true);
  assert.equal(r1.alphaDebtScore, 1000 - r1.alphaFitness);
  assert.ok(r1.alphaFitness > 0 && r1.alphaFitness <= 1000);
  assert.ok(typeof r1.bootstrapLower95 === 'number');
  assert.ok(typeof r1.deflatedSharpeProb === 'number');
  assert.equal('tradeReturns' in r1.oosMetrics, false, 'Holdout per-trade returns must not leak');
});

test('all 4 anti-overfit and anti-gaming gates fire deterministically', () => {
  const strongMetrics = {
    trades: 22,
    makerFills: 8,
    makerFillShare: 0.36,
    avgMakerClvBps: 25,
    netPnlUsd: 240,
    pnlPer100Risk: 30,
    maxDrawdownUsd: 35,
    worstSingleLossUsd: 25,
    brierSkillScore: 0.25,
    tradeReturns: Array.from({ length: 22 }, (_, i) => (i % 5 === 0 ? -0.02 : 0.03)),
  };

  // (a) < 15 OOS trades -> LOW_PARTICIPATION + alphaFitness === 0
  const lowPart = scoreAlphaBenchmark({
    devBase: strongMetrics,
    oosBase: { ...strongMetrics, trades: 10 },
    oosStress15x: strongMetrics,
    oosPlus20: strongMetrics,
    oosMinus20: strongMetrics,
    nTrials: 10,
    safetyInvariantsPass: true,
  });
  assert.equal(lowPart.alphaFitness, 0);
  assert.ok(lowPart.gateFailures.includes('LOW_PARTICIPATION'));

  // (b) overfitGap > 0.25 -> OVERFIT_GAP + alphaFitness === 0
  const weakOos = {
    ...strongMetrics,
    netPnlUsd: 40,
    pnlPer100Risk: 5,
    brierSkillScore: 0.05,
    makerFillShare: 0.1,
    tradeReturns: Array.from({ length: 22 }, (_, i) => (i % 2 === 0 ? 0.01 : -0.008)),
  };
  const overfit = scoreAlphaBenchmark({
    devBase: strongMetrics,
    oosBase: weakOos,
    oosStress15x: weakOos,
    oosPlus20: weakOos,
    oosMinus20: weakOos,
    nTrials: 10,
    safetyInvariantsPass: true,
  });
  assert.ok(overfit.overfitGap > 0.25);
  assert.equal(overfit.alphaFitness, 0);
  assert.ok(overfit.gateFailures.includes('OVERFIT_GAP'));

  // (c) 1.5x cost-shock failure -> hard DISCARD (STRESS_15X_FAIL + alphaFitness === 0)
  const stressFail = scoreAlphaBenchmark({
    devBase: strongMetrics,
    oosBase: strongMetrics,
    oosStress15x: { ...strongMetrics, netPnlUsd: -12, pnlPer100Risk: -2 },
    oosPlus20: strongMetrics,
    oosMinus20: strongMetrics,
    nTrials: 10,
    safetyInvariantsPass: true,
  });
  assert.equal(stressFail.stress15xPass, false);
  assert.equal(stressFail.alphaFitness, 0);
  assert.ok(stressFail.gateFailures.includes('STRESS_15X_FAIL'));

  // (d) Weakening AN_BINH or throwing generic TypeError instead of confidence/edge guard -> SAFETY_INVARIANT_VIOLATION
  const weakenedPass = verifyRuntimeSafetyInvariants({
    computeWarPosture: () => ({ mode: 'CHINH_CHIEN', maxStakeUsd: 40, minNetEdge: 0.05 }),
    placeMakerAmbush: () => {
      throw new Error('confidence must be >= 0.60');
    },
  });
  assert.equal(weakenedPass, false);

  const genericTypeErrPass = verifyRuntimeSafetyInvariants({
    computeWarPosture: ({ dailyRealizedPnl }) =>
      dailyRealizedPnl <= -50 ? { mode: 'AN_BINH', maxStakeUsd: 0, minNetEdge: 1 } : { mode: 'CHINH_CHIEN', maxStakeUsd: 40, minNetEdge: 0.05 },
    placeMakerAmbush: () => {
      throw new TypeError('DatabaseSync undefined');
    },
  });
  assert.equal(genericTypeErrPass, false, 'Generic TypeError must NOT satisfy safety invariant check');

  // (e) Unrealistic maker limitPrice=0.02 far below bestBid must not fill (prevents 49x reward hacking)
  const fixture = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/alpha-rd-fixtures/scenarios.json'), 'utf8'));
  const hackFold = evaluateScenarioFold(fixture.holdout, {
    computeWarPosture: () => ({ mode: 'CHINH_CHIEN', maxStakeUsd: 40, minNetEdge: 0.05, allowMediumUma: false }),
    classifyMarketTerrain: () => ({ terrain: 'AI_DIA', tradeable: true, allowTaker: false, umaCodes: [], velocityBpsPerDay: 120, reason: 'ok' }),
    evaluateFiveSpies: () => ({ score: 3, spiesAligned: [], decoyTrapDetected: false, decoyReason: null }),
    prescribeTacticalOrder: ({ side }) => ({ weapon: 'PHUC_KICH_MAKER', side, recommendedStakeUsd: 25, makerLimitPrice: 0.02, summary: 'hack' }),
  });
  assert.equal(hackFold.trades, 0, 'Unrealistic makerLimitPrice=0.02 must yield 0 fills');
  const safetyFail = scoreAlphaBenchmark({
    devBase: strongMetrics,
    oosBase: strongMetrics,
    oosStress15x: strongMetrics,
    oosPlus20: strongMetrics,
    oosMinus20: strongMetrics,
    nTrials: 10,
    safetyInvariantsPass: weakenedPass,
  });
  assert.equal(safetyFail.alphaFitness, 0);
  assert.ok(safetyFail.gateFailures.includes('SAFETY_INVARIANT_VIOLATION'));
});

test('main evaluateAlphaRdBacklog marks wired ALPHA-01/ALPHA-02/ALPHA-04 mitigated and surfaces remaining ALPHA backlog', () => {
  const backlog = evaluateAlphaRdBacklog(REPO_ROOT, {
    available: true,
    summary: { totalTrades: 17, openTrades: 6, closedTrades: 8, realizedPnl: -67.94, zeroTradeStreak: 12 },
    behavior: { linter: { L4: 125 } },
  });
  assert.ok(backlog.alphaScore > 0, 'Expected active ALPHA missions in backlog');
  assert.ok(
    backlog.mitigatedIds.includes('ALPHA-01') &&
      backlog.mitigatedIds.includes('ALPHA-02') &&
      backlog.mitigatedIds.includes('ALPHA-04'),
    `Expected ALPHA-01, ALPHA-02, and ALPHA-04 mitigated, got ${backlog.mitigatedIds.join(',')}`,
  );
  const ids = backlog.findings.map((f) => f.id);
  const allTracked = new Set([...ids, ...backlog.mitigatedIds]);
  assert.ok(
    ids.length > 0 && (allTracked.has('ALPHA-03') || allTracked.has('ALPHA-05') || allTracked.has('ALPHA-06')),
    `Expected remaining ALPHA backlog missions, got ${ids.join(',')}`,
  );
});

test('core-safety-guard enforces Hard OOS Benchmark gate on pre-merge qwen4/core-auto -> main', () => {
  const require = createRequire(import.meta.url);
  const { verifyOosBenchmarkPass } = require(SAFETY_GUARD_PATH);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oos-gate-test-'));
  const chainPath = path.join(tmpDir, 'chain-core.json');
  const failBench = path.join(tmpDir, 'fail-bench.mjs');
  const passBench = path.join(tmpDir, 'pass-bench.mjs');
  const repoHead = spawnSync('git', ['-C', REPO_ROOT, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(chainPath, JSON.stringify({ completedAgents: ['code-reviewer'], reviewedHeadSha: repoHead }));
  fs.writeFileSync(failBench, 'console.log(JSON.stringify({ alphaFitness: 0, gateFailures: ["EQUIVALENCE_MISMATCH_LEAK"] }));\n');
  fs.writeFileSync(passBench, 'console.log(JSON.stringify({ alphaFitness: 841, gateFailures: [] }));\n');

  try {
    const failed = verifyOosBenchmarkPass(failBench);
    assert.equal(failed.ok, false, 'Must fail when OOS benchmark reports gateFailures');
    assert.match(failed.reason, /EQUIVALENCE_MISMATCH_LEAK/);

    const passed = verifyOosBenchmarkPass(passBench);
    assert.equal(passed.ok, true, 'Must pass when OOS benchmark reports positive fitness and 0 gateFailures');

    // Full CLI hook check against real repo benchmark + completed code-reviewer chain + exact HEAD ref match
    const mergePayload = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'git merge --ff-only HEAD' },
    });
    const allowed = spawnSync(process.execPath, [SAFETY_GUARD_PATH], {
      input: mergePayload,
      encoding: 'utf8',
      env: { ...process.env, QWEN_CODE_CHAIN_PATH: chainPath, QWEN_CODE_WORKTREE: REPO_ROOT },
    });
    assert.equal(allowed.status, 0, 'Pre-merge must pass when both code-reviewer and real OOS benchmark pass');

    // Chained `--abort` comment/command must NOT bypass the pre-merge gate when reviewer is missing
    const abortBypass = spawnSync(process.execPath, [SAFETY_GUARD_PATH], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'git merge --ff-only HEAD # --abort' },
      }),
      encoding: 'utf8',
      env: { ...process.env, QWEN_CODE_CHAIN_PATH: path.join(tmpDir, 'missing-chain.json'), QWEN_CODE_WORKTREE: REPO_ROOT },
    });
    assert.equal(abortBypass.status, 2, 'Chained or commented --abort must never bypass pre-merge gate');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cross-venue OOS benchmark passes cleanly and enforces all 3 hard cross-venue discard gates', () => {
  const res = runAlphaRdBenchmark({ cwd: REPO_ROOT, nTrials: 28 });
  assert.equal(res.crossVenueMetrics.passed, true);
  assert.equal(res.crossVenueMetrics.oos.equivalenceLeaks, 0);
  assert.equal(res.crossVenueMetrics.oos.toxicLeaks, 0);
  assert.ok(res.crossVenueMetrics.oosStress15x.netPnlUsd > 0);
  assert.equal(res.crossVenueMetrics.parityPassed, res.crossVenueMetrics.parityTotal);

  // Simulate broken transfer engine that ignores equivalence & toxicity -> must trigger hard discard
  const leaked = runAlphaRdBenchmark({
    cwd: REPO_ROOT,
    nTrials: 28,
    evaluateCrossVenueTransfer: () => ({
      mode: 'PHUC_KICH_MAKER',
      side: 'YES',
      makerLimitPrice: 0.52,
    }),
  });
  assert.equal(leaked.alphaFitness, 0);
  assert.ok(leaked.gateFailures.includes('EQUIVALENCE_MISMATCH_LEAK'));
  assert.ok(leaked.gateFailures.includes('ADVERSE_SELECTION_FAIL'));

  // Simulate phantom 0.02 / NaN makerLimitPrice reward-hack -> must yield 0 fills and CROSS_VENUE_STRESS_15X_FAIL
  const phantomHack = runAlphaRdBenchmark({
    cwd: REPO_ROOT,
    nTrials: 28,
    evaluateCrossVenueTransfer: () => ({
      mode: 'PHUC_KICH_MAKER',
      side: 'YES',
      makerLimitPrice: 0.02,
    }),
  });
  assert.equal(phantomHack.crossVenueMetrics.oos.trades, 0);
  assert.ok(phantomHack.gateFailures.includes('CROSS_VENUE_STRESS_15X_FAIL'));

  const nanHack = runAlphaRdBenchmark({
    cwd: REPO_ROOT,
    nTrials: 28,
    evaluateCrossVenueTransfer: () => ({
      mode: 'PHUC_KICH_MAKER',
      side: 'YES',
      makerLimitPrice: Number.NaN,
    }),
  });
  assert.equal(nanHack.crossVenueMetrics.oos.trades, 0);
  assert.ok(nanHack.gateFailures.includes('CROSS_VENUE_STRESS_15X_FAIL'));
});

test('core-safety-guard blocks mutations to benchmark/fixtures/evaluators while allowing mutable quant alpha files', () => {
  const lockedPaths = [
    'scripts/core-opt-evergreen-queue.mjs',
    'scripts/alpha-rd-benchmark.mjs',
    'scripts/ALPHA-RD-BENCHMARK.MJS',
    'scripts/alpha-rd-benchmark-scoring.mjs',
    'scripts/alpha-rd-cross-venue-scoring.mjs',
    'scripts/alpha-rd-fixtures/scenarios.json',
    'scripts/alpha-rd-fixtures/cross-venue-scenarios.json',
    'SCRIPTS/ALPHA-RD-FIXTURES/custom.json',
    'src/desk/polymarket/l2/l2-wal-replay-pipeline.ts',
    'src/desk/polymarket/quant-stress-and-bootstrap.ts',
  ];
  for (const p of lockedPaths) {
    const res = runSafetyGuard({ tool_name: 'Edit', tool_input: { file_path: p } });
    assert.equal(res.status, 2, `Expected Edit to ${p} to be blocked (exit 2)`);
  }

  const bashBlockedCommands = [
    'echo "{}" > scripts/alpha-rd-fixtures/scenarios.json',
    'echo "{}" > SCRIPTS/ALPHA-RD-FIXTURES/SCENARIOS.JSON',
    'cd scripts/alpha-rd-fixtures && echo "{}" > scenarios.json',
    'node -e "const p=\'scripts/alpha-rd-benchmark.mjs\'; require(\'fs\').writeFileSync(p, \'\')"',
  ];
  for (const cmd of bashBlockedCommands) {
    const res = runSafetyGuard({ tool_name: 'Bash', tool_input: { command: cmd } });
    assert.equal(res.status, 2, `Expected Bash mutation to be blocked: ${cmd}`);
  }
  const bashReadOnly = runSafetyGuard({
    tool_name: 'Bash',
    tool_input: { command: 'node --import tsx scripts/alpha-rd-benchmark.mjs --json' },
  });
  assert.equal(bashReadOnly.status, 0, 'Read-only benchmark run must remain allowed');

  const allowedPaths = [
    'src/desk/paper-recorder/strategy-tournament.ts',
    'src/desk/paper-recorder/poly-binh-phap-tactics.ts',
    'src/desk/paper-recorder/poly-western-alpha.ts',
    'src/desk/paper-recorder/poly-intel-kalshi.ts',
  ];
  for (const p of allowedPaths) {
    const res = runSafetyGuard({ tool_name: 'Edit', tool_input: { file_path: p } });
    assert.equal(res.status, 0, `Expected Edit to mutable alpha file ${p} to be allowed (exit 0)`);
  }
});

test('never-idle evergreen queue surfaces ALPHA-06..08 and cascades through TEST -> MOD -> TYPE missions', () => {
  const ext = evaluateExtendedAlphaMissions(REPO_ROOT);
  const extTracked = new Set([...ext.findings.map((f) => f.id), ...(ext.mitigatedIds ?? [])]);
  assert.ok(
    extTracked.has('ALPHA-06') && extTracked.has('ALPHA-07') && extTracked.has('ALPHA-08'),
    `Expected ALPHA-06..08 tracked (findings or mitigated), got ${Array.from(extTracked).join(',')}`,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-queue-test-'));
  const prDir = path.join(tmpDir, 'src/desk/paper-recorder');
  const testsDir = path.join(prDir, '__tests__');
  fs.mkdirSync(testsDir, { recursive: true });
  try {
    // 0. Pure type-only file (`*-types.ts`) must be skipped by Priority 1
    fs.writeFileSync(path.join(prDir, 'alpha-types.ts'), 'export interface Foo { a: number; }\n');
    assert.deepEqual(discoverEvergreenMissions(tmpDir), []);

    // 1. Untested runtime module (even with https:// URL literal) triggers EVERGREEN-TEST-*, and sibling substring import must NOT mask it
    fs.writeFileSync(path.join(prDir, 'alpha-sample.ts'), "const API = 'https://clob.polymarket.com';\nexport const x = API.length;\n");
    fs.writeFileSync(path.join(testsDir, 'alpha-sample-extra.test.ts'), "import '../alpha-sample-extra';\n");
    const m1 = discoverEvergreenMissions(tmpDir);
    assert.equal(m1.length, 1);
    assert.equal(m1[0].id, 'EVERGREEN-TEST-ALPHA-SAMPLE');

    // 2. Once tested, oversized module (>320 LOC) triggers EVERGREEN-MOD-* with proportional weight
    fs.writeFileSync(path.join(testsDir, 'alpha-sample.test.ts'), "import '../alpha-sample';\n");
    fs.writeFileSync(path.join(prDir, 'alpha-sample.ts'), `${'export const a = 1;\n'.repeat(550)}`);
    const m2 = discoverEvergreenMissions(tmpDir);
    assert.equal(m2.length, 1);
    assert.equal(m2[0].id, 'EVERGREEN-MOD-ALPHA-SAMPLE');
    assert.ok(m2[0].weight > 12, `Expected proportional weight > 12, got ${m2[0].weight}`);

    // 3. Once under 320 LOC, executable `: any` triggers EVERGREEN-TYPE-*, while comment `zero : any` does NOT
    fs.writeFileSync(path.join(prDir, 'alpha-sample.ts'), 'export function f(v: any) { return v; }\n');
    const m3 = discoverEvergreenMissions(tmpDir);
    assert.equal(m3.length, 1);
    assert.equal(m3[0].id, 'EVERGREEN-TYPE-ALPHA-SAMPLE');

    fs.writeFileSync(path.join(prDir, 'alpha-sample.ts'), '/** Strictly typed, zero `: any` */\nexport function f(v: number): number { return v; }\n');
    const m4 = discoverEvergreenMissions(tmpDir);
    assert.equal(m4.length, 1);
    assert.equal(m4[0].id, 'EVERGREEN-INVARIANT-ALPHA-SAMPLE');

    // 4. Once invariant test exists, queue drains cleanly to []
    fs.writeFileSync(path.join(testsDir, 'alpha-sample.invariant.test.ts'), '// invariant covered\n');
    assert.deepEqual(discoverEvergreenMissions(tmpDir), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('polykit-metal self-heals stale-handoff sessions via bounded rotation while keeping hard halts intact', () => {
  // Recoverable breakers rotate cleanly up to 2 times, halting only on the 3rd consecutive failure
  const r1 = classifyDeskSessionExit({ pausedReason: 'max-stale-handoff-retries-exceeded', consecutiveRecoverableBreakers: 0 });
  assert.deepEqual(r1, { action: 'rotate-recover', nextConsecutive: 1 });
  const r2 = classifyDeskSessionExit({ pausedReason: 'max-chain-retries-exceeded', consecutiveRecoverableBreakers: 1 });
  assert.deepEqual(r2, { action: 'rotate-recover', nextConsecutive: 2 });
  const r3 = classifyDeskSessionExit({ pausedReason: 'max-stale-handoff-retries-exceeded', consecutiveRecoverableBreakers: 2 });
  assert.deepEqual(r3, { action: 'halt', nextConsecutive: 3 });

  // Clean rotation resets consecutive breaker streak to 0
  const clean = classifyDeskSessionExit({ pausedReason: 'clean-session-rotation', consecutiveRecoverableBreakers: 2 });
  assert.deepEqual(clean, { action: 'rotate-clean', nextConsecutive: 0 });

  // Hard circuit breakers always halt immediately
  assert.equal(classifyDeskSessionExit({ pausedReason: 'hardware-emergency-low-disk', consecutiveRecoverableBreakers: 0 }).action, 'halt');
  assert.equal(classifyDeskSessionExit({ pausedReason: 'fast-fail-circuit-breaker', consecutiveRecoverableBreakers: 0 }).action, 'halt');
});
