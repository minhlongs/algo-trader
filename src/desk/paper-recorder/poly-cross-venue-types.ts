/**
 * poly-cross-venue-types.ts — Institutional Non-Candle Cross-Venue Price-Transfer Contracts (< 140 LOC).
 *
 * Pure L2 orderbook microprice, resolution-equivalence gating, structural no-arbitrage parity,
 * and Maker-first toxicity control. Zero OHLCV/candle/technical-indicator dependencies.
 */

export type ReferenceVenueId = 'kalshi' | 'deribit_implied' | 'cex_barrier_implied' | 'polymarket_peer';

export type OracleClass = 'CFTC_REGULATED' | 'EXCHANGE_INDEX' | 'OFFICIAL_STATS' | 'UMA_OBJECTIVE' | 'UMA_SUBJECTIVE';

export type ComparatorPolarity = 'ABOVE' | 'BELOW' | 'EQUALS' | 'CUT' | 'HIKE' | 'HOLD' | 'RANGE' | 'UNKNOWN';

export interface VenueL2Quote {
  venue: ReferenceVenueId;
  contractId: string;
  title: string;
  yesBid: number;
  yesAsk: number;
  /** Top-of-book YES bid depth in USD (optional if public REST omits size). */
  yesBidSizeUsd?: number | null;
  /** Top-of-book YES ask depth in USD (optional if public REST omits size). */
  yesAskSizeUsd?: number | null;
  /** Timestamp when reference quote was observed (epoch ms). */
  observedAtMs: number;
  /** Scheduled market close / settlement cutoff (epoch ms). */
  closeTimeMs: number | null;
  oracleClass: OracleClass;
  /** Venue reliability weight in (0, 1], e.g. Kalshi=0.95, Deribit=0.90. */
  reliability?: number;
  /** Recent reference-venue microprice drift in bps/min (+ = moving toward YES). */
  velocityBpsPerMin?: number;
}

export interface PolymarketTargetBook {
  conditionId: string;
  title: string;
  yesBid: number;
  yesAsk: number;
  yesBidSizeUsd: number;
  yesAskSizeUsd: number;
  closeTimeMs: number | null;
  oracleClass: OracleClass;
  /** Target-side 4c orderbook imbalance (-1..+1). */
  yesObi4c: number;
  /** Signed tape imbalance (-1..+1, positive = YES buying pressure). */
  tapeImbalance: number | null;
  tapeDominantSide: 'YES' | 'NO' | 'NEUTRAL' | null;
  observedAtMs: number;
}

export interface ContractFeatures {
  polarity: ComparatorPolarity;
  negated: boolean;
  /** Normalized numeric strike (e.g. $100k -> 100000, 4.25% -> 4.25, 50bps -> 0.5). */
  strikeValue: number | null;
  strikeUnit: 'USD' | 'PCT' | 'COUNT' | 'NONE';
  underlyingKey: string | null;
}

export type EquivalenceRejectCode =
  | 'UNDERLYING_MISMATCH'
  | 'POLARITY_MISMATCH'
  | 'STRIKE_MISMATCH'
  | 'UNIT_MISMATCH'
  | 'CUTOFF_MISMATCH'
  | 'ORACLE_INCOMPATIBLE'
  | 'STALE_REF_QUOTE'
  | 'INVALID_QUOTE';

export interface EquivalenceVerdict {
  equivalent: boolean;
  rejectCode: EquivalenceRejectCode | null;
  reason: string;
  closeDeltaHours: number;
  basisBufferBps: number;
}

export interface CompositeFairValueResult {
  fairProbYes: number | null;
  eligibleCount: number;
  maxBasisBufferBps: number;
  weightedVelocityBpsPerMin: number;
  rejectedVenues: Array<{ venue: ReferenceVenueId; contractId: string; code: EquivalenceRejectCode; reason: string }>;
}

export interface MicrostructureToxicityReport {
  toxicityScore: number;
  veto: boolean;
  reasons: string[];
}

export type TransferExecutionMode = 'PHUC_KICH_MAKER' | 'HOA_CONG_TAKER' | 'BAT_CHIEN';

export interface CrossVenueTransferSignal {
  conditionId: string;
  strategyArm: 'cross-venue-price-transfer';
  mode: TransferExecutionMode;
  side: 'YES' | 'NO' | null;
  fairProbYes: number | null;
  polyMicroYes: number;
  transferEdgeBps: number;
  basisBufferBps: number;
  makerLimitPrice: number | null;
  toxicity: MicrostructureToxicityReport;
  eligibleRefCount: number;
  vetoReason: string | null;
}

export interface CrossVenueParitySignal {
  kind: 'COMPLEMENTARY_SUM' | 'MONOTONIC_LADDER' | 'FRECHET_CONJUNCTION';
  violated: boolean;
  side: 'YES' | 'NO' | null;
  edgeBps: number;
  basisBufferBps: number;
  reason: string;
}

export type MakerMaintenanceDecision = 'KEEP' | 'REPRICE' | 'CANCEL_ADVERSE';

export interface MakerMaintenanceReport {
  decision: MakerMaintenanceDecision;
  remainingEdgeBps: number;
  suggestedLimitPrice: number | null;
  reason: string;
}
