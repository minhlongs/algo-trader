/**
 * poly-western-alpha-parse.invariant.test.ts — Invariant & Property Tests for
 * the Gamma market parser + question-stem extractors (poly-western-alpha-parse.ts
 * → parseBinaryMarket / extractUpwardThreshold / extractCalendarStem).
 *
 * EVERGREEN-INVARIANT-POLY-WESTERN-ALPHA-PARSE: hunt implicit invariants &
 * counterexamples. Every Western alpha engine (negrisk, monotonicity, endgame)
 * funnels raw Gamma rows through parseBinaryMarket, and the monotonicity
 * engine's strike/calendar grouping keys come from the two stem extractors —
 * so a silent gate change here silently changes which markets trade.
 *
 * All expectations below were empirically verified against the live
 * implementation (probe ground-truth capture, 2026-12-14) BEFORE being locked —
 * every probe isolates exactly one behavior.
 *
 * Locks down (code loci in poly-western-alpha-parse.ts):
 *  PA1  Market gates: !active (incl. undefined) / closed=true / falsy
 *       conditionId -> null. QUIRK: closed=undefined PASSES (!undefined ===
 *       false); conditionId='   ' (whitespace-only) is TRUTHY so it passes the
 *       gate, but the output conditionId is ''.trim() === '' — the gate checks
 *       truthiness BEFORE trim.
 *  PA2  Outcomes: parseJsonOrArray + String(o).trim().toLowerCase() — exactly
 *       2 outcomes, ORDER-SENSITIVE ['yes','no'] ('["no","yes"]' -> null);
 *       case/whitespace-insensitive ('[" Yes "," NO "]' OK); non-string
 *       elements coerce via String() then fail equality ('[true,false]' ->
 *       null); non-array/non-JSON inputs fail closed (5, null, {}, 'not json'
 *       -> null); 1 or 3 outcomes -> null.
 *  PA3  Prices[0] band: prices.length < 2 -> null; !Number.isFinite -> null
 *       ('NaN', 'abc'); STRICT open band (0.005, 0.995) — 0.005/0.995 REJECTED,
 *       0.0051/0.9949 KEPT; len >= 2 tolerated (len 3 OK). NOTE: a null element
 *       is rejected by the BAND (Number(null) = 0 <= 0.005), not the finite gate.
 *  PA4  noMid fallback: raw prices[1] used ONLY if finite AND strictly inside
 *       (0.005, 0.995); NaN/'x'/null/true/{}/[]/'1e400'/'Infinity'/0.005/0.995/
 *       1.0/-0.1 ALL fall back to 1 - yesMid; 0.006/0.994 KEPT raw. Both sides
 *       round4 — 0.55555/0.44445 -> yesMid 0.5556 (up) / noMid 0.4445 (down):
 *       the two mids need NOT sum to 1; the fallback subtracts the ROUNDED
 *       yesMid (0.55555/'x' -> 0.4444, kills a `1 - prices[0]` mutant). NOTE:
 *       the Number.isFinite(rawNoPrice) guard is redundant (NaN fails >0.005,
 *       ±Inf fails <0.995 anyway) — an unobservable escape, locked as-is.
 *  PA5  endDate: (m.endDate || fallbackEndDate || '').trim() — '' and undefined
 *       fall through to fallback; QUIRK: whitespace-only '  ' is TRUTHY so the
 *       fallback is SKIPPED, trims to '' -> endMs NaN -> null even when a valid
 *       fallback exists. Garbage/unparseable -> null; endMs <= now -> null
 *       (endMs === now REJECTED — strict >); output endDateIso is trimmed.
 *  PA6  hoursToExpiry: Number(((endMs-now)/3.6e6).toFixed(1)) — ROUNDED to 1
 *       decimal BEFORE the <= 2 gate: h=2.0499/2.05 -> '2.0' -> null (2.05
 *       rounds DOWN because 2.05*... float is 2.04999...), h=2.0501/2.06 ->
 *       2.1 -> KEPT. Gate is <= 2 on the ROUNDED value.
 *  PA7  question/description: question trimmed, empty/whitespace/missing ->
 *       null; description trimmed, missing -> ''.
 *  PA8  eventTitle: eventTitle.trim() || question — blank eventTitle falls back
 *       to the question. RUNTIME BOUNDARY: eventTitle undefined/null THROWS
 *       TypeError (no guard) — TS signature says string, JS callers can crash.
 *       theme = inferMarketTheme(question, description) — question wins, but
 *       description-only mentions still classify ('bitcoin oracle' -> btc).
 *  PA9  bid/ask/spread: toNum + STRICT open band (0,1) — 0/1 -> null; strings
 *       coerce ('0.54' -> 0.54); ''/NaN -> null. spread = round4(ask - bid)
 *       ONLY when both present AND ask >= bid (crossed book ask < bid -> null;
 *       ask === bid -> 0).
 *  PA10 liquidity/volume24hr: Math.max(0, toNum(x) ?? 0) — negatives clamp to
 *       0; missing/null/'' -> 0; toNum-null inputs ('abc', NaN, Infinity,
 *       -Infinity) -> ?? 0 -> 0 (Math.max(0, NaN) is NaN but toNum never
 *       returns NaN — it returns null for non-finite).
 *  PA11 Purity & determinism: frozen input passthrough without mutation,
 *       byte-identical repeats, module exports EXACTLY 3 named functions
 *       (no default export), barrel does NOT re-export parse functions
 *       (direct-import contract — engines import from this module).
 *  PA12 extractUpwardThreshold: downward guard (below/under/dip/drop/less
 *       than/at most/lower than/not reach/never reach/not exceed/fail to/<=)
 *       checked FIRST, case-insensitive, anywhere in the string. Upward regex
 *       (above|over|reach|hit|exceed|>=|>) has NO leading \b — but 'reaches'
 *       /'overcome' still fail because the keyword must be followed by
 *       \s*\$?\s* digits. No trailing \b on the number: 'hit $5.5.5' -> 5.5
 *       with stem '<threshold>.5'. Unit k/m/b REQUIRES trailing \b ('100ks'
 *       -> null). base <= 0 -> null ('$0', '$0.0'). Commas stripped ('100,000'
 *       -> 100000, '1,2,3' -> 123). Stem: FIRST match replaced with
 *       '<THRESHOLD>', lowercased, whitespace-collapsed ('above $5 or above
 *       $10' -> '<threshold>or above $10' — no space inserted).
 *  PA13 extractCalendarStem: (by|before|on or before) + month (full or 3-4
 *       letter abbrev incl. 'sept'/'sep') + \d{1,2} + optional (,?\s*\d{4}).
 *       NO calendar validity check ('Feb 30' OK). \b before 'by' — 'baby jan 5'
 *       -> null, 'byx jan 5' -> null. 'by Jan 5, 24' -> year NOT consumed
 *       (4-digit requirement) -> stem '<deadline>, 24'. First match only.
 */

