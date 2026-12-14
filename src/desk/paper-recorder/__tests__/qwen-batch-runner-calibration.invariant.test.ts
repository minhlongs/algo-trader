/**
 * qwen-batch-runner-calibration.invariant.test.ts — Invariant & Property Tests
 * for the Stage-3 deep Qwen calibration companion
 * (qwen-batch-runner-calibration.ts → parseCalibrationJson / createQwenCalibrator).
 *
 * EVERGREEN-INVARIANT-QWEN-BATCH-RUNNER-CALIBRATIO: hunt implicit invariants &
 * counterexamples. qwen-batch-runner-cycle.ts wires createQwenCalibrator as the
 * DEFAULT llmCalibrator for every deep evaluation, and every recorded trade's
 * probability/confidence flows through parseCalibrationJson — so a silent band,
 * coercion, or prompt-shape change here silently changes which markets get
 * traded and at what conviction.
 *
 * All expectations below were empirically verified against the live
 * implementation (probe ground-truth capture, 2026-12-14, probes 1-4) BEFORE
 * being locked — every probe isolates exactly one behavior.
 *
 * NOTE: reasoning-tag fixtures are built via the LT/GT char-code helpers so no
 * literal tag sequence ever appears in this source file.
 *
 * Locks down (code loci in qwen-batch-runner-calibration.ts):
 *  QC1  Input guard: !raw || typeof raw !== 'string' -> null. '' (falsy),
 *       '   ' (truthy but no braces), null/undefined/42/{}/[] all -> null.
 *  QC2  Reasoning-tag strip: the think-tag regex (open tag, lazy any-chars,
 *  close tag, global + case-insensitive) runs FIRST — case-insensitive,
 *  multiline, non-greedy, multiple blocks; UNCLOSED tag is NOT stripped
 *  (harmless — no braces inside). QUIRK: tags embedded inside JSON string
 *  values are stripped too (QC2g fixture) — the cleaner is brace-blind.
 *  QC3  Fence strip: the fence regex (three-backtick run, optional json lang
 *  tag, trailing whitespace, global + case-insensitive) then a bare
 *  three-backtick regex. json / bare / JSON / Json fences all removed.
 *  QUIRK: a stray fence embedded inside a reasoning string value is
 *  removed too (QC3f fixture) — the cleaner is string-value-blind.
 *  QC4  Brace extraction: indexOf of the open brace FIRST + lastIndexOf of
 *  the close brace LAST, gate end <= start -> null. Leading close brace
 *  skipped; TRAILING close brace -> slice spans both -> JSON.parse throws
 *  -> null; TWO objects -> null; nested object OK; top-level ARRAY OK
 *  (braces inside the array).
 *  QC5  probability: Number() coercion then STRICT open band (0,1) — '0.55'
 *  and ' 0.55 ' coerce OK; '0x10' -> NaN -> null; null -> 0 -> null;
 *  true -> 1 -> null; false/[]/'' -> 0 -> null; [0.5] -> 0.5 -> KEPT;
 *  {} -> NaN -> null; 0/-0/1 -> null; 0.0001/0.9999/1e-7 KEPT (no
 *  rounding — 0.55555 passes through verbatim).
 *  QC6  confidence: Number() coercion then INCLUSIVE band [0,1] — 0 and 1 KEPT
 *  (asymmetric with probability!); '0.8' coerces; null -> 0 KEPT; true ->
 *  1 KEPT; false -> 0 KEPT; missing -> NaN -> null; Infinity -> null.
 *  QC7  reasoning: non-string OR empty-after-trim -> 'No reasoning provided';
 *  '  x  ' -> 'x' (trimmed); 42/null/{}/[]/true all -> default.
 *  QC8  Output shape: EXACTLY 3 keys in FIXED order [probability, confidence,
 *  reasoning]; extra input keys DROPPED; key order independent of input
 *  key order; values NOT re-rounded.
 *  QC9  Endpoint: llmUrl with trailing slashes stripped + '/chat/completions'
 *  appended. Captured EAGERLY at createQwenCalibrator time (mutating
 *  opts.llmUrl afterwards does NOT change the endpoint).
 *  QC10 Primary request body: EXACT keys [model, messages, temperature,
 *  max_tokens] = {temperature: 0.2, max_tokens: 4096}; messages =
 *  [system, user] in that order; method POST; Content-Type json;
 *  AbortSignal.timeout(90_000). System prompt = EXACTLY 7 fixed lines.
 *  QC11 Fallback: fires ONLY when primary returns null via UNPARSEABLE content
 *  (or missing choices/message.content). Fallback body = primary keys +
 *  chat_template_kwargs {enable_thinking:false}, temperature 0.1,
 *  max_tokens 512; system+user messages IDENTICAL to primary. QUIRK:
 *  non-OK status ALSO returns null -> fallback DOES fire (2 calls, 2
 *  warns). But a THROWN fetch error or thrown resp.json() is caught
 *  OUTSIDE the retry -> NO fallback (1 call).
 *  QC12 Prompt: date line 'Current UTC date: YYYY-MM-DD' from now ?? Date.now()
 *  (now=0 -> 1970-01-01); YES/NO prices toFixed(4); micro-parts
 *  bid/ask/spread toFixed(3), 1h/24h/7d = (x*100).toFixed(1)+'%' — ZERO
 *  values KEPT (0 is truthy as a string), null/undefined OMITTED; volume/
 *  liquidity Math.round (0.4 -> 0, -3.2 -> -3); endDateIso ?? 'unspecified';
 *  headlines ONLY when length > 0, line '- [source, pubDate] title'
 *  (pubDate falsy -> '- [source] title'); rules = description with
 *  whitespace collapsed + trimmed + sliced to 800 chars — empty/
 *  whitespace description -> line OMITTED; final filter(Boolean).join.
 *  QC13 Runtime boundaries: missing description/yesPrice/noPrice THROW TypeError
 *  (toFixed/replace on undefined) BEFORE any fetch — NOT caught (the throw
 *  happens outside the try). Missing question -> 'Question: undefined' (no
 *  throw). NaN yesPrice -> 'NaN' in prompt (no guard).
 *  QC14 Purity & reuse: market object never mutated; calibrator reusable across
 *  markets (system prompt + endpoint stable); opts.llmModel read LAZILY
 *  per call (mutating opts.llmModel after creation DOES change the model —
 *  asymmetric with the eagerly-captured llmUrl).
 *  QC15 Export contract: module exports EXACTLY [createQwenCalibrator,
 *  parseCalibrationJson] — no default; barrel qwen-batch-runner re-exports
 *  both REFERENCE-IDENTICAL.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  parseCalibrationJson,
  createQwenCalibrator,
} from '../qwen-batch-runner-calibration';
import * as calibModule from '../qwen-batch-runner-calibration';
import * as barrel from '../qwen-batch-runner';
import { logger } from '../../../shared/utils/logger';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

// ─── char-code builders (no literal reasoning-tag sequence in this file) ────
const LT = String.fromCharCode(60); // '<'
const GT = String.fromCharCode(62); // '>'
const thinkOpen = (word = 'think') => `${LT}${word}${GT}`;
const thinkClose = (word = 'think') => `${LT}/${word}${GT}`;
const wrapThink = (inner: string, word = 'think') =>
  `${thinkOpen(word)}${inner}${thinkClose(word)}`;

const GOOD = '{"probability": 0.5, "confidence": 0.7, "reasoning": "ok"}';

function llmResponse(content: string) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
  };
}

function makeMarket(overrides: Partial<GammaBinaryMarket> = {}): GammaBinaryMarket {
  return {
    conditionId: '0xcid',
    question: 'Will BTC close above $100k?',
    description: 'Resolves YES on binance close.',
    yesPrice: 0.32,
    noPrice: 0.68,
    volume24hr: 50_000,
    liquidity: 20_000,
    endDateIso: '2026-01-31T00:00:00Z',
    ...overrides,
  };
}

/** Stub fetch, recording (url, opts) per call. */
function stubFetch(impl: (i: number, url: string, opts: RequestInit) => unknown | Promise<unknown>) {
  const calls: Array<{ url: string; opts: RequestInit }> = [];
  vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
    calls.push({ url, opts });
    return impl(calls.length - 1, url, opts) as ReturnType<NonNullable<typeof globalThis.fetch>>;
  });
  return calls;
}

