#!/usr/bin/env node
/**
 * Perpetual Never-Idle Mission Queue for `qwen-code` (Tier 0B Extended + Tier 1 Evergreen).
 *
 * Keeps paid GPU/Colab Compute Units productive when Tier 0A Post-Mortems and ALPHA-01..05
 * reach 0, while ensuring every emitted mission is concrete, test-verifiable, paper-safe,
 * and gated by the Hard OOS Pre-Merge Gate.
 */

import fs from 'node:fs';
import path from 'node:path';

const PAPER_RECORDER_REL = 'src/desk/paper-recorder';
const MULTI_ASSET_REL = 'src/desk/multi-asset';
const OVERSIZED_LOC_THRESHOLD = 320;
const SKIP_EVERGREEN_FILES = new Set(['index.ts']);

function readTextSafe(filePath) {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  } catch {
    return '';
  }
}

function toMissionSlug(filename) {
  return filename
    .replace(/\.ts$/i, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toUpperCase()
    .slice(0, 28);
}

function stripCommentsAndStrings(src) {
  return src.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g,
    ' ',
  );
}

function hasRuntimeExport(src) {
  return /\bexport\s+(?:async\s+)?(?:function|const|class|let)\b/.test(stripCommentsAndStrings(src));
}

function checkExtendedMission(cwd, spec) {
  if (!fs.existsSync(path.join(cwd, spec.anchorRel))) return { active: false, mitigated: false };
  const src = readTextSafe(path.join(cwd, spec.targetRel));
  const testSrc = readTextSafe(path.join(cwd, spec.testRel));
  const wired = spec.exportRe.test(src) && spec.testRe.test(testSrc);
  return { active: !wired, mitigated: wired };
}

/**
 * Tier 0B Extended Strategic Alpha & Cloudflare Go-Live Missions (ALPHA-06 .. ALPHA-08).
 * Each mission is gated on an existing anchor file so minimal temp repos preserve IDLE_SLEEP.
 */