import { describe, expect, it } from 'vitest';
import {
  extractCalendarStem,
  extractUpwardThreshold,
  parseBinaryMarket,
} from '../poly-western-alpha-parse';
import * as parseModule from '../poly-western-alpha-parse';
import * as barrel from '../poly-western-alpha';
import type { RawGammaMarket } from '../poly-western-alpha-types';

const NOW = Date.UTC(2026, 11, 14, 0, 0, 0);
const H = 3_600_000;
const isoH = (h: number): string => new Date(NOW + h * H).toISOString();

function raw(over: Partial<RawGammaMarket> = {}): RawGammaMarket {
  return {
    conditionId: 'cid-1',
    question: 'Will Bitcoin close above $100k on December 31?',
    description: 'resolves on binance close',
    endDate: isoH(48),
    outcomes: '["Yes","No"]',
    outcomePrices: '["0.55","0.45"]',
    bestBid: 0.54,
    bestAsk: 0.56,
    liquidity: '1000',
    volume24hr: '500',
    active: true,
    closed: false,
    ...over,
  };
}

const parse = (over: Partial<RawGammaMarket> = {}, eventTitle = 'E', fallback?: string) =>
  parseBinaryMarket(raw(over), eventTitle, fallback, NOW);

describe('PA1 market gates (active/closed/conditionId)', () => {
  it('PA1a: active=false, closed=true, empty conditionId -> null', () => {
    expect(parse({ active: false })).toBeNull();
    expect(parse({ closed: true })).toBeNull();
    expect(parse({ conditionId: '' })).toBeNull();
  });

  it('PA1b: active=undefined -> null (strict truthy gate), closed=undefined PASSES', () => {
    expect(parse({ active: undefined })).toBeNull();
    // QUIRK: `!m.closed` — undefined is not closed, so the row survives.
    expect(parse({ closed: undefined })).not.toBeNull();
  });

  it('PA1c: whitespace conditionId passes the truthy gate but trims to "" in output', () => {
    // QUIRK: gate tests `!m.conditionId` BEFORE trim — '   ' is truthy.
    const out = parse({ conditionId: '   ' });
    expect(out).not.toBeNull();
    expect(out?.conditionId).toBe('');
    expect(parse({ conditionId: '  cid-1  ' })?.conditionId).toBe('cid-1');
  });
});

