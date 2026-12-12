/**
 * poly-desk-cockpit-data.ts — Read-Only Bloomberg Web Cockpit Snapshot Builder (< 190 LOC).
 *
 * Strictly read-only (`{ readOnly: true }`, never creates DB/dirs), zero `: any`,
 * finite-number sanitized for safe JSON serialization.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeWarPosture } from './poly-binh-phap-engine';
import { evaluateHarvestCandidates } from './poly-harvest-and-shadow-weapons';
import {
  decodeSignalGlossaries,
  formatCompactQuantMentorLines,
} from './poly-quant-mentor-explainer';
import { readPolySessionHandoff } from './poly-realtime-streamer';
import { getPaperDbPath, SqlitePaperStore } from './sqlite-paper-store';
import {
  readMultiAssetCockpitSummary,
  type MultiAssetCockpitSummary,
} from '../multi-asset/multi-asset-shadow-ledger';

export interface DeskPositionView {
  id: string; shortId: string; side: string; strategy: string; theme: string;
  entryPrice: number; sizeUsd: number; mtmPrice: number | null; mtmPnl: number;
  clvBps: number | null; harvestReason: string | null; harvestCmd: string | null;
}

export interface DeskStrategyView {
  name: string; status: string; kellyMultiplier: number; alpha: number; beta: number; generation: number;
}

export interface DeskCockpitSnapshot {
  timestampIso: string;
  liveTradingEnabled: false;
  postureMode: string;
  scorecard: {
    total: number; open: number; closed: number; winRate: number;
    dailyRealizedPnl: number; totalRealizedPnl: number; openMtmPnl: number;
    totalOpenExposureUsd: number; brierScore: number | null;
  };
  handoff: {
    sessionSeq: number; lastMode: string; lastSummary: string;
    firstSafeStep: string; consecutiveZeroTradeTurns: number; updatedAt: string;
  };
  positions: DeskPositionView[];
  strategies: DeskStrategyView[];
  mentorPillars: string[];
  glossary: Array<{ code: string; meaning: string }>;
  hyperforest: { available: boolean; cashBalanceUsd: number; openPositions: number; tradeHistoryCount: number };
  watchdog?: { status: string; restartsLastHourTotal: number; failClosedTriggered: boolean; timestampIso: string };
  multiAsset?: MultiAssetCockpitSummary;
}

const finiteOr = (v: unknown, fb: number): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fb;
};

export function resolveLivePolyPaths(explicitDb?: string): { dbPath: string; handoffPath: string } {
  if (explicitDb) {
    const abs = path.resolve(explicitDb);
    return { dbPath: abs, handoffPath: path.join(path.dirname(abs), 'poly-next-input.json') };
  }
  const cwdDb = getPaperDbPath();
  const cwdHandoff = path.join(path.dirname(cwdDb), 'poly-next-input.json');
  if (fs.existsSync(cwdDb) && fs.existsSync(cwdHandoff)) return { dbPath: cwdDb, handoffPath: cwdHandoff };
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const mainRoot = path.dirname(path.resolve(process.cwd(), commonDir));
    const mainDb = path.join(mainRoot, 'data', 'paper-trades.db');
    if (fs.existsSync(mainDb)) return { dbPath: mainDb, handoffPath: path.join(mainRoot, 'data', 'poly-next-input.json') };
  } catch {
    // fallback to cwd paths
  }
  return { dbPath: cwdDb, handoffPath: cwdHandoff };
}

function readHyperForestPortfolio(explicitPath?: string): DeskCockpitSnapshot['hyperforest'] {
  const defaultPath = path.join(os.homedir(), 'hyperforest_ai_fund', 'data', 'paper_portfolio.json');
  const pfPath = explicitPath || process.env.HYPERFOREST_PORTFOLIO_PATH || defaultPath;
  try {
    if (!fs.existsSync(pfPath)) return { available: false, cashBalanceUsd: 0, openPositions: 0, tradeHistoryCount: 0 };
    const parsed = JSON.parse(fs.readFileSync(pfPath, 'utf8')) as Record<string, unknown>;
    const cash = finiteOr(parsed.cash_balance ?? parsed.balance, 0);
    const pos = parsed.positions && typeof parsed.positions === 'object' ? Object.keys(parsed.positions).length : 0;
    const hist = Array.isArray(parsed.trade_history) ? parsed.trade_history.length : 0;
    return { available: true, cashBalanceUsd: Math.round(cash * 100) / 100, openPositions: pos, tradeHistoryCount: hist };
  } catch {
    return { available: false, cashBalanceUsd: 0, openPositions: 0, tradeHistoryCount: 0 };
  }
}

export function buildDeskCockpitSnapshot(opts: { dbPath?: string; hyperforestPath?: string } = {}): DeskCockpitSnapshot {
  const { dbPath, handoffPath } = resolveLivePolyPaths(opts.dbPath);
  const handoff = readPolySessionHandoff(handoffPath);
  const hf = readHyperForestPortfolio(opts.hyperforestPath);

  // Strictly read-only: never create missing SQLite files or directories on disk
  if (!fs.existsSync(dbPath)) {
    const emptyCard = {
      total: 0, open: 0, closed: 0, winRate: 0, dailyRealizedPnl: 0,
      totalRealizedPnl: 0, brierScore: null, scoredCount: 0, totalOpenExposureUsd: 0,
    };
    return {
      timestampIso: new Date().toISOString(),
      liveTradingEnabled: false,
      postureMode: computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0, brierScore: null }).mode,
      scorecard: { ...emptyCard, openMtmPnl: 0 },
      handoff: {
        sessionSeq: finiteOr(handoff.sessionSeq, 0),
        lastMode: String(handoff.lastMode || 'idle'),
        lastSummary: String(handoff.lastSummary || 'Chua tim thay paper-trades.db (Read-Only)'),
        firstSafeStep: String(handoff.firstSafeStep || ''),
        consecutiveZeroTradeTurns: finiteOr(handoff.consecutiveZeroTradeTurns, 0),
        updatedAt: String(handoff.updatedAt || ''),
      },
      positions: [],
      strategies: [],
      mentorPillars: formatCompactQuantMentorLines({ scorecard: emptyCard, openTrades: [], handoff }).slice(1),
      glossary: decodeSignalGlossaries(String(handoff.lastSummary || '')),
      hyperforest: hf,
      watchdog: readWatchdogStatus(path.join(path.dirname(dbPath), 'watchdog-status.json')),
      multiAsset: readMultiAssetCockpitSummary(path.dirname(dbPath)),
    };
  }

  const store = new SqlitePaperStore(dbPath, { readOnly: true });
  try {
    const card = store.scorecard(Date.now(), 2);
    const openRows = store.list({ status: 'open' });
    const openMtmPnl = Math.round(openRows.reduce((acc, r) => acc + finiteOr(r.mtm_pnl, 0), 0) * 100) / 100;
    const brier = card.brierScore !== null && Number.isFinite(card.brierScore) ? card.brierScore : null;
    const dailyRealizedPnl = finiteOr(card.dailyRealizedPnl, 0);
    const posture = computeWarPosture({ dailyRealizedPnl, openMtmPnl, brierScore: brier });
    const harvests = new Map(evaluateHarvestCandidates(openRows).map((h) => [h.tradeId, h]));

    const positions: DeskPositionView[] = openRows
      .map((r) => {
        const parts = String(r.id).split('-');
        const h = harvests.get(r.id);
        return {
          id: r.id,
          shortId: (parts[parts.length - 1] || r.id).slice(0, 8),
          side: String(r.side || '?').toUpperCase(),
          strategy: r.strategy || 'unknown',
          theme: r.theme || 'general',
          entryPrice: finiteOr(r.entry_price, 0),
          sizeUsd: finiteOr(r.size_usd, 0),
          mtmPrice: r.mtm_price != null && Number.isFinite(Number(r.mtm_price)) ? Number(r.mtm_price) : null,
          mtmPnl: Math.round(finiteOr(r.mtm_pnl, 0) * 100) / 100,
          clvBps: r.clv_bps != null && Number.isFinite(Number(r.clv_bps)) ? Number(r.clv_bps) : null,
          harvestReason: h ? h.reason : null,
          harvestCmd: h ? h.suggestedCmd : null,
        };
      })
      .sort((a, b) => (b.clvBps ?? -9999) - (a.clvBps ?? -9999));

    const strategies: DeskStrategyView[] = store.listStrategies().map((s) => ({
      name: String(s.name || 'unknown'),
      status: String(s.status || 'unknown'),
      kellyMultiplier: finiteOr(s.kelly_multiplier, 1),
      alpha: finiteOr(s.alpha, 1),
      beta: finiteOr(s.beta, 1),
      generation: finiteOr(s.generation, 1),
    }));

    return {
      timestampIso: new Date().toISOString(),
      liveTradingEnabled: false,
      postureMode: posture.mode,
      scorecard: {
        total: finiteOr(card.total, 0),
        open: finiteOr(card.open, 0),
        closed: finiteOr(card.closed, 0),
        winRate: finiteOr(card.winRate, 0),
        dailyRealizedPnl,
        totalRealizedPnl: finiteOr(card.totalRealizedPnl, 0),
        openMtmPnl,
        totalOpenExposureUsd: finiteOr(card.totalOpenExposureUsd, 0),
        brierScore: brier,
      },
      handoff: {
        sessionSeq: finiteOr(handoff.sessionSeq, 0),
        lastMode: String(handoff.lastMode || 'watch'),
        lastSummary: String(handoff.lastSummary || ''),
        firstSafeStep: String(handoff.firstSafeStep || ''),
        consecutiveZeroTradeTurns: finiteOr(handoff.consecutiveZeroTradeTurns, 0),
        updatedAt: String(handoff.updatedAt || ''),
      },
      positions,
      strategies,
      mentorPillars: formatCompactQuantMentorLines({ scorecard: card, openTrades: openRows, handoff }).slice(1),
      glossary: decodeSignalGlossaries(`${posture.mode} ${handoff.lastSummary || ''}`),
      hyperforest: hf,
      watchdog: readWatchdogStatus(path.join(path.dirname(dbPath), 'watchdog-status.json')),
      multiAsset: readMultiAssetCockpitSummary(path.dirname(dbPath)),
    };
  } finally {
    store.close();
  }
}

function readWatchdogStatus(filePath: string): DeskCockpitSnapshot['watchdog'] {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const tsIso = String(raw.timestampIso || '');
    const tsMs = Date.parse(tsIso);
    const isStale = !Number.isFinite(tsMs) || Date.now() - tsMs > 120_000;
    return {
      status: isStale ? 'STALE' : String(raw.status || 'UNKNOWN'),
      restartsLastHourTotal: finiteOr(raw.restartsLastHourTotal, 0),
      failClosedTriggered: Boolean(raw.failClosedTriggered),
      timestampIso: tsIso,
    };
  } catch {
    return undefined;
  }
}
