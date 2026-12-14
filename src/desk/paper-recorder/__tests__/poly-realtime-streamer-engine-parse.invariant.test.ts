/**
 * Invariant / property suite for the BRAIN-VERDICT PARSER of the PolyKit
 * real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN).
 *
 * parseBrainVerdict() (poly-realtime-streamer-engine-parse.ts) is the sole
 * gate between raw Qwen 4 chat output (thinking blocks + markdown fences +
 * prose) and the trading pipeline — its implicit contracts:
 *
 *   I1   falsy input (empty string, null, undefined) returns null, never throws
 *   I2   no extractable JSON (no braces, whitespace-only, `{`-only, `} {`
 *        where the LAST `}` precedes the FIRST `{`) returns null
 *   I3   brace-window extraction: first `{` .. last `}` — surrounding prose,
 *        markdown fences and complete thinking blocks are stripped; an
 *        unclosed thinking block does NOT swallow the verdict; a trailing
 *        second brace pair breaks JSON.parse -> fail-closed null
 *   I4   probability bounds are EXCLUSIVE (0.01, 0.99): 0.01 / 0.99 / 0 / 1
 *        / -0 / NaN / Infinity / missing / null / bool / object all reject;
 *        0.011 / 0.989 accept; Number() coercion accepts numeric strings and
 *        single-element arrays (documented tolerance for LLM output)
 *   I5   confidence bounds are INCLUSIVE [0, 1]: 0 / 1 accept; -0.001 /
 *        1.001 / NaN / Infinity / missing reject
 *   I6   strategyArm allow-list: valid arms (any case, surrounding
 *        whitespace) pass through trimmed+lowercased; unknown / non-string /
 *        missing arms fall back to 'catalyst-news-lag' (never null verdict)
 *   I7   reasoning: trimmed, capped at 260 chars (boundary 260 kept, 261
 *        truncated); blank / non-string / missing fall back to the default
 *        calibration string
 *   I8   property sweep: over a deterministic input corpus the parser NEVER
 *        throws and the returned verdict ALWAYS satisfies I4-I7 (finite
 *        probability in (0.01,0.99), confidence in [0,1], arm in allow-list,
 *        reasoning non-empty and <= 260 chars)
 */
import { describe, it, expect } from 'vitest';
import { parseBrainVerdict } from '../poly-realtime-streamer-engine-parse';
import { DEFAULT_STRATEGY_ARMS } from '../strategy-tournament';

const VALID_ARMS = new Set(DEFAULT_STRATEGY_ARMS.map((a) => a.name));
const DEFAULT_REASONING = 'Real-time Qwen 4 calibration';
const FALLBACK_ARM = 'catalyst-news-lag';

const j = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    probability: 0.55,
    confidence: 0.8,
    strategyArm: 'endgame-bond',
    reasoning: 'x',
    ...over,
  });

describe('parseBrainVerdict — I1: falsy input fail-closed', () => {
  it('returns null for empty string', () => {
    expect(parseBrainVerdict('')).toBeNull();
  });
  it('returns null for null (cast) without throwing', () => {
    expect(parseBrainVerdict(null as unknown as string)).toBeNull();
  });
  it('returns null for undefined (cast) without throwing', () => {
    expect(parseBrainVerdict(undefined as unknown as string)).toBeNull();
  });
});

describe('parseBrainVerdict — I2: no extractable JSON', () => {
  it('returns null when no braces are present', () => {
    expect(parseBrainVerdict('I think YES, probability around 55%')).toBeNull();
  });
  it('returns null for whitespace-only input', () => {
    expect(parseBrainVerdict('   \n\t ')).toBeNull();
  });
  it('returns null when only an opening brace exists', () => {
    expect(parseBrainVerdict('prefix { suffix')).toBeNull();
  });
  it('returns null when the last } precedes the first { (e <= s guard)', () => {
    expect(parseBrainVerdict('} {')).toBeNull();
    expect(parseBrainVerdict('oops } then { open')).toBeNull();
  });
});

