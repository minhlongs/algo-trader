/**
 * Qwen Batch Runner (Turbo V2) — standalone Polymarket paper-trading scanner.
 *
 * Designed for direct Colab / local OpenAI-compatible Qwen endpoints
 * (default: http://127.0.0.1:8088/v1, model Qwen4-35B-A3B) without requiring
 * Postgres or NATS. Each cycle executes a 2-stage funnel:
 *   0. Settle any resolved open trades in data/paper-trades.db via CLOB API.
 *   1. Parallel multi-page Gamma sweep (300 top-volume active markets) filtered
 *      down to tight-spread binary Yes/No markets, enriched with live breaking
 *      news RSS headlines (15m cache).
 *   2. Fast non-thinking batch triage selecting top `deepK` catalyst markets.
 *   3. Deep 4096-token calibration per finalist (with zero-drop non-thinking
 *      retry fallback) + spread-aware executable ask edge gate + Quarter-Kelly sizing.
 */

import { logger } from '../../shared/utils/logger';
import type { PaperScorecard, PaperStoreStats, SqlitePaperStore } from './sqlite-paper-store';
import {
  resolveOpenPaperTrades,
  type MarketResolutionFetcher,
  type ResolutionReport,
} from './resolution-tracker';
import { inferMarketTheme } from './poly-desk-inspector';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface NewsHeadline {
  title: string;
  pubDate: string;
  source: string;
}

export interface GammaBinaryMarket {
  conditionId: string;
  question: string;
  description: string;
  yesPrice: number;
  noPrice: number;
  volume24hr: number;
  liquidity: number;
  endDateIso: string | null;
  bestBid?: number | null;
  bestAsk?: number | null;
  spread?: number | null;
  oneHourPriceChange?: number | null;
  oneDayPriceChange?: number | null;
  oneWeekPriceChange?: number | null;
  yesTokenId?: string | null;
  noTokenId?: string | null;
  headlines?: NewsHeadline[];
}

export interface CalibrationVerdict {
  probability: number;
  confidence: number;
  reasoning: string;
}

export type EvaluationAction =
  | 'recorded'
  | 'dry-run-signal'
  | 'no-edge'
  | 'low-confidence'
  | 'llm-failed';

export interface MarketEvaluationItem {
  conditionId: string;
  question: string;
  yesPrice: number;
  estimatedProbability: number | null;
  confidence: number | null;
  edge: number | null;
  side: 'YES' | 'NO' | null;
  sizeUsd: number | null;
  action: EvaluationAction;
  reasoning: string;
}

export interface QwenBatchOptions {
  llmUrl?: string;
  llmModel?: string;
  maxMarkets?: number;
  deepK?: number;
  minVolume24h?: number;
  minLiquidity?: number;
  maxSpread?: number;
  minEdge?: number;
  minConfidence?: number;
  maxDaysToExpiry?: number;
  maxOpenPositions?: number;
  bankrollUsd?: number;
  maxTradeUsd?: number;
  minTradeUsd?: number;
  source?: string;
  strategy?: string;
  dryRun?: boolean;
  enableNews?: boolean;
  now?: number;
  marketFetcher?: () => Promise<GammaBinaryMarket[]>;
  newsFetcher?: (market: GammaBinaryMarket) => Promise<NewsHeadline[]>;
  triageRunner?: (markets: GammaBinaryMarket[], deepK: number) => Promise<GammaBinaryMarket[]>;
  llmCalibrator?: (market: GammaBinaryMarket) => Promise<CalibrationVerdict | null>;
  resolutionFetcher?: MarketResolutionFetcher;
}

export interface QwenBatchCycleReport {
  timestamp: string;
  resolution: ResolutionReport;
  openBefore: number;
  openLimitReached: boolean;
  candidatesFetched: number;
  newsEnrichedCount: number;
  triagedCount: number;
  marketsEvaluated: number;
  recorded: number;
  signalsFound: number;
  items: MarketEvaluationItem[];
}

// ─── Defaults ─────────────────────────────────────────────────────────────────

const GAMMA_BASE_URL =
  'https://gamma-api.polymarket.com/markets?closed=false&active=true&order=volume24hr&ascending=false&limit=100';
const GAMMA_OFFSETS = [0, 100, 200];

const DEFAULT_LLM_URL = 'http://127.0.0.1:8088/v1';
const DEFAULT_LLM_MODEL = 'Qwen4-35B-A3B';

