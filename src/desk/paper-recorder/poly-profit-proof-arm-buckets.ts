/**
 * Single-pass trade aggregation for the PolyKit profit-proof auditor
 * (EVERGREEN-MOD-POLY-PROFIT-PROOF). Buckets active trades by strategy arm,
 * splits legacy vs modern PnL, tracks CLV counts and low-entry early-stop
 * diagnostics. Verdict/reason logic stays in the orchestrator.
 */
import type { PaperTradeRow } from './sqlite-paper-store';
import {
  isLegacyTrade,
  round2,
  type ArmBucket,
  type PolyProfitProofAggregation,
  type StrategyArmProofSummary,
} from './poly-profit-proof-types';

/** Shapes one arm bucket into its public summary row (rounded USD, 4dp win rate). */
function toArmSummary(strategy: string, b: ArmBucket): StrategyArmProofSummary {
  const decided = b.wins + b.losses;
  const meanClvBps =
    b.clvValues.length > 0
      ? Number((b.clvValues.reduce((a, v) => a + v, 0) / b.clvValues.length).toFixed(1))
      : null;
  return {
    strategy,
    isLegacy: b.isLegacy,
    total: b.total,
    open: b.open,
    closed: b.closed,
    unpricedClosed: b.unpricedClosed,
    wins: b.wins,
    losses: b.losses,
    breakevens: b.breakevens,
    winRate: decided > 0 ? Number((b.wins / decided).toFixed(4)) : 0,
    closedPnlUsd: round2(b.closedPnl),
    openMtmPnlUsd: round2(b.openMtm),
    combinedPnlUsd: round2(b.closedPnl + b.openMtm),
    openWithClvCount: b.openWithClv,
    openPositiveClvCount: b.openPositiveClv,
    meanClvBps,
    exitReasons: b.exitReasons,
  };
}

/**
 * Aggregates raw ledger rows into the statistics the proof auditor reports.
 * Pure function: no I/O, no ledger mutation.
 */