interface ChatBody {
  model: string;
  messages: Array<{ role: string; content: string }>;
  temperature: number;
  max_tokens: number;
  chat_template_kwargs?: { enable_thinking: boolean };
}
const bodyOf = (opts: RequestInit) => JSON.parse(opts.body as string) as ChatBody;
const userMsgOf = (opts: RequestInit) => bodyOf(opts).messages[1]?.content ?? '';

// --- QC1 input guard ---

describe('QC1 parseCalibrationJson input guard', () => {
  it('QC1a empty string -> null (falsy short-circuit)', () => {
    expect(parseCalibrationJson('')).toBeNull();
  });

  it('QC1b whitespace-only string is truthy but has no braces -> null', () => {
    expect(parseCalibrationJson('   ')).toBeNull();
  });

  it('QC1c non-string inputs all -> null (null/undefined/42/object/array)', () => {
    // @ts-expect-error - runtime guard probe
    expect(parseCalibrationJson(null)).toBeNull();
    // @ts-expect-error - runtime guard probe
    expect(parseCalibrationJson(undefined)).toBeNull();
    // @ts-expect-error - runtime guard probe
    expect(parseCalibrationJson(42)).toBeNull();
    // @ts-expect-error - runtime guard probe
    expect(parseCalibrationJson({})).toBeNull();
    // @ts-expect-error - runtime guard probe
    expect(parseCalibrationJson([])).toBeNull();
  });
});