const NEWS_CACHE_TTL_MS = 15 * 60_000;
const newsCache = new Map<string, { headlines: NewsHeadline[]; expiresAt: number }>();

const STOP_WORDS = new Set([
  'will', 'the', 'be', 'is', 'are', 'to', 'in', 'on', 'at', 'by', 'before',
  'after', 'of', 'for', 'a', 'an', 'or', 'and', 'there', 'any', 'win', 'again',
]);

function resolveDefaults(opts: QwenBatchOptions) {
  return {
    llmUrl:
      opts.llmUrl ??
      process.env['LLM_QWEN_URL'] ??
      process.env['LLM_PRIMARY_URL'] ??
      DEFAULT_LLM_URL,
    llmModel:
      opts.llmModel ??
      process.env['LLM_QWEN_MODEL'] ??
      process.env['LLM_PRIMARY_MODEL'] ??
      DEFAULT_LLM_MODEL,
    maxMarkets: opts.maxMarkets ?? 24,
    deepK: opts.deepK ?? 8,
    minVolume24h: opts.minVolume24h ?? 10_000,
    minLiquidity: opts.minLiquidity ?? 5_000,
    maxSpread: opts.maxSpread ?? 0.04,
    minEdge: opts.minEdge ?? 0.055,
    minConfidence: opts.minConfidence ?? 0.65,
    maxDaysToExpiry: opts.maxDaysToExpiry ?? 45,
    maxOpenPositions: opts.maxOpenPositions ?? 20,
    bankrollUsd: opts.bankrollUsd ?? 1_000,
    maxTradeUsd: opts.maxTradeUsd ?? 50,
    minTradeUsd: opts.minTradeUsd ?? 10,
    source: opts.source ?? 'qwen',
    strategy: opts.strategy ?? 'qwen-calibration-v1',
    dryRun: opts.dryRun ?? false,
    enableNews: opts.enableNews ?? true,
    now: opts.now ?? Date.now(),
  };
}

// ─── Gamma Market Filtering ───────────────────────────────────────────────────

function parseJsonStringArray(raw: unknown): string[] | null {
  if (Array.isArray(raw)) return raw.map((x) => String(x));
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : null;
  } catch {
    return null;
  }
}

