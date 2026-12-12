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
import { computeBestBid } from './poly-desk-inspector';
import type { ClobMarketMeta, RawBookLevel } from './poly-desk-inspector-types';
import { defaultClobBookFetcher, defaultClobMarketFetcher } from './poly-desk-inspector-fetchers';
import type { PaperTradeRow, SqlitePaperStore, StrategyArmRow } from './sqlite-paper-store';
import { evaluateStrategyTournament } from './strategy-tournament-bandit';
import { ensureTournamentStrategies } from './strategy-tournament-seeding';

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

  const ok = store.closeEarly(tradeId, {
    exitPrice,
    pnl,
    reason: opts.reason.trim() || 'manual-early-exit',
    closedAt,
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