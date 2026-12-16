/**
 * poly-binh-phap-ambush.ts — Honest 0%-Fee Resting Maker Ambush Engine.
 * Ch. 3 & 6 (Mưu Công / Hư Thực): Fills ONLY when live CLOB bestAsk or post-placement print <= limit_price.
 * ALPHA-04: optional Engine C maintenance hook — CANCEL_ADVERSE pulls the bid before fill
 * evaluation, REPRICE lowers limit_price so the fill check uses the fresh edge. The live
 * probe factory (makeAmbushMaintenanceProbe + makeSweepSnapshotCache) lives here so the
 * ambush engine owns its own maintenance evaluation end-to-end.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { PaperTradeRow, SqlitePaperStore } from './sqlite-paper-store';
import { computeWarPosture, resolveEffectiveBankrollUsd } from './poly-binh-phap-engine';
import { validateThesisSideConsistency } from './poly-realtime-streamer-risk-guards';
import { inspectMarketLive, type MarketInspectionReport } from './poly-desk-inspector';
import { evaluateMakerQuoteMaintenance } from './poly-cross-venue-transfer-engine';
import { UNCAPPED_REA_SHADOW_ARMS } from './poly-rea-fast-fail';
import { computeMicrostructureToxicity } from './poly-cross-venue-microprice';
import type { MakerAmbushRow, WarPostureState } from './poly-binh-phap-types';
import type { MakerMaintenanceReport, PolymarketTargetBook } from './poly-cross-venue-types';

const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;
const AMBUSH_MIN_TTL_MS = 4 * MS_PER_HOUR; // 4h (14_400_000ms)
const AMBUSH_MAX_TTL_MS = 12 * MS_PER_HOUR; // 12h (43_200_000ms)
const AMBUSH_DEFAULT_TTL_MS = 6 * MS_PER_HOUR; // 6h default when expiry unknown
const AMBUSH_SHORT_EXPIRY_FLOOR_MS = 30 * MS_PER_MIN; // 30m floor for very short expiries
const AMBUSH_TICK_SIZE = 0.01;

/**
 * Dynamic resting Maker Ambush TTL (4h–12h):
 * - Unknown expiry -> 6h default.
 * - < 8h to expiry -> capped at 50% of remaining expiry (floor 30m).
 * - >= 8h to expiry -> scales at 50% of remaining expiry between 4h and 12h.
 */
export function computeAmbushTtlMs(hoursToExpiry?: number | null): number {
  if (hoursToExpiry === undefined || hoursToExpiry === null || !Number.isFinite(hoursToExpiry) || hoursToExpiry <= 0) {
    return AMBUSH_DEFAULT_TTL_MS;
  }
  const halfRemainingMs = Math.round(hoursToExpiry * 0.5 * MS_PER_HOUR);
  if (hoursToExpiry < 8) {
    return Math.max(AMBUSH_SHORT_EXPIRY_FLOOR_MS, Math.min(AMBUSH_MIN_TTL_MS, halfRemainingMs));
  }
  return Math.max(AMBUSH_MIN_TTL_MS, Math.min(AMBUSH_MAX_TTL_MS, halfRemainingMs));
}

/**
 * Competitive post-only Maker placement:
 * prefers `min(bestBid + 0.01, fairProb - minEdge)` clamped to `[0.01, bestAsk - 0.01]`
 * so the resting bid improves queue priority without ever crossing the spread.
 */
export function computeCompetitiveAmbushLimitPrice(params: {
  bestBid?: number | null;
  bestAsk?: number | null;
  fairProb: number;
  minEdge: number;
  fallbackLimitPrice?: number;
}): number {
  const maxByEdge = params.fairProb - params.minEdge;
  const rawTarget =
    typeof params.bestBid === 'number' && Number.isFinite(params.bestBid) && params.bestBid > 0 && params.bestBid < 1
      ? Math.min(params.bestBid + AMBUSH_TICK_SIZE, maxByEdge)
      : params.fallbackLimitPrice !== undefined
        ? params.fallbackLimitPrice
        : maxByEdge;
  const maxByAsk =
    typeof params.bestAsk === 'number' && Number.isFinite(params.bestAsk) && params.bestAsk > 0.02
      ? Math.min(0.98, params.bestAsk - AMBUSH_TICK_SIZE)
      : 0.98;
  const clamped = Math.max(0.01, Math.min(maxByAsk, rawTarget));
  return Number(clamped.toFixed(4));
}

