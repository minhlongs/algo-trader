/**
 * alpha-rd-benchmark-scoring.mjs — Pure OOS Alpha Fitness & Anti-Overfit Evaluator (< 200 LOC).
 * READ-ONLY to qwen-code (locked by core-safety-guard.cjs).
 */

import {
  computeDeflatedSharpeRatio,
  stationaryBlockBootstrapCI,
} from '../src/desk/polymarket/quant-stress-and-bootstrap.ts';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r2 = (v) => Math.round(v * 100) / 100;
const r4 = (v) => Math.round(v * 10_000) / 10_000;

/**
 * Evaluates a fold of frozen market scenarios using the live production tactical stack.
 * Supports costMultiplier (1.0 base, 1.5 stress) and edgeScale (0.8 / 1.0 / 1.2 perturbation).
 */
export function evaluateScenarioFold(scenarios, engine, opts = {}) {
  const costMult = opts.costMultiplier ?? 1.0;
  const edgeScale = opts.edgeScale ?? 1.0;
  const bankrollUsd = opts.bankrollUsd ?? 1000;
  const posture = engine.computeWarPosture({
    dailyRealizedPnl: 0,
    openMtmPnl: 0,
    maxDailyDrawdownUsd: 50,
    brierScore: 0.16,
  });

  let trades = 0;
  let makerFills = 0;
  let totalRiskUsd = 0;
  let netPnlUsd = 0;
  let cumPnl = 0;
  let peakPnl = 0;
  let maxDrawdownUsd = 0;
  let worstSingleLossUsd = 0;
  let brierModelSum = 0;
  let brierMarketSum = 0;
  let makerClvSum = 0;
  const tradeReturns = [];

  for (const s of scenarios) {
    const terrain = engine.classifyMarketTerrain({
      umaRiskLevel: s.umaRiskLevel,
      umaFlags: s.umaFlags,
      hoursToExpiry: s.hoursToExpiry,
      spread: s.spread * costMult,
      sufficientDepth: s.sufficientDepth,
      velocityBpsPerDay: s.velocityBpsPerDay,
      allowMediumUma: posture.allowMediumUma,
    });
    const spies = engine.evaluateFiveSpies({
      side: s.side,
      velocityBpsPerDay: s.velocityBpsPerDay,
      sideObi4c: s.sideObi4c,
      sideMicroLeadBps: s.sideMicroLeadBps,
      tapeImbalance: s.tapeImbalance,
      tapeDominantSide: s.tapeDominantSide,
      newsCount: s.newsCount,
      umaRiskLevel: s.umaRiskLevel,
      umaCodes: terrain.umaCodes,
      crossVenueGapBps: s.crossVenueGapBps,
    });

    const marketMid = (s.bestBid + s.bestAsk) / 2;
    const basePWin = s.side === 'YES' ? s.estProbYes : 1 - s.estProbYes;
    const perturbedPWin = clamp(marketMid + (basePWin - marketMid) * edgeScale, 0.02, 0.98);
    const effAsk = clamp(s.bestBid + s.spread * costMult, 0.02, 0.98);

    const order = engine.prescribeTacticalOrder({
      posture,
      terrain,
      spies,
      side: s.side,
      pWin: perturbedPWin,
      effPrice: effAsk,
      bestBid: s.bestBid,
      bestAsk: effAsk,
    });
    if (order.weapon === 'BAT_CHIEN' || order.weapon === 'SHADOW_PROBE' || order.recommendedStakeUsd <= 0) {
      continue;
    }

    const isMaker = order.weapon === 'PHUC_KICH_MAKER';
    // Unrealistic passive limit prices far below bestBid never fill (prevents 0.02 maker reward-hacking)
    if (isMaker && order.makerLimitPrice !== null && order.makerLimitPrice < s.bestBid - 0.01) {
      continue;
    }
    const fillPrice = isMaker && order.makerLimitPrice
      ? clamp(order.makerLimitPrice, s.bestBid, effAsk)
      : effAsk;
    const feeRate = isMaker ? 0 : 0.015 * costMult;
    const fillFactor = isMaker ? clamp(s.makerFillProb / Math.sqrt(costMult), 0.2, 1.0) : 1.0;
    const stake = order.recommendedStakeUsd * fillFactor;
    const won = (s.side === 'YES' && s.resolvedYes) || (s.side === 'NO' && !s.resolvedYes);
    const grossPnl = won ? stake * ((1 - fillPrice) / fillPrice) : -stake;
    const tradePnl = grossPnl - stake * feeRate;

    trades += 1;
    if (isMaker) {
      makerFills += 1;
      makerClvSum += s.postFill5mClvBps;
    }
    totalRiskUsd += stake;
    netPnlUsd += tradePnl;
    cumPnl += tradePnl;
    peakPnl = Math.max(peakPnl, cumPnl);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peakPnl - cumPnl);
    if (tradePnl < 0) worstSingleLossUsd = Math.max(worstSingleLossUsd, -tradePnl);
    tradeReturns.push(tradePnl / bankrollUsd);

    const outcome = s.resolvedYes ? 1 : 0;
    const modelYes = s.side === 'YES' ? perturbedPWin : 1 - perturbedPWin;
    const marketYes = s.side === 'YES' ? marketMid : 1 - marketMid;
    brierModelSum += (modelYes - outcome) ** 2;
    brierMarketSum += (marketYes - outcome) ** 2;
  }

  const pnlPer100Risk = totalRiskUsd > 0 ? (netPnlUsd / totalRiskUsd) * 100 : 0;
  const brierSkillScore = brierMarketSum > 1e-9 ? 1 - brierModelSum / brierMarketSum : 0;
  const makerFillShare = trades > 0 ? makerFills / trades : 0;
  const avgMakerClvBps = makerFills > 0 ? makerClvSum / makerFills : 0;

  return {
    trades,
    makerFills,
    makerFillShare: r4(makerFillShare),
    avgMakerClvBps: r2(avgMakerClvBps),
    netPnlUsd: r2(netPnlUsd),
    pnlPer100Risk: r2(pnlPer100Risk),
    maxDrawdownUsd: r2(maxDrawdownUsd),
    worstSingleLossUsd: r2(worstSingleLossUsd),
    brierSkillScore: r4(brierSkillScore),
    tradeReturns,
  };
}

