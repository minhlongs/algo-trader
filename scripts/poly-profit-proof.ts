/**
 * Honest Profit Proof Auditor CLI (`npm run poly:proof`).
 */

import * as path from 'node:path';
import { runPolyProfitProofCli } from '../src/desk/cli/poly-proof-commands';
import { getPaperDbPath } from '../src/desk/paper-recorder/sqlite-paper-store';

function requireArgValue(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (!val || val.startsWith('--')) {
    throw new Error(`Flag ${flag} requires a non-flag path argument`);
  }
  return val;
}

function parseArgs(argv: readonly string[]): {
  dbPath: string;
  l2Dir: string;
  explicitL2Dir: boolean;
  asJson: boolean;
  strict: boolean;
} {
  let dbPath = getPaperDbPath();
  let l2Dir = path.join(process.cwd(), 'data', 'polymarket-l2');
  let explicitL2Dir = false;
  let asJson = false;
  let strict = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') asJson = true;
    else if (arg === '--strict') strict = true;
    else if (arg === '--db') {
      dbPath = path.resolve(requireArgValue(argv, i, '--db'));
      i += 1;
    } else if (arg === '--l2-dir') {
      l2Dir = path.resolve(requireArgValue(argv, i, '--l2-dir'));
      explicitL2Dir = true;
      i += 1;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return { dbPath, l2Dir, explicitL2Dir, asJson, strict };
}

function main(): void {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[poly:proof] ${(err as Error).message}\n`);
    process.exitCode = 1;
    return;
  }

  runPolyProfitProofCli(parsed);
}

main();
