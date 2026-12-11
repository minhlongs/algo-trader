/**
 * PolyKit Deterministic Desk Inspector — zero-LLM market microstructure,
 * dynamic fee, UMA resolution trap, theme classification, and clean news digest.
 *
 * Keeps all HTTP data extraction deterministic (<1.5KB output) so an interactive
 * 1-slot Colab L4 agent never evicts its own KV cache or floods context with XML.
 */

import {
  calcTakerFee,
  classifyMarketCategory,
  type PolymarketCategory,
} from '../polymarket/polymarket-fee-calculator';
import type { NewsHeadline } from './qwen-batch-runner';

export interface RawBookLevel {
  price: string | number;
  size: string | number;
}

export interface VwapSideSummary {
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  vwapPrice: number | null;
  filledUsd: number;
  filledShares: number;
  unfilledUsd: number;
  sufficientDepth: boolean;
  depthWithin4cUsd: number;
  bidDepthWithin4cUsd: number;
  obi4c: number;
  microPrice: number | null;
  microLeadBps: number;
  executionRegime: 'TAKER_OK' | 'PASSIVE_SNIPER_ONLY';
  slippageBps: number;
  takerFeeRate: number;
  effectiveCostWithFee: number | null;
  minRequiredWinProb: number | null;
}

export interface RawDataApiTrade {
  proxy_wallet?: string;
  side?: string;
  outcome?: string;
  condition_id?: string;
  size?: number | string;
  price?: number | string;
  timestamp?: number | string;
}

export interface MarketTapeSummary {
  tradeCount: number;
  yesAggressiveUsd: number;
  noAggressiveUsd: number;
  tapeImbalance: number;
  whalePrints500Count: number;
  largestPrintUsd: number;
  dominantSide: 'YES' | 'NO' | 'NEUTRAL';
  lastTradeAgeSec: number | null;
}

export interface UmaTrapFlag {
  code: string;
  detail: string;
}

export interface UmaResolutionScan {
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  flags: UmaTrapFlag[];
  theme: string;
}

export interface MarketInspectionReport {
  conditionId: string;
  question: string;
  description: string;
  endDateIso: string | null;
  hoursToExpiry: number | null;
  velocityDays: number | null;
  category: PolymarketCategory;
  theme: string;
  targetSizeUsd: number;
  yesTokenId?: string;
  noTokenId?: string;
  yes: VwapSideSummary;
  no: VwapSideSummary;
  uma: UmaResolutionScan;
  tape: MarketTapeSummary | null;
}

export interface ClobMarketMeta {
  condition_id?: string;
  question?: string;
  description?: string;
  end_date_iso?: string | null;
  closed?: boolean;
  tokens?: Array<{ token_id: string; outcome: string; price?: number }>;
}

export interface InspectMarketOptions {
  sizeUsd?: number;
  now?: number;
  minEdge?: number;
  includeTape?: boolean;
  clobMarketFetcher?: (conditionId: string) => Promise<ClobMarketMeta | null>;
  gammaDescriptionFetcher?: (conditionId: string) => Promise<{ question?: string; description?: string; endDate?: string } | null>;
  clobBookFetcher?: (tokenId: string) => Promise<{ bids?: RawBookLevel[]; asks?: RawBookLevel[] } | null>;
  tapeFetcher?: (conditionId: string) => Promise<RawDataApiTrade[]>;
}

/** Sort bids descending by numeric price — live CLOB returns bids ascending (0.01 first). */
export function computeBestBid(rawBids: RawBookLevel[] = []): number | null {
  const valid = rawBids
    .map((b) => ({ price: Number(b.price), size: Number(b.size) }))
    .filter((b) => Number.isFinite(b.price) && b.price > 0 && b.price < 1 && Number.isFinite(b.size) && b.size > 0)
    .sort((a, b) => b.price - a.price);
  return valid.length > 0 ? Number(valid[0].price.toFixed(4)) : null;
}

/**
 * Walk ask levels sorted ASCENDING by price — live CLOB returns asks descending
 * (0.99 first, bestAsk last), so explicit numeric sorting is mandatory.
 */
