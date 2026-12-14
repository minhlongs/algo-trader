/**
 * qwen-batch-runner-gamma.invariant.test.ts — Invariant & Property Tests
 * for the Gamma market-sweep companion (qwen-batch-runner-gamma.ts →
 * parseGammaMarkets + fetchLiquidBinaryMarkets).
 *
 * EVERGREEN-INVARIANT-QWEN-BATCH-RUNNER-GAMMA: hunt implicit invariants &
 * counterexamples. parseGammaMarkets is the PURE gate that decides WHICH raw
 * Gamma API markets become tradeable GammaBinaryMarket candidates for the
 * qwen-poly ledger; fetchLiquidBinaryMarkets is the 3-page network sweep that
 * feeds it. A silent gate flip (inclusive vs exclusive bound), a lost trim,
 * a broken dedupe, or a coercion change silently alters the candidate set —
 * so every boundary, coercion quirk, and degradation path is locked.
 *
 * All expectations were derived from the live implementation source and
 * verified empirically with probe runs BEFORE locking (115 probes across
 * parse-side, boundary-side, and fetch-side behavior).
 *
 * Isolation: parseGammaMarkets is pure (no DB, no network).
 * fetchLiquidBinaryMarkets is exercised with `vi.stubGlobal('fetch', ...)` so
 * every test is offline and deterministic — these tests NEVER touch
 * data/paper-trades.db, the live Gamma API, or frozen OOS fixtures.
 *
 * Locks down (code loci in qwen-batch-runner-gamma.ts):
 *  GI1  parseJsonStringArray coercion contract: real arrays String()-coerced
 *       per element (QUIRK: nested single-element arrays FLATTEN because
 *       String(['Yes']) === 'Yes'), JSON-string path requires an array,
 *       non-string/non-array payloads → null, junk elements → 'null'/
 *       'undefined'/'true' strings that fail the Yes/No check.
 *  GI2  Identity gates: closed === true STRICT (truthy non-booleans kept);
 *       conditionId/question must be non-blank strings, trimmed in output;
 *       outcomes must be EXACTLY ["Yes","No"] in order (case-insensitive,
 *       trimmed) — ["No","Yes"] and ["Yes","Yes"] rejected.
 *  GI3  Price band: parseFloat prefix-parse tolerance ('0.50abc' → 0.5 KEPT,
 *       '0x10' → 0 rejected), inclusive [0.06, 0.94] on BOTH legs, QUIRK no
 *       yes+no≈1 complement check (0.5+0.9=1.4 passes), length must be 2.
 *  GI4  Volume/liquidity: Number(x ?? 0) coercion (strings coerced, true→1,
 *       Infinity/NaN → isFinite-rejected, ''→0), ?? nullish floors (0
 *       override disables floor, NaN override → comparison false → floor
 *       disabled), inclusive default floors 10_000/5_000.
 *  GI5  Spread: finiteOrNull (QUIRK '  ' → 0 NOT null; true→1; []→0; {}→null),
 *       strict > cap (equality kept), QUIRK negative spread kept, QUIRK NaN
 *       maxSpread disables cap, missing/''/null spread → null → kept.
 *  GI6  Expiry window: minEndMs = now + 1h STRICT < (boundary kept), maxEndMs
 *       strict > (45d boundary kept, +1ms rejected), QUIRK maxDaysToExpiry
 *       0/-5/NaN → Infinity unbounded, QUIRK now=NaN disables window,
 *       endDate precedence over endDateIso, QUIRK invalid endDate BLOCKS a
 *       valid endDateIso, no dates → kept with endDateIso null.
 *  GI7  clobTokenIds: exactly 2 → trimmed yes/no; QUIRK real array [null,null]
 *       → String(null)='null' truthy → 'null' KEPT as token id; blank → null;
 *       malformed/length≠2 → both null but market kept.
 *  GI8  Output shape & purity: EXACTLY 16 keys fixed insertion order,
 *       description NOT trimmed/collapsed, frozen input no-throw, output
 *       mutable, byte-identical across calls, input order preserved, runtime
 *       boundaries (null/undefined raw → TypeError, 'abc' → [], null element
 *       → TypeError).
 *  GI9  Fetch request contract: EXACTLY 3 calls, exact Gamma URL + offsets
 *       0/100/200, User-Agent 'algo-trader/3.1', AbortSignal.timeout, opts
 *       passthrough to parseGammaMarkets.
 *  GI10 Merge & dedupe: first-wins by TRIMMED conditionId across pages in
 *       offset order (first-occurrence object kept), intra-page dedupe,
 *       non-string/blank cid skipped in merge, filters applied post-merge.
 *  GI11 Degradation: non-ok → [], non-array body → [], one page throwing →
 *       others survive (Promise.allSettled), all throwing → [].
 *  GI12 Export contract: module exports EXACTLY {parseGammaMarkets,
 *       fetchLiquidBinaryMarkets} — no default; barrel qwen-batch-runner
 *       re-exports REFERENCE-IDENTICAL.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  parseGammaMarkets,
  fetchLiquidBinaryMarkets,
} from '../qwen-batch-runner-gamma';
import * as gammaModule from '../qwen-batch-runner-gamma';
import * as barrel from '../qwen-batch-runner';

const NOW = 1_700_000_000_000; // fixed clock for determinism
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Build a raw Gamma API market object that passes all default filters. */
function makeGammaRawMarket(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    closed: false,
    conditionId: 'cid-0001',
    question: 'Will X happen by Friday?',
    description: 'Resolves YES if X happens.',
    outcomes: '["Yes", "No"]',
    outcomePrices: '["0.50", "0.50"]',
    volume24hr: 50_000,
    liquidity: 20_000,
    spread: 0.02,
    endDate: new Date(NOW + 10 * DAY_MS).toISOString(),
    clobTokenIds: '["token-yes", "token-no"]',
    bestBid: 0.49,
    bestAsk: 0.51,
    oneHourPriceChange: 0.01,
    oneDayPriceChange: -0.02,
    oneWeekPriceChange: 0.05,
    ...overrides,
  };
}

