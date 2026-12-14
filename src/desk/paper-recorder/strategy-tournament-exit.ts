/**
 * PolyKit v2 — Early exit & autoresearch mutation.
 *
 * Cohesive companion to `strategy-tournament.ts`: isolates the manual
 * close-early-at-live-bid logic and the Karpathy autoresearch TSV lineage
 * append from the bandit evaluation and tick orchestration so each module
 * stays focused and testable.
 */

import * as fs from 'fs';
import * as path from 'path';
import { calcTakerFee, classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import { isBarrierOwnedTrade } from './poly-barrier-vol-anchor';
import { computeBestBid } from './poly-desk-inspector';
import type { ClobMarketMeta, RawBookLevel } from './poly-desk-inspector-types';
import { defaultClobBookFetcher, defaultClobMarketFetcher } from './poly-desk-inspector-fetchers';
import { detectInvertedExitAnomaly } from './poly-side-price-parity';
import type { PaperTradeRow, SqlitePaperStore, StrategyArmRow } from './sqlite-paper-store';
import { evaluateStrategyTournament } from './strategy-tournament-bandit';
import { ensureTournamentStrategies } from './strategy-tournament-seeding';
import { CALIBRATION_HOLD_STRATEGY, isCalibrationHoldPosition } from './strategy-tournament-tick';

export const MIN_STOP_LOSS_HOLD_MS = 2 * 60 * 60_000;
const MIN_CAPITAL_ROTATION_HOLD_MS = 12 * 60 * 60_000;
const MIN_THESIS_BROKEN_HOLD_MS = 2 * 60 * 60_000;
export const EXTREME_SL_CLV_BPS = -1500;
export const EXTREME_SL_LOSS_RATIO = -0.35;
export const EVOLVE_COOLDOWN_MS = 24 * 60 * 60_000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Close an open paper trade early at live CLOB bestBid net of dynamic taker fee. */
export async function closeTradeEarlyLive(
  store: SqlitePaperStore,
  tradeId: string,
  opts: {
    reason: string;
    now?: number;
    caller?: string;
    oracleEvidence?: string;
    allowCalibrationHoldOverride?: boolean;
    clobMarketFetcher?: (conditionId: string) => Promise<ClobMarketMeta | null>;
    clobBookFetcher?: (tokenId: string) => Promise<{ bids?: RawBookLevel[]; asks?: RawBookLevel[] } | null>;
  },
): Promise<{ trade: PaperTradeRow; exitPrice: number; pnl: number }> {
  const row = store.get(tradeId);
  if (!row) throw new Error(`Trade "${tradeId}" not found`);
  if (row.status !== 'open') throw new Error(`Trade "${tradeId}" is already closed`);
  // Fail-fast ledger-integrity guard BEFORE any CLOB network fetch: corrupted rows
  // (entry_price/size_usd <= 0 or NaN) must not burn market/book round-trips.
  // Mirrors the guard ordering in runTournamentTick (skip-before-mark).
  if (!(row.entry_price > 0) || !(row.size_usd > 0)) {
    throw new Error(`Invalid stored ledger entry_price/size_usd for "${tradeId}"`);
  }

  // Guard 1: Calibration-hold lock (fail-fast before CLOB fetch).
  if (
    !opts.allowCalibrationHoldOverride &&
    (isCalibrationHoldPosition(row) ||
      String(row.strategy ?? '').trim().toLowerCase() === CALIBRATION_HOLD_STRATEGY)
  ) {
    throw new Error(
      `Early close blocked for calibration-hold trade "${tradeId}": hold to resolution unless allowCalibrationHoldOverride is true`,
    );
  }

  const fetchMarket = opts.clobMarketFetcher ?? defaultClobMarketFetcher;
  const fetchBook = opts.clobBookFetcher ?? defaultClobBookFetcher;
  const meta = await fetchMarket(row.market_id);
  if (!meta || !meta.tokens) {
    throw new Error(`Unable to fetch CLOB market metadata for ${row.market_id}`);
  }
  const tok = meta.tokens.find((t) => t.outcome.trim().toLowerCase() === row.side.toLowerCase());
  if (!tok) {
    throw new Error(`Outcome token ${row.side} not found for ${row.market_id}`);
  }
  const book = await fetchBook(tok.token_id);
  const bestBid = computeBestBid(book?.bids ?? []);
  if (bestBid === null || bestBid <= 0) {
    throw new Error(`No live CLOB bid liquidity available to exit ${tradeId}`);
  }

  const cat = classifyMarketCategory(`${meta.question ?? ''} ${row.theme ?? ''}`);
  const feeRate = calcTakerFee(cat, bestBid);
  const exitPrice = round4(Math.max(0.001, bestBid * (1 - feeRate)));
  const shares = row.size_usd / row.entry_price;
  const pnl = round2(shares * exitPrice - row.size_usd);
  const closedAt = opts.now ?? Date.now();
  const holdMs = Math.max(0, closedAt - row.created_at);

  const validAsks = (book?.asks ?? [])
    .map((a) => Number(a.price))
    .filter((p) => Number.isFinite(p) && p > 0);
  const bestAsk = validAsks.length > 0 ? Math.min(...validAsks) : null;
  const mid = bestAsk !== null && bestAsk > 0 ? (bestBid + bestAsk) / 2 : bestBid;
  const clvBps = Math.round((mid - row.entry_price) * 10_000);

  // Guard 2: Inverted-exit anomaly detection before persisting close.
  const anomaly = detectInvertedExitAnomaly({
    entryPrice: row.entry_price,
    exitPrice,
    holdMs,
    clvBps,
  });
  if (anomaly.isAnomaly) {
    throw new Error(
      `Inverted-exit anomaly blocked for "${tradeId}": ${anomaly.reason ?? 'entry+exit near 1.00'}`,
    );
  }

  const normalizedReason = opts.reason.trim().toLowerCase();
  const isStopLoss = normalizedReason === 'stop-loss';
  const lossRatio = pnl / row.size_usd;
  const isExtremeAdverse = clvBps <= EXTREME_SL_CLV_BPS && lossRatio <= EXTREME_SL_LOSS_RATIO;

  // Guard 3: Barrier-owned trade protection against qwen-poly non-extreme stop-loss.
  if (
    opts.caller?.trim().toLowerCase() === 'qwen-poly' &&
    isStopLoss &&
    isBarrierOwnedTrade(row) &&
    !isExtremeAdverse
  ) {
    throw new Error(
      `Stop-loss blocked for barrier-vol-quant trade "${tradeId}": qwen-poly cannot stop-loss barrier-owned position without extreme adverse move (clv=${clvBps}bps, lossRatio=${(lossRatio * 100).toFixed(1)}%)`,
    );
  }

  // Guard 4: Binary anti-whipsaw exit-churn guards:
  // - `stop-loss` requires >= 2h hold AND extreme adverse move (clv <= -1500 bps AND lossRatio <= -35%)
  // - `capital-rotation` requires >= 12h hold (prevents shifting whipsaw churn from stop-loss to capital-rotation)
  // - `thesis-broken` under 2h requires explicit primary-source/oracle invalidation evidence (>= 15 chars)
  if (isStopLoss && (holdMs < MIN_STOP_LOSS_HOLD_MS || !isExtremeAdverse)) {
    throw new Error(
      `Stop-loss blocked for "${tradeId}": binary anti-whipsaw requires hold >= 2h AND extreme adverse (hold=${Math.round(holdMs / 60_000)}m, clv=${clvBps}bps, lossRatio=${(lossRatio * 100).toFixed(1)}%)`,
    );
  }
  if (normalizedReason === 'capital-rotation' && holdMs < MIN_CAPITAL_ROTATION_HOLD_MS) {
    throw new Error(
      `Capital-rotation blocked for "${tradeId}": anti-churn requires hold >= 12h (hold=${Math.round(holdMs / 60_000)}m)`,
    );
  }
  if (
    normalizedReason === 'thesis-broken' &&
    holdMs < MIN_THESIS_BROKEN_HOLD_MS &&
    (opts.oracleEvidence?.trim().length ?? 0) < 15
  ) {
    throw new Error(
      `Thesis-broken < 2h blocked for "${tradeId}": requires explicit primary-source oracleEvidence (>= 15 chars, hold=${Math.round(holdMs / 60_000)}m)`,
    );
  }

  const exitTakerFee = round4(Math.max(0, feeRate));
  const ok = store.closeEarly(tradeId, {
    exitPrice,
    pnl,
    reason: opts.reason.trim() || 'manual-early-exit',
    closedAt,
    // PM-LIVE-V5TIE: persist the realized closing line measured from the same
    // mid the guards above just used, so the ledger stops carrying the stale
    // last-MTM-tick value after an early exit.
    mid,
    exitTakerFee,
  });
  if (!ok) throw new Error(`Failed to close trade "${tradeId}"`);

  return { trade: store.get(tradeId)!, exitPrice, pnl };
}

/** Mutate a strategy arm's rule directive and append Karpathy autoresearch lineage TSV. */
export function evolveStrategyArm(
  store: SqlitePaperStore,
  params: {
    strategy: string;
    newRule: string;
    hypothesis: string;
    tsvPath?: string;
    now?: number;
  },
): { updated: StrategyArmRow; tsvPath: string } {
  const now = params.now ?? Date.now();
  ensureTournamentStrategies(store, now);
  const norm = params.strategy.trim().toLowerCase();
  const cleanRule = params.newRule.replace(/[\t\r\n]+/g, ' ').trim();
  const cleanHyp = params.hypothesis.replace(/[\t\r\n]+/g, ' ').trim();
  if (cleanRule.length < 15) {
    throw new Error('--rule must be at least 15 characters describing an atomic filter/threshold');
  }
  if (cleanHyp.length < 10) {
    throw new Error('--hypothesis must be at least 10 characters explaining the failure diagnosed');
  }

  // Enforce 24h evolution cooldown on active arms (freshly pruned arms may evolve once to enter shadow proof)
  const existingArm = store.getStrategy(norm);
  if (
    existingArm &&
    existingArm.status === 'active' &&
    existingArm.generation >= 2 &&
    Number.isFinite(existingArm.updated_at) &&
    now - existingArm.updated_at < EVOLVE_COOLDOWN_MS
  ) {
    const hoursLeft = ((EVOLVE_COOLDOWN_MS - (now - existingArm.updated_at)) / 3_600_000).toFixed(1);
    throw new Error(
      `EVOLVE_RATE_LIMITED: strategy "${norm}" (gen ${existingArm.generation}) already evolved within 24h (${hoursLeft}h cooldown remaining)`,
    );
  }

  const beforeBoard = evaluateStrategyTournament(store, { now });
  const prev = beforeBoard.find((s) => s.name === norm);
  const updated = store.evolveStrategyRule(norm, cleanRule, now);

  const tsvPath =
    params.tsvPath ?? path.join(path.dirname(store.dbPath), 'strategy-evolution.tsv');
  fs.mkdirSync(path.dirname(tsvPath), { recursive: true });
  if (!fs.existsSync(tsvPath)) {
    fs.writeFileSync(
      tsvPath,
      'timestamp\tstrategy\tgeneration\tprev_status\tavg_clv_bps\tcombined_pnl\thypothesis\tnew_rule_directive\n',
      'utf8',
    );
  }
  const line = [
    new Date(now).toISOString(),
    norm,
    String(updated.generation),
    prev?.status ?? 'new',
    prev?.avgClvBps !== null && prev?.avgClvBps !== undefined ? String(prev.avgClvBps) : 'na',
    prev ? prev.combinedPnl.toFixed(2) : '0.00',
    cleanHyp,
    cleanRule,
  ].join('\t');
  fs.appendFileSync(tsvPath, `${line}\n`, 'utf8');

  return { updated, tsvPath };
}