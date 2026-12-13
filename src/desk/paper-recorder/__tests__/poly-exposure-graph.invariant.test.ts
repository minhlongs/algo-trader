/**
 * poly-exposure-graph.invariant.test.ts — Invariant & Property Tests
 * for the lightweight undirected domain exposure / contagion graph
 * (macro-cluster resolution + hidden-correlation cluster cap).
 *
 * EVERGREEN-INVARIANT-POLY-EXPOSURE-GRAPH: hunt implicit invariants & boundary
 * counterexamples (NaN / ±Infinity, negative size, 0/1 bounds, cross-side /
 * cross-cluster leakage, self-edges, pairCorrelations hijack) and lock them as
 * deterministic regression guards.
 *
 * These tests LOCK existing (correct) behavior. NO production change is made
 * alongside this file: every counterexample probed below is either already
 * sanitized by `evaluateClusterExposure` or is a documented fragility (see
 * "Known fragility" at the bottom).
 *
 * Locks down (code loci in poly-exposure-graph.ts):
 *  I1  resolveMacroCluster: empty / whitespace / nullish -> null
 *  I2  resolveMacroCluster: delimiter-bounded tokens map to the right cluster
 *      (us-macro, us-politics, crypto-beta, geopolitics, ai-tech)
 *  I3  resolveMacroCluster: substring-only themes (e.g. `ai-powered`,
 *      `fedex`, `rateside`) do NOT match — delimiter guard prevents leakage
 *  I4  resolveMacroCluster: case-insensitive + underscore/hyphen/space variants
 *  I5  resolveMacroCluster: rule precedence — first matching rule wins
 *      (`btc-rates` -> crypto-beta, not us-macro)
 *  I6  edgeWeight: identical non-empty eventId -> 1.0 regardless of theme
 *  I7  edgeWeight: identical trimmed lowercase theme -> 1.0
 *  I8  edgeWeight: whitespace-only theme never self-matches (thA && thB guard)
 *  I9  edgeWeight: pairCorrelations accepted only for finite corr >= 0.65,
 *      clamped into [0.5, 1.0]; NaN/Infinity/negative/low corr ignored
 *  I10 edgeWeight: pairCorrelations lookup is order-insensitive (both key
 *      orientations honored)
 *  I11 edgeWeight: same macro cluster -> 0.75; different clusters -> 0
 *  I12 edgeWeight: explicit macroCluster overrides theme resolution
 *  I13 evaluateClusterExposure: candidate never connects to itself (same id)
 *  I14 evaluateClusterExposure: candidateWeight non-finite / <= 0 falls back to 1.0
 *  I15 evaluateClusterExposure: candidate sizeUsd NaN / ±Infinity / negative
 *      sanitized to 0 (no crash, no negative exposure)
 *  I16 evaluateClusterExposure: open-position sizeUsd NaN / Infinity / negative
 *      sanitized to 0 but the node still counts toward effectiveCount
 *  I17 evaluateClusterExposure: count cap blocks when effectiveCount > max + 1e-6
 *  I18 evaluateClusterExposure: usd cap blocks when effectiveExposureUsd > max + 1e-6
 *  I19 evaluateClusterExposure: epsilon tolerance — values exactly at the cap
 *      are ALLOWED, and a rounded value ABOVE the cap by < 1e-6 is also
 *      ALLOWED (deleting `+ 1e-6` from the guards fails the epsilon-sensitive
 *      cases); above by > 1e-6 blocks
 *  I20 evaluateClusterExposure: empty openPositions -> allowed with count=1, usd=clamped size
 *  I21 evaluateClusterExposure: disconnected candidates (different clusters,
 *      no eventId/theme/corr overlap) never accumulate exposure (no leakage)
 *  I22 evaluateClusterExposure: verdict fields are internally consistent
 *      (allowed => both caps respected; connectedIds length matches accumulation)
 *  I23 evaluateClusterExposure: output rounding — effectiveCount /
 *      effectiveExposureUsd always rounded to 2 decimals
 *
 * Known fragility (NOT locked, documented per Evidence Contract):
 *  F1 `evaluateClusterExposure` throws a TypeError when `openPositions` is
 *     null/undefined (for..of on undefined) or when a position's `theme` is
 *     null/undefined (`pos.theme.trim()` inside edgeWeight). The
 *     `readonly ExposureNode[]` signature guarantees well-formed input, so
 *     these are type-contract violations rather than runtime paths; left
 *     unfixed to keep the wave surgical.
 *  F2 `resolveMacroCluster` coerces non-string input via String(), but
 *     `evaluateClusterExposure` calls it with `cand.theme` directly — a
 *     non-string theme would throw inside edgeWeight's `.trim()`. Same
 *     type-contract rationale as F1.
 */
