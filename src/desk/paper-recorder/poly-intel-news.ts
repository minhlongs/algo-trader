import { fetchCleanNewsDigest } from './poly-desk-inspector';

export interface NewsVelocity {
  count24h: number;
  count6h: number;
  capped: boolean;
  titles: string[];
}

export interface FetchNewsVelocityOpts {
  nowMs?: number;
  newsFn?: typeof fetchCleanNewsDigest;
}

export async function fetchNewsVelocity(
  query: string,
  opts: FetchNewsVelocityOpts = {},
): Promise<NewsVelocity | null> {
  const clean = query.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const dayAgo = nowMs - 24 * 3600_000;
  const sixHoursAgo = nowMs - 6 * 3600_000;
  const newsFn = opts.newsFn ?? fetchCleanNewsDigest;
  try {
    const q = /\bwhen:\d+[hdmy]\b/i.test(clean) ? clean : `${clean} when:1d`;
    const items = await newsFn(q, { maxItems: 20 });
    let count24h = 0;
    let count6h = 0;
    const titles: string[] = [];
    for (const item of items) {
      const ts = item.pubDate ? Date.parse(item.pubDate) : NaN;
      if (!Number.isFinite(ts)) {
        count24h += 1;
      } else if (ts >= dayAgo) {
        count24h += 1;
        if (ts >= sixHoursAgo) count6h += 1;
      }
      if (titles.length < 2 && item.title.trim()) {
        titles.push(item.title.replace(/\s+/g, ' ').trim().slice(0, 100));
      }
    }
    return { count24h, count6h, capped: items.length >= 20, titles };
  } catch {
    return null;
  }
}
