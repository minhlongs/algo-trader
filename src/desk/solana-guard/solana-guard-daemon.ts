import {
  evaluateCausalTripwireLadder,
  type TripwireLadderResult,
  type TripwireRule,
} from '../guard-core';
import { logger } from '../../shared/utils/logger';
import { JupiterQuotePaperExecutor } from './jupiter-quote-paper-executor';
import {
  buildDoorInputFromReports,
  discoverDexScreenerCandidates,
  evaluateSolanaDoor,
  fetchDexScreenerPair,
  fetchRugCheckReport,
  filterNonPoolTopHolders,
} from './rugcheck-dexscreener-door';
import {
  createSocialPulseProvider,
  type SocialPulseProvider,
} from './social-pulse-adapter';
import { loadSolanaGuardConfig, readSolanaGuardEnv } from './solana-guard-config';
import { SolanaGuardLedger } from './solana-guard-ledger';
import { SolanaRpcWatcher } from './solana-rpc-watcher';
import type {
  ClosedTrade,
  DexScreenerCandidate,
  DoorCheckRecord,
  FetchLike,
  OnChainSnapshot,
  OpenPosition,
  ReaScorecard,
  SnapshotDiff,
  SocialPulseResult,
  SolanaGuardConfig,
} from './solana-guard-types';

const DEFAULT_PULSE_INTERVAL_MS = 60 * 60 * 1000;
const FALLBACK_SOL_PRICE_USD = 150;

export interface TripwireEvaluationContext {
  position: OpenPosition;
  diff: SnapshotDiff;
  currentPriceUsd: number;
  currentLiquidityUsd: number;
  pulse?: SocialPulseResult;
  nowMs: number;
}

export function buildSolanaTripwireRules(
  config: Readonly<SolanaGuardConfig>,
): readonly TripwireRule<TripwireEvaluationContext>[] {
  return [
    {
      id: 'dev_sold',
      priority: 'STRUCTURAL_ONCHAIN',
      action: 'SELL_ALL',
      reason: 'dev_sold',
      evaluate: (ctx) => {
        if (ctx.position.snapshot.devEntryPct < config.devSellArmMinPct) {
          return false;
        }
        return {
          triggered: ctx.diff.devDropPct >= config.devSellTriggerDropPct,
          detail: `dev dropped ${ctx.diff.devDropPct.toFixed(2)}% (threshold ${config.devSellTriggerDropPct}%)`,
        };
      },
    },
    {
      id: 'top10_exit',
      priority: 'STRUCTURAL_ONCHAIN',
      action: 'SELL_ALL',
      reason: 'top10_exit',
      evaluate: (ctx) => ({
        triggered: ctx.diff.top10DropPct >= config.top10ExitTriggerDropPct,
        detail: `top10 dropped ${ctx.diff.top10DropPct.toFixed(2)}% (closed=${ctx.diff.closedTopHolderAccounts.length})`,
      }),
    },
    {
      id: 'lp_drop',
      priority: 'LIQUIDITY',
      action: 'SELL_ALL',
      reason: 'lp_drop',
      evaluate: (ctx) => {
        if (
          ctx.position.entryLiquidityUsd <= 0 ||
          !Number.isFinite(ctx.currentLiquidityUsd) ||
          ctx.currentLiquidityUsd < 0
        ) {
          return false;
        }
        const dropPct =
          ((ctx.position.entryLiquidityUsd - ctx.currentLiquidityUsd) /
            ctx.position.entryLiquidityUsd) *
          100;
        return {
          triggered: dropPct >= config.lpDropTriggerPct,
          detail: `LP dropped ${dropPct.toFixed(2)}%`,
        };
      },
    },
    {
      id: 'social_pulse',
      priority: 'ATTENTION_PULSE',
      action: 'SELL_HALF',
      reason: 'social_pulse',
      evaluate: (ctx) => {
        const label = ctx.pulse?.label;
        if (label === 'dead') {
          return { triggered: true, action: 'SELL_ALL', detail: 'social pulse dead' };
        }
        if (label === 'fading' && !ctx.position.halfSold) {
          return { triggered: true, action: 'SELL_HALF', detail: 'social pulse fading' };
        }
        return false;
      },
    },
    {
      id: 'price_stop',
      priority: 'PRICE_STOP',
      action: 'SELL_ALL',
      reason: 'price_stop',
      evaluate: (ctx) => {
        if (
          ctx.position.entryPriceUsd <= 0 ||
          !Number.isFinite(ctx.currentPriceUsd) ||
          ctx.currentPriceUsd < 0
        ) {
          return false;
        }
        const drawdownPct =
          ((ctx.position.entryPriceUsd - ctx.currentPriceUsd) /
            ctx.position.entryPriceUsd) *
          100;
        return {
          triggered: drawdownPct >= config.priceStopLossPct,
          detail: `price drawdown ${drawdownPct.toFixed(2)}%`,
        };
      },
    },
    {
      id: 'time_stop',
      priority: 'TIME_STOP',
      action: 'SELL_ALL',
      reason: 'time_stop',
      evaluate: (ctx) => {
        const elapsedHours =
          (ctx.nowMs - Date.parse(ctx.position.openedAt)) / 3_600_000;
        return {
          triggered: elapsedHours >= config.timeStopHours,
          detail: `held ${elapsedHours.toFixed(2)}h >= ${config.timeStopHours}h`,
        };
      },
    },
  ];
}