// --- QC2 reasoning-tag strip (runs FIRST, /gi, non-greedy) ---

describe('QC2 reasoning-tag strip', () => {
  it('QC2a lowercase tag stripped, JSON after it parses', () => {
    const raw = wrapThink('thinking stuff') + GOOD;
    expect(parseCalibrationJson(raw)).toEqual({
      probability: 0.5,
      confidence: 0.7,
      reasoning: 'ok',
    });
  });

  it('QC2b UPPERCASE tag stripped (case-insensitive)', () => {
    const raw = wrapThink('x', 'THINK') + GOOD;
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC2c Mixed-case tag stripped', () => {
    const raw = wrapThink('y', 'Think') + GOOD;
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC2d MULTILINE tag content stripped (crosses newlines)', () => {
    const raw = wrapThink('line1\nline2') + GOOD;
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC2e TWO tag blocks both stripped', () => {
    const raw = wrapThink('a') + 'mid' + wrapThink('b') + GOOD;
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC2f UNCLOSED tag NOT stripped (no closing tag) - JSON still parses', () => {
    const raw = thinkOpen() + 'no json here ' + GOOD;
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC2g QUIRK: tag INSIDE a reasoning string value is stripped too (brace-blind cleaner)', () => {
    const inner = 'a' + wrapThink('inner') + ' b';
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": "' + inner + '"}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('a b');
  });

  it('QC2h NESTED tag (non-greedy) - inner closes first, outer residue has no braces', () => {
    const nested = 'a' + thinkOpen() + 'b' + thinkClose() + 'c';
    const raw = thinkOpen() + nested + thinkClose() + GOOD;
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });
});
// --- QC3 fence stripping ---

describe('QC3 fence strip', () => {
  it('QC3a ```json fence removed', () => {
    const raw = '```json\n' + GOOD + '```\n';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC3b bare ``` fence removed', () => {
    const raw = '```\n' + GOOD + '```\n';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC3c ```JSON uppercase lang removed (case-insensitive)', () => {
    const raw = '```JSON\n' + GOOD + '```\n';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC3d ```Json mixed lang removed', () => {
    const raw = '```Json\n' + GOOD + '```\n';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC3e fence WITHOUT newline separator removed', () => {
    const raw = '```json' + GOOD + '```';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC3f QUIRK: stray fence INSIDE a reasoning string value is removed too', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": "use ```json fences"}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('use fences');
  });
});

