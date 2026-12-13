/**
 * PolyKit v2 — Bandit leaderboard evaluation & fast prune/promote transitions.
 *
 * Cohesive companion to `strategy-tournament.ts`: isolates the Beta-posterior
 * bandit math (Kelly multiplier, CLV aggregation, Brier skill) and the
 * autoresearch ratchet (prune bleeding arms, resurrect proven shadow mutations)
 * from the MTM/CLV orchestration so each module stays focused.
 */

import type { SqlitePaperStore } from './sqlite-paper-store';
import type { StrategyLeaderboardEntry, TournamentOptions } from './strategy-tournament-types';
import { ensureTournamentStrategies } from './strategy-tournament-seeding';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Recompute Bandit leaderboard & execute fast prune / shadow promotion transitions. */
export function evaluateStrategyTournament(
  store: SqlitePaperStore,
  opts: Pick<
    TournamentOptions,
    'now' | 'pruneMinTrades' | 'pruneMaxLossUsd' | 'pruneMinClvBps' | 'promoteShadowTrades' | 'promoteMinClvBps'
  > = {},
): StrategyLeaderboardEntry[] {
  const now = opts.now ?? Date.now();
  const pruneMinTrades = opts.pruneMinTrades ?? 4;
  const pruneMaxLossUsd = opts.pruneMaxLossUsd ?? 35;
  const pruneMinClvBps = opts.pruneMinClvBps ?? -350;
  const promoteShadowTrades = opts.promoteShadowTrades ?? 3;
  const promoteMinClvBps = opts.promoteMinClvBps ?? 250;

  const arms = ensureTournamentStrategies(store, now);
  const allTrades = store.list({ mode: 'all', limit: 5_000 });

  const out: StrategyLeaderboardEntry[] = [];
  for (const arm of arms) {
    const armTrades = allTrades.filter((t) => t.strategy.toLowerCase() === arm.name.toLowerCase());
    const allActiveRows = armTrades.filter((t) => (t.mode ?? 'active') === 'active');
    const activeRows =
      arm.generation >= 2
        ? allActiveRows.filter((t) => t.created_at >= arm.updated_at)
        : allActiveRows;
    const shadowGenRows = armTrades.filter(
      (t) => t.mode === 'shadow' && t.created_at >= arm.updated_at,
    );

    const evaluatedActive = activeRows.filter(
      (t) => t.status === 'closed' || t.clv_bps !== null || t.mtm_pnl !== null,
    );

    let combinedPnl = 0;
    const clvs: number[] = [];
    let posCount = 0;
    let negCount = 0;
    let armBrierSum = 0;
    let mktBrierSum = 0;
    let brierN = 0;

    for (const t of evaluatedActive) {
      const tradePnl = t.status === 'closed' ? (t.pnl ?? 0) : (t.mtm_pnl ?? 0);
      combinedPnl += tradePnl;
      if (typeof t.clv_bps === 'number' && Number.isFinite(t.clv_bps)) {
        clvs.push(t.clv_bps);
      }
      if (tradePnl > 0.25 || (t.status === 'open' && (t.clv_bps ?? 0) >= 150)) posCount++;
      else if (tradePnl < -0.25 || (t.status === 'open' && (t.clv_bps ?? 0) <= -150)) negCount++;

      if (
        t.status === 'closed' &&
        (t.resolved_outcome === 'YES' || t.resolved_outcome === 'NO') &&
        typeof t.est_prob === 'number' &&
        t.est_prob > 0 &&
        t.est_prob < 1
      ) {
        const y = t.resolved_outcome === 'YES' ? 1 : 0;
        const mktYes = t.side === 'YES' ? t.entry_price : 1 - t.entry_price;
        armBrierSum += (t.est_prob - y) ** 2;
        mktBrierSum += (mktYes - y) ** 2;
        brierN++;
      }
    }

    const avgClvBps =
      clvs.length > 0 ? Math.round(clvs.reduce((a, b) => a + b, 0) / clvs.length) : null;
    const brierScore = brierN > 0 ? round4(armBrierSum / brierN) : null;
    const brierSkill =
      brierN >= 3 && mktBrierSum > 1e-6 ? round4(1 - armBrierSum / mktBrierSum) : null;

    // Evaluate post-mutation shadow trades for potential resurrection
    const evalShadow = shadowGenRows.filter(
      (t) => t.status === 'closed' || t.clv_bps !== null || t.mtm_pnl !== null,
    );
    const shadowClvs = evalShadow
      .map((t) => t.clv_bps)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const shadowGenAvgClvBps =
      shadowClvs.length > 0
        ? Math.round(shadowClvs.reduce((a, b) => a + b, 0) / shadowClvs.length)
        : null;
    const shadowGenPnl = round2(
      evalShadow.reduce((acc, t) => acc + (t.status === 'closed' ? (t.pnl ?? 0) : (t.mtm_pnl ?? 0)), 0),
    );

    const alpha = round2(2 + posCount);
    const beta = round2(2 + negCount);
    const posteriorWin = alpha / (alpha + beta);
    const baseMult = round2(Math.min(1.35, Math.max(0.5, 0.5 + 1.4 * (posteriorWin - 0.35))));
    const repeatOffender = arm.generation >= 3;
    const probationMult = repeatOffender ? 0.45 : 0.6;
    const computedMult =
      arm.generation >= 2 && evaluatedActive.length === 0
        ? probationMult
        : arm.generation >= 2 && evaluatedActive.length < pruneMinTrades
          ? Math.min(probationMult, baseMult)
          : baseMult;

    let status = arm.status;
    let kellyMultiplier = status === 'active' ? computedMult : 0;
    let pruneReason = arm.prune_reason;
    let transition: StrategyLeaderboardEntry['transition'] = null;
    let updatedTimestamp: number | undefined;

    // Zombie-Resurrection Guard: repeat-offender pruned arms (gen >= 3) get a live-circuit breaker:
    // if the arm is already actively bleeding (combinedPnL <= -pruneMaxLossUsd OR avgCLV <= pruneMinClvBps)
    // it is pruned immediately, no waiting for pruneMinTrades fresh evaluated trades.
    // Cumulative realized-history auto-prune: catches bleeding arms even when resolved = 0
    // or generation/updated_at was recently bumped (n >= 15, realizedPnL < -$25, avgClv < -100 bps).
    // Uses allActiveRows (pre- and post-bump), skipped only if the arm freshly graduated with positive post-bump recovery.
    const closedActiveAll = allActiveRows.filter((t) => t.status === 'closed');
    const allRealizedPnl = closedActiveAll.reduce((acc, t) => acc + (t.pnl ?? 0), 0);
    const allClosedClvs = closedActiveAll
      .map((t) => t.clv_bps)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const allAvgClvBps =
      allClosedClvs.length > 0
        ? Math.round(allClosedClvs.reduce((a, b) => a + b, 0) / allClosedClvs.length)
        : null;
    const hasFreshPostBumpRecovery = arm.generation >= 2 && (shadowGenPnl > 0 || (evaluatedActive.length >= 3 && combinedPnl > 0));
    if (
      status === 'active' &&
      !hasFreshPostBumpRecovery &&
      closedActiveAll.length >= 15 &&
      allRealizedPnl < -25 &&
      allAvgClvBps !== null &&
      allAvgClvBps < -100
    ) {
      status = 'pruned';
      kellyMultiplier = 0;
      pruneReason = `cumulative realized bleed (n=${closedActiveAll.length}, pnl=$${allRealizedPnl.toFixed(2)}, avgCLV=${allAvgClvBps}bps)`;
      transition = 'PRUNED_NOW';
      updatedTimestamp = now;
    } else if (status === 'active' && repeatOffender && evaluatedActive.length > 0) {
      const bleedReasons: string[] = [];
      if (combinedPnl <= -Math.abs(pruneMaxLossUsd)) {
        bleedReasons.push(`combinedPnL $${combinedPnl.toFixed(2)} <= -$${pruneMaxLossUsd} (repeat-offender circuit)`);
      }
      if (avgClvBps !== null && avgClvBps <= pruneMinClvBps) {
        bleedReasons.push(`avgCLV ${avgClvBps}bps <= ${pruneMinClvBps}bps (repeat-offender circuit)`);
      }
      if (bleedReasons.length > 0) {
        status = 'pruned';
        kellyMultiplier = 0;
        pruneReason = bleedReasons.join('; ');
        transition = 'PRUNED_NOW';
        updatedTimestamp = now;
      }
    } else if (status === 'active' && evaluatedActive.length >= pruneMinTrades) {
      const reasons: string[] = [];
      if (combinedPnl <= -Math.abs(pruneMaxLossUsd)) {
        reasons.push(`combinedPnL $${combinedPnl.toFixed(2)} <= -$${pruneMaxLossUsd}`);
      }
      if (avgClvBps !== null && avgClvBps <= pruneMinClvBps) {
        reasons.push(`avgCLV ${avgClvBps}bps <= ${pruneMinClvBps}bps`);
      }
      if (brierSkill !== null && brierSkill < -0.05) {
        reasons.push(`brierSkill ${brierSkill.toFixed(3)} < -0.05`);
      }
      if (reasons.length > 0) {
        status = 'pruned';
        kellyMultiplier = 0;
        pruneReason = reasons.join('; ');
        transition = 'PRUNED_NOW';
        updatedTimestamp = now;
      }
    } else if (status === 'pruned' && arm.generation >= 2) {
      // Zombie-Resurrection Guard: repeat-offender pruned arms (gen >= 3) must clear a stricter
      // shadow promotion bar (>=5 shadow trades, >=+350bps CLV, positive shadow PnL) and re-enter
      // at 0.45x probation Kelly instead of 0.60x.
      const reqShadowTrades = repeatOffender ? Math.max(promoteShadowTrades, 5) : promoteShadowTrades;
      const reqShadowClvBps = repeatOffender ? Math.max(promoteMinClvBps, 350) : promoteMinClvBps;
      if (
        evalShadow.length >= reqShadowTrades &&
        shadowClvs.length >= reqShadowTrades &&
        shadowGenAvgClvBps !== null &&
        shadowGenAvgClvBps >= reqShadowClvBps &&
        shadowGenPnl > 0
      ) {
        status = 'active';
        kellyMultiplier = probationMult;
        pruneReason = null;
        transition = 'PROMOTED_NOW';
        updatedTimestamp = now;
      }
    }

    store.updateStrategyBandit(arm.name, {
      status,
      kellyMultiplier,
      alpha,
      beta,
      pruneReason,
      updatedAt: updatedTimestamp,
    });

    out.push({
      name: arm.name,
      status,
      kellyMultiplier,
      generation: arm.generation,
      alpha,
      beta,
      activeTrades: activeRows.length,
      evaluatedTrades: evaluatedActive.length,
      shadowGenTrades: evalShadow.length,
      combinedPnl: round2(combinedPnl),
      shadowGenPnl,
      avgClvBps,
      shadowGenAvgClvBps,
      brierScore,
      brierSkill,
      pruneReason,
      ruleDirective: arm.rule_directive,
      transition,
    });
  }

  return out.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return b.kellyMultiplier - a.kellyMultiplier || b.combinedPnl - a.combinedPnl;
  });
}