describe('PA2 outcomes contract', () => {
  it('PA2a: exactly 2 outcomes, order-sensitive yes-then-no', () => {
    expect(parse({ outcomes: '["Yes","No"]' })).not.toBeNull();
    expect(parse({ outcomes: '["no","yes"]' })).toBeNull();
    expect(parse({ outcomes: '["Yes","Yes"]' })).toBeNull();
    expect(parse({ outcomes: '["Yes"]' })).toBeNull();
    expect(parse({ outcomes: '["Yes","No","Maybe"]' })).toBeNull();
  });

  it('PA2b: case + whitespace insensitive via String().trim().toLowerCase()', () => {
    expect(parse({ outcomes: '["YES","NO"]' })).not.toBeNull();
    expect(parse({ outcomes: '[" Yes "," NO "]' })).not.toBeNull();
    expect(parse({ outcomes: ['Yes', 'No'] })).not.toBeNull(); // native array passthrough
  });

  it('PA2c: non-string elements coerce then fail equality; hostile inputs fail closed', () => {
    expect(parse({ outcomes: '[true,false]' })).toBeNull(); // 'true'/'false' !== yes/no
    expect(parse({ outcomes: '[1,2]' })).toBeNull();
    expect(parse({ outcomes: 'not json' })).toBeNull(); // parseJsonOrArray -> []
    expect(parse({ outcomes: 5 as unknown as string })).toBeNull();
    expect(parse({ outcomes: null as unknown as string })).toBeNull();
    expect(parse({ outcomes: {} as unknown as string })).toBeNull();
  });
});

describe('PA3 prices[0] band', () => {
  it('PA3a: length < 2 or non-finite prices[0] -> null', () => {
    expect(parse({ outcomePrices: '["0.55"]' })).toBeNull();
    expect(parse({ outcomePrices: '[]' })).toBeNull();
    expect(parse({ outcomePrices: '["NaN","0.45"]' })).toBeNull();
    expect(parse({ outcomePrices: '["abc","0.45"]' })).toBeNull();
    expect(parse({ outcomePrices: '[null,"0.45"]' })).toBeNull();
    expect(parse({ outcomePrices: 'oops' })).toBeNull();
  });

  it('PA3b: STRICT open band (0.005, 0.995) — endpoints rejected, near-endpoints kept', () => {
    expect(parse({ outcomePrices: '["0.005","0.995"]' })).toBeNull();
    expect(parse({ outcomePrices: '["0.995","0.005"]' })).toBeNull();
    expect(parse({ outcomePrices: '["0","1"]' })).toBeNull();
    expect(parse({ outcomePrices: '["0.0051","0.9949"]' })).not.toBeNull();
    expect(parse({ outcomePrices: '["0.9949","0.0051"]' })).not.toBeNull();
  });

  it('PA3c: length >= 2 tolerated (len 3 OK); numeric-typed prices OK', () => {
    expect(parse({ outcomePrices: '["0.55","0.45","0.0"]' })).not.toBeNull();
    expect(parse({ outcomePrices: [0.55, 0.45] })).not.toBeNull();
  });
});