// --- QC4 brace extraction ---

describe('QC4 brace extraction (first { .. last })', () => {
  it('QC4a prose around JSON extracted', () => {
    const raw = 'Here: ' + GOOD + ' Hope it helps.';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC4b leading } skipped (indexOf finds first {)', () => {
    const raw = '}' + GOOD;
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC4c TRAILING } -> slice spans both braces -> JSON.parse throws -> null', () => {
    const raw = GOOD + '}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC4d TWO objects -> slice spans both -> null', () => {
    const raw = GOOD + ' {"probability": 0.6, "confidence": 0.8}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC4e single { only -> null', () => {
    expect(parseCalibrationJson('{')).toBeNull();
  });

  it('QC4f single } only -> null', () => {
    expect(parseCalibrationJson('}')).toBeNull();
  });

  it('QC4g }{ reversed -> null', () => {
    expect(parseCalibrationJson('}{')).toBeNull();
  });

  it('QC4h no braces -> null', () => {
    expect(parseCalibrationJson('probability 0.5')).toBeNull();
  });

  it('QC4i nested object inside -> OK (last } is the outer close)', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "meta": {"a": 1}}';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC4j top-level ARRAY -> braces inside array extracted -> OK', () => {
    const raw = '[' + GOOD + ']';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC4k empty object {} -> probability undefined -> NaN -> null', () => {
    expect(parseCalibrationJson('{}')).toBeNull();
  });
});

// --- QC5 probability coercion & STRICT open band (0,1) ---

