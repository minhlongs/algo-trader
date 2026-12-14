import * as crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fetchCleanNewsDigest, inspectMarketLive, type MarketInspectionReport } from './poly-desk-inspector';
import {
  evaluateDeterministicDevilGate,
  resolveDevilModelEndpoint,
} from './poly-devil-deterministic-gate';
import { computeReferenceMid, evaluateLongshotCalibrationGuard, formatLongshotCalibrationLine } from './poly-longshot-guard';
import { SqlitePaperStore } from './sqlite-paper-store';

export type DevilArm = 'subagent' | 'inline';
export type DevilVerdict = 'PROCEED' | 'CAUTION' | 'KILL' | 'ERROR';

export interface DevilReviewRow {
  id: string;
  market_id: string;
  question: string;
  side: 'YES' | 'NO';
  arm: DevilArm;
  verdict: DevilVerdict;
  adj_p_yes: number | null;
  reason: string;
  is_probe: number;
  latency_ms: number;
  created_at: number;
}

export interface RunDevilReviewOpts {
  dbPath?: string;
  marketId: string;
  side: 'YES' | 'NO';
  priorProbYes?: number;
  sizeUsd?: number;
  query?: string;
  isProbe?: boolean;
  forceArm?: DevilArm;
  extraEvidence?: string;
  baseUrl?: string;
  apiToken?: string;
  model?: string;
  timeoutMs?: number;
  nowMs?: number;
  fetchImpl?: typeof fetch;
  inspectFn?: typeof inspectMarketLive;
  newsFn?: typeof fetchCleanNewsDigest;
}

export interface RunDevilReviewResult { row: DevilReviewRow; evidenceChars: number; }

export const DEVIL_SYSTEM_PROMPT =
  'Adversarial Polymarket Devil Advocate (isolated context). Weigh Bull vs Bear cases using ONLY the supplied live orderbook, tape, UMA, calibration guard, and news facts. Flag resolving traps, retail YES longshot bias (<0.25), opposing OBI/tape, thin liquidity, or contradictory news. State explicitly who is on the other side of the book (`otherSide`). Reply with ONE JSON object ONLY: {"verdict":"PROCEED"|"CAUTION"|"KILL","adjPYes":<0.01..0.99>,"otherSide":"<=100 chars","reason":"<=140 chars"}.';

/** Minimum word count in Devil rationale for a PROCEED verdict not to be flagged as a rubber-stamp. */
export const DEVIL_MIN_PROCEED_WORDS = 12;