export function evaluateExtendedAlphaMissions(cwd, opts = {}) {
  if (opts.includeExtendedAlpha === false) return { findings: [], mitigatedIds: [] };
  const specs = [
    {
      id: 'ALPHA-06',
      weight: 25,
      anchorRel: `${PAPER_RECORDER_REL}/sqlite-paper-store.ts`,
      targetRel: `${PAPER_RECORDER_REL}/poly-d1-mirror-exporter.ts`,
      testRel: `${PAPER_RECORDER_REL}/__tests__/poly-d1-mirror-exporter.test.ts`,
      exportRe: /export\s+(?:(?:async\s+)?function|const)\s+(?:exportD1MirrorSnapshot|buildD1MirrorPayload)\b/,
      testRe: /['"/]poly-d1-mirror-exporter(?:\.[cm]?[jt]s)?['"]/,
      title: 'Build Read-Only Cloudflare D1 paper_trades_v3 Mirror Snapshot Exporter',
      evidence: 'Cloudflare Pages MD3 dashboard reads /api/stats from D1 `algo-trader-prod`, but `poly-d1-mirror-exporter.ts` does not yet export read-only SQLite snapshots (settled realized PnL vs open MTM Est.) for D1 sync.',
      diagnosisHint: 'Create `src/desk/paper-recorder/poly-d1-mirror-exporter.ts` (<200 LOC, read-only SQLite, zero writes, zero fabricated numbers) exporting `buildD1MirrorPayload` and `exportD1MirrorSnapshot` + unit tests.',
    },
    {
      id: 'ALPHA-07',
      weight: 20,
      anchorRel: `${PAPER_RECORDER_REL}/sqlite-paper-store.ts`,
      targetRel: `${PAPER_RECORDER_REL}/poly-brier-calibration.ts`,
      testRel: `${PAPER_RECORDER_REL}/__tests__/poly-brier-calibration.test.ts`,
      exportRe: /export\s+(?:(?:async\s+)?function|const)\s+(?:computeBrierCalibration|decomposeBrierScore)\b/,
      testRe: /['"/]poly-brier-calibration(?:\.[cm]?[jt]s)?['"]/,
      title: 'Build Brier Calibration Curve & Murphy Reliability/Resolution Decomposer',
      evidence: 'PolyKit v4 enforces Brier <= 0.18 as a core quant gate, but `poly-brier-calibration.ts` does not yet decompose settled paper trades into Murphy reliability, resolution, uncertainty, and decile calibration bins.',
      diagnosisHint: 'Create `src/desk/paper-recorder/poly-brier-calibration.ts` (<200 LOC, pure deterministic math, zero any) exporting `computeBrierCalibration` and `decomposeBrierScore` + unit tests.',
    },
    {
      id: 'ALPHA-08',
      weight: 20,
      anchorRel: `${PAPER_RECORDER_REL}/poly-cross-venue-transfer-engine.ts`,
      targetRel: `${PAPER_RECORDER_REL}/poly-cross-venue-stress-replay.ts`,
      testRel: `${PAPER_RECORDER_REL}/__tests__/poly-cross-venue-stress-replay.test.ts`,
      exportRe: /export\s+(?:(?:async\s+)?function|const)\s+(?:runCrossVenueStressReplay|evaluateStressShockScenario)\b/,
      testRe: /['"/]poly-cross-venue-stress-replay(?:\.[cm]?[jt]s)?['"]/,
      title: 'Build Deterministic 2.0x Cost-Shock Cross-Venue Stress Replay Harness',
      evidence: 'Frozen OOS validates 1.5x cost-shock, but PolyKit v4 lacks a standalone non-candle 1.0x/1.5x/2.0x fee+slippage+latency stress replay module (`poly-cross-venue-stress-replay.ts`).',
      diagnosisHint: 'Create `src/desk/paper-recorder/poly-cross-venue-stress-replay.ts` (<200 LOC, non-candle L2 only, never edit frozen fixtures) exporting `runCrossVenueStressReplay` and `evaluateStressShockScenario` + unit tests.',
    },
    // Track B — Multi-Asset H3_MAKER Shadow Sleeve (Benchmark-First, Shadow-Only, Stage-Only;
    // gated on frozen `scripts/multi-asset-oos-benchmark.mjs` and existing `multi-asset-live-feed.ts`).
    {
      id: 'H3-MAKER-SHADOW-01',
      weight: 22,
      anchorRel: `${MULTI_ASSET_REL}/multi-asset-live-feed.ts`,
      targetRel: `${MULTI_ASSET_REL}/h3-maker-data-hygiene.ts`,
      testRel: `${MULTI_ASSET_REL}/__tests__/h3-maker-data-hygiene.test.ts`,
      exportRe: /export\s+(?:(?:async\s+)?function|const)\s+(?:sanitizeFundingSnapshot|guardCrossVenuePair)\b/,
      testRe: /['"/]h3-maker-data-hygiene(?:\.[cm]?[jt]s)?['"]/,
      title: 'Track B (H3_MAKER Wave 1): Cross-Venue Funding Data Hygiene & Anti-Self-Hedge Guard',
      evidence: 'Multi-asset shadow ledger recorded a same-venue self-hedge anomaly (SOL-PERP SHORT_HYPERLIQUID_LONG_HYPERLIQUID) and lacks deterministic stale-quote/NaN/venueA!==venueB hygiene.',
      diagnosisHint: 'Create `src/desk/multi-asset/h3-maker-data-hygiene.ts` (<200 LOC, zero any, 100% Paper/Shadow) exporting `sanitizeFundingSnapshot` and `guardCrossVenuePair` (rejecting stale quotes, non-finite rates, and venueA===venueB self-hedges) + deterministic unit tests.',
    },
    {
      id: 'H3-MAKER-SHADOW-02',
      weight: 21,
      anchorRel: `${MULTI_ASSET_REL}/h3-maker-data-hygiene.ts`,
      targetRel: `${MULTI_ASSET_REL}/h3-maker-shadow-engine.ts`,
      testRel: `${MULTI_ASSET_REL}/__tests__/h3-maker-shadow-engine.test.ts`,
      exportRe: /export\s+(?:(?:async\s+)?function|const)\s+(?:evaluateH3MakerOpportunity|simulateH3MakerCarry)\b/,
      testRe: /['"/]h3-maker-shadow-engine(?:\.[cm]?[jt]s)?['"]/,
      title: 'Track B (H3_MAKER Wave 2): Hyperliquid vs Binance Maker Cash-and-Carry Shadow Engine',
      evidence: 'multi-asset-live-feed.ts only models taker fees (3.5/4.0 bps); H3_MAKER requires Maker fill probability (p_fill=0.55), leg-miss penalty, adverse-selection haircut, and liveOrderAuthority=false.',
      diagnosisHint: 'Create `src/desk/multi-asset/h3-maker-shadow-engine.ts` (<200 LOC, zero any, liveOrderAuthority: false) exporting `evaluateH3MakerOpportunity` and `simulateH3MakerCarry`; verify against frozen `node --import tsx scripts/multi-asset-oos-benchmark.mjs` and unit tests.',
    },
    {
      id: 'H3-MAKER-SHADOW-03',
      weight: 19,
      anchorRel: `${MULTI_ASSET_REL}/h3-maker-shadow-engine.ts`,
      targetRel: `${MULTI_ASSET_REL}/h3-maker-tca-toxicity.ts`,
      testRel: `${MULTI_ASSET_REL}/__tests__/h3-maker-tca-toxicity.test.ts`,
      exportRe: /export\s+(?:(?:async\s+)?function|const)\s+(?:evaluateH3MakerCostShock|computeMakerToxicityHaircut)\b/,
      testRe: /['"/]h3-maker-tca-toxicity(?:\.[cm]?[jt]s)?['"]/,
      title: 'Track B (H3_MAKER Wave 3): 2.0x Cost-Shock TCA & VPIN/OBI Toxicity Filter',
      evidence: 'H3_MAKER shadow sleeve needs deterministic 1.0x/1.5x/2.0x cost-shock stress and orderbook toxicity filtering (reference read-only /Users/macbook/trade-bot/src/tree/quantlib/public-sdk.ts) before G13 paper-forward.',
      diagnosisHint: 'Create `src/desk/multi-asset/h3-maker-tca-toxicity.ts` (<200 LOC, zero any, read-only reference to trade-bot) exporting `evaluateH3MakerCostShock` and `computeMakerToxicityHaircut` + deterministic unit tests.',
    },
  ];

  const findings = [];
  const mitigatedIds = [];
  for (const s of specs) {
    const res = checkExtendedMission(cwd, s);
    if (res.mitigated) mitigatedIds.push(s.id);
    else if (res.active) {
      findings.push({
        id: s.id,
        weight: s.weight,
        title: s.title,
        evidence: s.evidence,
        diagnosisHint: s.diagnosisHint,
        targetFiles: [s.targetRel],
        testFile: s.testRel,
      });
    }
  }
  return { findings, mitigatedIds };
}

/**
 * Tier 1 Perpetual Evergreen Dynamic Mission Scanner.
 * Activates automatically whenever Tier 0A + Tier 0B reach 0 so `qwen-code` never idles.
 */
export function discoverEvergreenMissions(cwd, { maxFindings = 6, freezeChores = false } = {}) {
  const dirAbs = path.join(cwd, PAPER_RECORDER_REL);
  if (!fs.existsSync(dirAbs)) return [];

  const tsFiles = fs
    .readdirSync(dirAbs)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts') && !SKIP_EVERGREEN_FILES.has(f))
    .sort();

  const testsDir = path.join(dirAbs, '__tests__');
  const allTestCorpus = fs.existsSync(testsDir)
    ? fs.readdirSync(testsDir).filter((f) => f.endsWith('.test.ts')).map((f) => readTextSafe(path.join(testsDir, f))).join('\n')
    : '';

  const results = [];
  const cap = Math.max(1, Number(maxFindings) || 6);

  // Priority 1 & 2 (TEST/MOD chores) are frozen when live PnL < 0 so qwen-code focuses on Alpha/Invariants
  if (!freezeChores) {
    // Priority 1: Untested runtime module in src/desk/paper-recorder/
    for (const file of tsFiles) {
      if (results.length >= cap) break;
      if (/-types\.ts$/i.test(file)) continue;
      const src = readTextSafe(path.join(dirAbs, file));
      if (!hasRuntimeExport(src)) continue;
      const stem = file.replace(/\.ts$/i, '');
      const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const importedRe = new RegExp(`['"/]${escaped}(?:\\.[cm]?[jt]s)?['"]`);
      if (!importedRe.test(allTestCorpus)) {
        const targetRel = `${PAPER_RECORDER_REL}/${file}`;
        const testRel = `${PAPER_RECORDER_REL}/__tests__/${stem}.test.ts`;
        results.push({
          id: `EVERGREEN-TEST-${toMissionSlug(file)}`,
          weight: 15,
          title: `Add deterministic unit test coverage for ${file}`,
          evidence: `Runtime module \`${targetRel}\` is not imported by any unit test in \`${PAPER_RECORDER_REL}/__tests__/\`.`,
          diagnosisHint: `Write focused unit tests in \`${testRel}\` covering happy paths and edge cases of \`${targetRel}\` without mutating live paper DB or frozen OOS fixtures.`,
          targetFiles: [targetRel, testRel],
          testFile: testRel,
        });
      }
    }

    // Priority 2: Oversized module (> 320 LOC) with proportional excess-LOC weight
    for (const file of tsFiles) {
      if (results.length >= cap) break;
      const targetRel = `${PAPER_RECORDER_REL}/${file}`;
      const lineCount = readTextSafe(path.join(dirAbs, file)).split('\n').length;
      if (lineCount > OVERSIZED_LOC_THRESHOLD) {
        const stem = file.replace(/\.ts$/i, '');
        const weight = 12 + Math.min(20, Math.floor((lineCount - OVERSIZED_LOC_THRESHOLD) / 100));
        results.push({
          id: `EVERGREEN-MOD-${toMissionSlug(file)}`,
          weight,
          title: `Modularize oversized ${file} (${lineCount} LOC > ${OVERSIZED_LOC_THRESHOLD})`,
          evidence: `Module \`${targetRel}\` currently has ${lineCount} lines (threshold ${OVERSIZED_LOC_THRESHOLD} LOC).`,
          diagnosisHint: `Extract cohesive helpers from \`${targetRel}\` into a companion kebab-case module (<200 LOC), keeping 100% public exports, Vitest, typecheck, and Frozen OOS PASS.`,
          targetFiles: [targetRel],
          testFile: `${PAPER_RECORDER_REL}/__tests__/${stem}.test.ts`,
        });
      }
    }
  }

  // Priority 3: Type-safety `: any` / `as any` elimination (ignoring comments & string literals)
  for (const file of tsFiles) {
    if (results.length >= cap) break;
    const targetRel = `${PAPER_RECORDER_REL}/${file}`;
    const codeOnly = stripCommentsAndStrings(readTextSafe(path.join(dirAbs, file)));
    if (/(?::\s*any\b|\bas\s+any\b)/.test(codeOnly)) {
      const stem = file.replace(/\.ts$/i, '');
      results.push({
        id: `EVERGREEN-TYPE-${toMissionSlug(file)}`,
        weight: 10,
        title: `Eliminate unsafe any types in ${file}`,
        evidence: `Module \`${targetRel}\` contains executable \`: any\` or \`as any\` casts.`,
        diagnosisHint: `Replace unsafe \`any\` casts in \`${targetRel}\` with explicit interfaces or \`unknown\` guards; verify typecheck, Vitest, and Frozen OOS.`,
        targetFiles: [targetRel],
        testFile: `${PAPER_RECORDER_REL}/__tests__/${stem}.test.ts`,
      });
    }
  }

  // Priority 4: Implicit Invariant & Counterexample Hunt (only for already-tested modules lacking invariant tests)
  const emittedTargets = new Set(results.flatMap((r) => r.targetFiles || []));
  for (const file of tsFiles) {
    if (results.length >= cap) break;
    if (/-types\.ts$/i.test(file)) continue;
    const targetRel = `${PAPER_RECORDER_REL}/${file}`;
    if (emittedTargets.has(targetRel)) continue;
    const src = readTextSafe(path.join(dirAbs, file));
    if (!hasRuntimeExport(src)) continue;
    const stem = file.replace(/\.ts$/i, '');
    const invTestRel = `${PAPER_RECORDER_REL}/__tests__/${stem}.invariant.test.ts`;
    const mainTestSrc = readTextSafe(path.join(cwd, `${PAPER_RECORDER_REL}/__tests__/${stem}.test.ts`));
    const hasInvariantTest =
      fs.existsSync(path.join(cwd, invTestRel)) || /\binvariant\b|\bproperty[- ]based\b/i.test(mainTestSrc);
    if (!hasInvariantTest) {
      results.push({
        id: `EVERGREEN-INVARIANT-${toMissionSlug(file)}`,
        weight: 8,
        title: `Hunt implicit invariants & counterexamples in ${file}`,
        evidence: `Module \`${targetRel}\` has no dedicated invariant/property test (\`${invTestRel}\`).`,
        diagnosisHint: `3-Step Contract: (1) List all implicit invariants & boundary assumptions in \`${targetRel}\`; (2) Search for counterexamples (NaN, 0/1 bounds, cross-side leakage, negative size); (3) Lock them with deterministic invariant/property tests in \`${invTestRel}\` and verify tsc + vitest + Frozen OOS.`,
        targetFiles: [targetRel, invTestRel],
        testFile: invTestRel,
      });
    }
  }

  return results;
}
