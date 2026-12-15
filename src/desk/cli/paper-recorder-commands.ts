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
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Command } from 'commander';
import { logger } from '../../shared/utils/logger';
import {
  SqlitePaperStore,
  getPaperDbPath,
  type PaperTradeRow,
} from '../paper-recorder/sqlite-paper-store';
import { resolveOpenPaperTrades } from '../paper-recorder/resolution-tracker';
import { runMarketRadar, runQwenBatchCycle } from '../paper-recorder/qwen-batch-runner';
import { fetchCleanNewsDigest, inspectMarketLive } from '../paper-recorder/poly-desk-inspector';
import { runWesternAlphaScan } from '../paper-recorder/poly-western-alpha';
import {
  runWeatherMetarAlphaScan,
  type WeatherOracleScanReport,
} from '../paper-recorder/poly-weather-oracle';
import { alignedGapBps, fetchCrossVenueIntel, formatIntelLine } from '../paper-recorder/poly-intel';
import { toKalshiVenueL2Quote } from '../paper-recorder/poly-intel-kalshi';
import { evaluateCrossVenueTransfer } from '../paper-recorder/poly-cross-venue-transfer-engine';
import {
  evaluateScoutCrossVenueTransfer,
  formatScoutCrossVenueLine,
  type ScoutCrossVenueRow,
} from '../paper-recorder/poly-cross-venue-scout';
// ALPHA-04: expose the Engine A cross-venue transfer evaluator on the CLI surface
// (scout-packet wiring + integration contract tests).
export { evaluateCrossVenueTransfer };
import { registerPolyDevilCommands } from './poly-devil-commands';
import { registerPolyIntelCommands } from './poly-intel-commands';
import { registerPolyProofCommands } from './poly-proof-commands';
import { registerPolyWeatherCommands } from './poly-weather-commands';
import { startDeskCockpitServer } from '../paper-recorder/poly-desk-cockpit-server';
import {
  formatCalibrationHoldLine,
  selectCalibrationHoldCandidate,
  type CalibrationCandidate,
} from '../paper-recorder/poly-calibration-selector';
import {
  autoSeedFairValues,
  formatAutoSeedLine,
  type AutoSeedCandidate,
} from '../paper-recorder/poly-fair-value-auto-seeder';
import {
  formatKyChinhProposalLines,
  generateKyChinhProposals,
  type SubgraphCandidate,
} from '../paper-recorder/poly-ky-chinh-subgraph';
import { computeWarPosture, resolveEffectiveBankrollUsd } from '../paper-recorder/poly-binh-phap-engine';
import {
  formatCompactMultiAssetPacket,
  runMultiAssetSleeveScan,
} from '../multi-asset/multi-asset-sleeve-router';
import { fetchLiveMultiAssetFeed } from '../multi-asset/multi-asset-live-feed';
import { recordMultiAssetShadowSignals } from '../multi-asset/multi-asset-shadow-ledger';
import {
  evaluateShadowLedgerOos,
  formatMultiAssetOosScorecard,
  readShadowLedgerEntries,
} from '../multi-asset/multi-asset-shadow-evaluator';
import {
  aggregateFleetTelemetry,
  exportAnonymizedNodeTelemetry,
} from '../multi-asset/fleet-telemetry-bridge';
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
import {
  classifyMarketTerrain,
  evaluateFiveSpies,
  extractUmaFlagCodes,
} from '../paper-recorder/poly-binh-phap-engine';
import {
  formatBinhPhapDirectiveLines,
  identifyZombieTrimTargets,
  planPreemptiveThemeSwaps,
  prescribeTacticalOrder,
} from '../paper-recorder/poly-binh-phap-tactics';
import {
  buildBestShadowProbeCmd,
  evaluateHarvestCandidates,
  type ShadowProbeCandidate,
} from '../paper-recorder/poly-harvest-and-shadow-weapons';
import {
  formatCompactQuantMentorLines,
  formatDetailedQuantMentorReport,
} from '../paper-recorder/poly-quant-mentor-explainer';
import { renderBloombergQuantTerminal } from '../paper-recorder/poly-quant-mentor-tui';
import {
  currentPostureForStore,
  listMakerAmbushes,
  makeAmbushMaintenanceProbe,
  makeSweepSnapshotCache,
  placeMakerAmbush,
  sweepAndFillMakerAmbushes,
} from '../paper-recorder/poly-binh-phap-ambush';
import { executeKyChinhBasket } from '../paper-recorder/poly-binh-phap-basket';
import type { BasketLegInput } from '../paper-recorder/poly-binh-phap-types';
import {
  evaluateSoloGraduationGates,
  evaluateSingleArmGoLiveGate,
  formatSoloPostMortemTable,
  normalizeEventDedupeKey,
} from '../paper-recorder/poly-solo-graduation-gates';
import { evaluateQwenDistillRoiGate } from '../paper-recorder/poly-qwen-distill-gate';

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

