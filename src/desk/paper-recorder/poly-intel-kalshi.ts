import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { VenueL2Quote } from './poly-cross-venue-types';

const inflightLoads = new Map<string, Promise<KalshiMarketLite[]>>();

export interface KalshiMarketLite {
  ticker: string;
  eventTicker: string;
  title: string;
  yesBid: number | null;
  yesAsk: number | null;
  yesMid: number | null;
  closeTime: string | null;
  observedAtMs?: number;
}

export interface LoadKalshiOpts {
  fetchImpl?: typeof fetch;
  cacheDir?: string;
  nowMs?: number;
  ttlMs?: number;
  deadlineMs?: number;
  maxPages?: number;
}

const KALSHI_EVENTS_URL =
  'https://api.elections.kalshi.com/trade-api/v2/events?status=open&limit=200&with_nested_markets=true';
const STOPWORDS = new Set([
  'will', 'the', 'and', 'for', 'before', 'after', 'than', 'with', 'this', 'that', 'what', 'which',
  'end', 'are', 'does', 'from', 'into', 'over', 'under', 'above', 'below', 'between', 'during',
  'more', 'less', 'have', 'has', 'had', 'not', 'who', 'when', 'where', 'how', 'any',
]);

function parseDollar(raw: unknown): number | null {
  if (typeof raw === 'string' && !raw.trim()) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? Math.round(n * 10000) / 10000 : null;
}