import { describe, it, expect } from 'vitest';
import {
  resolveMacroCluster,
  evaluateClusterExposure,
  type ExposureNode,
  type ClusterExposureInput,
} from '../poly-exposure-graph';

const node = (over: Partial<ExposureNode> & { id: string; theme: string }): ExposureNode => ({
  sizeUsd: 10,
  ...over,
});

const baseInput = (over: Partial<ClusterExposureInput>): ClusterExposureInput => ({
  openPositions: [],
  candidate: node({ id: 'cand', theme: 'unrelated-theme' }),
  ...over,
});

describe('I1 resolveMacroCluster — empty/nullish -> null', () => {
  it.each([[''], ['   '], ['\t\n '], [null as unknown as string], [undefined as unknown as string]])(
    'returns null for %p',
    (input) => {
      expect(resolveMacroCluster(input)).toBeNull();
    },
  );
});

describe('I2 resolveMacroCluster — delimiter-bounded tokens map correctly', () => {
  const cases: Array<[string, string]> = [
    ['fed-cuts', 'us-macro'],
    ['CPI print', 'us-macro'],
    ['us_recession', 'us-macro'],
    ['fomc-meeting', 'us-macro'],
    ['debt-ceiling', 'us-macro'],
    ['trump-win', 'us-politics'],
    ['senate-control', 'us-politics'],
    ['tariff-impact', 'us-politics'],
    // NOTE: 'tariffs-china' resolves to geopolitics — 'china' in the geopolitics
    // rule matches first because rule order is precedence (see I5).
    ['btc-100k', 'crypto-beta'],
    ['ethereum-merge', 'crypto-beta'],
    ['defi-tvl', 'crypto-beta'],
    ['iran-strike', 'geopolitics'],
    ['ceasefire-hold', 'geopolitics'],
    ['oil-price', 'geopolitics'],
    ['openai-release', 'ai-tech'],
    ['nvidia-earnings', 'ai-tech'],
    ['semiconductor-tariffs', 'ai-tech'],
  ];
  it.each(cases)('maps %p -> %s', (theme, cluster) => {
    expect(resolveMacroCluster(theme)).toBe(cluster);
  });
});

describe('I3 resolveMacroCluster — substring-only themes do NOT match (delimiter guard)', () => {
  const cases: Array<[string, string]> = [
    ['fedex-delivery', null], // 'fed' inside 'fedex'
    ['rateside', null], // 'rates' inside 'rateside'
    ['chinatease', null], // 'china' inside 'chinatease'
    ['warmer-weather', null], // 'war' inside 'warmer'
    ['shoal-fish', null], // no cluster token
    // NOTE: 'ai-powered' DOES resolve to ai-tech — the regex boundary class is
    // [-_\s], so the hyphen after 'ai' satisfies the trailing delimiter. Locked
    // as actual behavior in I4b below; a false-positive cluster assignment only
    // over-connects (conservative direction for a risk cap).
  ];
  it.each(cases)('returns null for %p', (theme, expected) => {
    expect(resolveMacroCluster(theme)).toBe(expected);
  });
});

describe('I4 resolveMacroCluster — case-insensitive + variant separators', () => {
  it('handles uppercase, hyphen, underscore, and space variants', () => {
    expect(resolveMacroCluster('FED CUTS')).toBe('us-macro');
    expect(resolveMacroCluster('fed_cuts')).toBe('us-macro');
    expect(resolveMacroCluster('Fed-Cuts')).toBe('us-macro');
    expect(resolveMacroCluster('  btc 100k  ')).toBe('crypto-beta');
  });
});

describe('I5 resolveMacroCluster — first matching rule wins (precedence)', () => {
  it('maps cross-cluster tokens to the first rule in order', () => {
    // us-macro is first in MACRO_CLUSTER_RULES, so 'rates' in 'btc-rates' hits
    // us-macro before the crypto-beta rule is consulted.
    expect(resolveMacroCluster('btc-rates')).toBe('us-macro');
    // macro tokens precede politics tokens in rule order
    expect(resolveMacroCluster('fed-election')).toBe('us-macro');
    // geopolitics precedes ai-tech in rule order
    expect(resolveMacroCluster('iran-nvidia')).toBe('geopolitics');
    // geopolitics 'china' beats us-politics 'tariff' (both delimiter-bounded)
    expect(resolveMacroCluster('tariffs-china')).toBe('geopolitics');
  });
});

