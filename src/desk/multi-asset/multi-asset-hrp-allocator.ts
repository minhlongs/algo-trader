/**
 * multi-asset-hrp-allocator.ts — Cross-Sleeve HRP Capital & Risk Allocator (< 120 LOC).
 *
 * Allocates paper risk budgets across 4 uncorrelated sleeves while strictly obeying the
 * global `-$50/day` drawdown floor, `WarPosture`, and Hamilton Markov regime multiplier.
 */

export type ProductSleeveId =
  | 'POLYMARKET_PREDICTION'
  | 'CEX_PERP_FUNDING'
  | 'CEX_STATARB_PAIRS'
  | 'CEX_REGIME_VOLDCA';

export interface SleeveRiskBudget {
  readonly sleeve: ProductSleeveId;
  readonly weight: number;
  readonly maxPaperStakeUsd: number;
  readonly mode: 'ACTIVE' | 'SHADOW_ONLY' | 'HALTED';
  readonly rationale: string;
}

export interface MultiAssetAllocationPlan {
  readonly liveTradingEnabled: false;
  readonly globalDailyPnlUsd: number;
  readonly globalFloorUsd: number;
  readonly regimeState: 'LOW_VOL_BULL' | 'HIGH_VOL_CRISIS';
  readonly postureMode: string;
  readonly totalWeight: number;
  readonly sleeves: readonly SleeveRiskBudget[];
}

const BASE_SLEEVE_VOL: Record<ProductSleeveId, number> = {
  POLYMARKET_PREDICTION: 0.22,
  CEX_PERP_FUNDING: 0.06,
  CEX_STATARB_PAIRS: 0.11,
  CEX_REGIME_VOLDCA: 0.28,
};

export function allocateMultiAssetSleeves(input: {
  readonly totalPaperEquityUsd: number;
  readonly dailyRealizedPnlUsd: number;
  readonly postureMode: string;
  readonly regimeState: 'LOW_VOL_BULL' | 'HIGH_VOL_CRISIS';
  readonly regimeSizingMultiplier: number;
  readonly globalFloorUsd?: number;
}): MultiAssetAllocationPlan {
  const rawFloor = input.globalFloorUsd ?? -50;
  const pnlValid = Number.isFinite(input.dailyRealizedPnlUsd);
  const floorValid = Number.isFinite(rawFloor);
  const globalFloorUsd = floorValid ? rawFloor : -50;
  const equity = Math.max(0, Number.isFinite(input.totalPaperEquityUsd) ? input.totalPaperEquityUsd : 0);
  const dailyPnl = pnlValid ? input.dailyRealizedPnlUsd : globalFloorUsd;
  // Fail-closed: non-finite PnL or floor always halts directional risk
  const globalHalted = !pnlValid || !floorValid || dailyPnl <= globalFloorUsd || input.postureMode === 'AN_BINH';
  const regimeScale = Math.max(0, Math.min(1, Number.isFinite(input.regimeSizingMultiplier) ? input.regimeSizingMultiplier : 0.5));

  const ids: ProductSleeveId[] = [
    'POLYMARKET_PREDICTION',
    'CEX_PERP_FUNDING',
    'CEX_STATARB_PAIRS',
    'CEX_REGIME_VOLDCA',
  ];

  // Inverse-variance base weights with exact residual normalization (sum === 1.0000)
  const rawInvVar = ids.map((id) => 1 / (BASE_SLEEVE_VOL[id] * BASE_SLEEVE_VOL[id]));
  const invSum = rawInvVar.reduce((a, b) => a + b, 0);
  const roundedWeights = rawInvVar.map((v) => Number((v / invSum).toFixed(4)));
  const prefixSum = roundedWeights.slice(0, -1).reduce((a, b) => a + b, 0);
  roundedWeights[roundedWeights.length - 1] = Number((1 - prefixSum).toFixed(4));

  // Per-trade risk cap: 4% of equity max before posture/regime scaling
  const perTradeBaseCap = Math.min(50, equity * 0.04);

  const sleeves: SleeveRiskBudget[] = ids.map((sleeve, idx) => {
    const weight = roundedWeights[idx]!;
    const isDeltaNeutral = sleeve === 'CEX_PERP_FUNDING' || sleeve === 'CEX_STATARB_PAIRS';

    if (globalHalted) {
      return {
        sleeve,
        weight,
        maxPaperStakeUsd: 0,
        mode: isDeltaNeutral ? 'SHADOW_ONLY' : 'HALTED',
        rationale: isDeltaNeutral
          ? 'Global AN_BINH / floor active -> $0 shadow probe only for delta-neutral sleeve'
          : 'Global AN_BINH / -$50 daily floor active -> directional risk halted ($0)',
      };
    }

    if (sleeve === 'CEX_REGIME_VOLDCA' && input.regimeState === 'HIGH_VOL_CRISIS') {
      return {
        sleeve,
        weight,
        maxPaperStakeUsd: 0,
        mode: 'HALTED',
        rationale: 'Hamilton Markov HIGH_VOL_CRISIS -> directional Vol-DCA halted ($0)',
      };
    }

    const postureMult = input.postureMode === 'PHONG_NGU' ? 0.4 : 1.0;
    const effectiveMult = isDeltaNeutral ? postureMult : postureMult * regimeScale;
    const maxPaperStakeUsd = Number(
      Math.min(perTradeBaseCap, perTradeBaseCap * Math.max(0.25, weight * 1.5) * effectiveMult).toFixed(2),
    );

    return {
      sleeve,
      weight,
      maxPaperStakeUsd,
      mode: 'ACTIVE',
      rationale: isDeltaNeutral
        ? `Delta-neutral HRP weight ${(weight * 100).toFixed(1)}% (uncorrelated carry/stat-arb)`
        : `Regime ${input.regimeState} (${(regimeScale * 100).toFixed(0)}% scale) · HRP ${(weight * 100).toFixed(1)}%`,
    };
  });

  const totalWeight = Number(sleeves.reduce((a, s) => a + s.weight, 0).toFixed(4));
  return {
    liveTradingEnabled: false,
    globalDailyPnlUsd: dailyPnl,
    globalFloorUsd,
    regimeState: input.regimeState,
    postureMode: input.postureMode,
    totalWeight,
    sleeves,
  };
}
