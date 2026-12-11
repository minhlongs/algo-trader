/**
 * poly-cross-venue-equivalence.ts — Fail-Closed Resolution-Equivalence & Basis-Risk Gate (< 185 LOC).
 *
 * Prevents institutional cross-venue blowups ("same topic, opposite comparator/strike/cutoff/oracle/asset").
 * Never strips directional comparators (`above`, `below`, `not`, `cut`, `hike`, `hold`).
 */

import type {
  ComparatorPolarity,
  ContractFeatures,
  EquivalenceVerdict,
  OracleClass,
  PolymarketTargetBook,
  VenueL2Quote,
} from './poly-cross-venue-types';

const UNDERLYING_ALIASES: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:bitcoin|btc)\b/i, 'BTC'],
  [/\b(?:ethereum|eth)\b/i, 'ETH'],
  [/\b(?:solana|sol)\b/i, 'SOL'],
  [/\b(?:fed|fomc|federal reserve)\b/i, 'FED'],
  [/\b(?:cpi|inflation)\b/i, 'CPI'],
  [/\b(?:gdp)\b/i, 'GDP'],
  [/\b(?:s&p\s*500|spx|spy)\b/i, 'SPX'],
];

const COMPATIBLE_ORACLES: Record<OracleClass, ReadonlySet<OracleClass>> = {
  CFTC_REGULATED: new Set(['CFTC_REGULATED', 'OFFICIAL_STATS', 'UMA_OBJECTIVE', 'EXCHANGE_INDEX']),
  EXCHANGE_INDEX: new Set(['EXCHANGE_INDEX', 'CFTC_REGULATED', 'UMA_OBJECTIVE']),
  OFFICIAL_STATS: new Set(['OFFICIAL_STATS', 'CFTC_REGULATED', 'UMA_OBJECTIVE']),
  UMA_OBJECTIVE: new Set(['UMA_OBJECTIVE', 'CFTC_REGULATED', 'OFFICIAL_STATS', 'EXCHANGE_INDEX']),
  UMA_SUBJECTIVE: new Set([]),
};

function parseStrike(title: string): { value: number | null; unit: ContractFeatures['strikeUnit'] } {
  const dollarMatch = title.match(/\$\s*([\d,]+(?:\.\d+)?)\s*([kmb])?\b/i);
  if (dollarMatch) {
    const raw = Number(dollarMatch[1].replace(/,/g, ''));
    const suffix = (dollarMatch[2] || '').toLowerCase();
    const mult = suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : suffix === 'b' ? 1_000_000_000 : 1;
    return Number.isFinite(raw) ? { value: raw * mult, unit: 'USD' } : { value: null, unit: 'NONE' };
  }

  const bpsMatch = title.match(/(^|[^\w])(-?\d+(?:\.\d+)?)\s*bps\b/i);
  if (bpsMatch) {
    const raw = Number(bpsMatch[2]);
    return Number.isFinite(raw) ? { value: Math.round((raw / 100) * 10_000) / 10_000, unit: 'PCT' } : { value: null, unit: 'NONE' };
  }

  const pctMatch = title.match(/(^|[^\w])(-?\d+(?:\.\d+)?)\s*%/);
  if (pctMatch) {
    const raw = Number(pctMatch[2]);
    return Number.isFinite(raw) ? { value: raw, unit: 'PCT' } : { value: null, unit: 'NONE' };
  }

  const countMatch = title.match(/\b(?:above|below|over|under|at least|at most|exceed|exceeds|reach|hit)\s+(-?[\d,]+(?:\.\d+)?)\b/i);
  if (countMatch) {
    const raw = Number(countMatch[1].replace(/,/g, ''));
    return Number.isFinite(raw) ? { value: raw, unit: 'COUNT' } : { value: null, unit: 'NONE' };
  }

  return { value: null, unit: 'NONE' };
}