/** Cast hostile runtime values into the declared parameter type. */
const asRawArray = (x: unknown): Array<Record<string, unknown>> =>
  x as unknown as Array<Record<string, unknown>>;

afterEach(() => {
  vi.unstubAllGlobals();
});

// ─── GI1: parseJsonStringArray coercion contract ────────────────────────────

describe('GI1: parseJsonStringArray coercion contract', () => {
  it('GI1a: real arrays are String()-coerced per element (outcomes, prices, tokens)', () => {
    // outcomes as real array with padding/case → trim+lower applied downstream
    expect(
      parseGammaMarkets([makeGammaRawMarket({ outcomes: [' yes ', 'NO'] })], { now: NOW }),
    ).toHaveLength(1);
    // prices as real number array → String(0.5) === '0.5' → parseFloat OK
    expect(
      parseGammaMarkets([makeGammaRawMarket({ outcomePrices: [0.5, 0.5] })], { now: NOW }),
    ).toHaveLength(1);
    // tokens as real array
    const out = parseGammaMarkets(
      [makeGammaRawMarket({ clobTokenIds: ['ty2', 'tn2'] })],
      { now: NOW },
    );
    expect(out[0]?.yesTokenId).toBe('ty2');
    expect(out[0]?.noTokenId).toBe('tn2');
  });

  it('GI1b: QUIRK — nested single-element arrays FLATTEN via String() and PASS the Yes/No gate', () => {
    // String(['Yes']) === 'Yes' (Array.prototype.toString joins with ',')
    const out = parseGammaMarkets(
      [makeGammaRawMarket({ outcomes: '[["Yes"], ["No"]]' })],
      { now: NOW },
    );
    expect(out).toHaveLength(1);
    // multi-element nesting does NOT flatten to a match ('Yes,X' !== 'yes')
    expect(
      parseGammaMarkets([makeGammaRawMarket({ outcomes: '[["Yes","X"], ["No"]]' })], { now: NOW }),
    ).toEqual([]);
  });

  it('GI1c: junk array elements coerce to "null"/"undefined"/"true" strings and fail the gate', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: [null, undefined] })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: [true, false] })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: [1, 2] })], { now: NOW })).toEqual([]);
  });

  it('GI1d: JSON-string path requires a top-level ARRAY; non-array JSON payloads are rejected', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '{"a":1}' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: 'true' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '42' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '"str"' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: 'null' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: 'not-json' })], { now: NOW })).toEqual([]);
  });

  it('GI1e: non-string/non-array payloads (null/undefined/numbers/booleans/objects) are rejected', () => {
    for (const bad of [null, undefined, 42, true, {}, ['Yes']]) {
      expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: bad })], { now: NOW })).toEqual([]);
      expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: bad })], { now: NOW })).toEqual([]);
    }
  });
});

// ─── GI2: identity gates ─────────────────────────────────────────────────────

