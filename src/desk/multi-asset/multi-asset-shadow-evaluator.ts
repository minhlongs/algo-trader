/**
 * multi-asset-shadow-evaluator.ts — Read-Only OOS Mark-to-Market & 1.5x Stress Evaluator (< 180 LOC).
 *
 * Evaluates isolated `data/multi-asset-shadow-ledger.jsonl` entries strictly in 100% Paper Mode:
 *  - Sleeve B (`CEX_PERP_FUNDING`): `netAnnualYield` already nets 1.0x fees + borrow drag;
 *    1.5x cost-shock applies an incremental +0.5x round-trip taker fee drag.
 *  - Sleeve C (`CEX_STATARB_PAIRS`): directional ratio return matched strictly by `instrument`
 *    (`currentPairRatios[e.instrument]`) minus 1.0x / 1.5x round-trip taker fees.
 *  - Hard Pre-Live Gate per sleeve: `settledCount >= 30 && netPnlUsd > 0 && stress15xPnlUsd > 0`.
 */

import {
  readShadowLedgerEntries,
  type MultiAssetShadowEntry,
} from './multi-asset-shadow-ledger';
export { readShadowLedgerEntries };

export type SleeveGateStatus = 'PASS' | 'NEED_MORE_SAMPLES' | 'FAIL_NET_PNL' | 'FAIL_STRESS_15X';

export interface SleeveOosScorecard {
  readonly sleeve: 'CEX_PERP_FUNDING' | 'CEX_STATARB_PAIRS';
  readonly totalRecorded: number;
  readonly settledCount: number;
  readonly openCount: number;
  readonly skippedUnpriced: number;
  readonly winRate: number;
  readonly netPnlUsd: number;
  readonly stress15xPnlUsd: number;
  readonly gateStatus: SleeveGateStatus;
}

export interface MultiAssetOosReport {
  readonly timestampIso: string;
  readonly liveTradingEnabled: false;
  readonly totalEntries: number;
  readonly currentPairRatios: Readonly<Record<string, number>>;
  readonly sleeves: readonly SleeveOosScorecard[];
  readonly allGatesPassed: boolean;
}

const MIN_SETTLE_HOURS_FUNDING = 8;
const MIN_SETTLE_HOURS_STATARB = 4;
const MAX_CARRY_HORIZON_HOURS = 72;
const BASE_ROUNDTRIP_FEE = 0.0015; // 15 bps across 2 legs (entry + exit)
const INCREMENTAL_STRESS_FEE_MULT = 0.5; // +0.5x shock on top of net-of-1.0x-fee yield
const STRESS_MULTIPLIER = 1.5;
const MIN_OOS_SAMPLES = 30;

function parseEntryApr(entry: MultiAssetShadowEntry): number | null {
  if (typeof entry.entryNetAnnualYield === 'number' && Number.isFinite(entry.entryNetAnnualYield)) {
    return entry.entryNetAnnualYield;
  }
  const m = /netAPR=(-?\d+(?:\.\d+)?)%/.exec(String(entry.metricSummary ?? ''));
  if (!m) return null;
  const pct = Number(m[1]);
  return Number.isFinite(pct) ? pct / 100 : null;
}

function classifyGate(settled: number, netPnl: number, stressPnl: number): SleeveGateStatus {
  if (settled < MIN_OOS_SAMPLES) return 'NEED_MORE_SAMPLES';
  if (netPnl <= 0) return 'FAIL_NET_PNL';
  if (stressPnl <= 0) return 'FAIL_STRESS_15X';
  return 'PASS';
}

function sanitizePairRatios(input?: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  if (!input) return out;
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}

