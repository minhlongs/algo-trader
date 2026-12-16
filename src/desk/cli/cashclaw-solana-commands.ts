/**
 * CashClaw CLI — Solana DevWatch Commands (100% Non-Custodial, $0 Real Capital)
 */

import * as path from 'path';
import { Command } from 'commander';
import { logger } from '../../shared/utils/logger';
import {
  fetchRugCheckReport,
  filterNonPoolTopHolders,
  SolanaGuardDesk,
} from '../solana-guard';
import { wrapCliAction } from './cli-diagnostics';

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data', 'solana-guard');

function createDesk(opts: { dataDir?: string; config?: string }): SolanaGuardDesk {
  return new SolanaGuardDesk({
    dataDir: opts.dataDir ?? DEFAULT_DATA_DIR,
    configPath: opts.config,
  });
}

function parsePositiveFiniteNumber(raw: string, label: string): number | null {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    logger.error(`Invalid ${label}: "${raw}" (must be a finite number > 0)`);
    return null;
  }
  return parsed;
}

export function registerSolanaCommands(program: Command): void {
  const solanaCmd = program
    .command('solana')
    .description('Solana DevWatch non-custodial paper desk & structural tripwire monitor');

  solanaCmd
    .command('scan')
    .description('Discover DexScreener Solana candidates and run 17-point fail-closed door')
    .option('--limit <n>', 'Max candidates to screen', '10')
    .option('--data-dir <dir>', 'Ledger data directory', DEFAULT_DATA_DIR)
    .option('--config <path>', 'Optional JSON config override path')
    .action(
      wrapCliAction(async (opts: { limit: string; dataDir: string; config?: string }) => {
        const desk = createDesk(opts);
        const results = await desk.scan(Number.parseInt(opts.limit, 10) || 10);
        const passed = results.filter((r) => r.record.passed);
        logger.info(
          `Solana scan complete: ${passed.length}/${results.length} passed 17-point door`,
        );
        for (const item of results) {
          const status = item.record.passed
            ? 'PASS'
            : `${item.record.verdict} (${item.record.failedRuleIds.join(', ')})`;
          logger.info(`  [${status}] ${item.record.symbol ?? item.candidate.mint} (${item.candidate.mint})`);
        }
      }),
    );

  solanaCmd
    .command('enter <mint>')
    .description('Run 17-point door, capture on-chain snapshot, and paper-enter or alert')
    .option('--ticket <usd>', 'Override ticket size in USD')
    .option('--data-dir <dir>', 'Ledger data directory', DEFAULT_DATA_DIR)
    .option('--config <path>', 'Optional JSON config override path')
    .action(
      wrapCliAction(async (mint: string, opts: { ticket?: string; dataDir: string; config?: string }) => {
        let ticketUsd: number | undefined;
        if (opts.ticket !== undefined) {
          const parsed = parsePositiveFiniteNumber(opts.ticket, '--ticket');
          if (parsed === null) {
            return;
          }
          ticketUsd = parsed;
        }
        const desk = createDesk(opts);
        const result = await desk.enter(mint, { ticketUsd });
        if (result.entered || result.alertOnly) {
          logger.info(result.message);
        } else {
          logger.error(result.message);
        }
      }),
    );

  solanaCmd
    .command('watch')
    .description('Continuously monitor open positions with causal tripwire ladder')
    .option('--once', 'Run a single watch tick and exit', false)
    .option('--data-dir <dir>', 'Ledger data directory', DEFAULT_DATA_DIR)
    .option('--config <path>', 'Optional JSON config override path')
    .action(
      wrapCliAction(async (opts: { once?: boolean; dataDir: string; config?: string }) => {
        const desk = createDesk(opts);
        if (opts.once) {
          const events = await desk.watchTick();
          logger.info(`Solana watch tick complete: ${events.length} position(s) evaluated`);
          return;
        }
        const controller = new AbortController();
        process.once('SIGINT', () => controller.abort());
        process.once('SIGTERM', () => controller.abort());
        logger.info(
          `Starting Solana DevWatch loop (poll every ${desk.config.pollIntervalSec}s)...`,
        );
        await desk.startWatchLoop(controller.signal);
      }),
    );

  solanaCmd
    .command('report')
    .description('Print REA scorecard (door pass rate, exit causes, post-exit 1h return, N/150)')
    .option('--data-dir <dir>', 'Ledger data directory', DEFAULT_DATA_DIR)
    .option('--config <path>', 'Optional JSON config override path')
    .action(
      wrapCliAction(async (opts: { dataDir: string; config?: string }) => {
        const desk = createDesk(opts);
        const scorecard = await desk.report();
        logger.info(JSON.stringify(scorecard, null, 2));
      }),
    );

  solanaCmd
    .command('track-add <mint> <usd> <price>')
    .description('Manually track a human-executed Solana position with on-chain snapshot')
    .option('--data-dir <dir>', 'Ledger data directory', DEFAULT_DATA_DIR)
    .option('--config <path>', 'Optional JSON config override path')
    .action(
      wrapCliAction(
        async (
          mint: string,
          usd: string,
          price: string,
          opts: { dataDir: string; config?: string },
        ) => {
          const parsedUsd = parsePositiveFiniteNumber(usd, '<usd>');
          const parsedPrice = parsePositiveFiniteNumber(price, '<price>');
          if (parsedUsd === null || parsedPrice === null) {
            return;
          }
          const desk = createDesk(opts);
          const report = await fetchRugCheckReport(mint);
          const creator = report.creator?.trim();
          if (!creator) {
            logger.error(`Cannot track ${mint}: missing creator in RugCheck report`);
            return;
          }
          const topAccounts = filterNonPoolTopHolders(
            report.topHolders ?? [],
            report.knownAccounts ?? {},
          )
            .slice(0, 10)
            .map((h) => h.address);
          const snapshot = await desk.rpcWatcher.captureEntrySnapshot(
            mint,
            creator,
            topAccounts,
            report.devHoldPct ?? 0,
          );
          const position = await desk.trackAdd(
            mint,
            parsedUsd,
            parsedPrice,
            snapshot,
            report.tokenMeta?.symbol,
          );
          logger.info(
            `Tracked manual position ${position.symbol} (${position.mint}) $${position.notionalUsd} @ $${position.entryPriceUsd}`,
          );
        },
      ),
    );

  solanaCmd
    .command('track-close <mint> <price>')
    .description('Close a tracked position at the given exit price')
    .option('--reason <reason>', 'Exit reason', 'manual_close')
    .option('--data-dir <dir>', 'Ledger data directory', DEFAULT_DATA_DIR)
    .option('--config <path>', 'Optional JSON config override path')
    .action(
      wrapCliAction(
        async (
          mint: string,
          price: string,
          opts: { reason: string; dataDir: string; config?: string },
        ) => {
          const parsedPrice = parsePositiveFiniteNumber(price, '<price>');
          if (parsedPrice === null) {
            return;
          }
          const desk = createDesk(opts);
          const trade = await desk.trackClose(
            mint,
            parsedPrice,
            opts.reason,
          );
          if (!trade) {
            logger.error(`No open position found for ${mint}`);
            return;
          }
          logger.info(
            `Closed ${trade.symbol} (${trade.mint}) @ $${trade.exitPriceUsd} netPnL=$${trade.netPnlUsd.toFixed(2)}`,
          );
        },
      ),
    );
}