describe('GI2: identity gates (closed / conditionId / question / outcomes order)', () => {
  it('GI2a: closed === true is STRICT — truthy non-booleans are kept', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ closed: true })], { now: NOW })).toEqual([]);
    for (const notClosed of ['true', 1, {}, null, undefined]) {
      expect(parseGammaMarkets([makeGammaRawMarket({ closed: notClosed })], { now: NOW })).toHaveLength(1);
    }
  });

  it('GI2b: conditionId & question must be non-blank strings; trimmed in output', () => {
    // non-string → '' → rejected
    expect(parseGammaMarkets([makeGammaRawMarket({ conditionId: 42 })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ question: undefined })], { now: NOW })).toEqual([]);
    // blank/whitespace → rejected
    expect(parseGammaMarkets([makeGammaRawMarket({ conditionId: '   ' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ question: '' })], { now: NOW })).toEqual([]);
    // trimmed in output (unicode-safe)
    const out = parseGammaMarkets(
      [makeGammaRawMarket({ conditionId: ' cid-ü ', question: '  Will X happen?  ' })],
      { now: NOW },
    );
    expect(out[0]?.conditionId).toBe('cid-ü');
    expect(out[0]?.question).toBe('Will X happen?');
  });

  it('GI2c: outcomes must be EXACTLY ["Yes","No"] in order — case/whitespace-insensitive', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '["No", "Yes"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '["Yes", "Yes"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '["Yes", "No", "Maybe"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '["Yes"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '["YES", "no"]' })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomes: '[" yes ", "NO "]' })], { now: NOW })).toHaveLength(1);
  });
});

// ─── GI3: price band & parseFloat coercion ──────────────────────────────────

describe('GI3: price band & parseFloat coercion', () => {
  it('GI3a: inclusive [0.06, 0.94] band enforced on BOTH legs', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.06", "0.94"]' })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.94", "0.06"]' })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.05", "0.50"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.50", "0.95"]' })], { now: NOW })).toEqual([]);
    // just-outside bounds on either leg
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.059", "0.50"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.50", "0.9401"]' })], { now: NOW })).toEqual([]);
  });

  it('GI3b: parseFloat prefix-parse tolerance — leading-numeric strings KEPT, junk rejected', () => {
    // parseFloat stops at first non-numeric char: '0.50abc' → 0.5, '0.94xyz' → 0.94
    expect(
      parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.50abc", "0.94xyz"]' })], { now: NOW }),
    ).toHaveLength(1);
    // surrounding whitespace is trimmed by parseFloat
    expect(
      parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '[" 0.50 ", " 0.50 "]' })], { now: NOW }),
    ).toHaveLength(1);
    // '0x10' → 0 (hex prefix stops at 'x') → below band → rejected
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0x10", "0.50"]' })], { now: NOW })).toEqual([]);
    // non-finite / NaN / negative → rejected
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["Infinity", "0.50"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["", "0.50"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["-0.5", "0.50"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["abc", "0.50"]' })], { now: NOW })).toEqual([]);
  });

  it('GI3c: QUIRK — NO yes+no complement check (0.50 + 0.90 = 1.40 passes)', () => {
    const out = parseGammaMarkets(
      [makeGammaRawMarket({ outcomePrices: '["0.50", "0.90"]' })],
      { now: NOW },
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.yesPrice).toBe(0.5);
    expect(out[0]?.noPrice).toBe(0.9);
  });

  it('GI3d: outcomePrices must have EXACTLY 2 elements', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.50"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ outcomePrices: '["0.50", "0.50", "0.50"]' })], { now: NOW })).toEqual([]);
  });
});

// ─── GI4: volume/liquidity numeric coercion ──────────────────────────────────

