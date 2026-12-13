/**
 * EVERGREEN-TEST-QWEN-BATCH-RUNNER-TRIAGE
 *
 * Deterministic unit coverage for the Stage-2 fast non-thinking triage
 * companion `qwen-batch-runner-triage.ts` (computeCatalystScore +
 * createFastTriageRunner).
 *
 * Every external dependency is stubbed:
 *   - `fetch` is stubbed via `vi.stubGlobal('fetch', ...)` so no live LLM
 *     endpoint is ever reached
 *   - no paper store, no KV, no OOS fixtures are touched, so these tests
 *     NEVER mutate `data/paper-trades.db` or frozen benchmark fixtures
 *
 * Coverage:
 *   computeCatalystScore:
 *   - baseline with no news, no moves, vol=1 → log10(1)*0.5 = 0
 *   - news boost: +2 per headline
 *   - 24h move contribution: |oneDayPriceChange| * 15 (sign-agnostic)
 *   - 1h move contribution: |oneHourPriceChange| * 25 (sign-agnostic, larger weight)
 *   - volume contribution: log10(max(1, volume24hr)) * 0.5 (floor at 1)
 *   - additive across all four components
 *   parseSelectedIndices (via createFastTriageRunner's LLM response):
 *   - happy path: {"selected": [1, 3]} → picks indices 1 and 3 (1-based)
 *   - strips <think>...</think> reasoning blocks
 *   - strips ```json fenced code blocks
 *   - extracts JSON from surrounding prose (start/end brace scan)
 *   - rejects non-integer / out-of-range / negative indices
 *   - de-duplicates repeated indices
 *   - returns [] on malformed JSON, missing `selected`, or non-array selected
 *   createFastTriageRunner:
 *   - passthrough when candidates.length <= deepK (no fetch)
 *   - trims trailing slashes on llmUrl before appending /chat/completions
 *   - builds candidate lines with 1-based numbering, yes price, spread, 1h/24h pct,
 *     end date, question, and up to 2 headlines joined by ' / '
 *   - falls back to catalyst-score ranking when the LLM returns fewer than deepK
 *     valid picks (fills remaining slots in score order, skipping already-picked)
 *   - caps output at deepK even when the LLM returns more valid picks
 *   - degrades to catalyst-score ranking on fetch throw (offline guard)
 *   - degrades to catalyst-score ranking on non-ok HTTP response
 *   - degrades to catalyst-score ranking when choices/message/content missing
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  computeCatalystScore,
  createFastTriageRunner,
} from '../qwen-batch-runner-triage';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

function mkMarket(
  conditionId: string,
  overrides: Partial<GammaBinaryMarket> = {},
): GammaBinaryMarket {
  return {
    conditionId,
    question: `Will ${conditionId} resolve YES?`,
    description: '',
    yesPrice: 0.5,
    noPrice: 0.5,
    // volume24hr=1 → log10(max(1,1))*0.5 = 0, so component tests isolate cleanly.
    volume24hr: 1,
    liquidity: 500,
    endDateIso: null,
    bestBid: null,
    bestAsk: null,
    spread: null,
    oneHourPriceChange: null,
    oneDayPriceChange: null,
    headlines: [],
    ...overrides,
  };
}

/** Minimal ok-JSON Response stand-in for stubbed fetch. */
function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