export function computeOrderbookVwap(
  rawAsks: RawBookLevel[] = [],
  targetUsd = 50,
  opts: { rawBids?: RawBookLevel[]; category?: PolymarketCategory; minEdge?: number } = {},
): VwapSideSummary {
  const bids = (opts.rawBids ?? [])
    .map((b) => ({ price: Number(b.price), size: Number(b.size) }))
    .filter((b) => Number.isFinite(b.price) && b.price > 0 && b.price < 1 && Number.isFinite(b.size) && b.size > 0)
    .sort((a, b) => b.price - a.price);
  const bestBid = bids.length > 0 ? Number(bids[0].price.toFixed(4)) : null;
  const bidDepthWithin4cUsd =
    bids.length > 0
      ? Number(
          bids
            .filter((b) => b.price >= bids[0].price - 0.040001)
            .reduce((sum, b) => sum + b.price * b.size, 0)
            .toFixed(2),
        )
      : 0;
  const category = opts.category ?? 'politics';
  const minEdge = opts.minEdge ?? 0.05;

  const asks = rawAsks
    .map((a) => ({ price: Number(a.price), size: Number(a.size) }))
    .filter((a) => Number.isFinite(a.price) && a.price > 0 && a.price < 1 && Number.isFinite(a.size) && a.size > 0)
    .sort((a, b) => a.price - b.price);

  if (asks.length === 0 || !(targetUsd > 0)) {
    const emptyObi = bidDepthWithin4cUsd > 0 ? 1 : 0;
    return {
      bestBid,
      bestAsk: null,
      spread: null,
      vwapPrice: null,
      filledUsd: 0,
      filledShares: 0,
      unfilledUsd: Math.max(0, targetUsd),
      sufficientDepth: false,
      depthWithin4cUsd: 0,
      bidDepthWithin4cUsd,
      obi4c: emptyObi,
      microPrice: null,
      microLeadBps: 0,
      executionRegime: 'PASSIVE_SNIPER_ONLY',
      slippageBps: 0,
      takerFeeRate: 0,
      effectiveCostWithFee: null,
      minRequiredWinProb: null,
    };
  }

  const bestAsk = Number(asks[0].price.toFixed(4));
  const spread = bestBid !== null ? Number(Math.max(0, bestAsk - bestBid).toFixed(4)) : null;
  const depthWithin4cUsd = Number(
    asks
      .filter((a) => a.price <= bestAsk + 0.040001)
      .reduce((sum, a) => sum + a.price * a.size, 0)
      .toFixed(2),
  );
  const obiDenom = bidDepthWithin4cUsd + depthWithin4cUsd;
  const obi4c = obiDenom > 0 ? Number(((bidDepthWithin4cUsd - depthWithin4cUsd) / obiDenom).toFixed(3)) : 0;

  let microPrice: number | null = null;
  let microLeadBps = 0;
  if (bids.length > 0) {
    const bidSz = bids[0].size;
    const askSz = asks[0].size;
    if (bidSz + askSz > 0) {
      microPrice = Number(((bids[0].price * askSz + asks[0].price * bidSz) / (bidSz + askSz)).toFixed(4));
      microLeadBps = Math.round((microPrice - (bids[0].price + asks[0].price) / 2) * 10_000);
    }
  }

  let remainingUsd = targetUsd;
  let filledUsd = 0;
  let filledShares = 0;
  for (const lvl of asks) {
    if (remainingUsd <= 1e-6) break;
    const lvlMaxUsd = lvl.price * lvl.size;
    if (lvlMaxUsd <= remainingUsd + 1e-9) {
      filledUsd += lvlMaxUsd;
      filledShares += lvl.size;
      remainingUsd -= lvlMaxUsd;
    } else {
      const shares = remainingUsd / lvl.price;
      filledUsd += remainingUsd;
      filledShares += shares;
      remainingUsd = 0;
    }
  }

  const vwapRaw = filledShares > 0 ? filledUsd / filledShares : null;
  const vwapPrice = vwapRaw !== null ? Number(vwapRaw.toFixed(4)) : null;
  const slippageBps =
    vwapRaw !== null ? Math.max(0, Math.round((vwapRaw - asks[0].price) * 10_000)) : 0;
  const takerFeeRate = vwapPrice !== null ? Number(calcTakerFee(category, vwapPrice).toFixed(4)) : 0;
  const effectiveCostWithFee =
    vwapRaw !== null
      ? Math.min(0.999, Number((vwapRaw * (1 + takerFeeRate)).toFixed(4)))
      : null;
  const minRequiredWinProb =
    effectiveCostWithFee !== null
      ? Math.min(0.995, Number((effectiveCostWithFee + minEdge).toFixed(4)))
      : null;
  const sufficientDepth = remainingUsd <= 0.05;
  const executionRegime: VwapSideSummary['executionRegime'] =
    sufficientDepth && slippageBps <= 120 && (spread === null || spread <= 0.035)
      ? 'TAKER_OK'
      : 'PASSIVE_SNIPER_ONLY';

  return {
    bestBid,
    bestAsk,
    spread,
    vwapPrice,
    filledUsd: Number(filledUsd.toFixed(2)),
    filledShares: Number(filledShares.toFixed(2)),
    unfilledUsd: Number(Math.max(0, remainingUsd).toFixed(2)),
    sufficientDepth,
    depthWithin4cUsd,
    bidDepthWithin4cUsd,
    obi4c,
    microPrice,
    microLeadBps,
    executionRegime,
    slippageBps,
    takerFeeRate,
    effectiveCostWithFee,
    minRequiredWinProb,
  };
}