export interface SolanaGuardDeskOptions {
  dataDir: string;
  config?: Readonly<SolanaGuardConfig>;
  configPath?: string;
  fetchFn?: FetchLike;
  rpcWatcher?: SolanaRpcWatcher;
  paperExecutor?: JupiterQuotePaperExecutor;
  pulseProvider?: SocialPulseProvider;
  ledger?: SolanaGuardLedger;
  pulseIntervalMs?: number;
}

export interface EnterResult {
  entered: boolean;
  alertOnly?: boolean;
  message: string;
  position?: OpenPosition;
  doorRecord?: DoorCheckRecord;
}

export interface WatchTickEvent {
  mint: string;
  ladder: TripwireLadderResult;
  alertMessage?: string;
  closedTrade?: ClosedTrade;
}

export class SolanaGuardDesk {
  readonly config: Readonly<SolanaGuardConfig>;
  readonly ledger: SolanaGuardLedger;
  readonly rpcWatcher: SolanaRpcWatcher;
  readonly paperExecutor: JupiterQuotePaperExecutor;
  readonly pulseProvider: SocialPulseProvider;
  private readonly fetchFn: FetchLike;
  private readonly pulseIntervalMs: number;

  constructor(options: SolanaGuardDeskOptions) {
    const env = readSolanaGuardEnv();
    this.config = options.config ?? loadSolanaGuardConfig(options.configPath);
    this.fetchFn = options.fetchFn ?? fetch;
    this.pulseIntervalMs = options.pulseIntervalMs ?? DEFAULT_PULSE_INTERVAL_MS;
    this.ledger = options.ledger ?? new SolanaGuardLedger(options.dataDir);
    this.rpcWatcher =
      options.rpcWatcher ??
      new SolanaRpcWatcher({
        rpcUrl: env.solanaRpcUrl,
        wsUrl: env.solanaWsUrl,
        fetchFn: this.fetchFn,
      });
    this.paperExecutor =
      options.paperExecutor ??
      new JupiterQuotePaperExecutor({ fetchFn: this.fetchFn });
    this.pulseProvider =
      options.pulseProvider ??
      createSocialPulseProvider({
        config: this.config,
        costLedger: this.ledger.costLedger,
        xaiApiKey: env.xaiApiKey,
        fetchFn: this.fetchFn,
      });
  }

  async scan(limit: number = 10): Promise<Array<{
    candidate: DexScreenerCandidate;
    record: DoorCheckRecord;
  }>> {
    const candidates = await discoverDexScreenerCandidates(this.fetchFn);
    const results: Array<{ candidate: DexScreenerCandidate; record: DoorCheckRecord }> = [];

    for (const candidate of candidates.slice(0, limit)) {
      const [report, pair] = await Promise.all([
        fetchRugCheckReport(candidate.mint, this.fetchFn),
        fetchDexScreenerPair(candidate.mint, this.fetchFn),
      ]);
      const input = buildDoorInputFromReports(report, pair);
      const gate = evaluateSolanaDoor(input, this.config);
      const record: DoorCheckRecord = {
        timestamp: new Date().toISOString(),
        mint: candidate.mint,
        symbol: input.symbol,
        passed: gate.passed,
        verdict: gate.verdict,
        failedRuleIds: gate.failedRules.map((r) => r.id),
        input,
      };
      await this.ledger.appendDoorCheck(record);
      results.push({ candidate, record });
    }

    return results;
  }

