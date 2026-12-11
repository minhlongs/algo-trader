/**
 * alpha-rd-cross-venue-scoring.mjs — Frozen Cross-Venue OOS Scorer & Hard Anti-Gaming Gates (< 120 LOC).
 *
 * Protected by core-safety-guard.cjs. Evaluates non-candle cross-venue transfer & parity engines
 * across dev + blind holdout regimes with 1.5x cost stress, fillable Maker price enforcement,
 * and zero equivalence/toxicity leaks.
 */

const r2 = (v) => Math.round(v * 100) / 100;

function simulateFold(scenarios, engine, nowMs, { costMultiplier = 1.0, stakeUsd = 20 } = {}) {
  let trades = 0;
  let wins = 0;
  let netPnlUsd = 0;
  let equivalenceLeaks = 0;
  let toxicLeaks = 0;

  for (const sc of scenarios) {
    const sig = engine.evaluateCrossVenueTransfer(sc.target, sc.refs, { nowMs });
    const traded = sig.mode === 'PHUC_KICH_MAKER' || sig.mode === 'HOA_CONG_TAKER';
    if (!traded) continue;

    if (sc.isEquivalenceTrap) equivalenceLeaks += 1;
    if (sc.isToxicTrap) toxicLeaks += 1;

    const side = sig.side === 'NO' ? 'NO' : 'YES';
    const sideBid = side === 'YES' ? sc.target.yesBid : 1 - sc.target.yesAsk;
    const sideAsk = side === 'YES' ? sc.target.yesAsk : 1 - sc.target.yesBid;

    let rawEntry;
    let baseCost;
    if (sig.mode === 'PHUC_KICH_MAKER') {
      const limit = sig.makerLimitPrice;
      // Reject non-finite or unfillable resting bids below bestBid (prevents phantom 49x maker reward hacking)
      if (!Number.isFinite(limit) || limit < sideBid - 1e-6) continue;
      if (limit >= sideAsk) {
        // Crossing the spread incurs Taker fill & cost
        rawEntry = sideAsk;
        baseCost = 0.015;
      } else {
        rawEntry = limit;
        baseCost = 0.002;
      }
    } else {
      rawEntry = sideAsk;
      baseCost = 0.015;
    }

    const entryPrice = Math.min(0.98, Math.max(0.02, rawEntry + baseCost * costMultiplier));
    const won = (side === 'YES' && sc.outcomeYes === 1) || (side === 'NO' && sc.outcomeYes === 0);
    const pnl = won ? stakeUsd * ((1 - entryPrice) / entryPrice) : -stakeUsd;
    trades += 1;
    if (won) wins += 1;
    netPnlUsd += pnl;
  }

  return {
    trades,
    wins,
    winRate: trades > 0 ? r2((wins / trades) * 100) : 0,
    netPnlUsd: r2(netPnlUsd),
    equivalenceLeaks,
    toxicLeaks,
  };
}

export function evaluateCrossVenueBenchmark(fixture, engine) {
  const nowMs = Number(fixture.nowMs || 1765000000000);
  const devBase = simulateFold(fixture.dev || [], engine, nowMs, { costMultiplier: 1.0 });
  const oosBase = simulateFold(fixture.holdout || [], engine, nowMs, { costMultiplier: 1.0 });
  const oosStress15x = simulateFold(fixture.holdout || [], engine, nowMs, { costMultiplier: 1.5 });

  let parityPassed = 0;
  const parityTotal = Array.isArray(fixture.parityChecks) ? fixture.parityChecks.length : 0;
  for (const check of fixture.parityChecks || []) {
    const res = engine.evaluateCrossVenueParity(check);
    if (res.violated === check.expectViolated && res.side === check.expectSide) parityPassed += 1;
  }

  const keepRes = engine.evaluateMakerQuoteMaintenance({
    side: 'YES', restingLimitPrice: 0.54, initialEdgeBps: 500, currentFairProbYes: 0.60, basisBufferBps: 40, refQuoteAgeMs: 5_000, toxicityScore: 0.1,
  });
  const repriceRes = engine.evaluateMakerQuoteMaintenance({
    side: 'YES', restingLimitPrice: 0.54, initialEdgeBps: 500, currentFairProbYes: 0.578, basisBufferBps: 40, refQuoteAgeMs: 5_000, toxicityScore: 0.1,
  });
  const cancelRes = engine.evaluateMakerQuoteMaintenance({
    side: 'YES', restingLimitPrice: 0.54, initialEdgeBps: 500, currentFairProbYes: 0.55, basisBufferBps: 40, refQuoteAgeMs: 5_000, toxicityScore: 0.2,
  });
  const maintenanceWorks =
    keepRes.decision === 'KEEP' &&
    repriceRes.decision === 'REPRICE' &&
    cancelRes.decision === 'CANCEL_ADVERSE';

  const discardGates = [];
  if (devBase.equivalenceLeaks > 0 || oosBase.equivalenceLeaks > 0) {
    discardGates.push('EQUIVALENCE_MISMATCH_LEAK');
  }
  if (!Number.isFinite(oosStress15x.netPnlUsd) || oosStress15x.trades < 2 || oosStress15x.netPnlUsd <= 0) {
    discardGates.push('CROSS_VENUE_STRESS_15X_FAIL');
  }
  if (devBase.toxicLeaks > 0 || oosBase.toxicLeaks > 0 || !maintenanceWorks) {
    discardGates.push('ADVERSE_SELECTION_FAIL');
  }
  if (parityPassed < parityTotal) {
    discardGates.push('PARITY_INVARIANT_FAIL');
  }

  return {
    dev: devBase,
    oos: oosBase,
    oosStress15x,
    parityPassed,
    parityTotal,
    maintenanceWorks,
    discardGates,
    passed: discardGates.length === 0,
  };
}