export function evaluateShadowLedgerOos(
  entries: readonly MultiAssetShadowEntry[],
  opts?: { readonly nowMs?: number; readonly currentPairRatios?: Readonly<Record<string, number>> },
): MultiAssetOosReport {
  const nowMs = opts?.nowMs ?? Date.now();
  const ratios = sanitizePairRatios(opts?.currentPairRatios);
  const sleeves: Array<'CEX_PERP_FUNDING' | 'CEX_STATARB_PAIRS'> = ['CEX_PERP_FUNDING', 'CEX_STATARB_PAIRS'];

  const cards: SleeveOosScorecard[] = sleeves.map((sleeve) => {
    const rows = entries.filter((e) => e.sleeve === sleeve);
    let settledCount = 0;
    let openCount = 0;
    let skippedUnpriced = 0;
    let wins = 0;
    let netPnlUsd = 0;
    let stress15xPnlUsd = 0;

    for (const e of rows) {
      const tsMs = Date.parse(String(e.timestampIso ?? ''));
      const notional = Number(e.notionalPaperUsd);
      if (!Number.isFinite(tsMs) || tsMs > nowMs || !Number.isFinite(notional) || notional <= 0) {
        skippedUnpriced += 1;
        continue;
      }
      const hoursHeld = (nowMs - tsMs) / 3_600_000;
      const minHours = sleeve === 'CEX_PERP_FUNDING' ? MIN_SETTLE_HOURS_FUNDING : MIN_SETTLE_HOURS_STATARB;
      if (hoursHeld < minHours) {
        openCount += 1;
        continue;
      }

      if (sleeve === 'CEX_PERP_FUNDING') {
        const netApr = parseEntryApr(e);
        if (netApr === null) {
          skippedUnpriced += 1;
          continue;
        }
        const effHours = Math.min(hoursHeld, MAX_CARRY_HORIZON_HOURS);
        const net = notional * netApr * (effHours / 8760);
        const stress = net - notional * BASE_ROUNDTRIP_FEE * INCREMENTAL_STRESS_FEE_MULT;
        settledCount += 1;
        if (net > 0) wins += 1;
        netPnlUsd += net;
        stress15xPnlUsd += stress;
      } else {
        const currentRatio = ratios[e.instrument];
        const entryRatio = Number(e.entryPairRatio);
        if (currentRatio === undefined || !Number.isFinite(entryRatio) || entryRatio <= 0) {
          skippedUnpriced += 1;
          continue;
        }
        const rawReturn = (currentRatio - entryRatio) / entryRatio;
        const dirSign = e.direction === 'SHORT_SPREAD' ? -1 : e.direction === 'LONG_SPREAD' ? 1 : 0;
        if (dirSign === 0) {
          skippedUnpriced += 1;
          continue;
        }
        const gross = notional * rawReturn * dirSign;
        const net = gross - notional * BASE_ROUNDTRIP_FEE;
        const stress = gross - notional * BASE_ROUNDTRIP_FEE * STRESS_MULTIPLIER;
        settledCount += 1;
        if (net > 0) wins += 1;
        netPnlUsd += net;
        stress15xPnlUsd += stress;
      }
    }

    const rNet = Math.round(netPnlUsd * 100) / 100 || 0;
    const rStress = Math.round(stress15xPnlUsd * 100) / 100 || 0;
    const winRate = settledCount > 0 ? Math.round((wins / settledCount) * 1000) / 1000 : 0;
    return {
      sleeve,
      totalRecorded: rows.length,
      settledCount,
      openCount,
      skippedUnpriced,
      winRate,
      netPnlUsd: rNet,
      stress15xPnlUsd: rStress,
      gateStatus: classifyGate(settledCount, rNet, rStress),
    };
  });

  return {
    timestampIso: new Date(nowMs).toISOString(),
    liveTradingEnabled: false,
    totalEntries: entries.length,
    currentPairRatios: ratios,
    sleeves: cards,
    allGatesPassed: cards.every((c) => c.gateStatus === 'PASS'),
  };
}

export function formatMultiAssetOosScorecard(report: MultiAssetOosReport): string {
  const lines = [
    `MULTI-ASSET SHADOW OOS SCORECARD (100% PAPER | total=${report.totalEntries} | allGates=${report.allGatesPassed ? 'PASS' : 'HOLD'})`,
  ];
  for (const s of report.sleeves) {
    const skipStr = s.skippedUnpriced > 0 ? ` skip=${s.skippedUnpriced}` : '';
    lines.push(
      `${s.sleeve}: settled=${s.settledCount}/${MIN_OOS_SAMPLES} open=${s.openCount}${skipStr} winRate=${(s.winRate * 100).toFixed(1)}% net=$${s.netPnlUsd.toFixed(2)} stress1.5x=$${s.stress15xPnlUsd.toFixed(2)} [${s.gateStatus}]`,
    );
  }
  return lines.join('\n');
}
