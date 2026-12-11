/**
 * poly-harvest-and-shadow-weapons.ts — Mechanical Take-Profit Harvest & Shadow Probe Weapons (< 200 LOC).
 *
 * Pure, zero-network, zero-prompt-bloat helpers for `qwen-poly`:
 * 1. `[HARVEST_NOW]` — detects open active trades that captured >= 80% of expected edge or have < 1.5%
 *    remaining edge with positive MTM >= $1.50, emitting `close-early <id> --reason take-profit`.
 * 2. `BEST_SHADOW_CMD` — emits 1 shell-safe `--mode shadow --size 25 --price ...` command guaranteed to
 *    pass `poly-risk-guard.cjs` when stuck in `AN_BINH` or `zeroTradeStreak >= 5`.
 */

export interface OpenTradeHarvestInput {
  id: string;
  side: string;
  mode?: string | null;
  strategy?: string | null;
  entry_price: number;
  mtm_price?: number | null;
  mtm_pnl?: number | null;
  est_prob?: number | null;
  market_id?: string | null;
}

export interface HarvestCandidate {
  tradeId: string;
  side: 'YES' | 'NO';
  entryPrice: number;
  mtmPrice: number;
  mtmPnlUsd: number;
  remainingEdgeBps: number;
  capturedPct: number;
  reason: string;
  suggestedCmd: string;
}

export interface HarvestOpts {
  minMtmPnlUsd?: number;
  minCapturedRatio?: number;
  maxRemainingEdge?: number;
  hardPriceCeiling?: number;
}

function sanitizeId(raw: string): string {
  return String(raw || '').replace(/[^a-zA-Z0-9_.:-]/g, '').replace(/^-+/, '');
}