describe('GI4: volume/liquidity numeric coercion & floors', () => {
  it('GI4a: default floors 10_000 / 5_000 are INCLUSIVE', () => {
    expect(
      parseGammaMarkets([makeGammaRawMarket({ volume24hr: 10_000, liquidity: 5_000 })], { now: NOW }),
    ).toHaveLength(1);
    expect(parseGammaMarkets([makeGammaRawMarket({ volume24hr: 9_999 })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ liquidity: 4_999 })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ volume24hr: 0 })], { now: NOW })).toEqual([]);
  });

  it('GI4b: Number() coercion — strings coerced, true→1, Infinity/NaN rejected by isFinite guard', () => {
    // numeric strings coerce to numbers in output
    const strOut = parseGammaMarkets(
      [makeGammaRawMarket({ volume24hr: '50000', liquidity: '20000' })],
      { now: NOW },
    );
    expect(strOut[0]?.volume24hr).toBe(50_000);
    expect(strOut[0]?.liquidity).toBe(20_000);
    // true → Number(true) = 1 → below default floor → rejected
    expect(parseGammaMarkets([makeGammaRawMarket({ volume24hr: true })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ liquidity: true })], { now: NOW })).toEqual([]);
    // Infinity / NaN / 'abc' → !Number.isFinite → rejected (even though Infinity ≥ floor)
    expect(parseGammaMarkets([makeGammaRawMarket({ volume24hr: Infinity })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ liquidity: Infinity })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ volume24hr: 'abc' })], { now: NOW })).toEqual([]);
    // '' → Number('') = 0 → below default floor → rejected ('' is NOT nullish, ?? never fires)
    expect(parseGammaMarkets([makeGammaRawMarket({ volume24hr: '' })], { now: NOW })).toEqual([]);
  });

  it('GI4c: ?? nullish fallthrough — null/undefined → 0; floor 0 accepts volume 0', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ volume24hr: null })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeGammaRawMarket({ liquidity: undefined })], { now: NOW })).toEqual([]);
    // minVolume24h: 0 → 0 < 0 is false → volume-0 market KEPT
    expect(
      parseGammaMarkets([makeGammaRawMarket({ volume24hr: null, liquidity: null })], {
        now: NOW,
        minVolume24h: 0,
        minLiquidity: 0,
      }),
    ).toHaveLength(1);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ volume24hr: 0, liquidity: 0 })], {
        now: NOW,
        minVolume24h: 0,
        minLiquidity: 0,
      }),
    ).toHaveLength(1);
  });

  it('GI4d: QUIRK — NaN floor disables the filter (x < NaN is always false)', () => {
    // volume 1 with NaN minVolume24h → 1 < NaN is false → isFinite passes → KEPT
    expect(
      parseGammaMarkets([makeGammaRawMarket({ volume24hr: 1 })], { now: NOW, minVolume24h: NaN }),
    ).toHaveLength(1);
  });

  it('GI4e: custom overrides honored (inclusive)', () => {
    expect(
      parseGammaMarkets([makeGammaRawMarket({ volume24hr: 100, liquidity: 100 })], {
        now: NOW,
        minVolume24h: 100,
        minLiquidity: 100,
      }),
    ).toHaveLength(1);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ volume24hr: 50 })], {
        now: NOW,
        minVolume24h: 100,
        minLiquidity: 100,
      }),
    ).toEqual([]);
  });
});

// ─── GI5: spread cap & finiteOrNull coercion ─────────────────────────────────

describe('GI5: spread cap & finiteOrNull coercion', () => {
  it('GI5a: strict > cap — equality KEPT, above rejected (default & custom caps)', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ spread: 0.04 })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeGammaRawMarket({ spread: 0.041 })], { now: NOW })).toEqual([]);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ spread: 0.04 })], { now: NOW, maxSpread: 0.04 }),
    ).toHaveLength(1);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ spread: 0.02 })], { now: NOW, maxSpread: 0.01 }),
    ).toEqual([]);
  });

  it('GI5b: missing / empty / null spread → null → market KEPT', () => {
    for (const missing of [undefined, null, '']) {
      const out = parseGammaMarkets([makeGammaRawMarket({ spread: missing })], { now: NOW });
      expect(out).toHaveLength(1);
      expect(out[0]?.spread).toBeNull();
    }
  });

  it('GI5c: finiteOrNull coercion — QUIRK whitespace string → 0 (NOT null); true→1; []→0; {}→null', () => {
    const spreadOf = (v: unknown): number | null | undefined =>
      parseGammaMarkets([makeGammaRawMarket({ spread: v })], { now: NOW })[0]?.spread;
    // numeric string coerces
    expect(spreadOf('0.02')).toBe(0.02);
    // QUIRK: '  ' → Number('  ') = 0 → finite → 0 KEPT (only '' is null-mapped)
    expect(spreadOf('  ')).toBe(0);
    // true → 1 → above default cap → market rejected entirely
    expect(spreadOf(true)).toBeUndefined();
    // false → 0, [] → 0 → kept as 0
    expect(spreadOf(false)).toBe(0);
    expect(spreadOf([])).toBe(0);
    // {} → NaN → null → kept
    expect(spreadOf({})).toBeNull();
    // QUIRK: negative spread is KEPT (no lower bound on spread)
    expect(spreadOf(-0.01)).toBe(-0.01);
  });

  it('GI5d: QUIRK — NaN maxSpread disables the cap (spread 0.5 passes)', () => {
    expect(
      parseGammaMarkets([makeGammaRawMarket({ spread: 0.5 })], { now: NOW, maxSpread: NaN }),
    ).toHaveLength(1);
  });
});

// ─── GI6: expiry window ──────────────────────────────────────────────────────