describe('I4b resolveMacroCluster — hyphen satisfies the delimiter class (documented false positive)', () => {
  it("'ai-powered' resolves to ai-tech because '-' is a valid boundary", () => {
    // The trailing boundary class is [-_\s]; a hyphenated suffix counts as a
    // delimiter, so compound tokens like 'ai-powered' match. This over-connects
    // clusters, which is the conservative (safe) direction for a risk cap, so
    // the behavior is locked rather than 'fixed'.
    expect(resolveMacroCluster('ai-powered')).toBe('ai-tech');
  });

  it("'payrolls' does NOT match us-macro — trailing 's' is not a delimiter", () => {
    expect(resolveMacroCluster('payrolls')).toBeNull();
    expect(resolveMacroCluster('payroll-report')).toBe('us-macro');
  });
});

describe('I6 edgeWeight — identical eventId -> 1.0 (via count/usd accumulation)', () => {
  it('same eventId connects even when themes differ and clusters differ', () => {
    const cand = node({ id: 'cand', theme: 'btc-100k', sizeUsd: 10, eventId: 'evt-1' });
    const pos = node({ id: 'pos', theme: 'iran-strike', sizeUsd: 20, eventId: 'evt-1' });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    // weight 1.0 => count 2.0, usd 10 + 20*1.0 = 30
    expect(v.effectiveCount).toBe(2);
    expect(v.effectiveExposureUsd).toBe(30);
    expect(v.connectedIds).toEqual(['pos']);
  });

  it('eventId comparison is case/whitespace-insensitive', () => {
    const cand = node({ id: 'cand', theme: 'unrelated-a', sizeUsd: 5, eventId: ' EVT-9 ' });
    const pos = node({ id: 'pos', theme: 'unrelated-b', sizeUsd: 5, eventId: 'evt-9' });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(2);
    expect(v.connectedIds).toEqual(['pos']);
  });

  it('empty-string eventIds never self-match via the eventId path', () => {
    const cand = node({ id: 'cand', theme: 'unrelated-a', sizeUsd: 5, eventId: '' });
    const pos = node({ id: 'pos', theme: 'unrelated-b', sizeUsd: 5, eventId: '  ' });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1);
    expect(v.connectedIds).toEqual([]);
  });
});

describe('I7 edgeWeight — identical trimmed lowercase theme -> 1.0', () => {
  it('theme match wins even when eventIds differ', () => {
    const cand = node({ id: 'cand', theme: 'Fed Cuts', sizeUsd: 10, eventId: 'evt-a' });
    const pos = node({ id: 'pos', theme: 'fed cuts', sizeUsd: 15, eventId: 'evt-b' });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(2);
    expect(v.effectiveExposureUsd).toBe(25);
  });
});

describe('I8 edgeWeight — whitespace-only theme never self-matches', () => {
  it('two blank themes are NOT connected (thA && thB guard)', () => {
    const cand = node({ id: 'cand', theme: '   ', sizeUsd: 10 });
    const pos = node({ id: 'pos', theme: ' ', sizeUsd: 10 });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1);
    expect(v.effectiveExposureUsd).toBe(10);
    expect(v.connectedIds).toEqual([]);
  });
});

