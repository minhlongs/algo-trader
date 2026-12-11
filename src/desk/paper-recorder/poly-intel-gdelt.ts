export interface GdeltVelocity {
  count24h: number;
  count6h: number;
  titles: string[];
}

export interface FetchGdeltOpts {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}

function parseGdeltSeendate(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (!m) return null;
  const ms = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  );
  return Number.isFinite(ms) ? ms : null;
}

export async function fetchGdeltNewsVelocity(
  query: string,
  opts: FetchGdeltOpts = {},
): Promise<GdeltVelocity | null> {
  const clean = query.replace(/[^a-zA-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const sixHoursAgo = nowMs - 6 * 3600_000;
  const url =
    `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(clean)}` +
    '&mode=artlist&format=json&timespan=24h&maxrecords=50&sort=datedesc';
  try {
    const resp = await (opts.fetchImpl ?? fetch)(url, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
    if (!resp.ok) return null;
    const text = await resp.text();
    if (!text.trim().startsWith('{')) return null;
    const data = JSON.parse(text) as {
      articles?: Array<{ title?: string; seendate?: string; domain?: string }>;
    };
    const articles = Array.isArray(data.articles) ? data.articles : null;
    if (!articles) return null;
    let count6h = 0;
    const titles: string[] = [];
    for (const a of articles) {
      const ts = parseGdeltSeendate(a.seendate);
      if (ts !== null && ts >= sixHoursAgo) count6h += 1;
      if (titles.length < 2 && typeof a.title === 'string' && a.title.trim()) {
        titles.push(a.title.replace(/\s+/g, ' ').trim().slice(0, 100));
      }
    }
    return { count24h: articles.length, count6h, titles };
  } catch {
    return null;
  }
}