/** Build an OpenAI-shaped chat completion response with the given content. */
function chatContent(content: string): Response {
  return okJson({
    choices: [{ message: { content } }],
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('computeCatalystScore', () => {
  it('returns 0 for a baseline market (no news, no moves, volume floor)', () => {
    // newsBoost=0, dayMove=0, hourMove=0, volScore=log10(max(1,1))*0.5=0
    const score = computeCatalystScore(mkMarket('0xbase'));
    expect(score).toBeCloseTo(0, 10);
  });

  it('adds 2 points per headline (newsBoost)', () => {
    const m = mkMarket('0xnews', {
      headlines: [
        { title: 'a', pubDate: '', source: '' },
        { title: 'b', pubDate: '', source: '' },
        { title: 'c', pubDate: '', source: '' },
      ],
    });
    // 3 headlines * 2 = 6
    expect(computeCatalystScore(m)).toBeCloseTo(6, 10);
  });

  it('adds |oneDayPriceChange| * 15 (sign-agnostic)', () => {
    const pos = computeCatalystScore(mkMarket('0xpos', { oneDayPriceChange: 0.1 }));
    const neg = computeCatalystScore(mkMarket('0xneg', { oneDayPriceChange: -0.1 }));
    expect(pos).toBeCloseTo(1.5, 10);
    expect(neg).toBeCloseTo(1.5, 10);
  });

  it('adds |oneHourPriceChange| * 25 (larger weight than day move)', () => {
    const score = computeCatalystScore(mkMarket('0xh', { oneHourPriceChange: 0.04 }));
    // 0.04 * 25 = 1.0
    expect(score).toBeCloseTo(1.0, 10);
  });

  it('adds log10(max(1, volume24hr)) * 0.5 for volume', () => {
    // volume=1000 → log10(1000)=3 → 3*0.5=1.5
    const score = computeCatalystScore(mkMarket('0xv', { volume24hr: 1000 }));
    expect(score).toBeCloseTo(1.5, 10);
  });

  it('floors volume at 1 (volume=0 still contributes log10(1)*0.5=0)', () => {
    const score = computeCatalystScore(mkMarket('0xzero', { volume24hr: 0 }));
    expect(score).toBeCloseTo(0, 10);
  });

  it('is additive across all four components', () => {
    const m = mkMarket('0xall', {
      volume24hr: 100, // log10(100)*0.5 = 1.0
      oneDayPriceChange: 0.02, // 0.02*15 = 0.3
      oneHourPriceChange: -0.01, // |-0.01|*25 = 0.25
      headlines: [
        { title: 'x', pubDate: '', source: '' },
        { title: 'y', pubDate: '', source: '' },
      ], // 2*2 = 4
    });
    // total = 4 + 0.3 + 0.25 + 1.0 = 5.55
    expect(computeCatalystScore(m)).toBeCloseTo(5.55, 10);
  });
});

describe('createFastTriageRunner — passthrough & URL construction', () => {
  it('passes through when candidates.length <= deepK (no fetch)', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('unexpected fetch in passthrough test');
    });
    vi.stubGlobal('fetch', fetchMock);

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [mkMarket('0xa'), mkMarket('0xb')];
    const result = await runner(markets, 3);

    expect(result).toEqual(markets);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('trims trailing slashes on llmUrl before appending /chat/completions', async () => {
    let capturedUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        capturedUrl = url;
        return chatContent('{"selected": [1]}');
      }),
    );

    const runner = createFastTriageRunner({
      llmUrl: 'http://llm.local///',
      llmModel: 'test',
    });
    await runner([mkMarket('0x1'), mkMarket('0x2')], 1);

    expect(capturedUrl).toBe('http://llm.local/chat/completions');
  });
});

describe('createFastTriageRunner — candidate line formatting', () => {
  it('builds lines with 1-based numbering, yes price, spread, 1h/24h pct, end date, question, and up to 2 headlines', async () => {
    let userContent = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        userContent = body.messages.find((m) => m.role === 'user')?.content ?? '';
        return chatContent('{"selected": [1]}');
      }),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0xa', {
        yesPrice: 0.65,
        spread: 0.02,
        oneHourPriceChange: 0.015,
        oneDayPriceChange: -0.03,
        endDateIso: '2026-12-31T00:00:00Z',
        question: 'Will BTC close above $100k?',
        headlines: [
          { title: 'BTC rally', pubDate: '', source: '' },
          { title: 'ETF inflows', pubDate: '', source: '' },
          { title: 'ignored third', pubDate: '', source: '' },
        ],
      }),
      mkMarket('0xb', {
        yesPrice: 0.4,
        spread: null,
        oneHourPriceChange: null,
        oneDayPriceChange: null,
        endDateIso: null,
        question: 'Will ETH close below $3k?',
        headlines: [],
      }),
    ];

    await runner(markets, 1);

    const lines = userContent.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('1. yes=0.650');
    expect(lines[0]).toContain('spr=0.020');
    expect(lines[0]).toContain('1h=1.5%');
    expect(lines[0]).toContain('24h=-3.0%');
    expect(lines[0]).toContain('end=2026-12-31T00:00:00Z');
    expect(lines[0]).toContain('Will BTC close above $100k?');
    expect(lines[0]).toContain('News: BTC rally / ETF inflows');
    expect(lines[0]).not.toContain('ignored third');
    expect(lines[1]).toContain('2. yes=0.400');
    expect(lines[1]).toContain('spr=n/a');
    expect(lines[1]).toContain('1h=n/a');
    expect(lines[1]).toContain('24h=n/a');
    expect(lines[1]).toContain('end=?');
    expect(lines[1]).not.toContain('News:');
  });
});