describe('QC5 probability coercion & open band (0,1)', () => {
  it('QC5 a string "0.55" coerces', () => {
    const raw = '{"probability": "0.55", "confidence": 0.7}';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.55);
  });

  it('QC5 b string " 0.55 " coerces (Number trims)', () => {
    const raw = '{"probability": " 0.55 ", "confidence": 0.7}';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.55);
  });

  it('QC5 c string "0x10" -> NaN -> null', () => {
    const raw = '{"probability": "0x10", "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 d null -> Number(null)=0 -> null', () => {
    const raw = '{"probability": null, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 e true -> Number(true)=1 -> null (band open at 1)', () => {
    const raw = '{"probability": true, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 f false -> Number(false)=0 -> null', () => {
    const raw = '{"probability": false, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 g [] -> Number([])=0 -> null', () => {
    const raw = '{"probability": [], "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 h [0.5] -> Number([0.5])=0.5 -> KEPT', () => {
    const raw = '{"probability": [0.5], "confidence": 0.7}';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.5);
  });

  it('QC5 i {} -> NaN -> null', () => {
    const raw = '{"probability": {}, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 j "" -> Number("")=0 -> null', () => {
    const raw = '{"probability": "", "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 k 0 -> null (open band)', () => {
    const raw = '{"probability": 0, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 l -0 -> null (open band)', () => {
    const raw = '{"probability": -0, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 m 1 -> null (open band)', () => {
    const raw = '{"probability": 1, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 n 0.0001 -> KEPT', () => {
    const raw = '{"probability": 0.0001, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.0001);
  });

  it('QC5 o 0.9999 -> KEPT', () => {
    const raw = '{"probability": 0.9999, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.9999);
  });

  it('QC5 p 1e-7 -> KEPT (no floor)', () => {
    const raw = '{"probability": 1e-7, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)?.probability).toBe(1e-7);
  });

  it('QC5 q NaN literal -> null', () => {
    const raw = '{"probability": NaN, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 r missing -> undefined -> NaN -> null', () => {
    const raw = '{"confidence": 0.7}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC5 s 0.55555 -> KEPT verbatim (no rounding)', () => {
    const raw = '{"probability": 0.55555, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)?.probability).toBe(0.55555);
  });
});

// --- QC6 confidence coercion & INCLUSIVE band [0,1] ---

describe('QC6 confidence coercion & inclusive band [0,1]', () => {
  it('QC6 a 0 -> KEPT (inclusive)', () => {
    const raw = '{"probability": 0.5, "confidence": 0}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(0);
  });

  it('QC6 b 1 -> KEPT (inclusive)', () => {
    const raw = '{"probability": 0.5, "confidence": 1}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(1);
  });

  it('QC6 c -0 -> KEPT (== 0)', () => {
    const raw = '{"probability": 0.5, "confidence": -0}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(-0);
  });

  it('QC6 d 0.0001 -> KEPT', () => {
    const raw = '{"probability": 0.5, "confidence": 0.0001}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(0.0001);
  });

  it('QC6 e 0.9999 -> KEPT', () => {
    const raw = '{"probability": 0.5, "confidence": 0.9999}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(0.9999);
  });

  it('QC6 f string "0.8" coerces', () => {
    const raw = '{"probability": 0.5, "confidence": "0.8"}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(0.8);
  });

  it('QC6 g null -> Number(null)=0 -> KEPT', () => {
    const raw = '{"probability": 0.5, "confidence": null}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(0);
  });

  it('QC6 h true -> Number(true)=1 -> KEPT', () => {
    const raw = '{"probability": 0.5, "confidence": true}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(1);
  });

  it('QC6 i false -> Number(false)=0 -> KEPT', () => {
    const raw = '{"probability": 0.5, "confidence": false}';
    expect(parseCalibrationJson(raw)?.confidence).toBe(0);
  });

  it('QC6 j Infinity -> null', () => {
    const raw = '{"probability": 0.5, "confidence": Infinity}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });

  it('QC6k missing -> undefined -> NaN -> null', () => {
    const raw = '{"probability": 0.5}';
    expect(parseCalibrationJson(raw)).toBeNull();
  });
});

// --- QC7 reasoning default & trim ---

describe('QC7 reasoning default & trim', () => {
  it('QC7 a missing -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

  it('QC7 b empty string -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": ""}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

  it('QC7 c spaces -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": "   "}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

  it('QC7 d newline/tab -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": "\\n\\t"}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

  it('QC7 e "  x  " -> trimmed "x"', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": "  x  "}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('x');
  });

  it('QC7 f number 42 -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": 42}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

  it('QC7 g null -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": null}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

  it('QC7 h object -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": {}}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

  it('QC7 i array -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": []}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

  it('QC7 j true -> default', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": true}';
    expect(parseCalibrationJson(raw)?.reasoning).toBe('No reasoning provided');
  });

});

// --- QC8 output shape ---

describe('QC8 output shape (exactly 3 keys, fixed order)', () => {
  it('QC8a extra input keys DROPPED, key order fixed', () => {
    const raw = '{"probability": 0.5, "confidence": 0.7, "reasoning": "x", "extra": 99, "model": "qwen"}';
    const r = parseCalibrationJson(raw);
    expect(Object.keys(r ?? {})).toEqual(['probability', 'confidence', 'reasoning']);
    expect(r).toEqual({ probability: 0.5, confidence: 0.7, reasoning: 'x' });
  });

  it('QC8b key order independent of input key order', () => {
    const raw = '{"extra": 99, "probability": 0.5, "confidence": 0.7}';
    const r = parseCalibrationJson(raw);
    expect(Object.keys(r ?? {})).toEqual(['probability', 'confidence', 'reasoning']);
    expect(r?.reasoning).toBe('No reasoning provided');
  });

  it('QC8c values NOT re-rounded (0.55555 verbatim)', () => {
    const raw = '{"probability": 0.55555, "confidence": 0.77777}';
    const r = parseCalibrationJson(raw);
    expect(r?.probability).toBe(0.55555);
    expect(r?.confidence).toBe(0.77777);
  });
});
// --- calibrator-side invariants (QC9-QC15) ---

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// --- QC9 endpoint normalization ---

describe('QC9 endpoint normalization', () => {
  it('QC9 a trailing /// stripped', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1///', llmModel: 'm' });
    await cal(makeMarket());
    expect(calls[0].url).toBe('http://h:1/v1/chat/completions');
  });

  it('QC9 b no slash', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1', llmModel: 'm' });
    await cal(makeMarket());
    expect(calls[0].url).toBe('http://h:1/chat/completions');
  });

  it('QC9 c single slash', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/', llmModel: 'm' });
    await cal(makeMarket());
    expect(calls[0].url).toBe('http://h:1/chat/completions');
  });

  it('QC9 d path preserved', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket());
    expect(calls[0].url).toBe('http://h:1/v1/chat/completions');
  });

});

// --- QC10 primary request body shape ---

describe('QC10 primary request body', () => {
  it('QC10a body keys exact order + values', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'qwen3-32b' });
    await cal(makeMarket());
    const body = bodyOf(calls[0].opts);
    expect(Object.keys(body)).toEqual(['model', 'messages', 'temperature', 'max_tokens']);
    expect(body.model).toBe('qwen3-32b');
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(4096);
  });

  it('QC10b messages roles system+user', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket());
    const body = bodyOf(calls[0].opts);
    expect(body.messages.map((x: { role: string }) => x.role)).toEqual(['system', 'user']);
  });

  it('QC10c method POST + JSON content-type header', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket());
    expect(calls[0].opts.method).toBe('POST');
    expect(calls[0].opts.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('QC10d AbortSignal.timeout(90000) wired as signal', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket());
    expect(spy).toHaveBeenCalledWith(90_000);
    expect(calls[0].opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('QC10e system prompt is exactly 7 lines with calibration directives', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket());
    const sys = bodyOf(calls[0].opts).messages[0].content;
    expect(sys.split(String.fromCharCode(10))).toHaveLength(7);
    expect(sys).toContain('calibrated prediction-market superforecaster');
    expect(sys).toContain('confidence >= 0.65');
    expect(sys).toContain('confidence <= 0.45');
    expect(sys).toContain('{"probability": <float 0.01..0.99>, "confidence": <float 0.0..1.0>, "reasoning": "<1-2 concise sentences>"}');
  });
});

// --- QC11 fallback behavior ---

describe('QC11 fallback behavior', () => {
  it('QC11a unparseable primary -> fallback: identical messages, temp 0.1, max_tokens 512, thinking off', async () => {
    const calls = stubFetch((i) => (i === 0 ? llmResponse('no json') : llmResponse(GOOD)));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const res = await cal(makeMarket());
    expect(res?.probability).toBe(0.5);
    expect(calls).toHaveLength(2);
    const b1 = bodyOf(calls[0].opts);
    const b2 = bodyOf(calls[1].opts);
    expect(b2.messages[0].content).toBe(b1.messages[0].content);
    expect(b2.messages[1].content).toBe(b1.messages[1].content);
    expect(b2.temperature).toBe(0.1);
    expect(b2.max_tokens).toBe(512);
    expect(b2.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('QC11b non-OK status -> fallback fires (2 calls) + 2 non-OK warns', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const calls = stubFetch(() => ({ ok: false, status: 429, json: async () => ({}) }));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const res = await cal(makeMarket());
    expect(res).toBeNull();
    expect(calls).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('[QwenBatch] LLM returned non-OK status', { status: 429 });
  });

  it('QC11c thrown fetch -> NO fallback (1 call) + calibration-failed warn', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const calls = stubFetch(() => { throw new Error('network down'); });
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const res = await cal(makeMarket());
    expect(res).toBeNull();
    expect(calls).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[QwenBatch] LLM calibration failed', { market: '0xcid', err: 'network down' });
  });

  it('QC11d resp.json() throws -> NO fallback (1 call) + warn', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const calls = stubFetch(() => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const res = await cal(makeMarket());
    expect(res).toBeNull();
    expect(calls).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('QC11e missing choices -> content ?? empty -> unparseable -> fallback -> null (2 calls)', async () => {
    const calls = stubFetch(() => ({ ok: true, status: 200, json: async () => ({}) }));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const res = await cal(makeMarket());
    expect(res).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('QC11f message.content missing -> ?? empty -> fallback -> verdict from fallback', async () => {
    const calls = stubFetch((i) => (i === 0 ? { ok: true, status: 200, json: async () => ({ choices: [{}] }) } : llmResponse(GOOD)));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const res = await cal(makeMarket());
    expect(res?.probability).toBe(0.5);
    expect(calls).toHaveLength(2);
  });
});
// --- QC12 user prompt construction ---

describe('QC12 user prompt construction', () => {
  it('QC12a date line uses injected now (UTC)', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm', now: Date.UTC(2026, 11, 14, 13, 30, 0) });
    await cal(makeMarket());
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[0]).toBe('Current UTC date: 2026-12-14');
  });

  it('QC12b question line', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket());
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[1]).toBe('Question: Will BTC close above $100k?');
  });

  it('QC12c YES/NO price line toFixed(4)', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ yesPrice: 0.32123456, noPrice: 0.6789 }));
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[2]).toBe('Market YES price: 0.3212 | NO price: 0.6789');
  });

  it('QC12d orderbook & momentum line (bid/ask/spread toFixed(3), changes *100 toFixed(1)%)', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ bestBid: 0.31, bestAsk: 0.33, spread: 0.02, oneHourPriceChange: 0.0125, oneDayPriceChange: -0.005, oneWeekPriceChange: 0 }));
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[3]).toBe('Orderbook & momentum: bid=0.310 | ask=0.330 | spread=0.020 | 1h=1.3% | 24h=-0.5% | 7d=0.0%');
  });

  it('QC12e volume/liquidity Math.round', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ volume24hr: 50123.7, liquidity: 19999.4 }));
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[3]).toBe('24h Volume: $50124 | Liquidity: $19999');
  });

  it('QC12f end date line; null -> unspecified', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ endDateIso: '2026-01-31T00:00:00Z' }));
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[4]).toBe('End date: 2026-01-31T00:00:00Z');
    const calls2 = stubFetch(() => llmResponse(GOOD));
    const cal2 = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal2(makeMarket({ endDateIso: null }));
    expect(userMsgOf(calls2[0].opts).split(String.fromCharCode(10))[4]).toBe('End date: unspecified');
  });

  it('QC12g headlines block only when non-empty', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ headlines: [ { title: 'Fed signals pause', pubDate: '2026-01-10', source: 'Reuters' } ] }));
    const withNews = userMsgOf(calls[0].opts);
    expect(withNews).toContain('Recent news (last 3 days):');
    expect(withNews).toContain('- [Reuters, 2026-01-10] Fed signals pause');
    const calls2 = stubFetch(() => llmResponse(GOOD));
    const cal2 = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal2(makeMarket({ headlines: [] }));
    expect(userMsgOf(calls2[0].opts)).not.toContain('Recent news');
  });

  it('QC12g2 headline with falsy pubDate -> "- [source] title" (no comma)', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ headlines: [ { title: 'CPI cools', pubDate: '', source: 'Bloomberg' } ] }));
    expect(userMsgOf(calls[0].opts)).toContain('- [Bloomberg] CPI cools');
  });

  it('QC12h rules whitespace-collapsed', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ description: 'Resolves  YES   on\nbinance  close.' }));
    expect(userMsgOf(calls[0].opts)).toContain('Resolution context: Resolves YES on binance close.');
  });

  it('QC12i rules capped at exactly 800 chars', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ description: 'x'.repeat(900) }));
    const line = userMsgOf(calls[0].opts).split(String.fromCharCode(10)).find((l) => l.startsWith('Resolution context: '));
    expect(line?.slice('Resolution context: '.length)).toHaveLength(800);
  });

  it('QC12j empty/whitespace description -> NO Resolution context line', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ description: '   ' }));
    expect(userMsgOf(calls[0].opts)).not.toContain('Resolution context');
  });

  it('QC12k null/undefined momentum omitted; 0 KEPT; no micro -> no Orderbook line', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ bestBid: 0, bestAsk: 0, spread: 0, oneHourPriceChange: 0, oneDayPriceChange: null, oneWeekPriceChange: undefined }));
    const line = userMsgOf(calls[0].opts).split(String.fromCharCode(10)).find((l) => l.startsWith('Orderbook & momentum: '));
    expect(line).toBe('Orderbook & momentum: bid=0.000 | ask=0.000 | spread=0.000 | 1h=0.0%');
    const calls2 = stubFetch(() => llmResponse(GOOD));
    const cal2 = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal2(makeMarket({ bestBid: null, bestAsk: null, spread: null, oneHourPriceChange: null, oneDayPriceChange: null, oneWeekPriceChange: null }));
    expect(userMsgOf(calls2[0].opts)).not.toContain('Orderbook & momentum');
  });
});

