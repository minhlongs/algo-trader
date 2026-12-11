/**
 * Ledger + L2 capture I/O for the PolyKit profit-proof auditor.
 *
 * Extracted from `poly-profit-proof.ts` (EVERGREEN-MOD-POLY-PROFIT-PROOF):
 * - `loadAllTradesFromStore`: full-ledger paging without silent truncation.
 * - `scanObservedL2Coverage`: L2 capture file/day counting.
 *
 * Public API is unchanged: both functions are re-exported from
 * `poly-profit-proof.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PaperTradeRow, SqlitePaperStore } from './sqlite-paper-store';
import { isValidIsoDate, LEDGER_PAGE_SIZE } from './poly-profit-proof-types';

/**
 * Loads all trade rows in `SqlitePaperStore` without silently truncating ledgers >100k rows.
 */
export function loadAllTradesFromStore(store: SqlitePaperStore): PaperTradeRow[] {
  const out: PaperTradeRow[] = [];
  let offset = 0;
  for (;;) {
    const batch = store.list({ mode: 'all', limit: LEDGER_PAGE_SIZE, offset });
    out.push(...batch);
    if (batch.length < LEDGER_PAGE_SIZE) break;
    offset += batch.length;
  }
  return out;
}

/**
 * Counts non-empty `.jsonl`, `.jsonl.gz`, and `.wal` capture files and distinct UTC `YYYY-MM-DD`
 * dates in `l2Dir`. Uses filename dates when valid UTC calendar dates, else file `mtimeMs`.
 */
export function scanObservedL2Coverage(
  l2Dir: string,
  options: { readonly requireExists?: boolean } = {},
): {
  readonly l2FileCount: number;
  readonly l2DistinctDays: number;
} {
  if (!fs.existsSync(l2Dir)) {
    if (options.requireExists) {
      throw new Error(`L2 directory does not exist: ${l2Dir}`);
    }
    return { l2FileCount: 0, l2DistinctDays: 0 };
  }
  const dirStat = fs.statSync(l2Dir);
  if (!dirStat.isDirectory()) {
    throw new Error(`L2 path is not a directory: ${l2Dir}`);
  }

  const entries = fs
    .readdirSync(l2Dir)
    .filter((name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.gz') || name.endsWith('.wal'));
  const days = new Set<string>();
  const datePattern = /(\d{4}-\d{2}-\d{2})/;
  let l2FileCount = 0;

  for (const name of entries) {
    const fullPath = path.join(l2Dir, name);
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size <= 0) continue;

    l2FileCount += 1;
    const match = datePattern.exec(name);
    if (match?.[1] && isValidIsoDate(match[1])) {
      days.add(match[1]);
      continue;
    }
    days.add(new Date(stat.mtimeMs).toISOString().slice(0, 10));
  }

  return { l2FileCount, l2DistinctDays: days.size };
}