describe('createFastTriageRunner — LLM response parsing', () => {
  it('parses happy-path JSON {"selected": [1, 3]} and picks indices 1 and 3', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => chatContent('{"selected": [1, 3]}')),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0x1'),
      mkMarket('0x2'),
      mkMarket('0x3'),
      mkMarket('0x4'),
    ];
    const result = await runner(markets, 2);

    // 1-based indices 1 and 3 → 0-based 0 and 2
    expect(result).toHaveLength(2);
    expect(result[0].conditionId).toBe('0x1');
    expect(result[1].conditionId).toBe('0x3');
  });

  it('strips <think>...</think> reasoning blocks before parsing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        chatContent('<think>Let me analyze...</think>{"selected": [2]}'),
      ),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const result = await runner(
      [mkMarket('0xa'), mkMarket('0xb'), mkMarket('0xc')],
      1,
    );
    expect(result[0].conditionId).toBe('0xb');
  });

  it('strips ```json fenced code blocks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        chatContent('```json\n{"selected": [1]}\n```'),
      ),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const result = await runner(
      [mkMarket('0xa'), mkMarket('0xb'), mkMarket('0xc')],
      1,
    );
    expect(result[0].conditionId).toBe('0xa');
  });

  it('extracts JSON from surrounding prose (start/end brace scan)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        chatContent('Sure! Here is my pick: {"selected": [2]} Hope that helps!'),
      ),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const result = await runner(
      [mkMarket('0xa'), mkMarket('0xb'), mkMarket('0xc')],
      1,
    );
    expect(result[0].conditionId).toBe('0xb');
  });

  it('rejects non-integer, out-of-range, and negative indices', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        chatContent('{"selected": [1.5, 0, 5, -1, 2]}'),
      ),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0xa'),
      mkMarket('0xb'),
      mkMarket('0xc'),
      mkMarket('0xd'),
    ];
    // Only 1.5 (non-integer), 0 (below 1), 5 (above maxIdx=4), -1 (negative) rejected.
    // Only 2 is valid → picks 0xb.
    const result = await runner(markets, 2);
    expect(result[0].conditionId).toBe('0xb');
  });

  it('de-duplicates repeated indices', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => chatContent('{"selected": [2, 2, 2]}')),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const result = await runner(
      [mkMarket('0xa'), mkMarket('0xb'), mkMarket('0xc')],
      2,
    );
    // Only one unique index 2 → 0xb, then fills 1 more from catalyst ranking.
    expect(result[0].conditionId).toBe('0xb');
    expect(result).toHaveLength(2);
  });

  it('returns [] on malformed JSON (falls back to catalyst ranking)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => chatContent('not valid json at all')),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0xa', { volume24hr: 10000 }), // higher score
      mkMarket('0xb', { volume24hr: 100 }),
    ];
    const result = await runner(markets, 1);
    // Malformed → pickedIndices=[], falls back to catalyst ranking → 0xa wins.
    expect(result[0].conditionId).toBe('0xa');
  });

  it('returns [] when `selected` is missing (falls back to catalyst ranking)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => chatContent('{"picks": [1, 2]}')),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const result = await runner(
      [mkMarket('0xa'), mkMarket('0xb'), mkMarket('0xc')],
      1,
    );
    // No `selected` key → [] → catalyst ranking fills deepK.
    expect(result).toHaveLength(1);
  });

  it('returns [] when `selected` is not an array (falls back to catalyst ranking)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => chatContent('{"selected": "1,2,3"}')),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const result = await runner(
      [mkMarket('0xa'), mkMarket('0xb'), mkMarket('0xc')],
      1,
    );
    expect(result).toHaveLength(1);
  });
});

describe('createFastTriageRunner — fallback to catalyst ranking', () => {
  it('fills remaining slots in catalyst-score order when LLM returns fewer than deepK valid picks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => chatContent('{"selected": [3]}')),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0xa', { volume24hr: 100 }), // volScore = log10(100)*0.5 = 1.0
      mkMarket('0xb', { volume24hr: 10000 }), // volScore = log10(10000)*0.5 = 2.0
      mkMarket('0xc', { volume24hr: 1000 }), // volScore = log10(1000)*0.5 = 1.5, picked by LLM
    ];
    const result = await runner(markets, 2);

    // LLM picked index 3 (0xc). deepK=2, so fill 1 more from catalyst ranking.
    // Remaining: 0xa (score 1.0), 0xb (score 2.0). 0xb wins.
    expect(result[0].conditionId).toBe('0xc');
    expect(result[1].conditionId).toBe('0xb');
  });

  it('caps output at deepK even when the LLM returns more valid picks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => chatContent('{"selected": [1, 2, 3, 4]}')),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0xa'),
      mkMarket('0xb'),
      mkMarket('0xc'),
      mkMarket('0xd'),
    ];
    const result = await runner(markets, 2);

    // LLM returned 4 valid picks, but deepK=2 → slice(0, 2) caps at 2.
    expect(result).toHaveLength(2);
    expect(result[0].conditionId).toBe('0xa');
    expect(result[1].conditionId).toBe('0xb');
  });

  it('degrades to catalyst-score ranking on fetch throw (offline guard)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0xa', { volume24hr: 10000 }), // high score
      mkMarket('0xb', { volume24hr: 100 }),
    ];
    const result = await runner(markets, 1);

    // Fetch threw → pickedIndices=[] → catalyst ranking → 0xa wins.
    expect(result[0].conditionId).toBe('0xa');
  });

  it('degrades to catalyst-score ranking on non-ok HTTP response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0xa', { volume24hr: 10000 }),
      mkMarket('0xb', { volume24hr: 100 }),
    ];
    const result = await runner(markets, 1);

    // Non-ok → pickedIndices stays [] → catalyst ranking → 0xa wins.
    expect(result[0].conditionId).toBe('0xa');
  });

  it('degrades to catalyst-score ranking when choices/message/content missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okJson({ choices: [] })),
    );

    const runner = createFastTriageRunner({ llmUrl: 'http://x', llmModel: 'm' });
    const markets = [
      mkMarket('0xa', { volume24hr: 10000 }),
      mkMarket('0xb', { volume24hr: 100 }),
    ];
    const result = await runner(markets, 1);

    // Missing content → parseSelectedIndices('') → [] → catalyst ranking.
    expect(result[0].conditionId).toBe('0xa');
  });
});