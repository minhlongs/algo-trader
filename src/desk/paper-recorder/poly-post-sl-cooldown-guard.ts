/**
 * DB-backed 24h post-stop-loss / thesis-broken cooldown guard.
 *
 * Prevents immediate whipsaw re-entry on a market (or barrier signature)
 * that was recently stopped out or invalidated.
 */

export const POST_SL_COOLDOWN_MS = 24 * 60 * 60_000;

export interface SqliteStatementLike {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteReadableDb {
  prepare(sql: string): SqliteStatementLike;
}

export interface PostStopLossCooldownParams {
  marketId: string;
  barrierSig?: string;
  nowMs?: number;
  cooldownMs?: number;
}

export interface PostStopLossCooldownResult {
  blocked: boolean;
  reason?: string;
  lastClosedAt?: number;
  remainingMs?: number;
}

interface TableInfoRow {
  name?: string;
}

interface CooldownHitRow {
  id?: string;
  market_id?: string;
  exit_reason?: string;
  closed_at?: number;
  thesis?: string | null;
  theme?: string | null;
}

function extractNormalizedBarrierSig(text: string | null | undefined): string | null {
  if (!text) return null;
  const direct = text.match(/\b(BTC|ETH|SOL)\s*:\s*(\d+(?:\.\d+)?)\b/i);
  if (direct) return `${direct[1].toUpperCase()}:${direct[2]}`;
  const asset = text.match(/\b(BTC|ETH|SOL)\b/i);
  const barrier = text.match(/\bbarrier\s*=\s*\$?(\d+(?:\.\d+)?)\b/i);
  if (asset && barrier) return `${asset[1].toUpperCase()}:${barrier[1]}`;
  return null;
}

function getTableColumns(db: SqliteReadableDb, tableName: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as TableInfoRow[];
    const cols = new Set<string>();
    for (const row of rows) {
      if (typeof row?.name === 'string' && row.name.length > 0) {
        cols.add(row.name);
      }
    }
    return cols;
  } catch {
    return new Set<string>();
  }
}

/**
 * Check whether re-entering `marketId` (or a matching `barrierSig`) is blocked
 * by a recent `stop-loss` or `thesis-broken` exit within `cooldownMs` (default 24h).
 */
export function checkPostStopLossCooldown(
  db: SqliteReadableDb | null | undefined,
  params: PostStopLossCooldownParams,
): PostStopLossCooldownResult {
  if (!db || typeof db.prepare !== 'function') {
    return { blocked: false };
  }

  const marketId = String(params.marketId ?? '').trim();
  const barrierSig = String(params.barrierSig ?? '').trim();
  if (!marketId && !barrierSig) {
    return { blocked: false };
  }

  const cols = getTableColumns(db, 'paper_trades_v3');
  if (
    !cols.has('status') ||
    !cols.has('exit_reason') ||
    !cols.has('closed_at') ||
    !cols.has('market_id')
  ) {
    return { blocked: false };
  }

  const nowMs = Number.isFinite(params.nowMs) ? Number(params.nowMs) : Date.now();
  const cooldownMs =
    Number.isFinite(params.cooldownMs) && Number(params.cooldownMs) > 0
      ? Number(params.cooldownMs)
      : POST_SL_COOLDOWN_MS;
  // BUG-4 (I3): a huge-but-finite cooldownMs (e.g. 1e308) previously inflated
  // `remainingMs` past Number.MAX_SAFE_INTEGER (lastClosedAt + cooldownMs - nowMs
  // overflows to a value that cannot round-trip through Number). Clamp the
  // cooldown contribution to the window so the arithmetic stays in safe-integer
  // range for the normal (closed_at <= nowMs) case.
  const effectiveCooldownMs = Math.min(cooldownMs, Number.MAX_SAFE_INTEGER);
  const cutoff = nowMs - effectiveCooldownMs;

  const selectCols = ['id', 'market_id', 'exit_reason', 'closed_at'];
  if (cols.has('thesis')) selectCols.push('thesis');
  if (cols.has('theme')) selectCols.push('theme');

  const sql = `
    SELECT ${selectCols.join(', ')}
      FROM paper_trades_v3
     WHERE status = 'closed'
       AND LOWER(COALESCE(exit_reason, '')) IN ('stop-loss', 'thesis-broken')
       AND closed_at >= ?
     ORDER BY closed_at DESC
  `;

  try {
    const rows = db.prepare(sql).all(cutoff) as CooldownHitRow[];
    const barrierLower = barrierSig.toLowerCase();
    const normTargetSig = extractNormalizedBarrierSig(barrierSig) ?? barrierSig.toUpperCase();
    const row = rows.find((r) => {
      if (marketId && r.market_id === marketId) return true;
      if (!barrierSig) return false;
      const thesisSig = extractNormalizedBarrierSig(r.thesis);
      const themeSig = extractNormalizedBarrierSig(r.theme);
      if (thesisSig === normTargetSig || themeSig === normTargetSig) return true;
      const thesisLower = String(r.thesis ?? '').toLowerCase();
      const themeLower = String(r.theme ?? '').toLowerCase();
      return thesisLower.includes(barrierLower) || themeLower.includes(barrierLower);
    });
    if (!row || !Number.isFinite(Number(row.closed_at))) {
      return { blocked: false };
    }
    const lastClosedAt = Number(row.closed_at);
    // BUG-4 (I3): use the clamped window so remainingMs can never exceed
    // Number.MAX_SAFE_INTEGER even for absurd cooldownMs inputs.
    const remainingMs = Math.max(0, lastClosedAt + effectiveCooldownMs - nowMs);
    if (remainingMs <= 0) {
      return { blocked: false };
    }
    const hoursLeft = (remainingMs / (60 * 60_000)).toFixed(1);
    return {
      blocked: true,
      reason: `Post-${row.exit_reason ?? 'stop-loss'} cooldown active for ${row.market_id ?? marketId} (trade ${row.id ?? 'unknown'}, ${hoursLeft}h remaining of ${(effectiveCooldownMs / (60 * 60_000)).toFixed(0)}h cooldown).`,
      lastClosedAt,
      remainingMs,
    };
  } catch {
    return { blocked: false };
  }
}
