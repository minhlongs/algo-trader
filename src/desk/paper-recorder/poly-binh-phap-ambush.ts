/**
 * poly-binh-phap-ambush.ts — Honest 0%-Fee Resting Maker Ambush Engine.
 * Ch. 3 & 6 (Mưu Công / Hư Thực): Fills ONLY when live CLOB bestAsk or post-placement print <= limit_price.
 * ALPHA-04: optional Engine C maintenance hook — CANCEL_ADVERSE pulls the bid before fill
 * evaluation, REPRICE lowers limit_price so the fill check uses the fresh edge. The live
 * probe factory (makeAmbushMaintenanceProbe + makeSweepSnapshotCache) lives here so the
 * ambush engine owns its own maintenance evaluation end-to-end.
 */

import { DatabaseSync } from 'node:sqlite';
import type { PaperTradeRow, SqlitePaperStore } from './sqlite-paper-store';
import { computeWarPosture, resolveEffectiveBankrollUsd } from './poly-binh-phap-engine';
import { validateThesisSideConsistency } from './poly-realtime-streamer';
import { inspectMarketLive, type MarketInspectionReport } from './poly-desk-inspector';
import { evaluateMakerQuoteMaintenance } from './poly-cross-venue-transfer-engine';
import { computeMicrostructureToxicity } from './poly-cross-venue-microprice';
import type { MakerAmbushRow, WarPostureState } from './poly-binh-phap-types';
import type { MakerMaintenanceReport, PolymarketTargetBook } from './poly-cross-venue-types';

function ensureAmbushTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS poly_maker_ambushes (
    id TEXT PRIMARY KEY, condition_id TEXT NOT NULL, question TEXT NOT NULL, token_id TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('YES', 'NO')), limit_price REAL NOT NULL, size_usd REAL NOT NULL,
    est_prob_yes REAL NOT NULL, confidence REAL NOT NULL, strategy_arm TEXT NOT NULL, theme TEXT NOT NULL,
    thesis TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'resting', created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, filled_trade_id TEXT
  ); CREATE INDEX IF NOT EXISTS idx_ambush_status ON poly_maker_ambushes(status, expires_at);`);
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
    limitPrice: number; currentBestAsk?: number | null; sizeUsd: number;
    estProbYes: number; confidence: number; strategyArm: string;
    theme: string; thesis: string; ttlMinutes?: number; nowMs?: number; bankrollUsd?: number;
  },
): MakerAmbushRow {
  const now = input.nowMs ?? Date.now();
  const posture = currentPostureForStore(store, now);
  if (posture.mode === 'AN_BINH') {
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
  if (strat && strat.status === 'pruned') {
    throw new Error(`Strategy "${input.strategyArm}" is PRUNED — cannot place active maker ambush`);
  }
  const banditMult = strat && strat.kelly_multiplier > 0 ? strat.kelly_multiplier : 1.0;
  if (input.sizeUsd < 10 || input.sizeUsd > posture.maxStakeUsd) {
    throw new Error(`Ambush size $${input.sizeUsd} outside ${posture.mode} bounds [$10, $${posture.maxStakeUsd}]`);
  }
  if (input.limitPrice <= 0.01 || input.limitPrice >= 0.98) throw new Error(`Invalid limitPrice ${input.limitPrice}`);
  if (input.currentBestAsk !== null && input.currentBestAsk !== undefined && input.limitPrice >= input.currentBestAsk) {
    throw new Error(`Passive Maker limitPrice ${input.limitPrice} must sit below current bestAsk ${input.currentBestAsk}`);
  }
  const yesProxy = input.side === 'YES' ? input.limitPrice : 1 - input.limitPrice;
  const invErr = validateThesisSideConsistency(input.thesis, input.estProbYes, yesProxy);
  if (invErr) throw new Error(invErr);

  const pWin = input.side === 'YES' ? input.estProbYes : 1 - input.estProbYes;
  const edge = pWin - input.limitPrice;
  if (edge < posture.minNetEdge - 1e-6 || edge > 0.35 + 1e-6) {
    throw new Error(`Maker net edge ${(edge * 100).toFixed(2)}% outside [${(posture.minNetEdge * 100).toFixed(1)}%, 35.0%]`);
  }
  const scorecard = store.scorecard(now);
  const bankrollUsd = resolveEffectiveBankrollUsd(input.bankrollUsd, scorecard.totalRealizedPnl);
  const kellyCap = Math.min(posture.maxStakeUsd, Math.max(10, Math.round(bankrollUsd * 0.25 * banditMult * (edge / (1 - input.limitPrice)) * 100) / 100));
  if (input.sizeUsd > kellyCap + 0.5) {
    throw new Error(`Ambush size $${input.sizeUsd} exceeds Bandit Quarter-Kelly ceiling $${kellyCap.toFixed(2)}`);
  }

  const open = store.list({ status: 'open', mode: 'active', limit: 100 });
  if (open.some((t) => t.market_id === input.conditionId)) {
    throw new Error(`Market ${input.conditionId} already has an open active position`);
  }
  const otherResting = listMakerAmbushes(store, { restingOnly: true, nowMs: now }).filter((r) => r.condition_id !== input.conditionId);
  const themeOpen = (scorecard.openByTheme[normTheme]?.count ?? 0) + otherResting.filter((r) => r.theme === normTheme).length;
  if (open.length + otherResting.length >= 20 || themeOpen >= 2) {
    throw new Error(`Portfolio or theme="${normTheme}" cap reached (open+resting=${open.length + otherResting.length}/20, theme=${themeOpen}/2)`);
  }

  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    ensureAmbushTable(db);
    db.prepare(
      "UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE condition_id = ? AND status = 'resting'",
    ).run(input.conditionId);

    const id = `ambush-${now}-${Math.random().toString(36).slice(2, 6)}`;
    const expiresAt = now + Math.max(5, input.ttlMinutes ?? 45) * 60_000;
    db.prepare(
      `INSERT INTO poly_maker_ambushes
       (id, condition_id, question, token_id, side, limit_price, size_usd, est_prob_yes, confidence,
        strategy_arm, theme, thesis, status, created_at, expires_at, filled_trade_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'resting', ?, ?, NULL)`,
    ).run(
      id, input.conditionId, input.question, input.tokenId, input.side, input.limitPrice,
      input.sizeUsd, input.estProbYes, input.confidence, input.strategyArm.toLowerCase(),
      input.theme.toLowerCase(), input.thesis.trim(), now, expiresAt,
    );
    return db.prepare('SELECT * FROM poly_maker_ambushes WHERE id = ?').get(id) as unknown as MakerAmbushRow;
  } finally {
    db.close();
  }
}

export function listMakerAmbushes(
  store: SqlitePaperStore,
  opts: { restingOnly?: boolean; nowMs?: number } = {},
): MakerAmbushRow[] {
  const now = opts.nowMs ?? Date.now();
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    ensureAmbushTable(db);
    db.prepare("UPDATE poly_maker_ambushes SET status = 'expired' WHERE status = 'resting' AND expires_at <= ?").run(now);
    const sql = opts.restingOnly
      ? "SELECT * FROM poly_maker_ambushes WHERE status = 'resting' ORDER BY created_at DESC"
      : 'SELECT * FROM poly_maker_ambushes ORDER BY created_at DESC LIMIT 30';
    return db.prepare(sql).all() as unknown as MakerAmbushRow[];
  } finally {
    db.close();
  }
}

function cancelRestingAmbush(store: SqlitePaperStore, id: string): boolean {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    const res = db.prepare("UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE id = ? AND status = 'resting'").run(id);
    return Number(res.changes ?? 0) === 1;
  } finally { db.close(); }
}

function repriceRestingAmbush(store: SqlitePaperStore, id: string, newLimitPrice: number): boolean {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    const res = db.prepare("UPDATE poly_maker_ambushes SET limit_price = ? WHERE id = ? AND status = 'resting'").run(newLimitPrice, id);
    return Number(res.changes ?? 0) === 1;
  } finally { db.close(); }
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
): (amb: MakerAmbushRow) => Promise<MakerMaintenanceReport | null> {
  return async (amb) => {
    const snap = await fetchSnap(amb.condition_id, amb.size_usd);
    if (!snap) return null;
    const sideSnap = amb.side === 'YES' ? snap.yes : snap.no;
    const sideFair = sideSnap.microPrice ?? sideSnap.vwapPrice ?? null;
    if (sideFair === null || !Number.isFinite(sideFair)) return null;
    const fairYes = amb.side === 'YES' ? sideFair : 1 - sideFair;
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

export async function sweepAndFillMakerAmbushes(
  store: SqlitePaperStore,
  opts: {
    nowMs?: number;
    quoteProbe?: (ambush: MakerAmbushRow) => Promise<{ bestAsk: number | null; lowestPrintSincePlacement: number | null }>;
    /**
     * ALPHA-04 Engine C maker-quote maintenance (best-effort). CANCEL_ADVERSE cancels the
     * resting bid BEFORE fill evaluation; REPRICE lowers limit_price so the fill check uses
     * the fresh edge. A throwing probe is fail-open (bid kept as-is).
     */
    maintenanceProbe?: (ambush: MakerAmbushRow) => Promise<MakerMaintenanceReport | null>;
  } = {},
): Promise<PaperTradeRow[]> {
  const now = opts.nowMs ?? Date.now();
  const resting = listMakerAmbushes(store, { restingOnly: true, nowMs: now });
  if (resting.length === 0 || (!opts.quoteProbe && !opts.maintenanceProbe)) return [];

  const filled: PaperTradeRow[] = [];
  for (const amb of resting) {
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
    const crossedByAsk = quote.bestAsk !== null && quote.bestAsk > 0 && quote.bestAsk <= current.limit_price + 1e-6;
    const crossedByPrint =
      quote.lowestPrintSincePlacement !== null &&
      quote.lowestPrintSincePlacement > 0 &&
      quote.lowestPrintSincePlacement <= current.limit_price + 1e-6;
    if (!crossedByAsk && !crossedByPrint) continue;

    const posture = currentPostureForStore(store, now);
    const sc = store.scorecard(now);
    const open = store.list({ status: 'open', mode: 'active', limit: 100 });
    const strat = store.getStrategy(amb.strategy_arm);
    if (strat?.status === 'pruned' || open.some((t) => t.market_id === amb.condition_id)) {
      const db = new DatabaseSync(store.dbPath);
      try {
        db.exec('PRAGMA busy_timeout = 3000;');
        db.prepare("UPDATE poly_maker_ambushes SET status = 'cancelled' WHERE id = ? AND status = 'resting'").run(amb.id);
      } finally { db.close(); }
      continue;
    }
    const themeCount = sc.openByTheme[amb.theme]?.count ?? 0;
    if (posture.mode === 'AN_BINH' || open.length >= 20 || themeCount >= 2) continue;

    const tradeId = `paper-${now}-${Math.random().toString(36).slice(2, 7)}`;
    const db = new DatabaseSync(store.dbPath);
    let claimed = false;
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      const res = db.prepare("UPDATE poly_maker_ambushes SET status = 'filled', filled_trade_id = ? WHERE id = ? AND status = 'resting'").run(tradeId, amb.id);
      claimed = Number(res.changes ?? 0) === 1;
    } finally { db.close(); }
    if (!claimed) continue;

    try {
      store.record({
        id: tradeId, marketId: amb.condition_id, side: amb.side,
        sizeUsd: Math.min(amb.size_usd, posture.maxStakeUsd), entryPrice: current.limit_price,
        strategy: amb.strategy_arm, source: 'binh-phap-maker', confidence: amb.confidence,
        estProb: amb.est_prob_yes, thesis: `[PHỤC_KÍCH_MAKER 0%-fee] ${amb.thesis}`,
        theme: amb.theme, takerFee: 0, slippageBps: 0, mode: 'active', createdAt: now,
      });
    } catch (err) {
      const rb = new DatabaseSync(store.dbPath);
      try { rb.prepare("UPDATE poly_maker_ambushes SET status = 'resting', filled_trade_id = NULL WHERE id = ?").run(amb.id); } finally { rb.close(); }
      throw err;
    }
    const row = store.get(tradeId);
    if (row) filled.push(row);
  }
  return filled;
}
