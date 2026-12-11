/**
 * Paper Ledger Commands — CLI handlers for the local paper-trade recorder.
 *
 * Subcommands of `cashclaw paper-ledger`:
 *   add, list, resolve, stats
 *
 * Backed by the SQLite ledger at data/paper-trades.db (paper_trades_v3 schema
 * + resolution fields). `stats` reads real recorded data — it is the source of
 * truth for paper P&L, replacing the old placeholder paper-stats.json.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import { logger } from '../../shared/utils/logger';
import {
  SqlitePaperStore,
  getPaperDbPath,
  type PaperTradeRow,
} from '../paper-recorder/sqlite-paper-store';
import { resolveOpenPaperTrades } from '../paper-recorder/resolution-tracker';
import { runMarketRadar, runQwenBatchCycle } from '../paper-recorder/qwen-batch-runner';
import {
  fetchCleanNewsDigest,
  inspectMarketLive,
} from '../paper-recorder/poly-desk-inspector';
import { runWesternAlphaScan } from '../paper-recorder/poly-western-alpha';
import {
  closeTradeEarlyLive,
  evaluateStrategyTournament,
  evolveStrategyArm,
  runTournamentTick,
} from '../paper-recorder/strategy-tournament';
import {
  armMarketFairValue,
  MAX_PLAUSIBLE_RAW_EDGE,
  PolyRealtimeStreamer,
  readPolySessionHandoff,
  runRealtimeWatchSensor,
  validateThesisSideConsistency,
  writePolySessionHandoff,
  type PolyRunMode,
} from '../paper-recorder/poly-realtime-streamer';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fail(message: string): never {
  logger.error(message);
  process.exit(1);
}

function openStore(): SqlitePaperStore {
  try {
    return new SqlitePaperStore();
  } catch (err) {
    fail(`Failed to open paper ledger at ${getPaperDbPath()}: ${(err as Error).message}`);
  }
}

function formatRow(row: PaperTradeRow): string {
  const modeTag = row.mode === 'shadow' ? '[SHADOW] ' : '';
  let outcome: string;
  if (row.status === 'closed') {
    const tag = row.resolved_outcome ?? row.exit_reason ?? '?';
    outcome = `closed ${tag} pnl=${(row.pnl ?? 0).toFixed(2)}`;
  } else if (typeof row.mtm_pnl === 'number') {
    const sign = row.mtm_pnl >= 0 ? '+' : '';
    const clv =
      typeof row.clv_bps === 'number'
        ? ` clv=${row.clv_bps >= 0 ? '+' : ''}${Math.round(row.clv_bps)}bps`
        : '';
    outcome = `open (mtm=${sign}$${row.mtm_pnl.toFixed(2)}${clv})`;
  } else {
    outcome = 'open';
  }
  const meta: string[] = [];
  if (row.theme) meta.push(`theme=${row.theme}`);
  if (typeof row.est_prob === 'number') meta.push(`pYes=${row.est_prob.toFixed(2)}`);
  const metaStr = meta.length > 0 ? `  [${meta.join(' ')}]` : '';
  return `${modeTag}${row.id}  ${row.side} @${row.entry_price.toFixed(4)}  $${row.size_usd.toFixed(2)}  ${row.source}/${row.strategy}${metaStr}  ${outcome}`;
}

// ─── Registration ─────────────────────────────────────────────────────────────

export function registerPaperLedgerCommands(ledgerCmd: Command): void {

  // ── paper-ledger add ────────────────────────────────────────────────────────

  ledgerCmd
    .command('add')
    .description('Record a paper trade into the local SQLite ledger')
    .requiredOption('--market <conditionId>', 'Polymarket condition id of the market')
    .requiredOption('--side <side>', 'Side bought: YES or NO')
    .requiredOption('--size <usd>', 'Position size in USDC (positive)')
    .requiredOption('--price <price>', 'Entry price per share of the bought side (0..1, exclusive)')
    .option('--strategy <name>', 'Strategy name', 'manual')
    .option('--source <tag>', 'Source tag: qwen | deepseek | swarm | legacy | manual', 'manual')
    .option('--confidence <n>', 'Signal confidence 0..1', '0')
    .option('--prob <pYes>', 'Estimated YES probability (0..1 exclusive) for Brier calibration')
    .option('--thesis <text>', 'Entry thesis + counter-risk summary')
    .option('--theme <slug>', 'Correlation theme bucket (e.g. btc, central-banks, us-fiscal)')
    .option('--fee <rate>', 'Dynamic taker fee decimal at entry')
    .option('--slippage-bps <bps>', 'Orderbook VWAP slippage in basis points')
    .option('--mode <mode>', 'Trade mode: active | shadow', 'active')
    .option('--id <id>', 'Trade id (default: generated)')
    .action((opts: {
      market: string; side: string; size: string; price: string;
      strategy: string; source: string; confidence: string;
      prob?: string; thesis?: string; theme?: string; fee?: string; slippageBps?: string;
      mode?: string; id?: string;
    }) => {
      const mode = (opts.mode ?? 'active').toLowerCase();
      if (mode !== 'active' && mode !== 'shadow') {
        fail(`--mode must be active or shadow (got "${opts.mode}")`);
      }
      const side = opts.side.toUpperCase();
      if (side !== 'YES' && side !== 'NO') fail(`--side must be YES or NO (got "${opts.side}")`);
      const sizeUsd = parseFloat(opts.size);
      if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) fail(`--size must be a positive number (got "${opts.size}")`);
      const entryPrice = parseFloat(opts.price);
      if (!Number.isFinite(entryPrice) || entryPrice <= 0 || entryPrice >= 1) {
        fail(`--price must be between 0 and 1 exclusive (got "${opts.price}")`);
      }
      const confidence = parseFloat(opts.confidence);
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        fail(`--confidence must be between 0 and 1 (got "${opts.confidence}")`);
      }
      let estProb: number | null = null;
      if (opts.prob !== undefined) {
        estProb = parseFloat(opts.prob);
        if (!Number.isFinite(estProb) || estProb <= 0 || estProb >= 1) {
          fail(`--prob must be between 0 and 1 exclusive (got "${opts.prob}")`);
        }
      }
      let takerFee: number | null = null;
      if (opts.fee !== undefined) {
        takerFee = parseFloat(opts.fee);
        if (!Number.isFinite(takerFee) || takerFee < 0 || takerFee >= 0.2) {
          fail(`--fee must be in [0, 0.2) (got "${opts.fee}")`);
        }
      }
      let slippageBps: number | null = null;
      if (opts.slippageBps !== undefined) {
        slippageBps = parseFloat(opts.slippageBps);
        if (!Number.isFinite(slippageBps) || slippageBps < 0) {
          fail(`--slippage-bps must be non-negative (got "${opts.slippageBps}")`);
        }
      }

      // PM-01 guard: reject thesis/side probability inversions and implausible raw edges
      // before recording. The `44hzt` BoE trade was a YES buy at 0.19 with pYes=0.82
      // (Qwen's P(NO/hold) mislabelled) — rawEdge +63% on the wrong side.
      if (estProb !== null && opts.thesis) {
        const yesAsk = side === 'YES' ? entryPrice : 1 - entryPrice;
        const inversion = validateThesisSideConsistency(opts.thesis, estProb, yesAsk);
        if (inversion) {
          fail(`add rejected: ${inversion}`);
        }
        const pWin = side === 'YES' ? estProb : 1 - estProb;
        const rawEdge = pWin - entryPrice;
        if (rawEdge > MAX_PLAUSIBLE_RAW_EDGE) {
          fail(
            `add rejected: rawEdge ${(rawEdge * 100).toFixed(1)}% > ${(MAX_PLAUSIBLE_RAW_EDGE * 100).toFixed(0)}% plausible cap (prob/side inversion suspected)`,
          );
        }
      }

      const store = openStore();
      try {
        const id = opts.id ?? `paper-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        // INSERT OR IGNORE would skip a duplicate id silently — surface it instead
        // of logging a fake success.
        if (store.get(id)) {
          fail(`Trade id "${id}" already exists in the ledger — nothing recorded (ids are never overwritten)`);
        }
        store.record({
          id,
          marketId: opts.market,
          side,
          sizeUsd,
          entryPrice,
          strategy: opts.strategy,
          source: opts.source,
          confidence,
          estProb,
          thesis: opts.thesis ?? null,
          theme: opts.theme ?? null,
          takerFee,
          slippageBps,
          mode,
        });
        logger.info(
          `Recorded ${mode === 'shadow' ? 'SHADOW ' : ''}paper trade ${id} (${side} @${entryPrice} $${sizeUsd} strat=${opts.strategy}${opts.theme ? ` theme=${opts.theme}` : ''}${estProb !== null ? ` pYes=${estProb}` : ''}) → ${store.dbPath}`,
        );
      } finally {
        store.close();
      }
    });

  // ── paper-ledger list ───────────────────────────────────────────────────────

  ledgerCmd
    .command('list')
    .description('List recorded paper trades (newest first)')
    .option('--status <status>', 'Filter: open | closed | all', 'all')
    .option('--source <tag>', 'Filter by source tag')
    .option('--mode <mode>', 'Filter: active | shadow | all', 'active')
    .option('--limit <n>', 'Max rows', '50')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: { status: string; source?: string; mode: string; limit: string; json: boolean }) => {
      const status = opts.status === 'open' || opts.status === 'closed' ? opts.status : undefined;
      if (opts.status !== 'all' && !status) fail(`--status must be open, closed, or all (got "${opts.status}")`);
      const mode = opts.mode.toLowerCase();
      if (mode !== 'active' && mode !== 'shadow' && mode !== 'all') {
        fail(`--mode must be active, shadow, or all (got "${opts.mode}")`);
      }
      const limit = parseInt(opts.limit, 10);
      if (!Number.isFinite(limit) || limit <= 0) fail(`--limit must be a positive integer (got "${opts.limit}")`);

      const store = openStore();
      try {
        const rows = store.list({ status, source: opts.source, mode, limit });
        if (opts.json) {
          // stdout only — logger prefixes would break `| jq` consumers
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, count: rows.length, trades: rows }, null, 2) + '\n');
          return;
        }
        if (rows.length === 0) {
          logger.info('No paper trades recorded yet. Use: cashclaw paper-ledger add ...');
          return;
        }
        logger.info(`Paper ledger: ${store.dbPath} (${rows.length} trade(s))`);
        logger.info('─'.repeat(72));
        for (const row of rows) logger.info(formatRow(row));
      } finally {
        store.close();
      }
    });

  // ── paper-ledger resolve ────────────────────────────────────────────────────

  ledgerCmd
    .command('resolve')
    .description('Settle open trades against real Polymarket outcomes (CLOB API)')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: { json: boolean }) => {
      const store = openStore();
      try {
        const report = await resolveOpenPaperTrades(store);
        if (opts.json) {
          process.stdout.write(JSON.stringify(report, null, 2) + '\n');
          return;
        }
        logger.info(`Checked ${report.checked} open trade(s) → resolved ${report.resolved}, still open ${report.stillOpen}`);
        for (const d of report.details) {
          if (d.outcome) {
            logger.info(`  ${d.id}  market=${d.marketId}  outcome=${d.outcome}  pnl=${(d.pnl ?? 0).toFixed(2)}`);
          }
        }
        if (report.resolved === 0 && report.checked > 0) {
          logger.info('No markets resolved yet — trades stay open until Polymarket settles them.');
        }
      } finally {
        store.close();
      }
    });

  // ── paper-ledger stats ──────────────────────────────────────────────────────

  ledgerCmd
    .command('stats')
    .description('Show real P&L stats from the local SQLite ledger')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: { json: boolean }) => {
      const store = openStore();
      try {
        const s = store.stats();
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ...s }, null, 2) + '\n');
          return;
        }
        const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
        const sign = s.totalPnl >= 0 ? '+' : '';
        logger.info('Paper Ledger Stats (real recorded data)');
        logger.info('─'.repeat(48));
        logger.info(`DB       : ${store.dbPath}`);
        logger.info(`Trades   : ${s.total} total | ${s.open} open | ${s.closed} closed`);
        logger.info(`P&L      : ${sign}$${s.totalPnl.toFixed(2)} (closed trades only)`);
        logger.info(`Wins     : ${s.wins} | Losses: ${s.losses} | Win Rate: ${s.closed > 0 ? pct(s.winRate) : 'n/a'}`);
        const sources = Object.entries(s.bySource);
        if (sources.length > 0) {
          logger.info('By source:');
          for (const [src, v] of sources) {
            logger.info(`  ${src}: ${v.trades} trades, ${v.closed} closed, pnl ${v.pnl >= 0 ? '+' : ''}$${v.pnl.toFixed(2)}`);
          }
        }
      } finally {
        store.close();
      }
    });

  // ── paper-ledger scan (standalone Qwen Batch 1 runner) ──────────────────────

  ledgerCmd
    .command('scan')
    .description('Scan Polymarket Gamma markets with Qwen LLM calibration and record paper trades')
    .option('--llm-url <url>', 'OpenAI-compatible LLM base URL (default: http://127.0.0.1:8088/v1)')
    .option('--llm-model <model>', 'Model id (default: Qwen4-35B-A3B)')
    .option('--max-markets <n>', 'Max markets to fetch/triage per cycle', '24')
    .option('--deep-k <n>', 'Max top-catalyst markets for deep thinking calibration', '8')
    .option('--min-volume <usd>', 'Minimum 24h volume USD', '10000')
    .option('--min-liquidity <usd>', 'Minimum liquidity USD', '5000')
    .option('--min-edge <dec>', 'Minimum net probability edge after spread (0..1)', '0.055')
    .option('--min-confidence <dec>', 'Minimum LLM confidence (0..1)', '0.65')
    .option('--max-days <n>', 'Maximum days until expiry (0 = unlimited)', '45')
    .option('--max-open <n>', 'Maximum open paper trades in ledger', '20')
    .option('--max-trade <usd>', 'Maximum stake per trade USD', '50')
    .option('--bankroll <usd>', 'Reference bankroll USD for Quarter-Kelly', '1000')
    .option('--no-news', 'Disable Google News RSS headline enrichment')
    .option('--once', 'Run a single scan cycle and exit')
    .option('--interval <sec>', 'Seconds between cycles in loop mode', '900')
    .option('--dry-run', 'Evaluate markets without writing trades to SQLite')
    .option('--json', 'Machine-readable JSON output (with --once)')
    .action(async (opts: {
      llmUrl?: string; llmModel?: string;
      maxMarkets: string; deepK: string; minVolume: string; minLiquidity: string;
      minEdge: string; minConfidence: string; maxDays: string;
      maxOpen: string; maxTrade: string; bankroll: string;
      news?: boolean; once?: boolean; interval: string; dryRun?: boolean; json?: boolean;
    }) => {
      const parsePosInt = (v: string, name: string) => {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive integer (got "${v}")`);
        return n;
      };
      const parseNonNegInt = (v: string, name: string) => {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n) || n < 0) fail(`--${name} must be a non-negative integer (got "${v}")`);
        return n;
      };
      const parsePosFloat = (v: string, name: string) => {
        const n = parseFloat(v);
        if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be positive (got "${v}")`);
        return n;
      };
      const parseUnitFloat = (v: string, name: string) => {
        const n = parseFloat(v);
        if (!Number.isFinite(n) || n <= 0 || n >= 1) fail(`--${name} must be in (0, 1) (got "${v}")`);
        return n;
      };

      const batchOpts = {
        llmUrl: opts.llmUrl,
        llmModel: opts.llmModel,
        maxMarkets: parsePosInt(opts.maxMarkets, 'max-markets'),
        deepK: parsePosInt(opts.deepK, 'deep-k'),
        minVolume24h: parsePosFloat(opts.minVolume, 'min-volume'),
        minLiquidity: parsePosFloat(opts.minLiquidity, 'min-liquidity'),
        minEdge: parseUnitFloat(opts.minEdge, 'min-edge'),
        minConfidence: parseUnitFloat(opts.minConfidence, 'min-confidence'),
        maxDaysToExpiry: parseNonNegInt(opts.maxDays, 'max-days'),
        maxOpenPositions: parsePosInt(opts.maxOpen, 'max-open'),
        maxTradeUsd: parsePosFloat(opts.maxTrade, 'max-trade'),
        bankrollUsd: parsePosFloat(opts.bankroll, 'bankroll'),
        enableNews: opts.news !== false,
        dryRun: Boolean(opts.dryRun),
      };
      const intervalSec = parsePosInt(opts.interval, 'interval');

      const logReport = (report: Awaited<ReturnType<typeof runQwenBatchCycle>>) => {
        if (opts.json && opts.once) {
          process.stdout.write(JSON.stringify({ dbPath: getPaperDbPath(), ...report }, null, 2) + '\n');
          return;
        }
        logger.info(
          `[QwenBatch] ${report.timestamp} | resolved=${report.resolution.resolved} ` +
          `| open=${report.openBefore} | fetched=${report.candidatesFetched} | news=${report.newsEnrichedCount} ` +
          `| triaged=${report.triagedCount} | evaluated=${report.marketsEvaluated} | signals=${report.signalsFound} | recorded=${report.recorded}`,
        );
        for (const item of report.items) {
          const probStr = item.estimatedProbability !== null ? item.estimatedProbability.toFixed(3) : 'err';
          const confStr = item.confidence !== null ? item.confidence.toFixed(2) : '-';
          const edgeStr = item.edge !== null ? `${(item.edge * 100).toFixed(1)}%` : '-';
          const sideStr = item.side ? `${item.side} $${item.sizeUsd?.toFixed(2) ?? 0}` : item.action;
          logger.info(
            `  [${sideStr}] mkt=${item.yesPrice.toFixed(3)} qwen=${probStr} conf=${confStr} edge=${edgeStr} | ${item.question.slice(0, 70)}`,
          );
        }
      };

      const store = openStore();
      if (opts.once) {
        try {
          const report = await runQwenBatchCycle(store, batchOpts);
          logReport(report);
        } finally {
          store.close();
        }
        return;
      }

      let stopped = false;
      const stop = () => {
        stopped = true;
        logger.info('[QwenBatch] Stopping scan loop...');
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);

      try {
        while (!stopped) {
          try {
            const report = await runQwenBatchCycle(store, batchOpts);
            logReport(report);
          } catch (err) {
            logger.warn('[QwenBatch] Cycle failed', { err: (err as Error).message });
          }
          if (stopped) break;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, intervalSec * 1000);
            const checker = setInterval(() => {
              if (stopped) {
                clearTimeout(timer);
                clearInterval(checker);
                resolve();
              }
            }, 500);
          });
        }
      } finally {
        store.close();
      }
    });

  // ── paper-ledger radar (zero-KV-eviction briefing) ──────────────────────────

  ledgerCmd
    .command('radar')
    .description('Settle open trades and output top-catalyst Polymarket briefing + crypto spots (no LLM calls)')
    .option('--top <n>', 'Top candidates to display', '10')
    .option('--max-markets <n>', 'Max markets to scan before ranking', '24')
    .option('--max-days <n>', 'Maximum days until expiry (0 = unlimited)', '45')
    .option('--min-volume <usd>', 'Minimum 24h volume USD', '10000')
    .option('--min-liquidity <usd>', 'Minimum liquidity USD', '5000')
    .option('--no-news', 'Disable Google News RSS headline enrichment')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: {
      top: string; maxMarkets: string; maxDays: string;
      minVolume: string; minLiquidity: string; news?: boolean; json?: boolean;
    }) => {
      const parsePosInt = (v: string, name: string) => {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive integer (got "${v}")`);
        return n;
      };
      const parseNonNegInt = (v: string, name: string) => {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n) || n < 0) fail(`--${name} must be a non-negative integer (got "${v}")`);
        return n;
      };
      const parsePosFloat = (v: string, name: string) => {
        const n = parseFloat(v);
        if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be positive (got "${v}")`);
        return n;
      };

      const radarOpts = {
        topK: parsePosInt(opts.top, 'top'),
        maxMarkets: parsePosInt(opts.maxMarkets, 'max-markets'),
        maxDaysToExpiry: parseNonNegInt(opts.maxDays, 'max-days'),
        minVolume24h: parsePosFloat(opts.minVolume, 'min-volume'),
        minLiquidity: parsePosFloat(opts.minLiquidity, 'min-liquidity'),
        enableNews: opts.news !== false,
      };

      const store = openStore();
      try {
        const report = await runMarketRadar(store, radarOpts);
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ...report }, null, 2) + '\n');
          return;
        }

        const spotParts = Object.entries(report.spotPrices).map(
          ([sym, px]) => `${sym}=$${px.toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
        );
        const sign = report.stats.totalPnl >= 0 ? '+' : '';
        const winPct = report.stats.closed > 0 ? `${(report.stats.winRate * 100).toFixed(1)}%` : 'n/a';
        const brierStr =
          report.scorecard.brierScore !== null
            ? `${report.scorecard.brierScore.toFixed(4)} (n=${report.scorecard.scoredCount})`
            : 'n/a (0 settled with --prob)';
        const themeParts = Object.entries(report.scorecard.openByTheme).map(([k, v]) =>
          k === 'untagged' ? `${k}:${v.count} ($${v.exposureUsd.toFixed(0)})` : `${k}:${v.count}/2 ($${v.exposureUsd.toFixed(0)})`,
        );
        const satStr =
          report.scorecard.saturatedThemes.length > 0
            ? `BLOCKED(2/2)=[${report.scorecard.saturatedThemes.join(', ')}]`
            : 'none capped';

        const lines: string[] = [
          `=== POLYMARKET RADAR (${report.timestamp}) ===`,
          `Spots    : ${spotParts.length > 0 ? spotParts.join(' | ') : 'unavailable'}`,
          `Settled  : checked=${report.resolution.checked} resolved=${report.resolution.resolved} stillOpen=${report.resolution.stillOpen}`,
          `Ledger   : open=${report.openCount}/${report.maxOpenPositions} ($${report.scorecard.totalOpenExposureUsd.toFixed(2)}) | closed=${report.stats.closed} (${winPct}) | dailyPnL=$${report.scorecard.dailyRealizedPnl.toFixed(2)} | totalPnL=${sign}$${report.stats.totalPnl.toFixed(2)}`,
          `Risk/Cal : Brier=${brierStr} | Themes=${themeParts.length > 0 ? themeParts.join(', ') : 'none'} | ${satStr}`,
          `Markets  : fetched=${report.candidatesFetched} | news=${report.newsEnrichedCount} | top=${report.candidates.length}`,
          '────────────────────────────────────────────────────────────────────────',
        ];

        report.candidates.forEach((m, idx) => {
          const bid = m.bestBid != null ? m.bestBid.toFixed(3) : '-';
          const ask = m.bestAsk != null ? m.bestAsk.toFixed(3) : '-';
          const spr = m.spread != null ? m.spread.toFixed(3) : '-';
          const h1 = m.oneHourPriceChange != null ? `${(m.oneHourPriceChange * 100).toFixed(1)}%` : '-';
          const d1 = m.oneDayPriceChange != null ? `${(m.oneDayPriceChange * 100).toFixed(1)}%` : '-';
          const w1 = m.oneWeekPriceChange != null ? `${(m.oneWeekPriceChange * 100).toFixed(1)}%` : '-';
          const rules = m.description.replace(/\s+/g, ' ').trim().slice(0, 500);
          const themeBlocked = report.scorecard.saturatedThemes.includes(m.theme) ? ' [THEME CAPPED 2/2]' : '';

          lines.push(
            `[${idx + 1}] ${m.question}`,
            `    id=${m.conditionId} | theme=${m.theme}${themeBlocked} | end=${m.endDateIso ?? '?'} | catalyst=${m.catalystScore.toFixed(2)}`,
            `    yes=${m.yesPrice.toFixed(4)} no=${m.noPrice.toFixed(4)} | bid=${bid} ask=${ask} spr=${spr} | 1h=${h1} 24h=${d1} 7d=${w1}`,
            `    vol24h=$${Math.round(m.volume24hr).toLocaleString('en-US')} | liq=$${Math.round(m.liquidity).toLocaleString('en-US')}`,
          );
          if (m.headlines && m.headlines.length > 0) {
            for (const h of m.headlines.slice(0, 3)) {
              lines.push(`    news: [${h.source}${h.pubDate ? `, ${h.pubDate}` : ''}] ${h.title}`);
            }
          }
          if (rules) {
            lines.push(`    rules: ${rules}`);
          }
        });

        process.stdout.write(lines.join('\n') + '\n');
      } finally {
        store.close();
      }
    });

  // ── paper-ledger inspect (CLOB VWAP + dynamic fee + UMA trap check) ─────────

  ledgerCmd
    .command('inspect <conditionId>')
    .description('Inspect live CLOB orderbook VWAP slippage, OBI/microprice, dynamic taker fee, and UMA resolution traps')
    .option('--size <usd>', 'Target notional order size in USD for VWAP calculation', '50')
    .option('--deep', 'Also fetch recent /v2/trades tape flow & aggressive imbalance')
    .option('--json', 'Machine-readable JSON output')
    .action(async (conditionId: string, opts: { size: string; deep?: boolean; json?: boolean }) => {
      const sizeUsd = parseFloat(opts.size);
      if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) {
        fail(`--size must be a positive number (got "${opts.size}")`);
      }
      let report;
      try {
        report = await inspectMarketLive(conditionId.trim(), {
          sizeUsd,
          includeTape: Boolean(opts.deep),
        });
      } catch (err) {
        fail(`Inspect failed: ${(err as Error).message}`);
      }

      if (opts.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        return;
      }

      const fmtSide = (label: 'YES' | 'NO', s: typeof report.yes) => {
        if (s.vwapPrice === null || s.effectiveCostWithFee === null) {
          return `${label} Book : EMPTY / NO ASKS (bid=${s.bestBid ?? '-'})`;
        }
        const depthTag = s.sufficientDepth ? 'OK' : `PARTIAL($${s.filledUsd}/$${report.targetSizeUsd})`;
        const obiSign = s.obi4c >= 0 ? '+' : '';
        const leadSign = s.microLeadBps >= 0 ? '+' : '';
        return (
          `${label} Book : bid=${s.bestBid?.toFixed(3) ?? '-'} ask=${s.bestAsk?.toFixed(3) ?? '-'} ` +
          `| VWAP($${report.targetSizeUsd})=${s.vwapPrice.toFixed(4)} (${s.slippageBps}bps, depth4c=$${s.depthWithin4cUsd}, ${depthTag}) ` +
          `| fee=${(s.takerFeeRate * 100).toFixed(2)}% => effPrice=${s.effectiveCostWithFee.toFixed(4)} (need pWin>=${s.minRequiredWinProb?.toFixed(4)}) ` +
          `| OBI4c=${obiSign}${s.obi4c.toFixed(2)} micro=${s.microPrice?.toFixed(4) ?? '-'}(${leadSign}${s.microLeadBps}bps) [${s.executionRegime}]`
        );
      };

      const rulesSnippet = report.description.replace(/\s+/g, ' ').trim().slice(0, 750);
      const hrs = report.hoursToExpiry !== null ? `${report.hoursToExpiry}h` : '?';
      const velDays = report.velocityDays !== null ? `${report.velocityDays}d` : '?';
      const lines: string[] = [
        `=== POLYKIT INSPECT: ${report.question} ===`,
        `ID       : ${report.conditionId}`,
        `Meta     : theme=${report.theme} | category=${report.category} | end=${report.endDateIso ?? '?'} (${hrs} left, vel=${velDays})`,
        fmtSide('YES', report.yes),
        fmtSide('NO', report.no),
        `UMA Risk : ${report.uma.riskLevel}${report.uma.flags.length === 0 ? ' (no structural traps detected)' : ''}`,
      ];
      if (report.tape) {
        const t = report.tape;
        const tSign = t.tapeImbalance >= 0 ? '+' : '';
        lines.push(
          `TapeFlow : n=${t.tradeCount} | yesAggr=$${t.yesAggressiveUsd.toFixed(0)} noAggr=$${t.noAggressiveUsd.toFixed(0)} imb=${tSign}${t.tapeImbalance.toFixed(2)} (${t.dominantSide}) | prints>=$500:${t.whalePrints500Count} max=$${t.largestPrintUsd.toFixed(0)} age=${t.lastTradeAgeSec ?? '?'}s`,
        );
      }
      for (const f of report.uma.flags) {
        lines.push(`  ! [${f.code}] ${f.detail}`);
      }
      if (rulesSnippet) {
        lines.push(`Rules    : ${rulesSnippet}`);
      }
      process.stdout.write(lines.join('\n') + '\n');
    });

  // ── paper-ledger news (XML-free Google News RSS digest) ─────────────────────

  ledgerCmd
    .command('news <query>')
    .description('Fetch clean XML-free recent news headlines (when:3d) for a market query')
    .option('--limit <n>', 'Max headlines to return (1..20)', '8')
    .option('--json', 'Machine-readable JSON output')
    .action(async (query: string, opts: { limit: string; json?: boolean }) => {
      const maxItems = parseInt(opts.limit, 10);
      if (!Number.isFinite(maxItems) || maxItems <= 0) {
        fail(`--limit must be a positive integer (got "${opts.limit}")`);
      }
      const items = await fetchCleanNewsDigest(query, { maxItems });
      if (opts.json) {
        process.stdout.write(JSON.stringify({ query, count: items.length, items }, null, 2) + '\n');
        return;
      }
      const lines = [`=== NEWS DIGEST (${items.length}): "${query}" ===`];
      if (items.length === 0) {
        lines.push('No recent headlines found in last 3 days.');
      } else {
        items.forEach((h, i) => {
          lines.push(`${i + 1}. [${h.source}${h.pubDate ? `, ${h.pubDate}` : ''}] ${h.title}`);
        });
      }
      process.stdout.write(lines.join('\n') + '\n');
    });

  // ── paper-ledger scorecard (Brier calibration + theme exposure) ─────────────

  ledgerCmd
    .command('scorecard')
    .description('Show Brier calibration score, probability buckets, and open theme exposure caps')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: { json?: boolean }) => {
      const store = openStore();
      try {
        const card = store.scorecard(Date.now(), 2);
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ...card }, null, 2) + '\n');
          return;
        }
        const winPct = card.closed > 0 ? `${(card.winRate * 100).toFixed(1)}%` : 'n/a';
        const brierStr =
          card.brierScore !== null
            ? `${card.brierScore.toFixed(4)} across ${card.scoredCount} settled trade(s) (<0.20 good, <0.12 sharp)`
            : 'n/a (waiting for trades recorded with --prob to settle)';
        const lines: string[] = [
          '=== POLYKIT CALIBRATION & RISK SCORECARD ===',
          `Trades   : ${card.total} total | ${card.open}/20 open ($${card.totalOpenExposureUsd.toFixed(2)}) | ${card.closed} closed (winRate=${winPct})`,
          `PnL      : daily=$${card.dailyRealizedPnl.toFixed(2)} (halt <= -$50.00) | total=${card.totalRealizedPnl >= 0 ? '+' : ''}$${card.totalRealizedPnl.toFixed(2)}`,
          `Brier    : ${brierStr}`,
        ];
        const themes = Object.entries(card.openByTheme);
        if (themes.length === 0) {
          lines.push('Themes   : no open exposure');
        } else {
          lines.push('Themes   :');
          for (const [th, info] of themes) {
            if (th === 'untagged') {
              lines.push(`  - ${th}: ${info.count} open ($${info.exposureUsd.toFixed(2)})`);
            } else {
              const capNote = info.count >= 2 ? ' [CAPPED 2/2]' : '';
              lines.push(`  - ${th}: ${info.count}/2 open ($${info.exposureUsd.toFixed(2)})${capNote}`);
            }
          }
        }
        if (card.buckets.length > 0) {
          lines.push('Buckets  :');
          for (const b of card.buckets) {
            const bias = b.gap > 0.05 ? 'over-YES' : b.gap < -0.05 ? 'under-YES' : 'calibrated';
            lines.push(
              `  - [${b.label}] n=${b.count} pred=${(b.avgPredictedYes * 100).toFixed(1)}% actual=${(b.actualYesRate * 100).toFixed(1)}% (${bias})`,
            );
          }
        }
        process.stdout.write(lines.join('\n') + '\n');
      } finally {
        store.close();
      }
    });

  // ── paper-ledger tournament-tick (MTM/CLV + Bandit fast pruning) ────────────

  ledgerCmd
    .command('tournament-tick')
    .description('Mark open trades to live CLOB bid/mid (MTM & CLV), harvest >=95c exits, and update 7-arm Bandit allocations')
    .option('--auto-exit', 'Auto-close open trades whose net CLOB bid reaches >= $0.95')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: { autoExit?: boolean; json?: boolean }) => {
      const store = openStore();
      try {
        const report = await runTournamentTick(store, { autoExit: Boolean(opts.autoExit) });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ...report }, null, 2) + '\n');
          return;
        }
        const lines: string[] = [
          `=== POLYKIT TOURNAMENT TICK (${report.timestamp}) ===`,
          `Settled  : checked=${report.resolution.checked} resolved=${report.resolution.resolved} | MTM marked=${report.mtmMarked} | autoExited=${report.autoExited}`,
        ];
        if (report.exitAlerts.length > 0) {
          lines.push('Alerts   :');
          for (const a of report.exitAlerts) {
            const sign = a.mtmPnl >= 0 ? '+' : '';
            lines.push(
              `  ! [${a.signal}] ${a.tradeId} (${a.mode}/${a.strategy}) ${a.side} entry=${a.entryPrice.toFixed(3)} -> liq=${a.liqPrice.toFixed(3)} mtm=${sign}$${a.mtmPnl.toFixed(2)} clv=${a.clvBps}bps | ${a.note}`,
            );
          }
        }
        lines.push('Bandit Leaderboard:');
        for (const s of report.leaderboard) {
          const pnlSign = s.combinedPnl >= 0 ? '+' : '';
          const clvStr = s.avgClvBps !== null ? `${s.avgClvBps >= 0 ? '+' : ''}${s.avgClvBps}bps` : 'n/a';
          const trans = s.transition ? ` ${s.transition}` : '';
          const shadowNote =
            s.status === 'pruned'
              ? ` | shadow=${s.shadowGenTrades}/3 (clv=${s.shadowGenAvgClvBps ?? 'n/a'}bps pnl=$${s.shadowGenPnl.toFixed(2)}) | prune=${s.pruneReason ?? '-'}`
              : '';
          lines.push(
            `  - ${s.name} [gen=${s.generation} ${s.status.toUpperCase()}${trans}] kelly=${s.kellyMultiplier.toFixed(2)}x | eval=${s.evaluatedTrades} pnl=${pnlSign}$${s.combinedPnl.toFixed(2)} clv=${clvStr}${shadowNote}`,
          );
        }
        process.stdout.write(lines.join('\n') + '\n');
      } finally {
        store.close();
      }
    });

  // ── paper-ledger strategies (7-arm Bandit leaderboard & rules) ──────────────

  ledgerCmd
    .command('strategies')
    .description('Show 7-arm Bandit strategy allocations, prune reasons, shadow resurrection progress, and rule directives')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: { json?: boolean }) => {
      const store = openStore();
      try {
        const board = evaluateStrategyTournament(store);
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, strategies: board }, null, 2) + '\n');
          return;
        }
        const lines: string[] = ['=== POLYKIT 7-ARM BANDIT TOURNAMENT ==='];
        for (const s of board) {
          const pnlSign = s.combinedPnl >= 0 ? '+' : '';
          const clvStr = s.avgClvBps !== null ? `${s.avgClvBps >= 0 ? '+' : ''}${s.avgClvBps}bps` : 'n/a';
          const brierStr = s.brierScore !== null ? s.brierScore.toFixed(4) : 'n/a';
          const stateStr = s.status === 'active' ? `ACTIVE (${s.kellyMultiplier.toFixed(2)}x Kelly)` : 'PRUNED -> SHADOW ONLY ($0 active)';
          lines.push(
            `• ${s.name} [gen=${s.generation}] — ${stateStr}`,
            `    eval=${s.evaluatedTrades} (totalActive=${s.activeTrades}) | combinedPnL=${pnlSign}$${s.combinedPnl.toFixed(2)} | avgCLV=${clvStr} | Brier=${brierStr}`,
          );
          if (s.status === 'pruned') {
            lines.push(
              `    pruneReason=${s.pruneReason ?? 'underperforming'} | shadowGen=${s.shadowGenTrades}/3 (clv=${s.shadowGenAvgClvBps ?? 'n/a'}bps pnl=$${s.shadowGenPnl.toFixed(2)})`,
            );
          }
          lines.push(`    rule: ${s.ruleDirective}`);
        }
        process.stdout.write(lines.join('\n') + '\n');
      } finally {
        store.close();
      }
    });

  // ── paper-ledger close-early <tradeId> (live CLOB bid early exit) ───────────

  ledgerCmd
    .command('close-early <tradeId>')
    .description('Exit an open paper trade early into live CLOB bestBid net of dynamic taker fee')
    .option('--reason <reason>', 'Exit reason: take-profit | stop-loss | thesis-broken | capital-rotation', 'thesis-broken')
    .option('--json', 'Machine-readable JSON output')
    .action(async (tradeId: string, opts: { reason: string; json?: boolean }) => {
      const store = openStore();
      try {
        const res = await closeTradeEarlyLive(store, tradeId.trim(), { reason: opts.reason });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ...res }, null, 2) + '\n');
          return;
        }
        const sign = res.pnl >= 0 ? '+' : '';
        process.stdout.write(
          `Closed ${res.trade.id} early (${res.trade.mode}/${res.trade.strategy} ${res.trade.side} entry=${res.trade.entry_price.toFixed(4)} -> netBid=${res.exitPrice.toFixed(4)}) pnl=${sign}$${res.pnl.toFixed(2)} reason=${res.trade.exit_reason}\n`,
        );
      } catch (err) {
        fail(`Early exit failed: ${(err as Error).message}`);
      } finally {
        store.close();
      }
    });

  // ── paper-ledger evolve (Karpathy autoresearch rule mutation ratchet) ───────

  ledgerCmd
    .command('evolve')
    .description('Mutate a strategy arm rule directive and append lineage to data/strategy-evolution.tsv')
    .requiredOption('--strategy <name>', 'Strategy arm name to evolve')
    .requiredOption('--rule <directive>', 'New atomic rule directive (>=15 chars)')
    .requiredOption('--hypothesis <why>', 'Diagnosed failure mode (>=10 chars)')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: { strategy: string; rule: string; hypothesis: string; json?: boolean }) => {
      const store = openStore();
      try {
        const res = evolveStrategyArm(store, {
          strategy: opts.strategy,
          newRule: opts.rule,
          hypothesis: opts.hypothesis,
        });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ...res }, null, 2) + '\n');
          return;
        }
        process.stdout.write(
          `Evolved strategy "${res.updated.name}" -> generation ${res.updated.generation} (${res.updated.status.toUpperCase()})\n` +
            `  rule: ${res.updated.rule_directive}\n` +
            `  tsv : ${res.tsvPath}\n`,
        );
      } catch (err) {
        fail(`Evolve failed: ${(err as Error).message}`);
      } finally {
        store.close();
      }
    });

  // ── paper-ledger stream (24/7 Polymarket WS + Binance WS + Qwen 4) ────────

  ledgerCmd
    .command('stream')
    .description('Run continuous real-time multi-bot Polymarket paper streamer over live CLOB WebSocket + Binance WS + Qwen 4')
    .option('--llm-url <url>', 'OpenAI-compatible Qwen endpoint', 'http://127.0.0.1:8089/v1')
    .option('--llm-model <model>', 'Model id', 'Qwen4-35B-A3B')
    .option('--max-markets <n>', 'Max active markets subscribed on WS', '60')
    .option('--min-edge <dec>', 'Minimum net probability edge after VWAP + fee', '0.05')
    .option('--min-confidence <dec>', 'Minimum calibration confidence', '0.62')
    .option('--fair-ttl-min <n>', 'Fair-value watchbook TTL in minutes', '25')
    .option('--once-ms <ms>', 'Optional bounded run duration in ms (for smoke tests)')
    .action(async (opts: {
      llmUrl: string;
      llmModel: string;
      maxMarkets: string;
      minEdge: string;
      minConfidence: string;
      fairTtlMin: string;
      onceMs?: string;
    }) => {
      const maxMarkets = parseInt(opts.maxMarkets, 10);
      if (!Number.isFinite(maxMarkets) || maxMarkets <= 0) fail(`--max-markets must be > 0`);
      const minEdge = parseFloat(opts.minEdge);
      if (!Number.isFinite(minEdge) || minEdge <= 0 || minEdge >= 1) fail(`--min-edge must be in (0, 1)`);
      const minConfidence = parseFloat(opts.minConfidence);
      if (!Number.isFinite(minConfidence) || minConfidence <= 0 || minConfidence > 1) fail(`--min-confidence must be in (0, 1]`);
      const fairTtlMin = parseInt(opts.fairTtlMin, 10);
      if (!Number.isFinite(fairTtlMin) || fairTtlMin <= 0) fail(`--fair-ttl-min must be > 0`);
      const runDurationMs = opts.onceMs ? parseInt(opts.onceMs, 10) : undefined;
      if (opts.onceMs && (!Number.isFinite(runDurationMs) || runDurationMs! <= 0)) fail(`--once-ms must be > 0`);

      const store = openStore();
      const streamer = new PolyRealtimeStreamer(store, {
        llmUrl: opts.llmUrl,
        llmModel: opts.llmModel,
        maxMarkets,
        minEdge,
        minConfidence,
        fairTtlMin,
        runDurationMs,
      });
      try {
        await streamer.start();
      } finally {
        streamer.stop();
        store.close();
      }
    });

  // ── paper-ledger fair-values (watchbook of live Qwen fair probs) ───────────

  ledgerCmd
    .command('fair-values')
    .description('List Qwen calibrated fair YES probabilities cached for real-time WS sniping')
    .option('--limit <n>', 'Max rows', '25')
    .option('--all', 'Include expired fair values')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: { limit: string; all?: boolean; json?: boolean }) => {
      const limit = parseInt(opts.limit, 10);
      if (!Number.isFinite(limit) || limit <= 0) fail(`--limit must be > 0`);
      const store = openStore();
      try {
        const rows = store.listFairValues({ activeOnly: !opts.all, limit });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, count: rows.length, fairValues: rows }, null, 2) + '\n');
          return;
        }
        if (rows.length === 0) {
          process.stdout.write('No active calibrated fair values yet. Run: poly-ledger stream\n');
          return;
        }
        process.stdout.write(`=== POLYKIT LIVE FAIR-VALUE WATCHBOOK (${rows.length}) ===\n`);
        for (const fv of rows) {
          const ttlMin = Math.max(0, Math.round((fv.expires_at - Date.now()) / 60_000));
          process.stdout.write(
            `• pYes=${fv.fair_prob_yes.toFixed(3)} (mkt=${fv.calibrated_mid.toFixed(3)}) conf=${fv.confidence.toFixed(2)} [${fv.strategy_arm} ${fv.theme} ttl=${ttlMin}m] | ${fv.question.slice(0, 65)}\n`,
          );
        }
      } finally {
        store.close();
      }
    });

  // ── paper-ledger watch (zero-LLM event-blocking WS sensor for CLI TUI) ─────

  ledgerCmd
    .command('watch')
    .description('Listen to live Polymarket CLOB + Binance WebSockets (zero LLM calls) and wake on actionable edge/news/CLV events')
    .option('--timeout <sec>', 'Max seconds to wait before returning a refresh brief', '45')
    .option('--top <n>', 'Max focus markets to inspect & print (1..5)', '2')
    .option('--max-markets <n>', 'Max active markets subscribed on WS', '80')
    .option('--min-edge <dec>', 'Minimum net probability edge for auto WS sniper', '0.05')
    .option('--no-news', 'Disable Google News RSS headline enrichment')
    .option('--no-ws', 'Skip WebSocket connection (fast snapshot/test mode)')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: {
      timeout: string;
      top: string;
      maxMarkets: string;
      minEdge: string;
      news?: boolean;
      ws?: boolean;
      json?: boolean;
    }) => {
      const timeoutSec = parseInt(opts.timeout, 10);
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) fail(`--timeout must be > 0`);
      const topK = parseInt(opts.top, 10);
      if (!Number.isFinite(topK) || topK <= 0) fail(`--top must be > 0`);
      const maxMarkets = parseInt(opts.maxMarkets, 10);
      if (!Number.isFinite(maxMarkets) || maxMarkets <= 0) fail(`--max-markets must be > 0`);
      const minEdge = parseFloat(opts.minEdge);
      if (!Number.isFinite(minEdge) || minEdge <= 0 || minEdge >= 1) fail(`--min-edge must be in (0, 1)`);

      const store = openStore();
      try {
        const rep = await runRealtimeWatchSensor(store, {
          timeoutSec,
          topK,
          maxMarkets,
          minEdge,
          enableNews: opts.news !== false,
          noWs: opts.ws === false,
        });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ...rep }, null, 2) + '\n');
          return;
        }

        const spots = Object.entries(rep.spotPrices)
          .filter(([, v]) => v > 0)
          .map(([k, v]) => `${k}=$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`)
          .join(' ');
        const winPct = rep.scorecard.closed > 0 ? `${(rep.scorecard.winRate * 100).toFixed(0)}%` : 'n/a';
        const pnlSign = rep.scorecard.totalRealizedPnl >= 0 ? '+' : '';
        const brier = rep.scorecard.brierScore !== null ? rep.scorecard.brierScore.toFixed(4) : 'n/a';
        const satStr = rep.scorecard.saturatedThemes.length > 0 ? rep.scorecard.saturatedThemes.join(',') : 'none';
        const armCompact = rep.leaderboard
          .map((s) => `${s.name}:${s.status === 'active' ? `${s.kellyMultiplier.toFixed(2)}x` : `PRUNED(g${s.generation})`}`)
          .join(' | ');

        const lines: string[] = [
          `=== POLYKIT WATCH [${rep.trigger}] (${(rep.elapsedMs / 1000).toFixed(1)}s, ws=${rep.wsMessages}, binance=${rep.binanceTicks}) ===`,
          `Trigger  : ${rep.triggerReason}`,
          `Spots    : ${spots || 'n/a'} | Settled=${rep.resolution.resolved} resolved`,
          `Ledger   : open=${rep.scorecard.open}/20 ($${rep.scorecard.totalOpenExposureUsd.toFixed(0)}) | closed=${rep.scorecard.closed} (${winPct}) | pnl=${pnlSign}$${rep.scorecard.totalRealizedPnl.toFixed(2)} | Brier=${brier} | Capped=[${satStr}]`,
          `Bandit   : ${armCompact}`,
        ];

        if (rep.executions.length > 0) {
          lines.push(`AutoBots : ${rep.executions.map((e) => `${e.kind} ${e.tradeId}(${e.mode}/${e.strategy} ${e.side} @${e.price.toFixed(3)} $${e.amountUsd.toFixed(0)})`).join('; ')}`);
        }
        if (rep.adverseAlerts.length > 0) {
          for (const a of rep.adverseAlerts.slice(0, 3)) {
            lines.push(`ALERT!   : ${a.tradeId} (${a.mode}/${a.strategy} ${a.side}) entry=${a.entryPrice.toFixed(3)} liq=${a.liqPrice?.toFixed(3) ?? '-'} clv=${a.clvBps ?? 0}bps | ${a.question.slice(0, 55)}`);
          }
        }
        rep.focusMarkets.forEach((m, idx) => {
          const yEff = m.yes.effectiveCostWithFee?.toFixed(4) ?? '-';
          const nEff = m.no.effectiveCostWithFee?.toFixed(4) ?? '-';
          const fvStr = m.fairProbYes !== null ? `armed=${m.fairProbYes.toFixed(3)}(${m.fairTtlMin}m)` : 'unarmed';
          lines.push(
            `[${idx + 1}] (${m.triggerReason}) ${m.question}`,
            `    id=${m.conditionId} | theme=${m.theme} | exp=${m.hoursToExpiry ?? '?'}h | UMA=${m.umaRiskLevel}[${m.umaFlags.join(',') || 'OK'}] | ${fvStr}`,
            `    YES eff=${yEff}(slip=${m.yes.slippageBps}bps fee=${(m.yes.takerFeeRate * 100).toFixed(2)}%) | NO eff=${nEff}(slip=${m.no.slippageBps}bps fee=${(m.no.takerFeeRate * 100).toFixed(2)}%)`,
          );
          for (const h of m.headlines.slice(0, 2)) {
            lines.push(`    news: [${h.source}] ${h.title}`);
          }
          if (m.rulesSnippet) {
            lines.push(`    rules: ${m.rulesSnippet.slice(0, 240)}`);
          }
        });
        process.stdout.write(lines.join('\n') + '\n');
      } finally {
        store.close();
      }
    });

  // ── paper-ledger set-fair-value (arm sub-second WS sniper) ─────────────────

  ledgerCmd
    .command('set-fair-value')
    .description('Arm the sub-second WebSocket sniper with Qwen fair YES probability for a conditionId')
    .requiredOption('--market <conditionId>', 'Polymarket conditionId')
    .requiredOption('--prob <pYes>', 'Calibrated YES probability in (0.01, 0.99)')
    .requiredOption('--confidence <n>', 'Signal confidence in [0, 1]')
    .requiredOption('--strategy <armName>', 'Bandit strategy arm name')
    .requiredOption('--thesis <text>', 'Catalyst + counter-risk summary (>= 10 chars)')
    .option('--ttl-min <n>', 'Fair-value TTL in minutes', '30')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: {
      market: string;
      prob: string;
      confidence: string;
      strategy: string;
      thesis: string;
      ttlMin: string;
      json?: boolean;
    }) => {
      const store = openStore();
      try {
        const saved = await armMarketFairValue(store, {
          conditionId: opts.market,
          pYes: parseFloat(opts.prob),
          confidence: parseFloat(opts.confidence),
          strategyArm: opts.strategy,
          thesis: opts.thesis,
          ttlMin: parseInt(opts.ttlMin, 10),
        });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, fairValue: saved }, null, 2) + '\n');
          return;
        }
        process.stdout.write(
          `Armed WS sniper: ${saved.condition_id.slice(0, 14)} pYes=${saved.fair_prob_yes.toFixed(3)} mktMid=${saved.calibrated_mid.toFixed(3)} conf=${saved.confidence.toFixed(2)} [${saved.strategy_arm} ${saved.theme} ttl=${opts.ttlMin}m]\n`,
        );
      } catch (err) {
        fail(`set-fair-value failed: ${(err as Error).message}`);
      } finally {
        store.close();
      }
    });

  // ── paper-ledger handoff (closed-loop session N output -> session N+1 input)

  ledgerCmd
    .command('handoff')
    .description('Read or write the structured /poly-live cross-turn handoff state (data/poly-next-input.json)')
    .option('--show', 'Print current handoff contract for next turn (default if --write absent)')
    .option('--write', 'Persist updated end-of-turn output as next turn input')
    .option('--summary <text>', 'Concise outcome summary of completed cycle')
    .option('--mode-ran <mode>', 'Mode executed: watch | deep-tournament', 'watch')
    .option('--entered <n>', 'Trades entered in completed turn', '0')
    .option('--watch-pos <items>', 'Semicolon-separated open positions needing close check')
    .option('--skip-markets <ids>', 'Comma-separated skipped conditionIds to put on cooldown')
    .option('--skip-ttl-min <n>', 'Cooldown TTL minutes for skipped conditionIds', '30')
    .option('--next-mode <mode>', 'Next recommended mode: auto | watch | deep-tournament', 'auto')
    .option('--first-step <text>', 'Exact first safe step for next turn')
    .option('--file <path>', 'Custom handoff JSON path')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: {
      show?: boolean;
      write?: boolean;
      summary?: string;
      modeRan: string;
      entered: string;
      watchPos?: string;
      skipMarkets?: string;
      skipTtlMin: string;
      nextMode: string;
      firstStep?: string;
      file?: string;
      json?: boolean;
    }) => {
      if (opts.write) {
        const modeRan = opts.modeRan.trim().toLowerCase();
        if (modeRan !== 'watch' && modeRan !== 'deep-tournament') {
          fail(`--mode-ran must be watch or deep-tournament (got "${opts.modeRan}")`);
        }
        const nextMode = opts.nextMode.trim().toLowerCase();
        if (nextMode !== 'auto' && nextMode !== 'watch' && nextMode !== 'deep-tournament') {
          fail(`--next-mode must be auto, watch, or deep-tournament (got "${opts.nextMode}")`);
        }
        if (!opts.summary || opts.summary.trim().length < 5) {
          fail('--summary "<outcome>" (>= 5 chars) is required with --write');
        }
        const entered = parseInt(opts.entered, 10);
        if (!Number.isFinite(entered) || entered < 0) fail('--entered must be >= 0');
        const skipTtlMin = parseInt(opts.skipTtlMin, 10);
        if (!Number.isFinite(skipTtlMin) || skipTtlMin <= 0) fail('--skip-ttl-min must be > 0');

        const saved = writePolySessionHandoff(
          {
            lastMode: modeRan as PolyRunMode,
            lastSummary: opts.summary,
            tradesEnteredLastTurn: entered,
            recommendedNextMode: nextMode as PolyRunMode | 'auto',
            watchPositions: (opts.watchPos ?? '')
              .split(';')
              .map((s) => s.trim())
              .filter(Boolean),
            skipMarketIds: (opts.skipMarkets ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            skipTtlMin,
            firstSafeStep:
              opts.firstStep ??
              (nextMode === 'deep-tournament' || (nextMode === 'auto' && entered === 0)
                ? 'Run poly-ledger tournament-tick --auto-exit, poly-ledger alpha --deep --top 8, and poly-ledger radar --top 12'
                : 'Run poly-ledger watch --timeout 35 --top 2'),
          },
          opts.file,
        );
        if (opts.json) {
          process.stdout.write(JSON.stringify(saved, null, 2) + '\n');
          return;
        }
        process.stdout.write(
          `Saved /poly-live handoff seq=#${saved.sessionSeq} (nextMode=${saved.recommendedNextMode}, zeroTurns=${saved.consecutiveZeroTradeTurns}, skipCooldowns=${Object.keys(saved.skipMarkets).length})\n`,
        );
        return;
      }

      const h = readPolySessionHandoff(opts.file);
      if (opts.json) {
        process.stdout.write(JSON.stringify(h, null, 2) + '\n');
        return;
      }
      const skipCount = Object.keys(h.skipMarkets).length;
      const lines = [
        `=== POLY-LIVE NEXT CYCLE INPUT (seq=#${h.sessionSeq}) ===`,
        `PrevMode    : ${h.lastMode} | entered=${h.tradesEnteredLastTurn} | zeroTradeStreak=${h.consecutiveZeroTradeTurns}`,
        `PrevSummary : ${h.lastSummary}`,
        `NextMode    : ${h.recommendedNextMode} | activeSkipCooldowns=${skipCount}`,
        `WatchPos    : ${h.watchPositions.length > 0 ? h.watchPositions.join(' ; ') : 'none'}`,
        `FirstStep   : ${h.firstSafeStep}`,
      ];
      process.stdout.write(lines.join('\n') + '\n');
    });

  // ── paper-ledger scout-packet (1-call bundled Step-1 scout for 1-slot/multi-slot speed)

  ledgerCmd
    .command('scout-packet')
    .description('Run tournament-tick, strategies, alpha, radar, top-K inspect & news in parallel and write a concise packet')
    .option('--deep', 'Include Data API v2 smart-money whale consensus and CLOB /v2/trades tape flow')
    .option('--top <n>', 'Max ranked signals/radar items to scan', '8')
    .option('--inspect-top <n>', 'Max uncapped candidates to inspect live', '2')
    .option('--size <usd>', 'Target USD notional for VWAP/fee inspection', '50')
    .option('--out <path>', 'Write packet atomically under /tmp/poly-* (prints short summary to stdout)')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: {
      deep?: boolean;
      top: string;
      inspectTop: string;
      size: string;
      out?: string;
      json?: boolean;
    }) => {
      const topK = parseInt(opts.top, 10);
      const inspectTop = parseInt(opts.inspectTop, 10);
      const sizeUsd = parseFloat(opts.size);
      if (!Number.isFinite(topK) || topK <= 0) fail('--top must be > 0');
      if (!Number.isFinite(inspectTop) || inspectTop < 0) fail('--inspect-top must be >= 0');
      if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) fail('--size must be > 0');

      let resolvedOut: string | null = null;
      if (opts.out) {
        resolvedOut = path.resolve(opts.out.trim());
        if (!resolvedOut.startsWith('/tmp/poly-') && !resolvedOut.startsWith('/private/tmp/poly-')) {
          fail(`--out path must resolve under /tmp/poly-* (got "${opts.out}")`);
        }
      }

      const store = openStore();
      try {
        const tick = await runTournamentTick(store, { autoExit: true });
        const strategies = evaluateStrategyTournament(store);
        const [alpha, radar] = await Promise.all([
          runWesternAlphaScan(store, { deep: Boolean(opts.deep), topK }),
          runMarketRadar(store, { topK: Math.max(topK, 10), enableNews: false }),
        ]);

        const handoff = readPolySessionHandoff();
        const skipSet = new Set(Object.keys(handoff.skipMarkets ?? {}).map((k) => k.toLowerCase()));
        const satSet = new Set(radar.scorecard.saturatedThemes.map((t) => t.toLowerCase()));
        const prunedArms = strategies.filter((s) => s.status === 'pruned');

        const selectedMap = new Map<string, {
          conditionId: string;
          question: string;
          theme: string;
          sourceTag: string;
          alphaSummary?: string;
        }>();

        for (const sig of alpha.signals) {
          if (selectedMap.size >= inspectTop) break;
          if (sig.themeCapped || sig.onCooldown || sig.alreadyOpen) continue;
          if (skipSet.has(sig.conditionId.toLowerCase())) continue;
          selectedMap.set(sig.conditionId, {
            conditionId: sig.conditionId,
            question: sig.question,
            theme: sig.theme,
            sourceTag: `${sig.kind}/${sig.strategyArm} (${(sig.estimatedEdge * 100).toFixed(1)}% edge, ${sig.velocityBpsPerDay}bps/d)`,
            alphaSummary: sig.alphaSummary,
          });
        }

        for (const c of radar.candidates) {
          if (selectedMap.size >= inspectTop) break;
          if (selectedMap.has(c.conditionId)) continue;
          if (satSet.has(c.theme.toLowerCase()) || skipSet.has(c.conditionId.toLowerCase())) continue;
          selectedMap.set(c.conditionId, {
            conditionId: c.conditionId,
            question: c.question,
            theme: c.theme,
            sourceTag: `radar (catalyst=${c.catalystScore.toFixed(2)})`,
          });
        }

        // Optional 1 shadow candidate when a PRUNED arm has generation >= 2
        if (prunedArms.some((s) => s.generation >= 2)) {
          const shadowPick = alpha.signals.find(
            (s) => !selectedMap.has(s.conditionId) && !s.alreadyOpen && !skipSet.has(s.conditionId.toLowerCase()),
          ) ?? radar.candidates.find(
            (c) => !selectedMap.has(c.conditionId) && !skipSet.has(c.conditionId.toLowerCase()),
          );
          if (shadowPick) {
            selectedMap.set(shadowPick.conditionId, {
              conditionId: shadowPick.conditionId,
              question: shadowPick.question,
              theme: shadowPick.theme,
              sourceTag: 'shadow-gen2+',
            });
          }
        }

        const selected = Array.from(selectedMap.values());
        const inspected = await Promise.all(
          selected.map(async (item) => {
            const qWords = item.question
              .replace(/[^a-zA-Z0-9\s]/g, ' ')
              .trim()
              .split(/\s+/)
              .slice(0, 4)
              .join(' ');
            const [inspRes, newsRes] = await Promise.allSettled([
              inspectMarketLive(item.conditionId, { sizeUsd, includeTape: Boolean(opts.deep) }),
              qWords ? fetchCleanNewsDigest(qWords, { maxItems: 5 }) : Promise.resolve([]),
            ]);
            return {
              item,
              inspect: inspRes.status === 'fulfilled' ? inspRes.value : null,
              inspectError: inspRes.status === 'rejected' ? String(inspRes.reason) : null,
              news: newsRes.status === 'fulfilled' ? newsRes.value : [],
            };
          }),
        );

        const openTrades = store.list({ status: 'open', mode: 'all', limit: 20 });
        const skippedList: string[] = [];
        for (const sig of alpha.signals) {
          if (sig.themeCapped || sig.onCooldown || skipSet.has(sig.conditionId.toLowerCase())) {
            const reason = sig.themeCapped ? `THEME_CAPPED(${sig.theme})` : 'COOLDOWN';
            skippedList.push(`${sig.conditionId} ${sig.question.slice(0, 40)} [${reason}]`);
          }
        }

        const packetLines: string[] = [
          `# PolyKit v3 Packet — seq=#${handoff.sessionSeq} (${tick.timestamp})`,
          '',
          '## MTM / Alerts',
          `tick: checked=${tick.resolution.checked} resolved=${tick.resolution.resolved} marked=${tick.mtmMarked} autoExited=${tick.autoExited} | ALERTS=${tick.exitAlerts.length}`,
          `Open ${radar.openCount}/${radar.maxOpenPositions} ($${radar.scorecard.totalOpenExposureUsd.toFixed(0)}) | dailyPnL=$${radar.scorecard.dailyRealizedPnl.toFixed(2)} | totalPnL=$${radar.stats.totalPnl.toFixed(2)} | closed=${radar.stats.closed}`,
        ];
        for (const a of tick.exitAlerts) {
          packetLines.push(`! [${a.signal}] ${a.tradeId} (${a.mode}/${a.strategy}) ${a.side} mtm=$${a.mtmPnl.toFixed(2)} clv=${a.clvBps}bps | ${a.note}`);
        }
        for (const t of openTrades.slice(0, 12)) {
          packetLines.push(`- ${t.id} ${t.side}@${t.entry_price.toFixed(4)} $${t.size_usd} ${t.strategy} ${t.theme ?? 'untagged'} mtm=${t.mtm_pnl !== null && t.mtm_pnl !== undefined ? `$${t.mtm_pnl.toFixed(2)}` : 'n/a'} clv=${t.clv_bps ?? 'n/a'}`);
        }
        packetLines.push('', '## Arms');
        for (const s of strategies) {
          const clv = s.avgClvBps !== null ? `${s.avgClvBps}bps` : 'n/a';
          packetLines.push(`- ${s.name} [gen=${s.generation} ${s.status.toUpperCase()}] kelly=${s.kellyMultiplier.toFixed(2)}x eval=${s.evaluatedTrades} pnl=$${s.combinedPnl.toFixed(2)} clv=${clv}`);
        }
        const themeSummary = Object.entries(radar.scorecard.openByTheme)
          .map(([k, v]) => `${k}:${v.count}`)
          .join(', ');
        packetLines.push(
          '',
          '## Theme Caps',
          `BLOCKED(2/2)=[${radar.scorecard.saturatedThemes.join(', ') || 'none'}] | ${themeSummary || 'none'}`,
          '',
          `## Candidates (${inspected.length})`,
        );

        if (inspected.length === 0) {
          packetLines.push('CANDIDATES: NONE — all top alpha hits capped/on-cooldown or no uncapped catalyst above floor.');
        } else {
          inspected.forEach(({ item, inspect, inspectError, news }, idx) => {
            if (!inspect) {
              packetLines.push(`${idx + 1}. ${item.conditionId} "${item.question}" [${item.sourceTag}] -> inspect error: ${inspectError ?? 'unknown'}`);
              return;
            }
            const hrs = inspect.hoursToExpiry !== null ? `${inspect.hoursToExpiry}h` : '?';
            const rules = inspect.description.replace(/\s+/g, ' ').trim().slice(0, 420);
            packetLines.push(`${idx + 1}. ${inspect.conditionId} "${inspect.question}" (${inspect.theme}, ${hrs}, ${item.sourceTag})`);
            if (item.alphaSummary) packetLines.push(`   Alpha: ${item.alphaSummary}`);
            if (inspect.yes.effectiveCostWithFee !== null) {
              packetLines.push(`   YES effPrice=${inspect.yes.effectiveCostWithFee.toFixed(4)} (VWAP=${inspect.yes.vwapPrice?.toFixed(4)}, ${inspect.yes.slippageBps}bps, fee=${(inspect.yes.takerFeeRate * 100).toFixed(2)}%, need>=${inspect.yes.minRequiredWinProb?.toFixed(4)}) OBI4c=${inspect.yes.obi4c.toFixed(2)} micro=${inspect.yes.microPrice?.toFixed(4) ?? '-'}(${inspect.yes.microLeadBps}bps) [${inspect.yes.executionRegime}]`);
            }
            if (inspect.no.effectiveCostWithFee !== null) {
              packetLines.push(`   NO effPrice=${inspect.no.effectiveCostWithFee.toFixed(4)} (VWAP=${inspect.no.vwapPrice?.toFixed(4)}, ${inspect.no.slippageBps}bps, fee=${(inspect.no.takerFeeRate * 100).toFixed(2)}%, need>=${inspect.no.minRequiredWinProb?.toFixed(4)}) OBI4c=${inspect.no.obi4c.toFixed(2)} micro=${inspect.no.microPrice?.toFixed(4) ?? '-'}(${inspect.no.microLeadBps}bps) [${inspect.no.executionRegime}]`);
            }
            const tapeStr = inspect.tape ? `Tape n=${inspect.tape.tradeCount} imb=${inspect.tape.tapeImbalance.toFixed(2)}(${inspect.tape.dominantSide})` : 'Tape=off';
            packetLines.push(`   UMA=${inspect.uma.riskLevel} flags=[${inspect.uma.flags.join(',')}] | ${tapeStr}`);
            if (rules) packetLines.push(`   Rules: ${rules}`);
            if (news.length > 0) {
              packetLines.push(`   News: ${news.slice(0, 4).map((n) => `[${n.source}] ${n.title}`).join(' ; ')}`);
            }
          });
        }

        if (skippedList.length > 0) {
          packetLines.push('', '## Skipped (initial filter)', ...skippedList.slice(0, 8).map((s) => `- ${s}`));
        }
        const validInspectedCount = inspected.filter((x) => x.inspect !== null).length;
        packetLines.push('', '## Verdict', validInspectedCount > 0 ? `CANDIDATES: ${validInspectedCount}` : 'CANDIDATES: NONE');

        const packetText = packetLines.join('\n') + '\n';
        if (resolvedOut) {
          const tmpOut = `${resolvedOut}.${process.pid}.tmp`;
          fs.writeFileSync(tmpOut, packetText, 'utf8');
          fs.renameSync(tmpOut, resolvedOut);
        }

        if (opts.json) {
          process.stdout.write(JSON.stringify({ out: resolvedOut, tick, strategies, alpha, radar, inspected }, null, 2) + '\n');
          return;
        }
        if (resolvedOut) {
          process.stdout.write(
            `Wrote packet -> ${resolvedOut} (${Buffer.byteLength(packetText, 'utf8')}B) | open=${radar.openCount}/${radar.maxOpenPositions} | alerts=${tick.exitAlerts.length} | pruned=${prunedArms.length} | candidates=${validInspectedCount}\n`,
          );
          return;
        }
        process.stdout.write(packetText);
      } finally {
        store.close();
      }
    });

  // ── paper-ledger alpha (Western 24/7 structural + smart-money + velocity) ───

  ledgerCmd
    .command('alpha')
    .description('Run zero-LLM Western 24/7 structural alpha engines (NegRisk overround, monotonicity, smart-money decay, endgame velocity)')
    .option('--deep', 'Include Data API v2 multi-wallet Smart-Money whale consensus & decay scan')
    .option('--top <n>', 'Max ranked signals to print', '8')
    .option('--max-days <n>', 'Max days until expiry', '60')
    .option('--min-liquidity <usd>', 'Minimum market liquidity USD', '3000')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: { deep?: boolean; top: string; maxDays: string; minLiquidity: string; json?: boolean }) => {
      const topK = parseInt(opts.top, 10);
      const maxDaysToExpiry = parseInt(opts.maxDays, 10);
      const minLiquidity = parseFloat(opts.minLiquidity);
      if (!Number.isFinite(topK) || topK <= 0) fail('--top must be > 0');
      if (!Number.isFinite(maxDaysToExpiry) || maxDaysToExpiry <= 0) fail('--max-days must be > 0');
      if (!Number.isFinite(minLiquidity) || minLiquidity < 0) fail('--min-liquidity must be >= 0');

      const store = openStore();
      try {
        const rep = await runWesternAlphaScan(store, {
          deep: Boolean(opts.deep),
          topK,
          maxDaysToExpiry,
          minLiquidity,
        });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ...rep }, null, 2) + '\n');
          return;
        }
        const capped = rep.saturatedThemes.length > 0 ? rep.saturatedThemes.join(',') : 'none';
        const lines: string[] = [
          `=== POLYKIT WESTERN ALPHA [${rep.deep ? 'DEEP' : 'FAST'}] (${rep.timestamp}) ===`,
          `Scanned  : events=${rep.eventsScanned} negrisk=${rep.negriskEventsChecked} whales=${rep.whalesScanned}(${rep.positionsInspected} pos) | hits=${rep.signalsFound} | capped=[${capped}]`,
        ];
        if (rep.signals.length === 0) {
          lines.push('No structural/smart-money/endgame signals cleared filters.');
        } else {
          rep.signals.forEach((s, idx) => {
            const flags = [
              s.themeCapped ? 'THEME_CAPPED' : '',
              s.onCooldown ? 'COOLDOWN' : '',
            ].filter(Boolean).join(',');
            const flagStr = flags ? ` [${flags}]` : '';
            lines.push(
              `[${idx + 1}] [${s.kind}] ${s.question.slice(0, 74)}${flagStr}`,
              `    id=${s.conditionId} | arm=${s.strategyArm} | side=${s.recommendedSide}@${s.marketMidPrice.toFixed(3)} | estEdge=${(s.estimatedEdge * 100).toFixed(1)}% | exp=${s.hoursToExpiry}h | vel=${s.velocityBpsPerDay}bps/d | theme=${s.theme}`,
              `    alpha: ${s.alphaSummary}`,
            );
          });
        }
        process.stdout.write(lines.join('\n') + '\n');
      } finally {
        store.close();
      }
    });
}
