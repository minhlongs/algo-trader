/**
 * poly-binh-phap-engine.ts — Deterministic Zero-Token Sun Tzu Strategic Core (<200 LOC).
 * Covers Ch. 1/4 (`computeWarPosture`), Ch. 10/11 (`classifyMarketTerrain`), Ch. 13 (`evaluateFiveSpies`).
 */

import type {
  FiveSpiesInput,
  FiveSpiesReport,
  TerrainClassifyInput,
  TerrainVerdict,
  WarPostureInput,
  WarPostureState,
} from './poly-binh-phap-types';

const r2 = (n: number): number => Math.round(n * 100) / 100;

export function extractUmaFlagCodes(flags: Array<string | { code: string; detail?: string }>): string[] {
  return flags.map((f) => (typeof f === 'string' ? f.trim() : String(f?.code || '').trim())).filter(Boolean);
}

const DEFAULT_BASE_BANKROLL_USD = 1000;
const MIN_EFFECTIVE_BANKROLL_USD = 200;

export function resolveEffectiveBankrollUsd(explicitBankrollUsd?: number | null, totalRealizedPnlUsd = 0): number {
  if (typeof explicitBankrollUsd === 'number' && Number.isFinite(explicitBankrollUsd)) {
    return Math.max(MIN_EFFECTIVE_BANKROLL_USD, r2(explicitBankrollUsd));
  }
  const pnl = typeof totalRealizedPnlUsd === 'number' && Number.isFinite(totalRealizedPnlUsd) ? totalRealizedPnlUsd : 0;
  return Math.max(MIN_EFFECTIVE_BANKROLL_USD, r2(DEFAULT_BASE_BANKROLL_USD + pnl));
}

export function computeWarPosture(input: WarPostureInput): WarPostureState {
  const maxLoss = Math.abs(input.maxDailyDrawdownUsd ?? 50);
  const daily = r2(input.dailyRealizedPnl);
  const openMtm = r2(input.openMtmPnl);
  const buffer = r2(maxLoss + daily);
  const zombies = input.untaggedZombieCount ?? 0;

  if (buffer <= 5 || daily <= -maxLoss) {
    return {
      mode: 'AN_BINH',
      dailyRealizedPnl: daily,
      openMtmPnl: openMtm,
      drawdownBufferUsd: Math.max(0, buffer),
      minNetEdge: 1.0,
      maxStakeUsd: 0,
      allowMediumUma: false,
      allowTakerCrossing: false,
      trimUrgency: 'CRITICAL',
      rationale: `Buffer $${buffer.toFixed(2)} <= $5 halt floor -> freeze active entries, harvest/trim only`,
    };
  }

  if (daily <= -25 || buffer <= 20 || daily + Math.min(0, openMtm * 0.4) <= -32) {
    return {
      mode: 'PHONG_NGU',
      dailyRealizedPnl: daily,
      openMtmPnl: openMtm,
      drawdownBufferUsd: buffer,
      minNetEdge: 0.08,
      maxStakeUsd: 15,
      allowMediumUma: false,
      allowTakerCrossing: true,
      trimUrgency: zombies > 0 || openMtm <= -15 ? 'HIGH' : 'NORMAL',
      rationale: `Defensive posture (daily=$${daily.toFixed(2)}, buffer=$${buffer.toFixed(2)}) -> edge>=8.0%, stake<=$15, LOW-UMA only`,
    };
  }

  if (
    daily >= 15 &&
    typeof input.brierScore === 'number' &&
    Number.isFinite(input.brierScore) &&
    input.brierScore >= 0 &&
    input.brierScore <= 0.18
  ) {
    return {
      mode: 'TONG_CONG',
      dailyRealizedPnl: daily,
      openMtmPnl: openMtm,
      drawdownBufferUsd: buffer,
      minNetEdge: 0.05,
      maxStakeUsd: 50,
      allowMediumUma: true,
      allowTakerCrossing: true,
      trimUrgency: zombies > 0 ? 'NORMAL' : 'LOW',
      rationale: `Offensive posture (daily=+$${daily.toFixed(2)}, Brier=${input.brierScore.toFixed(3)}<=0.18) -> full Quarter-Kelly up to $50`,
    };
  }

  return {
    mode: 'CHINH_CHIEN',
    dailyRealizedPnl: daily,
    openMtmPnl: openMtm,
    drawdownBufferUsd: buffer,
    minNetEdge: 0.05,
    maxStakeUsd: 40,
    allowMediumUma: true,
    allowTakerCrossing: true,
    trimUrgency: zombies > 0 ? 'HIGH' : 'NORMAL',
    rationale: `Standard posture (daily=$${daily.toFixed(2)}, buffer=$${buffer.toFixed(2)}) -> edge>=5.0%, stake<=$40`,
  };
}

