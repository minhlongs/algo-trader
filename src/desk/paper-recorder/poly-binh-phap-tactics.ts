/**
 * poly-binh-phap-tactics.ts — Tactical Maneuver, Preemptive Swap & Weapon Selection (<200 LOC).
 *
 * - Ch. 7 (Quân Tranh): `planPreemptiveThemeSwaps` rotates stagnant capped themes into >=2.5x velocity
 * - Ch. 4 & 8 (Quân Hình / Cửu Biến): `identifyZombieTrimTargets` flags untagged/deep-loss positions
 * - Ch. 3, 5, 6, 12 (Mưu Công / Binh Thế / Hư Thực / Hỏa Công): `prescribeTacticalOrder`
 */

import { resolveEffectiveBankrollUsd } from './poly-binh-phap-engine';
import type { PaperTradeRow } from './sqlite-paper-store';
import type { WesternAlphaSignal } from './poly-western-alpha';
import type {
  FiveSpiesReport,
  MakerAmbushRow,
  PreemptiveSwapPlan,
  TacticalPrescription,
  TerrainVerdict,
  WarPostureState,
} from './poly-binh-phap-types';

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export function identifyZombieTrimTargets(openTrades: PaperTradeRow[]): PaperTradeRow[] {
  return openTrades.filter((t) => {
    if (t.status !== 'open' || (t.mode && t.mode !== 'active')) return false;
    const untagged = !t.theme || t.theme === 'untagged' || t.est_prob === null || t.est_prob === undefined;
    const mtm = t.mtm_pnl ?? 0;
    const pct = t.size_usd > 0 ? mtm / t.size_usd : 0;
    return pct <= -0.25 || (untagged && mtm < 0);
  });
}

export function planPreemptiveThemeSwaps(
  openTrades: PaperTradeRow[],
  signals: WesternAlphaSignal[],
  nowMs = Date.now(),
): PreemptiveSwapPlan[] {
  const activeByTheme = new Map<string, PaperTradeRow[]>();
  for (const t of openTrades) {
    if (t.status !== 'open' || (t.mode && t.mode !== 'active') || !t.theme) continue;
    const th = t.theme.toLowerCase();
    const list = activeByTheme.get(th) ?? [];
    list.push(t);
    activeByTheme.set(th, list);
  }

  const plans: PreemptiveSwapPlan[] = [];
  for (const sig of signals) {
    if (!sig.themeCapped || sig.onCooldown || sig.alreadyOpen || sig.estimatedEdge < 0.06) continue;
    const th = sig.theme.toLowerCase();
    const held = activeByTheme.get(th);
    if (!held || held.length < 2 || plans.some((p) => p.theme === th)) continue;

    const scoredHeld = held.map((t) => {
      const hrsMatch = String(t.thesis || '').match(/(\d+(?:\.\d+)?)\s*(?:h|d)\b/i);
      const horizonExplicit = hrsMatch !== null;
      const estDaysLeft = hrsMatch
        ? String(hrsMatch[0]).toLowerCase().endsWith('d')
          ? Number(hrsMatch[1])
          : Number(hrsMatch[1]) / 24
        : Math.max(3, 14 - (nowMs - t.created_at) / 86_400_000);
      const pWin =
        t.est_prob !== null && t.est_prob !== undefined
          ? t.side === 'YES'
            ? t.est_prob
            : 1 - t.est_prob
          : t.entry_price + 0.03;
      const curPrice = t.mtm_price ?? t.entry_price;
      const remEdgeBps = Math.max(40, (pWin - curPrice) * 10_000);
      const vel = Math.round(remEdgeBps / Math.max(0.5, estDaysLeft));
      return { trade: t, vel, remEdgeBps, horizonExplicit };
    });
    scoredHeld.sort((a, b) => a.vel - b.vel || (a.trade.mtm_pnl ?? 0) - (b.trade.mtm_pnl ?? 0));
    const weakest = scoredHeld[0];

    // PM-LIVE-0ENQ7: horizon-symmetric velocity comparison. The candidate's
    // `velocityBpsPerDay` is computed over the signal's REAL horizon
    // (hoursToExpiry/24 — ~2d for daily-resolving endgame markets), but the
    // held side falls back to a flat ~14-day horizon whenever the thesis lacks
    // an explicit "Xh/Xd" marker (regex miss — e.g. "Musk 280-299 tweets
    // Dec8-15"). That ~7x horizon asymmetry inflated the ratio (6.69x vs a
    // true ~0.95x) and rotated out a healthy 34-minute-old endgame-bond
    // position (calibrated pWin 0.965 vs entry 0.794, 1710bps remaining
    // edge) at -390bps CLV via capital-rotation. When the weakest held
    // trade's horizon is a fallback guess, recompute its velocity over the
    // candidate's actual horizon so the 2.5x gate only fires on a like-for-like
    // comparison. Explicit horizons keep the legacy path untouched.
    let weakestVel = weakest.vel;
    if (!weakest.horizonExplicit) {
      // 0.25d floor mirrors the candidate velocity producers
      // (poly-western-alpha-endgame.ts:85 / poly-western-alpha-monotonicity.ts:95)
      // so both sides of the ratio divide by the SAME horizon basis (review M1).
      const candidateDays = Math.max(0.25, sig.hoursToExpiry / 24);
      if (Number.isFinite(candidateDays) && candidateDays > 0) {
        weakestVel = Math.round(weakest.remEdgeBps / candidateDays);
      }
    }
    const ratio = r2(sig.velocityBpsPerDay / Math.max(10, weakestVel));
    if (sig.velocityBpsPerDay >= 120 && ratio >= 2.5) {
      plans.push({
        theme: th,
        weakTradeId: weakest.trade.id,
        weakMarketId: weakest.trade.market_id,
        weakMtmPnl: r2(weakest.trade.mtm_pnl ?? 0),
        weakClvBps: Math.round(weakest.trade.clv_bps ?? 0),
        weakVelocityBpsPerDay: weakestVel,
        candidateId: sig.conditionId,
        candidateQuestion: sig.question,
        candidateSide: sig.recommendedSide,
        candidateEdge: sig.estimatedEdge,
        candidateVelocityBpsPerDay: sig.velocityBpsPerDay,
        velocityRatio: ratio,
      });
    }
  }
  return plans;
}