/** Canonical correlation theme bucket to prevent hidden cluster over-betting. */
export function inferMarketTheme(question: string, description = ''): string {
  const q = ` ${question.toLowerCase()} `;
  const full = `${q} ${description.toLowerCase().slice(0, 300)} `;
  // Match on the question title first so resolution-source Boilerplate doesn't hijack theme
  if (/\b(bitcoin|btc)\b/.test(q)) return 'btc';
  if (/\b(ethereum|eth|solana|sol|xrp|doge|crypto|altcoin)\b/.test(q)) return 'eth-crypto';
  if (/\b(fed|fomc|bank of england|boe|ecb|boj|interest rate|interest rates|bps|rate cut|rate hike|central bank)\b/.test(q)) {
    return 'central-banks';
  }
  if (/\b(shutdown|debt ceiling|appropriations|tariff|tariffs|fiscal|treasury)\b/.test(q)) return 'us-fiscal';
  if (/\b(israel|iran|ukraine|russia|gaza|ceasefire|taiwan|china|nato|strike|invasion|war)\b/.test(q)) return 'geopolitics';
  if (/\b(ai\b|artificial intelligence|openai|nvidia|nvda|h100|gpu|ornn|gpt|claude|gemini|chip)\b/.test(q)) return 'ai-tech';
  if (/\b(trump|biden|senate|house|congress|election|governor|mayor|poll|impeach)\b/.test(q)) return 'us-politics';
  if (/\b(s&p|sp500|nasdaq|recession|cpi|inflation|gdp|unemployment|nonfarm)\b/.test(q)) return 'equities-macro';
  if (/\b(movie|grossing|box office|oscar|grammy|nba|nfl|fifa|ufc|super bowl|avengers)\b/.test(q)) return 'culture-sports';
  if (/\b(bitcoin|btc)\b/.test(full)) return 'btc';
  return 'other';
}

