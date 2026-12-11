import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PaperTradeRow, SqlitePaperStore } from './sqlite-paper-store';

export const PROOF_MIN_DECIDED_TRADES = 150;
export const PROOF_MIN_STATISTICAL_N = 30;
export const PROOF_MIN_L2_DAYS = 30;
const LEGACY_STRATEGIES = new Set(['qwen4-cli-desk', 'legacy', 'endgame-v2', 'qwen-calibration-v1']);
const PAGE_SIZE = 10_000;

export type PolyProfitProofVerdict =
  | 'PROVEN_PROFITABLE'
  | 'EARLY_POSITIVE_UNPROVEN'
  | 'INSUFFICIENT_SAMPLE_NOT_YET_PROVEN'
  | 'NET_NEGATIVE_STOP_AND_RECALIBRATE';

export interface StrategyArmProofSummary {
  readonly strategy: string;
  readonly isLegacy: boolean;
  readonly total: number;
  readonly open: number;
  readonly closed: number;
  readonly unpricedClosed: number;
  readonly wins: number;
  readonly losses: number;
  readonly breakevens: number;
  readonly winRate: number;
  readonly closedPnlUsd: number;
  readonly openMtmPnlUsd: number;
  readonly combinedPnlUsd: number;
  readonly openWithClvCount: number;
  readonly openPositiveClvCount: number;
  readonly meanClvBps: number | null;
  readonly exitReasons: Record<string, number>;
}

export interface PolyProfitProofReport {
  readonly dbPath: string;
  readonly l2Dir: string;
  readonly l2FileCount: number;
  readonly l2DistinctDays: number;
  readonly verdict: PolyProfitProofVerdict;
  readonly allActiveClosed: number;
  readonly allActiveUnpricedClosed: number;
  readonly allActiveWins: number;
  readonly allActiveLosses: number;
  readonly allActiveBreakevens: number;
  readonly allActiveClosedPnlUsd: number;
  readonly allActiveOpen: number;
  readonly allActiveOpenMtmPnlUsd: number;
  readonly allActiveCombinedPnlUsd: number;
  readonly shadowCount: number;
  readonly otherModeCount: number;
  readonly legacyClosedCount: number;
  readonly legacyClosedPnlUsd: number;
  readonly modernClosedCount: number;
  readonly modernUnpricedClosedCount: number;
  readonly modernWins: number;
  readonly modernLosses: number;
  readonly modernBreakevens: number;
  readonly modernClosedPnlUsd: number;
  readonly modernOpenMtmPnlUsd: number;
  readonly modernCombinedPnlUsd: number;
  readonly modernOpenWithClvCount: number;
  readonly modernOpenPositiveClvCount: number;
  readonly meanModernClosedPnlUsd: number | null;
  readonly modernClosedLower95Usd: number | null;
  readonly lowEntryEarlyStopLossCount: number;
  readonly lowEntryEarlyStopLossPnlUsd: number;
  readonly byStrategy: readonly StrategyArmProofSummary[];
  readonly reasons: readonly string[];
}

function round2(n: number): number {
  const rounded = Number(n.toFixed(2));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isLegacyTrade(row: PaperTradeRow): boolean {
  const source = typeof row.source === 'string' ? row.source.trim().toLowerCase() : '';
  const strategy = typeof row.strategy === 'string' ? row.strategy.trim().toLowerCase() : '';
  return source === 'legacy' || LEGACY_STRATEGIES.has(strategy);
}

function isValidIsoDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === dateStr;
}

/**
 * Loads all trade rows in `SqlitePaperStore` without silently truncating ledgers >100k rows.
 */
export function loadAllTradesFromStore(store: SqlitePaperStore): PaperTradeRow[] {
  const out: PaperTradeRow[] = [];
  let offset = 0;
  for (;;) {
    const batch = store.list({ mode: 'all', limit: PAGE_SIZE, offset });
    out.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    offset += batch.length;
  }
  return out;
}

/**
 * Counts non-empty `.jsonl`, `.jsonl.gz`, and `.wal` capture files and distinct UTC `YYYY-MM-DD`
 * dates in `l2Dir`. Uses filename dates when valid UTC calendar dates, else file `mtimeMs`.
 */
