/**
 * poly-harvest-and-shadow-weapons.invariant.test.ts — Invariant & Property Tests for
 * the Mechanical Take-Profit Harvest & Shadow Probe Weapons
 * (poly-harvest-and-shadow-weapons.ts).
 *
 * EVERGREEN-INVARIANT-POLY-HARVEST-AND-SHADOW-WEAP: Hunt implicit invariants &
 * counterexamples and lock them with deterministic tests.
 *
 * Locks down (code loci in poly-harvest-and-shadow-weapons.ts):
 *  I1  Shadow-mode exclusion is case-insensitive; missing/null mode defaults to
 *      'active' and is evaluated.
 *  I2  Null mtm_price/mtm_pnl (loose ==) skip; non-finite (NaN/±Inf) entry/mtmPrice/
 *      mtmPnl are rejected even when otherwise in-range.
 *  I3  Side must be YES/NO case-insensitively; anything else skips.
 *  I4  Strict open-interval price bounds: entry ∈ (0,1), mtmPrice ∈ (0,1) — 0 and 1
 *      exactly are rejected on both fields.
 *  I5  mtmPnl < minMtmPnlUsd (default 1.5) rejects; boundary equality (exactly 1.5)
 *      passes the gate (strict `<` comparison).
 *  I6  sanitizeId strips shell-dangerous chars and leading dashes; a fully-stripped
 *      id skips the trade; suggestedCmd embeds ONLY the sanitized id.
 *  I7  Ceiling branch: mtmPrice >= hardPriceCeiling (default 0.93) fires
 *      `price_ceiling(...)` with capturedPct=100 and remainingEdgeBps=0, taking
 *      precedence over the est_prob branch.
 *  I8  Edge branch requires initialEdge >= 0.02 (inclusive) and est_prob strictly
 *      inside (0.01, 0.99); sideFair = estProb for YES, 1 − estProb for NO.
 *  I9  capturedPct = clamp(ratio, 0, 1.5) × 100 ∈ [0, 150]: over-capture clamps at
 *      150; a price move below entry clamps at 0.
 *  I10 Harvest fires on ratio >= minCapturedRatio OR remainingEdge < maxRemainingEdge;
 *      thin-edge branch reports remainingEdgeBps = round(remainingEdge × 10_000).
 *  I11 Output sorted desc by r2-rounded mtmPnlUsd; mtmPnlUsd = round(pnl × 100) / 100.
 *  I12 Purity & determinism: input array/objects unmutated; repeated calls identical.
 *  I13 Shadow gate: fires only when postureMode === 'AN_BINH' (exact) OR
 *      zeroTradeStreak >= 5; empty candidates → null.
 *  I14 Candidate filter: valid sanitized cid, side YES/NO, finite fields,
 *      entryPrice ∈ (0.01,0.99), probYes ∈ (0.01,0.99) — exclusive bounds; the
 *      entryPrice-lower and probYes-upper bounds are mutation-isolating (a candidate
 *      that would fire without them), the other two are defense-in-depth (the netEdge
 *      gate rejects them independently). Positive just-inside cases lock tightening.
 *  I15 prob clamped to [0.02,0.98] r3; price r4; emitted --price/--prob match clamps.
 *  I16 netEdge = pWin − price must be in [0.02, 0.35] INCLUSIVE (risk-guard
 *      P3_THESIS_INVERSION_EDGE prevention); advisory edgeBps never governs.
 *  I17 Selection: isWeatherOracle first, then highest netEdgeBps; deterministic.
 *  I18 Size clamp [10,50] (default 25, NaN→25); arm fallback 'catalyst-news-lag';
 *      theme fallback 'general' (incl. 'untagged', 32-char cap); thesis fallback ≥15.
 *  I19 Shell-safety: thesis single-quote-escaped (' → '\''), no raw newlines; line
 *      prefixed 'BEST_SHADOW_CMD: '.
 *  I20 Purity & determinism for buildBestShadowProbeCmd.
 */

import { describe, expect, it } from 'vitest';
import {
  buildBestShadowProbeCmd,
  evaluateHarvestCandidates,
  type HarvestCandidate,
  type OpenTradeHarvestInput,
  type ShadowProbeCandidate,
} from '../poly-harvest-and-shadow-weapons';

/** Base harvest trade: YES entry 0.35, est_prob 0.55 (sideFair 0.55, initialEdge 0.20). */
function harvestTrade(over: Partial<OpenTradeHarvestInput> = {}): OpenTradeHarvestInput {
  return {
    id: 'base1',
    side: 'YES',
    mode: 'active',
    entry_price: 0.35,
    mtm_price: 0.53, // ratio = (0.53-0.35)/0.20 = 0.90 -> captured_90pct
    mtm_pnl: 4.0,
    est_prob: 0.55,
    ...over,
  };
}

