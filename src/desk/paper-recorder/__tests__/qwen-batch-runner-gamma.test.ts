/**
 * EVERGREEN-TEST-QWEN-BATCH-RUNNER-GAMMA
 *
 * Deterministic unit coverage for the Gamma market sweep companion
 * `qwen-batch-runner-gamma.ts` (parseGammaMarkets + fetchLiquidBinaryMarkets).
 *
 * parseGammaMarkets is pure (no DB, no network). fetchLiquidBinaryMarkets is
 * exercised with `vi.stubGlobal('fetch', ...)` so every test is offline and
 * deterministic — these tests never touch the live `data/paper-trades.db`,
 * the Gamma API, or frozen OOS fixtures.
 *
 * Coverage:
 *   - happy path: liquid tight-spread binary market passes default filters
 *   - closed / missing conditionId / missing question rejection
 *   - strict ["Yes","No"] binary outcome enforcement (case-insensitive,
 *     trimmed), array vs JSON-string outcomes, malformed JSON rejection
 *   - price band [0.06, 0.94] inclusive bounds for both legs
 *   - minVolume24h / minLiquidity / maxSpread defaults + custom overrides
 *   - spread null (missing) allowed; spread above cap rejected
 *   - endDate / endDateIso fallback, 1h minimum horizon, maxDaysToExpiry
 *     window (incl. 0 = unbounded), invalid date rejection
 *   - clobTokenIds → yesTokenId/noTokenId (trimmed, null when not exactly 2)
 *   - finiteOrNull coercion for bestBid/bestAsk/price-change fields
 *   - description default '' for non-string values
 *   - input purity (no mutation of raw market objects)
 *   - fetchLiquidBinaryMarkets: 3-page merge + conditionId dedupe,
 *     non-ok / non-array / throwing fetch paths all degrade safely
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  parseGammaMarkets,
  fetchLiquidBinaryMarkets,
} from '../qwen-batch-runner-gamma';

const NOW = 1_700_000_000_000; // fixed clock for determinism
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Build a raw Gamma API market object that passes all default filters. */
function makeRawMarket(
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseGammaMarkets (gamma companion)', () => {
  it('accepts a liquid tight-spread binary market with default thresholds', () => {
    const out = parseGammaMarkets([makeRawMarket()], { now: NOW });
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({
      conditionId: 'cid-0001',
      question: 'Will X happen by Friday?',
      description: 'Resolves YES if X happens.',
      yesPrice: 0.5,
      noPrice: 0.5,
      volume24hr: 50_000,
      liquidity: 20_000,
      endDateIso: new Date(NOW + 10 * DAY_MS).toISOString(),
      bestBid: 0.49,
      bestAsk: 0.51,
      spread: 0.02,
      oneHourPriceChange: 0.01,
      oneDayPriceChange: -0.02,
      oneWeekPriceChange: 0.05,
      yesTokenId: 'token-yes',
      noTokenId: 'token-no',
    });
  });

  it('rejects closed markets (strict === true only)', () => {
    expect(parseGammaMarkets([makeRawMarket({ closed: true })], { now: NOW })).toEqual([]);
    // truthy non-boolean values are NOT treated as closed (strict equality)
    expect(parseGammaMarkets([makeRawMarket({ closed: 'true' })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeRawMarket({ closed: 1 })], { now: NOW })).toHaveLength(1);
  });

  it('rejects markets with missing or blank conditionId / question', () => {
    expect(parseGammaMarkets([makeRawMarket({ conditionId: '' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ conditionId: '   ' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ conditionId: 42 })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ question: '' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ question: undefined })], { now: NOW })).toEqual([]);
  });

  it('trims conditionId and question in the output', () => {
    const out = parseGammaMarkets(
      [makeRawMarket({ conditionId: '  cid-0002  ', question: '  Padded?  ' })],
      { now: NOW },
    );
    expect(out[0]?.conditionId).toBe('cid-0002');
    expect(out[0]?.question).toBe('Padded?');
  });

  it('rejects non-binary outcome sets', () => {
    expect(parseGammaMarkets([makeRawMarket({ outcomes: '["Yes", "No", "Maybe"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomes: '["Yes"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomes: '["No", "Yes"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomes: '["Up", "Down"]' })], { now: NOW })).toEqual([]);
  });

  it('accepts case-insensitive trimmed Yes/No outcomes', () => {
    const out = parseGammaMarkets([makeRawMarket({ outcomes: '[" yes ", "NO"]' })], { now: NOW });
    expect(out).toHaveLength(1);
  });

  it('accepts outcomes as a real array and coerces elements to strings', () => {
    const out = parseGammaMarkets(
      [makeRawMarket({ outcomes: ['Yes', 'No'] })],
      { now: NOW },
    );
    expect(out).toHaveLength(1);
    const coerced = parseGammaMarkets(
      [makeRawMarket({ outcomes: [1, 2] })],
      { now: NOW },
    );
    // ["1","2"] is not ["Yes","No"] → rejected
    expect(coerced).toEqual([]);
  });

  it('rejects malformed or non-string outcomes payloads', () => {
    expect(parseGammaMarkets([makeRawMarket({ outcomes: 'not-json' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomes: '{"a":1}' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomes: null })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomes: undefined })], { now: NOW })).toEqual([]);
  });

  it('enforces the inclusive [0.06, 0.94] price band on both legs', () => {
    expect(parseGammaMarkets([makeRawMarket({ outcomePrices: '["0.06", "0.94"]' })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeRawMarket({ outcomePrices: '["0.94", "0.06"]' })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeRawMarket({ outcomePrices: '["0.05", "0.95"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomePrices: '["0.95", "0.05"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomePrices: '["abc", "0.50"]' })], { now: NOW })).toEqual([]);
  });

  it('rejects malformed outcomePrices payloads', () => {
    expect(parseGammaMarkets([makeRawMarket({ outcomePrices: '["0.50"]' })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ outcomePrices: undefined })], { now: NOW })).toEqual([]);
  });

  it('enforces default minVolume24h=10000 and minLiquidity=5000', () => {
    expect(parseGammaMarkets([makeRawMarket({ volume24hr: 10_000, liquidity: 5_000 })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeRawMarket({ volume24hr: 9_999 })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ liquidity: 4_999 })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ volume24hr: undefined })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ liquidity: undefined })], { now: NOW })).toEqual([]);
  });

  it('honors custom minVolume24h / minLiquidity overrides', () => {
    expect(
      parseGammaMarkets([makeRawMarket({ volume24hr: 500, liquidity: 500 })], {
        now: NOW,
        minVolume24h: 100,
        minLiquidity: 100,
      }),
    ).toHaveLength(1);
    expect(
      parseGammaMarkets([makeRawMarket({ volume24hr: 50 })], {
        now: NOW,
        minVolume24h: 100,
        minLiquidity: 100,
      }),
    ).toEqual([]);
  });

  it('rejects spread above maxSpread but allows missing spread and exact cap', () => {
    expect(parseGammaMarkets([makeRawMarket({ spread: 0.04 })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeRawMarket({ spread: 0.041 })], { now: NOW })).toEqual([]);
    expect(parseGammaMarkets([makeRawMarket({ spread: undefined })], { now: NOW })).toHaveLength(1);
    expect(parseGammaMarkets([makeRawMarket({ spread: '' })], { now: NOW })).toHaveLength(1);
    expect(
      parseGammaMarkets([makeRawMarket({ spread: 0.02 })], { now: NOW, maxSpread: 0.01 }),
    ).toEqual([]);
  });

  it('allows markets without an end date (endDateIso null)', () => {
    const out = parseGammaMarkets(
      [makeRawMarket({ endDate: undefined, endDateIso: undefined })],
      { now: NOW },
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.endDateIso).toBeNull();
  });

  it('falls back to endDateIso when endDate is missing or blank', () => {
    const iso = new Date(NOW + 5 * DAY_MS).toISOString();
    const out = parseGammaMarkets(
      [makeRawMarket({ endDate: '   ', endDateIso: iso })],
      { now: NOW },
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.endDateIso).toBe(iso);
  });

  it('rejects markets ending within the 1-hour minimum horizon or past expiry cap', () => {
    expect(
      parseGammaMarkets([makeRawMarket({ endDate: new Date(NOW + HOUR_MS - 1).toISOString() })], { now: NOW }),
    ).toEqual([]);
    // exact 1h boundary is accepted (check is strict <)
    expect(
      parseGammaMarkets([makeRawMarket({ endDate: new Date(NOW + HOUR_MS).toISOString() })], { now: NOW }),
    ).toHaveLength(1);
    expect(
      parseGammaMarkets([makeRawMarket({ endDate: new Date(NOW + 46 * DAY_MS).toISOString() })], { now: NOW }),
    ).toEqual([]);
    expect(
      parseGammaMarkets([makeRawMarket({ endDate: new Date(NOW + 45 * DAY_MS).toISOString() })], { now: NOW }),
    ).toHaveLength(1);
  });

  it('maxDaysToExpiry=0 removes the upper expiry bound', () => {
    const far = new Date(NOW + 400 * DAY_MS).toISOString();
    expect(parseGammaMarkets([makeRawMarket({ endDate: far })], { now: NOW, maxDaysToExpiry: 0 })).toHaveLength(1);
    expect(parseGammaMarkets([makeRawMarket({ endDate: far })], { now: NOW })).toEqual([]);
  });

  it('rejects unparseable end dates', () => {
    expect(parseGammaMarkets([makeRawMarket({ endDate: 'not-a-date' })], { now: NOW })).toEqual([]);
  });

  it('maps clobTokenIds to trimmed yes/no token ids, null when not exactly 2', () => {
    expect(
      parseGammaMarkets([makeRawMarket({ clobTokenIds: '[" tok-y ", " tok-n "]' })], { now: NOW })[0]
        ?.yesTokenId,
    ).toBe('tok-y');
    expect(
      parseGammaMarkets([makeRawMarket({ clobTokenIds: '["only-one"]' })], { now: NOW })[0]?.yesTokenId,
    ).toBeNull();
    expect(
      parseGammaMarkets([makeRawMarket({ clobTokenIds: undefined })], { now: NOW })[0]?.noTokenId,
    ).toBeNull();
  });

  it('coerces optional numeric fields via finiteOrNull (empty/NaN → null)', () => {
    const out = parseGammaMarkets(
      [
        makeRawMarket({
          bestBid: '',
          bestAsk: undefined,
          oneHourPriceChange: 'abc',
          oneDayPriceChange: 0,
          oneWeekPriceChange: null,
        }),
      ],
      { now: NOW },
    );
    expect(out[0]).toMatchObject({
      bestBid: null,
      bestAsk: null,
      oneHourPriceChange: null,
      oneDayPriceChange: 0,
      oneWeekPriceChange: null,
    });
  });

  it('defaults description to empty string for non-string values', () => {
    expect(parseGammaMarkets([makeRawMarket({ description: 42 })], { now: NOW })[0]?.description).toBe('');
    expect(parseGammaMarkets([makeRawMarket({ description: undefined })], { now: NOW })[0]?.description).toBe('');
  });

  it('filters a mixed batch down to only qualifying markets', () => {
    const raw = [
      makeRawMarket({ conditionId: 'good-1' }),
      makeRawMarket({ conditionId: 'closed-1', closed: true }),
      makeRawMarket({ conditionId: 'thin-1', volume24hr: 10 }),
      makeRawMarket({ conditionId: 'wide-1', spread: 0.5 }),
      makeRawMarket({ conditionId: 'nonbinary-1', outcomes: '["Yes", "No", "Draw"]' }),
      makeRawMarket({ conditionId: 'good-2' }),
    ];
    const out = parseGammaMarkets(raw, { now: NOW });
    expect(out.map((m) => m.conditionId)).toEqual(['good-1', 'good-2']);
  });

  it('does not mutate the input raw market objects (purity)', () => {
    const raw = [makeRawMarket()];
    const snapshot = JSON.parse(JSON.stringify(raw));
    parseGammaMarkets(raw, { now: NOW });
    expect(raw).toEqual(snapshot);
  });
});