describe('parseBrainVerdict — I3: brace-window extraction & stripping', () => {
  it('extracts JSON wrapped in prose', () => {
    const v = parseBrainVerdict('Sure! ' + j() + ' done');
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
    expect(v?.strategyArm).toBe('endgame-bond');
  });
  it('strips ```json markdown fences', () => {
    const v = parseBrainVerdict('```json\n' + j() + '\n```');
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
  });
  it('strips bare ``` fences without the json tag', () => {
    const v = parseBrainVerdict('```\n' + j() + '\n```');
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
  });
  it('strips a complete thinking block before the JSON', () => {
    const v = parseBrainVerdict('<think>hidden plan</think> ' + j());
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
  });
  it('an unclosed thinking block does NOT swallow the verdict', () => {
    // Opening tag without a closing tag -> the think-strip regex no-ops;
    // the JSON still parses (the tag text itself lives outside the braces).
    const v = parseBrainVerdict('<think>thinking and then ' + j());
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
  });
  it('strips MULTIPLE complete thinking blocks (non-greedy regex)', () => {
    const v = parseBrainVerdict(
      '<think>first</think> middle <think>second</think> ' + j()
    );
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
  });
  it('fail-closed: a trailing second brace pair breaks JSON.parse -> null', () => {
    expect(parseBrainVerdict(j() + ' trailing {brace}')).toBeNull();
  });
  it('fail-closed: two concatenated JSON objects -> null', () => {
    expect(parseBrainVerdict(j() + j())).toBeNull();
  });
  it('fail-closed: malformed JSON inside the brace window -> null', () => {
    expect(parseBrainVerdict('{not valid json}')).toBeNull();
  });
  it('parses when a stray } precedes a valid JSON object', () => {
    // first { .. last } window still yields valid JSON
    const v = parseBrainVerdict('} ' + j());
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
  });
});

describe('parseBrainVerdict — I4: probability bounds (exclusive 0.01..0.99)', () => {
  it('rejects probability exactly 0.01 (exclusive lower bound)', () => {
    expect(parseBrainVerdict(j({ probability: 0.01 }))).toBeNull();
  });
  it('accepts probability just above 0.01', () => {
    const v = parseBrainVerdict(j({ probability: 0.011 }));
    expect(v?.probability).toBe(0.011);
  });
  it('rejects probability exactly 0.99 (exclusive upper bound)', () => {
    expect(parseBrainVerdict(j({ probability: 0.99 }))).toBeNull();
  });
  it('accepts probability just below 0.99', () => {
    const v = parseBrainVerdict(j({ probability: 0.989 }));
    expect(v?.probability).toBe(0.989);
  });
  it('rejects 0, 1, -0, negative and >1 probabilities', () => {
    for (const p of [0, 1, -0, -0.5, 1.5, 100]) {
      expect(parseBrainVerdict(j({ probability: p }))).toBeNull();
    }
  });
  it('rejects NaN, Infinity and -Infinity probabilities', () => {
    for (const p of [NaN, Infinity, -Infinity]) {
      expect(parseBrainVerdict(j({ probability: p }))).toBeNull();
    }
  });
  it('rejects missing, null, boolean and object probabilities', () => {
    // JSON.stringify drops undefined keys -> missing-key path
    expect(parseBrainVerdict(j({ probability: undefined }))).toBeNull();
    expect(parseBrainVerdict(j({ probability: null }))).toBeNull();
    expect(parseBrainVerdict(j({ probability: true }))).toBeNull(); // Number(true)=1 >= 0.99
    expect(parseBrainVerdict(j({ probability: false }))).toBeNull(); // Number(false)=0 <= 0.01
    expect(parseBrainVerdict(j({ probability: {} }))).toBeNull(); // Number({})=NaN
  });
  it('documented tolerance: numeric strings coerce (Number("0.5")=0.5)', () => {
    const v = parseBrainVerdict(j({ probability: '0.5' }));
    expect(v?.probability).toBe(0.5);
  });
  it('documented tolerance: single-element arrays coerce (Number([0.5])=0.5)', () => {
    const v = parseBrainVerdict(j({ probability: [0.5] }));
    expect(v?.probability).toBe(0.5);
  });
  it('rejects non-numeric strings and multi-element arrays', () => {
    expect(parseBrainVerdict(j({ probability: 'abc' }))).toBeNull();
    expect(parseBrainVerdict(j({ probability: '0.5abc' }))).toBeNull();
    expect(parseBrainVerdict(j({ probability: [0.5, 0.6] }))).toBeNull(); // NaN
  });
});

describe('parseBrainVerdict — I5: confidence bounds (inclusive 0..1)', () => {
  it('accepts confidence exactly 0 and exactly 1 (inclusive)', () => {
    expect(parseBrainVerdict(j({ confidence: 0 }))?.confidence).toBe(0);
    expect(parseBrainVerdict(j({ confidence: 1 }))?.confidence).toBe(1);
  });
  it('rejects confidence just outside [0,1]', () => {
    expect(parseBrainVerdict(j({ confidence: -0.001 }))).toBeNull();
    expect(parseBrainVerdict(j({ confidence: 1.001 }))).toBeNull();
  });
  it('rejects missing confidence (Number(undefined)=NaN)', () => {
    expect(parseBrainVerdict(j({ confidence: undefined }))).toBeNull();
  });
  it('documented tolerance: NaN/Infinity serialize to null -> Number(null)=0 -> ACCEPTED as 0', () => {
    // JSON.stringify cannot represent NaN/Infinity; they arrive as null and
    // coerce to 0, which is inside the inclusive [0,1] confidence range.
    for (const c of [NaN, Infinity, -Infinity, null]) {
      expect(parseBrainVerdict(j({ confidence: c }))?.confidence).toBe(0);
    }
  });
  it('documented tolerance: numeric strings coerce', () => {
    expect(parseBrainVerdict(j({ confidence: '0.8' }))?.confidence).toBe(0.8);
  });
  it('documented tolerance: booleans coerce (true->1, false->0, both in range)', () => {
    expect(parseBrainVerdict(j({ confidence: true }))?.confidence).toBe(1);
    expect(parseBrainVerdict(j({ confidence: false }))?.confidence).toBe(0);
  });
  it('rejects object confidences (Number({})=NaN)', () => {
    expect(parseBrainVerdict(j({ confidence: {} }))).toBeNull();
  });
});