export function scanObservedL2Coverage(
  l2Dir: string,
  options: { readonly requireExists?: boolean } = {},
): {
  readonly l2FileCount: number;
  readonly l2DistinctDays: number;
} {
  if (!fs.existsSync(l2Dir)) {
    if (options.requireExists) {
      throw new Error(`L2 directory does not exist: ${l2Dir}`);
    }
    return { l2FileCount: 0, l2DistinctDays: 0 };
  }
  const dirStat = fs.statSync(l2Dir);
  if (!dirStat.isDirectory()) {
    throw new Error(`L2 path is not a directory: ${l2Dir}`);
  }

  const entries = fs
    .readdirSync(l2Dir)
    .filter((name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.gz') || name.endsWith('.wal'));
  const days = new Set<string>();
  const datePattern = /(\d{4}-\d{2}-\d{2})/;
  let l2FileCount = 0;

  for (const name of entries) {
    const fullPath = path.join(l2Dir, name);
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size <= 0) continue;

    l2FileCount += 1;
    const match = datePattern.exec(name);
    if (match?.[1] && isValidIsoDate(match[1])) {
      days.add(match[1]);
      continue;
    }
    days.add(new Date(stat.mtimeMs).toISOString().slice(0, 10));
  }

  return { l2FileCount, l2DistinctDays: days.size };
}

export function evaluatePolyProfitProof(params: {
  readonly trades: readonly PaperTradeRow[];
  readonly dbPath: string;
  readonly l2Dir: string;
  readonly l2Coverage?: { readonly l2FileCount: number; readonly l2DistinctDays: number };
}): PolyProfitProofReport {
  const { trades, dbPath, l2Dir } = params;
  const { l2FileCount, l2DistinctDays } = params.l2Coverage ?? scanObservedL2Coverage(l2Dir);

  const activeTrades: PaperTradeRow[] = [];
  let shadowCount = 0;
  let otherModeCount = 0;
  for (const row of trades) {
    const mode = row.mode ?? 'active';
    if (mode === 'active') activeTrades.push(row);
    else if (mode === 'shadow') shadowCount += 1;
    else otherModeCount += 1;
  }

  let allActiveClosed = 0;
  let allActiveUnpricedClosed = 0;
  let allActiveWins = 0;
  let allActiveLosses = 0;
  let allActiveBreakevens = 0;
  let allActiveClosedPnl = 0;
  let allActiveOpen = 0;
  let allActiveOpenMtm = 0;

  let legacyClosedCount = 0;
  let legacyClosedPnl = 0;

  const modernClosedPnls: number[] = [];
  let modernUnpricedClosedCount = 0;
  let modernWins = 0;
  let modernLosses = 0;
  let modernBreakevens = 0;
  let modernClosedPnl = 0;
  let modernOpenMtm = 0;
  let modernOpenWithClvCount = 0;
  let modernOpenPositiveClvCount = 0;

  let lowEntryEarlyStopLossCount = 0;
  let lowEntryEarlyStopLossPnl = 0;

  const armBuckets = new Map<
    string,
    {
      isLegacy: boolean;
      total: number;
      open: number;
      closed: number;
      unpricedClosed: number;
      wins: number;
      losses: number;
      breakevens: number;
      closedPnl: number;
      openMtm: number;
      openWithClv: number;
      openPositiveClv: number;
      clvValues: number[];
      exitReasons: Record<string, number>;
    }
  >();

  for (const row of activeTrades) {
    const legacy = isLegacyTrade(row);
    const armKey =
      (typeof row.strategy === 'string' ? row.strategy.trim().toLowerCase() : '') || 'unknown';
    let arm = armBuckets.get(armKey);
    if (!arm) {
      arm = {
        isLegacy: legacy,
        total: 0,
        open: 0,
        closed: 0,
        unpricedClosed: 0,
        wins: 0,
        losses: 0,
        breakevens: 0,
        closedPnl: 0,
        openMtm: 0,
        openWithClv: 0,
        openPositiveClv: 0,
        clvValues: [],
        exitReasons: {},
      };
      armBuckets.set(armKey, arm);
    } else if (legacy) {
      arm.isLegacy = true;
    }

    arm.total += 1;
    if (typeof row.clv_bps === 'number' && Number.isFinite(row.clv_bps)) {
      arm.clvValues.push(row.clv_bps);
    }

    if (row.status === 'closed') {
      const reason = (typeof row.exit_reason === 'string' ? row.exit_reason.trim() : '') || 'unknown';
      arm.exitReasons[reason] = (arm.exitReasons[reason] ?? 0) + 1;

      if (typeof row.pnl !== 'number' || !Number.isFinite(row.pnl)) {
        allActiveUnpricedClosed += 1;
        arm.unpricedClosed += 1;
        if (!legacy) {
          modernUnpricedClosedCount += 1;
        }
        continue;
      }

      const pnl = row.pnl;
      allActiveClosed += 1;
      allActiveClosedPnl += pnl;
      arm.closed += 1;
      arm.closedPnl += pnl;

      if (pnl > 0) {
        allActiveWins += 1;
        arm.wins += 1;
      } else if (pnl < 0) {
        allActiveLosses += 1;
        arm.losses += 1;
      } else {
        allActiveBreakevens += 1;
        arm.breakevens += 1;
      }

      if (legacy) {
        legacyClosedCount += 1;
        legacyClosedPnl += pnl;
      } else {
        modernClosedPnls.push(pnl);
        modernClosedPnl += pnl;
        if (pnl > 0) modernWins += 1;
        else if (pnl < 0) modernLosses += 1;
        else modernBreakevens += 1;

        const isResolvedOnChain =
          reason === 'clob-resolved' || Boolean(row.resolution_source?.trim());
        if (row.entry_price < 0.3 && !isResolvedOnChain && pnl < 0) {
          lowEntryEarlyStopLossCount += 1;
          lowEntryEarlyStopLossPnl += pnl;
        }
      }
    } else {
      const mtm = typeof row.mtm_pnl === 'number' && Number.isFinite(row.mtm_pnl) ? row.mtm_pnl : 0;
      allActiveOpen += 1;
      allActiveOpenMtm += mtm;
      arm.open += 1;
      arm.openMtm += mtm;

      if (typeof row.clv_bps === 'number' && Number.isFinite(row.clv_bps)) {
        arm.openWithClv += 1;
        if (row.clv_bps > 0) arm.openPositiveClv += 1;
        if (!legacy) {
          modernOpenWithClvCount += 1;
          if (row.clv_bps > 0) modernOpenPositiveClvCount += 1;
        }
      }
      if (!legacy) {
        modernOpenMtm += mtm;
      }
    }
  }

  const modernClosedCount = modernClosedPnls.length;
  const modernCombinedPnl = modernClosedPnl + modernOpenMtm;
  let meanModernClosedPnlUsd: number | null = null;
  let modernClosedLower95Usd: number | null = null;

  if (modernClosedCount > 0) {
    const mean = modernClosedPnl / modernClosedCount;
    meanModernClosedPnlUsd = round2(mean);
    if (modernClosedCount >= PROOF_MIN_STATISTICAL_N) {
      const variance =
        modernClosedPnls.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (modernClosedCount - 1);
      const stdErr = Math.sqrt(variance / modernClosedCount);
      modernClosedLower95Usd = round2(mean - 1.96 * stdErr);
    }
  }

  const byStrategy: StrategyArmProofSummary[] = [...armBuckets.entries()]
    .map(([strategy, b]) => {
      const decided = b.wins + b.losses;
      const meanClvBps =
        b.clvValues.length > 0
          ? Number((b.clvValues.reduce((a, v) => a + v, 0) / b.clvValues.length).toFixed(1))
          : null;
      return {
        strategy,
        isLegacy: b.isLegacy,
        total: b.total,
        open: b.open,
        closed: b.closed,
        unpricedClosed: b.unpricedClosed,
        wins: b.wins,
        losses: b.losses,
        breakevens: b.breakevens,
        winRate: decided > 0 ? Number((b.wins / decided).toFixed(4)) : 0,
        closedPnlUsd: round2(b.closedPnl),
        openMtmPnlUsd: round2(b.openMtm),
        combinedPnlUsd: round2(b.closedPnl + b.openMtm),
        openWithClvCount: b.openWithClv,
        openPositiveClvCount: b.openPositiveClv,
        meanClvBps,
        exitReasons: b.exitReasons,
      };
    })
    .sort((a, b) => Number(a.isLegacy) - Number(b.isLegacy) || b.total - a.total || a.strategy.localeCompare(b.strategy));

  const reasons: string[] = [];
  if (modernClosedCount < PROOF_MIN_DECIDED_TRADES) {
    reasons.push(
      `Closed PolyKit v3/v4 sample=${modernClosedCount} < ${PROOF_MIN_DECIDED_TRADES} (#POLY-G10.5 resolved OOS floor)`,
    );
  }
  if (l2DistinctDays < PROOF_MIN_L2_DAYS) {
    reasons.push(`Observed L2 coverage=${l2DistinctDays}d (${l2FileCount} file(s)) < ${PROOF_MIN_L2_DAYS}d floor`);
  }
  if (modernUnpricedClosedCount > 0) {
    reasons.push(
      `UNPRICED_CLOSED_TRADES: ${modernUnpricedClosedCount} closed PolyKit trade(s) had null/non-finite pnl and were excluded from statistical variance`,
    );
  }
  if (modernClosedPnl <= 0) {
    reasons.push(`Realized closed PolyKit v3/v4 PnL is $${round2(modernClosedPnl).toFixed(2)}`);
  }
  if (modernCombinedPnl <= 0 && modernClosedPnl > 0) {
    reasons.push(
      `Combined equity (closed $${round2(modernClosedPnl).toFixed(2)} + open MTM $${round2(modernOpenMtm).toFixed(2)}) is $${round2(modernCombinedPnl).toFixed(2)} <= 0`,
    );
  }
  if (
    modernClosedCount >= PROOF_MIN_STATISTICAL_N &&
    modernClosedPnl > 0 &&
    modernClosedLower95Usd !== null &&
    modernClosedLower95Usd <= 0
  ) {
    reasons.push(
      `95% normal CI lower bound per closed trade is $${modernClosedLower95Usd.toFixed(2)} <= $0.00 (edge not statistically distinguishable from zero)`,
    );
  }
  if (modernOpenWithClvCount > 0) {
    reasons.push(
      `Open PolyKit CLV signal: ${modernOpenPositiveClvCount}/${modernOpenWithClvCount} open trades hold positive CLV (MTM $${round2(modernOpenMtm).toFixed(2)})`,
    );
  }
  if (lowEntryEarlyStopLossCount > 0) {
    reasons.push(
      `Diagnostic: ${lowEntryEarlyStopLossCount} closed low-prob (<0.30) tickets exited early before resolution for $${round2(lowEntryEarlyStopLossPnl).toFixed(2)}`,
    );
  }

  let verdict: PolyProfitProofVerdict;
  if (
    modernClosedCount >= PROOF_MIN_DECIDED_TRADES &&
    l2DistinctDays >= PROOF_MIN_L2_DAYS &&
    modernClosedPnl > 0 &&
    modernCombinedPnl > 0 &&
    modernClosedLower95Usd !== null &&
    modernClosedLower95Usd > 0
  ) {
    verdict = 'PROVEN_PROFITABLE';
  } else if (
    (modernClosedCount >= PROOF_MIN_STATISTICAL_N && modernClosedPnl <= 0) ||
    (modernClosedCount >= PROOF_MIN_DECIDED_TRADES && modernCombinedPnl <= 0)
  ) {
    verdict = 'NET_NEGATIVE_STOP_AND_RECALIBRATE';
  } else if (
    modernClosedCount < PROOF_MIN_DECIDED_TRADES &&
    modernClosedPnl > 0 &&
    modernCombinedPnl > 0
  ) {
    verdict = 'EARLY_POSITIVE_UNPROVEN';
  } else {
    verdict = 'INSUFFICIENT_SAMPLE_NOT_YET_PROVEN';
  }

  return {
    dbPath,
    l2Dir,
    l2FileCount,
    l2DistinctDays,
    verdict,
    allActiveClosed,
    allActiveUnpricedClosed,
    allActiveWins,
    allActiveLosses,
    allActiveBreakevens,
    allActiveClosedPnlUsd: round2(allActiveClosedPnl),
    allActiveOpen,
    allActiveOpenMtmPnlUsd: round2(allActiveOpenMtm),
    allActiveCombinedPnlUsd: round2(allActiveClosedPnl + allActiveOpenMtm),
    shadowCount,
    otherModeCount,
    legacyClosedCount,
    legacyClosedPnlUsd: round2(legacyClosedPnl),
    modernClosedCount,
    modernUnpricedClosedCount,
    modernWins,
    modernLosses,
    modernBreakevens,
    modernClosedPnlUsd: round2(modernClosedPnl),
    modernOpenMtmPnlUsd: round2(modernOpenMtm),
    modernCombinedPnlUsd: round2(modernCombinedPnl),
    modernOpenWithClvCount,
    modernOpenPositiveClvCount,
    meanModernClosedPnlUsd,
    modernClosedLower95Usd,
    lowEntryEarlyStopLossCount,
    lowEntryEarlyStopLossPnlUsd: round2(lowEntryEarlyStopLossPnl),
    byStrategy,
    reasons,
  };
}

export function formatPolyProfitProofReport(report: PolyProfitProofReport): string {
  const lines = [
    '=== POLYKIT PROFIT PROOF AUDIT (HONEST EVIDENCE) ===',
    `DB Source          : ${report.dbPath}`,
    `L2 Coverage        : ${report.l2DistinctDays} distinct day(s) across ${report.l2FileCount} file(s) (dir=${report.l2Dir})`,
    `All Active Closed  : ${report.allActiveClosed} closed (${report.allActiveWins}W/${report.allActiveLosses}L/${report.allActiveBreakevens}BE${report.allActiveUnpricedClosed > 0 ? `, ${report.allActiveUnpricedClosed} unpriced` : ''}) | Closed PnL: $${report.allActiveClosedPnlUsd.toFixed(2)}`,
    `All Active Open    : ${report.allActiveOpen} open | Open MTM: $${report.allActiveOpenMtmPnlUsd.toFixed(2)} | Combined: $${report.allActiveCombinedPnlUsd.toFixed(2)}`,
    `  - Legacy Desk    : ${report.legacyClosedCount} closed | Closed PnL: $${report.legacyClosedPnlUsd.toFixed(2)}`,
    `  - PolyKit v3/v4  : ${report.modernClosedCount} closed (${report.modernWins}W/${report.modernLosses}L) | Closed: $${report.modernClosedPnlUsd.toFixed(2)} | Open MTM: $${report.modernOpenMtmPnlUsd.toFixed(2)} | 95% LB/Trade: ${report.modernClosedLower95Usd === null ? 'N/A (<30 closed)' : `$${report.modernClosedLower95Usd.toFixed(2)}`}`,
    `Shadow Probes      : ${report.shadowCount}`,
    'By Strategy Arm:',
    ...report.byStrategy.map(
      (a) =>
        `  - ${a.strategy}${a.isLegacy ? ' [LEGACY]' : ''}: total=${a.total} (open=${a.open}, closed=${a.closed}, ${a.wins}W/${a.losses}L) | closed=$${a.closedPnlUsd.toFixed(2)} | mtm=$${a.openMtmPnlUsd.toFixed(2)} | meanCLV=${a.meanClvBps === null ? 'N/A' : `${a.meanClvBps >= 0 ? '+' : ''}${a.meanClvBps}bps`}`,
    ),
    'Evidence & Diagnostics:',
    ...report.reasons.map((r) => `  - ${r}`),
    `Proof Verdict      : ${report.verdict}`,
  ];
  return `${lines.join('\n')}\n`;
}
