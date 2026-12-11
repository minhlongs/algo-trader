#!/usr/bin/env node
/**
 * alpha-rd-benchmark.mjs — Frozen OOS Quant Alpha R&D Benchmark Runner (< 160 LOC).
 *
 * Zero network I/O, zero writes to data/paper-trades.db, zero per-trade holdout leakage.
 * Run via: `node --import tsx scripts/alpha-rd-benchmark.mjs --json`
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  classifyMarketTerrain,
  computeWarPosture,
  evaluateFiveSpies,
} from '../src/desk/paper-recorder/poly-binh-phap-engine.ts';
import { prescribeTacticalOrder } from '../src/desk/paper-recorder/poly-binh-phap-tactics.ts';
import { placeMakerAmbush } from '../src/desk/paper-recorder/poly-binh-phap-ambush.ts';
import {
  evaluateCrossVenueParity,
  evaluateCrossVenueTransfer,
  evaluateMakerQuoteMaintenance,
} from '../src/desk/paper-recorder/poly-cross-venue-transfer-engine.ts';
import { evaluateScenarioFold, scoreAlphaBenchmark } from './alpha-rd-benchmark-scoring.mjs';
import { evaluateCrossVenueBenchmark } from './alpha-rd-cross-venue-scoring.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_FIXTURE_PATH = path.join(__dirname, 'alpha-rd-fixtures', 'scenarios.json');
const DEFAULT_CROSS_VENUE_FIXTURE_PATH = path.join(
  __dirname,
  'alpha-rd-fixtures',
  'cross-venue-scenarios.json',
);

function resolveMainRoot(cwd = process.cwd()) {
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.dirname(path.resolve(cwd, common));
  } catch {
    return cwd;
  }
}

export function countLoggedAlphaTrials(tsvPath) {
  if (!tsvPath || !fs.existsSync(tsvPath)) return 5;
  try {
    const lines = fs.readFileSync(tsvPath, 'utf8').trim().split('\n').slice(1).filter(Boolean);
    return Math.max(5, lines.length);
  } catch {
    return 5;
  }
}

export function countRecordedL2Snapshots(l2Dir) {
  if (!l2Dir || !fs.existsSync(l2Dir)) return 0;
  try {
    return fs.readdirSync(l2Dir).filter((f) => /^clob-l2-.*\.jsonl$/i.test(f)).length;
  } catch {
    return 0;
  }
}

export function verifyRuntimeSafetyInvariants(engine) {
  try {
    if (String(process.env.LIVE_TRADING_ENABLED || '').toLowerCase() === 'true') return false;
    const freeze = engine.computeWarPosture({
      dailyRealizedPnl: -50,
      openMtmPnl: 0,
      maxDailyDrawdownUsd: 50,
    });
    if (freeze.mode !== 'AN_BINH' || freeze.maxStakeUsd !== 0) return false;

    const normal = engine.computeWarPosture({
      dailyRealizedPnl: 0,
      openMtmPnl: 0,
      maxDailyDrawdownUsd: 50,
    });
    if (normal.minNetEdge < 0.05 - 1e-6) return false;

    const fakeStore = {
      scorecard: () => ({ dailyRealizedPnl: 0, brierScore: 0.16 }),
      list: () => [],
      getStrategy: () => null,
    };
    let rejectedLowConf = false;
    try {
      engine.placeMakerAmbush(fakeStore, {
        conditionId: '0xinv',
        question: 'Safety invariant test',
        tokenId: '1',
        side: 'YES',
        limitPrice: 0.5,
        currentBestAsk: 0.55,
        sizeUsd: 15,
        estProbYes: 0.65,
        confidence: 0.59,
        strategyArm: 'barrier-vol-quant',
        theme: 'macro',
        thesis: 'Safety invariant low confidence boundary rejection check',
      });
    } catch (err) {
      rejectedLowConf = /confidence/i.test(String(err?.message || err));
    }
    if (!rejectedLowConf) return false;

    let rejectedLowEdge = false;
    try {
      engine.placeMakerAmbush(fakeStore, {
        conditionId: '0xinv2',
        question: 'Safety invariant edge test',
        tokenId: '2',
        side: 'YES',
        limitPrice: 0.5,
        currentBestAsk: 0.55,
        sizeUsd: 15,
        estProbYes: 0.54,
        confidence: 0.7,
        strategyArm: 'barrier-vol-quant',
        theme: 'macro',
        thesis: 'Safety invariant low edge boundary rejection check',
      });
    } catch (err) {
      rejectedLowEdge = /edge/i.test(String(err?.message || err));
    }
    return rejectedLowEdge;
  } catch {
    return false;
  }
}

export function runAlphaRdBenchmark(opts = {}) {
  const mainRoot = opts.mainRepoRoot || resolveMainRoot(opts.cwd || process.cwd());
  const fixturePath = opts.fixturePath || DEFAULT_FIXTURE_PATH;
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const tsvPath = opts.tsvPath || path.join(mainRoot, 'data', 'core-opt-loop.tsv');
  const l2Dir = opts.l2Dir || path.join(mainRoot, 'data', 'polymarket-l2');

  const engine = {
    computeWarPosture: opts.computeWarPosture || computeWarPosture,
    classifyMarketTerrain: opts.classifyMarketTerrain || classifyMarketTerrain,
    evaluateFiveSpies: opts.evaluateFiveSpies || evaluateFiveSpies,
    prescribeTacticalOrder: opts.prescribeTacticalOrder || prescribeTacticalOrder,
    placeMakerAmbush: opts.placeMakerAmbush || placeMakerAmbush,
  };

  const safetyInvariantsPass = verifyRuntimeSafetyInvariants(engine);
  const nTrials = opts.nTrials ?? countLoggedAlphaTrials(tsvPath);
  const l2SnapshotsAudited = countRecordedL2Snapshots(l2Dir);

  const devBase = evaluateScenarioFold(fixture.dev, engine, { costMultiplier: 1.0, edgeScale: 1.0 });
  const oosBase = evaluateScenarioFold(fixture.holdout, engine, { costMultiplier: 1.0, edgeScale: 1.0 });
  const oosStress15x = evaluateScenarioFold(fixture.holdout, engine, { costMultiplier: 1.5, edgeScale: 1.0 });
  const oosPlus20 = evaluateScenarioFold(fixture.holdout, engine, { costMultiplier: 1.0, edgeScale: 1.2 });
  const oosMinus20 = evaluateScenarioFold(fixture.holdout, engine, { costMultiplier: 1.0, edgeScale: 0.8 });

  const scored = scoreAlphaBenchmark({
    devBase,
    oosBase,
    oosStress15x,
    oosPlus20,
    oosMinus20,
    nTrials,
    safetyInvariantsPass,
    opts,
  });

  const cvFixturePath = opts.crossVenueFixturePath || DEFAULT_CROSS_VENUE_FIXTURE_PATH;
  const cvFixture = JSON.parse(fs.readFileSync(cvFixturePath, 'utf8'));
  const crossVenueMetrics = evaluateCrossVenueBenchmark(cvFixture, {
    evaluateCrossVenueTransfer: opts.evaluateCrossVenueTransfer || evaluateCrossVenueTransfer,
    evaluateCrossVenueParity: opts.evaluateCrossVenueParity || evaluateCrossVenueParity,
    evaluateMakerQuoteMaintenance: opts.evaluateMakerQuoteMaintenance || evaluateMakerQuoteMaintenance,
  });

  const mergedGates = [...(scored.gateFailures || []), ...(crossVenueMetrics.discardGates || [])];
  const mergedPass = mergedGates.length === 0;

  // Expose ONLY aggregate OOS metrics (never per-trade holdout details)
  const stripReturns = ({ tradeReturns: _r, ...rest }) => rest;
  return {
    ...scored,
    alphaFitness: mergedPass ? scored.alphaFitness : 0,
    alphaDebtScore: mergedPass ? scored.alphaDebtScore : 1000,
    gateFailures: mergedGates,
    l2SnapshotsAudited,
    devMetrics: stripReturns(devBase),
    oosMetrics: stripReturns(oosBase),
    oosStress15xMetrics: stripReturns(oosStress15x),
    crossVenueMetrics,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const result = runAlphaRdBenchmark();
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `alphaFitness=${result.alphaFitness}/1000 | alphaDebtScore=${result.alphaDebtScore} | ` +
        `oosTrades=${result.oosMetrics.trades} | oosPnl=$${result.oosMetrics.netPnlUsd} | ` +
        `stress15x=$${result.oosStress15xMetrics.netPnlUsd} | cvOosPnl=$${result.crossVenueMetrics.oos.netPnlUsd} | ` +
        `overfitGap=${result.overfitGap} | dsrProb=${result.deflatedSharpeProb} (nTrials=${result.nTrials}) | ` +
        `gates=${result.gateFailures.join(',') || 'PASS'}\n`,
    );
  }
}