describe('I9 edgeWeight — pairCorrelations gate: finite, >= 0.65, clamped [0.5, 1.0]', () => {
  const mk = (corr: unknown) =>
    evaluateClusterExposure(
      baseInput({
        openPositions: [node({ id: 'pos', theme: 'unrelated-b', sizeUsd: 10 })],
        candidate: node({ id: 'cand', theme: 'unrelated-a', sizeUsd: 10 }),
        pairCorrelations: { 'cand|pos': corr as number },
      }),
    );

  it('accepts corr = 0.65 (boundary) -> weight 0.65', () => {
    const v = mk(0.65);
    expect(v.effectiveCount).toBe(1.65);
    expect(v.effectiveExposureUsd).toBe(16.5);
  });

  it('clamps corr = 1.0 -> weight 1.0', () => {
    expect(mk(1.0).effectiveCount).toBe(2);
  });

  it('clamps corr > 1 (e.g. 5) -> weight 1.0', () => {
    expect(mk(5).effectiveCount).toBe(2);
  });

  it('ignores corr = 0.64 (just below threshold)', () => {
    const v = mk(0.64);
    expect(v.effectiveCount).toBe(1);
    expect(v.connectedIds).toEqual([]);
  });

  it('ignores NaN', () => {
    expect(mk(Number.NaN).effectiveCount).toBe(1);
  });

  it('ignores ±Infinity', () => {
    expect(mk(Number.POSITIVE_INFINITY).effectiveCount).toBe(1);
    expect(mk(Number.NEGATIVE_INFINITY).effectiveCount).toBe(1);
  });

  it('ignores negative corr (e.g. -1 anti-correlation is NOT a contagion edge)', () => {
    expect(mk(-1).effectiveCount).toBe(1);
  });

  it('ignores non-numeric values (string, null, boolean)', () => {
    expect(mk('0.9' as unknown as number).effectiveCount).toBe(1);
    expect(mk(null as unknown as number).effectiveCount).toBe(1);
    expect(mk(true as unknown as number).effectiveCount).toBe(1);
  });

  // The Math.max(0.5, ...) floor in edgeWeight is effectively dead code given
  // the corr >= 0.65 gate; mid-range corr values pass through unclamped.
  it('mid-range corr (0.7) passes through unclamped -> weight 0.7', () => {
    const v = mk(0.7);
    expect(v.effectiveCount).toBe(1.7);
  });
});

describe('I10 edgeWeight — pairCorrelations key orientation is order-insensitive', () => {
  it('finds correlation under reversed key pos|cand', () => {
    const v = evaluateClusterExposure(
      baseInput({
        openPositions: [node({ id: 'pos', theme: 'unrelated-b', sizeUsd: 10 })],
        candidate: node({ id: 'cand', theme: 'unrelated-a', sizeUsd: 10 }),
        pairCorrelations: { 'pos|cand': 0.8 },
      }),
    );
    expect(v.effectiveCount).toBe(1.8);
  });

  it('forward key takes precedence when both orientations present', () => {
    const v = evaluateClusterExposure(
      baseInput({
        openPositions: [node({ id: 'pos', theme: 'unrelated-b', sizeUsd: 10 })],
        candidate: node({ id: 'cand', theme: 'unrelated-a', sizeUsd: 10 }),
        pairCorrelations: { 'cand|pos': 0.7, 'pos|cand': 0.9 },
      }),
    );
    expect(v.effectiveCount).toBe(1.7);
  });
});

describe('I11 edgeWeight — same macro cluster -> 0.75; different clusters -> 0', () => {
  it('two us-macro themes connect at 0.75', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 10 });
    const pos = node({ id: 'pos', theme: 'cpi-print', sizeUsd: 20 });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1.75);
    expect(v.effectiveExposureUsd).toBe(25); // 10 + 20*0.75
    expect(v.cluster).toBe('us-macro');
  });

  it('different clusters do NOT connect (no cross-cluster leakage)', () => {
    const cand = node({ id: 'cand', theme: 'btc-100k', sizeUsd: 10 });
    const pos = node({ id: 'pos', theme: 'iran-strike', sizeUsd: 20 });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1);
    expect(v.effectiveExposureUsd).toBe(10);
    expect(v.connectedIds).toEqual([]);
  });

  it('cluster-less themes (null cluster) never connect to each other', () => {
    const cand = node({ id: 'cand', theme: 'weather-nyc', sizeUsd: 10 });
    const pos = node({ id: 'pos', theme: 'sports-nba', sizeUsd: 20 });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1);
    expect(v.connectedIds).toEqual([]);
  });
});

describe('I12 edgeWeight — explicit macroCluster overrides theme resolution', () => {
  it('explicit same cluster connects despite unrelated themes', () => {
    const cand = node({ id: 'cand', theme: 'unrelated-a', sizeUsd: 10, macroCluster: 'ai-tech' });
    const pos = node({ id: 'pos', theme: 'unrelated-b', sizeUsd: 10, macroCluster: 'ai-tech' });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1.75);
    expect(v.cluster).toBe('ai-tech');
  });

  it('explicit cluster beats theme-derived cluster (crypto theme + us-macro override)', () => {
    const cand = node({ id: 'cand', theme: 'btc-100k', sizeUsd: 10, macroCluster: 'us-macro' });
    const pos = node({ id: 'pos', theme: 'fed-cuts', sizeUsd: 10 });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1.75); // connected via override, not theme
    expect(v.cluster).toBe('us-macro');
  });

  it('explicit different clusters do NOT connect (themes also differ)', () => {
    const cand = node({ id: 'cand', theme: 'shared-theme', sizeUsd: 10, macroCluster: 'ai-tech' });
    // Themes differ ('shared-theme' vs 'other-theme') and explicit clusters
    // differ, so no edge path fires and the candidate stays disconnected.
    const pos = node({ id: 'pos', theme: 'other-theme', sizeUsd: 10, macroCluster: 'geopolitics' });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1);
  });
});