export function prescribeTacticalOrder(opts: {
  posture: WarPostureState;
  terrain: TerrainVerdict;
  spies: FiveSpiesReport;
  side: 'YES' | 'NO';
  pWin: number;
  effPrice: number;
  bestBid: number | null;
  bestAsk: number | null;
  isMultiLegEvent?: boolean;
  bankrollUsd?: number;
}): TacticalPrescription {
  const { posture, terrain, spies, side, pWin, effPrice, bestBid, bestAsk, bankrollUsd: rawBankroll } = opts;
  const bankrollUsd = resolveEffectiveBankrollUsd(rawBankroll);
  if (!terrain.tradeable || spies.decoyTrapDetected) {
    return {
      weapon: 'BAT_CHIEN',
      side,
      recommendedStakeUsd: 0,
      makerLimitPrice: null,
      summary: spies.decoyReason ?? terrain.reason,
    };
  }

  const netTakerEdge = pWin - effPrice;
  if (posture.mode === 'AN_BINH') {
    if (netTakerEdge >= 0.05 - 1e-6) {
      return {
        weapon: 'SHADOW_PROBE', side, recommendedStakeUsd: 25, makerLimitPrice: null,
        summary: `SHADOW_PROBE ($0 risk: add --mode shadow --size 25, edge=${(netTakerEdge * 100).toFixed(1)}%)`,
      };
    }
    return { weapon: 'BAT_CHIEN', side, recommendedStakeUsd: 0, makerLimitPrice: null, summary: posture.rationale };
  }
  const rawKellyUsd = bankrollUsd * 0.25 * Math.max(0, netTakerEdge / Math.max(0.05, 1 - effPrice));
  const stake = r2(Math.min(posture.maxStakeUsd, Math.max(10, rawKellyUsd || 10)));

  if (opts.isMultiLegEvent && posture.allowTakerCrossing && terrain.allowTaker && netTakerEdge >= posture.minNetEdge) {
    return {
      weapon: 'KY_CHINH_BASKET', side, recommendedStakeUsd: stake, makerLimitPrice: null,
      summary: `KỲ_CHÍNH_BASKET (${spies.score}/5 spies, edge=${(netTakerEdge * 100).toFixed(1)}%, cap=$${posture.maxStakeUsd})`,
    };
  }

  if (posture.allowTakerCrossing && terrain.allowTaker && spies.score >= 3 && netTakerEdge >= posture.minNetEdge) {
    return {
      weapon: 'HOA_CONG_TAKER', side, recommendedStakeUsd: stake, makerLimitPrice: null,
      summary: `HỎA_CÔNG_TAKER (${spies.score}/5 spies aligned, edge=${(netTakerEdge * 100).toFixed(1)}%, stake=$${stake})`,
    };
  }

  const maxBidForEdge = r4(pWin - posture.minNetEdge);
  const ceiling = bestAsk !== null ? Math.min(maxBidForEdge, r4(bestAsk - 0.002)) : maxBidForEdge;
  const limitPrice =
    bestBid !== null
      ? r4(Math.min(ceiling, Math.max(r4(bestBid + 0.002), r4((bestBid + ceiling) / 2))))
      : r4(ceiling);
  const makerEdge = pWin - limitPrice;

  if (makerEdge >= posture.minNetEdge - 1e-6 && limitPrice >= 0.02 && limitPrice <= 0.96) {
    const makerKelly = bankrollUsd * 0.25 * (makerEdge / Math.max(0.05, 1 - limitPrice));
    const ambushStake = r2(Math.min(posture.maxStakeUsd, Math.max(10, makerKelly)));
    return {
      weapon: 'PHUC_KICH_MAKER', side, recommendedStakeUsd: ambushStake, makerLimitPrice: limitPrice,
      summary: `PHỤC_KÍCH_MAKER 0%-fee (${side} limit @${limitPrice.toFixed(4)}, edge=${(makerEdge * 100).toFixed(1)}%, stake=$${ambushStake})`,
    };
  }

  return {
    weapon: 'BAT_CHIEN', side, recommendedStakeUsd: 0, makerLimitPrice: null,
    summary: `BẤT_CHIẾN (edge ${(netTakerEdge * 100).toFixed(1)}% < ${(posture.minNetEdge * 100).toFixed(1)}% in ${posture.mode})`,
  };
}

