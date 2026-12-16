/**
 * Text formatter for the PolyKit profit-proof audit report.
 *
 * Extracted from `poly-profit-proof.ts` (EVERGREEN-MOD-POLY-PROFIT-PROOF).
 * Pure presentation: consumes `PolyProfitProofReport`, emits the CLI-facing
 * audit block. Public API unchanged — re-exported from `poly-profit-proof.ts`.
 */
import type { PolyProfitProofReport } from './poly-profit-proof-types';
import type { TradeStatistics } from '../analytics';

/**
 * USD money formatter. The auditor is the "honest evidence" CLI surface, so a
 * non-finite or missing PnL field must NEVER render as "NaN"/"undefined" or
 * crash the whole report (BUG-6: `undefined.toFixed` threw and killed the
 * audit block). Non-finite values degrade to the explicit sentinel `n/a`;
 * finite values keep the exact 2-decimal rendering (including the `$-x.xx`
 * sign style) so well-formed reports are byte-identical to before.
 */
function usd(n: number): string {
  return typeof n === 'number' && Number.isFinite(n) ? `$${n.toFixed(2)}` : 'n/a';
}

/**
 * meanCLV formatter. `null` (no CLV observations) renders `N/A`; a finite bps
 * value keeps the signed `${sign}${value}bps` style (positive gets `+`,
 * zero/negative do not). Non-finite values degrade to `N/A` — never `NaN`.
 */
function clv(meanClvBps: number | null): string {
  if (typeof meanClvBps !== 'number' || !Number.isFinite(meanClvBps)) return 'N/A';
  return `${meanClvBps >= 0 ? '+' : ''}${meanClvBps}bps`;
}

/** Renders the honest-evidence audit report as a trailing-newline-terminated block. */
export function formatPolyProfitProofReport(report: PolyProfitProofReport): string {
  const lines = [
    '=== POLYKIT PROFIT PROOF AUDIT (HONEST EVIDENCE) ===',
    `DB Source          : ${report.dbPath}`,
    `L2 Coverage        : ${report.l2DistinctDays} distinct day(s) across ${report.l2FileCount} file(s) (dir=${report.l2Dir})`,
    `All Active Closed  : ${report.allActiveClosed} closed (${report.allActiveWins}W/${report.allActiveLosses}L/${report.allActiveBreakevens}BE${report.allActiveUnpricedClosed > 0 ? `, ${report.allActiveUnpricedClosed} unpriced` : ''}) | Closed PnL: ${usd(report.allActiveClosedPnlUsd)}`,
    `All Active Open    : ${report.allActiveOpen} open | Open MTM: ${usd(report.allActiveOpenMtmPnlUsd)} | Combined: ${usd(report.allActiveCombinedPnlUsd)}`,
    `  - Legacy Desk    : ${report.legacyClosedCount} closed | Closed PnL: ${usd(report.legacyClosedPnlUsd)}`,
    `  - PolyKit v3/v4  : ${report.modernClosedCount} closed (${report.modernWins}W/${report.modernLosses}L) | Closed: ${usd(report.modernClosedPnlUsd)} | Open MTM: ${usd(report.modernOpenMtmPnlUsd)} | 95% LB/Trade: ${report.modernClosedLower95Usd === null ? 'N/A (<30 closed)' : usd(report.modernClosedLower95Usd)}`,
    `Shadow Probes      : ${report.shadowCount}`,
    'By Strategy Arm:',
    ...(Array.isArray(report.byStrategy) ? report.byStrategy : []).map(
      (a) =>
        `  - ${a.strategy}${a.isLegacy ? ' [LEGACY]' : ''}: total=${a.total} (open=${a.open}, closed=${a.closed}, ${a.wins}W/${a.losses}L) | closed=${usd(a.closedPnlUsd)} | mtm=${usd(a.openMtmPnlUsd)} | meanCLV=${clv(a.meanClvBps)}`,
    ),
    'Evidence & Diagnostics:',
    ...(Array.isArray(report.reasons) ? report.reasons : []).map((r) => `  - ${r}`),
    `Proof Verdict      : ${report.verdict}`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Pure formatter for Lean-style trade forensics (MAE/MFE/End-Trade DD + streaks).
 * Additive helper; `formatPolyProfitProofReport` is unchanged.
 */
export function formatTradeForensicsBlock(stats: TradeStatistics): string {
  const winPct = Number.isFinite(stats.winRate) ? `${(stats.winRate * 100).toFixed(1)}%` : 'n/a';
  const pf = Number.isFinite(stats.profitFactor) ? stats.profitFactor.toFixed(2) : 'n/a';
  const lines = [
    'Trade Forensics:',
    `  - Trades / WinRate : ${stats.totalTrades} (${stats.winningTrades}W/${stats.losingTrades}L/${stats.breakevenTrades}BE) | WR=${winPct} | PF=${pf}`,
    `  - Expectancy / Net : ${usd(stats.expectancy)}/trade | Net=${usd(stats.netProfit)} | Fees=${usd(stats.totalFees)}`,
    `  - Avg MAE / MFE    : MAE=${usd(stats.avgMae)} | MFE=${usd(stats.avgMfe)} | EndTradeDD=${usd(stats.avgEndTradeDrawdown)}`,
    `  - Streaks (W / L)  : maxWin=${stats.maxConsecutiveWins} | maxLoss=${stats.maxConsecutiveLosses}`,
  ];
  return `${lines.join('\n')}\n`;
}