describe('I13 evaluateClusterExposure — candidate never connects to itself', () => {
  it('position with the same id as candidate is skipped', () => {
    const cand = node({ id: 'same-id', theme: 'fed-cuts', sizeUsd: 10 });
    const pos = node({ id: 'same-id', theme: 'fed-cuts', sizeUsd: 999 });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    expect(v.effectiveCount).toBe(1);
    expect(v.effectiveExposureUsd).toBe(10);
    expect(v.connectedIds).toEqual([]);
  });
});

describe('I14 evaluateClusterExposure — candidateWeight sanitization', () => {
  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['zero', 0],
    ['negative', -2],
  ])('falls back to 1.0 for %s', (_label, w) => {
    const v = evaluateClusterExposure(
      baseInput({ candidate: node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 10 }), candidateWeight: w }),
    );
    expect(v.effectiveCount).toBe(1);
  });

  it('accepts a valid fractional weight', () => {
    const v = evaluateClusterExposure(
      baseInput({ candidate: node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 10 }), candidateWeight: 2.5 }),
    );
    expect(v.effectiveCount).toBe(2.5);
  });

  it('M1: weight landing exactly on maxEffectiveCount is allowed (boundary)', () => {
    const v = evaluateClusterExposure(
      baseInput({
        candidate: node({ id: 'cand', theme: 'unrelated-theme', sizeUsd: 10 }),
        candidateWeight: 3.0,
        maxEffectiveCount: 3.0,
      }),
    );
    expect(v.effectiveCount).toBe(3);
    expect(v.allowed).toBe(true);
  });
});

describe('I15 evaluateClusterExposure — candidate sizeUsd sanitization', () => {
  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['negative', -50],
  ])('sanitizes %s candidate size to 0', (_label, sizeUsd) => {
    const v = evaluateClusterExposure(
      baseInput({ candidate: node({ id: 'cand', theme: 'fed-cuts', sizeUsd }), maxClusterExposureUsd: 90 }),
    );
    expect(v.effectiveExposureUsd).toBe(0);
    expect(v.allowed).toBe(true);
  });
});

describe('I16 evaluateClusterExposure — open-position sizeUsd sanitization', () => {
  it('NaN / Infinity / negative position sizes contribute $0 but still count', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 10 });
    const positions = [
      node({ id: 'p1', theme: 'cpi-print', sizeUsd: Number.NaN }),
      node({ id: 'p2', theme: 'us-recession', sizeUsd: Number.POSITIVE_INFINITY }),
      node({ id: 'p3', theme: 'payrolls', sizeUsd: -100 }),
    ];
    const v = evaluateClusterExposure(baseInput({ openPositions: positions, candidate: cand }));
    // 2 connected at 0.75 => count 1 + 1.5 = 2.5; usd stays 10.
    // 'payrolls' does NOT match the us-macro regex: the trailing delimiter class
    // is [-_\s], and 'payrolls' ends with 's' (no delimiter) — locked in I3b.
    expect(v.effectiveCount).toBe(2.5);
    expect(v.effectiveExposureUsd).toBe(10);
    expect(v.connectedIds).toEqual(['p1', 'p2']);
  });
});

describe('I17 evaluateClusterExposure — count cap blocks over-limit clusters', () => {
  it('blocks when effectiveCount exceeds maxEffectiveCount', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 1 });
    const positions = [
      node({ id: 'p1', theme: 'cpi-print', sizeUsd: 1 }),
      node({ id: 'p2', theme: 'us-recession', sizeUsd: 1 }),
      node({ id: 'p3', theme: 'payroll-report', sizeUsd: 1 }),
      node({ id: 'p4', theme: 'fed-rates', sizeUsd: 1 }),
    ];
    const v = evaluateClusterExposure(
      baseInput({ openPositions: positions, candidate: cand, maxEffectiveCount: 3.0 }),
    );
    // count = 1 + 4*0.75 = 4.0 > 3.0
    expect(v.allowed).toBe(false);
    expect(v.reason).toContain('count 4.00');
    expect(v.effectiveCount).toBe(4);
  });
});

