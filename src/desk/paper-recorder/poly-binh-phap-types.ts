/**
 * poly-binh-phap-types.ts — Quantitative Sun Tzu (Binh Pháp Tôn Tử) types for PolyKit v4.
 *
 * Pure data contracts for 4-State WarPosture (Thủy Kế / Quân Hình), 5-Terrain Classifier
 * (Địa Hình / Cửu Địa), 5-Spy Counter-Intelligence (Dụng Gián), Preemptive Theme Swaps
 * (Quân Tranh), Honest 0%-Fee Maker Ambushes (Mưu Công / Hư Thực), and Kỳ–Chính Baskets.
 */

export type WarPostureMode = 'TONG_CONG' | 'CHINH_CHIEN' | 'PHONG_NGU' | 'AN_BINH';

export interface WarPostureInput {
  dailyRealizedPnl: number;
  openMtmPnl: number;
  maxDailyDrawdownUsd?: number;
  brierScore?: number | null;
  untaggedZombieCount?: number;
}

export interface WarPostureState {
  mode: WarPostureMode;
  dailyRealizedPnl: number;
  openMtmPnl: number;
  drawdownBufferUsd: number;
  minNetEdge: number;
  maxStakeUsd: number;
  allowMediumUma: boolean;
  allowTakerCrossing: boolean;
  trimUrgency: 'LOW' | 'NORMAL' | 'HIGH' | 'CRITICAL';
  rationale: string;
}

export type MarketTerrainKind =
  | 'TRANH_DIA'
  | 'THONG_DIA'
  | 'AI_DIA'
  | 'QUAI_DIA'
  | 'TUYET_DIA';

export interface TerrainClassifyInput {
  umaRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  umaFlags: Array<string | { code: string; detail?: string }>;
  hoursToExpiry: number | null;
  spread: number | null;
  sufficientDepth: boolean;
  executionRegime?: string;
  velocityBpsPerDay: number;
  isStructuralOrNegRisk?: boolean;
  allowMediumUma?: boolean;
}

export interface TerrainVerdict {
  terrain: MarketTerrainKind;
  tradeable: boolean;
  allowTaker: boolean;
  umaCodes: string[];
  velocityBpsPerDay: number;
  reason: string;
}

export interface FiveSpiesInput {
  side: 'YES' | 'NO';
  sourceKind?: string;
  velocityBpsPerDay: number;
  /** Target-side (`YES` or `NO` token book) 4c orderbook imbalance (-1..+1). */
  sideObi4c: number;
  /** Target-side (`YES` or `NO` token book) microprice lead in bps. */
  sideMicroLeadBps: number;
  tapeImbalance: number | null;
  tapeDominantSide: 'YES' | 'NO' | 'NEUTRAL' | null;
  newsCount: number;
  umaRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  umaCodes: string[];
  /** Side-aligned Kalshi−Polymarket mid gap in bps (positive = other venue agrees with side). */
  crossVenueGapBps?: number | null;
}

export interface FiveSpiesReport {
  score: number;
  spiesAligned: string[];
  decoyTrapDetected: boolean;
  decoyReason: string | null;
}

export interface PreemptiveSwapPlan {
  theme: string;
  weakTradeId: string;
  weakMarketId: string;
  weakMtmPnl: number;
  weakClvBps: number;
  weakVelocityBpsPerDay: number;
  candidateId: string;
  candidateQuestion: string;
  candidateSide: 'YES' | 'NO';
  candidateEdge: number;
  candidateVelocityBpsPerDay: number;
  velocityRatio: number;
}

export type TacticalWeapon =
  | 'HOA_CONG_TAKER'
  | 'PHUC_KICH_MAKER'
  | 'KY_CHINH_BASKET'
  | 'SHADOW_PROBE'
  | 'BAT_CHIEN';

export interface TacticalPrescription {
  weapon: TacticalWeapon;
  side: 'YES' | 'NO';
  recommendedStakeUsd: number;
  makerLimitPrice: number | null;
  summary: string;
}

export interface MakerAmbushRow {
  id: string;
  condition_id: string;
  question: string;
  token_id: string;
  side: 'YES' | 'NO';
  limit_price: number;
  size_usd: number;
  est_prob_yes: number;
  confidence: number;
  strategy_arm: string;
  theme: string;
  thesis: string;
  status: 'resting' | 'filled' | 'expired' | 'cancelled';
  created_at: number;
  expires_at: number;
  filled_trade_id: string | null;
  mode?: 'active' | 'shadow';
}

export interface BasketLegInput {
  marketId: string;
  side: 'YES' | 'NO';
  sizeUsd: number;
  entryPrice: number;
  estProbYes: number;
  role: 'CHINH' | 'KY';
}
