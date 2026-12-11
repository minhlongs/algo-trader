import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import * as dotenv from 'dotenv';
import {
  evaluateVnClientHandoverCompliance,
  type ClientDeliveryMode,
  type ClientResidency,
  type HandoverTargetVenue,
} from '../compliance';

const VALID_MODES = new Set<ClientDeliveryMode>([
  'SOFTWARE_ONLY_SANDBOX',
  'PAPER_ONLY_ANALYTICS',
  'MANAGED_TRADING_BOT',
  'LIVE_CRYPTO_EXECUTION',
]);

const VALID_RESIDENCIES = new Set<ClientResidency>(['VN', 'INTERNATIONAL']);

const VALID_VENUES = new Set<HandoverTargetVenue>([
  'OFFLINE_SYNTHETIC',
  'DOMESTIC_CASP_LICENSED',
  'DOMESTIC_SECURITIES_OR_MXV',
  'OFFSHORE_CEX',
  'POLYMARKET',
]);

const TRUTHY_ENV = new Set(['true', '1', 'yes', 'on']);

export function readDotEnvLiveFlags(cwd: string = process.cwd()): {
  readonly envLiveTradingEnabled: string | undefined;
  readonly envQwenLiveEligible: string | undefined;
} {
  let diskEnv: Record<string, string> = {};
  const envPath = path.join(cwd, '.env');
  if (fs.existsSync(envPath)) {
    try {
      diskEnv = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
    } catch {
      return { envLiveTradingEnabled: 'true', envQwenLiveEligible: 'true' };
    }
  }

  const pickFailClosed = (key: 'LIVE_TRADING_ENABLED' | 'QWEN_LIVE_ELIGIBLE'): string | undefined => {
    const procVal = process.env[key];
    const diskVal = diskEnv[key];
    if (procVal && TRUTHY_ENV.has(procVal.trim().toLowerCase())) return procVal;
    if (diskVal && TRUTHY_ENV.has(diskVal.trim().toLowerCase())) return diskVal;
    return procVal ?? diskVal;
  };

  return {
    envLiveTradingEnabled: pickFailClosed('LIVE_TRADING_ENABLED'),
    envQwenLiveEligible: pickFailClosed('QWEN_LIVE_ELIGIBLE'),
  };
}

export function registerComplianceHandoverCommands(program: Command): void {
  program
    .command('compliance-check')
    .description('Evaluate fail-closed VN Decree 284/2026 & #POLY-G10.5 software handover readiness')
    .option(
      '--mode <mode>',
      'SOFTWARE_ONLY_SANDBOX | PAPER_ONLY_ANALYTICS | MANAGED_TRADING_BOT | LIVE_CRYPTO_EXECUTION',
      'SOFTWARE_ONLY_SANDBOX',
    )
    .option('--residency <country>', 'VN | INTERNATIONAL', 'VN')
    .option(
      '--venue <venues>',
      'Comma-separated target venues (OFFLINE_SYNTHETIC,DOMESTIC_CASP_LICENSED,DOMESTIC_SECURITIES_OR_MXV,OFFSHORE_CEX,POLYMARKET)',
      'OFFLINE_SYNTHETIC',
    )
    .option('--live', 'Simulate LIVE_TRADING_ENABLED=true (expected BLOCKED for VN unlicensed handover)', false)
    .option('--promise-roi', 'Simulate promising ROI / capital recovery to client (expected BLOCKED)', false)
    .option('--custody', 'Simulate client custody or trading key holding (expected BLOCKED)', false)
    .option('--circumvention', 'Simulate VPN/proxy/nominee circumvention (expected BLOCKED)', false)
    .option('--mof-casp-license', 'Indicate client uses an active MoF-licensed VN CASP account', false)
    .option('--months-post-casp <n>', 'Months elapsed since first MoF-licensed VN CASP opened')
    .option('--json', 'Emit JSON report', false)
    .action((opts: Record<string, unknown>) => {
      const mode = String(opts.mode ?? 'SOFTWARE_ONLY_SANDBOX').trim().toUpperCase() as ClientDeliveryMode;
      const residency = String(opts.residency ?? 'VN').trim().toUpperCase() as ClientResidency;
      const rawVenue = String(opts.venue ?? '');
      const venues = rawVenue
        .split(',')
        .map((v) => v.trim().toUpperCase())
        .filter(Boolean) as HandoverTargetVenue[];

      if (!VALID_MODES.has(mode)) {
        process.stderr.write(`[compliance-check] Invalid --mode: ${mode}\n`);
        process.exitCode = 1;
        return;
      }
      if (!VALID_RESIDENCIES.has(residency)) {
        process.stderr.write(`[compliance-check] Invalid --residency: ${residency}\n`);
        process.exitCode = 1;
        return;
      }
      if (venues.length === 0) {
        process.stderr.write('[compliance-check] Invalid --venue: at least one venue is required\n');
        process.exitCode = 1;
        return;
      }
      for (const venue of venues) {
        if (!VALID_VENUES.has(venue)) {
          process.stderr.write(`[compliance-check] Invalid --venue: ${venue}\n`);
          process.exitCode = 1;
          return;
        }
      }

      let monthsSinceFirstLicensedVnCasp: number | null = null;
      if (opts.monthsPostCasp !== undefined) {
        const trimmed = String(opts.monthsPostCasp).trim();
        const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
        if (!Number.isFinite(parsed) || parsed < 0) {
          process.stderr.write(
            `[compliance-check] Invalid --months-post-casp: expected non-negative number, got "${String(opts.monthsPostCasp)}"\n`,
          );
          process.exitCode = 1;
          return;
        }
        monthsSinceFirstLicensedVnCasp = parsed;
      }

      const diskAndProcEnv = readDotEnvLiveFlags();

      const report = evaluateVnClientHandoverCompliance({
        deliveryMode: mode,
        clientResidency: residency,
        targetVenues: venues,
        liveTradingEnabled: Boolean(opts.live),
        profitOrRecoveryPromise: Boolean(opts.promiseRoi),
        realMoneyCustodyOrSigning: Boolean(opts.custody),
        circumventionAttempted: Boolean(opts.circumvention),
        clientHasMofCaspLicense: Boolean(opts.mofCaspLicense),
        monthsSinceFirstLicensedVnCasp,
        ...diskAndProcEnv,
      });

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(
          [
            '=== ALGO-TRADER :: CLIENT HANDOVER & VN COMPLIANCE CHECK ===',
            `Delivery Profile   : ${report.deliveryMode}`,
            `Client Residency   : ${report.clientResidency}`,
            `Live Trading Lock  : ${report.effectiveLiveTradingEnabled ? 'ENABLED (UNSAFE)' : 'DISABLED (LIVE_TRADING_ENABLED=false)'}`,
            `Handover Verdict   : ${report.verdict}`,
            'Findings:',
            ...report.findings.map((f) => `  - [${f.severity}] ${f.code} (${f.statute}): ${f.detail}`),
          ].join('\n') + '\n',
        );
      }

      if (!report.safeToDeliverToClient) {
        process.exitCode = 1;
      }
    });
}
