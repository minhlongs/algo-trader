/**
 * Qwen Batch Runner — Stage 2 fast non-thinking batch triage companion
 * (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts.
 */

import type { GammaBinaryMarket } from './qwen-batch-runner-types';

export function computeCatalystScore(m: GammaBinaryMarket): number {
  const newsBoost = (m.headlines?.length ?? 0) * 2;
  const dayMove = Math.abs(m.oneDayPriceChange ?? 0) * 15;
  const hourMove = Math.abs(m.oneHourPriceChange ?? 0) * 25;
  const volScore = Math.log10(Math.max(1, m.volume24hr)) * 0.5;
  return newsBoost + dayMove + hourMove + volScore;
}

function parseSelectedIndices(raw: string, maxIdx: number): number[] {
  if (!raw || typeof raw !== 'string') return [];
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { selected?: unknown[] };
    if (!Array.isArray(parsed.selected)) return [];
    const seen = new Set<number>();
    const indices: number[] = [];
    for (const val of parsed.selected) {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 1 && n <= maxIdx && !seen.has(n)) {
        seen.add(n);
        indices.push(n);
      }
    }
    return indices;
  } catch {
    return [];
  }
}

export function createFastTriageRunner(opts: { llmUrl: string; llmModel: string }) {
  const endpoint = `${opts.llmUrl.replace(/\/+$/, '')}/chat/completions`;

  return async (candidates: GammaBinaryMarket[], deepK: number): Promise<GammaBinaryMarket[]> => {
    if (candidates.length <= deepK) return candidates;

    const lines = candidates.map((m, idx) => {
      const news = (m.headlines ?? [])
        .slice(0, 2)
        .map((h) => h.title)
        .join(' / ');
      const h1 = m.oneHourPriceChange != null ? `${(m.oneHourPriceChange * 100).toFixed(1)}%` : 'n/a';
      const d1 = m.oneDayPriceChange != null ? `${(m.oneDayPriceChange * 100).toFixed(1)}%` : 'n/a';
      const spr = m.spread != null ? m.spread.toFixed(3) : 'n/a';
      return `${idx + 1}. yes=${m.yesPrice.toFixed(3)} spr=${spr} 1h=${h1} 24h=${d1} end=${m.endDateIso ?? '?'} | ${m.question}${news ? ` | News: ${news}` : ''}`;
    });

    const systemPrompt = [
      'You triage prediction markets to select candidates for deep probability analysis.',
      `Pick up to ${deepK} 1-based market indices showing the strongest news catalysts, recent price moves, or likely mispricing.`,
      'Respond ONLY with JSON: {"selected": [1, 3, ...]}',
    ].join('\n');

    let pickedIndices: number[] = [];
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: opts.llmModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: lines.join('\n') },
          ],
          max_tokens: 512,
          temperature: 0.1,
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(25_000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        pickedIndices = parseSelectedIndices(
          data.choices?.[0]?.message?.content ?? '',
          candidates.length,
        );
      }
    } catch {
      pickedIndices = [];
    }

    const pickedSet = new Set(pickedIndices.slice(0, deepK).map((i) => i - 1));
    const result: GammaBinaryMarket[] = [];
    for (const zeroIdx of pickedSet) {
      result.push(candidates[zeroIdx]);
    }

    if (result.length < deepK) {
      const remaining = candidates
        .map((m, idx) => ({ m, idx, score: computeCatalystScore(m) }))
        .filter((x) => !pickedSet.has(x.idx))
        .sort((a, b) => b.score - a.score);
      for (const item of remaining) {
        if (result.length >= deepK) break;
        result.push(item.m);
      }
    }

    return result.slice(0, deepK);
  };
}