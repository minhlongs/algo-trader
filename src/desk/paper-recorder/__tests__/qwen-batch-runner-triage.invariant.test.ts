/**
 * qwen-batch-runner-triage.invariant.test.ts — Invariant & Property Tests
 * for Stage 2 fast non-thinking batch triage companion
 * (qwen-batch-runner-triage.ts -> computeCatalystScore / createFastTriageRunner).
 *
 * Offline by construction: global `fetch` is stubbed with an offline guard in
 * beforeEach and restored via vi.unstubAllGlobals() in afterEach.
 *
 * Locks down:
 *  TI1  computeCatalystScore: exact formula (news*2 + |1d|*15 + |1h|*25 +
 *       log10(max(1, vol))*0.5), sign symmetry, null/undefined defaults,
 *       volume <= 1 floor clamping to 0, weight hierarchy & monotonicity,
 *       NaN/Infinity propagation, irrelevant-field invariance, and purity.
 *  TI2  Short-circuit & deepK boundaries: candidates.length <= deepK returns
 *       exact same array reference with 0 fetch calls; deepK = 0 / negative /
 *       NaN with non-empty candidates still invokes fetch and returns [].
 *  TI3  HTTP request & prompt contract: trailing-slash stripping captured at
 *       factory creation, dynamic opts.llmModel read, POST + JSON header +
 *       AbortSignal, payload fields (max_tokens=512, temperature=0.1,
 *       enable_thinking=false), exact system prompt, and user prompt line
 *       formatting (3-dec yes/spr, 1-dec 1h/24h %, nullish endDateIso, 2-headline
 *       News cap).
 *  TI4  parseSelectedIndices (via runner): LLM order preservation, <think>
 *       stripping (multiline, case-insensitive, multiple, decoy JSON inside),
 *       unclosed <think> tolerance, markdown fence & prose stripping, multiple
 *       top-level JSON objects failing parse -> fallback, Number() coercion &
 *       integer/range filter matrix, cross-type deduplication, and invalid
 *       content fallback.
 *  TI5  Selection cap, catalyst backfill, stable tie-breaking & object identity:
 *       truncation to deepK, LLM picks prioritized before catalyst backfill
 *       without duplication, full fallback on 0 picks, stable sort on ties,
 *       new array wrapper preserving element object references.
 *  TI6  Error & degradation resilience: non-OK HTTP skips resp.json(), async
 *       fetch reject, sync fetch throw, resp.json() reject, and malformed
 *       OpenAI envelopes (null/{}/empty choices) never reject and fall back
 *       to catalyst-score ranking.
 *  TI7  Purity, immutability & multi-call isolation: deep-frozen candidates
 *       never mutated; single runner instance carries zero cross-call state.
 *  TI8  Export contract: module exports exactly [computeCatalystScore,
 *       createFastTriageRunner] (no default, no leaked parseSelectedIndices);
 *       barrel re-export in qwen-batch-runner.ts is reference-identical.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as triageMod from '../qwen-batch-runner-triage';
import {
  computeCatalystScore,
  createFastTriageRunner,
} from '../qwen-batch-runner-triage';
import * as barrel from '../qwen-batch-runner';
import type {
  GammaBinaryMarket,
  NewsHeadline,
} from '../qwen-batch-runner-types';

const FIXED_PUB_DATE = '2026-12-14T12:00:00Z';
const DEFAULT_URL = 'http://127.0.0.1:8088/v1';
const DEFAULT_MODEL = 'Qwen4-35B-A3B';

function makeHeadline(title: string, idx = 1): NewsHeadline {
  return {
    title,
    pubDate: FIXED_PUB_DATE,
    source: `Source-${idx}`,
  };
}

function makeMarket(
  id: string,
  overrides: Partial<GammaBinaryMarket> = {},
): GammaBinaryMarket {
  return {
    conditionId: id,
    question: `Will ${id} resolve YES?`,
    description: `Description for ${id}`,
    yesPrice: 0.5,
    noPrice: 0.5,
    volume24hr: 100,
    liquidity: 10_000,
    endDateIso: '2026-12-31',
    spread: 0.02,
    oneHourPriceChange: 0,
    oneDayPriceChange: 0,
    headlines: [],
    ...overrides,
  };
}

function makeOkJsonResponse(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
  } as unknown as Response;
}

function makeCompletionResponse(content: unknown): Response {
  return makeOkJsonResponse({
    choices: [{ message: { content } }],
  });
}

function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val);
    }
  }
  return obj;
}

interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    max_tokens: number;
    temperature: number;
    chat_template_kwargs: { enable_thinking: boolean };
  };
}

function stubFetchWithCapture(response: Response): {
  spy: ReturnType<typeof vi.fn>;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const parsedBody = JSON.parse(String(init?.body ?? '{}')) as CapturedRequest['body'];
    requests.push({ url, init: init ?? {}, body: parsedBody });
    return response;
  });
  vi.stubGlobal('fetch', spy);
  return { spy, requests };
}

beforeEach(() => {
  // Offline guard: any unexpected live network call fails loudly.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Offline guard: unexpected live fetch call');
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ============================================================================
// TI1: computeCatalystScore
// ============================================================================

describe('TI1 — computeCatalystScore invariants', () => {
  it('TI1a: matches exact formula news*2 + |1d|*15 + |1h|*25 + log10(max(1,vol))*0.5', () => {
    const m = makeMarket('m-exact', {
      headlines: [makeHeadline('A', 1), makeHeadline('B', 2), makeHeadline('C', 3)],
      oneDayPriceChange: -0.04,
      oneHourPriceChange: 0.02,
      volume24hr: 10_000, // log10(10_000) = 4 -> *0.5 = 2
    });
    // 3*2 + 0.04*15 + 0.02*25 + 4*0.5 = 6 + 0.6 + 0.5 + 2 = 9.1
    expect(computeCatalystScore(m)).toBeCloseTo(9.1, 12);
  });

  it('TI1b: sign symmetry on oneDayPriceChange and oneHourPriceChange', () => {
    const pos = makeMarket('pos', {
      oneDayPriceChange: 0.12,
      oneHourPriceChange: 0.07,
      volume24hr: 1_000,
    });
    const neg = makeMarket('neg', {
      oneDayPriceChange: -0.12,
      oneHourPriceChange: -0.07,
      volume24hr: 1_000,
    });
    expect(computeCatalystScore(pos)).toBe(computeCatalystScore(neg));
  });

  it('TI1c: null/undefined optional fields contribute 0', () => {
    const m = makeMarket('minimal', {
      headlines: undefined,
      oneDayPriceChange: null,
      oneHourPriceChange: undefined,
      volume24hr: 1,
    });
    expect(computeCatalystScore(m)).toBe(0);
  });

  it('TI1d: volume24hr <= 1 clamps via Math.max(1, vol) to volScore = 0', () => {
    for (const vol of [1, 0.5, 0, -0, -1, -1_000_000]) {
      const m = makeMarket(`vol-${vol}`, {
        headlines: [],
        oneDayPriceChange: 0,
        oneHourPriceChange: 0,
        volume24hr: vol,
      });
      expect(computeCatalystScore(m)).toBe(0);
    }
  });

  it('TI1e: weight hierarchy 1h (25) > 1d (15) > news (2) > log10(vol) (0.5) and strict monotonicity', () => {
    const base = makeMarket('base', { volume24hr: 1 });
    const with1h = makeMarket('1h', { volume24hr: 1, oneHourPriceChange: 0.1 }); // 2.5
    const with1d = makeMarket('1d', { volume24hr: 1, oneDayPriceChange: 0.1 }); // 1.5
    const withNews = makeMarket('news', { volume24hr: 1, headlines: [makeHeadline('X')] }); // 2.0
    const withVol = makeMarket('vol', { volume24hr: 100 }); // 1.0

    expect(computeCatalystScore(with1h)).toBeGreaterThan(computeCatalystScore(withNews));
    expect(computeCatalystScore(withNews)).toBeGreaterThan(computeCatalystScore(with1d));
    expect(computeCatalystScore(with1d)).toBeGreaterThan(computeCatalystScore(withVol));
    expect(computeCatalystScore(withVol)).toBeGreaterThan(computeCatalystScore(base));
  });

  it('TI1f: non-finite inputs propagate NaN / Infinity without throwing', () => {
    expect(
      Number.isNaN(computeCatalystScore(makeMarket('nan-vol', { volume24hr: Number.NaN }))),
    ).toBe(true);
    expect(
      Number.isNaN(computeCatalystScore(makeMarket('nan-1d', { oneDayPriceChange: Number.NaN }))),
    ).toBe(true);
    expect(
      Number.isNaN(computeCatalystScore(makeMarket('nan-1h', { oneHourPriceChange: Number.NaN }))),
    ).toBe(true);
    expect(
      computeCatalystScore(makeMarket('inf-vol', { volume24hr: Number.POSITIVE_INFINITY })),
    ).toBe(Number.POSITIVE_INFINITY);
  });

  it('TI1g: irrelevant market fields have zero effect on catalyst score', () => {
    const a = makeMarket('a', {
      yesPrice: 0.05,
      noPrice: 0.95,
      liquidity: 1,
      spread: 0.001,
      oneWeekPriceChange: 0.9,
      endDateIso: null,
      volume24hr: 1_000,
    });
    const b = makeMarket('b', {
      yesPrice: 0.95,
      noPrice: 0.05,
      liquidity: 9_999_999,
      spread: 0.5,
      oneWeekPriceChange: -0.9,
      endDateIso: '2030-01-01',
      volume24hr: 1_000,
    });
    expect(computeCatalystScore(a)).toBe(computeCatalystScore(b));
  });

  it('TI1h: pure on deep-frozen market input', () => {
    const m = deepFreeze(
      makeMarket('frozen', {
        headlines: [makeHeadline('Frozen headline')],
        oneDayPriceChange: 0.05,
        oneHourPriceChange: -0.02,
        volume24hr: 100,
      }),
    );
    expect(() => computeCatalystScore(m)).not.toThrow();
    expect(computeCatalystScore(m)).toBeCloseTo(2 + 0.75 + 0.5 + 1, 12);
  });
});

// ============================================================================
// TI2: Short-circuit & deepK boundary semantics
// ============================================================================

describe('TI2 — short-circuit and deepK boundaries', () => {
  it('TI2a: candidates.length < deepK returns exact same reference with 0 fetch calls', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const candidates = [makeMarket('m1'), makeMarket('m2')];
    const out = await runner(candidates, 5);

    expect(out).toBe(candidates);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('TI2b: candidates.length === deepK returns exact same reference with 0 fetch calls', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const candidates = [makeMarket('m1'), makeMarket('m2'), makeMarket('m3')];
    const out = await runner(candidates, 3);

    expect(out).toBe(candidates);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('TI2c: empty candidates with deepK=0 or deepK=3 returns exact same reference with 0 fetch calls', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const empty: GammaBinaryMarket[] = [];

    expect(await runner(empty, 0)).toBe(empty);
    expect(await runner(empty, 3)).toBe(empty);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('TI2d: deepK=0 with non-empty candidates invokes fetch and returns new empty array []', async () => {
    const { spy } = stubFetchWithCapture(makeCompletionResponse('{"selected": [1, 2]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const candidates = [makeMarket('m1'), makeMarket('m2')];

    const out = await runner(candidates, 0);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(out).toEqual([]);
    expect(out).not.toBe(candidates);
  });

  it('TI2e: negative deepK with non-empty candidates invokes fetch and returns []', async () => {
    const { spy } = stubFetchWithCapture(makeCompletionResponse('{"selected": [1, 2]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const candidates = [makeMarket('m1'), makeMarket('m2')];

    const out = await runner(candidates, -1);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(out).toEqual([]);
  });

  it('TI2f: NaN deepK with non-empty candidates invokes fetch and returns []', async () => {
    const { spy } = stubFetchWithCapture(makeCompletionResponse('{"selected": [1]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const candidates = [makeMarket('m1'), makeMarket('m2')];

    const out = await runner(candidates, Number.NaN);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(out).toEqual([]);
  });
});

// ============================================================================
// TI3: HTTP request & prompt serialization contract
// ============================================================================

describe('TI3 — HTTP request and prompt contract', () => {
  it('TI3a: strips 0, 1, or multiple trailing slashes from llmUrl when building endpoint', async () => {
    const candidates = [makeMarket('m1'), makeMarket('m2')];
    const urls = [
      'http://127.0.0.1:8088/v1',
      'http://127.0.0.1:8088/v1/',
      'http://127.0.0.1:8088/v1///',
    ];

    for (const llmUrl of urls) {
      const { requests } = stubFetchWithCapture(makeCompletionResponse('{"selected": [1]}'));
      const runner = createFastTriageRunner({ llmUrl, llmModel: DEFAULT_MODEL });
      await runner(candidates, 1);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe('http://127.0.0.1:8088/v1/chat/completions');
    }
  });

  it('TI3b: endpoint is captured at factory creation, while opts.llmModel is read at call time', async () => {
    const opts = { llmUrl: 'http://initial:8088/v1/', llmModel: 'model-v1' };
    const runner = createFastTriageRunner(opts);
    opts.llmUrl = 'http://mutated:9999/v2';
    opts.llmModel = 'model-v2';

    const { requests } = stubFetchWithCapture(makeCompletionResponse('{"selected": [1]}'));
    await runner([makeMarket('m1'), makeMarket('m2')], 1);

    expect(requests[0].url).toBe('http://initial:8088/v1/chat/completions');
    expect(requests[0].body.model).toBe('model-v2');
  });

  it('TI3c: sends POST with JSON content-type, non-aborted AbortSignal, and exact LLM params', async () => {
    const { requests } = stubFetchWithCapture(makeCompletionResponse('{"selected": [2]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: 'qwen-test' });
    await runner([makeMarket('m1'), makeMarket('m2'), makeMarket('m3')], 2);

    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req.init.method).toBe('POST');
    expect(req.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(req.init.signal).toBeInstanceOf(AbortSignal);
    expect(req.init.signal?.aborted).toBe(false);

    expect(Object.keys(req.body).sort()).toEqual([
      'chat_template_kwargs',
      'max_tokens',
      'messages',
      'model',
      'temperature',
    ]);
    expect(req.body.model).toBe('qwen-test');
    expect(req.body.max_tokens).toBe(512);
    expect(req.body.temperature).toBe(0.1);
    expect(req.body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(req.body.messages).toHaveLength(2);
    expect(req.body.messages[0].role).toBe('system');
    expect(req.body.messages[1].role).toBe('user');
  });

  it('TI3d: system prompt matches exact 3-line template with deepK', async () => {
    const { requests } = stubFetchWithCapture(makeCompletionResponse('{"selected": [1]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    await runner([makeMarket('m1'), makeMarket('m2'), makeMarket('m3')], 2);

    expect(requests[0].body.messages[0].content).toBe(
      [
        'You triage prediction markets to select candidates for deep probability analysis.',
        'Pick up to 2 1-based market indices showing the strongest news catalysts, recent price moves, or likely mispricing.',
        'Respond ONLY with JSON: {"selected": [1, 3, ...]}',
      ].join('\n'),
    );
  });

  it('TI3e: user prompt formats numbers, nulls, empty endDateIso, and 2-headline News cap exactly', async () => {
    const { requests } = stubFetchWithCapture(makeCompletionResponse('{"selected": [1]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const candidates: GammaBinaryMarket[] = [
      makeMarket('c1', {
        question: 'Q1 full',
        yesPrice: 0.6254,
        spread: 0.0156,
        oneHourPriceChange: 0.0345,
        oneDayPriceChange: -0.1234,
        endDateIso: '2026-12-31',
        headlines: [
          makeHeadline('First', 1),
          makeHeadline('Second', 2),
          makeHeadline('Third omitted', 3),
        ],
      }),
      makeMarket('c2', {
        question: 'Q2 nulls',
        yesPrice: 0.5,
        spread: null,
        oneHourPriceChange: null,
        oneDayPriceChange: undefined,
        endDateIso: null,
        headlines: undefined,
      }),
      makeMarket('c3', {
        question: 'Q3 zeros and empty end',
        yesPrice: 0,
        spread: 0,
        oneHourPriceChange: 0,
        oneDayPriceChange: 0,
        endDateIso: '',
        headlines: [makeHeadline('', 1)],
      }),
    ];

    await runner(candidates, 1);

    const lines = requests[0].body.messages[1].content.split('\n');
    expect(lines).toEqual([
      '1. yes=0.625 spr=0.016 1h=3.5% 24h=-12.3% end=2026-12-31 | Q1 full | News: First / Second',
      '2. yes=0.500 spr=n/a 1h=n/a 24h=n/a end=? | Q2 nulls',
      '3. yes=0.000 spr=0.000 1h=0.0% 24h=0.0% end= | Q3 zeros and empty end',
    ]);
  });
});

// ============================================================================
// TI4: parseSelectedIndices behavior (exercised via runner)
// ============================================================================

describe('TI4 — parseSelectedIndices parsing and coercion invariants', () => {
  const mkPool = (): GammaBinaryMarket[] => [
    makeMarket('m1', { volume24hr: 10_000 }), // highest catalyst
    makeMarket('m2', { volume24hr: 1_000 }),
    makeMarket('m3', { volume24hr: 100 }),
    makeMarket('m4', { volume24hr: 1 }), // lowest catalyst
  ];

  it('TI4a: preserves exact LLM selection order (non-ascending)', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"selected": [4, 2]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const pool = mkPool();

    const out = await runner(pool, 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm2']);
  });

  it('TI4b: strips multiline, case-insensitive, multiple <think> blocks including decoy JSON', async () => {
    const content = [
      '<THINK>\nMaybe {"selected": [1, 2]}?\n</THINK>',
      '<think>Actually let us reconsider {"selected": [1]}</think>',
      '{"selected": [4, 3]}',
    ].join('\n');
    stubFetchWithCapture(makeCompletionResponse(content));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const out = await runner(mkPool(), 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm3']);
  });

  it('TI4c: unclosed <think> tag still allows extracting trailing JSON object', async () => {
    const content = '<think>unfinished thought\n{"selected": [4, 3]}';
    stubFetchWithCapture(makeCompletionResponse(content));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const out = await runner(mkPool(), 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm3']);
  });

  it('TI4d: strips markdown code fences (json/JSON/bare) and surrounding prose', async () => {
    const variants = [
      '```json\n{"selected": [4, 3]}\n```',
      '```JSON\n{"selected": [4, 3]}\n```',
      '```\n{"selected": [4, 3]}\n```',
      'Top picks are: {"selected": [4, 3]} — good luck!',
    ];

    for (const raw of variants) {
      stubFetchWithCapture(makeCompletionResponse(raw));
      const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
      const out = await runner(mkPool(), 2);
      expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm3']);
    }
  });

  it('TI4e: two separate JSON objects span invalid slice -> falls back to catalyst ranking', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"note": 1} {"selected": [4, 3]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const out = await runner(mkPool(), 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m1', 'm2']);
  });

  it('TI4f: Number() coercion accepts numeric strings, true->1, [4]->4, 2.0 and rejects floats/0/neg/OOB/falsy', async () => {
    const content = JSON.stringify({
      selected: [
        0,
        -1,
        5, // > maxIdx (4)
        1.5,
        false, // Number(false) = 0 -> rejected
        null, // Number(null) = 0 -> rejected
        '', // Number('') = 0 -> rejected
        [], // Number([]) = 0 -> rejected
        'abc', // NaN -> rejected
        ' 4 ', // coerced -> 4
        [3], // Number([3]) = 3 -> accepted
        2.0, // integer -> 2
        true, // Number(true) = 1 -> accepted
      ],
    });
    stubFetchWithCapture(makeCompletionResponse(content));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const out = await runner(mkPool(), 3);
    expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm3', 'm2']);
  });

  it('TI4g: true coerces to 1 via Number(true) === 1', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"selected": [4, true]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const out = await runner(mkPool(), 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm1']);
  });

  it('TI4h: deduplicates repeated indices across types without wasting deepK slots', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"selected": [4, "4", 4.0, [4], 3]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const out = await runner(mkPool(), 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm3']);
  });

  it('TI4i: non-array selected, missing selected, malformed JSON, empty or non-string content fall back to catalyst ranking', async () => {
    const invalidContents: unknown[] = [
      '{"selected": "4"}',
      '{"selected": 4}',
      '{"selected": null}',
      '{}',
      '{"selected": [4, 3',
      'no braces at all',
      '}{',
      '',
      null,
      undefined,
      12345,
    ];

    for (const content of invalidContents) {
      stubFetchWithCapture(makeCompletionResponse(content));
      const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
      const out = await runner(mkPool(), 2);
      expect(out.map((m) => m.conditionId)).toEqual(['m1', 'm2']);
    }
  });
});

// ============================================================================
// TI5: Selection cap, backfill, tie-breaking & object identity
// ============================================================================

describe('TI5 — selection cap, catalyst backfill, tie-breaking and identity', () => {
  it('TI5a: truncates over-selection to first deepK valid LLM picks in LLM order', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"selected": [4, 2, 1, 3]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const pool = [
      makeMarket('m1', { volume24hr: 100_000 }),
      makeMarket('m2', { volume24hr: 10 }),
      makeMarket('m3', { volume24hr: 10_000 }),
      makeMarket('m4', { volume24hr: 1 }),
    ];

    const out = await runner(pool, 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm2']);
  });

  it('TI5b: partial LLM selection puts LLM picks first, backfills remaining by catalyst DESC without duplicates', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"selected": [4]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const pool = [
      makeMarket('m1', { volume24hr: 10 }), // score 0.5
      makeMarket('m2', { volume24hr: 100_000, headlines: [makeHeadline('Hot')] }), // score 4.5 (highest)
      makeMarket('m3', { volume24hr: 1_000, oneHourPriceChange: 0.05 }), // score 2.75 (2nd)
      makeMarket('m4', { volume24hr: 1 }), // score 0 (lowest, picked by LLM)
      makeMarket('m5', { volume24hr: 100 }), // score 1.0
    ];

    const out = await runner(pool, 3);
    expect(out.map((m) => m.conditionId)).toEqual(['m4', 'm2', 'm3']);
  });

  it('TI5c: already-picked high-catalyst market is never duplicated during backfill', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"selected": [1]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const pool = [
      makeMarket('m1', { volume24hr: 1_000_000, headlines: [makeHeadline('Top')] }),
      makeMarket('m2', { volume24hr: 10 }),
      makeMarket('m3', { volume24hr: 10_000 }),
    ];

    const out = await runner(pool, 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m1', 'm3']);
  });

  it('TI5d: stable tie-breaking preserves original candidate input order on equal catalyst scores', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"selected": []}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const pool = [
      makeMarket('first', { volume24hr: 100 }),
      makeMarket('second', { volume24hr: 100 }),
      makeMarket('third', { volume24hr: 100 }),
      makeMarket('fourth', { volume24hr: 100 }),
    ];

    const out = await runner(pool, 3);
    expect(out.map((m) => m.conditionId)).toEqual(['first', 'second', 'third']);
  });

  it('TI5e: returns a new array containing exact same market object references (no cloning)', async () => {
    stubFetchWithCapture(makeCompletionResponse('{"selected": [3]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const pool = [
      makeMarket('m1', { volume24hr: 10_000 }),
      makeMarket('m2', { volume24hr: 100 }),
      makeMarket('m3', { volume24hr: 1 }),
    ];

    const out = await runner(pool, 2);
    expect(out).not.toBe(pool);
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(pool[2]);
    expect(out[1]).toBe(pool[0]);
  });
});

// ============================================================================
// TI6: Error & degradation resilience
// ============================================================================

describe('TI6 — error and degradation resilience', () => {
  const mkRankedPool = (): GammaBinaryMarket[] => [
    makeMarket('low', { volume24hr: 1 }),
    makeMarket('high', { volume24hr: 100_000, headlines: [makeHeadline('Spike')] }),
    makeMarket('mid', { volume24hr: 1_000 }),
  ];

  it('TI6a: non-OK HTTP status skips resp.json() and falls back to catalyst ranking', async () => {
    const jsonSpy = vi.fn(async () => ({ choices: [{ message: { content: '{"selected":[1]}' } }] }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503, json: jsonSpy }) as unknown as Response),
    );

    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const out = await runner(mkRankedPool(), 2);

    expect(jsonSpy).not.toHaveBeenCalled();
    expect(out.map((m) => m.conditionId)).toEqual(['high', 'mid']);
  });

  it('TI6b: async fetch rejection (network error / timeout) falls back cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('Timed out', 'TimeoutError');
      }),
    );

    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const out = await runner(mkRankedPool(), 2);
    expect(out.map((m) => m.conditionId)).toEqual(['high', 'mid']);
  });

  it('TI6c: synchronous fetch throw is caught and falls back cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('sync transport failure');
      }),
    );

    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const out = await runner(mkRankedPool(), 2);
    expect(out.map((m) => m.conditionId)).toEqual(['high', 'mid']);
  });

  it('TI6d: resp.json() rejection falls back cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError('Unexpected end of JSON input');
            },
          }) as unknown as Response,
      ),
    );

    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
    const out = await runner(mkRankedPool(), 2);
    expect(out.map((m) => m.conditionId)).toEqual(['high', 'mid']);
  });

  it('TI6e: malformed OpenAI response envelopes fall back cleanly without rejecting', async () => {
    const envelopes: unknown[] = [
      null,
      {},
      { choices: [] },
      { choices: [{}] },
      { choices: [{ message: {} }] },
    ];

    for (const envelope of envelopes) {
      stubFetchWithCapture(makeOkJsonResponse(envelope));
      const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });
      const out = await runner(mkRankedPool(), 2);
      expect(out.map((m) => m.conditionId)).toEqual(['high', 'mid']);
    }
  });
});

// ============================================================================
// TI7: Purity, immutability & multi-call isolation
// ============================================================================

describe('TI7 — purity, immutability and multi-call isolation', () => {
  it('TI7a: deep-frozen candidates array and markets are never mutated across LLM-pick and fallback paths', async () => {
    const pool = deepFreeze([
      makeMarket('m1', { volume24hr: 1, headlines: [makeHeadline('H1')] }),
      makeMarket('m2', { volume24hr: 10_000, headlines: [makeHeadline('H2')] }),
      makeMarket('m3', { volume24hr: 100 }),
    ]);
    const snapshot = JSON.stringify(pool);

    stubFetchWithCapture(makeCompletionResponse('{"selected": [3]}'));
    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const out = await runner(pool, 2);
    expect(out.map((m) => m.conditionId)).toEqual(['m3', 'm2']);
    expect(JSON.stringify(pool)).toBe(snapshot);
  });

  it('TI7b: single runner instance maintains zero state across sequential calls', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(makeCompletionResponse('{"selected": [3]}'))
      .mockResolvedValueOnce(makeCompletionResponse('{"selected": [1, 2]}'));
    vi.stubGlobal('fetch', fetchSpy);

    const runner = createFastTriageRunner({ llmUrl: DEFAULT_URL, llmModel: DEFAULT_MODEL });

    const poolA = [
      makeMarket('a1', { volume24hr: 100 }),
      makeMarket('a2', { volume24hr: 10 }),
      makeMarket('a3', { volume24hr: 1 }),
    ];
    const poolB = [
      makeMarket('b1', { volume24hr: 1 }),
      makeMarket('b2', { volume24hr: 10 }),
      makeMarket('b3', { volume24hr: 100 }),
    ];

    const resA = await runner(poolA, 1);
    const resB = await runner(poolB, 2);

    expect(resA.map((m) => m.conditionId)).toEqual(['a3']);
    expect(resB.map((m) => m.conditionId)).toEqual(['b1', 'b2']);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

// ============================================================================
// TI8: Export contract
// ============================================================================

describe('TI8 — export contract', () => {
  it('TI8a: module exports exactly [computeCatalystScore, createFastTriageRunner] with no default export', () => {
    expect(Object.keys(triageMod).sort()).toEqual([
      'computeCatalystScore',
      'createFastTriageRunner',
    ]);
    expect('default' in triageMod).toBe(false);
    expect('parseSelectedIndices' in triageMod).toBe(false);
  });

  it('TI8b: barrel qwen-batch-runner.ts re-exports are reference-identical', () => {
    expect(barrel.computeCatalystScore).toBe(computeCatalystScore);
    expect(barrel.createFastTriageRunner).toBe(createFastTriageRunner);
  });
});