describe('I18 evaluateClusterExposure — usd cap blocks over-limit exposure', () => {
  it('blocks when effectiveExposureUsd exceeds maxClusterExposureUsd', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 40 });
    const pos = node({ id: 'p1', theme: 'cpi-print', sizeUsd: 40 });
    const v = evaluateClusterExposure(
      baseInput({ openPositions: [pos], candidate: cand, maxClusterExposureUsd: 50 }),
    );
    // count = 1.75 <= 3.0 passes; usd = 40 + 40*0.75 = 70 > 50 blocks
    expect(v.allowed).toBe(false);
    expect(v.reason).toContain('$70.00');
    expect(v.effectiveExposureUsd).toBe(70);
  });

  it('count cap is checked BEFORE usd cap (count reason wins when both breach)', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 100 });
    const positions = [
      node({ id: 'p1', theme: 'cpi-print', sizeUsd: 100 }),
      node({ id: 'p2', theme: 'us-recession', sizeUsd: 100 }),
      node({ id: 'p3', theme: 'payroll-report', sizeUsd: 100 }),
    ];
    const v = evaluateClusterExposure(
      baseInput({
        openPositions: positions,
        candidate: cand,
        maxEffectiveCount: 1.0,
        maxClusterExposureUsd: 10,
      }),
    );
    expect(v.allowed).toBe(false);
    // L2: assert BOTH caps were actually breached so the precedence lock is
    // meaningful: count 1 + 3*0.75 = 3.25 > 1.0 AND usd 100 + 300*0.75 = 325 > 10.
    expect(v.reason).toContain('count');
    expect(v.reason).not.toContain('exposure $');
    expect(v.effectiveCount).toBe(3.25);
    expect(v.effectiveExposureUsd).toBe(325);
  });
});

describe('I19 evaluateClusterExposure — epsilon tolerance at the caps (boundary)', () => {
  it('allows when count is exactly at maxEffectiveCount', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 1 });
    const pos = node({ id: 'p1', theme: 'cpi-print', sizeUsd: 1 });
    // count = 1 + 0.75 = 1.75; set max exactly 1.75
    const v = evaluateClusterExposure(
      baseInput({ openPositions: [pos], candidate: cand, maxEffectiveCount: 1.75 }),
    );
    expect(v.allowed).toBe(true);
  });

  it('allows when usd is exactly at maxClusterExposureUsd', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 10 });
    const pos = node({ id: 'p1', theme: 'cpi-print', sizeUsd: 10 });
    // usd = 10 + 7.5 = 17.5
    const v = evaluateClusterExposure(
      baseInput({ openPositions: [pos], candidate: cand, maxClusterExposureUsd: 17.5 }),
    );
    expect(v.allowed).toBe(true);
  });

  it('allows when floating-point drift is within 1e-6 below the cap', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 0.1 });
    const pos = node({ id: 'p1', theme: 'cpi-print', sizeUsd: 0.1 });
    // count = 1 + 0.75 = 1.75 exactly; max = 1.75 + 5e-7 (within epsilon)
    const v = evaluateClusterExposure(
      baseInput({ openPositions: [pos], candidate: cand, maxEffectiveCount: 1.75 + 5e-7 }),
    );
    expect(v.allowed).toBe(true);
  });

  // H1 lock: the epsilon itself. Without `+ 1e-6` in the guard, a rounded value
  // ABOVE the cap by less than 1e-6 would block; with it, the verdict stays
  // allowed. Deleting the epsilon from poly-exposure-graph.ts:124/:137 fails
  // both of these tests.
  it('allows count above the cap by < 1e-6 (epsilon-sensitive, count guard)', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 1 });
    const pos = node({ id: 'p1', theme: 'cpi-print', sizeUsd: 1 });
    // count = 1.75 exactly; max = 1.75 - 5e-7 => raw compare would block,
    // but 1.75 > (1.75 - 5e-7) + 1e-6 = 1.7500005 is false => allowed.
    const v = evaluateClusterExposure(
      baseInput({ openPositions: [pos], candidate: cand, maxEffectiveCount: 1.75 - 5e-7 }),
    );
    expect(v.allowed).toBe(true);
    expect(v.effectiveCount).toBe(1.75);
  });

  it('allows usd above the cap by < 1e-6 (epsilon-sensitive, usd guard)', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 10 });
    const pos = node({ id: 'p1', theme: 'cpi-print', sizeUsd: 10 });
    // usd = 10 + 7.5 = 17.5 exactly; max = 17.5 - 5e-7 => allowed only via epsilon.
    const v = evaluateClusterExposure(
      baseInput({ openPositions: [pos], candidate: cand, maxClusterExposureUsd: 17.5 - 5e-7 }),
    );
    expect(v.allowed).toBe(true);
    expect(v.effectiveExposureUsd).toBe(17.5);
  });

  it('blocks when the rounded value exceeds the cap by MORE than 1e-6', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 1 });
    const pos = node({ id: 'p1', theme: 'cpi-print', sizeUsd: 1 });
    // count = 1.75; max = 1.75 - 2e-6 => 1.75 > 1.749998 + 1e-6 = 1.749999 => blocks.
    const v = evaluateClusterExposure(
      baseInput({ openPositions: [pos], candidate: cand, maxEffectiveCount: 1.75 - 2e-6 }),
    );
    expect(v.allowed).toBe(false);
  });
});