describe('PA4 noMid fallback + round4 asymmetry', () => {
  it('PA4a: finite raw prices[1] strictly inside (0.005,0.995) is used raw', () => {
    expect(parse()?.noMid).toBe(0.45);
    expect(parse({ outcomePrices: '["0.55","0.006"]' })?.noMid).toBe(0.006);
    expect(parse({ outcomePrices: '["0.55","0.994"]' })?.noMid).toBe(0.994);
  });

  it('PA4b: hostile/edge raw prices[1] ALL fall back to 1 - yesMid', () => {
    for (const second of ['NaN', 'x', 'null', 'true', '{}', '[]', '1e400', 'Infinity', '0.005', '0.995', '1.0', '-0.1']) {
      expect(parse({ outcomePrices: `["0.55",${second.startsWith('"') ? second : `"${second}"`}]` })?.noMid).toBe(0.45);
    }
  });

  it('PA4c: round4 asymmetry — yesMid rounds UP, noMid rounds DOWN (mids need not sum to 1)', () => {
    const out = parse({ outcomePrices: '["0.55555","0.44445"]' });
    expect(out?.yesMid).toBe(0.5556); // 5555.5 -> Math.round half-up
    expect(out?.noMid).toBe(0.4445); // 0.44445*1e4 === 4444.5 EXACT -> half-up -> 0.4445
    expect(out!.yesMid + out!.noMid).not.toBe(1);
  });

  it('PA4d: fallback uses the ROUNDED yesMid, not raw prices[0] (reviewer MEDIUM-1)', () => {
    // round4(0.55555) = 0.5556 -> 1 - 0.5556 = 0.4444; a `1 - prices[0]` mutant
    // would yield round4(1 - 0.55555) = 0.4445 — this fixture kills that mutant.
    expect(parse({ outcomePrices: '["0.55555","x"]' })?.noMid).toBe(0.4444);
  });
});

describe('PA5 endDate resolution', () => {
  it('PA5a: missing/empty endDate falls through to fallbackEndDate', () => {
    expect(parse({ endDate: undefined }, 'E', isoH(24))?.endDateIso).toBe(isoH(24));
    expect(parse({ endDate: '' }, 'E', isoH(24))?.endDateIso).toBe(isoH(24));
  });

  it('PA5b: QUIRK — whitespace-only endDate is truthy, SKIPS the fallback, trims to "" -> null', () => {
    expect(parse({ endDate: '  ' }, 'E', isoH(24))).toBeNull();
    expect(parse({ endDate: '  ' })).toBeNull();
  });

  it('PA5c: no endDate + no fallback -> null; garbage -> null', () => {
    expect(parse({ endDate: undefined })).toBeNull();
    expect(parse({ endDate: 'not-a-date' })).toBeNull();
  });

  it('PA5d: endMs <= now rejected — endMs === now is null (strict >), past is null', () => {
    // NOTE (reviewer LOW-1): this gate is behaviorally SUBSUMED by the
    // hoursToExpiry <= 2 gate (PA6) — endMs <= now always yields hours <= 0.
    // Locked anyway as documentation; a mutant here is behaviorally identical.
    expect(parse({ endDate: new Date(NOW).toISOString() })).toBeNull();
    expect(parse({ endDate: isoH(-1) })).toBeNull();
  });

  it('PA5e: output endDateIso is trimmed', () => {
    expect(parse({ endDate: `  ${isoH(48)}  ` })?.endDateIso).toBe(isoH(48));
  });
});

describe('PA6 hoursToExpiry rounding gate', () => {
  it('PA6a: toFixed(1) rounding happens BEFORE the <= 2 gate', () => {
    // 2.0499h -> '2.0' -> rejected; 2.05h -> '2.0' (float 2.0499...) -> rejected
    expect(parse({ endDate: isoH(2.0499) })).toBeNull();
    expect(parse({ endDate: isoH(2.05) })).toBeNull();
    expect(parse({ endDate: isoH(2) })).toBeNull();
    // 2.0501h -> '2.1' -> kept
    expect(parse({ endDate: isoH(2.0501) })?.hoursToExpiry).toBe(2.1);
    expect(parse({ endDate: isoH(2.06) })?.hoursToExpiry).toBe(2.1);
  });

  it('PA6b: happy path hoursToExpiry = 48', () => {
    expect(parse()?.hoursToExpiry).toBe(48);
  });
});