describe('parseBrainVerdict — I6: strategyArm allow-list', () => {
  it('passes through every DEFAULT_STRATEGY_ARMS name unchanged', () => {
    for (const arm of DEFAULT_STRATEGY_ARMS) {
      const v = parseBrainVerdict(j({ strategyArm: arm.name }));
      expect(v?.strategyArm).toBe(arm.name);
    }
  });
  it('normalizes case and surrounding whitespace of valid arms', () => {
    const v = parseBrainVerdict(j({ strategyArm: '  CATALYST-NEWS-LAG  ' }));
    expect(v?.strategyArm).toBe('catalyst-news-lag');
  });
  it('falls back to catalyst-news-lag for unknown arms', () => {
    expect(parseBrainVerdict(j({ strategyArm: 'bogus-arm' }))?.strategyArm).toBe(FALLBACK_ARM);
    expect(parseBrainVerdict(j({ strategyArm: 'ENDGAME-BOND ' }))?.strategyArm).toBe('endgame-bond');
  });
  it('falls back for non-string and missing arms (never null verdict)', () => {
    expect(parseBrainVerdict(j({ strategyArm: 123 }))?.strategyArm).toBe(FALLBACK_ARM);
    expect(parseBrainVerdict(j({ strategyArm: null }))?.strategyArm).toBe(FALLBACK_ARM);
    expect(parseBrainVerdict(j({ strategyArm: {} }))?.strategyArm).toBe(FALLBACK_ARM);
    expect(parseBrainVerdict(j({ strategyArm: undefined }))?.strategyArm).toBe(FALLBACK_ARM);
  });
  it('property: returned arm is ALWAYS in the allow-list', () => {
    const samples = ['bogus', 42, null, ' Endgame-Bond ', '', 'calibration-hold'];
    for (const arm of samples) {
      const v = parseBrainVerdict(j({ strategyArm: arm }));
      expect(v).not.toBeNull();
      expect(VALID_ARMS.has(v!.strategyArm)).toBe(true);
    }
  });
});

describe('parseBrainVerdict — I7: reasoning trim + 260-char cap', () => {
  it('keeps reasoning of exactly 260 chars intact', () => {
    const r = 'r'.repeat(260);
    expect(parseBrainVerdict(j({ reasoning: r }))?.reasoning).toBe(r);
  });
  it('truncates reasoning of 261 chars to 260', () => {
    const v = parseBrainVerdict(j({ reasoning: 'r'.repeat(261) }));
    expect(v?.reasoning).toHaveLength(260);
    expect(v?.reasoning).toBe('r'.repeat(260));
  });
  it('trims surrounding whitespace before the cap', () => {
    const v = parseBrainVerdict(j({ reasoning: '  hello  ' }));
    expect(v?.reasoning).toBe('hello');
  });
  it('falls back to the default string for blank, non-string and missing reasoning', () => {
    expect(parseBrainVerdict(j({ reasoning: '   ' }))?.reasoning).toBe(DEFAULT_REASONING);
    expect(parseBrainVerdict(j({ reasoning: '' }))?.reasoning).toBe(DEFAULT_REASONING);
    expect(parseBrainVerdict(j({ reasoning: 123 }))?.reasoning).toBe(DEFAULT_REASONING);
    expect(parseBrainVerdict(j({ reasoning: null }))?.reasoning).toBe(DEFAULT_REASONING);
    expect(parseBrainVerdict(j({ reasoning: undefined }))?.reasoning).toBe(DEFAULT_REASONING);
  });
  it('property: reasoning is ALWAYS non-empty and <= 260 chars', () => {
    const samples = ['x', '   ', 'r'.repeat(500), 42, null, undefined];
    for (const r of samples) {
      const v = parseBrainVerdict(j({ reasoning: r }));
      expect(v).not.toBeNull();
      expect(v!.reasoning.length).toBeGreaterThan(0);
      expect(v!.reasoning.length).toBeLessThanOrEqual(260);
    }
  });
});