function readStaleCache(cachePath: string): { markets: KalshiMarketLite[]; mtimeMs: number } | null {
  try {
    if (!fs.existsSync(cachePath)) return null;
    const stat = fs.statSync(cachePath);
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!Array.isArray(parsed)) return null;
    return { markets: parsed as KalshiMarketLite[], mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

export async function loadKalshiOpenMarkets(opts: LoadKalshiOpts = {}): Promise<KalshiMarketLite[]> {
  const nowMs = opts.nowMs ?? Date.now();
  const ttlMs = opts.ttlMs ?? 60 * 60_000;
  const maxPages = opts.maxPages ?? 15;
  const deadlineAt = Date.now() + (opts.deadlineMs ?? 30_000);
  const cacheDir = opts.cacheDir || process.env.POLYKIT_STATE_DIR || path.join(os.tmpdir(), 'polykit-intel');
  const cachePath = path.join(cacheDir, 'kalshi-open-markets.json');

  const cached = readStaleCache(cachePath);
  if (cached && nowMs - cached.mtimeMs < ttlMs && cached.mtimeMs <= nowMs + 60_000) {
    return cached.markets.map((m) => ({ ...m, observedAtMs: m.observedAtMs ?? cached.mtimeMs }));
  }

  if (!opts.fetchImpl) {
    const existing = inflightLoads.get(cachePath);
    if (existing) return existing;
  }
  const runFetch = async (): Promise<KalshiMarketLite[]> => {

  const fetchFn = opts.fetchImpl ?? fetch;
  const collected: KalshiMarketLite[] = [];
  let cursor = '';
  let pagesFetched = 0;
  let failedAll = true;

  try {
    for (let page = 0; page < maxPages; page += 1) {
      const remMs = deadlineAt - Date.now();
      if (remMs <= 200) break;
      const url = cursor ? `${KALSHI_EVENTS_URL}&cursor=${encodeURIComponent(cursor)}` : KALSHI_EVENTS_URL;
      const resp = await fetchFn(url, { signal: AbortSignal.timeout(Math.min(12_000, remMs)) });
      if (!resp.ok) break;
      const data = (await resp.json()) as {
        cursor?: string | null;
        events?: Array<{
          title?: string;
          category?: string;
          event_ticker?: string;
          markets?: Array<{
            ticker?: string;
            title?: string;
            yes_sub_title?: string;
            yes_bid_dollars?: string;
            yes_ask_dollars?: string;
            last_price_dollars?: string;
            close_time?: string;
          }>;
        }>;
      };
      failedAll = false;
      pagesFetched += 1;
      for (const ev of data.events ?? []) {
        const cat = String(ev.category || '').trim().toLowerCase();
        const evTicker = String(ev.event_ticker || '');
        if (cat === 'sports' || /^(?:KXESOCCER|KXMVE)/i.test(evTicker)) continue;
        for (const m of ev.markets ?? []) {
          const ticker = String(m.ticker || '').trim();
          if (!ticker) continue;
          const yesBid = parseDollar(m.yes_bid_dollars);
          const yesAsk = parseDollar(m.yes_ask_dollars);
          const last = parseDollar(m.last_price_dollars);
          const yesMid =
            yesBid !== null && yesAsk !== null && yesBid > 0 && yesAsk > 0
              ? Math.round(((yesBid + yesAsk) / 2) * 10000) / 10000
              : last !== null && last > 0
                ? last
                : null;
          const closeTime = typeof m.close_time === 'string' ? m.close_time : null;
          if (closeTime) {
            const closeMs = Date.parse(closeTime);
            // Skip far-future contracts (>60d, e.g. year-2099 markets) that never overlap active Polymarket books
            if (Number.isFinite(closeMs) && closeMs > nowMs + 60 * 86_400_000) continue;
          }
          const rawParts = [ev.title, m.title, m.yes_sub_title]
            .map((p) => String(p || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          const dedupedParts: string[] = [];
          for (const part of rawParts) {
            const pLower = part.toLowerCase();
            if (!dedupedParts.some((prev) => prev.toLowerCase().includes(pLower))) {
              dedupedParts.push(part);
            }
          }
          const title = dedupedParts.join(' ');
          collected.push({
            ticker,
            eventTicker: evTicker,
            title,
            yesBid,
            yesAsk,
            yesMid,
            closeTime,
            observedAtMs: nowMs,
          });
        }
      }
      cursor = typeof data.cursor === 'string' ? data.cursor : '';
      if (!cursor) break;
    }
  } catch {
    // Non-fatal; return stale cache below if nothing fetched
  }

  if (failedAll || (pagesFetched === 0 && collected.length === 0)) {
    return (cached?.markets ?? []).map((m) => ({ ...m, observedAtMs: m.observedAtMs ?? cached?.mtimeMs ?? 0 }));
  }
  if (collected.length > 0) {
    const tmp = `${cachePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, `${JSON.stringify(collected)}\n`, { encoding: 'utf8', mode: 0o600 });
      const stamp = new Date(nowMs);
      fs.utimesSync(tmp, stamp, stamp);
      fs.renameSync(tmp, cachePath);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
  return collected;
  };
  if (opts.fetchImpl) return runFetch();
  const pending = runFetch().finally(() => inflightLoads.delete(cachePath));
  inflightLoads.set(cachePath, pending);
  return pending;
}

export function tokenizeForMatch(text: string): Set<string> {
  const normalized = text
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/(\d)\.0+\b/g, '$1')
    .toLowerCase();
  const words = normalized
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !STOPWORDS.has(w));
  return new Set(words);
}

export function matchKalshiMarket(
  question: string,
  markets: KalshiMarketLite[],
  minScore = 0.4,
): { market: KalshiMarketLite; score: number } | null {
  const qSet = tokenizeForMatch(question);
  if (qSet.size === 0) return null;
  const qNums = Array.from(qSet).filter((t) => /^\d+$/.test(t));
  let best: { market: KalshiMarketLite; score: number } | null = null;
  for (const m of markets) {
    if (typeof m?.yesMid !== 'number' || typeof m?.title !== 'string') continue;
    const mSet = tokenizeForMatch(m.title);
    if (mSet.size === 0 || qNums.some((n) => !mSet.has(n))) continue;
    let inter = 0;
    for (const tok of qSet) if (mSet.has(tok)) inter += 1;
    const union = qSet.size + mSet.size - inter;
    if (union === 0) continue;
    const score = inter / union;
    if (score >= minScore && (!best || score > best.score)) {
      best = { market: m, score: Math.round(score * 1000) / 1000 };
    }
  }
  return best;
}

/** Convert a matched Kalshi L2 quote (zero candles) into a VenueL2Quote for evaluateCrossVenueTransfer. */
export function toKalshiVenueL2Quote(
  m: Pick<KalshiMarketLite, 'ticker' | 'title' | 'yesMid' | 'closeTime'> & {
    yesBid?: number | null;
    yesAsk?: number | null;
    observedAtMs?: number;
  },
  fallbackObservedAtMs = Date.now(),
): VenueL2Quote | null {
  const mid = typeof m.yesMid === 'number' && Number.isFinite(m.yesMid) && m.yesMid > 0 && m.yesMid < 1 ? m.yesMid : null;
  const bid =
    typeof m.yesBid === 'number' && Number.isFinite(m.yesBid) && m.yesBid > 0 && m.yesBid < 1
      ? m.yesBid
      : mid !== null
        ? Math.max(0.01, Math.round((mid - 0.005) * 10_000) / 10_000)
        : null;
  const ask =
    typeof m.yesAsk === 'number' && Number.isFinite(m.yesAsk) && m.yesAsk > 0 && m.yesAsk < 1
      ? m.yesAsk
      : mid !== null
        ? Math.min(0.99, Math.round((mid + 0.005) * 10_000) / 10_000)
        : null;
  if (bid === null || ask === null || bid <= 0 || ask >= 1 || ask < bid) return null;
  const closeMs = m.closeTime ? Date.parse(m.closeTime) : NaN;
  const obsMs = typeof m.observedAtMs === 'number' && Number.isFinite(m.observedAtMs) ? m.observedAtMs : fallbackObservedAtMs;
  return {
    venue: 'kalshi',
    contractId: m.ticker,
    title: m.title,
    yesBid: bid,
    yesAsk: ask,
    observedAtMs: obsMs,
    closeTimeMs: Number.isFinite(closeMs) ? closeMs : null,
    oracleClass: 'CFTC_REGULATED',
    reliability: 0.95,
  };
}