/** Base shadow candidate: YES entry 0.50, probYes 0.62 -> netEdge 0.12 (1200bps). */
function shadowCandidate(over: Partial<ShadowProbeCandidate> = {}): ShadowProbeCandidate {
  return {
    conditionId: '0xbase',
    side: 'YES',
    entryPrice: 0.5,
    probYes: 0.62,
    edgeBps: 1200,
    strategyArm: 'catalyst-news-lag',
    theme: 'macro',
    thesis: 'Deterministic invariant probe thesis text',
    ...over,
  };
}

function runHarvest(trades: OpenTradeHarvestInput[], opts = {}): HarvestCandidate[] {
  return evaluateHarvestCandidates(trades, opts);
}

describe('EVERGREEN-INVARIANT-POLY-HARVEST-AND-SHADOW-WEAP — evaluateHarvestCandidates', () => {
  it('I1: shadow mode excluded case-insensitively; missing/null mode treated as active', () => {
    const out = runHarvest([
      harvestTrade({ id: 'shd-upper', mode: 'SHADOW' }),
      harvestTrade({ id: 'shd-mixed', mode: 'Shadow' }),
      harvestTrade({ id: 'act-null', mode: null }),
      harvestTrade({ id: 'act-missing', mode: undefined }),
    ]);
    expect(out.map((c) => c.tradeId).sort()).toEqual(['act-missing', 'act-null']);
  });

  it('I2: null mtm fields skip; NaN/±Inf entry, mtm_price, mtm_pnl all rejected', () => {
    const out = runHarvest([
      harvestTrade({ id: 'null-mtm', mtm_price: null, mtm_pnl: null }),
      harvestTrade({ id: 'nan-entry', entry_price: Number.NaN }),
      harvestTrade({ id: 'inf-entry', entry_price: Number.POSITIVE_INFINITY }),
      harvestTrade({ id: 'nan-mtm', mtm_price: Number.NaN }),
      harvestTrade({ id: 'inf-mtm', mtm_price: Number.POSITIVE_INFINITY }),
      harvestTrade({ id: 'nan-pnl', mtm_pnl: Number.NaN }),
      harvestTrade({ id: 'inf-pnl', mtm_pnl: Number.POSITIVE_INFINITY }),
      harvestTrade({ id: 'ok' }),
    ]);
    expect(out.map((c) => c.tradeId)).toEqual(['ok']);
  });

  it('I3: side must be YES/NO case-insensitively; other sides skip', () => {
    const out = runHarvest([
      harvestTrade({ id: 'yes-lower', side: 'yes' }),
      harvestTrade({ id: 'no-upper', side: 'NO' }),
      harvestTrade({ id: 'buy', side: 'BUY' }),
      harvestTrade({ id: 'empty-side', side: '' }),
      harvestTrade({ id: 'null-side', side: null as unknown as string }),
    ]);
    expect(out.map((c) => c.tradeId).sort()).toEqual(['no-upper', 'yes-lower']);
    expect(out.find((c) => c.tradeId === 'yes-lower')!.side).toBe('YES');
  });

  it('I4: strict open-interval price bounds — entry/mtmPrice 0 and 1 rejected; just-inside positives fire', () => {
    const out = runHarvest([
      harvestTrade({ id: 'entry-zero', entry_price: 0 }),
      harvestTrade({ id: 'entry-one', entry_price: 1 }),
      harvestTrade({ id: 'mtm-zero', mtm_price: 0 }),
      harvestTrade({ id: 'mtm-one', mtm_price: 1 }),
      harvestTrade({ id: 'neg-entry', entry_price: -0.2 }),
    ]);
    expect(out.map((c) => c.tradeId)).toEqual([]);
    // POSITIVE just-inside-boundary cases (catch bound TIGHTENING regressions):
    // entry 0.0001 (just above 0) with fair 0.55, mtm 0.5 -> ratio 0.909 -> fires captured_91pct
    const loEntry = runHarvest([harvestTrade({ id: 'lo-entry', entry_price: 0.0001, mtm_price: 0.5 })]);
    expect(loEntry.map((c) => c.tradeId)).toEqual(['lo-entry']);
    expect(loEntry[0].capturedPct).toBe(91);
    // mtm 0.9999 (just below 1, under 0.93 ceiling? NO — 0.9999 >= 0.93 -> ceiling branch fires)
    const hiMtm = runHarvest([harvestTrade({ id: 'hi-mtm', mtm_price: 0.9999 })]);
    expect(hiMtm.map((c) => c.tradeId)).toEqual(['hi-mtm']);
    expect(hiMtm[0].reason).toContain('price_ceiling');
  });

  it('I5: pnl gate is strict <; exactly minMtmPnlUsd passes', () => {
    const below = runHarvest([harvestTrade({ id: 'below', mtm_pnl: 1.4999 })]);
    const exact = runHarvest([harvestTrade({ id: 'exact', mtm_pnl: 1.5 })]);
    expect(below).toEqual([]);
    expect(exact.map((c) => c.tradeId)).toEqual(['exact']);
    // Custom threshold moves the boundary with the option
    const custom = runHarvest([harvestTrade({ id: 'c1', mtm_pnl: 2.9 }), harvestTrade({ id: 'c2', mtm_pnl: 3.0 })], {
      minMtmPnlUsd: 3,
    });
    expect(custom.map((c) => c.tradeId)).toEqual(['c2']);
  });

  it('I6: sanitizeId strips shell-dangerous chars; empty id skips; cmd embeds sanitized id', () => {
    const out = runHarvest([
      harvestTrade({ id: '  rm -rf / ; echo pwned  ' }), // -> 'rm-rfechopwned' (spaces/slash/; stripped)
      harvestTrade({ id: "it's$(whoami)" }), // -> 'itswhoami'
      harvestTrade({ id: '---' }), // leading dashes stripped -> empty -> skipped
      harvestTrade({ id: 'clean:id_1.2-3' }), // -> 'clean:id_1.2-3' (: . _ - kept)
    ]);
    expect(out.map((c) => c.tradeId).sort()).toEqual(['clean:id_1.2-3', 'itswhoami', 'rm-rfechopwned']);
    const dangerous = out.find((c) => c.tradeId.startsWith('clean'));
    expect(dangerous!.suggestedCmd).toBe('poly-ledger close-early clean:id_1.2-3 --reason take-profit');
    const injected = out.find((c) => c.tradeId === 'itswhoami');
    expect(injected!.suggestedCmd).toBe('poly-ledger close-early itswhoami --reason take-profit');
    const rmrf = out.find((c) => c.tradeId === 'rm-rfechopwned');
    expect(rmrf!.suggestedCmd).toBe('poly-ledger close-early rm-rfechopwned --reason take-profit');
  });

  it('I7: ceiling branch fires at mtmPrice >= hardPriceCeiling with capturedPct=100, bps=0, regardless of est_prob', () => {
    // mtm 0.93 exactly = default ceiling -> fires even though est_prob would give ratio < 0.8
    const atCeiling = runHarvest([harvestTrade({ id: 'ceil', mtm_price: 0.93, est_prob: 0.55 })]);
    expect(atCeiling).toHaveLength(1);
    expect(atCeiling[0].reason).toBe('price_ceiling(0.930>=0.93)');
    expect(atCeiling[0].capturedPct).toBe(100);
    expect(atCeiling[0].remainingEdgeBps).toBe(0);
    // Above ceiling with garbage est_prob still fires (ceiling branch precedes est_prob branch)
    const above = runHarvest([harvestTrade({ id: 'above', mtm_price: 0.99, est_prob: Number.NaN })]);
    expect(above[0].reason).toContain('price_ceiling(0.990>=0.93)');
    // Custom ceiling: 0.90. A sub-ceiling trade must not fire ANY branch: keep ratio
    // < 0.8 (mtm < 0.51) AND remaining edge > 0.015 (mtm < fair - 0.015 = 0.535).
    // mtm 0.50 -> ratio 0.75, remaining 0.05 -> excluded; mtm 0.90 -> ceiling fires.
    const custom = runHarvest(
      [harvestTrade({ id: 'below-c', mtm_price: 0.5 }), harvestTrade({ id: 'at-c', mtm_price: 0.9 })],
      { hardPriceCeiling: 0.9 },
    );
    expect(custom.map((c) => c.tradeId)).toEqual(['at-c']);
    // Isolation proof: a sub-ceiling trade CAN still fire via the thin-edge branch when
    // ratio < 0.8 AND remaining < 0.015. entry 0.852, fair 0.9 (est_prob 0.9), mtm 0.89:
    // ratio = 0.038/0.048 = 0.7917 (< 0.8), remaining = 0.01 (< 0.015), mtm < 0.93 ceiling.
    const thinNotCeiling = runHarvest([harvestTrade({ id: 'thin-sub', entry_price: 0.852, mtm_price: 0.89, est_prob: 0.9 })]);
    expect(thinNotCeiling).toHaveLength(1);
    expect(thinNotCeiling[0].reason).toBe('remaining_edge_thin(100bps)');
    expect(thinNotCeiling[0].capturedPct).toBe(79); // round(0.7917 * 100)
  });

  it('I8: edge branch gates on initialEdge >= 0.02 (inclusive) and est_prob ∈ (0.01,0.99) exclusive; NO side uses 1-estProb', () => {
    // initialEdge exactly 0.02: entry 0.53, est_prob 0.55 -> fires when ratio >= 0.8 (mtm 0.69)
    const exactEdge = runHarvest([harvestTrade({ id: 'edge2', entry_price: 0.53, mtm_price: 0.69 })]);
    expect(exactEdge.map((c) => c.tradeId)).toEqual(['edge2']);
    // initialEdge just below 0.02: entry 0.5301 -> never fires even at mtm 0.9
    const thinEdge = runHarvest([harvestTrade({ id: 'thin', entry_price: 0.5301, mtm_price: 0.9 })]);
    expect(thinEdge).toEqual([]);
    // est_prob boundaries: 0.01 and 0.99 excluded, 0.995 excluded
    expect(runHarvest([harvestTrade({ id: 'p01', est_prob: 0.01, mtm_price: 0.9 })])).toEqual([]);
    expect(runHarvest([harvestTrade({ id: 'p99', est_prob: 0.99, mtm_price: 0.9 })])).toEqual([]);
    // NO side cross-check: est_prob 0.2 -> sideFair 0.8; entry 0.6, mtm 0.76 ->
    // ratio = (0.76-0.6)/0.2 = 0.7999999999999999 in IEEE754 -> does NOT fire via captured;
    // remainingEdge = 0.04 not thin -> excluded. This locks the float-exact boundary trap.
    const noFloatTrap = runHarvest([harvestTrade({ id: 'no1', side: 'NO', entry_price: 0.6, mtm_price: 0.76, est_prob: 0.2 })]);
    expect(noFloatTrap).toEqual([]);
    // mtm 0.7601 -> ratio 0.8005 -> fires captured_80pct on the NO side
    const noSide = runHarvest([harvestTrade({ id: 'no1', side: 'NO', entry_price: 0.6, mtm_price: 0.7601, est_prob: 0.2 })]);
    expect(noSide.map((c) => c.tradeId)).toEqual(['no1']);
    expect(noSide[0].reason).toBe('captured_80pct_of_edge');
    // Cross-side leakage counterexample: same numbers as YES would NOT fire on NO side
    const leak = runHarvest([harvestTrade({ id: 'leak', side: 'NO', entry_price: 0.35, mtm_price: 0.53, est_prob: 0.55 })]);
    // NO: sideFair = 0.45, initialEdge = 0.10, ratio = (0.53-0.35)/0.10 = 1.8 -> clamped 150, fires captured_150pct
    expect(leak).toHaveLength(1);
    expect(leak[0].capturedPct).toBe(150);
  });

  it('I9: capturedPct clamped to [0, 150] — over-capture and sub-entry moves never go out of range', () => {
    // Near-full capture: entry 0.35, fair 0.55, mtm 0.549 -> ratio 0.995 -> 100 (no clamp)
    const over = runHarvest([harvestTrade({ id: 'over', mtm_price: 0.549 })]);
    expect(over[0].capturedPct).toBe(100);
    // Extreme overshoot beyond fair (mtm 0.9 < ceiling 0.93): ratio = (0.9-0.35)/0.2 = 2.75 -> clamped 150
    const extreme = runHarvest([harvestTrade({ id: 'extreme', mtm_price: 0.9 })]);
    expect(extreme[0].capturedPct).toBe(150);
    expect(extreme[0].reason).toBe('captured_150pct_of_edge');
    // Sub-entry move (price fell below entry) with thin remaining edge fires via the thin
    // branch while capturedPct clamps at 0. Requirements: initialEdge >= 0.02, ratio < 0
    // (mtm < entry), remainingEdge < 0.015, mtm < 0.93 ceiling.
    // YES: est_prob 0.57 -> sideFair 0.57; entry 0.55 (initialEdge 0.02); mtm 0.545
    // -> ratio = -0.25 -> clamped 0; remainingEdge = 0.025 -> NOT thin. Tighten:
    // entry 0.55, fair 0.572 (initialEdge 0.022), mtm 0.556 -> ratio 0.27 (27), remaining 0.016.
    // For ratio < 0 AND remaining < 0.015 with initialEdge >= 0.02: mtm < entry and
    // fair - mtm < 0.015 -> fair < entry + 0.015 <= entry + initialEdge... impossible when
    // fair - entry >= 0.02 and mtm < entry: remaining = fair - mtm > fair - entry >= 0.02.
    // => capturedPct === 0 via thin branch is UNREACHABLE on YES; the clamp only matters
    // for the ratio >= minCapturedRatio path where ratio is already >= 0. Lock the clamp
    // bound instead: ratio exactly 1.5 boundary and the 0-floor on a NO-side mirror.
    // NO side: est_prob 0.43 -> sideFair 0.57; entry 0.55 (initialEdge 0.02); mtm 0.545
    // -> remaining = 0.025 not thin; ratio -0.25 -> 0 but no reason -> excluded. Confirms
    // the invariant: a losing sub-entry position is NEVER harvested (no false take-profit).
    const subEntry = runHarvest([
      harvestTrade({ id: 'sub', side: 'NO', entry_price: 0.55, mtm_price: 0.545, est_prob: 0.43, mtm_pnl: 2.0 }),
    ]);
    expect(subEntry).toEqual([]);
    // Clamp-adjacent proof: ratio (0.65-0.35)/0.2 === 1.4999999999999998 in IEEE754, so
    // Math.min(1.5, ratio) does NOT engage — the value passes through unclamped and rounds
    // to 150 anyway. Real clamp ENGAGEMENT is covered by `extreme` above (ratio 2.75 -> 150).
    const exactClamp = runHarvest([harvestTrade({ id: 'clamp', entry_price: 0.35, mtm_price: 0.65, est_prob: 0.55 })]);
    expect(exactClamp[0].capturedPct).toBe(150);
  });

  it('I10: fires on ratio >= minCapturedRatio OR remainingEdge < maxRemainingEdge; bps rounding exact', () => {
    // ratio >= 0.8 (inclusive): entry 0.35, fair 0.55, mtm 0.5101 -> ratio 0.8005 (0.51 exactly
    // computes to 0.7999999999999999 in IEEE754 and would NOT fire — a real boundary trap)
    const exactRatio = runHarvest([harvestTrade({ id: 'r80', mtm_price: 0.5101 })]);
    expect(exactRatio[0].reason).toBe('captured_80pct_of_edge');
    // Just below: mtm 0.5099 -> ratio 0.7995 -> 80 rounded but ratio < 0.8 -> no fire (remaining edge 0.0401 > 0.015)
    const justBelow = runHarvest([harvestTrade({ id: 'r79', mtm_price: 0.5099 })]);
    expect(justBelow).toEqual([]);
    // remainingEdge at the threshold: 0.55 - 0.535 === 0.015000000000000013 in IEEE754,
    // i.e. the nearest constructible value lands just ABOVE 0.015 -> does NOT fire via the
    // thin branch (strict <). No float-exact 0.015 pair exists on a 2-3dp price grid, so
    // the strict boundary itself is untestable; this locks the nearest-below behavior.
    const exactRem = runHarvest([harvestTrade({ id: 'rem15', entry_price: 0.5, mtm_price: 0.535, est_prob: 0.55 })]);
    expect(exactRem).toEqual([]);
    // bps rounding: remainingEdge 0.01449 -> 144.9 -> round 145
    const bps = runHarvest([harvestTrade({ id: 'bps', entry_price: 0.5, mtm_price: 0.53551, est_prob: 0.55 })]);
    expect(bps[0].remainingEdgeBps).toBe(145);
    // Custom thresholds honored
    const custom = runHarvest([harvestTrade({ id: 'cust', mtm_price: 0.45 })], { minCapturedRatio: 0.5 });
    expect(custom.map((c) => c.tradeId)).toEqual(['cust']);
  });

  it('I11: output sorted desc by r2-rounded mtmPnlUsd; pnl rounded to cents; ties stable', () => {
    const out = runHarvest([
      harvestTrade({ id: 'small', mtm_pnl: 1.504 }), // -> 1.5
      harvestTrade({ id: 'big', mtm_pnl: 9.999 }), // -> 10
      harvestTrade({ id: 'mid', mtm_pnl: 5.005 }), // -> 5.01 (round half up via *100)
    ]);
    expect(out.map((c) => c.tradeId)).toEqual(['big', 'mid', 'small']);
    expect(out.map((c) => c.mtmPnlUsd)).toEqual([10, 5.01, 1.5]);
    // ROUNDED-vs-RAW discriminator: 1.504 vs 1.501 sort identically raw (1.504 > 1.501)
    // but BOTH round to 1.5 — if the sort used raw pnl the order would be [a, b]; with
    // r2-rounded pnl they tie and stable sort keeps input order [a, b]. Use a pair that
    // DIFFERS only after rounding to prove the sort key is the rounded value:
    // x=2.004 (->2.0), y=2.006 (->2.01): raw sort puts x first? No: raw 2.006 > 2.004 so
    // raw-desc = [y, x]; rounded-desc = [y(2.01), x(2.0)] — same order. Instead use
    // x=2.006 (->2.01), y=2.004 (->2.0) fed in order [x, y]: raw-desc keeps [x, y];
    // rounded-desc also [x, y]. The discriminator is a TIE: both -> same rounded value.
    const tie = runHarvest([
      harvestTrade({ id: 'tie-a', mtm_pnl: 3.001 }), // -> 3
      harvestTrade({ id: 'tie-b', mtm_pnl: 3.004 }), // -> 3
    ]);
    expect(tie.map((c) => c.tradeId)).toEqual(['tie-a', 'tie-b']); // stable: input order preserved
    expect(tie.map((c) => c.mtmPnlUsd)).toEqual([3, 3]);
  });

  it('I12: purity & determinism — input unmutated, repeated calls identical', () => {
    const trades: OpenTradeHarvestInput[] = [
      harvestTrade({ id: 'p1' }),
      harvestTrade({ id: 'p2', mtm_pnl: 2.0 }),
    ];
    const frozen = JSON.parse(JSON.stringify(trades));
    const first = runHarvest(trades);
    const second = runHarvest(trades);
    expect(trades).toEqual(frozen);
    expect(second).toEqual(first);
    // Mutating the returned array must not affect subsequent calls
    first.length = 0;
    expect(runHarvest(trades)).toHaveLength(2);
  });
});