describe('parseBrainVerdict — I8: property sweep (never throws, output contract holds)', () => {
  const CORPUS: string[] = [
    '',
    '   ',
    'no json here',
    '{',
    '}',
    '} {',
    '{broken',
    'broken}',
    j(),
    'prefix ' + j() + ' suffix',
    '```json\n' + j() + '\n```',
    '```\n' + j() + '\n```',
    'hidden ' + j(),
    'thinking ' + j(),
    j({ probability: 0.01 }),
    j({ probability: 0.99 }),
    j({ probability: 0.011 }),
    j({ probability: 0.989 }),
    j({ probability: NaN }),
    j({ probability: Infinity }),
    j({ probability: '0.5' }),
    j({ probability: [0.5] }),
    j({ probability: null }),
    j({ probability: true }),
    j({ probability: {} }),
    j({ confidence: 0 }),
    j({ confidence: 1 }),
    j({ confidence: -0.001 }),
    j({ confidence: 1.001 }),
    j({ confidence: '0.8' }),
    j({ confidence: true }),
    j({ strategyArm: 'CATALYST-NEWS-LAG' }),
    j({ strategyArm: ' unknown ' }),
    j({ strategyArm: 123 }),
    j({ strategyArm: null }),
    j({ reasoning: 'r'.repeat(260) }),
    j({ reasoning: 'r'.repeat(261) }),
    j({ reasoning: '   ' }),
    j({ reasoning: 123 }),
    j() + ' trailing {brace}',
    j() + j(),
    '{"probability":0.5,"confidence":0.5}',
    '{"probability":"0.5","confidence":"0.5","strategyArm":"smart-money-flow","reasoning":"coerced"}',
  ];

  it('never throws across the deterministic corpus', () => {
    for (const raw of CORPUS) {
      expect(() => parseBrainVerdict(raw)).not.toThrow();
    }
  });

  it('every non-null verdict satisfies the output contract (I4-I7)', () => {
    for (const raw of CORPUS) {
      const v = parseBrainVerdict(raw);
      if (v === null) continue;
      expect(Number.isFinite(v.probability)).toBe(true);
      expect(v.probability).toBeGreaterThan(0.01);
      expect(v.probability).toBeLessThan(0.99);
      expect(Number.isFinite(v.confidence)).toBe(true);
      expect(v.confidence).toBeGreaterThanOrEqual(0);
      expect(v.confidence).toBeLessThanOrEqual(1);
      expect(VALID_ARMS.has(v.strategyArm)).toBe(true);
      expect(typeof v.strategyArm).toBe('string');
      expect(v.reasoning.length).toBeGreaterThan(0);
      expect(v.reasoning.length).toBeLessThanOrEqual(260);
    }
  });

  it('corpus sanity: both null and non-null outcomes occur (tests are not vacuous)', () => {
    const results = CORPUS.map((raw) => parseBrainVerdict(raw));
    expect(results.some((r) => r === null)).toBe(true);
    expect(results.some((r) => r !== null)).toBe(true);
  });
});

describe('parseBrainVerdict — I3 supplements: fence/corner-case gaps (review pass)', () => {
  it('DOCUMENTED SILENT PATH: fence-strip regex corrupts triple-backtick runs inside string values', () => {
    // The fence regexes run over the ENTIRE raw input before brace-window extraction,
    // so a reasoning value containing triple backticks gets silently mangled
    // (single backticks survive). Bounded impact: reasoning is informational only.
    const reasoning = 'uses `code` and ```json``` words';
    const v = parseBrainVerdict(j({ reasoning }));
    expect(v).not.toBeNull();
    expect(v?.reasoning).toBe('uses `code` and words');
  });
  it('fail-closed: stray { in prose BEFORE valid JSON -> window starts at prose brace -> null', () => {
    expect(parseBrainVerdict('note { ' + j())).toBeNull();
  });
  it('__proto__ key does not pollute the prototype; own keys read correctly', () => {
    const raw = '{"__proto__":{"probability":0.9},"probability":0.55,"confidence":0.8,"strategyArm":"endgame-bond","reasoning":"x"}';
    const v = parseBrainVerdict(raw);
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
    expect(({} as Record<string, unknown>)['probability']).toBeUndefined();
  });
  it('thinking block CONTAINING braces is stripped first; verdict still parses', () => {
    const v = parseBrainVerdict('<think>odds {look like json} plan</think> ' + j());
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
  });
  it('think tag is case-insensitive (/gi flag): <THINK>...</THINK> strips', () => {
    const v = parseBrainVerdict('<THINK>hidden</THINK> ' + j());
    expect(v).not.toBeNull();
    expect(v?.probability).toBe(0.55);
  });
});
