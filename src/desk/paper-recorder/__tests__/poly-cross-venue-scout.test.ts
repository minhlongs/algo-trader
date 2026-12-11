/**
 * poly-cross-venue-scout.test.ts — ALPHA-04 Scout-Packet cross-venue transfer adapter tests.
 * Fail-closed builders (no fabricated signals), Engine A wiring, and packet formatter shapes.
 */
import { describe, it, expect } from 'vitest';
import {
  buildKalshiVenueQuote,
  buildScoutTargetBook,
  evaluateScoutCrossVenueTransfer,
  formatScoutCrossVenueLine,
  type ScoutCrossVenueInput,
} from '../poly-cross-venue-scout';

const NOW = 1_765_000_000_000;
const CLOSE_ISO = new Date(NOW + 48 * 3_600_000).toISOString();

function makeInput(overrides: Partial<ScoutCrossVenueInput> = {}): ScoutCrossVenueInput {
  return {
    conditionId: '0xscout1',
    question: 'Will Bitcoin be above $100,000 by Friday?',
    endDateIso: CLOSE_ISO,
    yesBestBid: 0.52,
    yesBestAsk: 0.56,
    yesBidDepthUsd: 1_200,
    yesAskDepthUsd: 1_200,
    yesObi4c: 0.12,
    tapeImbalance: null,
    tapeDominantSide: null,
    umaRiskLevel: 'LOW',
    kalshi: {
      ticker: 'KXBTC-100K',
      title: 'Will Bitcoin be above $100,000 by Friday?',
      yesBid: 0.61,
      yesAsk: 0.63,
      closeTime: CLOSE_ISO,
    },
    ...overrides,
  };
}

describe('ALPHA-04 scout cross-venue transfer adapter', () => {
  it('buildScoutTargetBook fails closed on malformed or crossed top-of-book', () => {
    expect(buildScoutTargetBook(makeInput({ yesBestBid: null }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: null }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: 0.57, yesBestAsk: 0.56 }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestBid: 0 }), NOW)).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBestAsk: 1 }), NOW)).toBeNull();
  });

  it('buildScoutTargetBook maps UMA risk fail-closed and parses endDateIso', () => {
    const low = buildScoutTargetBook(makeInput({ umaRiskLevel: 'LOW' }), NOW);
    expect(low?.oracleClass).toBe('UMA_OBJECTIVE');
    expect(low?.closeTimeMs).toBe(Date.parse(CLOSE_ISO));
    expect(buildScoutTargetBook(makeInput({ umaRiskLevel: 'HIGH' }), NOW)?.oracleClass).toBe('UMA_SUBJECTIVE');
    expect(buildScoutTargetBook(makeInput({ endDateIso: 'not-a-date' }), NOW)?.closeTimeMs).toBeNull();
    expect(buildScoutTargetBook(makeInput({ yesBidDepthUsd: null, yesObi4c: null }), NOW)?.yesBidSizeUsd).toBe(0);
  });

  it('buildKalshiVenueQuote requires a complete top-of-book and tags CFTC_REGULATED', () => {
    expect(buildKalshiVenueQuote(null, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...makeInput().kalshi!, yesBid: null }, NOW)).toBeNull();
    expect(buildKalshiVenueQuote({ ...makeInput().kalshi!, yesAsk: 0.6 }, NOW)).toBeNull();
    const ref = buildKalshiVenueQuote(makeInput().kalshi, NOW);
    expect(ref).toMatchObject({ venue: 'kalshi', oracleClass: 'CFTC_REGULATED', reliability: 0.95 });
    expect(ref?.yesBidSizeUsd).toBeNull();
    expect(ref?.closeTimeMs).toBe(Date.parse(CLOSE_ISO));
  });

  it('evaluateScoutCrossVenueTransfer skips structurally invalid candidates without signals', () => {
    const badBook = evaluateScoutCrossVenueTransfer(makeInput({ yesBestAsk: 0.5 }), NOW);
    expect(badBook.signal).toBeNull();
    expect(badBook.skipReason).toBe('INVALID_TARGET_BOOK');

    const noKalshi = evaluateScoutCrossVenueTransfer(makeInput({ kalshi: null }), NOW);
    expect(noKalshi.signal).toBeNull();
    expect(noKalshi.skipReason).toBe('NO_KALSHI_TOP_OF_BOOK');
  });

  it('rejects HIGH UMA risk (subjective) and missing Kalshi cutoff fail-closed', () => {
    const subjective = evaluateScoutCrossVenueTransfer(makeInput({ umaRiskLevel: 'HIGH' }), NOW);
    expect(subjective.signal).toBeNull();
    expect(subjective.skipReason).toContain('ORACLE_INCOMPATIBLE');

    const noCutoff = evaluateScoutCrossVenueTransfer(
      makeInput({ kalshi: { ...makeInput().kalshi!, closeTime: null } }),
      NOW,
    );
    expect(noCutoff.signal).toBeNull();
    expect(noCutoff.skipReason).toContain('CUTOFF_MISMATCH');
  });

  it('emits a PHUC_KICH_MAKER transfer signal when verified Kalshi quotes gap the Poly book', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW);
    expect(row.skipReason).toBeNull();
    const s = row.signal;
    expect(s).not.toBeNull();
    expect(s?.mode).toBe('PHUC_KICH_MAKER');
    expect(s?.side).toBe('YES');
    expect(s?.eligibleRefCount).toBe(1);
    expect(s?.makerLimitPrice).not.toBeNull();
    expect(s?.makerLimitPrice).toBeCloseTo(0.558, 6);
    expect(s?.transferEdgeBps).toBeGreaterThanOrEqual(180);
    expect(s?.toxicity.veto).toBe(false);
  });

  it('respects minMakerEdgeBps overrides by vetoing thin edges to BAT_CHIEN', () => {
    const row = evaluateScoutCrossVenueTransfer(makeInput(), NOW, { minMakerEdgeBps: 5_000 });
    expect(row.signal).toBeNull();
    expect(row.skipReason).toContain('EDGE_BELOW_FLOOR');
  });

  it('formatScoutCrossVenueLine renders SKIP rows and compact signal rows', () => {
    const skipLine = formatScoutCrossVenueLine(
      evaluateScoutCrossVenueTransfer(makeInput({ kalshi: null }), NOW),
    );
    expect(skipLine).toContain('SKIP(NO_KALSHI_TOP_OF_BOOK)');
    expect(skipLine).toContain('0xscout1');

    const sigLine = formatScoutCrossVenueLine(evaluateScoutCrossVenueTransfer(makeInput(), NOW));
    expect(sigLine).toContain('PHUC_KICH_MAKER');
    expect(sigLine).toContain('YES');
    expect(sigLine).toContain('edge=');
    expect(sigLine).toContain('limit=');
    expect(sigLine).not.toContain('SKIP');
  });
});