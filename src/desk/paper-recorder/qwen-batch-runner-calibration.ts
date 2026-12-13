/**
 * Qwen Batch Runner — Stage 3 deep Qwen calibration & parsing companion
 * (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts.
 */

import { logger } from '../../shared/utils/logger';
import type {
  CalibrationVerdict,
  GammaBinaryMarket,
} from './qwen-batch-runner-types';

/**
 * Parse JSON verdict from LLM text output. Fail-closed: returns null when JSON
 * is missing, malformed, or outside valid (0,1) probability / [0,1] confidence.
 */
export function parseCalibrationJson(raw: string): CalibrationVerdict | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;

  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    const probability = Number(parsed['probability']);
    const confidence = Number(parsed['confidence']);
    if (!Number.isFinite(probability) || probability <= 0 || probability >= 1) return null;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
    const reasoning =
      typeof parsed['reasoning'] === 'string' && parsed['reasoning'].trim()
        ? parsed['reasoning'].trim()
        : 'No reasoning provided';
    return { probability, confidence, reasoning };
  } catch {
    return null;
  }
}

export function createQwenCalibrator(opts: {
  llmUrl: string;
  llmModel: string;
  now?: number;
}): (market: GammaBinaryMarket) => Promise<CalibrationVerdict | null> {
  const endpoint = `${opts.llmUrl.replace(/\/+$/, '')}/chat/completions`;
  const systemPrompt = [
    'You are a calibrated prediction-market superforecaster.',
    'Keep internal thinking focused (<500 words) so the final JSON is always emitted.',
    'Compare breaking news, structural base rates, deadlines, and resolution wording against live bid/ask pricing.',
    'Only assign confidence >= 0.65 when there is clear analytical, news-driven, or structural mispricing.',
    'When uncertain or fairly priced, anchor near the market YES price and keep confidence <= 0.45.',
    'Respond ONLY with valid JSON in this exact format:',
    '{"probability": <float 0.01..0.99>, "confidence": <float 0.0..1.0>, "reasoning": "<1-2 concise sentences>"}',
  ].join('\n');

  const callModel = async (
    userPrompt: string,
    extraBody: Record<string, unknown>,
  ): Promise<CalibrationVerdict | null> => {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: opts.llmModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.2,
        ...extraBody,
      }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!resp.ok) {
      logger.warn('[QwenBatch] LLM returned non-OK status', { status: resp.status });
      return null;
    }
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return parseCalibrationJson(data.choices?.[0]?.message?.content ?? '');
  };

  return async (market: GammaBinaryMarket): Promise<CalibrationVerdict | null> => {
    const todayIso = new Date(opts.now ?? Date.now()).toISOString().slice(0, 10);
    const rules = market.description.replace(/\s+/g, ' ').trim().slice(0, 800);
    const microParts = [
      market.bestBid != null ? `bid=${market.bestBid.toFixed(3)}` : null,
      market.bestAsk != null ? `ask=${market.bestAsk.toFixed(3)}` : null,
      market.spread != null ? `spread=${market.spread.toFixed(3)}` : null,
      market.oneHourPriceChange != null ? `1h=${(market.oneHourPriceChange * 100).toFixed(1)}%` : null,
      market.oneDayPriceChange != null ? `24h=${(market.oneDayPriceChange * 100).toFixed(1)}%` : null,
      market.oneWeekPriceChange != null ? `7d=${(market.oneWeekPriceChange * 100).toFixed(1)}%` : null,
    ].filter(Boolean);

    const headlineLines =
      market.headlines && market.headlines.length > 0
        ? [
            'Recent news (last 3 days):',
            ...market.headlines.map((h) => `- [${h.source}${h.pubDate ? `, ${h.pubDate}` : ''}] ${h.title}`),
          ]
        : [];

    const userPrompt = [
      `Current UTC date: ${todayIso}`,
      `Question: ${market.question}`,
      `Market YES price: ${market.yesPrice.toFixed(4)} | NO price: ${market.noPrice.toFixed(4)}`,
      microParts.length > 0 ? `Orderbook & momentum: ${microParts.join(' | ')}` : '',
      `24h Volume: $${Math.round(market.volume24hr)} | Liquidity: $${Math.round(market.liquidity)}`,
      `End date: ${market.endDateIso ?? 'unspecified'}`,
      ...headlineLines,
      rules ? `Resolution context: ${rules}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const primary = await callModel(userPrompt, { max_tokens: 4096 });
      if (primary) return primary;

      // Zero-drop fallback if long thinking consumed output budget before JSON
      return await callModel(userPrompt, {
        max_tokens: 512,
        temperature: 0.1,
        chat_template_kwargs: { enable_thinking: false },
      });
    } catch (err) {
      logger.warn('[QwenBatch] LLM calibration failed', {
        market: market.conditionId,
        err: (err as Error).message,
      });
      return null;
    }
  };
}