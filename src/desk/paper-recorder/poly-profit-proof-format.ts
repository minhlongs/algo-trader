/**
 * Text formatter for the PolyKit profit-proof audit report.
 *
 * Extracted from `poly-profit-proof.ts` (EVERGREEN-MOD-POLY-PROFIT-PROOF).
 * Pure presentation: consumes `PolyProfitProofReport`, emits the CLI-facing
 * audit block. Public API unchanged — re-exported from `poly-profit-proof.ts`.
 */
import type { PolyProfitProofReport } from './poly-profit-proof-types';

/** Renders the honest-evidence audit report as a trailing-newline-terminated block. */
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