import type { Command } from 'commander';
import { computeDevilAbReport, formatDevilAbReport } from '../paper-recorder/poly-devil-ab-report';
import { inspectMarketLive } from '../paper-recorder/poly-desk-inspector';
import { fetchCrossVenueIntel, formatIntelLine } from '../paper-recorder/poly-intel';
import { assignDevilArm, runDevilReview, type DevilArm } from '../paper-recorder/poly-devil-review';
import { getPaperDbPath } from '../paper-recorder/sqlite-paper-store';

function writeErr(msg: string): void {
  process.stderr.write(`[poly-ledger devil] ERROR: ${msg}\n`);
  process.exitCode = 1;
}

export function registerPolyDevilCommands(paperCmd: Command): void {
  paperCmd
    .command('devil')
    .description('Run deterministic A/B isolated-context Devil Advocate review (subagent vs inline)')
    .requiredOption('--market <conditionId>', 'Polymarket condition ID')
    .requiredOption('--side <YES|NO>', 'Proposed side (YES|NO)')
    .option('--prob <number>', 'Prior YES probability (0..1)')
    .option('--size <usd>', 'Proposed stake USD', '25')
    .option('--query <keywords>', 'Disconfirming news query override')
    .option('--db <path>', 'SQLite ledger path override')
    .option('--probe', 'Mark row as verification probe (excluded from metrics and A/B stats)')
    .option('--force-arm <arm>', 'Force arm override (subagent|inline)')
    .option('--json', 'Emit JSON output')
    .action(async (opts: Record<string, unknown>) => {
      try {
        const sideRaw = String(opts.side || '').toUpperCase();
        if (sideRaw !== 'YES' && sideRaw !== 'NO') {
          writeErr('--side must be YES or NO');
          return;
        }
        const forceArmRaw = opts.forceArm ? String(opts.forceArm).toLowerCase() : undefined;
        if (forceArmRaw && forceArmRaw !== 'subagent' && forceArmRaw !== 'inline') {
          writeErr('--force-arm must be subagent or inline');
          return;
        }
        const priorProbYes = opts.prob !== undefined ? Number(opts.prob) : undefined;
        if (priorProbYes !== undefined && (!Number.isFinite(priorProbYes) || priorProbYes <= 0 || priorProbYes >= 1)) {
          writeErr('--prob must be strictly between 0 and 1');
          return;
        }
        const sizeUsd = opts.size !== undefined ? Number(opts.size) : 25;
        if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) {
          writeErr('--size must be a positive USD number');
          return;
        }
        const marketId = String(opts.market);
        const resolvedArm = (forceArmRaw as DevilArm | undefined) ?? assignDevilArm(marketId);
        const report = await inspectMarketLive(marketId, { sizeUsd, includeTape: true });
        const polyYesMid = report.yes.microPrice ?? report.yes.vwapPrice ?? report.yes.bestAsk ?? null;
        const intel =
          resolvedArm === 'subagent'
            ? await fetchCrossVenueIntel(report.question).catch(() => null)
            : null;
        const result = await runDevilReview({
          dbPath: opts.db ? String(opts.db) : undefined,
          marketId,
          side: sideRaw,
          priorProbYes,
          sizeUsd,
          query: opts.query ? String(opts.query) : undefined,
          isProbe: Boolean(opts.probe),
          forceArm: forceArmRaw as DevilArm | undefined,
          inspectFn: async () => report,
          extraEvidence: intel ? formatIntelLine(intel, polyYesMid, sideRaw) : undefined,
        });
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return;
        }
        const r = result.row;
        process.stdout.write(
          `[DEVIL arm=${r.arm} probe=${r.is_probe}] verdict=${r.verdict} adjPYes=${r.adj_p_yes?.toFixed(4) ?? 'na'} latency=${r.latency_ms}ms | ${r.reason}\n`,
        );
      } catch (err) {
        writeErr(err instanceof Error ? err.message : String(err));
      }
    });

  paperCmd
    .command('devil-ab')
    .description('Summarize isolated-context (subagent) vs inline Devil Advocate A/B telemetry')
    .option('--db <path>', 'SQLite ledger path override')
    .option('--json', 'Emit JSON output')
    .action((opts: Record<string, unknown>) => {
      try {
        const dbPath = opts.db ? String(opts.db) : getPaperDbPath();
        const report = computeDevilAbReport(dbPath);
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
          return;
        }
        process.stdout.write(`${formatDevilAbReport(report)}\n`);
      } catch (err) {
        writeErr(err instanceof Error ? err.message : String(err));
      }
    });
}
