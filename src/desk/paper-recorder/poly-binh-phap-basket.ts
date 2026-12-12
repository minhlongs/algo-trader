/**
 * poly-binh-phap-basket.ts — Ch. 5 (Binh Thế) Atomic Kỳ–Chính & NegRisk Multi-Leg Baskets (<200 LOC).
 *
 * Enforces:
 * - Combined stake across all legs strictly <= `WarPosture.maxStakeUsd` ($15..$50)
 * - Total new legs fit within active portfolio limits (<=20 open total, <=2 open per theme)
 * - Active (non-pruned) strategy arm, confidence >= 0.60, thesis >= 15 chars, and weighted netEdge >= posture floor
 */

import { DatabaseSync } from 'node:sqlite';
import type { PaperTradeRow, SqlitePaperStore } from './sqlite-paper-store';
import { currentPostureForStore, listMakerAmbushes } from './poly-binh-phap-ambush';
import { resolveEffectiveBankrollUsd } from './poly-binh-phap-engine';
import { evaluateClusterExposure } from './poly-exposure-graph';
import { validateThesisSideConsistency } from './poly-realtime-streamer';
import type { BasketLegInput } from './poly-binh-phap-types';

export function executeKyChinhBasket(
  store: SqlitePaperStore,
  input: {
    theme: string;
    strategyArm: string;
    confidence: number;
    thesis: string;
    legs: BasketLegInput[];
    nowMs?: number;
    bankrollUsd?: number;
  },
): PaperTradeRow[] {
  const now = input.nowMs ?? Date.now();
  if (!Array.isArray(input.legs) || input.legs.length !== 2) {
    throw new Error('Kỳ-Chính basket requires exactly 2 coupled legs (CHINH + KY) fitting inside the 2-slot theme cap');
  }
  if (input.thesis.trim().length < 15 || input.confidence < 0.6 || input.confidence > 1) {
    throw new Error('Kỳ-Chính basket requires thesis >= 15 chars and confidence in [0.60, 1.00]');
  }
  const theme = input.theme.trim().toLowerCase();
  if (!theme || theme === 'untagged' || !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(theme)) {
    throw new Error(`Invalid basket theme "${input.theme}"`);
  }
  const strat = store.getStrategy(input.strategyArm);
  if (strat && strat.status === 'pruned') {
    throw new Error(`Strategy "${input.strategyArm}" is PRUNED — cannot execute active basket`);
  }
  const banditMult = strat && strat.kelly_multiplier > 0 ? strat.kelly_multiplier : 1.0;

  const posture = currentPostureForStore(store, now);
  if (posture.mode === 'AN_BINH') {
    throw new Error(`WarPosture AN_BINH active (${posture.rationale}) — basket entries frozen`);
  }

  const totalUsd = input.legs.reduce((s, l) => s + Number(l.sizeUsd || 0), 0);
  if (totalUsd < 10 || totalUsd > posture.maxStakeUsd + 1e-6) {
    throw new Error(`Combined basket stake $${totalUsd.toFixed(2)} outside ${posture.mode} cap [$10, $${posture.maxStakeUsd}]`);
  }

  const open = store.list({ status: 'open', mode: 'active', limit: 100 });
  const resting = listMakerAmbushes(store, { restingOnly: true, nowMs: now });
  const sc = store.scorecard(now);
  const themeCount = (sc.openByTheme[theme]?.count ?? 0) + resting.filter((r) => r.theme === theme).length;
  if (open.length + resting.length + input.legs.length > 20 || themeCount + input.legs.length > 2) {
    throw new Error(`Basket of ${input.legs.length} legs exceeds open/theme (${themeCount}+${input.legs.length} > 2) cap`);
  }
  const clusterCheck = evaluateClusterExposure({
    openPositions: [
      ...open.map((t) => ({ id: t.market_id, theme: t.theme || '', sizeUsd: t.size_usd })),
      ...resting.map((r) => ({ id: r.condition_id, theme: r.theme || '', sizeUsd: r.size_usd })),
    ],
    candidate: { id: `basket-${theme}-${now}`, theme, sizeUsd: totalUsd },
    candidateWeight: input.legs.length,
    maxEffectiveCount: 3.0,
    maxClusterExposureUsd: Math.max(60, posture.maxStakeUsd * 2.0),
  });
  if (!clusterCheck.allowed) {
    throw new Error(`Hidden-correlation cluster cap blocked basket: ${clusterCheck.reason}`);
  }

  const roles = new Set(input.legs.map((l) => l.role));
  if (!roles.has('CHINH') || !roles.has('KY')) {
    throw new Error('Kỳ-Chính basket must designate one CHINH anchor leg and one KY asymmetric/hedge leg');
  }

  const seen = new Set<string>();
  const bankrollUsd = resolveEffectiveBankrollUsd(input.bankrollUsd, sc.totalRealizedPnl);
  let weightedEdge = 0;
  let sumKellyUsd = 0;
  for (const leg of input.legs) {
    if (
      !leg.marketId ||
      (leg.side !== 'YES' && leg.side !== 'NO') ||
      !(leg.sizeUsd >= 5) ||
      !(leg.entryPrice > 0.01 && leg.entryPrice < 0.99) ||
      !(leg.estProbYes > 0.01 && leg.estProbYes < 0.99) ||
      seen.has(leg.marketId) ||
      open.some((t) => t.market_id === leg.marketId) ||
      resting.some((r) => r.condition_id === leg.marketId)
    ) {
      throw new Error(`Invalid or duplicate basket leg "${leg.marketId}" (each leg >= $5, unique unheld marketId)`);
    }
    if (leg.role === 'CHINH') {
      const invErr = validateThesisSideConsistency(input.thesis, leg.estProbYes, leg.side === 'YES' ? leg.entryPrice : 1 - leg.entryPrice);
      if (invErr) throw new Error(invErr);
    }
    seen.add(leg.marketId);
    const pWin = leg.side === 'YES' ? leg.estProbYes : 1 - leg.estProbYes;
    const legEdge = pWin - leg.entryPrice;
    if (legEdge < 0.02 || legEdge > 0.35) {
      throw new Error(`Leg ${leg.marketId} netEdge ${(legEdge * 100).toFixed(2)}% outside [2.0%, 35.0%]`);
    }
    weightedEdge += (leg.sizeUsd / totalUsd) * legEdge;
    sumKellyUsd += bankrollUsd * 0.25 * banditMult * (legEdge / (1 - leg.entryPrice));
  }

  if (weightedEdge < posture.minNetEdge - 1e-6) {
    throw new Error(`Weighted basket netEdge ${(weightedEdge * 100).toFixed(2)}% < ${posture.mode} floor ${(posture.minNetEdge * 100).toFixed(1)}%`);
  }
  const basketKellyCap = Math.min(posture.maxStakeUsd, Math.max(10, Math.round(sumKellyUsd * 100) / 100));
  if (totalUsd > basketKellyCap + 0.5) {
    throw new Error(`Basket total $${totalUsd.toFixed(2)} exceeds Bandit Quarter-Kelly ceiling $${basketKellyCap.toFixed(2)}`);
  }

  const basketTag = `bsk-${now.toString(36)}`;
  const recordedIds: string[] = [];
  try {
    return input.legs.map((leg, idx) => {
      const id = `paper-${now + idx}-${Math.random().toString(36).slice(2, 6)}`;
      store.record({
        id, marketId: leg.marketId, side: leg.side, sizeUsd: leg.sizeUsd, entryPrice: leg.entryPrice,
        strategy: input.strategyArm.toLowerCase(), source: 'binh-phap-basket', confidence: input.confidence,
        estProb: leg.estProbYes, thesis: `[KỲ_CHÍNH ${basketTag} ${leg.role}] ${input.thesis.trim()}`,
        theme, mode: 'active', createdAt: now + idx,
      });
      recordedIds.push(id);
      const row = store.get(id);
      if (!row) throw new Error(`Failed to read recorded basket leg ${id}`);
      return row;
    });
  } catch (err) {
    if (recordedIds.length > 0) {
      const rb = new DatabaseSync(store.dbPath);
      try {
        for (const id of recordedIds) rb.prepare('DELETE FROM paper_trades_v3 WHERE id = ?').run(id);
      } finally { rb.close(); }
    }
    throw err;
  }
}
