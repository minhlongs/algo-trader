import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import { SqlitePaperStore, getPaperDbPath } from '../paper-recorder/sqlite-paper-store';
import {
  evaluatePolyProfitProof,
  formatPolyProfitProofReport,
  loadAllTradesFromStore,
  scanObservedL2Coverage,
} from '../paper-recorder/poly-profit-proof';

export function runPolyProfitProofCli(opts: {
  readonly dbPath: string;
  readonly l2Dir: string;
  readonly explicitL2Dir: boolean;
  readonly asJson: boolean;
  readonly strict: boolean;
}): void {
  if (!fs.existsSync(opts.dbPath) || !fs.statSync(opts.dbPath).isFile()) {
    process.stderr.write(`[poly:proof] Missing SQLite ledger file: ${opts.dbPath}\n`);
    process.exitCode = 1;
    return;
  }

  let l2Coverage: { readonly l2FileCount: number; readonly l2DistinctDays: number };
  try {
    l2Coverage = scanObservedL2Coverage(opts.l2Dir, { requireExists: opts.explicitL2Dir });
  } catch (err) {
    process.stderr.write(`[poly:proof] ${(err as Error).message}\n`);
    process.exitCode = 1;
    return;
  }

  const store = new SqlitePaperStore(opts.dbPath);
  try {
    const trades = loadAllTradesFromStore(store);
    const report = evaluatePolyProfitProof({
      trades,
      dbPath: opts.dbPath,
      l2Dir: opts.l2Dir,
      l2Coverage,
    });

    if (opts.asJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatPolyProfitProofReport(report));
    }

    if (opts.strict && report.verdict !== 'PROVEN_PROFITABLE') {
      process.exitCode = 1;
    }
  } finally {
    store.close();
  }
}

export function registerPolyProofCommands(ledgerCmd: Command): void {
  ledgerCmd
    .command('proof')
    .description('Audit real closed PnL, open MTM, CLV, and #POLY-G10.5 statistical proof floor')
    .option('--db <path>', 'Existing SQLite paper-trades DB path (defaults to PAPER_TRADES_DB or data/paper-trades.db)')
    .option('--l2-dir <path>', 'Recorded L2 JSONL directory (defaults to data/polymarket-l2)')
    .option('--json', 'Emit JSON report', false)
    .option('--strict', 'Exit 1 unless Proof Verdict is PROVEN_PROFITABLE', false)
    .action((opts: Record<string, unknown>) => {
      const dbPath = opts.db ? path.resolve(String(opts.db)) : getPaperDbPath();
      const explicitL2Dir = opts.l2Dir !== undefined;
      const l2Dir = explicitL2Dir
        ? path.resolve(String(opts.l2Dir))
        : path.join(process.cwd(), 'data', 'polymarket-l2');

      runPolyProfitProofCli({
        dbPath,
        l2Dir,
        explicitL2Dir,
        asJson: Boolean(opts.json),
        strict: Boolean(opts.strict),
      });
    });
}