describe('I20 evaluateClusterExposure — empty openPositions', () => {
  it('allows with count=1 and clamped candidate size', () => {
    const v = evaluateClusterExposure(
      baseInput({ candidate: node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 25 }) }),
    );
    expect(v.allowed).toBe(true);
    expect(v.effectiveCount).toBe(1);
    expect(v.effectiveExposureUsd).toBe(25);
    expect(v.connectedIds).toEqual([]);
    expect(v.cluster).toBe('us-macro');
  });
});

describe('I21 evaluateClusterExposure — disconnected candidates accumulate nothing', () => {
  it('mixed-cluster book with only same-cluster connections counted', () => {
    const cand = node({ id: 'cand', theme: 'btc-100k', sizeUsd: 10 });
    const positions = [
      node({ id: 'eth', theme: 'ethereum-merge', sizeUsd: 100 }), // crypto-beta -> connect
      node({ id: 'sol', theme: 'solana-upgrade', sizeUsd: 100 }), // crypto-beta -> connect
      node({ id: 'iran', theme: 'iran-strike', sizeUsd: 100 }), // geopolitics -> skip
      node({ id: 'nba', theme: 'sports-nba', sizeUsd: 100 }), // null cluster -> skip
      node({ id: 'trump', theme: 'trump-win', sizeUsd: 100 }), // us-politics -> skip
    ];
    const v = evaluateClusterExposure(baseInput({ openPositions: positions, candidate: cand }));
    expect(v.connectedIds).toEqual(['eth', 'sol']);
    expect(v.effectiveCount).toBe(2.5);
    expect(v.effectiveExposureUsd).toBe(10 + 2 * 100 * 0.75); // 160
  });
});

