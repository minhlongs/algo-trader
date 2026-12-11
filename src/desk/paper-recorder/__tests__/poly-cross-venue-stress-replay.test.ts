/**
 * poly-cross-venue-stress-replay.test.ts — ALPHA-08 cost-shock stress replay tests.
 * Verifies: 1.0x baseline identity, monotone 1.0x/1.5x/2.0x degradation, exact
 * latency-shock formula, non-candle enforcement, zero-fabrication skip
 * accounting, venue filtering, determinism, and fail-fast guards.
 */
import { describe, expect, it } from 'vitest';
import {
  LATENCY_SHOCK_BPS_PER_100MS,
  evaluateStressShockScenario,
  runCrossVenueStressReplay,
  type CrossVenueStressFill,
  type CrossVenueStressScenario,
} from '../poly-cross-venue-stress-replay';

/** Deterministic L2 fill fixture builder (no candles, no clock, no RNG). */
function fill(over: Partial<CrossVenueStressFill> = {}): CrossVenueStressFill {
  return {
    venue: 'kalshi', side: 'YES', entryPrice: 0.4, shares: 100,
    feeBps: 20, slippageBps: 30, latencyMs: 50, outcome: 1, ...over,
  };
}

const scen = (m: CrossVenueStressScenario['shockMultiplier'], venues?: readonly string[]): CrossVenueStressScenario =>
  venues ? { shockMultiplier: m, venues } : { shockMultiplier: m };

