import type { Command } from 'commander';
import {
  formatWeatherOracleReport,
  runWeatherMetarAlphaScan,
} from '../paper-recorder/poly-weather-oracle';

export function registerPolyWeatherCommands(ledgerCmd: Command): void {
  ledgerCmd
    .command('weather')
    .description('Clean-room METAR + Open-Meteo multi-model ensemble scan for Polymarket daily temperature markets')
    .option('--min-edge-bps <n>', 'Minimum mispricing edge in bps', '500')
    .option('--min-liq <usd>', 'Minimum bucket liquidity in USD', '500')
    .option('--top <n>', 'Maximum signals to return', '12')
    .option('--json', 'Emit JSON output', false)
    .action(async (opts: Record<string, unknown>) => {
      const parseFlag = (raw: unknown, fallback: number): number => {
        if (raw === undefined) return fallback;
        const s = String(raw).trim();
        return s === '' ? Number.NaN : Number(s);
      };
      const minEdgeBps = parseFlag(opts.minEdgeBps, 500);
      const minLiquidityUsd = parseFlag(opts.minLiq, 500);
      const maxSignals = parseFlag(opts.top, 12);
      if (!Number.isFinite(minEdgeBps) || minEdgeBps < 0) {
        process.stderr.write('[poly-ledger weather] Invalid --min-edge-bps\n');
        process.exitCode = 1;
        return;
      }
      if (!Number.isFinite(minLiquidityUsd) || minLiquidityUsd < 0) {
        process.stderr.write('[poly-ledger weather] Invalid --min-liq\n');
        process.exitCode = 1;
        return;
      }
      if (!Number.isFinite(maxSignals) || maxSignals < 1) {
        process.stderr.write('[poly-ledger weather] Invalid --top\n');
        process.exitCode = 1;
        return;
      }

      try {
        const report = await runWeatherMetarAlphaScan({
          minEdgeBps,
          minLiquidityUsd,
          maxSignals,
        });
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          process.stdout.write(formatWeatherOracleReport(report));
        }
      } catch (err) {
        process.stderr.write(
          `[poly-ledger weather] ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exitCode = 1;
      }
    });
}