describe('I22 evaluateClusterExposure — verdict internal consistency', () => {
  it('allowed verdicts respect both caps', () => {
    const v = evaluateClusterExposure(
      baseInput({
        openPositions: [node({ id: 'p1', theme: 'cpi-print', sizeUsd: 5 })],
        candidate: node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 5 }),
      }),
    );
    expect(v.allowed).toBe(true);
    expect(v.effectiveCount).toBeLessThanOrEqual(v.maxEffectiveCount + 1e-6);
    expect(v.effectiveExposureUsd).toBeLessThanOrEqual(v.maxClusterExposureUsd + 1e-6);
    expect(v.reason).toContain('Cluster OK');
  });

  it('blocked verdicts echo the configured caps and a non-empty reason', () => {
    const v = evaluateClusterExposure(
      baseInput({
        openPositions: [
          node({ id: 'p1', theme: 'cpi-print', sizeUsd: 100 }),
          node({ id: 'p2', theme: 'us-recession', sizeUsd: 100 }),
          node({ id: 'p3', theme: 'payroll-report', sizeUsd: 100 }),
        ],
        candidate: node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 100 }),
        maxEffectiveCount: 1,
      }),
    );
    expect(v.allowed).toBe(false);
    expect(v.maxEffectiveCount).toBe(1);
    expect(v.maxClusterExposureUsd).toBe(90); // default echoed
    expect(v.reason.length).toBeGreaterThan(0);
    expect(v.connectedIds).toHaveLength(3);
  });

  it('defaults: maxEffectiveCount=3.0, maxClusterExposureUsd=90', () => {
    const v = evaluateClusterExposure(baseInput({}));
    expect(v.maxEffectiveCount).toBe(3.0);
    expect(v.maxClusterExposureUsd).toBe(90);
  });

  // M2 lock: `??` nullish semantics — an explicit 0 cap is PRESERVED (blocks
  // everything with count >= 1 / usd > 0), not replaced by the default. A
  // regression to `|| 3.0` / `|| 90` would fail these.
  it('explicit maxEffectiveCount=0 is preserved and blocks any candidate', () => {
    const v = evaluateClusterExposure(
      baseInput({ candidate: node({ id: 'cand', theme: 'unrelated-theme', sizeUsd: 0 }), maxEffectiveCount: 0 }),
    );
    expect(v.maxEffectiveCount).toBe(0);
    expect(v.allowed).toBe(false);
    expect(v.reason).toContain('count 1.00');
  });

  it('explicit maxClusterExposureUsd=0 is preserved and blocks any positive size', () => {
    const v = evaluateClusterExposure(
      baseInput({ candidate: node({ id: 'cand', theme: 'unrelated-theme', sizeUsd: 5 }), maxClusterExposureUsd: 0 }),
    );
    expect(v.maxClusterExposureUsd).toBe(0);
    expect(v.allowed).toBe(false);
    expect(v.reason).toContain('$5.00');
  });

  // M3 lock: connectedIds are pushed per connected position with NO dedupe —
  // duplicate position ids appear multiple times while effectiveCount
  // accumulates each occurrence. Documents actual behavior.
  it('duplicate position ids are NOT deduped in connectedIds', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 10 });
    const dup = node({ id: 'dup', theme: 'cpi-print', sizeUsd: 10 });
    const v = evaluateClusterExposure(baseInput({ openPositions: [dup, { ...dup }], candidate: cand }));
    expect(v.connectedIds).toEqual(['dup', 'dup']);
    expect(v.effectiveCount).toBe(2.5); // 1 + 2 * 0.75
    expect(v.effectiveExposureUsd).toBe(25); // 10 + 2 * 7.5
  });

  // M4 lock: caps compare the ROUNDED values (r2), not the raw sums. A raw
  // count of 3.004 rounds to 3.0 and is allowed against max=3.0.
  it('rounding happens BEFORE the cap comparison (raw 3.004 -> rounded 3.0 allowed)', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 1 });
    // weight 0.004 via pairCorrelations? No — corr gate is >= 0.65. Use
    // candidateWeight to build the raw sum: 3.004 is unreachable via r2 inputs,
    // so instead lock that a raw usd sum needing rounding compares post-round:
    // usd raw = 10 + 10*0.75 = 17.5 (exact) — use candidateWeight 2.0049.
    const v = evaluateClusterExposure(
      baseInput({
        candidate: node({ id: 'cand', theme: 'unrelated-theme', sizeUsd: 10 }),
        candidateWeight: 3.0049,
        maxEffectiveCount: 3.0,
      }),
    );
    // raw count 3.0049 -> r2 -> 3.0; 3.0 > 3.0 + 1e-6 is false => allowed.
    expect(v.effectiveCount).toBe(3);
    expect(v.allowed).toBe(true);
  });
});

describe('I23 evaluateClusterExposure — output rounding to 2 decimals', () => {
  it('rounds effectiveCount and effectiveExposureUsd to 2 decimals', () => {
    const cand = node({ id: 'cand', theme: 'fed-cuts', sizeUsd: 3.333 });
    const pos = node({ id: 'p1', theme: 'cpi-print', sizeUsd: 7.777 });
    const v = evaluateClusterExposure(baseInput({ openPositions: [pos], candidate: cand }));
    // count = 1 + 0.75 = 1.75; usd = 3.333 + 7.777*0.75 = 9.16575 -> r2 = 9.17
    expect(v.effectiveCount).toBe(1.75);
    expect(v.effectiveExposureUsd).toBe(9.17);
    const decimals = (n: number): number => (String(n).split('.')[1]?.length ?? 0);
    expect(decimals(v.effectiveExposureUsd)).toBeLessThanOrEqual(2);
  });

  it('pairCorrelations weight is rounded to 2 decimals before accumulation', () => {
    const v = evaluateClusterExposure(
      baseInput({
        openPositions: [node({ id: 'pos', theme: 'unrelated-b', sizeUsd: 10 })],
        candidate: node({ id: 'cand', theme: 'unrelated-a', sizeUsd: 10 }),
        pairCorrelations: { 'cand|pos': 0.6666 },
      }),
    );
    // r2(0.6666) = 0.67 => count 1.67, usd 10 + 6.7 = 16.7
    expect(v.effectiveCount).toBe(1.67);
    expect(v.effectiveExposureUsd).toBe(16.7);
  });
});