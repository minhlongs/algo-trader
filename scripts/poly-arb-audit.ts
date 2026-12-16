/**
 * CLI entrypoint for the read-only PolyKit NegRisk arbitrage + L2 WAL replay audit.
 *
 * Usage:
 *   npm run poly:arb-audit -- --duration-sec 30 --events 50 --size-usd 100 --out plans/reports/audit.md
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  renderPolyArbAuditMarkdown,
  runPolyArbAudit,
} from '../src/desk/arbitrage/poly-arb-audit-runner';
import type { PolyArbAuditOptions } from '../src/desk/arbitrage/poly-arb-audit-types';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

export interface PolyArbAuditCliArgs extends PolyArbAuditOptions {
  readonly outPath?: string;
  readonly json: boolean;
  readonly strict: boolean;
}

function parsePositiveNumber(flag: string, raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag}: ${String(raw)}`);
  }
  return parsed;
}

export function parsePolyArbAuditArgs(argv: readonly string[]): PolyArbAuditCliArgs {
  let captureDurationSec = 30;
  let eventScanLimit = 50;
  let targetNotionalUsd = 100;
  let skipL2Capture = false;
  let keepTempDir = false;
  let outPath: string | undefined;
  let json = false;
  let strict = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--duration-sec') {
      captureDurationSec = parsePositiveNumber('--duration-sec', argv[++i]);
    } else if (arg === '--events') {
      const parsed = parsePositiveNumber('--events', argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --events (must be integer >= 1): ${parsed}`);
      }
      eventScanLimit = parsed;
    } else if (arg === '--size-usd') {
      targetNotionalUsd = parsePositiveNumber('--size-usd', argv[++i]);
    } else if (arg === '--out') {
      const next = argv[++i];
      if (!next) throw new Error('Missing path after --out');
      outPath = next;
    } else if (arg === '--skip-l2') {
      skipL2Capture = true;
    } else if (arg === '--keep-tmp') {
      keepTempDir = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg !== '--') {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    captureDurationSec,
    eventScanLimit,
    targetNotionalUsd,
    skipL2Capture,
    keepTempDir,
    outPath,
    json,
    strict,
    repoRoot: REPO_ROOT,
  };
}

async function main(): Promise<void> {
  const { outPath, json, strict, ...options } = parsePolyArbAuditArgs(process.argv.slice(2));
  const report = await runPolyArbAudit(options);
  const markdown = renderPolyArbAuditMarkdown(report);

  if (outPath) {
    const absOut = resolve(outPath);
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, markdown, 'utf8');
  }

  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : `${markdown}\n`);
  if (strict && report.verdict !== 'GO') {
    process.exitCode = 1;
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[poly-arb-audit] ERROR: ${msg}\n`);
    process.exitCode = 1;
  });
}
