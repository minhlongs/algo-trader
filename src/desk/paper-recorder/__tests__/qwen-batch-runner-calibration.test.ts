/**
 * Unit tests for qwen-batch-runner-calibration.ts
 * (EVERGREEN-TEST-QWEN-BATCH-RUNNER-CALIBRATION)
 *
 * Covers parseCalibrationJson and createQwenCalibrator in isolation.
 * All network access is stubbed via vi.stubGlobal('fetch', ...).
 * No live paper DB or frozen OOS fixtures are touched.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseCalibrationJson, createQwenCalibrator } from '../qwen-batch-runner-calibration';
import type { GammaBinaryMarket, CalibrationVerdict } from '../qwen-batch-runner-types';

// ─── helpers ────────────────────────────────────────────────────────────────

function makeMarket(overrides: Partial<GammaBinaryMarket> = {}): GammaBinaryMarket {
  return {
    conditionId: '0xtest-market',
    question: 'Will the Fed cut rates in January 2026?',
    description: 'Resolves YES if the FOMC lowers the federal funds rate at its January 2026 meeting.',
    yesPrice: 0.32,
    noPrice: 0.68,
    volume24hr: 50_000,
    liquidity: 20_000,
    endDateIso: '2026-01-31T00:00:00Z',
    ...overrides,
  };
}

/** Build a minimal OpenAI-compatible chat completion response. */
function llmResponse(content: string) {
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content } }],
    }),
  };
}

// ─── parseCalibrationJson ────────────────────────────────────────────────────

describe('parseCalibrationJson', () => {
  describe('happy paths', () => {
    it('parses a clean JSON object', () => {
      const result = parseCalibrationJson('{"probability": 0.55, "confidence": 0.80, "reasoning": "Underpriced."}');
      expect(result).toEqual({ probability: 0.55, confidence: 0.80, reasoning: 'Underpriced.' });
    });

    it('parses JSON wrapped in <think> ...  tags', () => {
      const raw = '<think>Let me analyze the market...</think>{"probability": 0.42, "confidence": 0.72, "reasoning": "Market underprices a pause."}';
      const result = parseCalibrationJson(raw);
      expect(result).toEqual({ probability: 0.42, confidence: 0.72, reasoning: 'Market underprices a pause.' });
    });

    it('parses JSON wrapped in markdown code fences', () => {
      const raw = '```json\n{"probability": 0.60, "confidence": 0.90, "reasoning": "Strong mispricing."}\n```';
      const result = parseCalibrationJson(raw);
      expect(result).toEqual({ probability: 0.60, confidence: 0.90, reasoning: 'Strong mispricing.' });
    });

    it('substitutes default reasoning when reasoning field is absent', () => {
      const result = parseCalibrationJson('{"probability": 0.50, "confidence": 0.70}');
      expect(result).toEqual({ probability: 0.50, confidence: 0.70, reasoning: 'No reasoning provided' });
    });

    it('substitutes default reasoning when reasoning is blank', () => {
      const result = parseCalibrationJson('{"probability": 0.50, "confidence": 0.70, "reasoning": "   "}');
      expect(result?.reasoning).toBe('No reasoning provided');
    });

    it('trims whitespace from reasoning', () => {
      const result = parseCalibrationJson('{"probability": 0.50, "confidence": 0.70, "reasoning": "  trimmed  "}');
      expect(result?.reasoning).toBe('trimmed');
    });

    it('accepts boundary values probability=0.01 and confidence=0.0', () => {
      const result = parseCalibrationJson('{"probability": 0.01, "confidence": 0.0, "reasoning": "Low."}');
      expect(result).toEqual({ probability: 0.01, confidence: 0.0, reasoning: 'Low.' });
    });

    it('accepts boundary values probability=0.99 and confidence=1.0', () => {
      const result = parseCalibrationJson('{"probability": 0.99, "confidence": 1.0, "reasoning": "High."}');
      expect(result).toEqual({ probability: 0.99, confidence: 1.0, reasoning: 'High.' });
    });

    it('extracts JSON object from surrounding prose', () => {
      const raw = 'Here is my analysis: {"probability": 0.35, "confidence": 0.65, "reasoning": "Overpriced."} Hope that helps.';
      const result = parseCalibrationJson(raw);
      expect(result).toEqual({ probability: 0.35, confidence: 0.65, reasoning: 'Overpriced.' });
    });
  });

  describe('fail-closed edge cases', () => {
    it('returns null for empty string', () => {
      expect(parseCalibrationJson('')).toBeNull();
    });

    it('returns null for non-string input', () => {
      // @ts-expect-error — testing runtime guard against null input
      expect(parseCalibrationJson(null)).toBeNull();
      // @ts-expect-error — testing runtime guard against undefined input
      expect(parseCalibrationJson(undefined)).toBeNull();
      // @ts-expect-error — testing runtime guard against numeric input
      expect(parseCalibrationJson(42)).toBeNull();
    });

    it('returns null for plain text with no JSON', () => {
      expect(parseCalibrationJson('I think the market is fairly priced.')).toBeNull();
    });

    it('returns null for malformed JSON', () => {
      expect(parseCalibrationJson('{probability: 0.5}')).toBeNull();
    });

    it('returns null when probability is exactly 0', () => {
      expect(parseCalibrationJson('{"probability": 0, "confidence": 0.8}')).toBeNull();
    });

    it('returns null when probability is exactly 1', () => {
      expect(parseCalibrationJson('{"probability": 1, "confidence": 0.8}')).toBeNull();
    });

    it('returns null when probability is negative', () => {
      expect(parseCalibrationJson('{"probability": -0.1, "confidence": 0.8}')).toBeNull();
    });

    it('returns null when probability exceeds 1', () => {
      expect(parseCalibrationJson('{"probability": 1.2, "confidence": 0.8}')).toBeNull();
    });

    it('returns null when confidence is negative', () => {
      expect(parseCalibrationJson('{"probability": 0.5, "confidence": -0.1}')).toBeNull();
    });

    it('returns null when confidence exceeds 1', () => {
      expect(parseCalibrationJson('{"probability": 0.5, "confidence": 1.5}')).toBeNull();
    });

    it('returns null when probability field is missing', () => {
      expect(parseCalibrationJson('{"confidence": 0.8, "reasoning": "test"}')).toBeNull();
    });

    it('returns null when confidence field is missing', () => {
      expect(parseCalibrationJson('{"probability": 0.5, "reasoning": "test"}')).toBeNull();
    });

    it('returns null when probability is NaN', () => {
      expect(parseCalibrationJson('{"probability": "abc", "confidence": 0.8}')).toBeNull();
    });

    it('returns null when confidence is NaN', () => {
      expect(parseCalibrationJson('{"probability": 0.5, "confidence": "high"}')).toBeNull();
    });

    it('returns null when JSON has no closing brace', () => {
      expect(parseCalibrationJson('{"probability": 0.5, "confidence": 0.8')).toBeNull();
    });

    it('returns null when JSON object is missing required fields after brace extraction', () => {
      // '}{"probability": 0.5}' — indexOf('{')=1, lastIndexOf('}')=35, so end>start;
      // returns null because confidence is missing (Number(undefined) → NaN).
      expect(parseCalibrationJson('}{"probability": 0.5}')).toBeNull();
    });
  });
});

