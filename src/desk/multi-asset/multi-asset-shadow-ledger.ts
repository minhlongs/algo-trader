/**
 * multi-asset-shadow-ledger.ts — Isolated Paper Shadow Ledger & Cockpit Summary (< 200 LOC).
 *
 * Strictly 100% Paper Mode (`$0` real capital, `liveTradingEnabled: false`):
 *  - Appends actionable Sleeve B (`CEX_PERP_FUNDING`) and Sleeve C (`CEX_STATARB_PAIRS`) signals
 *    to an isolated JSONL file (`data/multi-asset-shadow-ledger.jsonl`), never mutating `paper-trades.db`.
 *  - Refuses `DEMO_FIXTURE` scans so synthetic fixtures can never pollute the shadow ledger.
 *  - Enforces a 60-minute deduplication cooldown per `(sleeve, instrument, direction)` key.
 *  - Exposes read-only `readMultiAssetCockpitSummary()` with 1h staleness guard for Bloomberg Cockpit.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MultiAssetScanResult } from './multi-asset-sleeve-router';

export interface MultiAssetShadowEntry {
  readonly id: string;
  readonly timestampIso: string;
  readonly liveTradingEnabled: false;
  readonly mode: 'SHADOW_PAPER';
  readonly dataMode: 'LIVE_PUBLIC_FEED' | 'INPUT_SNAPSHOT';
  readonly sleeve: 'CEX_PERP_FUNDING' | 'CEX_STATARB_PAIRS';
  readonly instrument: string;
  readonly direction: string;
  readonly notionalPaperUsd: number;
  readonly regimeState: string;
  readonly metricSummary: string;
  readonly entryNetAnnualYield?: number;
  readonly entryPairRatio?: number;
  readonly entryZScore?: number;
}

export interface MultiAssetShadowRecordResult {
  readonly recorded: readonly MultiAssetShadowEntry[];
  readonly skippedDuplicates: number;
  readonly ledgerPath: string;
}

export interface MultiAssetCockpitSummary {
  readonly available: boolean;
  readonly stale: boolean;
  readonly dataMode: string;
  readonly regimeState: string;
  readonly actionableCount: number;
  readonly fundingSummary: string;
  readonly statArbSummary: string;
  readonly shadowTradeCount: number;
  readonly updatedAt: string;
}

const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;
const SNAPSHOT_STALE_MS = 60 * 60 * 1000;

export function readShadowLedgerEntries(ledgerPath: string): MultiAssetShadowEntry[] {
  try {
    if (!fs.existsSync(ledgerPath)) return [];
    const raw = fs.readFileSync(ledgerPath, 'utf8');
    const out: MultiAssetShadowEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<MultiAssetShadowEntry>;
        if (parsed && typeof parsed.sleeve === 'string' && typeof parsed.instrument === 'string') {
          out.push(parsed as MultiAssetShadowEntry);
        }
      } catch {
        // Skip corrupted partial line safely
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function recordMultiAssetShadowSignals(
  scan: MultiAssetScanResult,
  ledgerPath: string,
  opts?: { readonly nowMs?: number; readonly cooldownMs?: number },
): MultiAssetShadowRecordResult {
  if (scan.dataMode === 'DEMO_FIXTURE') {
    throw new Error('Refusing to record DEMO_FIXTURE signals into multi-asset shadow ledger');
  }
  const nowMs = opts?.nowMs ?? Date.now();
  const cooldownMs = Math.max(0, opts?.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  const existing = readShadowLedgerEntries(ledgerPath);
  const candidates: MultiAssetShadowEntry[] = [];

  const fundingBudget = scan.allocation.sleeves.find((s) => s.sleeve === 'CEX_PERP_FUNDING');
  if (
    scan.fundingBasis?.status === 'EXECUTE' &&
    fundingBudget?.mode === 'ACTIVE' &&
    Number.isFinite(fundingBudget.maxPaperStakeUsd) &&
    fundingBudget.maxPaperStakeUsd > 0
  ) {
    const aprText = Number.isFinite(scan.fundingBasis.netAnnualYield)
      ? `${(scan.fundingBasis.netAnnualYield * 100).toFixed(1)}%`
      : 'n/a';
    candidates.push({
      id: `ma-fund-${nowMs}`,
      timestampIso: new Date(nowMs).toISOString(),
      liveTradingEnabled: false,
      mode: 'SHADOW_PAPER',
      dataMode: scan.dataMode,
      sleeve: 'CEX_PERP_FUNDING',
      instrument: scan.fundingBasis.symbol,
      direction: `SHORT_${scan.fundingBasis.shortVenueId.toUpperCase()}_LONG_${scan.fundingBasis.longVenueId.toUpperCase()}`,
      notionalPaperUsd: fundingBudget.maxPaperStakeUsd,
      regimeState: scan.regime.state,
      metricSummary: `netAPR=${aprText}`,
      entryNetAnnualYield: Number.isFinite(scan.fundingBasis.netAnnualYield) ? scan.fundingBasis.netAnnualYield : undefined,
    });
  }

  const pairBudget = scan.allocation.sleeves.find((s) => s.sleeve === 'CEX_STATARB_PAIRS');
  if (
    scan.statArbPair.signal !== 'NEUTRAL' &&
    pairBudget?.mode === 'ACTIVE' &&
    Number.isFinite(pairBudget.maxPaperStakeUsd) &&
    pairBudget.maxPaperStakeUsd > 0
  ) {
    candidates.push({
      id: `ma-pair-${nowMs}`,
      timestampIso: new Date(nowMs).toISOString(),
      liveTradingEnabled: false,
      mode: 'SHADOW_PAPER',
      dataMode: scan.dataMode,
      sleeve: 'CEX_STATARB_PAIRS',
      instrument: scan.statArbPair.pair,
      direction: scan.statArbPair.signal,
      notionalPaperUsd: pairBudget.maxPaperStakeUsd,
      regimeState: scan.regime.state,
      metricSummary: `z=${scan.statArbPair.zScore} beta=${scan.statArbPair.beta}`,
      entryPairRatio: scan.latestPairRatio,
      entryZScore: Number.isFinite(scan.statArbPair.zScore) ? scan.statArbPair.zScore : undefined,
    });
  }

  const recorded: MultiAssetShadowEntry[] = [];
  let skippedDuplicates = 0;
  for (const c of candidates) {
    const isDup = existing.some((e) => {
      if (e.sleeve !== c.sleeve || e.instrument !== c.instrument || e.direction !== c.direction) return false;
      const prevMs = Date.parse(e.timestampIso);
      return Number.isFinite(prevMs) && Math.abs(nowMs - prevMs) < cooldownMs;
    });
    if (isDup) {
      skippedDuplicates += 1;
      continue;
    }
    recorded.push(c);
  }

  if (recorded.length > 0) {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    try {
      if (fs.existsSync(ledgerPath) && fs.statSync(ledgerPath).size >= 2 * 1024 * 1024) {
        fs.renameSync(ledgerPath, `${ledgerPath}.1`);
      }
    } catch {
      // Non-fatal 90-day log rotation
    }
    const lines = `${recorded.map((r) => JSON.stringify(r)).join('\n')}\n`;
    fs.appendFileSync(ledgerPath, lines, 'utf8');
  }

  return { recorded, skippedDuplicates, ledgerPath };
}

export function readMultiAssetCockpitSummary(dataDir: string, nowMs = Date.now()): MultiAssetCockpitSummary | undefined {
  const latestPath = path.join(dataDir, 'multi-asset-latest.json');
  if (!fs.existsSync(latestPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(latestPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const raw = parsed as Partial<MultiAssetScanResult>;
    const updatedAt = typeof raw.timestampIso === 'string' ? raw.timestampIso : '';
    const tsMs = Date.parse(updatedAt);
    const stale = !Number.isFinite(tsMs) || nowMs - tsMs > SNAPSHOT_STALE_MS;
    const fb = raw.fundingBasis && typeof raw.fundingBasis === 'object' ? raw.fundingBasis : null;
    const sa = raw.statArbPair && typeof raw.statArbPair === 'object' ? raw.statArbPair : null;
    const aprVal = fb ? Number(fb.netAnnualYield) : Number.NaN;
    const aprStr = Number.isFinite(aprVal) ? `${(aprVal * 100).toFixed(1)}% APR` : 'n/a';
    const zVal = sa ? Number(sa.zScore) : Number.NaN;
    const ledgerPath = path.join(dataDir, 'multi-asset-shadow-ledger.jsonl');
    const shadowTradeCount = readShadowLedgerEntries(ledgerPath).length;
    return {
      available: true,
      stale,
      dataMode: typeof raw.dataMode === 'string' ? raw.dataMode : 'UNKNOWN',
      regimeState: typeof raw.regime?.state === 'string' ? raw.regime.state : 'UNKNOWN',
      actionableCount: Number.isFinite(Number(raw.actionableCount)) ? Number(raw.actionableCount) : 0,
      fundingSummary: fb
        ? `${String(fb.symbol ?? 'n/a')} ${String(fb.status ?? 'n/a')} ${aprStr}`
        : 'n/a',
      statArbSummary: sa
        ? `${String(sa.pair ?? 'n/a')} ${String(sa.signal ?? 'n/a')} z=${Number.isFinite(zVal) ? zVal : 'n/a'}`
        : 'n/a',
      shadowTradeCount,
      updatedAt,
    };
  } catch {
    return undefined;
  }
}
