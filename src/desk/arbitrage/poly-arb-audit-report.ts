/**
 * Markdown report renderer for the read-only PolyKit NegRisk arbitrage + L2 WAL replay audit.
 */

import type { PolyArbAuditReport } from './poly-arb-audit-types';

export function renderPolyArbAuditMarkdown(report: PolyArbAuditReport): string {
  const lines: string[] = [
    '# PolyKit NegRisk Arbitrage & L2 WAL Replay Empirical Audit',
    '',
    `- **Verdict:** \`${report.verdict}\` — ${report.verdictReason}`,
    `- **Mode:** Read-only (\`$0\` live capital, zero order placement)`,
    `- **Run window:** ${report.startedAtIso} → ${report.finishedAtIso} (${(report.durationMs / 1000).toFixed(1)}s)`,
    '',
    '## 1. Summary Scorecard',
    '',
    '| Check | Metric | Result |',
    '|---|---|---|',
    `| Gamma Active Events | Fetched / NegRisk Eligible | ${report.scan.eventsFetched} / ${report.scan.negRiskEligibleEvents} |`,
    `| Exclusions | 5-min Crypto / Outcome-Count Out-of-Range | ${report.scan.excludedFiveMinuteEvents} / ${report.scan.excludedOutcomeCountEvents} |`,
    `| NegRisk Bundles | Priced / Net-Positive After Gas | ${report.scan.pricedOpportunities} / ${report.scan.netPositiveAfterGasCount} |`,
    `| Best Net Bundle Profit | After Fee + VWAP + Polygon Gas | $${report.scan.bestNetProfitAfterGasUsd.toFixed(4)} |`,
    `| L2 Public Capture Drill | Status / Backend / Frames / Corrupt | ${report.l2.captureStatus} / ${report.l2.backend ?? 'n/a'} / ${report.l2.framesWritten} / ${report.l2.corruptFrames} |`,
    `| L2 WAL Replay (Stage 3) | Steps / Qualifying Maker Fills / NegRisk Rebalances | ${report.l2.stepsReplayed} / ${report.l2.qualifyingMakerFills} / ${report.l2.simulatedNegRiskRebalances} |`,
    `| Stage 3 Stress | Base Net PnL / 1.5x Cost Stress / DSR | ${report.l2.baseNetPnlPusd} / ${report.l2.stress15xCostCancelNetPnlPusd} / ${report.l2.deflatedSharpe} |`,
    '',
    '## 2. NegRisk Bundle Opportunities (After Fees, VWAP & Polygon Gas)',
    '',
  ];

  if (report.scan.opportunities.length === 0) {
    lines.push(
      'No NegRisk bundles passed `priceEvent` (VWAP ask book + CLOB V2 dynamic fees + Frank-Wolfe simplex projection) during this live read-only snapshot.',
    );
  } else {
    lines.push(
      '| Event | Dir | Legs | Shares | Gross/sh | Fee/sh | Net/sh | Max Slip (bps) | Gas ($) | Net Profit ($) |',
      '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    );
    for (const opp of report.scan.opportunities) {
      const safeTitle = opp.eventTitle.replace(/\|/g, '/').slice(0, 48);
      lines.push(
        `| ${safeTitle} | ${opp.direction} | ${opp.outcomeCount} | ${opp.bundleShares.toFixed(2)} | ${opp.grossSpreadPerSharePusd.toFixed(4)} | ${opp.takerFeePerSharePusd.toFixed(4)} | ${opp.netEdgePerSharePusd.toFixed(4)} | ${opp.maxSlippageBps.toFixed(1)} | ${opp.estimatedGasUsd.toFixed(4)} | ${opp.netProfitAfterGasUsd.toFixed(4)} |`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}