describe('fetchLiquidBinaryMarkets (gamma companion, stubbed fetch)', () => {
  function jsonResponse(body: unknown, ok = true) {
    return {
      ok,
      json: async () => body,
    } as Response;
  }

  it('fetches 3 offset pages, merges, dedupes by conditionId, and filters', async () => {
    const good = makeRawMarket({ conditionId: 'cid-A' });
    const dup = makeRawMarket({ conditionId: 'cid-A' }); // duplicate across pages
    const other = makeRawMarket({ conditionId: 'cid-B', volume24hr: 1 }); // filtered by liquidity/volume
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('offset=0')) return jsonResponse([good, dup]);
      if (url.includes('offset=100')) return jsonResponse([dup, other]);
      return jsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await fetchLiquidBinaryMarkets({ now: NOW });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(out.map((m) => m.conditionId)).toEqual(['cid-A']);
    // offsets are requested for all three pages
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('offset=0'))).toBe(true);
    expect(urls.some((u) => u.includes('offset=100'))).toBe(true);
    expect(urls.some((u) => u.includes('offset=200'))).toBe(true);
  });

  it('skips items with missing/blank conditionId during merge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse([
          makeRawMarket({ conditionId: '' }),
          makeRawMarket({ conditionId: '  ' }),
          makeRawMarket({ conditionId: 'cid-kept' }),
        ]),
      ),
    );
    const out = await fetchLiquidBinaryMarkets({ now: NOW });
    expect(out.map((m) => m.conditionId)).toEqual(['cid-kept']);
  });

  it('treats non-ok HTTP responses as empty pages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse([makeRawMarket()], false)),
    );
    expect(await fetchLiquidBinaryMarkets({ now: NOW })).toEqual([]);
  });

  it('treats non-array JSON bodies as empty pages', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'rate limited' })));
    expect(await fetchLiquidBinaryMarkets({ now: NOW })).toEqual([]);
  });

  it('degrades to [] when fetch throws (network failure)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    expect(await fetchLiquidBinaryMarkets({ now: NOW })).toEqual([]);
  });

  it('passes filter options through to parseGammaMarkets', async () => {
    const market = makeRawMarket({ volume24hr: 500 }); // below default 10k
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([market])));
    expect(await fetchLiquidBinaryMarkets({ now: NOW })).toEqual([]);
    expect(await fetchLiquidBinaryMarkets({ now: NOW, minVolume24h: 100 })).toHaveLength(1);
  });
});