describe('ALPHA-08 cross-venue cost-shock stress replay', () => {
  it('replays a 1.0x baseline with zero latency drag and exact fee/slippage math', () => {
    // notional = 100 * 0.4 = 40; gross edge (win) = 40 * 0.6 = 24
    // costs = 40 * (20 + 30) / 10000 = 0.2 -> baseline = 23.8
    const v = runCrossVenueStressReplay([fill()], scen(1));
    expect(v.replayed).toBe(1);
    expect(v.skipped).toBe(0);
    expect(v.baselineTotalPnlUsd).toBeCloseTo(23.8, 6);
    expect(v.stressedTotalPnlUsd).toBeCloseTo(23.8, 6);
    expect(v.latencyShockCostUsd).toBe(0);
    expect(v.allSurvive).toBe(true);
    expect(v.survivalRate).toBe(1);
  });

  it('degrades monotonically across 1.0x -> 1.5x -> 2.0x with the exact 2.0x formula', () => {
    const f = fill({ latencyMs: 100 });
    const v1 = runCrossVenueStressReplay([f], scen(1));
    const v15 = runCrossVenueStressReplay([f], scen(1.5));
    const v2 = runCrossVenueStressReplay([f], scen(2));
    // costs scale linearly: 0.2 -> 0.3 -> 0.4; latency drag at 1.5x:
    // bps = 2 * 0.5 * 100 / 100 = 1 -> 0.004; at 2.0x: bps = 2 -> 0.008
    expect(v1.stressedTotalPnlUsd).toBeCloseTo(23.8, 6);
    expect(v15.stressedTotalPnlUsd).toBeCloseTo(23.696, 6);
    expect(v2.stressedTotalPnlUsd).toBeCloseTo(23.592, 6);
    expect(v2.latencyShockCostUsd).toBeCloseTo(0.008, 6);
    expect(v15.latencyShockCostUsd).toBeCloseTo(0.004, 6);
    // Strict monotone degradation of stressed PnL as the shock grows.
    expect(v1.stressedTotalPnlUsd).toBeGreaterThan(v15.stressedTotalPnlUsd);
    expect(v15.stressedTotalPnlUsd).toBeGreaterThan(v2.stressedTotalPnlUsd);
    // Baseline is shock-invariant.
    expect(v1.baselineTotalPnlUsd).toBe(v15.baselineTotalPnlUsd);
    expect(v15.baselineTotalPnlUsd).toBe(v2.baselineTotalPnlUsd);
  });

  it('charges latency adverse drag exactly per LATENCY_SHOCK_BPS_PER_100MS', () => {
    const f = fill({ latencyMs: 250, outcome: 0 });
    const v = runCrossVenueStressReplay([f], scen(2));
    // bps = 2 * (2-1) * 250 / 100 = 5 -> 40 * 5 / 10000 = 0.02
    expect(v.latencyShockCostUsd).toBeCloseTo((40 * LATENCY_SHOCK_BPS_PER_100MS * 250) / 100 / 10_000, 6);
    expect(v.latencyShockCostUsd).toBeCloseTo(0.02, 6);
  });

  it('rejects candle/OHLCV rows and counts them as skipped, never replayed', () => {
    const v = runCrossVenueStressReplay(
      [fill(), fill({ isCandle: true, venue: 'deribit_implied' })],
      scen(2),
    );
    expect(v.replayed).toBe(1);
    expect(v.skipped).toBe(1);
    // 2.0x on the 50ms-latency winner: costs 0.4 + latency drag 0.004.
    expect(v.stressedTotalPnlUsd).toBeCloseTo(23.596, 6);
  });

  it('counts invalid rows as skipped with zero fabrication', () => {
    const junk: CrossVenueStressFill[] = [
      fill({ entryPrice: 0 }), fill({ entryPrice: 1 }), fill({ entryPrice: Number.NaN }),
      fill({ shares: -5 }), fill({ feeBps: -1 }), fill({ slippageBps: Number.POSITIVE_INFINITY }),
      fill({ latencyMs: -1 }), fill({ outcome: 2 as 0 | 1 }), fill({ venue: '' }),
      fill({ side: 'MAYBE' as 'YES' }), null as unknown as CrossVenueStressFill,
    ];
    const v = runCrossVenueStressReplay(junk, scen(1.5));
    expect(v.replayed).toBe(0);
    expect(v.skipped).toBe(junk.length);
    expect(v.survivalRate).toBeNull();
    expect(v.allSurvive).toBe(false);
    expect(v.vetoedVenues).toEqual([]);
  });

  it('flags stressed-negative arms as vetoed venues while keeping baseline intact', () => {
    // Losing fill: gross edge = -40 * 0.4 = -16, already negative at 1.0x.
    const loser = fill({ venue: 'polymarket_peer', outcome: 0 });
    const winner = fill({ venue: 'kalshi', outcome: 1 });
    const v = runCrossVenueStressReplay([loser, winner], scen(2));
    expect(v.replayed).toBe(2);
    expect(v.survivors).toBe(1);
    expect(v.survivalRate).toBeCloseTo(0.5, 6);
    expect(v.allSurvive).toBe(false);
    expect(v.vetoedVenues).toEqual(['polymarket_peer']);
  });

  it('filters venues per scenario and counts excluded rows as skipped', () => {
    const fills = [fill({ venue: 'kalshi' }), fill({ venue: 'deribit_implied' })];
    const all = runCrossVenueStressReplay(fills, scen(1));
    const filtered = runCrossVenueStressReplay(fills, scen(1, ['kalshi']));
    expect(all.replayed).toBe(2);
    expect(filtered.replayed).toBe(1);
    expect(filtered.skipped).toBe(1);
    expect(filtered.stressedTotalPnlUsd).toBeCloseTo(23.8, 6);
  });

  it('is deterministic: identical input yields byte-identical verdicts', () => {
    const fills = [fill(), fill({ venue: 'deribit_implied', latencyMs: 180, outcome: 0 })];
    const a = runCrossVenueStressReplay(fills, scen(2));
    const b = runCrossVenueStressReplay(fills, scen(2));
    expect(a).toEqual(b);
    // evaluateStressShockScenario is a thin deterministic wrapper.
    expect(evaluateStressShockScenario(fills, scen(1.5))).toEqual(
      runCrossVenueStressReplay(fills, scen(1.5)),
    );
  });

  it('handles empty fill sets and fails fast on invalid scenarios', () => {
    const empty = runCrossVenueStressReplay([], scen(2));
    expect(empty).toMatchObject({ replayed: 0, skipped: 0, survivors: 0, survivalRate: null, allSurvive: false });
    expect(() => runCrossVenueStressReplay([fill()], scen(3 as 2))).toThrow(/shockMultiplier/);
    expect(() => runCrossVenueStressReplay([fill()], scen(0 as 1))).toThrow(/shockMultiplier/);
    expect(() => runCrossVenueStressReplay(null as unknown as CrossVenueStressFill[], scen(1))).toThrow(/fills array/);
    expect(() => runCrossVenueStressReplay([fill()], null as unknown as CrossVenueStressScenario)).toThrow(/scenario/);
  });
});