describe('GI6: expiry window (1h minimum horizon, maxDaysToExpiry cap)', () => {
  it('GI6a: minEndMs = now + 1h with STRICT < — boundary KEPT, 1ms below rejected', () => {
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: new Date(NOW + HOUR_MS - 1).toISOString() })], { now: NOW }),
    ).toEqual([]);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: new Date(NOW + HOUR_MS).toISOString() })], { now: NOW }),
    ).toHaveLength(1);
    // endDate === now is below the 1h floor
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: new Date(NOW).toISOString() })], { now: NOW }),
    ).toEqual([]);
  });

  it('GI6b: maxEndMs strict > — 45d boundary KEPT, +1ms and 46d rejected', () => {
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: new Date(NOW + 45 * DAY_MS).toISOString() })], { now: NOW }),
    ).toHaveLength(1);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: new Date(NOW + 45 * DAY_MS + 1).toISOString() })], { now: NOW }),
    ).toEqual([]);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: new Date(NOW + 46 * DAY_MS).toISOString() })], { now: NOW }),
    ).toEqual([]);
  });

  it('GI6c: QUIRK — maxDaysToExpiry 0 / -5 / NaN all → Infinity (unbounded)', () => {
    const far = new Date(NOW + 400 * DAY_MS).toISOString();
    for (const maxDays of [0, -5, NaN]) {
      expect(
        parseGammaMarkets([makeGammaRawMarket({ endDate: far })], { now: NOW, maxDaysToExpiry: maxDays }),
      ).toHaveLength(1);
    }
    // sanity: default 45 rejects the same far date
    expect(parseGammaMarkets([makeGammaRawMarket({ endDate: far })], { now: NOW })).toEqual([]);
  });

  it('GI6d: QUIRK — now=NaN disables the whole window (past endDate passes)', () => {
    // minEndMs/maxEndMs are NaN → both comparisons false → no date filtering
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: new Date(NOW - 999 * DAY_MS).toISOString() })], { now: NaN }),
    ).toHaveLength(1);
  });

  it('GI6e: endDate precedence over endDateIso; invalid endDate BLOCKS a valid endDateIso', () => {
    const iso7 = new Date(NOW + 7 * DAY_MS).toISOString();
    const iso8 = new Date(NOW + 8 * DAY_MS).toISOString();
    // both present → endDate wins
    const both = parseGammaMarkets(
      [makeGammaRawMarket({ endDate: iso7, endDateIso: iso8 })],
      { now: NOW },
    );
    expect(both[0]?.endDateIso).toBe(iso7);
    // QUIRK: invalid endDate string blocks the valid endDateIso fallback
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: 'not-a-date', endDateIso: iso8 })], { now: NOW }),
    ).toEqual([]);
    // blank / missing / non-string endDate → endDateIso fallback
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: '   ', endDateIso: iso8 })], { now: NOW })[0]?.endDateIso,
    ).toBe(iso8);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: '', endDateIso: iso8 })], { now: NOW })[0]?.endDateIso,
    ).toBe(iso8);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: 12345, endDateIso: iso8 })], { now: NOW })[0]?.endDateIso,
    ).toBe(iso8);
    // non-string endDateIso with no endDate → null, market kept
    const noDates = parseGammaMarkets(
      [makeGammaRawMarket({ endDate: undefined, endDateIso: 999 })],
      { now: NOW },
    );
    expect(noDates).toHaveLength(1);
    expect(noDates[0]?.endDateIso).toBeNull();
    // both blank → kept with endDateIso null
    const bothBlank = parseGammaMarkets(
      [makeGammaRawMarket({ endDate: '   ', endDateIso: '  ' })],
      { now: NOW },
    );
    expect(bothBlank).toHaveLength(1);
    expect(bothBlank[0]?.endDateIso).toBeNull();
  });

  it('GI6f: unparseable dates rejected on BOTH fields; output endDateIso is the trimmed source string', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ endDate: 'not-a-date' })], { now: NOW })).toEqual([]);
    expect(
      parseGammaMarkets([makeGammaRawMarket({ endDate: undefined, endDateIso: 'not-a-date' })], { now: NOW }),
    ).toEqual([]);
    // trimmed endStr lands in output
    const iso = new Date(NOW + 5 * DAY_MS).toISOString();
    const out = parseGammaMarkets([makeGammaRawMarket({ endDate: `  ${iso}  ` })], { now: NOW });
    expect(out[0]?.endDateIso).toBe(iso);
  });
});

// ─── GI7: clobTokenIds mapping ───────────────────────────────────────────────

