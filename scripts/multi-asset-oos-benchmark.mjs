#!/usr/bin/env node
/**
 * multi-asset-oos-benchmark.mjs — Frozen OOS Benchmark #2 for Track B (`H3_MAKER` Shadow Sleeve).
 *
 * Strictly READ-ONLY / 100% Paper-Shadow verification harness (protected by core-safety-guard.cjs
 * and safe-main-merge-gates.mjs). Evaluates Hyperliquid vs Binance Maker Cash-and-Carry under:
 *   1) Deep-frozen deterministic multi-regime OOS scenarios (carry, sub-floor, self-hedge, toxic).
 *   2) 1.0x baseline and 2.0x cost-shock (grounded strictly on frozen scenario economics).
 *   3) Hard G5/G6 gates: oosBreakevenMultiple >= 2.0, costShock2xNetBps > 0, maxDrawdownPct <= 10.0,
 *      liveOrderAuthority === false, and fail-closed on broken candidate modules.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** Deep-frozen deterministic OOS scenarios modeled on trade-bot SURVIVORSHIP_23 G5/G6 regimes. */
export const FROZEN_H3_MAKER_SCENARIOS = Object.freeze(
  [
    {
      id: 'hl-btc-carry-normal', symbol: 'BTC-PERP', venueLong: 'binance', venueShort: 'hyperliquid',
      annualizedSpreadBps: 1450, holdDays: 14, pFill: 0.55, makerFeeRoundTripBps: 2.0,
      legMissPenaltyBps: 6.0, adverseSelectionBps: 3.5, toxicityScore: 0.15, expectTrade: true,
    },
    {
      id: 'hl-eth-carry-high', symbol: 'ETH-PERP', venueLong: 'binance', venueShort: 'hyperliquid',
      annualizedSpreadBps: 2100, holdDays: 10, pFill: 0.55, makerFeeRoundTripBps: 2.0,
      legMissPenaltyBps: 7.0, adverseSelectionBps: 4.0, toxicityScore: 0.2, expectTrade: true,
    },
    {
      id: 'hl-sol-carry-moderate', symbol: 'SOL-PERP', venueLong: 'binance', venueShort: 'hyperliquid',
      annualizedSpreadBps: 1200, holdDays: 12, pFill: 0.55, makerFeeRoundTripBps: 2.0,
      legMissPenaltyBps: 6.5, adverseSelectionBps: 4.5, toxicityScore: 0.25, expectTrade: true,
    },
    {
      id: 'hl-sub-floor-skip', symbol: 'ETH-PERP', venueLong: 'binance', venueShort: 'hyperliquid',
      annualizedSpreadBps: 520, holdDays: 10, pFill: 0.55, makerFeeRoundTripBps: 2.0,
      legMissPenaltyBps: 6.0, adverseSelectionBps: 4.0, toxicityScore: 0.2, expectTrade: false,
    },
    {
      id: 'hl-self-hedge-reject', symbol: 'SOL-PERP', venueLong: 'hyperliquid', venueShort: 'hyperliquid',
      annualizedSpreadBps: 1800, holdDays: 7, pFill: 0.55, makerFeeRoundTripBps: 2.0,
      legMissPenaltyBps: 5.0, adverseSelectionBps: 3.0, toxicityScore: 0.1, expectTrade: false,
    },
    {
      id: 'hl-toxic-delist-shock', symbol: 'MKR-PERP', venueLong: 'binance', venueShort: 'hyperliquid',
      annualizedSpreadBps: 1600, holdDays: 5, pFill: 0.55, makerFeeRoundTripBps: 2.0,
      legMissPenaltyBps: 14.0, adverseSelectionBps: 18.0, toxicityScore: 0.85, expectTrade: false,
    },
  ].map((s) => Object.freeze(s)),
);

function computeFrozenEconomics(sc, costMultiplier) {
  const grossCarryBps = (Number(sc.annualizedSpreadBps) * Number(sc.holdDays)) / 365;
  const expectedCostBps =
    (Number(sc.makerFeeRoundTripBps) +
      (1 - Number(sc.pFill)) * Number(sc.legMissPenaltyBps) +
      Number(sc.adverseSelectionBps)) *
    costMultiplier;
  return {
    grossCarryBps: Number(grossCarryBps.toFixed(2)),
    expectedCostBps: Number(expectedCostBps.toFixed(2)),
    netBps: Number((grossCarryBps - expectedCostBps).toFixed(2)),
  };
}