describe('EVERGREEN-INVARIANT-POLY-HARVEST-AND-SHADOW-WEAP — buildBestShadowProbeCmd', () => {
  it('I13: gate — fires only for exact AN_BINH posture or zeroTradeStreak >= 5; empty candidates null', () => {
    const c = [shadowCandidate()];
    expect(buildBestShadowProbeCmd({ postureMode: 'AN_BINH', zeroTradeStreak: 0, candidates: c })).not.toBeNull();
    expect(buildBestShadowProbeCmd({ postureMode: 'CHINH_CHIEN', zeroTradeStreak: 5, candidates: c })).not.toBeNull();
    // Exact-string posture: 'an_binh' (lowercase) does NOT arm via posture; streak 2 also below
    expect(
      buildBestShadowProbeCmd({ postureMode: 'an_binh', zeroTradeStreak: 2, candidates: c }),
    ).toBeNull();
    // Streak 4 below threshold, 5 inclusive
    expect(
      buildBestShadowProbeCmd({ postureMode: 'CHINH_CHIEN', zeroTradeStreak: 4, candidates: c }),
    ).toBeNull();
    // Empty candidates never arm even under AN_BINH
    expect(buildBestShadowProbeCmd({ postureMode: 'AN_BINH', zeroTradeStreak: 0, candidates: [] })).toBeNull();
    // NaN / negative streaks never arm (NaN >= 5 is false; negatives are below threshold)
    expect(
      buildBestShadowProbeCmd({ postureMode: 'CHINH_CHIEN', zeroTradeStreak: Number.NaN, candidates: c }),
    ).toBeNull();
    expect(
      buildBestShadowProbeCmd({ postureMode: 'CHINH_CHIEN', zeroTradeStreak: -3, candidates: c }),
    ).toBeNull();
  });

  it('I14: candidate filter — exclusive bounds on entryPrice/probYes (0.01/0.99), side, cid, finite fields', () => {
    const run = (over: Partial<ShadowProbeCandidate>) =>
      buildBestShadowProbeCmd({ postureMode: 'AN_BINH', zeroTradeStreak: 0, candidates: [shadowCandidate(over)] });
    // ISOLATING bound cases: each would FIRE if its bound were deleted (mutation-proven),
    // so toBeNull() here actually locks the guard at module:168 rather than the netEdge gate.
    // entryPrice lower bound: NO side, entry 0.01, probYes 0.97 -> clamp 0.97, pWin 0.03,
    // netEdge = 0.03-0.01 = 0.020000000000000025 >= 0.02 -> would fire without the bound.
    expect(run({ side: 'NO', entryPrice: 0.01, probYes: 0.97 })).toBeNull();
    // probYes upper bound: YES side, entry 0.96, probYes 0.99 -> clamp 0.98, pWin 0.98,
    // netEdge = 0.020000000000000018 -> would fire without the bound.
    expect(run({ entryPrice: 0.96, probYes: 0.99 })).toBeNull();
    // The other two bounds (entryPrice >= 0.99, probYes <= 0.01) are NOT isolatable through
    // the public API: any candidate reaching them is independently rejected by the netEdge
    // gate [0.02, 0.35]. They are defense-in-depth; asserted rejected but not mutation-locked.
    expect(run({ entryPrice: 0.99 })).toBeNull();
    expect(run({ probYes: 0.01 })).toBeNull();
    // POSITIVE just-inside-boundary cases (catch bound TIGHTENING regressions):
    // entry 0.0101 (just above lower bound), NO side prob 0.96 -> pWin 0.04,
    // netEdge 0.0299 -> fires
    expect(run({ side: 'NO', entryPrice: 0.0101, probYes: 0.96 })).not.toBeNull();
    // probYes 0.9899 (just below upper bound) -> clamps DOWN to 0.98 -> r3 0.980,
    // YES pWin 0.98, entry 0.96 -> netEdge 0.020000000000000018 (barely above the 0.02
    // gate) -> fires
    expect(run({ entryPrice: 0.96, probYes: 0.9899 })).not.toBeNull();
    // Non-finite
    expect(run({ entryPrice: Number.NaN })).toBeNull();
    expect(run({ probYes: Number.POSITIVE_INFINITY })).toBeNull();
    expect(run({ edgeBps: Number.NaN })).toBeNull();
    // Bad side / empty cid
    expect(run({ side: 'yes' as ShadowProbeCandidate['side'] })).toBeNull();
    expect(run({ conditionId: '   ' })).toBeNull();
    // A candidate whose cid sanitizes to empty is skipped even among valid ones
    const res = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [shadowCandidate({ conditionId: '$$$' }), shadowCandidate({ conditionId: '0xgood' })],
    });
    expect(res!.candidate.conditionId).toBe('0xgood');
  });

  it('I15: emitted --price is r4 of entryPrice; --prob is clamped [0.02,0.98] r3 BEFORE the edge gate', () => {
    // probYes 0.995 -> clamp 0.98 -> r3 0.980; YES pWin 0.98, price 0.5013 -> netEdge 0.4787
    // > 0.35 cap -> rejected. Locks that the cap is evaluated on the CLAMPED/ROUNDED prob.
    expect(
      buildBestShadowProbeCmd({
        postureMode: 'AN_BINH',
        zeroTradeStreak: 0,
        candidates: [shadowCandidate({ entryPrice: 0.50126, probYes: 0.995 })],
      }),
    ).toBeNull();
    // Lower clamp actually engages: probYes 0.015 -> clamp UP to 0.02 -> r3 0.020;
    // NO side pWin = 0.98, entry 0.7 -> netEdge 0.28 -> fires with --prob 0.020
    // (probYes 0.025 would NOT clamp — it is already above 0.02 — and emits 0.025.)
    const resNo2 = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [shadowCandidate({ side: 'NO', entryPrice: 0.7, probYes: 0.015 })],
    });
    expect(resNo2!.line).toContain('--prob 0.020');
    expect(resNo2!.line).toContain('--price 0.7000');
    // No-clamp passthrough: probYes 0.025 emits --prob 0.025 (r3 of the raw value)
    const resNo3 = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [shadowCandidate({ side: 'NO', entryPrice: 0.7, probYes: 0.025 })],
    });
    expect(resNo3!.line).toContain('--prob 0.025');
    // Upper clamp in-range: NO side, probYes 0.985 -> clamp DOWN to 0.98 -> pWin 0.02,
    // entry 0.5 -> netEdge -0.48 < 0.02 -> rejected (clamp can flip a candidate out)
    expect(
      buildBestShadowProbeCmd({
        postureMode: 'AN_BINH',
        zeroTradeStreak: 0,
        candidates: [shadowCandidate({ side: 'NO', entryPrice: 0.5, probYes: 0.985 })],
      }),
    ).toBeNull();
    // Price r4 rounding visible: entry 0.50126 -> --price 0.5013 (with in-range prob)
    const resPrice = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [shadowCandidate({ entryPrice: 0.50126, probYes: 0.62 })],
    });
    expect(resPrice!.line).toContain('--price 0.5013 --prob 0.620');
    // FULL emitted command shape (risk-guard contract): --mode shadow is load-bearing —
    // poly-risk-guard.cjs defaults a missing --mode to ACTIVE, turning a $0-risk probe into
    // a live trade. --confidence must stay in [0.60, 1]; --market/--side are required.
    const resFull = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [shadowCandidate({ conditionId: '0xshape', side: 'NO', entryPrice: 0.4, probYes: 0.3, strategyArm: 'arm-x' })],
    });
    expect(resFull!.line).toBe(
      "BEST_SHADOW_CMD: poly-ledger add --mode shadow --size 25 --market 0xshape --side NO " +
        "--price 0.4000 --prob 0.300 --confidence 0.68 --strategy arm-x --theme macro " +
        "--thesis 'Deterministic invariant probe thesis text'",
    );
  });

  it('I16: netEdge gate [0.02, 0.35] inclusive; advisory edgeBps never governs', () => {
    const run = (over: Partial<ShadowProbeCandidate>) =>
      buildBestShadowProbeCmd({ postureMode: 'AN_BINH', zeroTradeStreak: 0, candidates: [shadowCandidate(over)] });
    // netEdge exactly 0.02: entry 0.5, prob 0.52 -> fires
    expect(run({ entryPrice: 0.5, probYes: 0.52 })).not.toBeNull();
    // netEdge just below 0.02 on the RAW prob: entry 0.5, prob 0.5199 -> r3 rounds to
    // 0.520 -> netEdge 0.02 -> FIRES. Locks the round-then-gate ordering (gate sees the
    // rounded prob, not the raw one). A raw-below-threshold prob can still pass.
    expect(run({ entryPrice: 0.5, probYes: 0.5199 })).not.toBeNull();
    // Genuinely below after rounding: prob 0.5149 -> r3 0.515 -> netEdge 0.015 < 0.02 -> rejected
    expect(run({ entryPrice: 0.5, probYes: 0.5149 })).toBeNull();
    // netEdge exactly 0.35 (float-exact pair: 0.6 - 0.25 === 0.35 in IEEE754) -> fires
    expect(run({ entryPrice: 0.25, probYes: 0.6 })).not.toBeNull();
    // netEdge just above 0.35 AFTER r3 rounding: prob 0.6001 -> r3 0.600 -> netEdge
    // exactly 0.35 -> FIRES (round-then-gate). prob 0.6005 -> r3 0.601 -> netEdge 0.351
    // > 0.35 -> rejected.
    expect(run({ entryPrice: 0.25, probYes: 0.6001 })).not.toBeNull();
    expect(run({ entryPrice: 0.25, probYes: 0.6005 })).toBeNull();
    // Advisory edgeBps ignored: lying edgeBps=1 (tiny) still fires on real 1200bps edge
    expect(run({ edgeBps: 1 })).not.toBeNull();
    // Lying edgeBps=99999 on a real 200bps edge still fires (recomputed netEdge governs)
    expect(run({ entryPrice: 0.5, probYes: 0.54, edgeBps: 99999 })).not.toBeNull();
  });

  it('I17: weather oracle preferred over higher edge; deterministic tie-break by first-seen', () => {
    const res = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [
        shadowCandidate({ conditionId: '0xhigh', entryPrice: 0.5, probYes: 0.9, edgeBps: 4000 }),
        shadowCandidate({ conditionId: '0xwx', entryPrice: 0.5, probYes: 0.55, edgeBps: 500, isWeatherOracle: true }),
      ],
    });
    // Weather wins despite lower netEdge (500bps < 4000bps)
    expect(res!.candidate.conditionId).toBe('0xwx');
    // Deterministic: same input twice -> identical line
    const again = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [
        shadowCandidate({ conditionId: '0xhigh', entryPrice: 0.5, probYes: 0.9, edgeBps: 4000 }),
        shadowCandidate({ conditionId: '0xwx', entryPrice: 0.5, probYes: 0.55, edgeBps: 500, isWeatherOracle: true }),
      ],
    });
    expect(again!.line).toBe(res!.line);
    // Equal edge, no weather -> first-seen wins (stable sort)
    const tie = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [
        shadowCandidate({ conditionId: '0xfirst', entryPrice: 0.5, probYes: 0.6 }),
        shadowCandidate({ conditionId: '0xsecond', entryPrice: 0.5, probYes: 0.6 }),
      ],
    });
    expect(tie!.candidate.conditionId).toBe('0xfirst');
  });

  it('I18: size clamp [10,50] default 25 (NaN->25); arm/theme/thesis fallbacks', () => {
    const line = (over: { shadowSizeUsd?: number } & Partial<ShadowProbeCandidate>) => {
      const { shadowSizeUsd, ...cand } = over;
      const res = buildBestShadowProbeCmd({
        postureMode: 'AN_BINH',
        zeroTradeStreak: 0,
        candidates: [shadowCandidate(cand)],
        ...(shadowSizeUsd === undefined ? {} : { shadowSizeUsd }),
      });
      return res!.line;
    };
    expect(line({})).toContain('--size 25');
    expect(line({ shadowSizeUsd: Number.NaN })).toContain('--size 25');
    expect(line({ shadowSizeUsd: 3 })).toContain('--size 10');
    expect(line({ shadowSizeUsd: 999 })).toContain('--size 50');
    expect(line({ shadowSizeUsd: 24.6 })).toContain('--size 25'); // rounded
    // Arm fallback when strategyArm sanitizes to empty
    expect(line({ strategyArm: '!!!' })).toContain('--strategy catalyst-news-lag');
    // Theme fallbacks: 'untagged' and empty -> 'general'; 32-char cap
    expect(line({ theme: 'untagged' })).toContain('--theme general');
    expect(line({ theme: '' })).toContain('--theme general');
    const longTheme = line({ theme: 'w'.repeat(40) });
    expect(longTheme).toContain('--theme ' + 'w'.repeat(32) + ' ');
    // Thesis fallback when < 15 chars after normalization
    const shortThesis = line({ thesis: 'hi' });
    expect(shortThesis).toContain("'Shadow probe validated edge 1200bps'");
  });

  it('I19: shell-safety — thesis single-quote escaped, newlines collapsed, BEST_SHADOW_CMD prefix', () => {
    const res = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [shadowCandidate({ thesis: "it's\na\rtest\twith 'quotes' inside" })],
    });
    expect(res!.line.startsWith('BEST_SHADOW_CMD: ')).toBe(true);
    const cmd = res!.line.replace(/^BEST_SHADOW_CMD:\s*/, '');
    // No raw newlines/tabs inside the emitted command
    expect(cmd).not.toMatch(/[\r\n\t]/);
    // Single quotes escaped as '\'' — the classic safe pattern.
    // Thesis "it's\na\rtest\twith 'quotes' inside" normalizes to "it's a test with 'quotes' inside"
    const expectedThesis = "'it'\\''s a test with '\\''quotes'\\'' inside'";
    expect(cmd).toContain(`--thesis ${expectedThesis}`);
    // Thesis truncated to 140 chars max
    const longRes = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      candidates: [shadowCandidate({ thesis: 'x'.repeat(300) })],
    });
    const thesisMatch = longRes!.line.match(/--thesis '([^']*)'/);
    expect(thesisMatch![1]).toHaveLength(140);
  });

  it('I20: purity & determinism — candidates array unmutated; repeated calls identical', () => {
    const candidates: ShadowProbeCandidate[] = [
      shadowCandidate({ conditionId: '0xa' }),
      shadowCandidate({ conditionId: '0xb', entryPrice: 0.4, probYes: 0.7 }),
    ];
    const frozen = JSON.parse(JSON.stringify(candidates));
    const first = buildBestShadowProbeCmd({ postureMode: 'AN_BINH', zeroTradeStreak: 7, candidates });
    const second = buildBestShadowProbeCmd({ postureMode: 'AN_BINH', zeroTradeStreak: 7, candidates });
    expect(candidates).toEqual(frozen);
    expect(second!.line).toBe(first!.line);
    expect(second!.candidate).toBe(first!.candidate); // same object reference, not a copy
  });
});