function parsePolarity(title: string): { polarity: ComparatorPolarity; negated: boolean } {
  const lower = title.toLowerCase();
  const negated = /\b(?:not|no|never|fail to|won't|will not)\b/.test(lower);
  const hasAbove = /\b(?:above|over|greater than|at least|exceed|exceeds|higher than|reach|hit)\b|>=|>/.test(lower);
  const hasBelow = /\b(?:below|under|less than|at most|lower than|drop to|fall below)\b|<=|</.test(lower);

  if (hasAbove && hasBelow) return { polarity: 'RANGE', negated };
  if (hasAbove) return { polarity: negated ? 'BELOW' : 'ABOVE', negated };
  if (hasBelow) return { polarity: negated ? 'ABOVE' : 'BELOW', negated };
  if (/\bcut\b/.test(lower)) return { polarity: 'CUT', negated };
  if (/\bhike\b/.test(lower)) return { polarity: 'HIKE', negated };
  if (/\bhold\b/.test(lower)) return { polarity: 'HOLD', negated };
  if (/\b(?:exact|equal)\b/.test(lower)) return { polarity: 'EQUALS', negated };
  return { polarity: 'UNKNOWN', negated };
}

export function extractContractFeatures(title: string): ContractFeatures {
  const { polarity, negated } = parsePolarity(title);
  const { value: strikeValue, unit: strikeUnit } = parseStrike(title);
  let underlyingKey: string | null = null;
  for (const [rx, key] of UNDERLYING_ALIASES) {
    if (rx.test(title)) {
      underlyingKey = key;
      break;
    }
  }
  return { polarity, negated, strikeValue, strikeUnit, underlyingKey };
}

export function computeBasisBufferBps(closeDeltaHours: number, oracleMatchExact: boolean): number {
  const base = oracleMatchExact ? 20 : 35;
  return Math.round(base + 3 * Math.max(0, closeDeltaHours));
}

export interface EquivalenceOpts {
  nowMs: number;
  maxQuoteAgeMs?: number;
  maxCloseDeltaHours?: number;
}

function reject(rejectCode: EquivalenceVerdict['rejectCode'], reason: string, closeDeltaHours = 0): EquivalenceVerdict {
  return { equivalent: false, rejectCode, reason, closeDeltaHours, basisBufferBps: 0 };
}

/**
 * Fail-closed equivalence check between a Polymarket contract and a reference venue quote.
 * Rejects underlying, polarity/negation, strike/unit, cutoff/null, subjective oracle, or stale/NaN quote traps.
 */
export function verifyResolutionEquivalence(
  poly: PolymarketTargetBook,
  ref: VenueL2Quote,
  opts: EquivalenceOpts,
): EquivalenceVerdict {
  const maxQuoteAgeMs = opts.maxQuoteAgeMs ?? 90_000;
  const maxCloseDeltaHours = opts.maxCloseDeltaHours ?? 24;

  if (!Number.isFinite(ref.yesBid) || !Number.isFinite(ref.yesAsk) || ref.yesBid <= 0 || ref.yesAsk >= 1 || ref.yesAsk < ref.yesBid) {
    return reject('INVALID_QUOTE', 'Invalid reference bid/ask bounds');
  }
  if (!Number.isFinite(opts.nowMs) || !Number.isFinite(ref.observedAtMs)) {
    return reject('INVALID_QUOTE', 'Non-finite timestamp in quote freshness check');
  }
  const ageMs = opts.nowMs - ref.observedAtMs;
  if (ageMs > maxQuoteAgeMs || ageMs < -30_000) {
    return reject('STALE_REF_QUOTE', `Reference quote age ${Math.round(ageMs / 1000)}s exceeds ${Math.round(maxQuoteAgeMs / 1000)}s cap`);
  }
  if (poly.oracleClass === 'UMA_SUBJECTIVE' || ref.oracleClass === 'UMA_SUBJECTIVE') {
    return reject('ORACLE_INCOMPATIBLE', 'Subjective UMA resolution is excluded from cross-venue price transfer');
  }
  if (!COMPATIBLE_ORACLES[poly.oracleClass]?.has(ref.oracleClass)) {
    return reject('ORACLE_INCOMPATIBLE', `Incompatible oracle classes: ${poly.oracleClass} vs ${ref.oracleClass}`);
  }

  const pf = extractContractFeatures(poly.title);
  const rf = extractContractFeatures(ref.title);

  if ((pf.underlyingKey !== null || rf.underlyingKey !== null) && pf.underlyingKey !== rf.underlyingKey) {
    return reject('UNDERLYING_MISMATCH', `Underlying mismatch: poly=${pf.underlyingKey} vs ref=${rf.underlyingKey}`);
  }
  if (pf.polarity === 'RANGE' || rf.polarity === 'RANGE' || pf.polarity !== rf.polarity) {
    return reject('POLARITY_MISMATCH', `Directional polarity mismatch: poly=${pf.polarity} vs ref=${rf.polarity}`);
  }
  if (pf.polarity !== 'ABOVE' && pf.polarity !== 'BELOW' && pf.negated !== rf.negated) {
    return reject('POLARITY_MISMATCH', `Negation mismatch on ${pf.polarity} contract`);
  }

  if (pf.strikeValue !== null || rf.strikeValue !== null) {
    if (pf.strikeUnit !== rf.strikeUnit) {
      return reject('UNIT_MISMATCH', `Strike unit mismatch: ${pf.strikeUnit} vs ${rf.strikeUnit}`);
    }
    if (pf.strikeValue === null || rf.strikeValue === null || Math.abs(pf.strikeValue - rf.strikeValue) > 1e-6) {
      return reject('STRIKE_MISMATCH', `Numeric strike mismatch: poly=${pf.strikeValue} vs ref=${rf.strikeValue}`);
    }
  }

  if (poly.closeTimeMs === null || ref.closeTimeMs === null || !Number.isFinite(poly.closeTimeMs) || !Number.isFinite(ref.closeTimeMs)) {
    return reject('CUTOFF_MISMATCH', 'Missing or non-finite settlement closeTimeMs');
  }
  const closeDeltaHours = Math.round((Math.abs(poly.closeTimeMs - ref.closeTimeMs) / 3_600_000) * 100) / 100;
  if (closeDeltaHours > maxCloseDeltaHours) {
    return reject('CUTOFF_MISMATCH', `Cutoff delta ${closeDeltaHours}h exceeds ${maxCloseDeltaHours}h limit`, closeDeltaHours);
  }

  const basisBufferBps = computeBasisBufferBps(closeDeltaHours, poly.oracleClass === ref.oracleClass);
  return { equivalent: true, rejectCode: null, reason: 'Verified resolution equivalence', closeDeltaHours, basisBufferBps };
}