  async enter(
    mint: string,
    opts: { ticketUsd?: number; tokenDecimals?: number } = {},
  ): Promise<EnterResult> {
    const openPositions = await this.ledger.getOpenPositions();
    if (openPositions.length >= this.config.maxOpenPositions) {
      return {
        entered: false,
        message: `Max open positions (${this.config.maxOpenPositions}) reached`,
      };
    }
    if (openPositions.some((p) => p.mint === mint)) {
      return { entered: false, message: `Position already open for ${mint}` };
    }

    const todayLoss = await this.ledger.getTodayRealizedLossUsd();
    if (todayLoss >= this.config.dailyLossLimitUsd) {
      return {
        entered: false,
        message: `Daily loss limit ($${this.config.dailyLossLimitUsd}) reached`,
      };
    }

    const [report, pair] = await Promise.all([
      fetchRugCheckReport(mint, this.fetchFn),
      fetchDexScreenerPair(mint, this.fetchFn),
    ]);
    const input = buildDoorInputFromReports(report, pair);
    const gate = evaluateSolanaDoor(input, this.config);
    const doorRecord: DoorCheckRecord = {
      timestamp: new Date().toISOString(),
      mint,
      symbol: input.symbol,
      passed: gate.passed,
      verdict: gate.verdict,
      failedRuleIds: gate.failedRules.map((r) => r.id),
      input,
    };
    await this.ledger.appendDoorCheck(doorRecord);

    if (!gate.passed) {
      return {
        entered: false,
        doorRecord,
        message: `Door ${gate.verdict} for ${mint}: ${doorRecord.failedRuleIds.join(', ')}`,
      };
    }

    const filteredTopHolders = filterNonPoolTopHolders(
      report.topHolders ?? [],
      report.knownAccounts ?? {},
    );
    const topAccounts = filteredTopHolders.slice(0, 10).map((h) => h.address);
    const snapshot = await this.rpcWatcher.captureEntrySnapshot(
      mint,
      input.creator as string,
      topAccounts,
      input.devHoldPct ?? 0,
    );

    const ticketUsd = opts.ticketUsd ?? this.config.ticketUsd;
    const screenPriceUsd = input.priceUsd as number;

    if (!this.config.paperMode) {
      const alert = `APPROVAL NEEDED: ${input.symbol ?? mint} (${mint}) passed 17-point door at $${screenPriceUsd}. Suggested size: $${ticketUsd}. After manual fill, run track-add.`;
      logger.info(alert);
      return {
        entered: false,
        alertOnly: true,
        doorRecord,
        message: alert,
      };
    }

    const fill = await this.paperExecutor.simulateBuy({
      mint,
      ticketUsd,
      screenPriceUsd,
      tokenDecimals: opts.tokenDecimals,
      config: this.config,
    });

    const position: OpenPosition = {
      id: `pos_${Date.now()}_${mint.slice(0, 6)}`,
      mint,
      symbol: input.symbol ?? mint.slice(0, 6),
      mode: 'paper',
      openedAt: fill.quotedAt,
      entryPriceUsd: fill.effectivePriceUsd,
      screenEntryPriceUsd: screenPriceUsd,
      notionalUsd: ticketUsd,
      remainingNotionalUsd: ticketUsd,
      tokenAmount: fill.tokenAmount,
      entryLiquidityUsd: input.liquidityUsd ?? 0,
      entryPriorityFeeUsd: fill.priorityFeeUsd,
      snapshot,
    };

    const addResult = await this.ledger.tryAddOpenPosition(
      position,
      this.config.maxOpenPositions,
    );
    if (!addResult.added) {
      const msg =
        addResult.reason === 'max_open_positions'
          ? `Max open positions (${this.config.maxOpenPositions}) reached concurrently`
          : `Position already open for ${mint}`;
      return {
        entered: false,
        doorRecord,
        message: msg,
      };
    }
    return {
      entered: true,
      position,
      doorRecord,
      message: `Paper entered ${position.symbol} @ $${fill.effectivePriceUsd.toFixed(6)}`,
    };
  }