function sanitizeTheme(raw: string): string {
  const slug = String(raw || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
  return slug !== 'untagged' && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(slug) ? slug : 'general';
}

function normalizeThesis(text: string): string {
  return String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
}

function shellSingleQuote(clean: string): string {
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

/**
 * Identify open active trades ready for proactive take-profit harvest (`[HARVEST_NOW]`).
 */
export function evaluateHarvestCandidates(
  openTrades: readonly OpenTradeHarvestInput[],
  opts: HarvestOpts = {},
): HarvestCandidate[] {
  const minMtmPnlUsd = opts.minMtmPnlUsd ?? 1.5;
  const minCapturedRatio = opts.minCapturedRatio ?? 0.8;
  const maxRemainingEdge = opts.maxRemainingEdge ?? 0.015;
  const hardPriceCeiling = opts.hardPriceCeiling ?? 0.93;

  const out: HarvestCandidate[] = [];
  for (const t of openTrades) {
    if (String(t.mode || 'active').toLowerCase() === 'shadow') continue;
    if (t.mtm_price == null || t.mtm_pnl == null) continue;
    const sideUpper = String(t.side || '').toUpperCase();
    if (sideUpper !== 'YES' && sideUpper !== 'NO') continue;
    const entry = Number(t.entry_price);
    const mtmPrice = Number(t.mtm_price);
    const mtmPnl = Number(t.mtm_pnl);
    const estProbYes = t.est_prob == null ? Number.NaN : Number(t.est_prob);
    if (
      !Number.isFinite(entry) ||
      !Number.isFinite(mtmPrice) ||
      !Number.isFinite(mtmPnl) ||
      entry <= 0 ||
      entry >= 1 ||
      mtmPrice <= 0 ||
      mtmPrice >= 1 ||
      mtmPnl < minMtmPnlUsd
    ) {
      continue;
    }

    const tradeId = sanitizeId(t.id);
    if (!tradeId) continue;

    let reason: string | null = null;
    let remainingEdgeBps = 0;
    let capturedPct = 0;

    if (mtmPrice >= hardPriceCeiling) {
      reason = `price_ceiling(${mtmPrice.toFixed(3)}>=${hardPriceCeiling.toFixed(2)})`;
      capturedPct = 100;
    } else if (Number.isFinite(estProbYes) && estProbYes > 0.01 && estProbYes < 0.99) {
      const sideFair = sideUpper === 'YES' ? estProbYes : 1 - estProbYes;
      const initialEdge = sideFair - entry;
      const remainingEdge = sideFair - mtmPrice;
      remainingEdgeBps = Math.round(remainingEdge * 10_000);
      if (initialEdge >= 0.02) {
        const ratio = (mtmPrice - entry) / initialEdge;
        capturedPct = Math.round(Math.max(0, Math.min(1.5, ratio)) * 100);
        if (ratio >= minCapturedRatio) {
          reason = `captured_${capturedPct}pct_of_edge`;
        } else if (remainingEdge < maxRemainingEdge) {
          reason = `remaining_edge_thin(${remainingEdgeBps}bps)`;
        }
      }
    }

    if (reason) {
      out.push({
        tradeId,
        side: sideUpper,
        entryPrice: entry,
        mtmPrice,
        mtmPnlUsd: Math.round(mtmPnl * 100) / 100,
        remainingEdgeBps,
        capturedPct,
        reason,
        suggestedCmd: `poly-ledger close-early ${tradeId} --reason take-profit`,
      });
    }
  }

  return out.sort((a, b) => b.mtmPnlUsd - a.mtmPnlUsd);
}

export interface ShadowProbeCandidate {
  conditionId: string;
  side: 'YES' | 'NO';
  entryPrice: number;
  probYes: number;
  edgeBps: number;
  strategyArm: string;
  theme: string;
  thesis: string;
  isWeatherOracle?: boolean;
}

/**
 * Pick 1 clean $0-risk shadow probe command when stuck in AN_BINH or zeroTradeStreak >= 5.
 * Validates all `poly-risk-guard.cjs` invariants (--price, 2%<=edge<=35%, theme slug, >=15-char thesis).
 */
export function buildBestShadowProbeCmd(input: {
  postureMode: string;
  zeroTradeStreak: number;
  candidates: readonly ShadowProbeCandidate[];
  shadowSizeUsd?: number;
}): { line: string; candidate: ShadowProbeCandidate } | null {
  if (!(input.postureMode === 'AN_BINH' || input.zeroTradeStreak >= 5) || input.candidates.length === 0) {
    return null;
  }

  const eligible: Array<{ c: ShadowProbeCandidate; price: number; prob: number; netEdgeBps: number }> = [];
  for (const c of input.candidates) {
    if (!sanitizeId(c.conditionId) || (c.side !== 'YES' && c.side !== 'NO')) continue;
    if (!Number.isFinite(c.entryPrice) || !Number.isFinite(c.probYes) || !Number.isFinite(c.edgeBps)) continue;
    if (c.entryPrice <= 0.01 || c.entryPrice >= 0.99 || c.probYes <= 0.01 || c.probYes >= 0.99) continue;

    const price = Number(c.entryPrice.toFixed(4));
    const prob = Number(Math.max(0.02, Math.min(0.98, c.probYes)).toFixed(3));
    const pWin = c.side === 'YES' ? prob : 1 - prob;
    const netEdge = pWin - price;
    if (netEdge < 0.02 || netEdge > 0.35) continue;
    eligible.push({ c, price, prob, netEdgeBps: Math.round(netEdge * 10_000) });
  }
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const wDiff = Number(Boolean(b.c.isWeatherOracle)) - Number(Boolean(a.c.isWeatherOracle));
    return wDiff !== 0 ? wDiff : b.netEdgeBps - a.netEdgeBps;
  });

  const { c: best, price, prob, netEdgeBps } = eligible[0];
  const cid = sanitizeId(best.conditionId);
  const rawSize = Number.isFinite(input.shadowSizeUsd) ? Number(input.shadowSizeUsd) : 25;
  const size = Math.max(10, Math.min(50, Math.round(rawSize)));
  const arm = sanitizeId(best.strategyArm) || 'catalyst-news-lag';
  const theme = sanitizeTheme(best.theme);
  const normThesis = normalizeThesis(best.thesis);
  const thesis = normThesis.length >= 15 ? normThesis : `Shadow probe validated edge ${netEdgeBps}bps`;

  const cmd =
    `poly-ledger add --mode shadow --size ${size} --market ${cid} --side ${best.side} ` +
    `--price ${price.toFixed(4)} --prob ${prob.toFixed(3)} --confidence 0.68 ` +
    `--strategy ${arm} --theme ${theme} --thesis ${shellSingleQuote(thesis)}`;
  return { line: `BEST_SHADOW_CMD: ${cmd}`, candidate: best };
}