export function formatBinhPhapDirectiveLines(opts: {
  posture: WarPostureState;
  zombies: PaperTradeRow[];
  swaps: PreemptiveSwapPlan[];
  restingAmbushes: MakerAmbushRow[];
  filledAmbushIds: string[];
}): string[] {
  const { posture, zombies, swaps, restingAmbushes, filledAmbushIds } = opts;
  const lines = [
    '## Chiến Cục Binh Pháp (Sun Tzu Command)',
    `Chiến Thế : ${posture.mode} (daily=$${posture.dailyRealizedPnl.toFixed(2)}, buffer=$${posture.drawdownBufferUsd.toFixed(2)} -> minEdge>=${(posture.minNetEdge * 100).toFixed(1)}%, maxStake<=$${posture.maxStakeUsd}, trim=${posture.trimUrgency})`,
  ];
  if (filledAmbushIds.length > 0) {
    lines.push(`Phục Kích : FILLED 0%-fee Maker -> ${filledAmbushIds.join(', ')}`);
  }
  if (restingAmbushes.length > 0) {
    lines.push(
      `Lệnh Chờ  : ${restingAmbushes.slice(0, 4).map((a) => `${a.id}(${a.side}@${a.limit_price.toFixed(3)} $${a.size_usd})`).join(', ')}`,
    );
  }
  if (zombies.length > 0) {
    lines.push(
      `Thu Quân  : ${zombies.slice(0, 4).map((z) => `${z.id}(${z.theme ?? 'untagged'} mtm=$${(z.mtm_pnl ?? 0).toFixed(2)})`).join(', ')} -> consider close-early --reason stop-loss`,
    );
  }
  for (const sw of swaps.slice(0, 2)) {
    lines.push(
      `Đổi Quân  : [QUÂN_TRANH ${sw.theme}] close-early ${sw.weakTradeId} (${sw.weakVelocityBpsPerDay}bps/d, mtm=$${sw.weakMtmPnl}) -> đánh ${sw.candidateId} "${sw.candidateQuestion.slice(0, 42)}" (${sw.candidateSide}, ${sw.candidateVelocityBpsPerDay}bps/d = ${sw.velocityRatio}x!)`,
    );
  }
  return lines;
}