describe('PA7/PA8 question, description, eventTitle, theme', () => {
  it('PA7a: question trimmed; empty/whitespace/missing -> null', () => {
    expect(parse({ question: '  Will BTC pump?  ' })?.question).toBe('Will BTC pump?');
    expect(parse({ question: '' })).toBeNull();
    expect(parse({ question: '   ' })).toBeNull();
    expect(parse({ question: undefined })).toBeNull();
  });

  it('PA7b: description trimmed; missing -> ""', () => {
    expect(parse({ description: '  desc  ' })?.description).toBe('desc');
    expect(parse({ description: undefined })?.description).toBe('');
  });

  it('PA8a: eventTitle trimmed; blank falls back to question', () => {
    expect(parseBinaryMarket(raw(), '  Event T  ', undefined, NOW)?.eventTitle).toBe('Event T');
    expect(parse(raw(), '   ')?.eventTitle).toBe(raw().question);
    expect(parse(raw(), '')?.eventTitle).toBe(raw().question);
  });

  it('PA8b: RUNTIME BOUNDARY — eventTitle undefined/null THROWS TypeError (no guard)', () => {
    expect(() => parseBinaryMarket(raw(), undefined as unknown as string, undefined, NOW)).toThrow(TypeError);
    expect(() => parseBinaryMarket(raw(), null as unknown as string, undefined, NOW)).toThrow(TypeError);
  });

  it('PA8c: theme via inferMarketTheme — question wins, description-only still classifies', () => {
    expect(parse({ question: 'Will Bitcoin pump?' })?.theme).toBe('btc');
    expect(parse({ question: 'Will it rain in Paris?' })?.theme).toBe('other');
    expect(parse({ question: 'Will it rain?', description: 'bitcoin oracle' })?.theme).toBe('btc');
  });
});

describe('PA9 bid/ask/spread', () => {
  it('PA9a: STRICT open band (0,1) — 0/1 -> null; interior kept', () => {
    expect(parse({ bestBid: 0 })?.bestBid).toBeNull();
    expect(parse({ bestBid: 1 })?.bestBid).toBeNull();
    expect(parse({ bestBid: 0.5 })?.bestBid).toBe(0.5);
  });

  it('PA9b: strings coerce via toNum; ""/NaN -> null', () => {
    expect(parse({ bestBid: '0.54' })?.bestBid).toBe(0.54);
    expect(parse({ bestBid: '' })?.bestBid).toBeNull();
    expect(parse({ bestBid: NaN })?.bestBid).toBeNull();
  });

  it('PA9c: spread only when both present AND ask >= bid; round4', () => {
    expect(parse()?.spread).toBe(0.02);
    expect(parse({ bestBid: 0.6, bestAsk: 0.5 })?.spread).toBeNull(); // crossed book
    expect(parse({ bestBid: 0.5, bestAsk: 0.5 })?.spread).toBe(0); // equal -> 0
    expect(parse({ bestBid: null, bestAsk: null })?.spread).toBeNull();
    expect(parse({ bestBid: 0.12345, bestAsk: 0.223456 })?.spread).toBe(0.1); // round4(0.100006)
  });
});

describe('PA10 liquidity/volume clamping', () => {
  it('PA10a: Math.max(0, toNum ?? 0) — negatives clamp, missing/null/"" -> 0', () => {
    expect(parse()?.liquidity).toBe(1000);
    expect(parse({ liquidity: -5 })?.liquidity).toBe(0);
    expect(parse({ liquidity: undefined })?.liquidity).toBe(0);
    expect(parse({ liquidity: null })?.liquidity).toBe(0);
    expect(parse({ liquidity: '' })?.liquidity).toBe(0);
  });

  it('PA10b: toNum-null inputs (non-finite/garbage) -> ?? 0 -> 0, never NaN', () => {
    expect(parse({ liquidity: 'abc' })?.liquidity).toBe(0);
    expect(parse({ volume24hr: 'abc' })?.volume24hr).toBe(0);
    expect(parse({ liquidity: Infinity })?.liquidity).toBe(0); // toNum(Infinity) -> null
  });
});

describe('PA11 purity, determinism & export contract', () => {
  it('PA11a: frozen input passthrough without mutation; byte-identical repeats', () => {
    const frozen = Object.freeze(raw());
    const a = parseBinaryMarket(frozen, 'E', undefined, NOW);
    const b = parseBinaryMarket(frozen, 'E', undefined, NOW);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(frozen).toEqual(raw());
    const q = 'Will Bitcoin close above $100k?';
    const s1 = JSON.stringify(extractUpwardThreshold(q));
    for (let round = 0; round < 3; round += 1) {
      expect(JSON.stringify(extractUpwardThreshold(q))).toBe(s1);
    }
  });

  it('PA11b: module exports EXACTLY 3 named functions — no default export', async () => {
    const mod = await import('../poly-western-alpha-parse');
    expect(Object.keys(mod).sort()).toEqual([
      'extractCalendarStem',
      'extractUpwardThreshold',
      'parseBinaryMarket',
    ]);
    expect((mod as Record<string, unknown>).default).toBeUndefined();
  });

  it('PA11c: barrel does NOT re-export parse functions (direct-import contract)', async () => {
    expect((barrel as Record<string, unknown>).parseBinaryMarket).toBeUndefined();
    expect((barrel as Record<string, unknown>).extractUpwardThreshold).toBeUndefined();
    expect((barrel as Record<string, unknown>).extractCalendarStem).toBeUndefined();
    // sanity: the namespace import used above really is this module
    expect(parseModule.parseBinaryMarket).toBe(parseBinaryMarket);
  });
});