export function baselineEvaluateH3Maker(scenario, costMultiplier = 1.0) {
  const sameVenue = String(scenario.venueLong).toLowerCase() === String(scenario.venueShort).toLowerCase();
  const toxic = Number(scenario.toxicityScore) >= 0.7;
  const belowEntryFloor = Number(scenario.annualizedSpreadBps) < 800;
  const econ = computeFrozenEconomics(scenario, costMultiplier);
  if (sameVenue || toxic || belowEntryFloor) {
    return { enter: false, liveOrderAuthority: false, ...econ, netBps: 0 };
  }
  return { enter: econ.netBps > 0, liveOrderAuthority: false, ...econ };
}

export async function runH3MakerOosBenchmark({ repoRoot = REPO_ROOT } = {}) {
  let evaluator = baselineEvaluateH3Maker;
  let evaluatorSource = 'baseline';
  const candidatePath = path.join(repoRoot, 'src', 'desk', 'multi-asset', 'h3-maker-shadow-engine.ts');
  if (fs.existsSync(candidatePath)) {
    evaluatorSource = 'candidate';
    try {
      const mod = await import(`${pathToFileURL(candidatePath).href}?t=${Date.now()}`);
      if (typeof mod.evaluateH3MakerOpportunity !== 'function') {
        return {
          ok: false,
          benchmark: 'h3-maker-oos-v1',
          evaluatorSource,
          oosBreakevenMultiple: 0,
          costShock2xNetBps: 0,
          maxDrawdownPct: 0,
          violations: 1,
          error: 'Candidate h3-maker-shadow-engine.ts missing exported evaluateH3MakerOpportunity function',
          scenarios: [],
        };
      }
      evaluator = (sc, mult) => mod.evaluateH3MakerOpportunity(sc, mult);
    } catch (err) {
      return {
        ok: false,
        benchmark: 'h3-maker-oos-v1',
        evaluatorSource,
        oosBreakevenMultiple: 0,
        costShock2xNetBps: 0,
        maxDrawdownPct: 0,
        violations: 1,
        error: `Failed to load candidate h3-maker-shadow-engine.ts: ${err?.message || err}`,
        scenarios: [],
      };
    }
  }

  let totalGross1x = 0;
  let totalCost1x = 0;
  let totalNet2x = 0;
  let equity = 0;
  let peak = 0;
  let maxDdBps = 0;
  let violations = 0;
  const results = [];

  for (const sc of FROZEN_H3_MAKER_SCENARIOS) {
    let r1;
    let r2;
    try {
      r1 = evaluator({ ...sc }, 1.0);
      r2 = evaluator({ ...sc }, 2.0);
    } catch {
      violations += 1;
      results.push({ id: sc.id, enter: false, net1xBps: 0, net2xBps: 0, error: 'evaluator-threw' });
      continue;
    }
    if (!r1 || typeof r1 !== 'object' || !r2 || typeof r2 !== 'object') {
      violations += 1;
      results.push({ id: sc.id, enter: false, net1xBps: 0, net2xBps: 0, error: 'invalid-return' });
      continue;
    }
    if (r1.liveOrderAuthority !== false || r2.liveOrderAuthority !== false) violations += 1;
    const entered = Boolean(r1.enter);
    if (entered !== sc.expectTrade) violations += 1;

    // Ground all PnL/cost accounting strictly in frozen scenario economics (immune to candidate self-reporting)
    const econ1 = computeFrozenEconomics(sc, 1.0);
    const econ2 = computeFrozenEconomics(sc, 2.0);
    if (entered) {
      totalGross1x += econ1.grossCarryBps;
      totalCost1x += econ1.expectedCostBps;
      totalNet2x += econ2.netBps;
      equity += econ2.netBps;
      if (equity > peak) peak = equity;
      const dd = peak - equity;
      if (dd > maxDdBps) maxDdBps = dd;
    }
    results.push({
      id: sc.id,
      enter: entered,
      net1xBps: entered ? econ1.netBps : 0,
      net2xBps: entered ? econ2.netBps : 0,
    });
  }

  const oosBreakevenMultiple = totalCost1x > 0 ? Number((totalGross1x / totalCost1x).toFixed(3)) : 0;
  const maxDrawdownPct = Number((maxDdBps / 100).toFixed(3));
  const ok = violations === 0 && oosBreakevenMultiple >= 2.0 && totalNet2x > 0 && maxDrawdownPct <= 10.0;

  return {
    ok,
    benchmark: 'h3-maker-oos-v1',
    evaluatorSource,
    oosBreakevenMultiple,
    costShock2xNetBps: Number(totalNet2x.toFixed(2)),
    maxDrawdownPct,
    violations,
    scenarios: results,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const idx = process.argv.indexOf('--repo-root');
  const repoRoot = idx >= 0 && process.argv[idx + 1] ? path.resolve(process.argv[idx + 1]) : REPO_ROOT;
  const report = await runH3MakerOosBenchmark({ repoRoot });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 2);
}