// ─── createQwenCalibrator ────────────────────────────────────────────────────

describe('createQwenCalibrator', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns a parsed verdict on successful LLM response', async () => {
    const verdict: CalibrationVerdict = { probability: 0.45, confidence: 0.75, reasoning: 'Mispriced.' };
    vi.stubGlobal('fetch', async () => llmResponse(JSON.stringify(verdict)));

    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    const result = await calibrate(makeMarket());
    expect(result).toEqual(verdict);
  });

  it('calls the correct endpoint URL (strips trailing slashes)', async () => {
    let capturedUrl = '';
    vi.stubGlobal('fetch', async (url: string) => {
      capturedUrl = url;
      return llmResponse('{"probability": 0.5, "confidence": 0.7, "reasoning": "test"}');
    });

    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1///', llmModel: 'qwen2.5' });
    await calibrate(makeMarket());
    expect(capturedUrl).toBe('http://localhost:8080/v1/chat/completions');
  });

  it('returns null when LLM returns non-OK status', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 503, json: async () => ({}) }));

    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    const result = await calibrate(makeMarket());
    expect(result).toBeNull();
  });

  it('retries with fallback (enable_thinking=false, max_tokens=512) when primary returns null', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      bodies.push(opts.body as string);
      if (bodies.length === 1) {
        // Primary call: empty content → parseCalibrationJson returns null
        return llmResponse('');
      }
      // Fallback call: valid verdict
      return llmResponse('{"probability": 0.60, "confidence": 0.85, "reasoning": "Fallback verdict."}');
    });

    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    const result = await calibrate(makeMarket());
    expect(bodies).toHaveLength(2);
    expect(result).toEqual({ probability: 0.60, confidence: 0.85, reasoning: 'Fallback verdict.' });

    // Assert fallback body carries the zero-drop kwargs
    const fallbackBody = JSON.parse(bodies[1]) as Record<string, unknown>;
    expect(fallbackBody['max_tokens']).toBe(512);
    expect(fallbackBody['temperature']).toBe(0.1);
    expect(fallbackBody['chat_template_kwargs']).toEqual({ enable_thinking: false });
  });

  it('returns null when both primary and fallback fail', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500, json: async () => ({}) }));

    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    const result = await calibrate(makeMarket());
    expect(result).toBeNull();
  });

  it('returns null and logs warning when fetch throws (network error)', async () => {
    vi.stubGlobal('fetch', async () => { throw new Error('network down'); });

    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    const result = await calibrate(makeMarket());
    expect(result).toBeNull();
  });

  it('includes market question and YES price in the user prompt', async () => {
    let capturedBody = '';
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      capturedBody = opts.body as string;
      return llmResponse('{"probability": 0.5, "confidence": 0.7, "reasoning": "test"}');
    });

    const market = makeMarket({ question: 'Will BTC reach $100k?', yesPrice: 0.25 });
    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    await calibrate(market);

    const parsed = JSON.parse(capturedBody) as { messages: Array<{ content: string }> };
    const userMsg = parsed.messages[1]?.content ?? '';
    expect(userMsg).toContain('Will BTC reach $100k?');
    expect(userMsg).toContain('0.2500');
  });

  it('includes headline lines when market has headlines', async () => {
    let capturedBody = '';
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      capturedBody = opts.body as string;
      return llmResponse('{"probability": 0.5, "confidence": 0.7, "reasoning": "test"}');
    });

    const market = makeMarket({
      headlines: [
        { title: 'Fed signals pause', pubDate: '2026-01-10', source: 'Reuters' },
        { title: 'CPI cools', pubDate: '', source: 'Bloomberg' },
      ],
    });
    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    await calibrate(market);

    const parsed = JSON.parse(capturedBody) as { messages: Array<{ content: string }> };
    const userMsg = parsed.messages[1]?.content ?? '';
    expect(userMsg).toContain('Fed signals pause');
    expect(userMsg).toContain('Reuters');
    expect(userMsg).toContain('CPI cools');
  });

  it('uses the provided now timestamp for the date line', async () => {
    let capturedBody = '';
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      capturedBody = opts.body as string;
      return llmResponse('{"probability": 0.5, "confidence": 0.7, "reasoning": "test"}');
    });

    const fixedNow = new Date('2026-12-12T12:00:00Z').getTime();
    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5', now: fixedNow });
    await calibrate(makeMarket());

    const parsed = JSON.parse(capturedBody) as { messages: Array<{ content: string }> };
    const userMsg = parsed.messages[1]?.content ?? '';
    expect(userMsg).toContain('2026-12-12');
  });

  it('omits orderbook micro-parts when all are null', async () => {
    let capturedBody = '';
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      capturedBody = opts.body as string;
      return llmResponse('{"probability": 0.5, "confidence": 0.7, "reasoning": "test"}');
    });

    const market = makeMarket({ bestBid: null, bestAsk: null, spread: null, oneHourPriceChange: null, oneDayPriceChange: null, oneWeekPriceChange: null });
    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    await calibrate(market);

    const parsed = JSON.parse(capturedBody) as { messages: Array<{ content: string }> };
    const userMsg = parsed.messages[1]?.content ?? '';
    expect(userMsg).not.toContain('Orderbook & momentum');
  });

  it('includes orderbook micro-parts when bid/ask are present', async () => {
    let capturedBody = '';
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      capturedBody = opts.body as string;
      return llmResponse('{"probability": 0.5, "confidence": 0.7, "reasoning": "test"}');
    });

    const market = makeMarket({ bestBid: 0.31, bestAsk: 0.33, spread: 0.02 });
    const calibrate = createQwenCalibrator({ llmUrl: 'http://localhost:8080/v1', llmModel: 'qwen2.5' });
    await calibrate(market);

    const parsed = JSON.parse(capturedBody) as { messages: Array<{ content: string }> };
    const userMsg = parsed.messages[1]?.content ?? '';
    expect(userMsg).toContain('bid=0.310');
    expect(userMsg).toContain('ask=0.330');
    expect(userMsg).toContain('spread=0.020');
  });
});