export function aggregateProofTrades(trades: readonly PaperTradeRow[]): PolyProfitProofAggregation {
  const activeTrades: PaperTradeRow[] = [];
  let shadowCount = 0;
  let otherModeCount = 0;
  for (const row of trades) {
    const mode = row.mode ?? 'active';
    if (mode === 'active') activeTrades.push(row);
    else if (mode === 'shadow') shadowCount += 1;
    else otherModeCount += 1;
  }

  let allActiveClosed = 0;
  let allActiveUnpricedClosed = 0;
  let allActiveWins = 0;
  let allActiveLosses = 0;
  let allActiveBreakevens = 0;
  let allActiveClosedPnl = 0;
  let allActiveOpen = 0;
  let allActiveOpenMtm = 0;

  let legacyClosedCount = 0;
  let legacyClosedPnl = 0;

  const modernClosedPnls: number[] = [];
  let modernUnpricedClosedCount = 0;
  let modernWins = 0;
  let modernLosses = 0;
  let modernBreakevens = 0;
  let modernClosedPnl = 0;
  let modernOpenMtm = 0;
  let modernOpenWithClvCount = 0;
  let modernOpenPositiveClvCount = 0;

  let lowEntryEarlyStopLossCount = 0;
  let lowEntryEarlyStopLossPnl = 0;

  const armBuckets = new Map<string, ArmBucket>();

  for (const row of activeTrades) {
    const legacy = isLegacyTrade(row);
    const armKey =
      (typeof row.strategy === 'string' ? row.strategy.trim().toLowerCase() : '') || 'unknown';
    let arm = armBuckets.get(armKey);
    if (!arm) {
      arm = {
        isLegacy: legacy,
        total: 0,
        open: 0,
        closed: 0,
        unpricedClosed: 0,
        wins: 0,
        losses: 0,
        breakevens: 0,
        closedPnl: 0,
        openMtm: 0,
        openWithClv: 0,
        openPositiveClv: 0,
        clvValues: [],
        exitReasons: {},
      };
      armBuckets.set(armKey, arm);
    } else if (legacy) {
      arm.isLegacy = true;
    }

    arm.total += 1;
    if (typeof row.clv_bps === 'number' && Number.isFinite(row.clv_bps)) {
      arm.clvValues.push(row.clv_bps);
    }

    if (row.status === 'closed') {
      const reason = (typeof row.exit_reason === 'string' ? row.exit_reason.trim() : '') || 'unknown';
      arm.exitReasons[reason] = (arm.exitReasons[reason] ?? 0) + 1;

      if (typeof row.pnl !== 'number' || !Number.isFinite(row.pnl)) {
        allActiveUnpricedClosed += 1;
        arm.unpricedClosed += 1;
        if (!legacy) {
          modernUnpricedClosedCount += 1;
        }
        continue;
      }

      const pnl = row.pnl;
      allActiveClosed += 1;
      allActiveClosedPnl += pnl;
      arm.closed += 1;
      arm.closedPnl += pnl;

      if (pnl > 0) {
        allActiveWins += 1;
        arm.wins += 1;
      } else if (pnl < 0) {
        allActiveLosses += 1;
        arm.losses += 1;
      } else {
        allActiveBreakevens += 1;
        arm.breakevens += 1;
      }

      if (legacy) {
        legacyClosedCount += 1;
        legacyClosedPnl += pnl;
      } else {
        modernClosedPnls.push(pnl);
        modernClosedPnl += pnl;
        if (pnl > 0) modernWins += 1;
        else if (pnl < 0) modernLosses += 1;
        else modernBreakevens += 1;

        // BUG-5 (EVERGREEN-INVARIANT-POLY-PROFIT-PROOF-ARM-BUCKET): `closeEarly()`
        // stamps resolution_source='clob-early-exit' on EVERY early exit (stop-loss,
        // thesis-broken, auto-tp-95c, capital-rotation, manual-early-exit). The old
        // truthy check treated that stamp as proof of on-chain resolution, so real
        // low-entry (<0.30) early stop-outs — the exact population this diagnostic
        // exists to surface — were silently excluded whenever they exited through
        // closeEarly (the dominant live path). Only the resolution-tracker tag
        // ('clob-api' default, or an explicit non-early tag) plus the
        // exit_reason='clob-resolved' marker prove on-chain resolution.
        const resolutionSource =
          typeof row.resolution_source === 'string' ? row.resolution_source.trim().toLowerCase() : '';
        const isResolvedOnChain =
          reason === 'clob-resolved' ||
          (resolutionSource !== '' && resolutionSource !== 'clob-early-exit');
        if (row.entry_price < 0.3 && !isResolvedOnChain && pnl < 0) {
          lowEntryEarlyStopLossCount += 1;
          lowEntryEarlyStopLossPnl += pnl;
        }
      }
    } else {
      const mtm = typeof row.mtm_pnl === 'number' && Number.isFinite(row.mtm_pnl) ? row.mtm_pnl : 0;
      allActiveOpen += 1;
      allActiveOpenMtm += mtm;
      arm.open += 1;
      arm.openMtm += mtm;

      if (typeof row.clv_bps === 'number' && Number.isFinite(row.clv_bps)) {
        arm.openWithClv += 1;
        if (row.clv_bps > 0) arm.openPositiveClv += 1;
        if (!legacy) {
          modernOpenWithClvCount += 1;
          if (row.clv_bps > 0) modernOpenPositiveClvCount += 1;
        }
      }
      if (!legacy) {
        modernOpenMtm += mtm;
      }
    }
  }

  const byStrategy: StrategyArmProofSummary[] = [...armBuckets.entries()]
    .map(([strategy, b]) => toArmSummary(strategy, b))
    .sort(
      (a, b) =>
        Number(a.isLegacy) - Number(b.isLegacy) || b.total - a.total || a.strategy.localeCompare(b.strategy),
    );

  return {
    activeTrades,
    shadowCount,
    otherModeCount,
    allActiveClosed,
    allActiveUnpricedClosed,
    allActiveWins,
    allActiveLosses,
    allActiveBreakevens,
    allActiveClosedPnl,
    allActiveOpen,
    allActiveOpenMtm,
    legacyClosedCount,
    legacyClosedPnl,
    modernClosedPnls,
    modernUnpricedClosedCount,
    modernWins,
    modernLosses,
    modernBreakevens,
    modernClosedPnl,
    modernOpenMtm,
    modernOpenWithClvCount,
    modernOpenPositiveClvCount,
    lowEntryEarlyStopLossCount,
    lowEntryEarlyStopLossPnl,
    byStrategy,
  };
}