/**
 * Noise-resistant CANCEL_ADVERSE evaluation:
 * only cancels for fair-value movement when fairProb moves against us by more than
 * `max(0.015, 0.5 * initialEdge)` (i.e. max(150 bps, 50% initialEdge)), or when
 * reference quote is stale / toxicity spikes.
 */
export function shouldCancelAdverseAmbush(params: {
  side: 'YES' | 'NO';
  entryFairProbYes: number;
  currentFairProbYes: number;
  restingLimitPrice: number;
  refQuoteAgeMs?: number;
  toxicityScore?: number;
  maxRefAgeMs?: number;
  maxToxicity?: number;
}): { cancel: boolean; reason?: string; adverseMove: number; threshold: number } {
  const sideEntryFair = params.side === 'YES' ? params.entryFairProbYes : 1 - params.entryFairProbYes;
  const sideCurrentFair = params.side === 'YES' ? params.currentFairProbYes : 1 - params.currentFairProbYes;
  const initialEdge = Math.max(0, sideEntryFair - params.restingLimitPrice);
  const adverseMove = Number((sideEntryFair - sideCurrentFair).toFixed(6));
  const threshold = Number(Math.max(0.015, 0.5 * initialEdge).toFixed(6));

  if ((params.refQuoteAgeMs ?? 0) > (params.maxRefAgeMs ?? 15_000)) {
    return { cancel: true, reason: 'stale_reference_quote', adverseMove, threshold };
  }
  if ((params.toxicityScore ?? 0) >= (params.maxToxicity ?? 0.75)) {
    return { cancel: true, reason: 'high_toxicity', adverseMove, threshold };
  }
  if (adverseMove > threshold + 1e-9) {
    return { cancel: true, reason: 'adverse_fair_value_move', adverseMove, threshold };
  }
  return { cancel: false, adverseMove, threshold };
}

function ensureAmbushTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS poly_maker_ambushes (
    id TEXT PRIMARY KEY, condition_id TEXT NOT NULL, question TEXT NOT NULL, token_id TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('YES', 'NO')), limit_price REAL NOT NULL, size_usd REAL NOT NULL,
    est_prob_yes REAL NOT NULL, confidence REAL NOT NULL, strategy_arm TEXT NOT NULL, theme TEXT NOT NULL,
    thesis TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'resting', created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, filled_trade_id TEXT, mode TEXT NOT NULL DEFAULT 'active'
  ); CREATE INDEX IF NOT EXISTS idx_ambush_status ON poly_maker_ambushes(status, expires_at);`);
  const cols = db.prepare('PRAGMA table_info(poly_maker_ambushes)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'mode')) {
    db.exec("ALTER TABLE poly_maker_ambushes ADD COLUMN mode TEXT NOT NULL DEFAULT 'active'");
  }
}

export function currentPostureForStore(store: SqlitePaperStore, nowMs = Date.now()): WarPostureState {
  const sc = store.scorecard(nowMs);
  const open = store.list({ status: 'open', mode: 'active', limit: 100 });
  const openMtm = open.reduce((s, r) => s + (r.mtm_pnl ?? 0), 0);
  const zombies = open.filter((r) => !r.theme || r.theme === 'untagged' || r.est_prob === null).length;
  return computeWarPosture({ dailyRealizedPnl: sc.dailyRealizedPnl, openMtmPnl: openMtm, brierScore: sc.brierScore, untaggedZombieCount: zombies });
}

export function placeMakerAmbush(
  store: SqlitePaperStore,
  input: {
    conditionId: string; question: string; tokenId: string; side: 'YES' | 'NO';
    limitPrice: number; currentBestBid?: number | null; currentBestAsk?: number | null;
    sizeUsd: number; estProbYes: number; confidence: number; strategyArm: string;
    theme: string; thesis: string; ttlMinutes?: number; ttlSeconds?: number; hoursToExpiry?: number;
    nowMs?: number; bankrollUsd?: number; mode?: 'active' | 'shadow';
  },
): MakerAmbushRow {
  const now = input.nowMs ?? Date.now();
  const mode: 'active' | 'shadow' = input.mode === 'shadow' ? 'shadow' : 'active';
  const posture = currentPostureForStore(store, now);
  if (mode === 'active' && posture.mode === 'AN_BINH') {
    throw new Error(`WarPosture AN_BINH active (${posture.rationale}) — new active ambushes frozen`);
  }
  if (input.thesis.trim().length < 15 || input.confidence < 0.6 || input.confidence > 1) {
    throw new Error('Maker ambush requires thesis >= 15 chars and confidence in [0.60, 1.00]');
  }
  if (input.estProbYes <= 0.01 || input.estProbYes >= 0.99) throw new Error(`Invalid estProbYes ${input.estProbYes}`);
  const normTheme = input.theme.trim().toLowerCase();
  if (!normTheme || normTheme === 'untagged' || !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(normTheme)) {
    throw new Error(`Invalid ambush theme "${input.theme}"`);
  }
  const strat = store.getStrategy(input.strategyArm);
  if (mode === 'active' && strat && strat.status === 'pruned') {
    throw new Error(`Strategy "${input.strategyArm}" is PRUNED — cannot place active maker ambush`);
  }
  const banditMult = strat && strat.kelly_multiplier > 0 ? strat.kelly_multiplier : 1.0;
  const minAllowedStake = mode === 'shadow' ? 1 : 10;
  const maxAllowedStake = mode === 'shadow' ? 25 : posture.maxStakeUsd;
  const minEdge = mode === 'shadow' ? Math.min(posture.minNetEdge, 0.03) : posture.minNetEdge;
  if (input.sizeUsd < minAllowedStake || input.sizeUsd > maxAllowedStake) {
    throw new Error(`Ambush size $${input.sizeUsd} outside ${mode === 'shadow' ? 'SHADOW' : posture.mode} bounds [$${minAllowedStake}, $${maxAllowedStake}]`);
  }
  const pWin = input.side === 'YES' ? input.estProbYes : 1 - input.estProbYes;
  const effectiveLimitPrice =
    input.currentBestBid !== undefined && input.currentBestBid !== null
      ? computeCompetitiveAmbushLimitPrice({
          bestBid: input.currentBestBid,
          bestAsk: input.currentBestAsk,
          fairProb: pWin,
          minEdge,
          fallbackLimitPrice: input.limitPrice,
        })
      : input.limitPrice;
  if (effectiveLimitPrice <= 0.01 || effectiveLimitPrice >= 0.98) throw new Error(`Invalid limitPrice ${effectiveLimitPrice}`);
  if (input.currentBestAsk !== null && input.currentBestAsk !== undefined && effectiveLimitPrice >= input.currentBestAsk) {
    throw new Error(`Passive Maker limitPrice ${effectiveLimitPrice} must sit below current bestAsk ${input.currentBestAsk}`);
  }
  const yesProxy = input.side === 'YES' ? effectiveLimitPrice : 1 - effectiveLimitPrice;
  const invErr = validateThesisSideConsistency(input.thesis, input.estProbYes, yesProxy);
  if (invErr) throw new Error(invErr);

  const edge = pWin - effectiveLimitPrice;
  if (edge < minEdge - 1e-6 || edge > 0.35 + 1e-6) {
    throw new Error(`Maker net edge ${(edge * 100).toFixed(2)}% outside [${(minEdge * 100).toFixed(1)}%, 35.0%]`);
  }
  const scorecard = store.scorecard(now);
  const bankrollUsd = resolveEffectiveBankrollUsd(input.bankrollUsd, scorecard.totalRealizedPnl);
  const kellyCap = Math.min(maxAllowedStake, Math.max(10, Math.round(bankrollUsd * 0.25 * banditMult * (edge / (1 - effectiveLimitPrice)) * 100) / 100));
  if (input.sizeUsd > kellyCap + 0.5) {
    throw new Error(`Ambush size $${input.sizeUsd} exceeds Bandit Quarter-Kelly ceiling $${kellyCap.toFixed(2)}`);
  }

  const open = store.list({ status: 'open', mode, limit: mode === 'shadow' ? 200 : 100 });
  const hasOpenDuplicate =
    mode === 'shadow'
      ? hasOpenNonBenchmarkShadowTrade(store, input.conditionId)
      : open.some((t) => t.market_id === input.conditionId);
  if (hasOpenDuplicate) {
    throw new Error(`Market ${input.conditionId} already has an open ${mode} position`);
  }
  const otherResting = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode }).filter((r) => r.condition_id !== input.conditionId);
  if (mode === 'active') {
    const themeOpen = (scorecard.openByTheme[normTheme]?.count ?? 0) + otherResting.filter((r) => r.theme === normTheme).length;
    if (open.length + otherResting.length >= 20 || themeOpen >= 2) {
      throw new Error(`Portfolio or theme="${normTheme}" cap reached (open+resting=${open.length + otherResting.length}/20, theme=${themeOpen}/2)`);
    }
  } else {
    const isUncappedReaShadow = UNCAPPED_REA_SHADOW_ARMS.has(input.strategyArm.trim().toLowerCase());
    if (!isUncappedReaShadow) {
      const cappedOpen = open.filter((t) => !UNCAPPED_REA_SHADOW_ARMS.has((t.strategy ?? '').trim().toLowerCase()));
      const cappedResting = otherResting.filter((r) => !UNCAPPED_REA_SHADOW_ARMS.has((r.strategy_arm ?? '').trim().toLowerCase()));
      const themeOpen =
        cappedOpen.filter((t) => (t.theme ?? '').toLowerCase() === normTheme).length +
        cappedResting.filter((r) => r.theme === normTheme).length;
      if (cappedOpen.length + cappedResting.length >= 40 || themeOpen >= 4) {
        throw new Error(`Shadow portfolio or theme="${normTheme}" cap reached (open+resting=${cappedOpen.length + cappedResting.length}/40, theme=${themeOpen}/4)`);
      }
    }
  }

  const db = store.getDb();
  ensureAmbushTable(db);
  db.prepare("UPDATE poly_maker_ambushes SET status = 'expired' WHERE status = 'resting' AND expires_at <= ?").run(now);

  // Avoid self-cancellation churn: keep existing non-stale resting order on same market+side+mode within 1 tick
  const existing = db
    .prepare(
      "SELECT * FROM poly_maker_ambushes WHERE condition_id = ? AND side = ? AND mode = ? AND status = 'resting' AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(input.conditionId, input.side, mode, now) as unknown as MakerAmbushRow | undefined;
  if (existing && Math.abs(existing.limit_price - effectiveLimitPrice) <= AMBUSH_TICK_SIZE + 1e-9) {
    return existing;
  }

  db.prepare(
    "UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE condition_id = ? AND mode = ? AND status = 'resting'",
  ).run(input.conditionId, mode);

  const id = `ambush-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const ttlMs =
    input.ttlSeconds !== undefined && Number.isFinite(input.ttlSeconds)
      ? Math.max(15, Math.round(input.ttlSeconds)) * 1_000
      : input.ttlMinutes !== undefined
        ? Math.max(5, input.ttlMinutes) * MS_PER_MIN
        : computeAmbushTtlMs(input.hoursToExpiry);
  const expiresAt = now + ttlMs;
  db.prepare(
    `INSERT INTO poly_maker_ambushes
     (id, condition_id, question, token_id, side, limit_price, size_usd, est_prob_yes, confidence,
      strategy_arm, theme, thesis, status, created_at, expires_at, filled_trade_id, mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'resting', ?, ?, NULL, ?)`,
  ).run(
    id, input.conditionId, input.question, input.tokenId, input.side, effectiveLimitPrice,
    input.sizeUsd, input.estProbYes, input.confidence, input.strategyArm.toLowerCase(),
    input.theme.toLowerCase(), input.thesis.trim(), now, expiresAt, mode,
  );
  return db.prepare('SELECT * FROM poly_maker_ambushes WHERE id = ?').get(id) as unknown as MakerAmbushRow;
}