  async watchTick(nowMs: number = Date.now()): Promise<WatchTickEvent[]> {
    const positions = await this.ledger.getOpenPositions();
    this.rpcWatcher.warnIfPublicRpcOverloaded(positions.length);

    const rules = buildSolanaTripwireRules(this.config);
    const structuralAndLiquidityRules = rules.filter(
      (r) => r.priority === 'STRUCTURAL_ONCHAIN' || r.priority === 'LIQUIDITY',
    );
    const events: WatchTickEvent[] = [];

    for (const position of positions) {
      try {
        const [diff, pair] = await Promise.all([
          this.rpcWatcher.pollSnapshotDiff(position.snapshot),
          fetchDexScreenerPair(position.mint, this.fetchFn).catch(() => null),
        ]);

        const rawPrice =
          pair?.priceUsd !== undefined ? Number(pair.priceUsd) : Number.NaN;
        const hasValidPrice = Number.isFinite(rawPrice) && rawPrice >= 0;
        const rawLiquidity =
          pair?.liquidity?.usd !== undefined ? Number(pair.liquidity.usd) : Number.NaN;
        const hasValidLiquidity = Number.isFinite(rawLiquidity) && rawLiquidity >= 0;

        if (!hasValidPrice || !hasValidLiquidity) {
          logger.warn(
            `Degraded market data for ${position.symbol} (${position.mint}): priceValid=${String(hasValidPrice)}, liquidityValid=${String(hasValidLiquidity)}; skipping price_stop/lp_drop while keeping on-chain checks active`,
          );
        }

        const currentPriceUsd = hasValidPrice ? rawPrice : Number.NaN;
        const currentLiquidityUsd = hasValidLiquidity ? rawLiquidity : Number.NaN;

        // Evaluate structural on-chain + liquidity tripwires FIRST so emergency
        // exits never wait on or spend calls against the pulse provider.
        const prePulseLadder = evaluateCausalTripwireLadder(
          {
            position,
            diff,
            currentPriceUsd,
            currentLiquidityUsd,
            nowMs,
          },
          structuralAndLiquidityRules,
        );

        let ladder: TripwireLadderResult = prePulseLadder;
        if (!prePulseLadder.triggered || prePulseLadder.action === 'HOLD') {
          let pulse = position.lastPulse;
          const lastCheckedMs = pulse?.checkedAt
            ? Date.parse(pulse.checkedAt)
            : Number.NaN;
          const pulseDue =
            this.pulseIntervalMs <= 0 ||
            !Number.isFinite(lastCheckedMs) ||
            nowMs - lastCheckedMs >= this.pulseIntervalMs;

          if (pulseDue) {
            pulse = await this.pulseProvider.evaluatePulse({
              mint: position.mint,
              symbol: position.symbol,
              volumeH1Usd: pair?.volume?.h1,
              devDropPct: diff.devDropPct,
              top10DropPct: diff.top10DropPct,
            });
            await this.ledger.updatePositionPulse(position.mint, pulse);
          }

          ladder = evaluateCausalTripwireLadder(
            {
              position,
              diff,
              currentPriceUsd,
              currentLiquidityUsd,
              pulse,
              nowMs,
            },
            rules,
          );
        }

        if (!ladder.triggered || ladder.action === 'HOLD') {
          events.push({ mint: position.mint, ladder });
          continue;
        }

        if (!this.config.paperMode) {
          const alertMessage = `SELL NOW (${ladder.action}): ${position.symbol} (${position.mint}) reason=${ladder.reason} detail=${ladder.detail ?? ''}`;
          logger.warn(alertMessage);
          events.push({ mint: position.mint, ladder, alertMessage });
          continue;
        }

        const sellTokens =
          ladder.action === 'SELL_HALF'
            ? position.tokenAmount / 2
            : position.tokenAmount;

        const fallbackScreenPriceUsd =
          hasValidPrice && currentPriceUsd > 0 ? currentPriceUsd : 0;
        let sellFill: Awaited<ReturnType<JupiterQuotePaperExecutor['simulateSell']>>;
        try {
          if (fallbackScreenPriceUsd <= 0) {
            throw new Error('Market price unavailable or zero');
          }
          sellFill = await this.paperExecutor.simulateSell({
            mint: position.mint,
            tokenAmount: sellTokens,
            screenPriceUsd: fallbackScreenPriceUsd,
            config: this.config,
          });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          logger.warn(
            `Jupiter simulateSell failed for ${position.symbol} (${position.mint}): ${message}; falling back to conservative exit fill`,
          );
          const reactionDelaySlippagePct = Math.min(
            50,
            (this.config.reactionDelaySec / 15) * 2,
          );
          const effectivePriceUsd =
            fallbackScreenPriceUsd > 0
              ? fallbackScreenPriceUsd * (1 - reactionDelaySlippagePct / 100)
              : 0;
          const priorityFeeUsd =
            this.config.priorityFeeSol * FALLBACK_SOL_PRICE_USD;
          const notionalUsd = Math.max(
            0,
            sellTokens * effectivePriceUsd - priorityFeeUsd,
          );
          sellFill = {
            side: 'SELL',
            mint: position.mint,
            screenPriceUsd: fallbackScreenPriceUsd,
            effectivePriceUsd,
            tokenAmount: sellTokens,
            notionalUsd,
            priceImpactPct: 0,
            reactionDelaySlippagePct,
            priorityFeeSol: this.config.priorityFeeSol,
            priorityFeeUsd,
            quotedAt: new Date(nowMs).toISOString(),
          };
        }

        const portionNotional =
          ladder.action === 'SELL_HALF'
            ? position.remainingNotionalUsd / 2
            : position.remainingNotionalUsd;
        const grossPnlUsd = sellFill.notionalUsd - portionNotional;
        const allocatedEntryFeeUsd =
          ladder.action === 'SELL_HALF'
            ? position.entryPriorityFeeUsd / 2
            : position.entryPriorityFeeUsd;
        const priorityFeesUsd = allocatedEntryFeeUsd + sellFill.priorityFeeUsd;

        const closedTrade: ClosedTrade = {
          id: `trd_${Date.now()}_${position.mint.slice(0, 6)}`,
          positionId: position.id,
          mint: position.mint,
          symbol: position.symbol,
          mode: position.mode,
          openedAt: position.openedAt,
          closedAt: sellFill.quotedAt,
          exitReason: ladder.reason ?? 'unknown',
          exitAction: ladder.action,
          entryPriceUsd: position.entryPriceUsd,
          exitPriceUsd: sellFill.effectivePriceUsd,
          notionalUsd: portionNotional,
          grossPnlUsd,
          netPnlUsd: grossPnlUsd - allocatedEntryFeeUsd,
          priorityFeesUsd,
        };

        if (ladder.action === 'SELL_HALF') {
          const reduced = await this.ledger.reducePositionHalf(position.mint);
          if (reduced) {
            await this.ledger.appendClosedTrade(closedTrade);
            events.push({ mint: position.mint, ladder, closedTrade });
          }
        } else {
          const closed = await this.ledger.closePosition(position.mint, closedTrade);
          if (closed) {
            events.push({ mint: position.mint, ladder, closedTrade });
          }
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(
          `watchTick failed for ${position.symbol} (${position.mint}): ${message}`,
        );
      }
    }

    return events;
  }

  async startWatchLoop(signal?: AbortSignal): Promise<void> {
    const intervalMs = Math.max(1000, this.config.pollIntervalSec * 1000);
    while (!signal?.aborted) {
      try {
        await this.watchTick();
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(`startWatchLoop tick error: ${message}`);
      }
      if (signal?.aborted) {
        break;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  async trackAdd(
    mint: string,
    usdSize: number,
    fillPrice: number,
    snapshot: OnChainSnapshot,
    symbol?: string,
  ): Promise<OpenPosition> {
    const position: OpenPosition = {
      id: `man_${Date.now()}_${mint.slice(0, 6)}`,
      mint,
      symbol: symbol ?? mint.slice(0, 6),
      mode: 'manual',
      openedAt: new Date().toISOString(),
      entryPriceUsd: fillPrice,
      screenEntryPriceUsd: fillPrice,
      notionalUsd: usdSize,
      remainingNotionalUsd: usdSize,
      tokenAmount: fillPrice > 0 ? usdSize / fillPrice : 0,
      entryLiquidityUsd: 0,
      entryPriorityFeeUsd: 0,
      snapshot,
    };
    await this.ledger.addOpenPosition(position);
    return position;
  }

  async trackClose(
    mint: string,
    exitPrice: number,
    reason: string = 'manual_close',
  ): Promise<ClosedTrade | null> {
    const open = await this.ledger.getOpenPositions();
    const position = open.find((p) => p.mint === mint);
    if (!position) {
      return null;
    }

    const proceedsUsd = position.tokenAmount * exitPrice;
    const grossPnlUsd = proceedsUsd - position.remainingNotionalUsd;
    const trade: ClosedTrade = {
      id: `trd_${Date.now()}_${mint.slice(0, 6)}`,
      positionId: position.id,
      mint: position.mint,
      symbol: position.symbol,
      mode: position.mode,
      openedAt: position.openedAt,
      closedAt: new Date().toISOString(),
      exitReason: reason,
      exitAction: 'SELL_ALL',
      entryPriceUsd: position.entryPriceUsd,
      exitPriceUsd: exitPrice,
      notionalUsd: position.remainingNotionalUsd,
      grossPnlUsd,
      netPnlUsd: grossPnlUsd - position.entryPriorityFeeUsd,
      priorityFeesUsd: position.entryPriorityFeeUsd,
    };

    const closed = await this.ledger.closePosition(mint, trade);
    return closed ? trade : null;
  }

  async report(): Promise<ReaScorecard> {
    return this.ledger.buildReaScorecard(this.config.dailyXaiBudgetUsd);
  }
}