describe('PA12 extractUpwardThreshold', () => {
  it('PA12a: upward keywords + $ + k/m/b units', () => {
    expect(extractUpwardThreshold('Will Bitcoin close above $100k on Dec 31?')).toEqual({
      stem: 'will bitcoin close <threshold> on dec 31?',
      strike: 100000,
    });
    expect(extractUpwardThreshold('BTC over 100000')).toEqual({ stem: 'btc <threshold>', strike: 100000 });
    expect(extractUpwardThreshold('Will ETH reach $2.5m?')).toEqual({ stem: 'will eth <threshold>?', strike: 2500000 });
    expect(extractUpwardThreshold('hit 3b')).toEqual({ stem: '<threshold>', strike: 3000000000 });
    expect(extractUpwardThreshold('exceed $10')).toEqual({ stem: '<threshold>', strike: 10 });
    expect(extractUpwardThreshold('price >= $5')).toEqual({ stem: 'price <threshold>', strike: 5 });
    expect(extractUpwardThreshold('price > $5')).toEqual({ stem: 'price <threshold>', strike: 5 });
    expect(extractUpwardThreshold('Above $100K')).toEqual({ stem: '<threshold>', strike: 100000 });
    expect(extractUpwardThreshold('above 100k')).toEqual({ stem: '<threshold>', strike: 100000 }); // $ optional
    expect(extractUpwardThreshold('above$100k')).toEqual({ stem: '<threshold>', strike: 100000 }); // no space
    expect(extractUpwardThreshold('above  $  100k')).toEqual({ stem: '<threshold>', strike: 100000 });
  });

  it('PA12b: downward guard checked FIRST, case-insensitive, anywhere in string', () => {
    for (const q of [
      'Will BTC close below $100k?',
      'under $100k',
      'dip',
      'drop',
      'less than $5',
      'at most $5',
      'lower than $5',
      'not reach $5',
      'never reach $5',
      'not exceed $5',
      'fail to $5',
      '<= $5',
    ]) {
      expect(extractUpwardThreshold(q)).toBeNull();
    }
    // guard beats an upward match in the SAME string
    expect(extractUpwardThreshold('above $5 but not below $3')).toBeNull();
  });

  it('PA12c: no leading \\b — but keyword must be followed by digits', () => {
    // 'whitehouse above $5' still matches on 'above' (no \b needed before keywords)
    expect(extractUpwardThreshold('whitehouse above $5')).toEqual({ stem: 'whitehouse <threshold>', strike: 5 });
    // 'reaches'/'overcome' fail: keyword followed by letters, not \s*\$?\s*digits
    expect(extractUpwardThreshold('reaches $5')).toBeNull();
    expect(extractUpwardThreshold('overcome $5')).toBeNull();
    expect(extractUpwardThreshold('Will it rain?')).toBeNull();
    expect(extractUpwardThreshold('')).toBeNull();
    expect(extractUpwardThreshold('above $')).toBeNull(); // no digits
  });

  it('PA12d: unit k/m/b REQUIRES trailing \\b; no unit -> multiplier 1', () => {
    expect(extractUpwardThreshold('above $100ks')).toBeNull(); // \b fails between k and s
    expect(extractUpwardThreshold('above $100k.')).toEqual({ stem: '<threshold>.', strike: 100000 });
    expect(extractUpwardThreshold('above $100k, tomorrow')).toEqual({ stem: '<threshold>, tomorrow', strike: 100000 });
    expect(extractUpwardThreshold('above $0.5')).toEqual({ stem: '<threshold>', strike: 0.5 });
  });

  it('PA12e: base <= 0 rejected; commas stripped; leading zeros OK', () => {
    expect(extractUpwardThreshold('above $0')).toBeNull();
    expect(extractUpwardThreshold('above $0.0')).toBeNull();
    expect(extractUpwardThreshold('above $100,000')).toEqual({ stem: '<threshold>', strike: 100000 });
    expect(extractUpwardThreshold('above $100,00')).toEqual({ stem: '<threshold>', strike: 10000 });
    expect(extractUpwardThreshold('above $1,2,3')).toEqual({ stem: '<threshold>', strike: 123 });
    expect(extractUpwardThreshold('above $007')).toEqual({ stem: '<threshold>', strike: 7 });
  });

  it('PA12f: no trailing \\b on number — "hit $5.5.5" -> 5.5, stem keeps ".5"', () => {
    expect(extractUpwardThreshold('hit $5.5.5')).toEqual({ stem: '<threshold>.5', strike: 5.5 });
  });

  it('PA12g: stem = FIRST match replaced, lowercased, whitespace-collapsed; duplicates survive', () => {
    expect(extractUpwardThreshold('Will BTC  Close   ABOVE $100K  Today?')).toEqual({
      stem: 'will btc close <threshold> today?',
      strike: 100000,
    });
    expect(extractUpwardThreshold('above $5 or above $10')).toEqual({ stem: '<threshold>or above $10', strike: 5 });
    expect(extractUpwardThreshold('above $5 above $5')).toEqual({ stem: '<threshold>above $5', strike: 5 });
  });
});