function finiteOrNull(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Filter raw Gamma API market objects down to liquid, tight-spread,
 * non-settled, strictly binary Yes/No markets compatible with CLOB resolution.
 */
export function parseGammaMarkets(
  raw: Array<Record<string, unknown>>,
  opts: Pick<
    QwenBatchOptions,
    'minVolume24h' | 'minLiquidity' | 'maxSpread' | 'maxDaysToExpiry' | 'now'
  > = {},
): GammaBinaryMarket[] {
  const minVolume24h = opts.minVolume24h ?? 10_000;
  const minLiquidity = opts.minLiquidity ?? 5_000;
  const maxSpread = opts.maxSpread ?? 0.04;
  const maxDaysToExpiry = opts.maxDaysToExpiry ?? 45;
  const now = opts.now ?? Date.now();
  const minEndMs = now + 3_600_000;
  const maxEndMs = maxDaysToExpiry > 0 ? now + maxDaysToExpiry * 86_400_000 : Infinity;

  const out: GammaBinaryMarket[] = [];
  for (const m of raw) {
    if (m['closed'] === true) continue;
    const conditionId = typeof m['conditionId'] === 'string' ? m['conditionId'].trim() : '';
    const question = typeof m['question'] === 'string' ? m['question'].trim() : '';
    if (!conditionId || !question) continue;

    // Require strict ["Yes", "No"] binary outcomes so CLOB settlement maps cleanly
    const outcomes = parseJsonStringArray(m['outcomes']);
    if (!outcomes || outcomes.length !== 2) continue;
    if (outcomes[0].trim().toLowerCase() !== 'yes' || outcomes[1].trim().toLowerCase() !== 'no') {
      continue;
    }

    const prices = parseJsonStringArray(m['outcomePrices']);
    if (!prices || prices.length !== 2) continue;
    const yesPrice = parseFloat(prices[0]);
    const noPrice = parseFloat(prices[1]);
    if (
      !Number.isFinite(yesPrice) ||
      !Number.isFinite(noPrice) ||
      yesPrice < 0.06 ||
      yesPrice > 0.94 ||
      noPrice < 0.06 ||
      noPrice > 0.94
    ) {
      continue;
    }

    const volume24hr = Number(m['volume24hr'] ?? 0);
    const liquidity = Number(m['liquidity'] ?? 0);
    if (!Number.isFinite(volume24hr) || volume24hr < minVolume24h) continue;
    if (!Number.isFinite(liquidity) || liquidity < minLiquidity) continue;

    const spread = finiteOrNull(m['spread']);
    if (spread !== null && spread > maxSpread) continue;

    const endStr =
      typeof m['endDate'] === 'string' && m['endDate'].trim()
        ? m['endDate'].trim()
        : typeof m['endDateIso'] === 'string' && m['endDateIso'].trim()
          ? m['endDateIso'].trim()
          : null;

    if (endStr) {
      const endMs = Date.parse(endStr);
      if (!Number.isFinite(endMs) || endMs < minEndMs || endMs > maxEndMs) continue;
    }

    const tokenIds = parseJsonStringArray(m['clobTokenIds']);
    const yesTokenId = tokenIds && tokenIds.length === 2 ? tokenIds[0].trim() : null;
    const noTokenId = tokenIds && tokenIds.length === 2 ? tokenIds[1].trim() : null;

    out.push({
      conditionId,
      question,
      description: typeof m['description'] === 'string' ? m['description'] : '',
      yesPrice,
      noPrice,
      volume24hr,
      liquidity,
      endDateIso: endStr,
      bestBid: finiteOrNull(m['bestBid']),
      bestAsk: finiteOrNull(m['bestAsk']),
      spread,
      oneHourPriceChange: finiteOrNull(m['oneHourPriceChange']),
      oneDayPriceChange: finiteOrNull(m['oneDayPriceChange']),
      oneWeekPriceChange: finiteOrNull(m['oneWeekPriceChange']),
      yesTokenId: yesTokenId || null,
      noTokenId: noTokenId || null,
    });
  }
  return out;
}

export async function fetchLiquidBinaryMarkets(
  opts: Pick<
    QwenBatchOptions,
    'minVolume24h' | 'minLiquidity' | 'maxSpread' | 'maxDaysToExpiry' | 'now'
  > = {},
): Promise<GammaBinaryMarket[]> {
  try {
    const pages = await Promise.allSettled(
      GAMMA_OFFSETS.map(async (offset) => {
        const resp = await fetch(`${GAMMA_BASE_URL}&offset=${offset}`, {
          headers: { 'User-Agent': 'algo-trader/3.1' },
          signal: AbortSignal.timeout(15_000),
        });
        if (!resp.ok) return [] as Array<Record<string, unknown>>;
        const data = (await resp.json()) as unknown;
        return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
      }),
    );

    const seen = new Set<string>();
    const merged: Array<Record<string, unknown>> = [];
    for (const res of pages) {
      if (res.status !== 'fulfilled') continue;
      for (const item of res.value) {
        const cid = typeof item['conditionId'] === 'string' ? item['conditionId'].trim() : '';
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        merged.push(item);
      }
    }

    return parseGammaMarkets(merged, opts);
  } catch (err) {
    logger.warn('[QwenBatch] Gamma API fetch failed', { err: (err as Error).message });
    return [];
  }
}

// ─── Live Breaking News Enrichment (Google News RSS) ──────────────────────────

/** Extract up to 7 meaningful search keywords from a Polymarket question. */
export function extractSearchKeywords(question: string): string {
  const cleaned = question
    .replace(/[^a-zA-Z0-9\s$%-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w.toLowerCase()));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of cleaned) {
    const lower = token.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    unique.push(token);
    if (unique.length >= 7) break;
  }
  return unique.join(' ');
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

export async function fetchMarketNewsHeadlines(
  market: GammaBinaryMarket,
  now = Date.now(),
): Promise<NewsHeadline[]> {
  const keywords = extractSearchKeywords(market.question);
  if (!keywords) return [];

  const cached = newsCache.get(keywords);
  if (cached && cached.expiresAt > now) {
    return cached.headlines;
  }

  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(
    `${keywords} when:3d`,
  )}&hl=en-US&gl=US&ceid=US:en`;

  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(4_500),
    });
    if (!resp.ok) return [];
    const xml = await resp.text();
    const itemBlocks = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
    const headlines: NewsHeadline[] = [];
    for (const block of itemBlocks.slice(0, 4)) {
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
      const pubMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
      const srcMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
      const title = titleMatch ? decodeXmlEntities(titleMatch[1]) : '';
      if (!title) continue;
      headlines.push({
        title,
        pubDate: pubMatch ? decodeXmlEntities(pubMatch[1]) : '',
        source: srcMatch ? decodeXmlEntities(srcMatch[1]) : 'Google News',
      });
    }
    newsCache.set(keywords, { headlines, expiresAt: now + NEWS_CACHE_TTL_MS });
    return headlines;
  } catch {
    return [];
  }
}

async function enrichMarketsWithNews(
  markets: GammaBinaryMarket[],
  fetcher: (m: GammaBinaryMarket) => Promise<NewsHeadline[]>,
  concurrency = 6,
): Promise<number> {
  if (markets.length === 0) return 0;
  let idx = 0;
  let enriched = 0;
  const worker = async () => {
    while (idx < markets.length) {
      const current = markets[idx++];
      try {
        const headlines = await fetcher(current);
        current.headlines = headlines;
        if (headlines.length > 0) enriched++;
      } catch {
        current.headlines = [];
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, markets.length) }, () => worker()),
  );
  return enriched;
}

// ─── Stage 2: Fast Non-Thinking Batch Triage ──────────────────────────────────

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

// ─── Stage 3: Deep Qwen Calibration & Parsing ─────────────────────────────────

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

// ─── Spread-Aware Executable Pricing & Quarter-Kelly Sizing ───────────────────

export function computeExecutableEntry(
  market: GammaBinaryMarket,
  estProbability: number,
): { side: 'YES' | 'NO'; entryPrice: number; pWin: number; netEdge: number } {
  const side: 'YES' | 'NO' = estProbability > market.yesPrice ? 'YES' : 'NO';

  if (side === 'YES') {
    const execPrice =
      market.bestAsk != null &&
      market.bestAsk >= market.yesPrice &&
      market.bestAsk - market.yesPrice <= 0.04 &&
      market.bestAsk < 0.96
        ? market.bestAsk
        : market.yesPrice;
    const pWin = estProbability;
    return { side, entryPrice: execPrice, pWin, netEdge: pWin - execPrice };
  }

  const noAsk =
    market.bestBid != null &&
    market.bestBid <= market.yesPrice &&
    market.yesPrice - market.bestBid <= 0.04
      ? Number((1 - market.bestBid).toFixed(4))
      : market.noPrice;
  const execPrice = noAsk > 0.04 && noAsk < 0.96 ? noAsk : market.noPrice;
  const pWin = 1 - estProbability;
  return { side, entryPrice: execPrice, pWin, netEdge: pWin - execPrice };
}

/**
 * Compute Quarter-Kelly stake in USD for buying YES or NO at `entryPrice` with
 * estimated win probability `pWin`. Returns 0 if expected value is non-positive.
 */
export function computeQuarterKellySize(
  pWin: number,
  entryPrice: number,
  bankrollUsd: number,
  minTradeUsd = 10,
  maxTradeUsd = 50,
): number {
  if (!(pWin > 0 && pWin < 1) || !(entryPrice > 0 && entryPrice < 1) || !(bankrollUsd > 0)) {
    return 0;
  }
  const fullKelly = (pWin - entryPrice) / (1 - entryPrice);
  if (!(fullKelly > 0)) return 0;
  const rawSize = bankrollUsd * 0.25 * fullKelly;
  const clamped = Math.min(maxTradeUsd, Math.max(minTradeUsd, rawSize));
  return Math.round(clamped * 100) / 100;
}

// ─── Cycle Runner ─────────────────────────────────────────────────────────────

export async function runQwenBatchCycle(
  store: SqlitePaperStore,
  opts: QwenBatchOptions = {},
): Promise<QwenBatchCycleReport> {
  const cfg = resolveDefaults(opts);
  const resolution = await resolveOpenPaperTrades(store, {
    fetcher: opts.resolutionFetcher,
    now: cfg.now,
  });

  const openBefore = store.countOpen();
  const remainingSlots = Math.max(0, cfg.maxOpenPositions - openBefore);
  const baseReport: QwenBatchCycleReport = {
    timestamp: new Date(cfg.now).toISOString(),
    resolution,
    openBefore,
    openLimitReached: remainingSlots === 0,
    candidatesFetched: 0,
    newsEnrichedCount: 0,
    triagedCount: 0,
    marketsEvaluated: 0,
    recorded: 0,
    signalsFound: 0,
    items: [],
  };

  if (remainingSlots === 0) {
    return baseReport;
  }

  const fetched = opts.marketFetcher
    ? await opts.marketFetcher()
    : await fetchLiquidBinaryMarkets(cfg);
  baseReport.candidatesFetched = fetched.length;

  const candidates = fetched
    .filter((m) => !store.hasOpenTradeForMarket(m.conditionId))
    .slice(0, cfg.maxMarkets);

  // Skip live Google News HTTP calls during offline unit tests where marketFetcher is injected
  const shouldFetchNews =
    cfg.enableNews &&
    (opts.newsFetcher !== undefined || opts.marketFetcher === undefined);
  if (shouldFetchNews && candidates.length > 0) {
    const nFetcher =
      opts.newsFetcher ?? ((m: GammaBinaryMarket) => fetchMarketNewsHeadlines(m, cfg.now));
    baseReport.newsEnrichedCount = await enrichMarketsWithNews(candidates, nFetcher);
  }

  const triageFn =
    opts.triageRunner ?? createFastTriageRunner({ llmUrl: cfg.llmUrl, llmModel: cfg.llmModel });
  const finalists =
    candidates.length > cfg.deepK ? await triageFn(candidates, cfg.deepK) : candidates;
  baseReport.triagedCount = finalists.length;

  const calibrator =
    opts.llmCalibrator ??
    createQwenCalibrator({ llmUrl: cfg.llmUrl, llmModel: cfg.llmModel, now: cfg.now });

  let openSlotsUsed = 0;
  for (const m of finalists) {
    if (openSlotsUsed >= remainingSlots) break;

    const est = await calibrator(m);
    baseReport.marketsEvaluated++;

    if (!est) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: null,
        confidence: null,
        edge: null,
        side: null,
        sizeUsd: null,
        action: 'llm-failed',
        reasoning: 'LLM returned null/invalid JSON',
      });
      continue;
    }

    const exec = computeExecutableEntry(m, est.probability);
    const displayEdge = Math.max(0, exec.netEdge);

    if (est.confidence < cfg.minConfidence) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: est.probability,
        confidence: est.confidence,
        edge: displayEdge,
        side: null,
        sizeUsd: null,
        action: 'low-confidence',
        reasoning: est.reasoning,
      });
      continue;
    }

    if (exec.netEdge < cfg.minEdge) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: est.probability,
        confidence: est.confidence,
        edge: displayEdge,
        side: null,
        sizeUsd: null,
        action: 'no-edge',
        reasoning: est.reasoning,
      });
      continue;
    }

    const sizeUsd = computeQuarterKellySize(
      exec.pWin,
      exec.entryPrice,
      cfg.bankrollUsd,
      cfg.minTradeUsd,
      cfg.maxTradeUsd,
    );

    if (sizeUsd <= 0) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: est.probability,
        confidence: est.confidence,
        edge: displayEdge,
        side: exec.side,
        sizeUsd: 0,
        action: 'no-edge',
        reasoning: est.reasoning,
      });
      continue;
    }

    baseReport.signalsFound++;
    if (cfg.dryRun) {
      baseReport.items.push({
        conditionId: m.conditionId,
        question: m.question,
        yesPrice: m.yesPrice,
        estimatedProbability: est.probability,
        confidence: est.confidence,
        edge: displayEdge,
        side: exec.side,
        sizeUsd,
        action: 'dry-run-signal',
        reasoning: est.reasoning,
      });
      continue;
    }

    const id = `qwen-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    store.record({
      id,
      marketId: m.conditionId,
      side: exec.side,
      sizeUsd,
      entryPrice: exec.entryPrice,
      strategy: cfg.strategy,
      source: cfg.source,
      confidence: est.confidence,
      estProb: est.probability,
      thesis: est.reasoning,
      theme: inferMarketTheme(m.question, m.description),
      createdAt: cfg.now,
    });
    baseReport.recorded++;
    openSlotsUsed++;

    baseReport.items.push({
      conditionId: m.conditionId,
      question: m.question,
      yesPrice: m.yesPrice,
      estimatedProbability: est.probability,
      confidence: est.confidence,
      edge: displayEdge,
      side: exec.side,
      sizeUsd,
      action: 'recorded',
      reasoning: est.reasoning,
    });
  }

  return baseReport;
}