/** Deterministic UMA & resolution wording trap detector (zero LLM calls). */
export function scanUmaResolutionTraps(
  question: string,
  description: string,
  endDateIso: string | null,
  nowMs = Date.now(),
): UmaResolutionScan {
  const text = `${question}\n${description}`;
  const flags: UmaTrapFlag[] = [];

  if (/\b(1[- ]minute candle|\b1m\b|any candle|final\s+"?(low|high)"?\s+price)\b/i.test(text)) {
    flags.push({
      code: 'INTRADAY_CANDLE_TOUCH',
      detail: 'Resolves on intraday 1m wick High/Low touch (not daily close) — flash wicks settle immediately.',
    });
  }
  if (/\b(11:59\s*PM\s*ET|\bET\b|\bEST\b|\bEDT\b|\bUTC\b)\b/.test(text)) {
    flags.push({
      code: 'TIMEZONE_CUTOFF',
      detail: 'Explicit timezone cutoff present — verify ET vs UTC boundary before deadline.',
    });
  }
  if (endDateIso) {
    const endMs = Date.parse(endDateIso);
    if (Number.isFinite(endMs) && endMs - nowMs > 0 && endMs - nowMs <= 24 * 3_600_000) {
      flags.push({
        code: 'IMMINENT_EXPIRY_24H',
        detail: 'Expires within <24h — verify exact event schedule and oracle reporting lag.',
      });
    }
  }
  if (/\b(at least (two|three|four)|all of the following|arithmetic mean|index value)\b/i.test(text)) {
    flags.push({
      code: 'MULTI_CONDITION_OR_INDEX',
      detail: 'Composite basket or arithmetic index average — compute exact remaining-day math.',
    });
  }
  if (/\b(discretion|consensus of credible|industry downturn|significant)\b/i.test(text)) {
    flags.push({
      code: 'SUBJECTIVE_WORDING',
      detail: 'Contains discretionary/consensus phrasing — require wider margin of safety.',
    });
  }
  if (description.trim().length < 50) {
    flags.push({
      code: 'SPARSE_RULES',
      detail: 'Resolution description <50 chars — inspect primary Gamma page before trading.',
    });
  }

  const highCodes = new Set(['SUBJECTIVE_WORDING', 'SPARSE_RULES', 'IMMINENT_EXPIRY_24H']);
  const hasHigh = flags.some((f) => highCodes.has(f.code));
  const riskLevel: UmaResolutionScan['riskLevel'] =
    hasHigh || flags.length >= 3 ? 'HIGH' : flags.length >= 1 ? 'MEDIUM' : 'LOW';

  return {
    riskLevel,
    flags,
    theme: inferMarketTheme(question, description),
  };
}