describe('GI7: clobTokenIds mapping', () => {
  it('GI7a: exactly 2 ids → trimmed yes/no; length≠2 or malformed → both null, market KEPT', () => {
    const padded = parseGammaMarkets(
      [makeGammaRawMarket({ clobTokenIds: '[" tok-y ", " tok-n "]' })],
      { now: NOW },
    );
    expect(padded[0]?.yesTokenId).toBe('tok-y');
    expect(padded[0]?.noTokenId).toBe('tok-n');
    // 1 id / 3 ids → both null
    for (const bad of ['["only-one"]', '["a","b","c"]']) {
      const out = parseGammaMarkets([makeGammaRawMarket({ clobTokenIds: bad })], { now: NOW });
      expect(out).toHaveLength(1); // market itself survives
      expect(out[0]?.yesTokenId).toBeNull();
      expect(out[0]?.noTokenId).toBeNull();
    }
    // malformed JSON / non-array payload → both null, market kept
    for (const bad of ['not-json', undefined, 42]) {
      const out = parseGammaMarkets([makeGammaRawMarket({ clobTokenIds: bad })], { now: NOW });
      expect(out).toHaveLength(1);
      expect(out[0]?.yesTokenId).toBeNull();
      expect(out[0]?.noTokenId).toBeNull();
    }
  });

  it('GI7b: QUIRK — real array [null, null] String()-coerces to "null" which is TRUTHY → kept as token id', () => {
    const out = parseGammaMarkets(
      [makeGammaRawMarket({ clobTokenIds: [null, null] })],
      { now: NOW },
    );
    expect(out[0]?.yesTokenId).toBe('null');
    expect(out[0]?.noTokenId).toBe('null');
  });

  it('GI7c: whitespace-only ids trim to "" → `|| null` maps them to null', () => {
    const out = parseGammaMarkets(
      [makeGammaRawMarket({ clobTokenIds: '["  ", "  "]' })],
      { now: NOW },
    );
    expect(out[0]?.yesTokenId).toBeNull();
    expect(out[0]?.noTokenId).toBeNull();
    // one blank one good → blank leg null, good leg kept
    const mixed = parseGammaMarkets(
      [makeGammaRawMarket({ clobTokenIds: '["tok-y", "  "]' })],
      { now: NOW },
    );
    expect(mixed[0]?.yesTokenId).toBe('tok-y');
    expect(mixed[0]?.noTokenId).toBeNull();
  });
});

// ─── GI8: output shape & purity ──────────────────────────────────────────────

describe('GI8: output shape & purity', () => {
  const EXPECTED_KEYS = [
    'conditionId',
    'question',
    'description',
    'yesPrice',
    'noPrice',
    'volume24hr',
    'liquidity',
    'endDateIso',
    'bestBid',
    'bestAsk',
    'spread',
    'oneHourPriceChange',
    'oneDayPriceChange',
    'oneWeekPriceChange',
    'yesTokenId',
    'noTokenId',
  ];

  it('GI8a: output has EXACTLY 16 keys in fixed insertion order', () => {
    const out = parseGammaMarkets([makeGammaRawMarket()], { now: NOW });
    expect(Object.keys(out[0] ?? {})).toEqual(EXPECTED_KEYS);
    // 'headlines' is an optional GammaBinaryMarket field the gamma parser NEVER sets
    expect(out[0]?.headlines).toBeUndefined();
    expect('headlines' in (out[0] ?? {})).toBe(false);
  });

  it('GI8b: description — non-string → ""; string preserved VERBATIM (no trim, no collapse)', () => {
    expect(parseGammaMarkets([makeGammaRawMarket({ description: 42 })], { now: NOW })[0]?.description).toBe('');
    expect(parseGammaMarkets([makeGammaRawMarket({ description: undefined })], { now: NOW })[0]?.description).toBe('');
    expect(parseGammaMarkets([makeGammaRawMarket({ description: null })], { now: NOW })[0]?.description).toBe('');
    // verbatim: padding, newlines, double spaces, unicode all preserved
    const verbatim = '  Multi\nline  desc ü  ';
    expect(parseGammaMarkets([makeGammaRawMarket({ description: verbatim })], { now: NOW })[0]?.description).toBe(verbatim);
  });

  it('GI8c: purity — frozen input array, frozen market objects, frozen opts → no throw, correct parse', () => {
    const frozenMarket = Object.freeze(makeGammaRawMarket());
    const frozenArray = Object.freeze([frozenMarket]);
    const frozenOpts = Object.freeze({ now: NOW });
    const out = parseGammaMarkets(frozenArray, frozenOpts);
    expect(out).toHaveLength(1);
    expect(out[0]?.conditionId).toBe('cid-0001');
    // input objects untouched
    expect(frozenMarket['conditionId']).toBe('cid-0001');
  });

  it('GI8d: output is NOT frozen (mutable) and two identical calls are byte-identical', () => {
    const out = parseGammaMarkets([makeGammaRawMarket()], { now: NOW });
    expect(() => {
      (out[0] as { conditionId: string }).conditionId = 'mutated';
    }).not.toThrow();
    expect(out[0]?.conditionId).toBe('mutated');
    // determinism: same input → same JSON (no clock/random leakage when now is fixed)
    const a = JSON.stringify(parseGammaMarkets([makeGammaRawMarket()], { now: NOW }));
    const b = JSON.stringify(parseGammaMarkets([makeGammaRawMarket()], { now: NOW }));
    expect(a).toBe(b);
  });

  it('GI8e: empty raw → []; input ORDER is preserved in output', () => {
    expect(parseGammaMarkets([], { now: NOW })).toEqual([]);
    const out = parseGammaMarkets(
      [
        makeGammaRawMarket({ conditionId: 'z-1' }),
        makeGammaRawMarket({ conditionId: 'a-2' }),
        makeGammaRawMarket({ conditionId: 'm-3' }),
      ],
      { now: NOW },
    );
    expect(out.map((m) => m.conditionId)).toEqual(['z-1', 'a-2', 'm-3']);
  });

  it('GI8f: runtime boundaries — null/undefined raw THROW TypeError; string raw → []; null element THROWs', () => {
    expect(() => parseGammaMarkets(asRawArray(null), { now: NOW })).toThrow(TypeError);
    expect(() => parseGammaMarkets(asRawArray(null), { now: NOW })).toThrow(/not iterable/);
    expect(() => parseGammaMarkets(asRawArray(undefined), { now: NOW })).toThrow(/not iterable/);
    // QUIRK: a string is iterable — it yields CHARACTERS, every one skipped → []
    expect(parseGammaMarkets(asRawArray('abc'), { now: NOW })).toEqual([]);
    // QUIRK: null element in the array → unguarded property access THROWs
    expect(() => parseGammaMarkets(asRawArray([null]), { now: NOW })).toThrow(TypeError);
    expect(() => parseGammaMarkets(asRawArray([null]), { now: NOW })).toThrow(/Cannot read properties of null/);
  });
});