// ─── Zero-KV-Eviction Market Radar ────────────────────────────────────────────

export type CryptoSpotSnapshot = Record<string, number>;

export interface MarketRadarCandidate extends GammaBinaryMarket {
  catalystScore: number;
  theme: string;
}

export interface MarketRadarOptions extends QwenBatchOptions {
  topK?: number;
  spotFetcher?: () => Promise<CryptoSpotSnapshot>;
}

export interface MarketRadarReport {
  timestamp: string;
  spotPrices: CryptoSpotSnapshot;
  resolution: ResolutionReport;
  stats: PaperStoreStats;
  scorecard: PaperScorecard;
  openCount: number;
  maxOpenPositions: number;
  candidatesFetched: number;
  newsEnrichedCount: number;
  candidates: MarketRadarCandidate[];
}

/**
 * Fetch live crypto USD spot prices from Coinbase public spot endpoint in parallel.
 * Fails gracefully per symbol (omitting unavailable feeds) so offline runs keep going.
 */
export async function fetchCryptoSpotPrices(
  symbols: string[] = ['BTC', 'ETH', 'SOL'],
): Promise<CryptoSpotSnapshot> {
  const results = await Promise.allSettled(
    symbols.map(async (rawSym) => {
      const sym = rawSym.trim().toUpperCase();
      const resp = await fetch(`https://api.coinbase.com/v2/prices/${encodeURIComponent(sym)}-USD/spot`, {
        headers: { 'User-Agent': 'algo-trader/3.1' },
        signal: AbortSignal.timeout(3_500),
      });
      if (!resp.ok) return null;
      const body = (await resp.json()) as { data?: { amount?: string } };
      const price = Number(body?.data?.amount);
      if (!Number.isFinite(price) || price <= 0) return null;
      return { sym, price };
    }),
  );

  const out: CryptoSpotSnapshot = {};
  for (const res of results) {
    if (res.status === 'fulfilled' && res.value) {
      out[res.value.sym] = res.value.price;
    }
  }
  return out;
}