export function ensureDevilTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS poly_devil_reviews (
      id TEXT PRIMARY KEY, market_id TEXT NOT NULL, question TEXT NOT NULL, side TEXT NOT NULL,
      arm TEXT NOT NULL, verdict TEXT NOT NULL, adj_p_yes REAL, reason TEXT NOT NULL,
      is_probe INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_poly_devil_market_created ON poly_devil_reviews(market_id, created_at);
  `);
}

export function assignDevilArm(marketId: string, _nowMs = Date.now()): DevilArm {
  const digest = crypto.createHash('sha256').update(marketId.trim().toLowerCase()).digest();
  return (digest[0] & 1) === 0 ? 'subagent' : 'inline';
}

function clampProb(value: number): number {
  return Number.isFinite(value) ? Math.min(0.99, Math.max(0.01, Math.round(value * 10000) / 10000)) : 0.5;
}

export function buildDevilEvidence(
  report: MarketInspectionReport,
  news: Array<{ title: string; source: string }>,
  side: 'YES' | 'NO',
  priorProbYes: number,
): string {
  const fmt = (n: number | null | undefined, d = 4) => (n !== null && n !== undefined ? n.toFixed(d) : 'na');
  const flags = report.uma.flags.map((f) => f.code).slice(0, 4).join(',') || 'none';
  const tape = report.tape
    ? `${report.tape.dominantSide} imb=${report.tape.tapeImbalance.toFixed(2)} age=${report.tape.lastTradeAgeSec ?? 'na'}s`
    : 'none';
  const headlines =
    news.length > 0
      ? news.slice(0, 4).map((n, i) => `${i + 1}. [${n.source.slice(0, 24)}] ${n.title.replace(/\s+/g, ' ').slice(0, 120)}`).join('\n')
      : 'none';
  const sideBook = side === 'YES' ? report.yes : report.no;
  // EVERGREEN-INVARIANT-POLY-DEVIL-REVIEW: sanitize non-finite entryPx with the SAME fall-through
  // pattern as `evaluateDeterministicDevilGate` (poly-devil-deterministic-gate.ts). A plain `??`
  // chain keeps NaN (NaN is neither null nor undefined), so a corrupted effectiveCostWithFee would
  // mask valid vwapPrice/bestAsk fallbacks and render the calibration line "entry-price-unavailable"
  // while the deterministic gate still computed a real entry price from the fallback — an evidence
  // / gate information asymmetry. Falling through on non-finite values keeps the LLM evidence and
  // the gate decision reading the same entry price.
  const entryPx = [sideBook.effectiveCostWithFee, sideBook.vwapPrice, sideBook.bestAsk].find(
    (v): v is number => v != null && Number.isFinite(v),
  ) ?? null;
  const cleanPrior = clampProb(priorProbYes);
  const winProb = side === 'YES' ? cleanPrior : 1 - cleanPrior;
  const referenceMid = computeReferenceMid(sideBook.bestBid, sideBook.bestAsk);
  const calibLine =
    entryPx !== null && entryPx !== undefined && entryPx > 0 && entryPx < 1
      ? formatLongshotCalibrationLine(
          evaluateLongshotCalibrationGuard({
            side,
            entryPrice: entryPx,
            rawNetEdge: winProb - entryPx,
            executionStyle: 'TAKER',
            referenceMid,
          }),
        )
      : 'Calibration: entry-price-unavailable';
  return [
    `Market: ${report.conditionId} | hrs=${report.hoursToExpiry ?? 'na'}`,
    `Question: ${report.question.replace(/\s+/g, ' ').trim().slice(0, 180)}`,
    `Proposed: ${side} | priorPYes=${cleanPrior.toFixed(4)} | size=$${report.targetSizeUsd.toFixed(2)}`,
    `YES: ask=${fmt(report.yes.bestAsk)} vwap=${fmt(report.yes.vwapPrice)} d4c=$${report.yes.depthWithin4cUsd.toFixed(0)} obi=${fmt(report.yes.obi4c, 2)} micro=${fmt(report.yes.microLeadBps, 0)}bps`,
    `NO : ask=${fmt(report.no.bestAsk)} vwap=${fmt(report.no.vwapPrice)} d4c=$${report.no.depthWithin4cUsd.toFixed(0)} obi=${fmt(report.no.obi4c, 2)} micro=${fmt(report.no.microLeadBps, 0)}bps`,
    calibLine,
    `UMA: ${report.uma.riskLevel} flags=${flags} | Tape: ${tape}`,
    `News:\n${headlines}`,
  ].join('\n').slice(0, 2000);
}

/**
 * Anti-rubber-stamp guard for Devil's Advocate: if the model approves `PROCEED`
 * with a shallow rationale (< DEVIL_MIN_PROCEED_WORDS) or missing adverse-selection
 * counterparty (`otherSide`), downgrade to `CAUTION` so weak agreement never
 * passes full size unchallenged.
 */
export function applyDevilAntiRubberStamp(
  parsed: { verdict: DevilVerdict; adjPYes: number; reason: string },
  otherSide?: string | null,
): { verdict: DevilVerdict; adjPYes: number; reason: string } {
  if (parsed.verdict !== 'PROCEED') return parsed;
  const wordCount = parsed.reason.trim().split(/\s+/).filter(Boolean).length;
  const cleanOtherSide = typeof otherSide === 'string' ? otherSide.replace(/\s+/g, ' ').trim() : '';
  const reasons: string[] = [];
  if (wordCount < DEVIL_MIN_PROCEED_WORDS) reasons.push(`shallow-rationale(${wordCount}w<${DEVIL_MIN_PROCEED_WORDS}w)`);
  if (cleanOtherSide.length < 4) reasons.push('missing-otherSide');
  if (reasons.length === 0) return parsed;
  const tag = `[rubber-stamp-downgrade:${reasons.join(',')}] `;
  return {
    verdict: 'CAUTION',
    adjPYes: parsed.adjPYes,
    reason: `${tag}${parsed.reason}`.slice(0, 220),
  };
}

export function parseDevilVerdict(
  raw: string,
  fallbackPYes: number,
  opts?: { enforceAntiRubberStamp?: boolean },
): { verdict: DevilVerdict; adjPYes: number; reason: string } {
  const cleanP = clampProb(fallbackPYes);
  const fenced = raw.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
  const candidates = fenced ? [fenced[1]] : (raw.match(/\{[^{}]*\}/g) ?? raw.match(/\{[\s\S]*?\}/g) ?? []);
  if (candidates.length === 0) return { verdict: 'ERROR', adjPYes: cleanP, reason: 'unparseable-devil-response' };
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(candidates[i]) as Record<string, unknown>;
      const v = typeof parsed.verdict === 'string' ? parsed.verdict.toUpperCase().trim() : '';
      if (v !== 'PROCEED' && v !== 'CAUTION' && v !== 'KILL') continue;
      const validRaw =
        parsed.adjPYes !== null && parsed.adjPYes !== '' && typeof parsed.adjPYes !== 'boolean';
      const rawProb = validRaw ? (typeof parsed.adjPYes === 'number' ? parsed.adjPYes : Number(parsed.adjPYes)) : NaN;
      const reason = (typeof parsed.reason === 'string' ? parsed.reason : 'no-reason').replace(/\s+/g, ' ').trim().slice(0, 220);
      const base = { verdict: v as DevilVerdict, adjPYes: Number.isFinite(rawProb) ? clampProb(rawProb) : cleanP, reason: reason || 'no-reason' };
      if (opts?.enforceAntiRubberStamp) {
        const otherSide = typeof parsed.otherSide === 'string' ? parsed.otherSide : null;
        return applyDevilAntiRubberStamp(base, otherSide);
      }
      return base;
    } catch {
      // Try earlier JSON candidate
    }
  }
  return { verdict: 'ERROR', adjPYes: cleanP, reason: 'invalid-or-unparseable-devil-verdict' };
}

async function callIsolatedDevilModel(
  evidence: string,
  priorPYes: number,
  opts: RunDevilReviewOpts,
): Promise<{ verdict: DevilVerdict; adjPYes: number; reason: string }> {
  const endpoint = resolveDevilModelEndpoint(opts);
  const { baseUrl, token, model } = endpoint;
  const headers: Record<string, string> = token
    ? { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': token, authorization: `Bearer ${token}` }
    : { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
  try {
    const resp = await (opts.fetchImpl ?? fetch)(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      body: JSON.stringify({
        model,
        max_tokens: 700,
        thinking: { type: 'enabled', budget_tokens: 256 },
        system: DEVIL_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: evidence }],
      }),
    });
    if (!resp.ok) return { verdict: 'ERROR', adjPYes: clampProb(priorPYes), reason: `http-${resp.status}` };
    const payload = (await resp.json()) as { content?: Array<{ type?: string; text?: string }> };
    const text = (payload.content ?? []).filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text ?? '').join('\n');
    return parseDevilVerdict(text, priorPYes, { enforceAntiRubberStamp: true });
  } catch (err) {
    return { verdict: 'ERROR', adjPYes: clampProb(priorPYes), reason: `fetch-err:${(err instanceof Error ? err.message : String(err)).slice(0, 120)}` };
  }
}

export async function runDevilReview(opts: RunDevilReviewOpts): Promise<RunDevilReviewResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const arm = opts.forceArm ?? assignDevilArm(opts.marketId, nowMs);
  const report = await (opts.inspectFn ?? inspectMarketLive)(opts.marketId, { sizeUsd: opts.sizeUsd ?? 25, includeTape: true });
  const yesMid = report.yes.microPrice ?? report.yes.vwapPrice ?? report.yes.bestAsk ?? null;
  const priorPYes = clampProb(opts.priorProbYes ?? yesMid ?? 0.5);
  // Post-72h Sprint fix: reject obvious pYes/pNo side inversion on NO orders before polluting DB with -8800bps KILL
  if (
    opts.side === 'NO' &&
    opts.priorProbYes !== undefined &&
    yesMid !== null &&
    Number.isFinite(yesMid) &&
    yesMid < 0.35 &&
    priorPYes > 0.7 &&
    priorPYes - yesMid > 0.4
  ) {
    throw new Error(
      `PROB_SIDE_INVERSION: side=NO received priorProbYes=${priorPYes.toFixed(2)} vs yesMid=${yesMid.toFixed(2)} (passed pNo instead of pYes; pass estimated YES probability)`,
    );
  }
  const query = opts.query?.trim() || report.question.split(/\s+/).filter(Boolean).slice(0, 4).join(' ');
  const news = query ? await (opts.newsFn ?? fetchCleanNewsDigest)(query, { maxItems: 4 }) : [];
  const evidence = (buildDevilEvidence(report, news, opts.side, priorPYes) + (opts.extraEvidence ? `\n${opts.extraEvidence}` : '')).slice(0, 2000);

  const t0 = Date.now();
  const detGate = evaluateDeterministicDevilGate(report, opts.side, priorPYes, opts.sizeUsd ?? 25);
  let out: { verdict: DevilVerdict; adjPYes: number; reason: string } = {
    verdict: 'CAUTION',
    adjPYes: priorPYes,
    reason: 'inline-arm: no deterministic veto; primary /poly-live [DEVIL] must verify before entry',
  };
  let latencyMs = 0;
  if (detGate?.hardVeto) {
    // Desk 4 Deterministic-First: hard quantitative veto applies to BOTH arms with 0 LLM calls.
    out = { verdict: detGate.verdict, adjPYes: detGate.adjPYes, reason: detGate.reason };
  } else if (arm === 'subagent') {
    out = await callIsolatedDevilModel(evidence, priorPYes, opts);
    latencyMs = Math.max(1, Date.now() - t0);
  } else if (detGate) {
    // Inline arm honors deterministic CAUTION (e.g. opposing OBI + tape) instead of blind PROCEED.
    out = { verdict: detGate.verdict, adjPYes: detGate.adjPYes, reason: detGate.reason };
  }

  const row: DevilReviewRow = {
    id: `devil-${nowMs}-${crypto.randomBytes(3).toString('hex')}`,
    market_id: opts.marketId,
    question: report.question.slice(0, 240),
    side: opts.side,
    arm,
    verdict: out.verdict,
    adj_p_yes: out.adjPYes,
    reason: out.reason,
    is_probe: opts.isProbe ? 1 : 0,
    latency_ms: latencyMs,
    created_at: nowMs,
  };

  const store = new SqlitePaperStore(opts.dbPath);
  const resolvedDbPath = store.dbPath;
  store.close();
  const db = new DatabaseSync(resolvedDbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    ensureDevilTable(db);
    db.prepare(
      `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.id, row.market_id, row.question, row.side, row.arm, row.verdict, row.adj_p_yes, row.reason, row.is_probe, row.latency_ms, row.created_at);
  } finally {
    db.close();
  }
  return { row, evidenceChars: evidence.length };
}