describe('PA13 extractCalendarStem', () => {
  it('PA13a: by/before/on or before + month (full or abbrev) + day [+ year]', () => {
    expect(extractCalendarStem('Will it happen by January 5?')).toBe('will it happen <deadline>?');
    expect(extractCalendarStem('before Dec 25, 2024')).toBe('<deadline>');
    expect(extractCalendarStem('on or before Mar 15')).toBe('<deadline>');
    expect(extractCalendarStem('by jan 5')).toBe('<deadline>');
    expect(extractCalendarStem('BY JAN 5')).toBe('<deadline>');
    expect(extractCalendarStem('by Sept 1')).toBe('<deadline>');
    expect(extractCalendarStem('by September 1')).toBe('<deadline>');
    expect(extractCalendarStem('by sep 1')).toBe('<deadline>');
    expect(extractCalendarStem('by sept 1')).toBe('<deadline>');
    expect(extractCalendarStem('by Dec 5 2024')).toBe('<deadline>'); // year w/o comma
    expect(extractCalendarStem('by December 5, 2024')).toBe('<deadline>');
    expect(extractCalendarStem('by Jan 5,2024')).toBe('<deadline>'); // comma w/o space
    expect(extractCalendarStem('by Jan 05')).toBe('<deadline>');
  });

  it('PA13b: NO calendar validity check — "Feb 30" matches', () => {
    expect(extractCalendarStem('by Feb 30')).toBe('<deadline>');
  });

  it('PA13c: month required — day-only or year-only do not match', () => {
    expect(extractCalendarStem('by 5')).toBeNull();
    expect(extractCalendarStem('by 2025')).toBeNull();
    expect(extractCalendarStem('by january')).toBeNull(); // no day
    expect(extractCalendarStem('by may')).toBeNull();
    expect(extractCalendarStem('no date here')).toBeNull();
    expect(extractCalendarStem('')).toBeNull();
    expect(extractCalendarStem('on or before')).toBeNull();
  });

  it('PA13d: \\b before "by" — "baby jan 5" and "byx jan 5" do not match', () => {
    expect(extractCalendarStem('baby jan 5')).toBeNull();
    expect(extractCalendarStem('byx jan 5')).toBeNull();
    expect(extractCalendarStem('maybe by jan 5')).toBe('maybe <deadline>');
  });

  it('PA13e: day is \\d{1,2} — 3-digit day fails; 2-digit year NOT consumed', () => {
    expect(extractCalendarStem('by Jan 555')).toBeNull();
    expect(extractCalendarStem('by Jan 55')).toBe('<deadline>');
    // year group requires 4 digits — ', 24' stays in the stem
    expect(extractCalendarStem('by Jan 5, 24')).toBe('<deadline>, 24');
  });

  it('PA13f: first match only; stem lowercased + whitespace-collapsed', () => {
    expect(extractCalendarStem('by Jan 5 or by Feb 6')).toBe('<deadline> or by feb 6');
    expect(extractCalendarStem('Will It  Happen   BY  January 5   Today?')).toBe('will it happen <deadline> today?');
  });
});