// ─── GI9–GI11: fetchLiquidBinaryMarkets (stubbed fetch, offline) ─────────────

describe('GI9-GI11: fetchLiquidBinaryMarkets request contract, merge & degradation', () => {
  function jsonResponse(body: unknown, ok = true): Response {
    return { ok, json: async () => body } as Response;
  }

  // ── GI9: request contract ──

  it('GI9a: EXACTLY 3 fetch calls — exact Gamma URL with offsets 0/100/200, User-Agent header, AbortSignal timeout', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    await fetchLiquidBinaryMarkets({ now: NOW });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual([
      'https://gamma-api.polymarket.com/markets?closed=false&active=true&order=volume24hr&ascending=false&limit=100&offset=0',
      'https://gamma-api.polymarket.com/markets?closed=false&active=true&order=volume24hr&ascending=false&limit=100&offset=100',
      'https://gamma-api.polymarket.com/markets?closed=false&active=true&order=volume24hr&ascending=false&limit=100&offset=200',
    ]);
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.headers).toEqual({ 'User-Agent': 'algo-trader/3.1' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('GI9b: opts pass through to parseGammaMarkets (minVolume24h override)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse([makeGammaRawMarket({ conditionId: 'cid-V', volume24hr: 500 })])),
    );
    // default floor 10k rejects volume 500
    expect(await fetchLiquidBinaryMarkets({ now: NOW })).toEqual([]);
    // override floor 100 accepts it
    expect(await fetchLiquidBinaryMarkets({ now: NOW, minVolume24h: 100 })).toHaveLength(1);
  });

  // ── GI10: merge & dedupe ──

  it('GI10a: dedupe is FIRST-WINS by TRIMMED conditionId across pages in offset order — first-occurrence object kept', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('offset=0')) {
          return jsonResponse([makeGammaRawMarket({ conditionId: '  cid-A  ', question: 'FROM-PAGE-0' })]);
        }
        if (url.includes('offset=100')) {
          return jsonResponse([
            makeGammaRawMarket({ conditionId: 'cid-A', question: 'FROM-PAGE-1' }),
            makeGammaRawMarket({ conditionId: 'cid-B', question: 'CID-B-Q' }),
          ]);
        }
        return jsonResponse([]);
      }),
    );
    const out = await fetchLiquidBinaryMarkets({ now: NOW });
    // page-0 '  cid-A  ' wins over page-1 'cid-A' (trim-equal); cid-B appended after
    expect(out.map((m) => [m.conditionId, m.question])).toEqual([
      ['cid-A', 'FROM-PAGE-0'],
      ['cid-B', 'CID-B-Q'],
    ]);
  });

  it('GI10b: intra-page duplicate conditionIds dedupe (first kept)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse([
          makeGammaRawMarket({ conditionId: 'dup', question: 'FIRST' }),
          makeGammaRawMarket({ conditionId: 'dup', question: 'SECOND' }),
        ]),
      ),
    );
    const out = await fetchLiquidBinaryMarkets({ now: NOW });
    expect(out.map((m) => m.question)).toEqual(['FIRST']);
  });

  it('GI10c: non-string and blank conditionId items are SKIPPED during merge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse([
          makeGammaRawMarket({ conditionId: 42 }),
          makeGammaRawMarket({ conditionId: null }),
          makeGammaRawMarket({ conditionId: undefined }),
          makeGammaRawMarket({ conditionId: '   ' }),
          makeGammaRawMarket({ conditionId: 'cid-kept' }),
        ]),
      ),
    );
    const out = await fetchLiquidBinaryMarkets({ now: NOW });
    expect(out.map((m) => m.conditionId)).toEqual(['cid-kept']);
  });

  it('GI10d: merged items still pass through the full parseGammaMarkets filter (post-merge filtering)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse([
          makeGammaRawMarket({ conditionId: 'good-1' }),
          makeGammaRawMarket({ conditionId: 'thin-1', volume24hr: 10 }),
          makeGammaRawMarket({ conditionId: 'wide-1', spread: 0.5 }),
          makeGammaRawMarket({ conditionId: 'nonbinary-1', outcomes: '["Yes", "No", "Draw"]' }),
          makeGammaRawMarket({ conditionId: 'good-2' }),
        ]),
      ),
    );
    const out = await fetchLiquidBinaryMarkets({ now: NOW });
    expect(out.map((m) => m.conditionId)).toEqual(['good-1', 'good-2']);
  });

  // ── GI11: degradation paths ──

  it('GI11a: non-ok HTTP responses degrade to empty pages → []', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse([makeGammaRawMarket()], false)),
    );
    expect(await fetchLiquidBinaryMarkets({ now: NOW })).toEqual([]);
  });

  it('GI11b: non-array JSON bodies degrade to empty pages → []', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'rate limited' })));
    expect(await fetchLiquidBinaryMarkets({ now: NOW })).toEqual([]);
  });

  it('GI11c: ONE page throwing (fetch reject OR json reject) is skipped — other pages survive (Promise.allSettled)', async () => {
    // fetch itself throws for offset=100; offsets 0 and 200 survive with DISTINCT cids
    // (distinct cids prove BOTH survivors merged — same cid would be deduped and mask survival)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('offset=100')) throw new Error('page-down');
        if (url.includes('offset=0')) {
          return jsonResponse([makeGammaRawMarket({ conditionId: 'cid-X' })]);
        }
        return jsonResponse([makeGammaRawMarket({ conditionId: 'cid-Z' })]);
      }),
    );
    expect((await fetchLiquidBinaryMarkets({ now: NOW })).map((m) => m.conditionId)).toEqual([
      'cid-X',
      'cid-Z',
    ]);
    // json() throws for offset=200; offsets 0 and 100 survive with distinct cids
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('offset=200')) {
          return { ok: true, json: async () => { throw new Error('bad-json'); } } as Response;
        }
        if (url.includes('offset=0')) {
          return jsonResponse([makeGammaRawMarket({ conditionId: 'cid-Y' })]);
        }
        return jsonResponse([makeGammaRawMarket({ conditionId: 'cid-W' })]);
      }),
    );
    expect((await fetchLiquidBinaryMarkets({ now: NOW })).map((m) => m.conditionId)).toEqual([
      'cid-Y',
      'cid-W',
    ]);
  });

  it('GI11d: ALL pages throwing degrades to [] (outer allSettled never rejects)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('all-down'); }));
    expect(await fetchLiquidBinaryMarkets({ now: NOW })).toEqual([]);
  });
});

// ─── GI12: export contract ───────────────────────────────────────────────────

describe('GI12: export contract', () => {
  it('GI12: module exports EXACTLY {parseGammaMarkets, fetchLiquidBinaryMarkets} (no default); barrel re-exports are REFERENCE-IDENTICAL', () => {
    // sorted: locks the exact export SET (order-independent across module systems)
    expect(Object.keys(gammaModule).sort()).toEqual([
      'fetchLiquidBinaryMarkets',
      'parseGammaMarkets',
    ]);
    expect((gammaModule as Record<string, unknown>)['default']).toBeUndefined();
    expect(barrel.parseGammaMarkets).toBe(gammaModule.parseGammaMarkets);
    expect(barrel.fetchLiquidBinaryMarkets).toBe(gammaModule.fetchLiquidBinaryMarkets);
  });
});