export function listMakerAmbushes(
  store: SqlitePaperStore,
  opts: { restingOnly?: boolean; nowMs?: number; mode?: 'active' | 'shadow' | 'all' } = {},
): MakerAmbushRow[] {
  const now = opts.nowMs ?? Date.now();
  const modeFilter = opts.mode ?? 'active';
  const db = store.getDb();
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (!store.readOnly) {
    ensureAmbushTable(db);
    db.prepare("UPDATE poly_maker_ambushes SET status = 'expired' WHERE status = 'resting' AND expires_at <= ?").run(now);
  }
  if (opts.restingOnly) {
    where.push("status = 'resting'");
    if (store.readOnly) {
      where.push('expires_at > ?');
      params.push(now);
    }
  }
  if (modeFilter !== 'all') {
    where.push('mode = ?');
    params.push(modeFilter);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const limitClause = opts.restingOnly ? '' : ' LIMIT 30';
  const sql = `SELECT * FROM poly_maker_ambushes ${whereClause} ORDER BY created_at DESC${limitClause}`;
  try {
    return db.prepare(sql).all(...params) as unknown as MakerAmbushRow[];
  } catch (err) {
    if (store.readOnly && err instanceof Error && /no such table/i.test(err.message)) {
      return [];
    }
    throw err;
  }
}

function cancelRestingAmbush(store: SqlitePaperStore, id: string): boolean {
  const db = store.getDb();
  const res = db.prepare("UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE id = ? AND status = 'resting'").run(id);
  return Number(res.changes ?? 0) === 1;
}

function repriceRestingAmbush(store: SqlitePaperStore, id: string, newLimitPrice: number): boolean {
  const db = store.getDb();
  const res = db.prepare("UPDATE poly_maker_ambushes SET limit_price = ? WHERE id = ? AND status = 'resting'").run(newLimitPrice, id);
  return Number(res.changes ?? 0) === 1;
}

// ─── ALPHA-04: Engine C maker-quote maintenance probe (best-effort) ───────────
// Sweep call sites pass this to sweepAndFillMakerAmbushes: each resting bid is
// re-checked against the live Polymarket book. CANCEL_ADVERSE pulls the bid BEFORE
// fill evaluation; REPRICE lowers limit_price so the fill check uses the fresh edge.
// A throwing probe is fail-open (bid kept as-is) — maintenance must never block fills.

/** Memoizes inspectMarketLive per conditionId+size within ONE sweep (bounds extra fetches). */
export function makeSweepSnapshotCache(): (conditionId: string, sizeUsd: number) => Promise<MarketInspectionReport | null> {
  const cache = new Map<string, Promise<MarketInspectionReport | null>>();
  return (conditionId, sizeUsd) => {
    const key = `${conditionId}:${sizeUsd}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = inspectMarketLive(conditionId, { sizeUsd, includeTape: false }).catch(() => null);
      cache.set(key, pending);
    }
    return pending;
  };
}

export function makeAmbushMaintenanceProbe(
  fetchSnap: (conditionId: string, sizeUsd: number) => Promise<MarketInspectionReport | null>,
  fetchExternalFairYes?: (conditionId: string) => number | null,
): (amb: MakerAmbushRow) => Promise<MakerMaintenanceReport | null> {
  return async (amb) => {
    const snap = await fetchSnap(amb.condition_id, amb.size_usd);
    if (!snap) return null;
    // P0-1: NEVER use Polymarket's internal microPrice/vwapPrice as `currentFairProbYes`
    // against `initialEdgeBps` (which is computed from our model's `est_prob_yes`).
    // Internal microPrice sits within ~1-2c of `limit_price`, which caused 100% false
    // `CANCEL_ADVERSE` self-cancellations (0/24 filled). Only compare against a true
    // external oracle fair probability when provided; otherwise keep `amb.est_prob_yes`
    // so maintenance still enforces toxicity >= 0.7 without self-cancelling healthy bids.
    const extFair = fetchExternalFairYes?.(amb.condition_id) ?? null;
    const fairYes =
      extFair !== null && Number.isFinite(extFair) && extFair > 0 && extFair < 1
        ? extFair
        : amb.est_prob_yes;
    const pWinSide = amb.side === 'YES' ? amb.est_prob_yes : 1 - amb.est_prob_yes;
    const initialEdgeBps = Math.max(0, Math.round((pWinSide - amb.limit_price) * 10_000));
    const book: PolymarketTargetBook = {
      conditionId: snap.conditionId,
      title: snap.question,
      yesBid: snap.yes.bestBid ?? snap.yes.bestAsk ?? 0,
      yesAsk: snap.yes.bestAsk ?? snap.yes.bestBid ?? 0,
      yesBidSizeUsd: snap.yes.bidDepthWithin4cUsd,
      yesAskSizeUsd: snap.yes.depthWithin4cUsd,
      closeTimeMs: null,
      oracleClass: 'UMA_OBJECTIVE',
      yesObi4c: snap.yes.obi4c,
      tapeImbalance: snap.tape?.tapeImbalance ?? null,
      tapeDominantSide: snap.tape?.dominantSide ?? null,
      observedAtMs: Date.now(),
    };
    const tox = computeMicrostructureToxicity(book, amb.side, 0);
    return evaluateMakerQuoteMaintenance({
      side: amb.side,
      restingLimitPrice: amb.limit_price,
      initialEdgeBps,
      currentFairProbYes: fairYes,
      basisBufferBps: 20,
      refQuoteAgeMs: 0,
      toxicityScore: tox.toxicityScore,
    });
  };
}

export function cancelPrunedArmAmbushes(store: SqlitePaperStore, strategyArm?: string): number {
  const db = store.getDb();
  ensureAmbushTable(db);
  if (strategyArm) {
    const res = db
      .prepare(
        "UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE status = 'resting' AND mode = 'active' AND strategy_arm = ?",
      )
      .run(strategyArm);
    return Number(res.changes ?? 0);
  }
  const res = db
    .prepare(
      "UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE status = 'resting' AND mode = 'active' AND strategy_arm IN (SELECT name FROM poly_strategies WHERE status = 'pruned')",
    )
    .run();
  return Number(res.changes ?? 0);
}

export async function sweepAndFillMakerAmbushes(
  store: SqlitePaperStore,
  opts: {
    nowMs?: number;
    quoteProbe?: (ambush: MakerAmbushRow) => Promise<{
      bestAsk: number | null;
      lowestPrintSincePlacement: number | null;
      currentFairProbYes?: number | null;
      refQuoteAgeMs?: number;
      toxicityScore?: number;
      basisBufferBps?: number;
    }>;
    /**
     * ALPHA-04 Engine C maker-quote maintenance (best-effort). CANCEL_ADVERSE cancels the
     * resting bid BEFORE fill evaluation; REPRICE lowers limit_price so the fill check uses
     * the fresh edge. A throwing probe is fail-open (bid kept as-is).
     */
    maintenanceProbe?: (ambush: MakerAmbushRow) => Promise<MakerMaintenanceReport | null>;
  } = {},
): Promise<PaperTradeRow[]> {
  const now = opts.nowMs ?? Date.now();
  const resting = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'all' });
  if (resting.length === 0 || (!opts.quoteProbe && !opts.maintenanceProbe)) return [];

  const filled: PaperTradeRow[] = [];
  for (const amb of resting) {
    // Fail-closed: if a strategy arm was pruned after the resting ambush was placed,
    // immediately cancel the resting active ambush instead of filling it.
    if ((amb.mode ?? 'active') === 'active') {
      const strat = store.getStrategy(amb.strategy_arm);
      if (strat?.status === 'pruned') {
        cancelRestingAmbush(store, amb.id);
        continue;
      }
    }
    let current = amb;
    if (opts.maintenanceProbe) {
      let maint: MakerMaintenanceReport | null = null;
      try {
        maint = await opts.maintenanceProbe(amb);
      } catch {
        maint = null; // Fail-open: a broken maintenance probe must never cancel or reprice a resting bid
      }
      if (maint?.decision === 'CANCEL_ADVERSE') {
        cancelRestingAmbush(store, amb.id);
        continue;
      }
      if (maint?.decision === 'REPRICE' && maint.suggestedLimitPrice !== null && Number.isFinite(maint.suggestedLimitPrice)) {
        const newLimit = Math.min(Math.max(maint.suggestedLimitPrice, 0.02), 0.96);
        if (newLimit < current.limit_price && repriceRestingAmbush(store, amb.id, newLimit)) {
          current = { ...current, limit_price: newLimit };
        }
      }
    }
    if (!opts.quoteProbe) continue;
    const quote = await opts.quoteProbe(current);
    // Noise-resistant CANCEL_ADVERSE: only cancel when adverse fair-value move > max(150 bps, 50% initialEdge), stale quote, or toxicity spike
    if (
      quote.currentFairProbYes !== undefined ||
      quote.toxicityScore !== undefined ||
      quote.refQuoteAgeMs !== undefined
    ) {
      const adverseCheck = shouldCancelAdverseAmbush({
        side: current.side,
        entryFairProbYes: current.est_prob_yes,
        currentFairProbYes:
          quote.currentFairProbYes === undefined || quote.currentFairProbYes === null
            ? current.est_prob_yes
            : quote.currentFairProbYes,
        restingLimitPrice: current.limit_price,
        refQuoteAgeMs: quote.refQuoteAgeMs ?? 0,
        toxicityScore: quote.toxicityScore ?? 0,
      });
      if (adverseCheck.cancel) {
        cancelRestingAmbush(store, current.id);
        continue;
      }
    }
    const requireStrictCross =
      amb.mode === 'shadow' && UNCAPPED_REA_SHADOW_ARMS.has(amb.strategy_arm.trim().toLowerCase());
    const fillThreshold = requireStrictCross
      ? current.limit_price - AMBUSH_TICK_SIZE + 1e-6
      : current.limit_price + 1e-6;
    const crossedByAsk = quote.bestAsk !== null && quote.bestAsk > 0 && quote.bestAsk <= fillThreshold;
    const crossedByPrint =
      quote.lowestPrintSincePlacement !== null &&
      quote.lowestPrintSincePlacement > 0 &&
      quote.lowestPrintSincePlacement <= fillThreshold;
    if (!crossedByAsk && !crossedByPrint) continue;

    const ambMode: 'active' | 'shadow' = amb.mode === 'shadow' ? 'shadow' : 'active';
    const posture = currentPostureForStore(store, now);
    const sc = store.scorecard(now);
    const open = store.list({ status: 'open', mode: ambMode, limit: ambMode === 'shadow' ? 200 : 100 });
    const strat = store.getStrategy(amb.strategy_arm);
    const hasOpenDuplicate =
      ambMode === 'shadow'
        ? hasOpenNonBenchmarkShadowTrade(store, amb.condition_id)
        : open.some((t) => t.market_id === amb.condition_id);
    if ((ambMode === 'active' && strat?.status === 'pruned') || hasOpenDuplicate) {
      store.getDb()
        .prepare("UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE id = ? AND status = 'resting'")
        .run(amb.id);
      continue;
    }
    if (ambMode === 'active') {
      const themeCount = sc.openByTheme[amb.theme]?.count ?? 0;
      if (posture.mode === 'AN_BINH' || open.length >= 20 || themeCount >= 2) continue;
    } else if (!requireStrictCross) {
      const cappedOpen = open.filter((t) => !UNCAPPED_REA_SHADOW_ARMS.has((t.strategy ?? '').trim().toLowerCase()));
      const themeCount = cappedOpen.filter((t) => (t.theme ?? '').toLowerCase() === amb.theme.toLowerCase()).length;
      if (cappedOpen.length >= 40 || themeCount >= 4) continue;
    }

    const tradeId = `paper-${now}-${Math.random().toString(36).slice(2, 7)}`;
    const claimRes = store.getDb()
      .prepare("UPDATE poly_maker_ambushes SET status = 'filled', filled_trade_id = ? WHERE id = ? AND status = 'resting'")
      .run(tradeId, amb.id);
    const claimed = Number(claimRes.changes ?? 0) === 1;
    if (!claimed) continue;

    try {
      store.record({
        id: tradeId, marketId: amb.condition_id, side: amb.side,
        sizeUsd: ambMode === 'shadow' ? Math.min(amb.size_usd, 25) : Math.min(amb.size_usd, posture.maxStakeUsd),
        entryPrice: current.limit_price,
        strategy: amb.strategy_arm,
        source: ambMode === 'shadow' ? 'quant-daemon-maker' : 'binh-phap-maker',
        confidence: amb.confidence,
        estProb: amb.est_prob_yes,
        thesis:
          ambMode === 'shadow'
            ? amb.thesis.startsWith('[SHADOW]')
              ? amb.thesis
              : `[SHADOW][MAKER_DAEMON] ${amb.thesis}`
            : `[PHỤC_KÍCH_MAKER 0%-fee] ${amb.thesis}`,
        theme: amb.theme, takerFee: 0, slippageBps: 0, mode: ambMode, createdAt: now,
      });
    } catch (err) {
      store.getDb()
        .prepare("UPDATE poly_maker_ambushes SET status = 'resting', filled_trade_id = NULL WHERE id = ?")
        .run(amb.id);
      throw err;
    }
    const row = store.get(tradeId);
    if (row) filled.push(row);
  }
  return filled;
}

/**
 * O(1) SQLite check for any open non-benchmark shadow trade on `conditionId`.
 * Avoids `store.list({ limit: 200 })` truncation under uncapped REA shadow volume
 * and excludes Book A (`sports-flb-taker-benchmark`) so Book B maker ambushes coexist.
 */
export function hasOpenNonBenchmarkShadowTrade(store: SqlitePaperStore, conditionId: string): boolean {
  const row = store
    .getDb()
    .prepare(
      "SELECT 1 FROM paper_trades_v3 WHERE market_id = ? AND status = 'open' AND COALESCE(mode, 'active') = 'shadow' AND LOWER(TRIM(COALESCE(strategy, ''))) != 'sports-flb-taker-benchmark' LIMIT 1",
    )
    .get(conditionId);
  return Boolean(row);
}

/**
 * 0ms synchronous strict-cross fill check for short-horizon `crypto-candle-favorite-maker`
 * shadow ambushes on live WS ticks so 5m/15m candles never miss fills between 60s maintenance sweeps.
 */
export function tryFastFillCandleAmbush(
  store: SqlitePaperStore,
  conditionId: string,
  side: 'YES' | 'NO',
  liveAsk: number,
  nowMs = Date.now(),
): PaperTradeRow | null {
  if (store.readOnly || !Number.isFinite(liveAsk) || liveAsk <= 0 || liveAsk >= 1 || !Number.isFinite(nowMs)) {
    return null;
  }
  const db = store.getDb();
  ensureAmbushTable(db);
  const amb = db
    .prepare(
      "SELECT * FROM poly_maker_ambushes WHERE condition_id = ? AND side = ? AND mode = 'shadow' AND strategy_arm = 'crypto-candle-favorite-maker' AND status = 'resting' AND created_at < ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(conditionId, side, nowMs, nowMs) as unknown as MakerAmbushRow | undefined;
  if (!amb) return null;
  const fillThreshold = amb.limit_price - AMBUSH_TICK_SIZE + 1e-6;
  if (liveAsk > fillThreshold) return null;

  if (hasOpenNonBenchmarkShadowTrade(store, amb.condition_id)) {
    db.prepare("UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE id = ? AND status = 'resting'").run(amb.id);
    return null;
  }

  const tradeId = `paper-${nowMs}-${Math.random().toString(36).slice(2, 7)}`;
  const claimRes = db
    .prepare("UPDATE poly_maker_ambushes SET status = 'filled', filled_trade_id = ? WHERE id = ? AND status = 'resting'")
    .run(tradeId, amb.id);
  if (Number(claimRes.changes ?? 0) !== 1) return null;

  try {
    store.record({
      id: tradeId,
      marketId: amb.condition_id,
      side: amb.side,
      sizeUsd: Math.min(amb.size_usd, 25),
      entryPrice: amb.limit_price,
      strategy: amb.strategy_arm,
      source: 'quant-daemon-maker',
      confidence: amb.confidence,
      estProb: amb.est_prob_yes,
      thesis: amb.thesis.startsWith('[SHADOW]') ? amb.thesis : `[SHADOW][MAKER_DAEMON] ${amb.thesis}`,
      theme: amb.theme,
      takerFee: 0,
      slippageBps: 0,
      mode: 'shadow',
      createdAt: nowMs,
    });
  } catch (err) {
    db.prepare("UPDATE poly_maker_ambushes SET status = 'resting', filled_trade_id = NULL WHERE id = ?").run(amb.id);
    throw err;
  }
  return store.get(tradeId);
}