const defaultClobMarketFetcher = async (conditionId: string): Promise<ClobMarketMeta | null> => {
  try {
    const resp = await fetch(`https://clob.polymarket.com/markets/${encodeURIComponent(conditionId)}`, {
      headers: { 'User-Agent': 'algo-trader/3.1' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as ClobMarketMeta;
  } catch {
    return null;
  }
};

const defaultGammaDescFetcher = async (conditionId: string) => {
  try {
    const resp = await fetch(
      `https://gamma-api.polymarket.com/markets?condition_ids=${encodeURIComponent(conditionId)}`,
      { headers: { 'User-Agent': 'algo-trader/3.1' }, signal: AbortSignal.timeout(8_000) },
    );
    if (!resp.ok) return null;
    const arr = (await resp.json()) as Array<Record<string, unknown>>;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    return {
      question: typeof arr[0]['question'] === 'string' ? arr[0]['question'] : undefined,
      description: typeof arr[0]['description'] === 'string' ? arr[0]['description'] : undefined,
      endDate: typeof arr[0]['endDate'] === 'string' ? arr[0]['endDate'] : undefined,
    };
  } catch {
    return null;
  }
};

const defaultClobBookFetcher = async (tokenId: string) => {
  try {
    const resp = await fetch(`https://clob.polymarket.com/book?token_id=${encodeURIComponent(tokenId)}`, {
      headers: { 'User-Agent': 'algo-trader/3.1' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as { bids?: RawBookLevel[]; asks?: RawBookLevel[] };
  } catch {
    return null;
  }
};

const defaultTapeFetcher = async (conditionId: string): Promise<RawDataApiTrade[]> => {
  try {
    const resp = await fetch(
      `https://data-api.polymarket.com/v2/trades?condition=${encodeURIComponent(conditionId)}&limit=40`,
      { headers: { 'User-Agent': 'algo-trader/4.0' }, signal: AbortSignal.timeout(5_000) },
    );
    if (!resp.ok) return [];
    const body = (await resp.json()) as { data?: RawDataApiTrade[] } | RawDataApiTrade[];
    const list = Array.isArray(body) ? body : Array.isArray(body.data) ? body.data : [];
    const norm = conditionId.trim().toLowerCase();
    return list.filter((t) => !t.condition_id || String(t.condition_id).trim().toLowerCase() === norm);
  } catch {
    return [];
  }
};

/** Summarize recent taker/maker trade flow from Data API v2 `/v2/trades?condition_id=...`. */
export async function fetchMarketTapeSummary(
  conditionId: string,
  opts: { now?: number; tapeFetcher?: (conditionId: string) => Promise<RawDataApiTrade[]> } = {},
): Promise<MarketTapeSummary> {
  const now = opts.now ?? Date.now();
  const fetcher = opts.tapeFetcher ?? defaultTapeFetcher;
  const trades = await fetcher(conditionId);

  let yesAggressiveUsd = 0;
  let noAggressiveUsd = 0;
  let whalePrints500Count = 0;
  let largestPrintUsd = 0;
  let latestTsMs = 0;
  let tradeCount = 0;

  for (const t of trades) {
    const size = Number(t.size);
    const price = Number(t.price);
    if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(price) || price <= 0 || price >= 1) {
      continue;
    }
    tradeCount++;
    const notional = size * price;
    if (notional > largestPrintUsd) largestPrintUsd = notional;
    if (notional >= 500) whalePrints500Count++;

    const rawTs = Number(t.timestamp);
    if (Number.isFinite(rawTs) && rawTs > 0) {
      const tsMs = rawTs < 1e12 ? rawTs * 1000 : rawTs;
      if (tsMs > latestTsMs) latestTsMs = tsMs;
    }

    const side = String(t.side ?? '').trim().toUpperCase();
    const outcome = String(t.outcome ?? '').trim().toLowerCase();
    if (outcome === 'yes') {
      if (side === 'BUY') yesAggressiveUsd += notional;
      else if (side === 'SELL') noAggressiveUsd += notional;
    } else if (outcome === 'no') {
      if (side === 'BUY') noAggressiveUsd += notional;
      else if (side === 'SELL') yesAggressiveUsd += notional;
    }
  }

  const totalFlow = yesAggressiveUsd + noAggressiveUsd;
  const tapeImbalance =
    totalFlow > 0 ? Number(((yesAggressiveUsd - noAggressiveUsd) / totalFlow).toFixed(3)) : 0;
  const dominantSide: MarketTapeSummary['dominantSide'] =
    tapeImbalance >= 0.15 ? 'YES' : tapeImbalance <= -0.15 ? 'NO' : 'NEUTRAL';
  const lastTradeAgeSec =
    latestTsMs > 0 ? Math.max(0, Math.round((now - latestTsMs) / 1000)) : null;

  return {
    tradeCount,
    yesAggressiveUsd: Number(yesAggressiveUsd.toFixed(2)),
    noAggressiveUsd: Number(noAggressiveUsd.toFixed(2)),
    tapeImbalance,
    whalePrints500Count,
    largestPrintUsd: Number(largestPrintUsd.toFixed(2)),
    dominantSide,
    lastTradeAgeSec,
  };
}

/** Inspect live CLOB orderbook VWAP, dynamic fee, and UMA resolution traps for a binary market. */
export async function inspectMarketLive(
  conditionId: string,
  opts: InspectMarketOptions = {},
): Promise<MarketInspectionReport> {
  const sizeUsd = opts.sizeUsd ?? 50;
  const now = opts.now ?? Date.now();
  const minEdge = opts.minEdge ?? 0.05;
  const fetchMarket = opts.clobMarketFetcher ?? defaultClobMarketFetcher;
  const fetchGamma = opts.gammaDescriptionFetcher ?? defaultGammaDescFetcher;
  const fetchBook = opts.clobBookFetcher ?? defaultClobBookFetcher;
  const shouldFetchTape = Boolean(opts.includeTape || opts.tapeFetcher);

  const [clobMeta, gammaMeta] = await Promise.all([
    fetchMarket(conditionId),
    fetchGamma(conditionId),
  ]);

  if (!clobMeta) {
    throw new Error(`CLOB market not found or unreachable for conditionId=${conditionId}`);
  }

  const question = (clobMeta.question || gammaMeta?.question || '').trim();
  const description = (clobMeta.description || gammaMeta?.description || '').trim();
  const endDateIso = gammaMeta?.endDate || clobMeta.end_date_iso || null;
  const endMs = endDateIso ? Date.parse(endDateIso) : NaN;
  const hoursToExpiry =
    Number.isFinite(endMs) ? Number(((endMs - now) / 3_600_000).toFixed(1)) : null;
  const velocityDays =
    hoursToExpiry !== null ? Number(Math.max(0.25, hoursToExpiry / 24).toFixed(2)) : null;

  const tokens = clobMeta.tokens ?? [];
  const yesTok = tokens.find((t) => t.outcome.trim().toLowerCase() === 'yes');
  const noTok = tokens.find((t) => t.outcome.trim().toLowerCase() === 'no');
  if (!yesTok || !noTok) {
    throw new Error(`Market ${conditionId} is not a standard Yes/No binary market`);
  }

  const [yesBook, noBook, tape] = await Promise.all([
    fetchBook(yesTok.token_id),
    fetchBook(noTok.token_id),
    shouldFetchTape
      ? fetchMarketTapeSummary(conditionId, { now, tapeFetcher: opts.tapeFetcher })
      : Promise.resolve(null),
  ]);

  const category = classifyMarketCategory(`${question} ${description}`);
  const yes = computeOrderbookVwap(yesBook?.asks ?? [], sizeUsd, {
    rawBids: yesBook?.bids ?? [],
    category,
    minEdge,
  });
  const no = computeOrderbookVwap(noBook?.asks ?? [], sizeUsd, {
    rawBids: noBook?.bids ?? [],
    category,
    minEdge,
  });
  const uma = scanUmaResolutionTraps(question, description, endDateIso, now);

  return {
    conditionId,
    question,
    description,
    endDateIso,
    hoursToExpiry,
    velocityDays,
    category,
    theme: uma.theme,
    targetSizeUsd: sizeUsd,
    yesTokenId: yesTok.token_id,
    noTokenId: noTok.token_id,
    yes,
    no,
    uma,
    tape,
  };
}

function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

/** Clean XML-free Google News RSS digest (<1KB) for an arbitrary search query. */
export async function fetchCleanNewsDigest(
  query: string,
  opts: { maxItems?: number; rssFetcher?: (url: string) => Promise<string | null> } = {},
): Promise<NewsHeadline[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const maxItems = Math.max(1, Math.min(20, opts.maxItems ?? 8));
  const q = /\bwhen:\d+[hdmy]\b/i.test(trimmed) ? trimmed : `${trimmed} when:3d`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

  const fetchXml =
    opts.rssFetcher ??
    (async (u: string) => {
      try {
        const resp = await fetch(u, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(5_000),
        });
        return resp.ok ? await resp.text() : null;
      } catch {
        return null;
      }
    });

  const xml = await fetchXml(url);
  if (!xml) return [];

  const blocks = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
  const seen = new Set<string>();
  const out: NewsHeadline[] = [];
  for (const b of blocks) {
    const tMatch = b.match(/<title>([\s\S]*?)<\/title>/i);
    const pMatch = b.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const sMatch = b.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
    const title = tMatch ? decodeXml(tMatch[1]) : '';
    if (!title) continue;
    const norm = title.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push({
      title,
      pubDate: pMatch ? decodeXml(pMatch[1]) : '',
      source: sMatch ? decodeXml(sMatch[1]) : 'Google News',
    });
    if (out.length >= maxItems) break;
  }
  return out;
}