export function assertSafePolyTmpOutPath(rawOut: string): string {
  const trimmed = String(rawOut || '').trim();
  if (!trimmed) throw new Error('--out path cannot be empty');
  const resolved = path.resolve(trimmed);
  if (!resolved.startsWith('/tmp/poly-') && !resolved.startsWith('/private/tmp/poly-')) {
    throw new Error(`--out path must resolve under /tmp/poly-* (got "${rawOut}")`);
  }
  // Walk upward to the deepest existing ancestor (catching nested non-existent subdirs
  // under a symlinked parent as well as dangling symlinks).
  let probe = path.dirname(resolved);
  while (probe && probe !== path.dirname(probe)) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(probe);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        probe = path.dirname(probe);
        continue;
      }
      throw err;
    }
    let realProbe: string;
    try {
      realProbe = fs.realpathSync(probe);
    } catch (err) {
      if (st.isSymbolicLink() && (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`--out parent is a dangling symlink (got "${rawOut}")`);
      }
      throw err;
    }
    if (
      realProbe !== '/tmp' &&
      realProbe !== '/private/tmp' &&
      !realProbe.startsWith('/tmp/') &&
      !realProbe.startsWith('/private/tmp/')
    ) {
      throw new Error(`--out parent escapes /tmp via symlink (got "${rawOut}")`);
    }
    break;
  }
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) {
      throw new Error(`--out refuses to write through symlink (got "${rawOut}")`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  return resolved;
}

// ─── ALPHA-01: Clean-Room METAR/Weather oracle (best-effort) ─────────────────
// scout-packet runs this to surface daily-resolving weather edges (METAR floor +
// ensemble CDF). It must NEVER fail the packet: offline Gamma/METAR/Open-Meteo
// upstreams or slow responses resolve to null via a short timeout race.
const WEATHER_ORACLE_SCAN_TIMEOUT_MS = 15_000;

export interface ScoutSelectedCandidate {
  conditionId: string;
  question: string;
  theme: string;
  sourceTag: string;
  sourceKind?: string;
  recommendedSide?: 'YES' | 'NO';
  estimatedEdge?: number;
  velocityBpsPerDay?: number;
  alphaSummary?: string;
}

/**
 * Inject top Weather/METAR daily-resolving edges into `selectedMap` so they pass through
 * `inspectMarketLive` -> `classifyMarketTerrain` -> `## Candidates` (`actionableCount`).
 */
export function appendWeatherCandidatesToSelectedMap(
  selectedMap: Map<string, ScoutSelectedCandidate>,
  weather: WeatherOracleScanReport | null,
  opts: {
    inspectTop: number;
    maxWeather?: number;
    openMarketIds: ReadonlySet<string>;
    restingAmbushIds?: ReadonlySet<string>;
    skipSet: ReadonlySet<string>;
    weatherThemeCapped: boolean;
    nowMs?: number;
  },
): number {
  if (!weather?.signals?.length || opts.weatherThemeCapped) return 0;
  const maxWeather = opts.maxWeather ?? 3;
  const nowMs = opts.nowMs ?? Date.now();
  const existingIds = new Set(Array.from(selectedMap.keys()).map((k) => k.trim().toLowerCase()));
  let added = 0;
  for (const sig of weather.signals) {
    if (selectedMap.size >= opts.inspectTop || added >= maxWeather) break;
    const condLower = sig.conditionId.trim().toLowerCase();
    if (!condLower) continue;
    if (selectedMap.has(sig.conditionId) || existingIds.has(condLower)) continue;
    if (opts.openMarketIds.has(condLower) || opts.restingAmbushIds?.has(condLower)) continue;
    if (opts.skipSet.has(condLower)) continue;
    existingIds.add(condLower);
    const estimatedEdge = Math.max(0, sig.edgeBps / 10_000);
    const targetEndMs = Date.parse(`${sig.targetDateIso}T23:59:59Z`);
    const days = Number.isFinite(targetEndMs) ? Math.max(0.25, (targetEndMs - nowMs) / 86_400_000) : 1;
    const velocityBpsPerDay = Math.round(sig.edgeBps / days);
    selectedMap.set(sig.conditionId, {
      conditionId: sig.conditionId,
      question: sig.question,
      theme: 'weather',
      sourceTag: `WEATHER_METAR/${sig.edgeKind} (${(estimatedEdge * 100).toFixed(1)}% edge, ${velocityBpsPerDay}bps/d)`,
      sourceKind: 'WEATHER_METAR',
      recommendedSide: sig.recommendedSide,
      estimatedEdge,
      velocityBpsPerDay,
      alphaSummary: `METAR ${sig.city}/${sig.icao} ${sig.targetDateIso} ${sig.bucketLabel} pYes=${sig.modelProbYes.toFixed(2)} vs mkt=${sig.marketYesPrice.toFixed(2)} (${sig.modelCount} models)`,
    });
    added += 1;
  }
  return added;
}

export async function scanWeatherOracleBestEffort(
  timeoutMs: number = WEATHER_ORACLE_SCAN_TIMEOUT_MS,
): Promise<WeatherOracleScanReport | null> {
  const scan = runWeatherMetarAlphaScan({
    minEdgeBps: 600,
    minLiquidityUsd: 500,
    maxSignals: 4,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      scan,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function probeLiveAmbushQuote(
  amb: {
    condition_id: string;
    token_id: string;
    side: 'YES' | 'NO';
    size_usd: number;
    created_at: number;
  },
  deps?: {
    inspectFn?: typeof inspectMarketLive;
    fetchImpl?: typeof fetch;
  },
): Promise<{
  bestAsk: number | null;
  lowestPrintSincePlacement: number | null;
  toxicityScore?: number;
}> {
  try {
    const inspectFn = deps?.inspectFn ?? inspectMarketLive;
    const fetchImpl = deps?.fetchImpl ?? fetch;
    const snap = await inspectFn(amb.condition_id, { sizeUsd: amb.size_usd, includeTape: false });
    const sideSnap = amb.side === 'YES' ? snap.yes : snap.no;
    let lowestPrint: number | null = null;
    try {
      const resp = await fetchImpl(
        `https://data-api.polymarket.com/v2/trades?condition=${encodeURIComponent(amb.condition_id)}&limit=25`,
        { headers: { 'User-Agent': 'algo-trader/4.0' }, signal: AbortSignal.timeout(3500) },
      );
      if (resp.ok) {
        const body = (await resp.json()) as
          | { data?: Array<{ condition_id?: string; outcome?: string; price?: number | string; timestamp?: number | string }> }
          | Array<{ condition_id?: string; outcome?: string; price?: number | string; timestamp?: number | string }>;
        const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
        const normCond = amb.condition_id.trim().toLowerCase();
        for (const tr of rows) {
          if (tr.condition_id && String(tr.condition_id).trim().toLowerCase() !== normCond) continue;
          const numTs = Number(tr.timestamp);
          const parsedIso = typeof tr.timestamp === 'string' && !Number.isFinite(numTs) ? Date.parse(tr.timestamp) : NaN;
          const baseTs = Number.isFinite(numTs) && numTs > 0 ? numTs : parsedIso;
          const tsMs = baseTs > 0 && baseTs < 1e12 ? baseTs * 1000 : baseTs;
          if (!Number.isFinite(tsMs) || tsMs < amb.created_at) continue;
          const out = String(tr.outcome ?? '').trim().toUpperCase();
          const rawPx = Number(tr.price);
          if (!Number.isFinite(rawPx) || rawPx <= 0 || rawPx >= 1) continue;
          const sidePx = out === amb.side ? rawPx : out === (amb.side === 'YES' ? 'NO' : 'YES') ? 1 - rawPx : NaN;
          if (Number.isFinite(sidePx)) {
            lowestPrint = lowestPrint === null ? sidePx : Math.min(lowestPrint, sidePx);
          }
        }
      }
    } catch {
      // Fall back to live orderbook bestAsk only
    }
    // P0-1: Never pass Polymarket internal microPrice/vwapPrice as `currentFairProbYes`
    // into `shouldCancelAdverseAmbush` — doing so compares model est_prob against the
    // venue's own mid and self-cancels every healthy Maker Ambush on the first sweep.
    const sideObi = sideSnap.obi4c ?? 0;
    const toxicityScore = sideObi <= -0.45 ? Math.min(1, Math.abs(sideObi)) : 0;
    return {
      bestAsk: sideSnap.bestAsk,
      lowestPrintSincePlacement: lowestPrint,
      toxicityScore,
    };
  } catch {
    return { bestAsk: null, lowestPrintSincePlacement: null };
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
    .option('--skip-clob-check', 'Skip live CLOB mid-price parity check (offline/unit-test only)')
    .action(async (opts: {
      market: string; side: string; size: string; price: string;
      strategy: string; source: string; confidence: string;
      prob?: string; thesis?: string; theme?: string; fee?: string; slippageBps?: string;
      mode?: string; id?: string; skipClobCheck?: boolean;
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

      if (opts.strategy.trim().toLowerCase() === 'calibration-hold') {
        if (sizeUsd > 15) {
          fail(`add rejected: calibration-hold sleeve caps size at $15.00 (got $${sizeUsd})`);
        }
        if (estProb === null) {
          fail('add rejected: calibration-hold sleeve requires --prob <pYes> for Brier calibration');
        }
      }

      if (side === 'NO' && estProb !== null && estProb > 0.8 && entryPrice > 0.6) {
        fail(
          `add rejected: side=NO with --prob ${estProb} and --price ${entryPrice} looks like YES prob/price inversion (pass --price <noAsk> and --prob <pYes>)`,
        );
      }

      const marketId = opts.market.trim();
      // Live CLOB ask parity guard: reject --price diverging >300bps from live side ask (eliminates YES/NO price inversion)
      if (!opts.skipClobCheck && /^0x[0-9a-f]{10,}$/i.test(marketId)) {
        let liveSnap: Awaited<ReturnType<typeof inspectMarketLive>> | null = null;
        try {
          liveSnap = await inspectMarketLive(marketId, { sizeUsd, includeTape: false });
        } catch {
          // Non-fatal if offline / CLOB unreachable
        }
        if (liveSnap) {
          const sideBook = side === 'YES' ? liveSnap.yes : liveSnap.no;
          const liveAsk = sideBook.effectiveCostWithFee ?? sideBook.vwapPrice ?? sideBook.bestAsk;
          if (liveAsk !== null && liveAsk !== undefined && liveAsk > 0 && liveAsk < 1) {
            const diffBps = Math.round(Math.abs(entryPrice - liveAsk) * 10_000);
            if (diffBps > 300) {
              fail(
                `add rejected: --price ${entryPrice} diverges ${diffBps}bps (>300bps) from live ${side} ask ${liveAsk.toFixed(4)} (check YES/NO price inversion)`,
              );
            }
          }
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
        if (mode === 'active' && store.hasOpenTradeForMarket(marketId)) {
          fail(
            `add rejected: market "${marketId}" already has an open active position — duplicate/self-hedge blocked`,
          );
        }
        store.record({
          id,
          marketId,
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
        const openRows = store.list({ status: 'open' });
        const harvestTargets = evaluateHarvestCandidates(openRows);
        for (const h of harvestTargets.slice(0, 4)) {
          lines.push(
            `Harvest  : [HARVEST_NOW] ${h.tradeId} ${h.side} mtm=+$${h.mtmPnlUsd.toFixed(2)} (${h.reason}) -> ${h.suggestedCmd}`,
          );
        }
        const mentorHandoff = readPolySessionHandoff();
        lines.push(
          '',
          ...formatCompactQuantMentorLines({
            scorecard: card,
            openTrades: openRows,
            handoff: mentorHandoff,
          }),
        );
        process.stdout.write(lines.join('\n') + '\n');
      } finally {
        store.close();
      }
    });

  // ── paper-ledger mentor (live Vietnamese Quant Mentor companion) ───────────

  ledgerCmd
    .command('mentor')
    .description('Display Bloomberg-style real-time Vietnamese Quant Mentor terminal (read-only)')
    .option('--watch', 'Auto-refresh live Bloomberg Quant Mentor view in terminal')
    .option('--interval <sec>', 'Refresh interval in seconds when using --watch (min 2)', '3')
    .option('--db <path>', 'Explicit path to live paper-trades.db (auto-detects main repo when run from a worktree)')
    .option('--plain', 'Plain uncolored text output (disable Bloomberg ANSI TUI)')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: { watch?: boolean; interval?: string; db?: string; plain?: boolean; json?: boolean }) => {
      const resolveLivePaths = (): { dbPath: string; handoffPath: string } => {
        if (opts.db) {
          const abs = path.resolve(opts.db);
          return { dbPath: abs, handoffPath: path.join(path.dirname(abs), 'poly-next-input.json') };
        }
        const cwdDb = getPaperDbPath();
        const cwdHandoff = path.join(path.dirname(cwdDb), 'poly-next-input.json');
        if (fs.existsSync(cwdDb) && fs.existsSync(cwdHandoff)) {
          return { dbPath: cwdDb, handoffPath: cwdHandoff };
        }
        try {
          const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          const mainRoot = path.dirname(path.resolve(process.cwd(), commonDir));
          const mainDb = path.join(mainRoot, 'data', 'paper-trades.db');
          const mainHandoff = path.join(mainRoot, 'data', 'poly-next-input.json');
          if (fs.existsSync(mainDb)) return { dbPath: mainDb, handoffPath: mainHandoff };
        } catch {
          // fallback to cwd paths
        }
        return { dbPath: cwdDb, handoffPath: cwdHandoff };
      };

      let tickIndex = 0;
      const renderOnce = (): void => {
        const { dbPath, handoffPath } = resolveLivePaths();
        const store = new SqlitePaperStore(dbPath);
        try {
          const card = store.scorecard(Date.now(), 2);
          const openRows = store.list({ status: 'open' });
          const handoff = readPolySessionHandoff(handoffPath);
          if (opts.json) {
            process.stdout.write(
              JSON.stringify(
                {
                  dbPath: store.dbPath,
                  handoffPath,
                  scorecard: card,
                  handoff,
                  compactLines: formatCompactQuantMentorLines({ scorecard: card, openTrades: openRows, handoff }),
                },
                null,
                2,
              ) + '\n',
            );
            return;
          }
          if (opts.watch) process.stdout.write('\x1b[H\x1b[J');
          const output = opts.plain
            ? formatDetailedQuantMentorReport({ scorecard: card, openTrades: openRows, handoff })
            : renderBloombergQuantTerminal(
                { scorecard: card, openTrades: openRows, handoff },
                {
                  columns: process.stdout.columns || 88,
                  color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
                  tickIndex: tickIndex++,
                },
              );
          process.stdout.write(output);
        } finally {
          store.close();
        }
      };

      renderOnce();
      if (!opts.watch || opts.json) return;

      const sec = Math.max(2, Number.isFinite(Number(opts.interval)) ? Math.round(Number(opts.interval)) : 3);
      await new Promise<void>((resolve) => {
        const timer = setInterval(renderOnce, sec * 1000);
        const stop = (): void => {
          clearInterval(timer);
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });

  // ── paper-ledger desk-ui (Bloomberg Dark Web Cockpit on 127.0.0.1) ──────────

  ledgerCmd
    .command('desk-ui')
    .description('Launch localhost-only (127.0.0.1) Bloomberg Dark Web Cockpit with realtime SSE stream')
    .option('--port <n>', 'Local TCP port on 127.0.0.1 (default: 4190)', '4190')
    .option('--interval <sec>', 'SSE push interval in seconds (default: 3)', '3')
    .option('--db <path>', 'Override SQLite paper-trades.db path (auto-detects live main DB by default)')
    .action(async (opts: { port?: string; interval?: string; db?: string }) => {
      const rawPort = opts.port?.trim() ? Number(opts.port) : Number.NaN;
      const port = Number.isInteger(rawPort) ? Math.max(1024, Math.min(65535, rawPort)) : 4190;
      const rawInt = opts.interval?.trim() ? Number(opts.interval) : Number.NaN;
      const intervalMs = Math.max(1, Number.isFinite(rawInt) ? Math.round(rawInt) : 3) * 1000;
      const handle = await startDeskCockpitServer({ port, intervalMs, dbPath: opts.db });
      logger.info(`POLYKIT <GO> Bloomberg Web Cockpit running at ${handle.url} (127.0.0.1 read-only, SSE ${intervalMs / 1000}s)`);
      logger.info('Press Ctrl+C to stop.');
      await new Promise<void>((resolve) => {
        const stop = (): void => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          void handle.close().finally(resolve);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });

  // ── paper-ledger multi-asset-scan (4-Sleeve QuantLib Bridge — 100% Paper) ───

  ledgerCmd
    .command('multi-asset-scan')
    .description('Run 4-sleeve Multi-Asset QuantLib scan (--live public feed, --input <path>, or --demo fixture; 100% Paper)')
    .option('--live', 'Fetch strictly public read-only Hyperliquid + Binance funding & ETH/BTC ticks (zero API keys)')
    .option('--input <path>', 'Path to real read-only market snapshot JSON (recentMarketReturns, fundingQuotes, pairLabel, pairSeries)')
    .option('--demo', 'Explicitly run with labeled synthetic DEMO_FIXTURE inputs (never used silently)')
    .option('--record-shadow', 'Record actionable Sleeve B/C signals to isolated data/multi-asset-shadow-ledger.jsonl ($0 paper; forbidden with --demo)')
    .option('--json', 'Output structured JSON instead of compact qwen-poly packet')
    .option('--equity <usd>', 'Paper equity base in USD (default: 1000)', '1000')
    .action(async (opts: { live?: boolean; input?: string; demo?: boolean; recordShadow?: boolean; json?: boolean; equity?: string }) => {
      const modeCount = Number(Boolean(opts.live)) + Number(Boolean(opts.input)) + Number(Boolean(opts.demo));
      if (modeCount !== 1) {
        process.stderr.write('Error: provide exactly one of --live, --input <snapshot.json>, or --demo.\n');
        process.exitCode = 2;
        return;
      }
      if (opts.recordShadow && opts.demo) {
        process.stderr.write('Error: --record-shadow cannot be used with --demo synthetic fixtures.\n');
        process.exitCode = 2;
        return;
      }
      const dbPath = getPaperDbPath();
      let dailyRealizedPnlUsd = 0;
      let postureMode = 'CHINH_CHIEN';
      if (fs.existsSync(dbPath)) {
        const store = new SqlitePaperStore(dbPath, { readOnly: true });
        try {
          const card = store.scorecard(Date.now(), 2);
          dailyRealizedPnlUsd = Number.isFinite(card.dailyRealizedPnl) ? card.dailyRealizedPnl : 0;
          const openMtmPnl = store.list({ status: 'open' }).reduce((acc, r) => {
            const v = Number(r.mtm_pnl);
            return acc + (Number.isFinite(v) ? v : 0);
          }, 0);
          postureMode = computeWarPosture({
            dailyRealizedPnl: dailyRealizedPnlUsd,
            openMtmPnl,
            brierScore: card.brierScore != null && Number.isFinite(card.brierScore) ? card.brierScore : null,
          }).mode;
        } finally {
          store.close();
        }
      }
      let dataMode: 'LIVE_PUBLIC_FEED' | 'INPUT_SNAPSHOT' | 'DEMO_FIXTURE' = 'DEMO_FIXTURE';
      let snapshot: {
        recentMarketReturns?: readonly number[];
        fundingQuotes?: ReadonlyArray<{ venueId: string; symbol: string; fundingRate: number; fundingIntervalHours: number; markPrice: number; takerFeeRate: number }>;
        pairLabel?: string;
        pairSeries?: ReadonlyArray<{ priceY: number; priceX: number }>;
        polymarketMidPrice?: number;
        polymarketInventory?: number;
      };
      if (opts.live) {
        dataMode = 'LIVE_PUBLIC_FEED';
        const live = await fetchLiveMultiAssetFeed();
        if (!live.ok) {
          process.stderr.write(`Error: live public multi-asset feeds unavailable (${live.warnings.join('; ')})\n`);
          process.exitCode = 1;
          return;
        }
        snapshot = {
          recentMarketReturns: live.recentMarketReturns,
          fundingQuotes: live.fundingQuotes,
          pairLabel: live.pairLabel,
          pairSeries: live.pairSeries,
        };
      } else if (opts.input) {
        dataMode = 'INPUT_SNAPSHOT';
        snapshot = JSON.parse(fs.readFileSync(path.resolve(opts.input), 'utf8')) as typeof snapshot;
      } else {
        snapshot = {
          recentMarketReturns: [0.004, -0.003, 0.006, 0.002, -0.001, 0.005],
          fundingQuotes: [
            { venueId: 'hyperliquid', symbol: 'BTC-PERP', fundingRate: 0.00018, fundingIntervalHours: 1, markPrice: 92000, takerFeeRate: 0.00035 },
            { venueId: 'binance', symbol: 'BTC-PERP', fundingRate: 0.0001, fundingIntervalHours: 8, markPrice: 92005, takerFeeRate: 0.0004 },
          ],
          pairLabel: 'ETH/BTC',
          pairSeries: [
            { priceY: 3200, priceX: 92000 }, { priceY: 3210, priceX: 92100 }, { priceY: 3195, priceX: 92050 },
            { priceY: 3205, priceX: 92200 }, { priceY: 3215, priceX: 92150 }, { priceY: 3260, priceX: 92100 },
          ],
          polymarketMidPrice: 0.54,
          polymarketInventory: 0,
        };
      }
      const res = await runMultiAssetSleeveScan({
        dataMode,
        totalPaperEquityUsd: Math.max(100, Number(opts.equity) || 1000),
        dailyRealizedPnlUsd,
        postureMode,
        recentMarketReturns: snapshot.recentMarketReturns ?? [],
        fundingQuotes: snapshot.fundingQuotes ?? [],
        pairLabel: snapshot.pairLabel ?? 'ETH/BTC',
        pairSeries: snapshot.pairSeries ?? [],
        polymarketMidPrice: snapshot.polymarketMidPrice,
        polymarketInventory: snapshot.polymarketInventory ?? 0,
      });
      if (dataMode === 'LIVE_PUBLIC_FEED') {
        const outPath = path.join(path.dirname(dbPath), 'multi-asset-latest.json');
        const tmp = `${outPath}.${process.pid}.tmp`;
        try {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(tmp, `${JSON.stringify(res, null, 2)}\n`, 'utf8');
          fs.renameSync(tmp, outPath);
        } catch {
          try { fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
        }
      }
      let shadowMeta: { recorded: number; skippedDuplicates: number; ledgerFile: string } | undefined;
      if (opts.recordShadow) {
        try {
          const ledgerPath = path.join(path.dirname(dbPath), 'multi-asset-shadow-ledger.jsonl');
          const rec = recordMultiAssetShadowSignals(res, ledgerPath);
          shadowMeta = {
            recorded: rec.recorded.length,
            skippedDuplicates: rec.skippedDuplicates,
            ledgerFile: path.basename(ledgerPath),
          };
        } catch (err) {
          process.stderr.write(`Error: failed to record shadow ledger (${err instanceof Error ? err.message : String(err)})\n`);
          process.exitCode = 1;
          return;
        }
      }
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(shadowMeta ? { ...res, shadowLedger: shadowMeta } : res, null, 2)}\n`);
      } else {
        const shadowNote = shadowMeta
          ? `\nShadowLedger: recorded=${shadowMeta.recorded} skippedDup=${shadowMeta.skippedDuplicates} (${shadowMeta.ledgerFile})`
          : '';
        process.stdout.write(`${formatCompactMultiAssetPacket(res)}${shadowNote}\n`);
      }
    });

  ledgerCmd
    .command('multi-asset-scorecard')
    .description('Evaluate isolated Multi-Asset Shadow Ledger OOS PnL, 1.5x stress, and >=30-sample pre-live gates (100% Paper)')
    .option('--live', 'Fetch live public ETH/BTC ratio for Sleeve C mark-to-market settlement')
    .option('--json', 'Output structured JSON scorecard')
    .action(async (opts: { live?: boolean; json?: boolean }) => {
      const dbPath = getPaperDbPath();
      const ledgerPath = path.join(path.dirname(dbPath), 'multi-asset-shadow-ledger.jsonl');
      const entries = readShadowLedgerEntries(ledgerPath);
      const currentPairRatios: Record<string, number> = {};
      if (opts.live) {
        const feed = await fetchLiveMultiAssetFeed();
        const lastBar = feed.pairSeries[feed.pairSeries.length - 1];
        if (
          lastBar &&
          Number.isFinite(lastBar.priceY) &&
          lastBar.priceY > 0 &&
          Number.isFinite(lastBar.priceX) &&
          lastBar.priceX > 0
        ) {
          currentPairRatios[feed.pairLabel] = Number((lastBar.priceY / lastBar.priceX).toFixed(8));
        }
        if (!feed.ok || Object.keys(currentPairRatios).length === 0) {
          process.stderr.write(`Error: live public pair ratio unavailable (${feed.warnings.join('; ') || 'empty pairSeries'})\n`);
          process.exitCode = 1;
          return;
        }
      }
      const report = evaluateShadowLedgerOos(entries, { currentPairRatios });
      process.stdout.write(`${opts.json ? JSON.stringify(report, null, 2) : formatMultiAssetOosScorecard(report)}\n`);
    });

  ledgerCmd
    .command('fleet-telemetry')
    .description('Export anonymized node telemetry or aggregate multi-node inbox for qwen-code (100% Paper, 0 PII/secrets)')
    .option('--export', 'Export anonymized local node telemetry JSON')
    .option('--aggregate', 'Aggregate fleet-node-*.json from inbox into data/fleet-telemetry-summary.json')
    .option('--out <dir>', 'Directory to write fleet-node-<hash>.json when using --export')
    .option('--inbox <dir>', 'Directory containing fleet-node-*.json packets (default: data/fleet-inbox)')
    .option('--target-git-sha <sha>', 'Exclude nodes not running this git SHA from fleet rollups')
    .option('--endpoint <url>', 'Optional HTTPS endpoint to POST anonymized telemetry when using --export')
    .action(async (opts: { export?: boolean; aggregate?: boolean; out?: string; inbox?: string; targetGitSha?: string; endpoint?: string }) => {
      if (Number(Boolean(opts.export)) + Number(Boolean(opts.aggregate)) !== 1) {
        process.stderr.write('Error: provide exactly one of --export or --aggregate.\n');
        process.exitCode = 2;
        return;
      }
      const dbPath = getPaperDbPath();
      const dataDir = path.dirname(dbPath);
      if (opts.export) {
        const packet = exportAnonymizedNodeTelemetry({ dbPath });
        if (opts.out) {
          const outDir = path.resolve(opts.out);
          fs.mkdirSync(outDir, { recursive: true });
          const target = path.join(outDir, `fleet-node-${packet.nodeHash}.json`);
          const tmp = `${target}.${process.pid}.tmp`;
          try {
            fs.writeFileSync(tmp, `${JSON.stringify(packet, null, 2)}\n`, 'utf8');
            fs.renameSync(tmp, target);
          } catch (err) {
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
            throw err;
          }
        }
        if (opts.endpoint) {
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(opts.endpoint);
          } catch {
            process.stderr.write('Error: --endpoint must be a valid https:// URL\n');
            process.exitCode = 2;
            return;
          }
          const host = parsedUrl.hostname.toLowerCase();
          const isPrivateHost =
            host === 'localhost' ||
            host === '::1' ||
            host === '[::1]' ||
            host.endsWith('.local') ||
            host.endsWith('.internal') ||
            /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
          if (parsedUrl.protocol !== 'https:' || isPrivateHost) {
            process.stderr.write('Error: --endpoint must use public https:// host (private/loopback blocked)\n');
            process.exitCode = 2;
            return;
          }
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (process.env.FLEET_TELEMETRY_TOKEN) headers.Authorization = `Bearer ${process.env.FLEET_TELEMETRY_TOKEN}`;
          try {
            const res = await fetch(parsedUrl.toString(), {
              method: 'POST',
              headers,
              body: JSON.stringify(packet),
              redirect: 'error',
              signal: AbortSignal.timeout(6000),
            });
            if (!res.ok) {
              process.stderr.write(`Error: telemetry endpoint HTTP ${res.status}\n`);
              process.exitCode = 1;
              return;
            }
          } catch (err) {
            process.stderr.write(`Error: telemetry endpoint request failed (${err instanceof Error ? err.message : 'network error'})\n`);
            process.exitCode = 1;
            return;
          }
        }
        process.stdout.write(`${JSON.stringify(packet, null, 2)}\n`);
        return;
      }
      const inboxDir = opts.inbox ? path.resolve(opts.inbox) : path.join(dataDir, 'fleet-inbox');
      const outPath = path.join(dataDir, 'fleet-telemetry-summary.json');
      try {
        const summary = aggregateFleetTelemetry(inboxDir, {
          outPath,
          targetGitSha: opts.targetGitSha?.trim() || undefined,
        });
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      } catch (err) {
        process.stderr.write(`Error: failed to aggregate fleet telemetry (${err instanceof Error ? err.message : String(err)})\n`);
        process.exitCode = 1;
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
        const res = await closeTradeEarlyLive(store, tradeId.trim(), {
          reason: opts.reason,
          caller: process.env.POLYKIT_CALLER || 'qwen-poly',
        });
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
        const watchAmbushFills = await sweepAndFillMakerAmbushes(store, {
          quoteProbe: probeLiveAmbushQuote,
          maintenanceProbe: makeAmbushMaintenanceProbe(makeSweepSnapshotCache()),
        });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ dbPath: store.dbPath, ambushFills: watchAmbushFills, ...rep }, null, 2) + '\n');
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
        if (watchAmbushFills.length > 0) {
          lines.push(`PhụcKích : FILLED 0%-fee Maker -> ${watchAmbushFills.map((f) => `${f.id}(${f.side}@${f.entry_price.toFixed(3)} $${f.size_usd.toFixed(0)})`).join('; ')}`);
        }
        if (rep.adverseAlerts.length > 0) {
          for (const a of rep.adverseAlerts.slice(0, 3)) {
            lines.push(`ALERT!   : ${a.tradeId} (${a.mode}/${a.strategy} ${a.side}) entry=${a.entryPrice.toFixed(3)} liq=${a.liqPrice?.toFixed(3) ?? '-'} clv=${a.clvBps ?? 0}bps | ${a.question.slice(0, 55)}`);
          }
        }
        const watchHarvests = evaluateHarvestCandidates(store.list({ status: 'open' }));
        for (const h of watchHarvests.slice(0, 3)) {
          lines.push(`HARVEST! : [HARVEST_NOW] ${h.tradeId} ${h.side} mtm=+$${h.mtmPnlUsd.toFixed(2)} (${h.reason}) -> ${h.suggestedCmd}`);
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
              .split(/[;,]/)
              .map((s) => s.trim())
              .filter(Boolean),
            skipMarketIds: (opts.skipMarkets ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            skipTtlMin,
            strictHexSkipIds: true,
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
        const filledAmbushes = await sweepAndFillMakerAmbushes(store, {
          quoteProbe: probeLiveAmbushQuote,
          maintenanceProbe: makeAmbushMaintenanceProbe(makeSweepSnapshotCache()),
        });
        const restingAmbushes = listMakerAmbushes(store, { restingOnly: true });
        const [alpha, radar, weather] = await Promise.all([
          runWesternAlphaScan(store, { deep: Boolean(opts.deep), topK }),
          runMarketRadar(store, { topK: Math.max(topK, 10), enableNews: false }),
          scanWeatherOracleBestEffort(),
        ]);

        const openTrades = store.list({ status: 'open', mode: 'active', limit: 100 });
        const posture = currentPostureForStore(store);
        const zombies = identifyZombieTrimTargets(openTrades);
        const swaps = planPreemptiveThemeSwaps(openTrades, alpha.signals);
        const swapCandidateIds = new Set(swaps.map((sw) => sw.candidateId));
        const effectiveSizeUsd = Math.max(10, Math.min(sizeUsd, posture.maxStakeUsd || 15));

        const handoff = readPolySessionHandoff();
        const skipSet = new Set(Object.keys(handoff.skipMarkets ?? {}).map((k) => k.toLowerCase()));
        const satSet = new Set(radar.scorecard.saturatedThemes.map((t) => t.toLowerCase()));
        const prunedArms = strategies.filter((s) => s.status === 'pruned');

        const selectedMap = new Map<string, ScoutSelectedCandidate>();

        for (const sig of alpha.signals) {
          if (selectedMap.size >= inspectTop) break;
          if (sig.onCooldown || sig.alreadyOpen) continue;
          if (skipSet.has(sig.conditionId.toLowerCase())) continue;
          if (sig.hoursToExpiry > 336 && sig.velocityBpsPerDay < 45) continue; // Pre-veto QUAI_DIA >14d low-velocity traps
          const isSwapTarget = swapCandidateIds.has(sig.conditionId);
          if (sig.themeCapped && !isSwapTarget && posture.mode !== 'AN_BINH') continue;
          const swapNote = isSwapTarget ? ' [QUÂN_TRANH_SWAP]' : '';
          selectedMap.set(sig.conditionId, {
            conditionId: sig.conditionId,
            question: sig.question,
            theme: sig.theme,
            sourceTag: `${sig.kind}/${sig.strategyArm}${swapNote} (${(sig.estimatedEdge * 100).toFixed(1)}% edge, ${sig.velocityBpsPerDay}bps/d)`,
            sourceKind: sig.kind,
            recommendedSide: sig.recommendedSide,
            estimatedEdge: sig.estimatedEdge,
            velocityBpsPerDay: sig.velocityBpsPerDay,
            alphaSummary: sig.alphaSummary,
          });
        }

        // Inject daily-resolving Weather/METAR oracle edges into ## Candidates before generic radar
        const openMarketIds = new Set(openTrades.map((t) => t.market_id.trim().toLowerCase()));
        const restingAmbushIds = new Set(restingAmbushes.map((a) => a.condition_id.trim().toLowerCase()));
        appendWeatherCandidatesToSelectedMap(selectedMap, weather, {
          inspectTop,
          maxWeather: 3,
          openMarketIds,
          restingAmbushIds,
          skipSet,
          weatherThemeCapped: satSet.has('weather') && posture.mode !== 'AN_BINH',
        });

        for (const c of radar.candidates) {
          if (selectedMap.size >= inspectTop) break;
          if (selectedMap.has(c.conditionId)) continue;
          if ((satSet.has(c.theme.toLowerCase()) && posture.mode !== 'AN_BINH') || skipSet.has(c.conditionId.toLowerCase())) continue;
          selectedMap.set(c.conditionId, {
            conditionId: c.conditionId,
            question: c.question,
            theme: c.theme,
            sourceTag: `radar (catalyst=${c.catalystScore.toFixed(2)})`,
            sourceKind: 'RADAR',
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
              sourceKind: 'SHADOW',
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
            const [inspRes, newsRes, intelRes] = await Promise.allSettled([
              inspectMarketLive(item.conditionId, { sizeUsd: effectiveSizeUsd, includeTape: Boolean(opts.deep) }),
              qWords ? fetchCleanNewsDigest(qWords, { maxItems: 5 }) : Promise.resolve([]),
              opts.deep ? fetchCrossVenueIntel(item.question) : Promise.resolve(null),
            ]);
            return {
              item,
              inspect: inspRes.status === 'fulfilled' ? inspRes.value : null,
              inspectError: inspRes.status === 'rejected' ? String(inspRes.reason) : null,
              news: newsRes.status === 'fulfilled' ? newsRes.value : [],
              intel: intelRes.status === 'fulfilled' ? intelRes.value : null,
            };
          }),
        );

        // ALPHA-04: Engine A cross-venue price-transfer scan (zero candles) — reuses the
        // Kalshi intel fetched above; fail-closed per candidate (SKIP rows, never fabricated).
        const crossVenueNowMs = Date.now();
        const crossVenueRows: ScoutCrossVenueRow[] = inspected.flatMap(({ inspect, intel }) =>
          inspect === null
            ? []
            : [
                evaluateScoutCrossVenueTransfer(
                  {
                    conditionId: inspect.conditionId,
                    question: inspect.question,
                    endDateIso: inspect.endDateIso,
                    yesBestBid: inspect.yes.bestBid,
                    yesBestAsk: inspect.yes.bestAsk,
                    yesBidDepthUsd: inspect.yes.bidDepthWithin4cUsd,
                    yesAskDepthUsd: inspect.yes.depthWithin4cUsd,
                    yesObi4c: inspect.yes.obi4c,
                    tapeImbalance: inspect.tape?.tapeImbalance ?? null,
                    tapeDominantSide: inspect.tape?.dominantSide ?? null,
                    umaRiskLevel: inspect.uma.riskLevel,
                    kalshi: intel?.kalshi ?? null,
                  },
                  crossVenueNowMs,
                ),
              ],
        );

        const skippedList: string[] = [];
        for (const sig of alpha.signals) {
          const skipForCap = posture.mode !== 'AN_BINH' && sig.themeCapped && !swapCandidateIds.has(sig.conditionId);
          if (skipForCap || sig.onCooldown || skipSet.has(sig.conditionId.toLowerCase())) {
            const reason = skipForCap ? `THEME_CAPPED(${sig.theme})` : 'COOLDOWN/SKIP';
            skippedList.push(`${sig.conditionId} ${sig.question.slice(0, 40)} [${reason}]`);
          }
        }

        const packetLines: string[] = [
          `# PolyKit v4 Binh Pháp Packet — seq=#${handoff.sessionSeq} (${tick.timestamp})`,
          '',
          ...formatBinhPhapDirectiveLines({
            posture,
            zombies,
            swaps,
            restingAmbushes,
            filledAmbushIds: filledAmbushes.map((f) => f.id),
          }),
          '',
          '## MTM / Alerts',
          `tick: checked=${tick.resolution.checked} resolved=${tick.resolution.resolved} marked=${tick.mtmMarked} autoExited=${tick.autoExited} | ALERTS=${tick.exitAlerts.length}`,
          `Open ${radar.openCount}/${radar.maxOpenPositions} ($${radar.scorecard.totalOpenExposureUsd.toFixed(0)}) | dailyPnL=$${radar.scorecard.dailyRealizedPnl.toFixed(2)} | totalPnL=$${radar.stats.totalPnl.toFixed(2)} | closed=${radar.stats.closed}`,
        ];
        for (const a of tick.exitAlerts) {
          packetLines.push(`! [${a.signal}] ${a.tradeId} (${a.mode}/${a.strategy}) ${a.side} mtm=$${a.mtmPnl.toFixed(2)} clv=${a.clvBps}bps | ${a.note}`);
        }
        const packetHarvests = evaluateHarvestCandidates(openTrades);
        for (const h of packetHarvests.slice(0, 4)) {
          packetLines.push(`! [HARVEST_NOW] ${h.tradeId} ${h.side} mtm=+$${h.mtmPnlUsd.toFixed(2)} (${h.reason}) -> ${h.suggestedCmd}`);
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
        );
        packetLines.push('', '## Weather / METAR Oracle');
        if (weather === null) {
          packetLines.push('OFFLINE/TIMEOUT — clean-room METAR scan unavailable this tick (best-effort, non-fatal).');
        } else if (weather.signals.length === 0) {
          packetLines.push(
            `no ≥600bps edge across ${weather.eventsScanned} daily-temp events (${weather.stationsMatched} METAR stations matched).`,
          );
        } else {
          for (const sig of weather.signals) {
            const obs = sig.obsMaxInUnit !== null ? sig.obsMaxInUnit.toFixed(1) : 'n/a';
            packetLines.push(
              `- ${sig.conditionId} ${sig.city}/${sig.icao} ${sig.targetDateIso} bucket="${sig.bucketLabel}" BUY ${sig.recommendedSide} yes=${sig.marketYesPrice.toFixed(2)} model=${sig.modelProbYes.toFixed(3)} edge=${sig.edgeBps}bps [${sig.edgeKind}] obsMax=${obs}${sig.unit} ens=${sig.ensembleMean.toFixed(1)}±${sig.ensembleSigma.toFixed(2)} liq=$${sig.liquidityUsd.toFixed(0)}`,
            );
          }
        }
        packetLines.push('', '## Cross-Venue Price Transfer (Engine A, zero-candles)');
        if (!opts.deep) {
          packetLines.push('OFF — pass --deep to fetch Kalshi L2 intel for transfer evaluation.');
        } else if (crossVenueRows.length === 0) {
          packetLines.push('no inspected candidates this tick.');
        } else {
          for (const row of crossVenueRows) packetLines.push(formatScoutCrossVenueLine(row));
        }
        packetLines.push('', `## Candidates (${inspected.length})`);

        let actionableCount = 0;
        const effectiveBankrollUsd = resolveEffectiveBankrollUsd(undefined, radar.scorecard.totalRealizedPnl);
        const shadowCandidates: ShadowProbeCandidate[] = [];
        const subgraphCandidates: SubgraphCandidate[] = [];
        const calibrationCandidates: CalibrationCandidate[] = [];
        const autoSeedCandidates: AutoSeedCandidate[] = [];
        const crossVenueEquivalentIds = new Set(
          crossVenueRows.filter((r) => r.signal !== null).map((r) => r.conditionId.trim().toLowerCase()),
        );
        if (weather) {
          const weatherNowMs = Date.now();
          for (const sig of weather.signals) {
            const entryPrice = sig.recommendedSide === 'YES' ? sig.marketYesPrice : 1 - sig.marketYesPrice;
            const netEdge = Math.max(0, sig.edgeBps / 10_000);
            const targetEndMs = Date.parse(`${sig.targetDateIso}T23:59:59Z`);
            const rawHours = Number.isFinite(targetEndMs) ? (targetEndMs - weatherNowMs) / 3_600_000 : null;
            const hoursToExpiry = rawHours !== null ? Math.round(rawHours) : null;
            shadowCandidates.push({
              conditionId: sig.conditionId,
              side: sig.recommendedSide,
              entryPrice,
              probYes: sig.modelProbYes,
              edgeBps: sig.edgeBps,
              strategyArm: 'catalyst-news-lag',
              theme: 'weather',
              thesis: `METAR ${sig.city}/${sig.icao} ${sig.targetDateIso} ${sig.bucketLabel} [${sig.edgeKind}] edge=${sig.edgeBps}bps`,
              isWeatherOracle: true,
            });
            if (hoursToExpiry !== null && hoursToExpiry > 1) {
              calibrationCandidates.push({
                conditionId: sig.conditionId,
                question: sig.question,
                theme: 'weather',
                side: sig.recommendedSide,
                entryPrice,
                estProbYes: sig.modelProbYes,
                netEdge,
                hoursToExpiry,
                umaRiskLevel: 'LOW',
              });
              if (sig.yesTokenId && sig.noTokenId && hoursToExpiry <= 72) {
                autoSeedCandidates.push({
                  conditionId: sig.conditionId,
                  question: sig.question,
                  theme: 'weather',
                  yesTokenId: sig.yesTokenId,
                  noTokenId: sig.noTokenId,
                  polyYesMid: sig.marketYesPrice,
                  umaRiskLevel: 'LOW',
                  hoursToExpiry,
                  weatherModelProbYes: sig.modelProbYes,
                  weatherLabel: `${sig.city}/${sig.icao} ${sig.bucketLabel}`,
                });
              }
            }
          }
        }
        if (inspected.length === 0) {
          packetLines.push('CANDIDATES: NONE — all top alpha hits capped/on-cooldown or no uncapped catalyst above floor.');
        } else {
          inspected.forEach(({ item, inspect, inspectError, news, intel }, idx) => {
            if (!inspect) {
              packetLines.push(`${idx + 1}. ${item.conditionId} "${item.question}" [${item.sourceTag}] -> inspect error: ${inspectError ?? 'unknown'}`);
              return;
            }
            const umaCodes = extractUmaFlagCodes(inspect.uma.flags);
            const prefSide: 'YES' | 'NO' =
              item.recommendedSide ??
              ((inspect.yes.effectiveCostWithFee ?? 0.5) <= (inspect.no.effectiveCostWithFee ?? 0.5) ? 'NO' : 'YES');
            const sideSnap = prefSide === 'YES' ? inspect.yes : inspect.no;
            const days = Math.max(0.25, (inspect.hoursToExpiry ?? 72) / 24);
            const vel = item.velocityBpsPerDay ?? Math.round(((item.estimatedEdge ?? 0.06) * 10_000) / days);
            const terrain = classifyMarketTerrain({
              umaRiskLevel: inspect.uma.riskLevel,
              umaFlags: inspect.uma.flags,
              hoursToExpiry: inspect.hoursToExpiry,
              spread: sideSnap.spread,
              sufficientDepth: sideSnap.sufficientDepth,
              executionRegime: sideSnap.executionRegime,
              velocityBpsPerDay: vel,
              isStructuralOrNegRisk: Boolean(item.sourceKind?.includes('NEGRISK') || item.sourceKind?.includes('MONOTONIC')),
              allowMediumUma: posture.allowMediumUma,
            });
            if (!terrain.tradeable) {
              packetLines.push(
                `${idx + 1}. [VETO ${terrain.terrain}] ${inspect.conditionId} "${inspect.question}" -> ${terrain.reason} (DO NOT TRADE)`,
              );
              return;
            }
            actionableCount += 1;
            const polyYesMid = inspect.yes.microPrice ?? inspect.yes.vwapPrice ?? inspect.yes.bestAsk ?? null;
            const spies = evaluateFiveSpies({
              side: prefSide,
              sourceKind: item.sourceKind,
              velocityBpsPerDay: vel,
              sideObi4c: sideSnap.obi4c,
              sideMicroLeadBps: sideSnap.microLeadBps,
              tapeImbalance: inspect.tape?.tapeImbalance ?? null,
              tapeDominantSide: inspect.tape?.dominantSide ?? null,
              newsCount: news.length,
              umaRiskLevel: inspect.uma.riskLevel,
              umaCodes,
              crossVenueGapBps: intel ? alignedGapBps(intel, polyYesMid, prefSide) : null,
            });
            const effCost = sideSnap.effectiveCostWithFee ?? sideSnap.bestAsk ?? 0.5;
            const fallbackEdge = posture.mode === 'AN_BINH' ? 0 : Math.max(posture.minNetEdge, 0.06);
            const estPWin = Math.min(0.97, effCost + (item.estimatedEdge ?? fallbackEdge));
            const shadowEdgeBps = Math.round((estPWin - effCost) * 10_000);
            if (shadowEdgeBps >= 200 && item.sourceKind !== 'WEATHER_METAR') {
              shadowCandidates.push({
                conditionId: inspect.conditionId,
                side: prefSide,
                entryPrice: effCost,
                probYes: prefSide === 'YES' ? estPWin : 1 - estPWin,
                edgeBps: shadowEdgeBps,
                strategyArm: item.sourceKind?.includes('NEGRISK') ? 'negrisk-structural-arb' : 'macro-consensus-arb',
                theme: item.theme || 'general',
                thesis: `Shadow probe (${item.sourceTag}): ${inspect.question.slice(0, 80)}`,
              });
            }
            subgraphCandidates.push({
              conditionId: inspect.conditionId,
              question: inspect.question,
              theme: item.theme || inspect.theme || 'general',
              eventGroupKey: `${item.theme || inspect.theme || 'general'}:${Boolean(item.sourceKind?.includes('NEGRISK')) ? 'negrisk' : 'theme'}`,
              side: prefSide,
              entryPrice: effCost,
              estProbYes: prefSide === 'YES' ? estPWin : 1 - estPWin,
              netEdge: Math.max(0, estPWin - effCost),
              isNegRisk: Boolean(item.sourceKind?.includes('NEGRISK')),
              kalshiMatch: intel?.kalshi
                ? {
                    ticker: intel.kalshi.ticker,
                    eventTicker: intel.kalshi.ticker,
                    title: intel.kalshi.title,
                    yesBid: intel.kalshi.yesBid,
                    yesAsk: intel.kalshi.yesAsk,
                    yesMid: intel.kalshi.yesMid,
                    closeTime: intel.kalshi.closeTime,
                    observedAtMs: intel.kalshi.observedAtMs,
                  }
                : null,
            });
            // P0 guard: ONLY feed calibrationCandidates when a real quantitative model edge exists
            // (never feed synthetic fallbackEdge +6% into calibration-hold or WS Sniper auto-seeding).
            if (
              item.sourceKind !== 'WEATHER_METAR' &&
              item.estimatedEdge !== undefined &&
              Number.isFinite(item.estimatedEdge) &&
              item.estimatedEdge > 0
            ) {
              const realEstPWin = Math.min(0.97, effCost + item.estimatedEdge);
              calibrationCandidates.push({
                conditionId: inspect.conditionId,
                question: inspect.question,
                theme: item.theme || inspect.theme || 'general',
                side: prefSide,
                entryPrice: effCost,
                estProbYes: prefSide === 'YES' ? realEstPWin : 1 - realEstPWin,
                netEdge: Math.max(0, realEstPWin - effCost),
                hoursToExpiry: inspect.hoursToExpiry,
                umaRiskLevel: inspect.uma.riskLevel,
              });
            }
            autoSeedCandidates.push({
              conditionId: inspect.conditionId,
              question: inspect.question,
              theme: item.theme || inspect.theme || 'general',
              yesTokenId: inspect.yesTokenId,
              noTokenId: inspect.noTokenId,
              polyYesMid,
              umaRiskLevel: inspect.uma.riskLevel,
              hoursToExpiry: inspect.hoursToExpiry,
              kalshiYesMid: intel?.kalshi?.yesMid ?? null,
              kalshiObservedAtMs: intel?.kalshi?.observedAtMs ?? null,
              kalshiTicker: intel?.kalshi?.ticker ?? null,
              kalshiEquivalencePassed: crossVenueEquivalentIds.has(inspect.conditionId.trim().toLowerCase()),
            });
            const order = prescribeTacticalOrder({
              posture,
              terrain,
              spies,
              side: prefSide,
              pWin: estPWin,
              effPrice: effCost,
              bestBid: sideSnap.bestBid,
              bestAsk: sideSnap.bestAsk,
              isMultiLegEvent: Boolean(item.sourceKind?.includes('NEGRISK')),
              bankrollUsd: effectiveBankrollUsd,
            });

            const hrs = inspect.hoursToExpiry !== null ? `${inspect.hoursToExpiry}h` : '?';
            const rules = inspect.description.replace(/\s+/g, ' ').trim().slice(0, 180);
            packetLines.push(`${idx + 1}. ${inspect.conditionId} "${inspect.question.slice(0, 96)}" (${inspect.theme}, ${hrs}, ${item.sourceTag})`);
            packetLines.push(
              `   BinhPhap: [${terrain.terrain} | NgũGián=${spies.score}/5 (${spies.spiesAligned.join(',') || 'none'})] -> ${order.summary}`,
            );
            if (intel?.kalshi && inspect.yes.bestBid !== null && inspect.yes.bestAsk !== null) {
              const kalshiRef = toKalshiVenueL2Quote(intel.kalshi, intel.kalshi.observedAtMs ?? 0);
              if (kalshiRef) {
                const closeMs = inspect.endDateIso ? Date.parse(inspect.endDateIso) : NaN;
                const xv = evaluateCrossVenueTransfer(
                  {
                    conditionId: inspect.conditionId,
                    title: inspect.question,
                    yesBid: inspect.yes.bestBid,
                    yesAsk: inspect.yes.bestAsk,
                    yesBidSizeUsd: inspect.yes.bidDepthWithin4cUsd ?? 100,
                    yesAskSizeUsd: inspect.yes.depthWithin4cUsd ?? 100,
                    closeTimeMs: Number.isFinite(closeMs) ? closeMs : null,
                    oracleClass: inspect.uma.riskLevel === 'HIGH' ? 'UMA_SUBJECTIVE' : 'UMA_OBJECTIVE',
                    yesObi4c: inspect.yes.obi4c ?? 0,
                    tapeImbalance: inspect.tape?.tapeImbalance ?? null,
                    tapeDominantSide: inspect.tape?.dominantSide ?? null,
                    observedAtMs: Date.now(),
                  },
                  [kalshiRef],
                );
                packetLines.push(
                  `   CrossVenue: [${xv.mode}${xv.side ? ` ${xv.side}` : ''}] edge=${xv.transferEdgeBps}bps${xv.makerLimitPrice !== null ? ` makerLimit=${xv.makerLimitPrice}` : ''}${xv.vetoReason ? ` veto=${xv.vetoReason}` : ''}`,
                );
              }
            }
            if (item.alphaSummary) packetLines.push(`   Alpha: ${item.alphaSummary}`);
            const sideParts: string[] = [];
            if (inspect.yes.effectiveCostWithFee !== null) {
              sideParts.push(`YES ${inspect.yes.effectiveCostWithFee.toFixed(4)} (slp=${inspect.yes.slippageBps}bps need>=${inspect.yes.minRequiredWinProb?.toFixed(3)} obi=${inspect.yes.obi4c.toFixed(2)} [${inspect.yes.executionRegime}])`);
            }
            if (inspect.no.effectiveCostWithFee !== null) {
              sideParts.push(`NO ${inspect.no.effectiveCostWithFee.toFixed(4)} (slp=${inspect.no.slippageBps}bps need>=${inspect.no.minRequiredWinProb?.toFixed(3)} obi=${inspect.no.obi4c.toFixed(2)} [${inspect.no.executionRegime}])`);
            }
            if (sideParts.length > 0) packetLines.push(`   ${sideParts.join(' | ')}`);
            const tapeStr = inspect.tape ? `Tape n=${inspect.tape.tradeCount} imb=${inspect.tape.tapeImbalance.toFixed(2)}(${inspect.tape.dominantSide})` : 'Tape=off';
            packetLines.push(`   UMA=${inspect.uma.riskLevel} flags=[${umaCodes.join(',') || 'CLEAN'}] | ${tapeStr}`);
            if (intel) packetLines.push(`   ${formatIntelLine(intel, polyYesMid, prefSide)}`);
            if (rules) packetLines.push(`   Rules: ${rules}`);
            if (news.length > 0) {
              packetLines.push(`   News: ${news.slice(0, 2).map((n) => `[${n.source.slice(0, 20)}] ${n.title.slice(0, 90)}`).join(' ; ')}`);
            }
          });
        }

        if (skippedList.length > 0) {
          packetLines.push('', '## Skipped (initial filter)', ...skippedList.slice(0, 4).map((s) => `- ${s}`));
        }
        const kyChinhProposals = generateKyChinhProposals({
          candidates: subgraphCandidates,
          posture,
          bankrollUsd: effectiveBankrollUsd,
          maxProposals: 3,
        });
        const kyChinhLines = formatKyChinhProposalLines(kyChinhProposals);
        if (kyChinhLines.length > 0) {
          packetLines.push('', ...kyChinhLines);
        }
        const resolvedBrierCount = store.countResolvedActiveTrades();
        const openExposureNodes = [
          ...openTrades.map((t) => ({ id: t.market_id, theme: t.theme || '', sizeUsd: t.size_usd })),
          ...restingAmbushes.map((r) => ({ id: r.condition_id, theme: r.theme || '', sizeUsd: r.size_usd })),
        ];
        const calibPick = selectCalibrationHoldCandidate({
          candidates: calibrationCandidates,
          openPositions: openExposureNodes,
          posture,
          resolvedBrierCount,
          bankrollUsd: effectiveBankrollUsd,
        });
        const calibLine = formatCalibrationHoldLine(calibPick, resolvedBrierCount);
        if (calibLine) {
          packetLines.push('', calibLine);
        }
        try {
          const autoSeedSummary = autoSeedFairValues(store, {
            candidates: autoSeedCandidates,
            calibPick,
            kyChinhProposals,
            openPositions: openExposureNodes,
            posture,
          });
          const autoSeedLine = formatAutoSeedLine(autoSeedSummary);
          if (autoSeedLine) {
            packetLines.push('', autoSeedLine);
          }
        } catch {
          // Non-fatal: auto-seeding fair values must never abort scout-packet output
        }
        try {
          const handoffFile =
            process.env.POLY_HANDOFF_PATH || path.join(path.dirname(store.dbPath), 'poly-next-input.json');
          if (fs.existsSync(handoffFile)) {
            const curHandoff = JSON.parse(fs.readFileSync(handoffFile, 'utf8')) as Record<string, unknown>;
            curHandoff.postureMode = posture.mode;
            curHandoff.tradeableCandidateCount = actionableCount;
            const tmpH = `${handoffFile}.${process.pid}.tmp`;
            fs.writeFileSync(tmpH, `${JSON.stringify(curHandoff, null, 2)}\n`, 'utf8');
            fs.renameSync(tmpH, handoffFile);
          }
        } catch {
          // Non-fatal handoff telemetry patch
        }
        const bestShadow = buildBestShadowProbeCmd({
          postureMode: posture.mode,
          zeroTradeStreak: handoff.consecutiveZeroTradeTurns ?? 0,
          candidates: shadowCandidates,
        });
        packetLines.push('', '## Verdict', actionableCount > 0 ? `CANDIDATES: ${actionableCount}` : 'CANDIDATES: NONE');
        if (bestShadow) {
          packetLines.push(bestShadow.line);
        }

        const packetText = packetLines.join('\n') + '\n';
        if (resolvedOut) {
          const tmpOut = `${resolvedOut}.${process.pid}.tmp`;
          fs.writeFileSync(tmpOut, packetText, 'utf8');
          fs.renameSync(tmpOut, resolvedOut);
        }

        if (opts.json) {
          process.stdout.write(JSON.stringify({ out: resolvedOut, posture, swaps, filledAmbushes, tick, strategies, alpha, radar, weather, crossVenue: crossVenueRows, inspected }, null, 2) + '\n');
          return;
        }
        if (resolvedOut) {
          process.stdout.write(
            `Wrote packet -> ${resolvedOut} (${Buffer.byteLength(packetText, 'utf8')}B) | posture=${posture.mode} | open=${radar.openCount}/${radar.maxOpenPositions} | alerts=${tick.exitAlerts.length} | swaps=${swaps.length} | weather=${weather ? weather.signals.length : 'off'} | candidates=${actionableCount}\n`,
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

  // ── PolyKit v4 Binh Pháp Subcommands: posture, ambush, ambushes, add-basket ──

  ledgerCmd
    .command('posture')
    .description('Display current Sun Tzu WarPosture (Chiến Thế), drawdown buffer, stake cap, and trim targets')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: { json?: boolean }) => {
      const store = openStore();
      try {
        const posture = currentPostureForStore(store);
        const openTrades = store.list({ status: 'open', mode: 'active', limit: 50 });
        const zombies = identifyZombieTrimTargets(openTrades);
        const resting = listMakerAmbushes(store, { restingOnly: true });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ posture, zombies, resting }, null, 2) + '\n');
          return;
        }
        process.stdout.write(
          formatBinhPhapDirectiveLines({
            posture,
            zombies,
            swaps: [],
            restingAmbushes: resting,
            filledAmbushIds: [],
          }).join('\n') + '\n',
        );
      } finally {
        store.close();
      }
    });

  ledgerCmd
    .command('ambush')
    .description('Place a 0%-fee resting Passive Maker Ambush (Phục Kích Lệnh Chờ) below live CLOB bestAsk')
    .requiredOption('--market <conditionId>', 'Polymarket condition id')
    .requiredOption('--side <side>', 'Side to buy passively: YES or NO')
    .requiredOption('--limit-price <price>', 'Passive maker limit bid price (0.02..0.97, below bestAsk)')
    .requiredOption('--size <usd>', 'Target USDC notional')
    .requiredOption('--prob <pYes>', 'Estimated YES probability (0.01..0.99)')
    .requiredOption('--confidence <n>', 'Signal confidence (0.60..1.00)')
    .requiredOption('--theme <slug>', 'Correlation theme bucket')
    .requiredOption('--strategy <arm>', 'Strategy arm name')
    .requiredOption('--thesis <text>', 'Entry thesis + risk (>=15 chars)')
    .option('--ttl-min <minutes>', 'Resting ambush TTL in minutes', '45')
    .option('--token-id <id>', 'Optional explicit CLOB tokenId (auto-fetched if omitted)')
    .option('--question <text>', 'Optional question label')
    .action(async (opts: {
      market: string;
      side: string;
      limitPrice: string;
      size: string;
      prob: string;
      confidence: string;
      theme: string;
      strategy: string;
      thesis: string;
      ttlMin: string;
      tokenId?: string;
      question?: string;
    }) => {
      const side = opts.side.trim().toUpperCase();
      if (side !== 'YES' && side !== 'NO') fail(`--side must be YES or NO (got "${opts.side}")`);
      const limitPrice = parseFloat(opts.limitPrice);
      const sizeUsd = parseFloat(opts.size);
      const estProbYes = parseFloat(opts.prob);
      const confidence = parseFloat(opts.confidence);
      const ttlMinutes = parseInt(opts.ttlMin, 10);

      let tokenId = (opts.tokenId || '').trim();
      let question = (opts.question || '').trim() || opts.market;
      let currentBestAsk: number | null = null;
      if (!tokenId) {
        try {
          const live = await inspectMarketLive(opts.market.trim(), { sizeUsd: Math.max(10, sizeUsd || 15) });
          question = live.question || question;
          tokenId = (side === 'YES' ? live.yesTokenId : live.noTokenId) ?? '';
          currentBestAsk = side === 'YES' ? live.yes.bestAsk : live.no.bestAsk;
        } catch (err) {
          fail(`Failed to inspect live market for ambush: ${(err as Error).message}`);
        }
      }

      const store = openStore();
      try {
        const row = placeMakerAmbush(store, {
          conditionId: opts.market.trim(),
          question,
          tokenId: tokenId || `${opts.market.trim()}-${side}`,
          side,
          limitPrice,
          currentBestAsk,
          sizeUsd,
          estProbYes,
          confidence,
          strategyArm: opts.strategy.trim(),
          theme: opts.theme.trim(),
          thesis: opts.thesis.trim(),
          ttlMinutes: Number.isFinite(ttlMinutes) ? ttlMinutes : 45,
        });
        process.stdout.write(
          `[PHỤC_KÍCH_MAKER ARMED] ${row.id} ${row.side}@${row.limit_price.toFixed(4)} $${row.size_usd.toFixed(2)} (0% maker fee, ttl=${opts.ttlMin}m) | ${row.question.slice(0, 70)}\n`,
        );
      } catch (err) {
        fail((err as Error).message);
      } finally {
        store.close();
      }
    });

  ledgerCmd
    .command('ambushes')
    .description('List resting/filled Maker Ambushes and optionally sweep live CLOB asks for honest 0%-fee fills')
    .option('--sweep', 'Check live CLOB bestAsk against resting ambushes and record honest fills')
    .option('--all', 'Include filled/expired/cancelled ambushes')
    .option('--json', 'Machine-readable JSON output')
    .action(async (opts: { sweep?: boolean; all?: boolean; json?: boolean }) => {
      const store = openStore();
      try {
        const filled = opts.sweep
          ? await sweepAndFillMakerAmbushes(store, {
              quoteProbe: probeLiveAmbushQuote,
              maintenanceProbe: makeAmbushMaintenanceProbe(makeSweepSnapshotCache()),
            })
          : [];
        const rows = listMakerAmbushes(store, { restingOnly: !opts.all });
        if (opts.json) {
          process.stdout.write(JSON.stringify({ filled, ambushes: rows }, null, 2) + '\n');
          return;
        }
        if (filled.length > 0) {
          process.stdout.write(`Filled ${filled.length} 0%-fee Maker Ambush(es): ${filled.map((f) => f.id).join(', ')}\n`);
        }
        if (rows.length === 0) {
          process.stdout.write('No resting Maker Ambushes.\n');
          return;
        }
        for (const r of rows) {
          process.stdout.write(
            `${r.id} [${r.status.toUpperCase()}] ${r.side}@${r.limit_price.toFixed(4)} $${r.size_usd.toFixed(2)} ${r.strategy_arm}/${r.theme} | ${r.question.slice(0, 64)}\n`,
          );
        }
      } finally {
        store.close();
      }
    });

  ledgerCmd
    .command('add-basket')
    .description('Execute an atomic 2-leg Kỳ-Chính / NegRisk paired basket within WarPosture risk caps')
    .requiredOption('--theme <slug>', 'Shared correlation theme bucket')
    .requiredOption('--strategy <arm>', 'Strategy arm (e.g. negrisk-structural-arb)')
    .requiredOption('--confidence <n>', 'Signal confidence (0.60..1.00)')
    .requiredOption('--thesis <text>', 'Coupled basket thesis + edge math (>=15 chars)')
    .requiredOption('--legs <json>', 'JSON array of 2 legs: [{"marketId","side","sizeUsd","entryPrice","estProbYes","role":"CHINH"|"KY"}]')
    .option('--skip-clob-check', 'Skip live CLOB ask parity check (offline/unit-test only)')
    .action(async (opts: { theme: string; strategy: string; confidence: string; thesis: string; legs: string; skipClobCheck?: boolean }) => {
      let legs: BasketLegInput[];
      try {
        legs = JSON.parse(opts.legs) as BasketLegInput[];
      } catch {
        fail('Invalid --legs JSON array');
      }
      if (!opts.skipClobCheck && Array.isArray(legs)) {
        for (const leg of legs) {
          const cid = String(leg?.marketId || '').trim();
          const legSide = String(leg?.side || '').toUpperCase();
          if (!/^0x[0-9a-f]{10,}$/i.test(cid) || (legSide !== 'YES' && legSide !== 'NO')) continue;
          let snap: Awaited<ReturnType<typeof inspectMarketLive>> | null = null;
          try {
            snap = await inspectMarketLive(cid, { sizeUsd: Number(leg.sizeUsd) || 15, includeTape: false });
          } catch (err) {
            if (process.env.LIVE_TRADING_ENABLED === 'true') {
              fail(`add-basket live CLOB parity fetch failed for ${cid}: ${(err as Error).message}`);
            }
            process.stderr.write(`[add-basket] CLOB parity fetch unavailable for ${cid} (paper-mode offline fallback)\n`);
          }
          if (snap) {
            const sideBook = legSide === 'YES' ? snap.yes : snap.no;
            const liveAsk = sideBook.effectiveCostWithFee ?? sideBook.vwapPrice ?? sideBook.bestAsk;
            if (liveAsk !== null && liveAsk !== undefined && liveAsk > 0 && liveAsk < 1) {
              const diffBps = Math.round(Math.abs(Number(leg.entryPrice) - liveAsk) * 10_000);
              if (diffBps > 300) {
                fail(
                  `add-basket rejected: leg ${cid} (${legSide}) entryPrice ${leg.entryPrice} diverges ${diffBps}bps (>300bps) from live ask ${liveAsk.toFixed(4)}`,
                );
              }
            }
          }
        }
      }
      const store = openStore();
      try {
        const recorded = executeKyChinhBasket(store, {
          theme: opts.theme,
          strategyArm: opts.strategy,
          confidence: parseFloat(opts.confidence),
          thesis: opts.thesis,
          legs,
        });
        process.stdout.write(
          `[KỲ_CHÍNH BASKET RECORDED] ${recorded.map((r) => `${r.id}(${r.side}@${r.entry_price.toFixed(4)} $${r.size_usd.toFixed(2)})`).join(' + ')}\n`,
        );
      } catch (err) {
        fail((err as Error).message);
      } finally {
        store.close();
      }
    });

  // ── paper-ledger solo-postmortem (7 Hard Graduation Gates — read-only) ──────

  ledgerCmd
    .command('solo-postmortem')
    .description('Evaluate 7 Solo High Quant graduation gates and export anonymized telemetry (read-only)')
    .option('--db <path>', 'Path to SQLite paper-trades.db (default: local ledger)')
    .option('--since-ms <ts>', 'Only evaluate active trades created at or after epoch ms')
    .option('--out <path>', 'Optional file path to write anonymized JSON report')
    .option('--json', 'Machine-readable JSON output')
    .action((opts: { db?: string; sinceMs?: string; out?: string; json?: boolean }) => {
      const dbPath = opts.db ? path.resolve(opts.db) : getPaperDbPath();
      if (!fs.existsSync(dbPath)) fail(`Paper ledger DB not found at ${dbPath}`);
      let sinceMs: number | undefined;
      if (opts.sinceMs !== undefined) {
        sinceMs = Number(opts.sinceMs);
        if (!Number.isFinite(sinceMs) || sinceMs < 0) {
          fail(`--since-ms must be a non-negative epoch ms (got "${opts.sinceMs}")`);
        }
      }
      let codeSha = 'unknown';
      try {
        codeSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() || 'unknown';
      } catch {
        // non-fatal outside git repo
      }
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const report = evaluateSoloGraduationGates(db, { sinceMs, codeSha });
        const settledSql = sinceMs !== undefined
          ? "SELECT id, market_id, strategy, resolution_source, pnl, size_usd, clv_bps, created_at FROM paper_trades_v3 WHERE resolved_outcome IN ('YES', 'NO') AND created_at >= ?"
          : "SELECT id, market_id, strategy, resolution_source, pnl, size_usd, clv_bps, created_at FROM paper_trades_v3 WHERE resolved_outcome IN ('YES', 'NO')";
        const settledRows = (sinceMs !== undefined ? db.prepare(settledSql).all(sinceMs) : db.prepare(settledSql).all()) as Array<{
          id: string; market_id: string; strategy: string; resolution_source: string | null;
          pnl: number | null; size_usd: number; clv_bps: number | null; created_at: number;
        }>;
        const uniqueSettled = new Set(settledRows.map((r) => normalizeEventDedupeKey(r)));
        const byArm = new Map<string, typeof settledRows>();
        for (const r of settledRows) {
          const arm = (r.strategy || 'unknown').toLowerCase();
          const list = byArm.get(arm) ?? [];
          list.push(r);
          byArm.set(arm, list);
        }
        const reaSingleArmGates = Object.fromEntries(
          [...byArm.entries()].map(([arm, rows]) => [
            arm,
            evaluateSingleArmGoLiveGate(
              rows.map((r) => {
                const safeMs = Number.isFinite(r.created_at) && r.created_at > 0 ? r.created_at : 0;
                return {
                  eventId: normalizeEventDedupeKey(r),
                  dayKey: new Date(safeMs).toISOString().slice(0, 10),
                  pnlUsd: Number(r.pnl ?? 0),
                  stakeUsd: Number(r.size_usd ?? 1),
                  clvBps: Number(r.clv_bps ?? 0),
                  makerQuoted: false,
                  makerStrictFilled: false,
                };
              }),
            ),
          ]),
        );
        const qwenDistillGate = evaluateQwenDistillRoiGate({
          umaCleanSettledAudited: 0,
          umaFalsePositives: 0,
          umaTrueTrapsCaught: 0,
          slowHorizonSettledN: 0,
          slowHorizonDistilledBrier: null,
          slowHorizonMarketBrier: null,
          slowHorizonMeanClvBps: null,
          totalUniqueSettledEvents: uniqueSettled.size,
        });
        const fullPayload = { ...report, reaSingleArmGates, qwenDistillGate };
        if (opts.out) {
          let outPath: string;
          try {
            outPath = assertSafePolyTmpOutPath(opts.out);
          } catch (err) {
            fail((err as Error).message);
          }
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          const fd = fs.openSync(
            outPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0),
            0o600,
          );
          try {
            fs.writeFileSync(fd, `${JSON.stringify(fullPayload, null, 2)}\n`, 'utf8');
          } finally {
            fs.closeSync(fd);
          }
        }
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(fullPayload, null, 2)}\n`);
        } else {
          process.stdout.write(formatSoloPostMortemTable(report));
          process.stdout.write(
            `Qwen4 MLX LoRA Readiness: ${qwenDistillGate.readyForMlxLora ? 'READY' : `BLOCKED (need ${qwenDistillGate.settledNeededForMlxLora} more unique settled events)`}\n`,
          );
        }
      } finally {
        db.close();
      }
    });

  registerPolyDevilCommands(ledgerCmd);
  registerPolyIntelCommands(ledgerCmd);
  registerPolyProofCommands(ledgerCmd);
  registerPolyWeatherCommands(ledgerCmd);
}