/**
 * Zero-LLM market intelligence briefing: settles resolved positions, fetches
 * live crypto spots + liquid tight-spread Gamma markets + breaking RSS news,
 * ranks by catalyst score, and returns top candidates without touching any LLM slot.
 */
export async function runMarketRadar(
  store: SqlitePaperStore,
  opts: MarketRadarOptions = {},
): Promise<MarketRadarReport> {
  const cfg = resolveDefaults(opts);
  const topK = opts.topK ?? 10;

  const resolution = await resolveOpenPaperTrades(store, {
    fetcher: opts.resolutionFetcher,
    now: cfg.now,
  });

  const [fetched, spotPrices] = await Promise.all([
    opts.marketFetcher ? opts.marketFetcher() : fetchLiquidBinaryMarkets(cfg),
    opts.spotFetcher
      ? opts.spotFetcher().catch(() => ({} as CryptoSpotSnapshot))
      : fetchCryptoSpotPrices(),
  ]);

  const candidates = fetched
    .filter((m) => !store.hasOpenTradeForMarket(m.conditionId))
    .slice(0, cfg.maxMarkets);

  const shouldFetchNews =
    cfg.enableNews &&
    (opts.newsFetcher !== undefined || opts.marketFetcher === undefined);
  const newsEnrichedCount =
    shouldFetchNews && candidates.length > 0
      ? await enrichMarketsWithNews(
          candidates,
          opts.newsFetcher ?? ((m: GammaBinaryMarket) => fetchMarketNewsHeadlines(m, cfg.now)),
        )
      : 0;

  const ranked = candidates
    .map((m) => ({
      ...m,
      catalystScore: computeCatalystScore(m),
      theme: inferMarketTheme(m.question, m.description),
    }))
    .sort((a, b) => b.catalystScore - a.catalystScore)
    .slice(0, Math.max(1, topK));

  const stats = store.stats();
  const scorecard = store.scorecard(cfg.now, 2);
  const openCount = store.countOpen();

  return {
    timestamp: new Date(cfg.now).toISOString(),
    spotPrices,
    resolution,
    stats,
    scorecard,
    openCount,
    maxOpenPositions: cfg.maxOpenPositions,
    candidatesFetched: fetched.length,
    newsEnrichedCount,
    candidates: ranked,
  };
}