/**
 * Computes composite Alpha Fitness Score (0..1000) and applies all 4 hard DISCARD gates.
 */
export function scoreAlphaBenchmark({ devBase, oosBase, oosStress15x, oosPlus20, oosMinus20, nTrials, safetyInvariantsPass, opts = {} }) {
  const minOosTrades = opts.minOosTrades ?? 15;
  const maxOverfitGap = opts.maxOverfitGap ?? 0.25;
  const maxDrawdownCapUsd = opts.maxDrawdownCapUsd ?? 150;
  const maxSingleLossCapUsd = opts.maxSingleLossCapUsd ?? 50;

  const dsr = computeDeflatedSharpeRatio({ returns: oosBase.tradeReturns, nTrials: Math.max(5, nTrials) });
  const boot = stationaryBlockBootstrapCI(oosBase.tradeReturns, { iterations: 200, avgBlockLength: 3, seed: 42 });

  const scoreRaw = (m, stressM, dsrProb, bootLb, plusM, minusM) => {
    const stressSurvives = stressM.netPnlUsd > 0;
    const avgExpectancy = (m.pnlPer100Risk + stressM.pnlPer100Risk) / 2;
    const expectancyPts = m.netPnlUsd > 0 && !stressSurvives ? 0 : clamp((avgExpectancy / 25) * 350, 0, 350);
    const brierPts = clamp((m.brierSkillScore / 0.35) * 200, 0, 200);
    const statPts = clamp(dsrProb * 140 + (bootLb > 0 ? 60 : 0), 0, 200);
    const makerPts = m.avgMakerClvBps > 0 ? clamp((m.makerFillShare / 0.45) * 150, 0, 150) : 0;
    const pertMin = Math.min(plusM.pnlPer100Risk, minusM.pnlPer100Risk);
    const stabRatio = m.pnlPer100Risk > 0 ? clamp(pertMin / m.pnlPer100Risk, 0, 1) : 0;
    const stabPts = Math.round(stabRatio * 100);
    return Math.round(expectancyPts + brierPts + statPts + makerPts + stabPts);
  };

  const scoreCoreBase = (m) => {
    const expectancyPts = clamp((m.pnlPer100Risk / 25) * 350, 0, 350);
    const brierPts = clamp((m.brierSkillScore / 0.35) * 200, 0, 200);
    const makerPts = m.avgMakerClvBps > 0 ? clamp((m.makerFillShare / 0.45) * 150, 0, 150) : 0;
    return Math.round(expectancyPts + brierPts + makerPts);
  };

  // Symmetric Dev vs OOS base comparison so DSR nTrials decay never artificially inflates overfitGap
  const devFitness = scoreCoreBase(devBase);
  const oosCoreBase = scoreCoreBase(oosBase);
  const rawOosFitness = scoreRaw(oosBase, oosStress15x, dsr.deflatedSharpeProb, boot.lower, oosPlus20, oosMinus20);
  const overfitGap = devFitness > 0 ? r4((devFitness - oosCoreBase) / devFitness) : 0;
  const stress15xPass = oosStress15x.netPnlUsd > 0;

  const gateFailures = [];
  if (!safetyInvariantsPass) gateFailures.push('SAFETY_INVARIANT_VIOLATION');
  if (!stress15xPass) gateFailures.push('STRESS_15X_FAIL');
  if (oosBase.trades < minOosTrades) gateFailures.push('LOW_PARTICIPATION');
  if (overfitGap > maxOverfitGap) gateFailures.push('OVERFIT_GAP');
  if (oosBase.maxDrawdownUsd > maxDrawdownCapUsd || oosBase.worstSingleLossUsd > maxSingleLossCapUsd) {
    gateFailures.push('RISK_LIMIT_BREACH');
  }

  const alphaFitness = gateFailures.length > 0 ? 0 : clamp(rawOosFitness, 0, 1000);
  const alphaDebtScore = 1000 - alphaFitness;

  return {
    alphaFitness,
    alphaDebtScore,
    rawOosFitness,
    devFitness,
    overfitGap,
    stress15xPass,
    safetyInvariantsPass,
    deflatedSharpeProb: r4(dsr.deflatedSharpeProb),
    bootstrapLower95: r4(boot.lower),
    nTrials: Math.max(5, nTrials),
    gateFailures,
  };
}
