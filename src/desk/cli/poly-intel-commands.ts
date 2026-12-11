import type { Command } from 'commander';
import { inspectMarketLive } from '../paper-recorder/poly-desk-inspector';
import { alignedGapBps, fetchCrossVenueIntel, formatIntelLine } from '../paper-recorder/poly-intel';

function writeErr(msg: string): void {
  process.stderr.write(`[poly-ledger intel] ERROR: ${msg}\n`);
  process.exitCode = 1;
}

export function registerPolyIntelCommands(ledgerCmd: Command): void {
  ledgerCmd
    .command('intel')
    .description('Fetch free cross-venue Kalshi price gap and GDELT news velocity intel')
    .requiredOption('--market <conditionId>', 'Polymarket condition ID')
    .option('--side <YES|NO>', 'Target side for aligned gap calculation', 'YES')
    .option('--json', 'Emit JSON output')
    .action(async (opts: Record<string, unknown>) => {
      try {
        const sideRaw = String(opts.side || 'YES').toUpperCase();
        if (sideRaw !== 'YES' && sideRaw !== 'NO') {
          writeErr('--side must be YES or NO');
          return;
        }
        const marketId = String(opts.market);
        const report = await inspectMarketLive(marketId, { sizeUsd: 25 });
        const polyYesMid = report.yes.microPrice ?? report.yes.vwapPrice ?? report.yes.bestAsk ?? null;
        const intel = await fetchCrossVenueIntel(report.question);
        const gapBps = alignedGapBps(intel, polyYesMid, sideRaw);
        const line = formatIntelLine(intel, polyYesMid, sideRaw);
        if (opts.json) {
          process.stdout.write(`${JSON.stringify({ marketId, side: sideRaw, polyYesMid, gapBps, line, intel }, null, 2)}\n`);
          return;
        }
        process.stdout.write(`${line}\n`);
      } catch (err) {
        writeErr(err instanceof Error ? err.message : String(err));
      }
    });
}
