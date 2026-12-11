/**
 * Deterministic risk guards for the PolyKit real-time streamer family:
 * PM-05 early-warning CLV threshold, PM-04 duplicate-barrier-strike detection
 * (signature extraction + ledger scan), and the PM-01 plausible-raw-edge cap /
 * thesis-side inversion validator. Extracted verbatim from
 * poly-realtime-streamer.ts (EVERGREEN-MOD-POLY-REALTIME-STREAMER).
 * Zero LLM, zero network — pure functions plus one read-only store scan.
 */
import type { SqlitePaperStore } from './sqlite-paper-store';

/**
 * PM-05 guard: early-warning CLV threshold that triggers a P1 brain re-audit
 * BEFORE the position reaches the hard -1000 bps stop-reaudit threshold.
 *
 * Trade `paper-1796931936729-pgekv` (YES @ 0.65, exit 0.588 = -500 bps CLV,
 * pnl -$4.77) fell into a blind spot: the real-time WS path only reacted at
 * `clvBps <= -1000`, and the 10-min tournament tick needs -1200 bps absolute
 * or -25% relative drawdown. A -500 bps move (~9.5% relative decline on 0.65)
 * triggered nothing — the trade was only closed manually via CLI after the loss
 * had already accumulated. This intermediate guard enqueues a P1 re-audit at
 * -500 bps so the Qwen brain can evaluate thesis integrity before losses deepen.
 * P1 (vs P0 for hard-stop) ensures the early-warning yields to a later hard-stop
 * re-audit when CLV crosses -1000, via the existing queue dedupe/upgrade logic.
 */
export const EARLY_WARNING_CLV_BPS = -500;

/**
 * PM-04 guard: canonicalize a crypto barrier market into an `ASSET:strike` signature
 * (e.g. `BTC:40000`) from free-form thesis/question text, mirroring the read-only
 * post-mortem's `extractBarrierGroupKey` grouping so live entry gating and ledger
 * diagnostics agree on what "the same barrier" means.
 *
 * The ledger's `paper_trades_v3` table has no `question` column — barrier identity is
 * only recoverable from the `thesis` text that `evaluateBarrierBot` writes at entry
 * (`"BTC spot=$... barrier=40000 ABOVE (...)"`). Two distinct Polymarket markets/tenors
 * on the exact same underlying asset+strike (the `paper-1796939420181-kex20` /
 * `paper-1796936188606-yplrn` BTC:40000 pair) each pass the per-conditionId duplicate
 * check, then both consume slots of the 2-slot theme cap and lock out every other BTC
 * opportunity (zeroTradeStreak=31).
 *
 * Returns null when no unambiguous asset+barrier signature is present (guard inactive).
 * `k`/`K` suffixes are expanded (`40K` -> `40000`) and thousands separators stripped.
 */
export function extractBarrierSignature(text: string | null | undefined): string | null {
  const src = String(text ?? '');
  const m = src.match(/\b(BTC|ETH|SOL)(?:USDT|USD)?\b.*?\bbarrier\s*[=:]?\s*\$?([\d,.]+k?)/i);
  if (!m) return null;
  const asset = m[1].toUpperCase();
  const rawStrike = m[2].toLowerCase().replace(/,/g, '');
  const strike = rawStrike.endsWith('k')
    ? String(Number(rawStrike.slice(0, -1)) * 1000)
    : rawStrike;
  if (!/^\d+(\.\d+)?$/.test(strike)) return null;
  return `${asset}:${strike}`;
}

/**
 * PM-04 guard: true when any open ACTIVE ledger trade already holds the same barrier
 * signature. Scans open active rows' theses (the only barrier-identity source in the
 * ledger) via `extractBarrierSignature`; a null candidate signature (non-barrier
 * market) is never a duplicate.
 */
export function hasDuplicateBarrierStrike(
  store: SqlitePaperStore,
  candidateSignature: string | null,
): boolean {
  if (!candidateSignature) return false;
  const openRows = store.list({ status: 'open', mode: 'active', limit: 200 });
  return openRows.some((row) => extractBarrierSignature(row.thesis) === candidateSignature);
}

/**
 * Upper bound on plausible raw probability edge (pWin - entryPrice) for a single entry.
 * Anything above this is almost certainly a thesis/probability-side inversion (e.g. Qwen
 * returns P(NO)=0.82 but the pipeline feeds it as pYes=0.82 on a 0.19-YES market, producing
 * a spurious +63% "edge" on the wrong side). Reject such entries instead of buying the
 * inverted thesis.
 */
export const MAX_PLAUSIBLE_RAW_EDGE = 0.35;

/**
 * Detect thesis/side probability inversions. Returns a rejection reason when the thesis
 * text explicitly claims edge on the NO/hold side but the caller has passed a high pYes
 * against a low-priced YES market (the exact `44hzt` BoE inversion pattern).
 *
 * Heuristic (zero LLM, deterministic):
 *   - thesis contains "edge on NO" / "hold" / "NO side" / "edge is on NO"
 *   - AND pYes >= 0.75 (Qwen's P(NO/hold) mislabelled as pYes)
 *   - AND the live YES ask is <= 0.30 (market agrees thesis is on NO side)
 *
 * Returns null when the thesis is consistent with pYes.
 */
export function validateThesisSideConsistency(
  thesis: string,
  pYes: number,
  yesAskPrice: number | null,
): string | null {
  const t = thesis.toLowerCase();
  const claimsNoSide =
    /\bedge\s+on\s+no\b/.test(t) ||
    /\bedge\s+is\s+on\s+no\b/.test(t) ||
    /\bno\s+side\b/.test(t) ||
    /\b(edge|value)\s+on\s+the\s+no\b/.test(t);
  if (!claimsNoSide) return null;
  if (pYes < 0.75) return null;
  if (yesAskPrice !== null && yesAskPrice > 0.30) return null;
  return `thesis claims edge on NO side but pYes=${pYes.toFixed(2)} with YES ask=${
    yesAskPrice === null ? 'n/a' : yesAskPrice.toFixed(2)
  } (prob/side inversion)`;
}