// --- QC13 runtime boundaries (THROW before fetch) ---

describe('QC13 runtime boundaries', () => {
  it('QC13 a missing description throws', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const m = makeMarket();
    // @ts-expect-error deleting a required field to probe the runtime guard
    delete m.description;
    await expect(cal(m)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('QC13 b missing yesPrice throws', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const m = makeMarket();
    // @ts-expect-error deleting a required field to probe the runtime guard
    delete m.yesPrice;
    await expect(cal(m)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('QC13 c missing noPrice throws', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const m = makeMarket();
    // @ts-expect-error deleting a required field to probe the runtime guard
    delete m.noPrice;
    await expect(cal(m)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('QC13d missing question does NOT throw (renders undefined)', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const m = makeMarket();
    // @ts-expect-error deleting question to probe the no-guard path
    delete m.question;
    const r = await cal(m);
    expect(r?.probability).toBe(0.5);
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[1]).toBe('Question: undefined');
  });

  it('QC13e NaN yesPrice renders NaN in prompt (no guard), still resolves', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket({ yesPrice: NaN }));
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[2]).toBe('Market YES price: NaN | NO price: 0.6800');
  });
});

// --- QC14 purity & reuse ---

describe('QC14 purity & reuse', () => {
  it('QC14a market object is NOT mutated', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    const m = makeMarket();
    const before = JSON.stringify(m);
    await cal(m);
    expect(JSON.stringify(m)).toBe(before);
  });

  it('QC14b calibrator reusable across markets; system+endpoint stable, user differs', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm', now: 1000 });
    await cal(makeMarket());
    await cal(makeMarket({ question: 'second?' }));
    expect(calls).toHaveLength(2);
    const b1 = bodyOf(calls[0].opts);
    const b2 = bodyOf(calls[1].opts);
    expect(b1.messages[0].content).toBe(b2.messages[0].content);
    expect(calls[0].url).toBe(calls[1].url);
    expect(b1.messages[1].content).not.toBe(b2.messages[1].content);
  });

  it('QC14c now=0 -> epoch date line', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm', now: 0 });
    await cal(makeMarket());
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[0]).toBe('Current UTC date: 1970-01-01');
  });

  it('QC14d now omitted -> real Date.now() ISO-date format', async () => {
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator({ llmUrl: 'http://h:1/v1', llmModel: 'm' });
    await cal(makeMarket());
    expect(userMsgOf(calls[0].opts).split(String.fromCharCode(10))[0]).toMatch(/^Current UTC date: \d{4}-\d{2}-\d{2}$/);
  });

  it('QC14e llmUrl captured EAGERLY (opts mutation ignored); llmModel read LAZILY', async () => {
    const opts = { llmUrl: 'http://a:1/v1', llmModel: 'm' };
    const calls = stubFetch(() => llmResponse(GOOD));
    const cal = createQwenCalibrator(opts);
    opts.llmUrl = 'http://b:2/v2';
    opts.llmModel = 'other';
    await cal(makeMarket());
    expect(calls[0].url).toBe('http://a:1/v1/chat/completions');
    expect(bodyOf(calls[0].opts).model).toBe('other');
  });
});

// --- QC15 export contract ---

describe('QC15 export contract', () => {
  it('QC15a module exports EXACTLY the two named functions, no default', () => {
    expect(Object.keys(calibModule).sort()).toEqual(['createQwenCalibrator', 'parseCalibrationJson']);
    expect('default' in calibModule).toBe(false);
  });

  it('QC15b barrel re-exports are reference-identical', () => {
    expect(barrel.parseCalibrationJson).toBe(parseCalibrationJson);
    expect(barrel.createQwenCalibrator).toBe(createQwenCalibrator);
  });
});