export function classifyMarketTerrain(input: TerrainClassifyInput): TerrainVerdict {
  const umaCodes = extractUmaFlagCodes(input.umaFlags);
  const vel = Math.round(input.velocityBpsPerDay);
  const allowMed = input.allowMediumUma ?? true;

  if (
    input.umaRiskLevel === 'HIGH' ||
    (!allowMed && input.umaRiskLevel === 'MEDIUM') ||
    umaCodes.includes('SUBJECTIVE_WORDING') ||
    (input.hoursToExpiry !== null && input.hoursToExpiry < 1.0)
  ) {
    return {
      terrain: 'TUYET_DIA',
      tradeable: false,
      allowTaker: false,
      umaCodes,
      velocityBpsPerDay: vel,
      reason: `Vetoed swamp ground (UMA=${input.umaRiskLevel}, flags=${umaCodes.join(',') || 'imminent'})`,
    };
  }

  if (input.hoursToExpiry !== null && input.hoursToExpiry > 336 && vel < 45) {
    return {
      terrain: 'QUAI_DIA',
      tradeable: false,
      allowTaker: false,
      umaCodes,
      velocityBpsPerDay: vel,
      reason: `Entangling >14d low-velocity ground (${input.hoursToExpiry}h, ${vel}bps/d < 45bps/d)`,
    };
  }

  const thinOrWide =
    !input.sufficientDepth ||
    (input.spread !== null && input.spread > 0.022) ||
    input.executionRegime === 'PASSIVE_SNIPER_ONLY';

  if (input.isStructuralOrNegRisk || (input.hoursToExpiry !== null && input.hoursToExpiry <= 48 && vel >= 100 && !thinOrWide)) {
    return {
      terrain: 'TRANH_DIA',
      tradeable: true,
      allowTaker: !thinOrWide,
      umaCodes,
      velocityBpsPerDay: vel,
      reason: thinOrWide ? 'Prime structural ground (thin book -> Maker/Basket)' : 'Prime contested ground (Taker/Basket ready)',
    };
  }

  if (thinOrWide) {
    return {
      terrain: 'AI_DIA',
      tradeable: true,
      allowTaker: false,
      umaCodes,
      velocityBpsPerDay: vel,
      reason: `Narrow defile (spread=${input.spread?.toFixed(3) ?? '?'}, regime=${input.executionRegime ?? 'thin'}) -> Maker Ambush only`,
    };
  }

  return {
    terrain: 'THONG_DIA',
    tradeable: true,
    allowTaker: true,
    umaCodes,
    velocityBpsPerDay: vel,
    reason: 'Open liquid ground with clean oracle rules',
  };
}

export function evaluateFiveSpies(input: FiveSpiesInput): FiveSpiesReport {
  const spies: string[] = [];
  const src = String(input.sourceKind || '').toUpperCase();
  const oppSide = input.side === 'YES' ? 'NO' : 'YES';
  const sideObi = input.sideObi4c;
  const sideMicroLead = input.sideMicroLeadBps;

  if (src.includes('NEGRISK') || src.includes('MONOTONIC') || input.velocityBpsPerDay >= 120) spies.push('HUONG_GIAN');
  if (src.includes('SMART_MONEY')) spies.push('NOI_GIAN');
  if (sideObi >= 0.12 || sideMicroLead >= 12) spies.push('PHAN_GIAN');
  const tapeAligned =
    input.tapeDominantSide === input.side && input.tapeImbalance !== null && Math.abs(input.tapeImbalance) >= 0.15;
  if (tapeAligned || input.newsCount >= 2 || (input.crossVenueGapBps ?? 0) >= 300) spies.push('SANH_GIAN');
  if (input.umaRiskLevel === 'LOW' && input.umaCodes.length === 0) spies.push('TU_GIAN_CLEAN');

  const tapeDistributingAgainstWhale =
    src.includes('SMART_MONEY') &&
    ((input.tapeDominantSide === oppSide && input.tapeImbalance !== null && Math.abs(input.tapeImbalance) >= 0.35) ||
      sideObi <= -0.45);

  return {
    score: spies.length,
    spiesAligned: spies,
    decoyTrapDetected: tapeDistributingAgainstWhale,
    decoyReason: tapeDistributingAgainstWhale
      ? `TỬ_GIÁN trap: L2/Tape (tape=${input.tapeDominantSide ?? 'NONE'}:${(input.tapeImbalance ?? 0).toFixed(2)}, sideOBI=${sideObi.toFixed(2)}) distributing against whale snapshot`
      : null,
  };
}
