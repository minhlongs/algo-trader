#!/usr/bin/env node
/**
 * Mechanical Core Optimization & Read-Only Trade Post-Mortem Metrics for algo-trader.
 *
 * 1. Tier 0 (Highest Priority — Quant Feedback Loop from qwen-poly -> qwen-code):
 *    Reads `data/paper-trades.db` (`SQLITE_OPEN_READONLY`, zero writes) and
 *    `data/poly-next-input.json` to extract concrete losing-trade post-mortems,
 *    thesis/side inversions, low-price relative drawdown blindspots, short-horizon
 *    barrier over-sizing, and duplicate strike theme lockouts, verifying whether
 *    each failure class is structurally mitigated + unit-tested in `src/desk/**`.
 *
 * 2. Tiers 1-4 (Code Hygiene & Structural Hardening):
 *    Outputs objective ESLint error/warning counts, top offending core files,
 *    and appends Keep/Revert rows to `data/core-opt-loop.tsv`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  evaluateExtendedAlphaMissions,
  discoverEvergreenMissions,
} from './core-opt-evergreen-queue.mjs';
import { evaluateLivePolyLogTriggers, STAGE_ONLY_HOLD_SNOOZE_MS } from './core-opt-live-triggers.mjs';
import { claimMissionForSlot, readActiveLeases, releaseSlotLease } from './core-auto/mission-lease.mjs';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);

const CORE_TARGET_DIRS = [
  'src/desk/paper-recorder',
  'src/desk/cli/paper-recorder-commands.ts',
  'src/desk/cli/poly-weather-commands.ts',
  'src/desk/cli/poly-devil-commands.ts',
  'src/desk/cli/poly-intel-commands.ts',
  'src/desk/cli/poly-proof-commands.ts',
];
const ALPHA_STARVATION_STREAK_THRESHOLD = 12;
const ALPHA_RECENT_EDIT_COOLDOWN_MS = 6 * 3600 * 1000;
const LEGACY_ARM_NAMES = new Set(['qwen4-cli-desk', 'legacy']);

export function resolveMainRepoRoot(cwd = process.cwd()) {
  try {
    const commonGit = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.dirname(path.resolve(cwd, commonGit));
  } catch {
    return cwd;
  }
}

const MAIN_REPO_ROOT = resolveMainRepoRoot();
const DEFAULT_TSV_PATH = path.join(MAIN_REPO_ROOT, 'data', 'core-opt-loop.tsv');
const DEFAULT_HANDOFF_PATH = path.resolve(
  process.env.CORE_HANDOFF_PATH || path.join(MAIN_REPO_ROOT, 'data', 'core-next-input.json'),
);

function parseArgs(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq > 2) {
      args.set(tok.slice(2, eq), tok.slice(eq + 1));
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args.set(tok.slice(2), next);
        i++;
      } else {
        args.set(tok.slice(2), 'true');
      }
    }
  }
  return args;
}

function readTextSafe(filePath) {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  } catch {
    return '';
  }
}

export function readModuleTreeSafe(cwd, relPath) {
  const abs = path.join(cwd, relPath);
  const base = readTextSafe(abs);
  const dir = path.dirname(abs);
  const stem = path.basename(abs, '.ts');
  if (!fs.existsSync(dir)) return base;
  const parts = base ? [base] : [];
  try {
    for (const f of fs.readdirSync(dir).sort()) {
      if (f.startsWith(`${stem}-`) && f.endsWith('.ts') && !/\.(?:test|spec|d)\.ts$/.test(f)) {
        parts.push(readTextSafe(path.join(dir, f)));
      }
    }
  } catch {
    // Non-fatal
  }
  return parts.join('\n');
}

function readJsonSafe(filePath) {
  try {
    return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null;
  } catch {
    return null;
  }
}

function extractBarrierGroupKey(row) {
  const thesis = String(row.thesis || '');
  const m1 = thesis.match(/\b(BTC|ETH|SOL)(?:USDT|USD)?\b.*?\bbarrier\s*[=:]?\s*\$?([\d,.]+k?)/i);
  if (m1) {
    const asset = m1[1].toUpperCase();
    const rawStrike = m1[2].toLowerCase().replace(/,/g, '');
    const strike = rawStrike.endsWith('k') ? String(Number(rawStrike.slice(0, -1)) * 1000) : rawStrike;
    return `${asset}:${strike}`;
  }
  return '';
}

export function readQuantLinterStats(opts = {}) {
  const nowMs = Number(opts.nowMs ?? Date.now());
  const cutoffMs = nowMs - 24 * 3600 * 1000;
  const rawUser = path.basename(os.homedir()) || os.userInfo().username || 'user';
  const safeUser = rawUser.replace(/[^a-zA-Z0-9._-]/g, '_');
  const defaultStateDir =
    process.env.POLYKIT_STATE_DIR || path.join(os.tmpdir(), `polykit-metal-${safeUser}`);
  const linterPath = path.resolve(
    opts.linterPath ||
      process.env.POLYKIT_QUANT_LINTER_PATH ||
      path.join(defaultStateDir, 'quant-linter.jsonl'),
  );
  const stats = {
    path: linterPath,
    available: fs.existsSync(linterPath),
    lint24h: 0,
    L1: 0,
    L2: 0,
    L3: 0,
    L4: 0,
    latestEventMs: 0,
  };
  if (!stats.available) return stats;
  try {
    const lines = fs.readFileSync(linterPath, 'utf8').trim().split('\n').filter(Boolean).slice(-500);
    for (const line of lines) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = row?.ts ? Date.parse(row.ts) : Number(row?.tsMs ?? NaN);
      if (!Number.isFinite(ts) || ts < cutoffMs) continue;
      stats.lint24h += 1;
      if (ts > stats.latestEventMs) stats.latestEventMs = ts;
      for (const f of Array.isArray(row.findings) ? row.findings : []) {
        const code = typeof f === 'string' ? f : String(f?.code || '');
        if (code.startsWith('L1')) stats.L1 += 1;
        else if (code.startsWith('L2')) stats.L2 += 1;
        else if (code.startsWith('L3')) stats.L3 += 1;
        else if (code.startsWith('L4')) stats.L4 += 1;
      }
    }
  } catch {
    // Non-fatal linter stats read error
  }
  return stats;
}

function emptyDevilAbSummary() {
  const zero = () => ({ reviews: 0, linkedTrades: 0, wins: 0, proceed: 0, caution: 0, kill: 0, error: 0 });
  return { available: false, subagent: zero(), inline: zero() };
}

function aggregateDevilAbSummary(reviews, trades) {
  const summary = emptyDevilAbSummary();
  summary.available = true;
  const sortedTrades = [...trades]
    .filter((t) => String(t.mode || 'active').toLowerCase() !== 'shadow')
    .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
  const usedTradeIds = new Set();
  for (const r of reviews) {
    const arm = r.arm === 'subagent' ? summary.subagent : r.arm === 'inline' ? summary.inline : null;
    if (!arm) continue;
    arm.reviews += 1;
    const v = String(r.verdict || '').toUpperCase();
    if (v === 'PROCEED') arm.proceed += 1;
    else if (v === 'CAUTION') arm.caution += 1;
    else if (v === 'KILL') arm.kill += 1;
    else arm.error += 1;

    const rTs = Number(r.created_at || 0);
    const matched = sortedTrades.find(
      (t) =>
        !usedTradeIds.has(t.id) &&
        t.market_id === r.market_id &&
        Number(t.created_at || 0) >= rTs &&
        Number(t.created_at || 0) - rTs <= 90 * 60 * 1000,
    );
    if (matched) {
      usedTradeIds.add(matched.id);
      arm.linkedTrades += 1;
      if (matched.status === 'closed' && Number(matched.pnl || 0) > 0) {
        arm.wins += 1;
      }
    }
  }
  return summary;
}

/**
 * Read-only SQLite post-mortem analyzer over `qwen-poly`'s live `paper-trades.db`.
 * Never opens the database in write mode.
 */
export function analyzeTradeLedgerPostMortem(cwd, opts = {}) {
  const mainRoot = opts.mainRepoRoot || resolveMainRepoRoot(cwd);
  const dbPath = path.resolve(
    opts.dbPath || process.env.PAPER_TRADES_DB || path.join(mainRoot, 'data', 'paper-trades.db'),
  );
  const polyHandoffPath = path.resolve(
    opts.polyHandoffPath || process.env.POLY_HANDOFF_PATH || path.join(mainRoot, 'data', 'poly-next-input.json'),
  );
  const linter = readQuantLinterStats(opts);

  if (!fs.existsSync(dbPath)) {
    return {
      available: false,
      dbPath,
      postmortemScore: 0,
      summary: { totalTrades: 0, openTrades: 0, closedTrades: 0, realizedPnl: 0, openMtmPnl: 0, zeroTradeStreak: 0 },
      behavior: { linter, devilAb: emptyDevilAbSummary() },
      findings: [],
      mitigatedIds: [],
    };
  }

  let rows = [];
  let strategies = [];
  let devilReviews = [];
  let hasDevilTable = false;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: 3000 });
    try {
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((r) => String(r.name)),
      );
      if (tables.has('paper_trades_v3')) {
        rows = db.prepare('SELECT * FROM paper_trades_v3 ORDER BY created_at DESC').all();
      }
      if (tables.has('poly_strategies')) {
        strategies = db.prepare('SELECT * FROM poly_strategies').all();
      }
      if (tables.has('poly_devil_reviews')) {
        hasDevilTable = true;
        devilReviews = db
          .prepare(
            'SELECT id, market_id, arm, verdict, is_probe, created_at FROM poly_devil_reviews WHERE COALESCE(is_probe, 0) = 0 ORDER BY created_at ASC',
          )
          .all();
      }
    } finally {
      db.close();
    }
  } catch (err) {
    // Never return postmortemScore: 0 when an existing DB fails to read (prevents false ratchet drops on SQLITE_BUSY)
    return {
      available: false,
      dbReadError: true,
      dbPath,
      error: String(err?.message || err),
      postmortemScore: 999,
      summary: { totalTrades: 0, openTrades: 0, closedTrades: 0, realizedPnl: 0, openMtmPnl: 0, zeroTradeStreak: 0 },
      behavior: { linter, devilAb: emptyDevilAbSummary() },
      findings: [
        {
          id: 'PM-DB-READ-ERR',
          weight: 999,
          title: 'Transient Read Error on paper-trades.db',
          evidence: String(err?.message || err),
          diagnosisHint: 'Retry wave measurement once SQLite read lock clears; never commit on a failed DB read.',
          targetFiles: [],
          testFile: '',
        },
      ],
      mitigatedIds: [],
    };
  }

  const polyHandoff = readJsonSafe(polyHandoffPath) || {};
  const zeroTradeStreak = Number(polyHandoff.consecutiveZeroTradeTurns || 0);

  // Exclude $0-risk shadow hypothesis trades from active capital/theme post-mortems
  const activeModeRows = rows.filter((r) => String(r.mode || 'active').toLowerCase() !== 'shadow');
  const openRows = activeModeRows.filter((r) => r.status === 'open');
  const closedRows = activeModeRows.filter((r) => r.status !== 'open');
  const realizedPnl = Number(
    closedRows.reduce((acc, r) => acc + Number(r.pnl || 0), 0).toFixed(2),
  );
  const openMtmPnl = Number(
    openRows.reduce((acc, r) => acc + Number(r.mtm_pnl || 0), 0).toFixed(2),
  );

  // Inspect current codebase mitigations in `cwd` (including barrel companion files)
  const streamerSrc = readModuleTreeSafe(cwd, 'src/desk/paper-recorder/poly-realtime-streamer.ts');
  const cliCmdSrc = readTextSafe(path.join(cwd, 'src/desk/cli/paper-recorder-commands.ts'));
  const tournamentSrc = readModuleTreeSafe(cwd, 'src/desk/paper-recorder/strategy-tournament.ts');
  const streamerTestSrc = readTextSafe(
    path.join(cwd, 'src/desk/paper-recorder/__tests__/poly-realtime-streamer.test.ts'),
  );
  const tournamentTestSrc = readTextSafe(
    path.join(cwd, 'src/desk/paper-recorder/__tests__/strategy-tournament.test.ts'),
  );

  const findings = [];
  const mitigatedIds = [];

  // 1. PM-01: Thesis vs Side Inversion & Implausible >35% Raw Edge
  const inversionTrades = activeModeRows.filter((r) => {
    if (r.est_prob === null || r.est_prob === undefined) return false;
    const estYes = Number(r.est_prob);
    const entry = Number(r.entry_price);
    if (!Number.isFinite(estYes) || !Number.isFinite(entry)) return false;
    const pWin = r.side === 'YES' ? estYes : 1 - estYes;
    const rawEdge = pWin - entry;
    const thesis = String(r.thesis || '');
    const contradictsYes =
      r.side === 'YES' && /\bedge\s+on\s+no\b|\bbuy\s+no\b|\bfavor(?:s|ing)?\s+no\s+side\b/i.test(thesis);
    const contradictsNo =
      r.side === 'NO' && /\bedge\s+on\s+yes\b|\bbuy\s+yes\b|\bfavor(?:s|ing)?\s+yes\s+side\b/i.test(thesis);
    return rawEdge > 0.35 || contradictsYes || contradictsNo;
  });

  const pm01Mitigated =
    (/MAX_PLAUSIBLE_RAW_EDGE|validateThesisSideConsistency|hasThesisSideContradiction/.test(streamerSrc) ||
      /MAX_PLAUSIBLE_RAW_EDGE|validateThesisSideConsistency|hasThesisSideContradiction/.test(cliCmdSrc)) &&
    /edge on NO side|MAX_PLAUSIBLE_RAW_EDGE|validateThesisSideConsistency|hasThesisSideContradiction/i.test(
      streamerTestSrc,
    );

  if (inversionTrades.length > 0) {
    if (pm01Mitigated) {
      mitigatedIds.push('PM-01');
    } else {
      const ex = inversionTrades[0];
      findings.push({
        id: 'PM-01',
        weight: 30,
        title: 'Thesis/Side Probability Inversion & Uncapped Extreme Raw Edge (>35%)',
        evidence: `Trade ${ex.id} (${ex.status}, side=${ex.side}, entry=${ex.entry_price}, est_prob=${ex.est_prob}, pnl=${ex.pnl ?? ex.mtm_pnl ?? 0}, clv=${ex.clv_bps ?? 'n/a'}bps): thesis="${String(ex.thesis || '').slice(0, 140)}"`,
        diagnosisHint:
          'When Qwen estimates P(NO/hold)=0.82 and passes it as pYes=0.82 on a 0.19 YES market, rawEdge becomes +62.8% on YES even though thesis explicitly says "edge on NO side". Add `validateThesisSideConsistency` + `MAX_PLAUSIBLE_RAW_EDGE` (0.35) guard in `poly-realtime-streamer.ts` (`attemptLiveOrderbookEntry`) and `paper-recorder-commands.ts` (`add` / `set-fair-value`), plus a Vitest replay test for trade `44hzt`.',
        targetFiles: [
          'src/desk/paper-recorder/poly-realtime-streamer.ts',
          'src/desk/cli/paper-recorder-commands.ts',
        ],
        testFile: 'src/desk/paper-recorder/__tests__/poly-realtime-streamer.test.ts',
      });
    }
  }

  // 2. PM-02: Low-Price Relative Drawdown Blindspot & Untagged Legacy Zombie Positions
  const zombieOrBlindspotTrades = openRows.filter((r) => {
    const untagged = !r.theme || r.theme === 'untagged' || r.est_prob === null || r.est_prob === undefined;
    const size = Number(r.size_usd || 0);
    const mtm = r.mtm_pnl !== null && r.mtm_pnl !== undefined ? Number(r.mtm_pnl) : 0;
    const clv = r.clv_bps !== null && r.clv_bps !== undefined ? Number(r.clv_bps) : 0;
    const deepPctLossMissedByClv = size > 0 && mtm / size <= -0.25 && clv > -1200;
    return untagged || deepPctLossMissedByClv;
  });

  const pm02Mitigated =
    (/mtmPnl\s*\/\s*t\.size_usd|drawdownPct|relativeDrawdown|STOP_LOSS_DRAWDOWN_PCT/.test(tournamentSrc) &&
      /!t\.theme|untagged|t\.est_prob\s*===\s*null|t\.est_prob\s*==\s*null/.test(tournamentSrc)) &&
    /0\.11|0\.20|relative drawdown|untagged/i.test(tournamentTestSrc);

  if (zombieOrBlindspotTrades.length > 0) {
    if (pm02Mitigated) {
      mitigatedIds.push('PM-02');
    } else {
      const sampleStr = zombieOrBlindspotTrades
        .slice(0, 4)
        .map(
          (r) =>
            `${r.id}(entry=${r.entry_price}, size=$${r.size_usd}, mtm=$${r.mtm_pnl ?? 'n/a'}, theme=${r.theme ?? 'NULL'}, prob=${r.est_prob ?? 'NULL'})`,
        )
        .join('; ');
      findings.push({
        id: 'PM-02',
        weight: 30,
        title: 'Low-Price Relative Drawdown Stop-Loss Blindspot & Untagged Zombie Capital Lock',
        evidence: `${zombieOrBlindspotTrades.length} open position(s) affected: ${sampleStr}`,
        diagnosisHint:
          'In `strategy-tournament.ts`, `STOP_LOSS_WARNING` only checks `clvBps <= -1200` (impossible when `entry_price <= 0.12`, e.g. 0.11 -> 0.00 is -1100bps = -100% loss!) and `CAPITAL_ROTATION` ignores `theme === null` / `est_prob === null` legacy positions. Add relative capital drawdown stop-loss (`mtmPnl / t.size_usd <= -0.25`, `STOP_LOSS_DRAWDOWN_PCT`) and stale untagged position rotation (`!t.theme || t.theme === "untagged" || t.est_prob == null` held >= 12h) in `strategy-tournament.ts` + unit tests in `strategy-tournament.test.ts`.',
        targetFiles: ['src/desk/paper-recorder/strategy-tournament.ts'],
        testFile: 'src/desk/paper-recorder/__tests__/strategy-tournament.test.ts',
      });
    }
  }

  // 3. PM-03: Short-Horizon (<24h) Crypto Barrier Jump-Risk Over-Sizing
  const shortBarrierLosses = activeModeRows.filter((r) => {
    if (r.strategy !== 'barrier-vol-quant') return false;
    const m = String(r.thesis || '').match(/\((\d+(?:\.\d+)?)h\s+left\)/i);
    const hoursLeft = m ? Number(m[1]) : Infinity;
    const pnl = Number(r.pnl ?? r.mtm_pnl ?? 0);
    return hoursLeft < 24 && (pnl <= -15 || Number(r.size_usd || 0) > 20);
  });

  const pm03Mitigated =
    /SHORT_HORIZON_BARRIER_MAX_USD|hoursLeft\s*<\s*24/.test(streamerSrc) &&
    /SHORT_HORIZON_BARRIER_MAX_USD|15\.7|short-horizon barrier/i.test(streamerTestSrc);

  if (shortBarrierLosses.length > 0) {
    if (pm03Mitigated) {
      mitigatedIds.push('PM-03');
    } else {
      const ex = shortBarrierLosses[0];
      findings.push({
        id: 'PM-03',
        weight: 30,
        title: 'Short-Horizon (<24h) Barrier Jump-Risk Over-Sizing in ws-barrier-quant',
        evidence: `Trade ${ex.id} (${ex.status}, size=$${ex.size_usd}, entry=${ex.entry_price}, exit=${ex.exit_price ?? 'open'}, pnl=$${ex.pnl ?? ex.mtm_pnl ?? 0}): "${String(ex.thesis || '').slice(0, 120)}"`,
        diagnosisHint:
          'Zero-drift Brownian `sigma1m` overestimates OTM barrier touch probability and underestimates jump risk under 24h (`15.7h left` sized `$41.41` -> `-$24.60` stop-loss). Apply `SHORT_HORIZON_BARRIER_MAX_USD = 20` stake cap + fat-tail confidence/edge haircut when `hoursLeft < 24` in `poly-realtime-streamer.ts` (`evaluateBarrierBot` / `attemptLiveOrderbookEntry`) + Vitest test.',
        targetFiles: ['src/desk/paper-recorder/poly-realtime-streamer.ts'],
        testFile: 'src/desk/paper-recorder/__tests__/poly-realtime-streamer.test.ts',
      });
    }
  }

  // 4. PM-04: Duplicate Underlying Asset+Strike Barrier Positions Locking Theme Cap
  const strikeGroups = new Map();
  for (const r of openRows) {
    const key = extractBarrierGroupKey(r);
    if (!key) continue;
    const arr = strikeGroups.get(key) || [];
    arr.push(r);
    strikeGroups.set(key, arr);
  }
  const dupGroups = [...strikeGroups.entries()].filter(([, arr]) => arr.length >= 2);

  const pm04Mitigated =
    /extractBarrierSignature|hasDuplicateBarrierStrike|DUPLICATE_BARRIER_STRIKE/.test(streamerSrc) &&
    /extractBarrierSignature|hasDuplicateBarrierStrike|duplicate barrier strike/i.test(streamerTestSrc);

  if (dupGroups.length > 0) {
    if (pm04Mitigated) {
      mitigatedIds.push('PM-04');
    } else {
      const [dupKey, dupArr] = dupGroups[0];
      findings.push({
        id: 'PM-04',
        weight: 30,
        title: 'Duplicate Asset+Strike Barrier Positions Consuming 2/2 Theme Cap',
        evidence: `Barrier group ${dupKey} holds ${dupArr.length} concurrent open trades (${dupArr.map((r) => r.id).join(', ')}) locking theme "${dupArr[0].theme}", contributing to zeroTradeStreak=${zeroTradeStreak}.`,
        diagnosisHint:
          'Add `extractBarrierSignature` / `hasDuplicateBarrierStrike` in `poly-realtime-streamer.ts` (`attemptLiveOrderbookEntry`) so two separate markets/tenors on the exact same underlying asset+strike barrier (e.g. `BTC:40000`) cannot consume both slots of a 2-slot theme cap + add unit test.',
        targetFiles: ['src/desk/paper-recorder/poly-realtime-streamer.ts'],
        testFile: 'src/desk/paper-recorder/__tests__/poly-realtime-streamer.test.ts',
      });
    }
  }

  // 5. Dynamic Continuous Post-Mitigation Detector: any NEW severe loss closed AFTER latest entry/exit code update
  const watchedCodePaths = [
    path.join(cwd, 'src/desk/paper-recorder/poly-realtime-streamer.ts'),
    path.join(cwd, 'src/desk/paper-recorder/strategy-tournament.ts'),
    path.join(cwd, 'src/desk/cli/paper-recorder-commands.ts'),
  ];
  let latestCodeMtimeMs = 0;
  for (const cp of watchedCodePaths) {
    try {
      if (fs.existsSync(cp)) {
        latestCodeMtimeMs = Math.max(latestCodeMtimeMs, fs.statSync(cp).mtimeMs);
      }
    } catch {
      // Ignore
    }
  }
  const paperRecorderDir = path.join(cwd, 'src/desk/paper-recorder');
  const alphaWatchedPaths = [
    path.join(paperRecorderDir, 'poly-western-alpha.ts'),
    path.join(paperRecorderDir, 'strategy-tournament.ts'),
    path.join(paperRecorderDir, 'poly-binh-phap-engine.ts'),
  ];
  try {
    if (fs.existsSync(paperRecorderDir)) {
      for (const name of fs.readdirSync(paperRecorderDir)) {
        if (/^(?:poly-western-alpha|strategy-tournament|poly-binh-phap).*\.ts$/i.test(name) && !name.endsWith('.test.ts')) {
          alphaWatchedPaths.push(path.join(paperRecorderDir, name));
        }
      }
    }
  } catch {
    // Non-fatal companion scan
  }
  let alphaWatchedMtimeMs = 0;
  for (const cp of alphaWatchedPaths) {
    try {
      if (fs.existsSync(cp)) {
        alphaWatchedMtimeMs = Math.max(alphaWatchedMtimeMs, fs.statSync(cp).mtimeMs);
      }
    } catch {
      // Ignore
    }
  }
  if (latestCodeMtimeMs > 0) {
    const freshSevereLosses = closedRows.filter((r) => {
      const closedTs = Number(r.closed_at || r.created_at || 0);
      const pnl = Number(r.pnl || 0);
      const clv = Number(r.clv_bps || 0);
      const tradeId = String(r.id || '');
      const hasReplayTest =
        tradeId && (streamerTestSrc.includes(tradeId) || tournamentTestSrc.includes(tradeId));
      return closedTs > latestCodeMtimeMs && (pnl <= -12 || clv <= -350) && !hasReplayTest;
    });
    if (freshSevereLosses.length > 0 && findings.length === 0) {
      const ex = freshSevereLosses[0];
      findings.push({
        id: `PM-LIVE-${String(ex.id).slice(-5).toUpperCase()}`,
        weight: 30,
        title: `Fresh Post-Mitigation Trade Loss (${ex.strategy}: pnl=$${ex.pnl}, clv=${ex.clv_bps ?? 'n/a'}bps)`,
        evidence: `Trade ${ex.id} closed after latest code update (side=${ex.side}, entry=${ex.entry_price}, exit=${ex.exit_price}, reason=${ex.exit_reason ?? 'resolved'}): "${String(ex.thesis || '').slice(0, 140)}"`,
        diagnosisHint:
          `Diagnose root cause via \`Skill("ak-debug")\` in the strategy entry/exit module, tighten calibration or exit guard without weakening \`poly-risk-guard.cjs\`, and add a Vitest replay test referencing trade ID "${ex.id}".`,
        targetFiles: [
          'src/desk/paper-recorder/poly-realtime-streamer.ts',
          'src/desk/paper-recorder/strategy-tournament.ts',
        ],
        testFile: 'src/desk/paper-recorder/__tests__/poly-realtime-streamer.test.ts',
      });
    }
  }

  const postmortemScore = findings.reduce((acc, f) => acc + f.weight, 0);
  const devilAb = hasDevilTable ? aggregateDevilAbSummary(devilReviews, rows) : emptyDevilAbSummary();

  const prunedArmNames = new Set(
    strategies
      .filter((s) => String(s.status || '').trim().toLowerCase() === 'pruned')
      .map((s) => String(s.name || '').trim().toLowerCase()),
  );

  // Compute per-strategy closed stats on active non-pruned modern arms (never coerce null pnl to 0)
  const armStatsMap = new Map();
  for (const r of closedRows) {
    const strat = String(r.strategy || 'unknown').trim().toLowerCase();
    const src = String(r.source || '').trim().toLowerCase();
    if (src === 'legacy' || LEGACY_ARM_NAMES.has(strat) || prunedArmNames.has(strat)) continue;
    if (r.pnl === null || r.pnl === undefined) continue;
    const pnl = Number(r.pnl);
    if (!Number.isFinite(pnl)) continue;
    const closedTs = Number(r.closed_at || r.created_at || 0);
    const entry = armStatsMap.get(strat) || {
      strategy: strat,
      closed: 0,
      wins: 0,
      realizedPnl: 0,
      latestLossClosedAtMs: 0,
    };
    entry.closed += 1;
    if (pnl > 0) entry.wins += 1;
    else if (pnl < 0 && closedTs > entry.latestLossClosedAtMs) entry.latestLossClosedAtMs = closedTs;
    entry.realizedPnl = Number((entry.realizedPnl + pnl).toFixed(2));
    armStatsMap.set(strat, entry);
  }
  const modernArmStats = [...armStatsMap.values()];
  const polyHandoffUpdatedAtMs = Number(polyHandoff.updatedAtMs || 0);

  return {
    available: true,
    dbPath,
    latestCodeMtimeMs,
    alphaWatchedMtimeMs,
    polyHandoffUpdatedAtMs,
    postmortemScore,
    summary: {
      totalTrades: rows.length,
      openTrades: openRows.length,
      closedTrades: closedRows.length,
      realizedPnl,
      modernClosedPnlUsd:
        modernArmStats.length > 0
          ? Number(modernArmStats.reduce((s, a) => s + Number(a.realizedPnl || 0), 0).toFixed(2))
          : realizedPnl,
      openMtmPnl,
      zeroTradeStreak,
      modernArmStats,
      underwaterStrategies: strategies
        .filter((s) => Number(s.beta || 0) > Number(s.alpha || 0))
        .map((s) => `${s.name}(a=${s.alpha},b=${s.beta},kelly=${s.kelly_multiplier})`),
    },
    behavior: { linter, devilAb },
    findings,
    mitigatedIds,
  };
}

/**
 * Evaluates high-EV Polymarket Alpha R&D hypotheses (Tier 0B) so `qwen-code` focuses
 * strictly on helping `qwen-poly` win Polymarket rather than cleaning unrelated lint.
 */
export function evaluateAlphaRdBacklog(cwd, postmortem, opts = {}) {
  const nowMs = Number(opts.nowMs ?? Date.now());
  const weatherOracleExists = fs.existsSync(
    path.join(cwd, 'src/desk/paper-recorder/poly-weather-oracle.ts'),
  );
  const longshotGuardExists = fs.existsSync(
    path.join(cwd, 'src/desk/paper-recorder/poly-longshot-guard.ts'),
  );
  const cliCmdSrc = readTextSafe(path.join(cwd, 'src/desk/cli/paper-recorder-commands.ts'));
  const streamerSrc = readModuleTreeSafe(cwd, 'src/desk/paper-recorder/poly-realtime-streamer.ts');
  const streamerTestSrc = readTextSafe(
    path.join(cwd, 'src/desk/paper-recorder/__tests__/poly-realtime-streamer.test.ts'),
  );
  const e2eTestSrc = readTextSafe(
    path.join(cwd, 'src/desk/paper-recorder/__tests__/paper-recorder-e2e.test.ts'),
  );

  const findings = [];
  const mitigatedIds = [];

  // ALPHA-01: Wire Clean-Room Weather/METAR Oracle into scout-packet + test verification
  if (weatherOracleExists) {
    const weatherWired =
      /runWeatherMetarAlphaScan/.test(cliCmdSrc) &&
      /runWeatherMetarAlphaScan|DETERMINISTIC_METAR_FLOOR|ENSEMBLE_CDF|weather-oracle/i.test(e2eTestSrc);
    if (weatherWired) {
      mitigatedIds.push('ALPHA-01');
    } else {
      findings.push({
        id: 'ALPHA-01',
        weight: 25,
        title: 'Wire Clean-Room METAR/Weather Oracle into scout-packet for Daily-Resolving Edge',
        evidence:
          'poly-weather-oracle.ts is built and verified on 31+ live ICAO stations (DETERMINISTIC_METAR_FLOOR & ENSEMBLE_CDF, 24-48h resolution), but paper-recorder-commands.ts `scout-packet` and paper-recorder-e2e.test.ts do not yet wire and verify it.',
        diagnosisHint:
          'Invoke `runWeatherMetarAlphaScan({ minEdgeBps: 600, minLiquidityUsd: 500, maxSignals: 4 })` (best-effort with short timeout so offline runs never fail) inside `scout-packet` in `src/desk/cli/paper-recorder-commands.ts` and add a deterministic test in `src/desk/paper-recorder/__tests__/paper-recorder-e2e.test.ts`.',
        targetFiles: [
          'src/desk/cli/paper-recorder-commands.ts',
          'src/desk/paper-recorder/poly-weather-oracle.ts',
        ],
        testFile: 'src/desk/paper-recorder/__tests__/paper-recorder-e2e.test.ts',
      });
    }
  }

  // ALPHA-02: Enforce Jon-Becker Longshot Guard at live paper entry gate
  if (longshotGuardExists) {
    const longshotWired =
      (/evaluateLongshotCalibrationGuard/.test(streamerSrc) ||
        /evaluateLongshotCalibrationGuard/.test(cliCmdSrc)) &&
      (/evaluateLongshotCalibrationGuard|BLOCK_TAKER_LONGSHOT|PASSIVE_MAKER_ONLY|hasPrimarySourceOracle|EXTREME_LONGSHOT_YES|RETAIL_LONGSHOT_YES/.test(
        streamerTestSrc,
      ) ||
        /evaluateLongshotCalibrationGuard|BLOCK_TAKER_LONGSHOT|PASSIVE_MAKER_ONLY|hasPrimarySourceOracle|EXTREME_LONGSHOT_YES|RETAIL_LONGSHOT_YES/.test(
          e2eTestSrc,
        ));
    if (longshotWired) {
      mitigatedIds.push('ALPHA-02');
    } else {
      findings.push({
        id: 'ALPHA-02',
        weight: 25,
        title: 'Enforce Jon-Becker Favorite-Longshot Guard at Paper Entry Gate',
        evidence:
          'poly-longshot-guard.ts exists (addressing 96.9% of v3/v4 closed losses on YES < 0.25), but attemptLiveOrderbookEntry / paper-ledger add does not yet enforce `evaluateLongshotCalibrationGuard` before recording active Taker entries.',
        diagnosisHint:
          'Wire `evaluateLongshotCalibrationGuard` inside `attemptLiveOrderbookEntry` (`src/desk/paper-recorder/poly-realtime-streamer.ts`) to block unverified Taker YES < 0.15 and require passive Maker or >=8% adjusted edge on YES < 0.25 (exempting verified oracle signals), with a Vitest replay test.',
        targetFiles: [
          'src/desk/paper-recorder/poly-realtime-streamer.ts',
          'src/desk/paper-recorder/poly-longshot-guard.ts',
        ],
        testFile: 'src/desk/paper-recorder/__tests__/poly-realtime-streamer.test.ts',
      });
    }
  }

  // ALPHA-03: Fresh Zero-Trade Starvation or Freshly Bleeding Non-Pruned Arm (requires new evidence AFTER latest alpha code edit)
  if (postmortem?.available && !postmortem.dbReadError) {
    const alphaCodeMtimeMs = Number(postmortem.alphaWatchedMtimeMs || 0);
    const recentlyEditedAlpha =
      alphaCodeMtimeMs > 0 && nowMs - alphaCodeMtimeMs < ALPHA_RECENT_EDIT_COOLDOWN_MS;
    const streak = Number(postmortem.summary?.zeroTradeStreak || 0);
    const handoffUpdatedAtMs = Number(postmortem.polyHandoffUpdatedAtMs || 0);
    const freshStarvation =
      streak >= ALPHA_STARVATION_STREAK_THRESHOLD &&
      (alphaCodeMtimeMs === 0 || handoffUpdatedAtMs > alphaCodeMtimeMs);

    const bleedingArm = (postmortem.summary?.modernArmStats || []).find(
      (a) =>
        a.closed >= 3 &&
        a.wins / a.closed < 0.35 &&
        a.realizedPnl <= -15 &&
        (alphaCodeMtimeMs === 0 || Number(a.latestLossClosedAtMs || 0) > alphaCodeMtimeMs),
    );

    if (!recentlyEditedAlpha && (freshStarvation || bleedingArm)) {
      findings.push({
        id: 'ALPHA-03',
        weight: 20,
        title: bleedingArm
          ? `Recalibrate Underperforming Arm (${bleedingArm.strategy}: ${bleedingArm.wins}/${bleedingArm.closed} wins, $${bleedingArm.realizedPnl})`
          : `Diagnose Zero-Trade Starvation (zeroTradeStreak=${streak})`,
        evidence: bleedingArm
          ? `Active arm ${bleedingArm.strategy} closed ${bleedingArm.closed} trades (${bleedingArm.wins} wins, realized PnL $${bleedingArm.realizedPnl}) with fresh loss after latest alpha edit.`
          : `qwen-poly logged ${streak} consecutive zero-trade turns after latest alpha code update.`,
        diagnosisHint:
          'Inspect `poly-western-alpha.ts` / `poly-binh-phap-engine.ts` / `strategy-tournament.ts` to tighten calibration or widen daily-resolving discovery safely without weakening `poly-risk-guard.cjs`, and add a regression test.',
        targetFiles: [
          'src/desk/paper-recorder/poly-western-alpha.ts',
          'src/desk/paper-recorder/strategy-tournament.ts',
        ],
        testFile: 'src/desk/paper-recorder/__tests__/poly-western-alpha.test.ts',
      });
    }
  }

  // PM-FLEET-BLEEDING-ARM: Read-only federated fleet telemetry summary (surfaces multi-node bleeding arms to qwen-code)
  try {
    const localFleetPath = path.join(cwd, 'data/fleet-telemetry-summary.json');
    const mainRoot = resolveMainRepoRoot(cwd);
    const fleetPath = fs.existsSync(localFleetPath)
      ? localFleetPath
      : mainRoot
        ? path.join(mainRoot, 'data/fleet-telemetry-summary.json')
        : localFleetPath;
    const alphaCodeMtimeMs = Number(postmortem?.alphaWatchedMtimeMs || 0);
    const recentlyEditedAlpha =
      alphaCodeMtimeMs > 0 && nowMs - alphaCodeMtimeMs < ALPHA_RECENT_EDIT_COOLDOWN_MS;
    if (!recentlyEditedAlpha && fs.existsSync(fleetPath)) {
      const fleet = JSON.parse(fs.readFileSync(fleetPath, 'utf8'));
      const genMs = Date.parse(String(fleet?.generatedAtIso || ''));
      const isFresh =
        Number.isFinite(genMs) &&
        nowMs - genMs <= 24 * 60 * 60 * 1000 &&
        genMs <= nowMs + 60_000 &&
        (alphaCodeMtimeMs === 0 || genMs > alphaCodeMtimeMs);
      const topFleetBleed = isFresh && Array.isArray(fleet?.bleedingArms) ? fleet.bleedingArms[0] : null;
      const validArm =
        topFleetBleed &&
        typeof topFleetBleed.arm === 'string' &&
        /^[a-zA-Z0-9._-]{1,48}$/.test(topFleetBleed.arm) &&
        Number.isFinite(Number(topFleetBleed.wins)) &&
        Number.isFinite(Number(topFleetBleed.closed)) &&
        Number.isFinite(Number(topFleetBleed.reportingNodes)) &&
        Number.isFinite(Number(topFleetBleed.netPnlUsd)) &&
        Number.isFinite(Number(fleet?.activeNodes));
      if (validArm) {
        const arm = topFleetBleed.arm;
        const wins = Number(topFleetBleed.wins);
        const closed = Number(topFleetBleed.closed);
        const reportingNodes = Number(topFleetBleed.reportingNodes);
        const netPnlUsd = Number(topFleetBleed.netPnlUsd);
        const activeNodes = Number(fleet.activeNodes);
        findings.push({
          id: 'PM-FLEET-BLEEDING-ARM',
          weight: 22,
          title: `Fleet-Wide Bleeding Arm (${arm}: ${wins}/${closed} wins across ${reportingNodes} nodes, $${netPnlUsd})`,
          evidence: `Federated fleet telemetry (${activeNodes} active nodes) flagged ${arm} with ${wins}/${closed} wins and $${netPnlUsd} aggregate paper PnL.`,
          diagnosisHint:
            'Inspect arm calibration/veto gates in `poly-western-alpha.ts` and `strategy-tournament.ts` to fix the fleet-wide failure mode without weakening `poly-risk-guard.cjs`; verify with `alpha-rd-benchmark.mjs`.',
          targetFiles: [
            'src/desk/paper-recorder/poly-western-alpha.ts',
            'src/desk/paper-recorder/strategy-tournament.ts',
          ],
          testFile: 'src/desk/paper-recorder/__tests__/poly-western-alpha.test.ts',
        });
      }
    }
  } catch { /* non-fatal fleet telemetry read */ }

  // Live qwen-poly -> qwen-code closed-loop triggers (PM-LIVE-LINTER, PM-LIVE-DEVIL-AB, PM-LIVE-MULTI-ASSET, PM-LIVE-CALIBRATION)
  if (opts.includeLiveTriggers !== false) {
    const mainRoot = resolveMainRepoRoot(cwd);
    let safeUser = 'op';
    try {
      safeUser = (os.userInfo().username || 'op').replace(/[^a-zA-Z0-9._-]/g, '_');
    } catch { /* fallback to 'op' in minimal containers */ }
    const leaseDir =
      process.env.QWEN_CODE_LEASE_DIR ||
      process.env.QWEN_CODE_STATE_DIR ||
      path.join(os.tmpdir(), `qwen-code-${safeUser}`);
    const stageOnly =
      /^(1|true|yes)$/i.test(String(process.env.QWEN_CODE_NO_LIVE_MERGE || '').trim()) ||
      fs.existsSync(path.join(leaseDir, 'stage-only'));
    const recentStagedMissionIds = new Set();
    let lastHandoff = null;
    if (stageOnly) {
      try {
        const sinceIso = new Date(nowMs - STAGE_ONLY_HOLD_SNOOZE_MS).toISOString();
        const logOut = execFileSync('git', ['-C', cwd, 'log', `--since=${sinceIso}`, '--format=%B', 'main..HEAD'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5_000,
        });
        for (const m of logOut.matchAll(/\b(PM-LIVE-[A-Z0-9-]+)\b/g)) {
          recentStagedMissionIds.add(m[1]);
        }
      } catch { /* non-fatal outside git repo */ }
      try {
        const handoffPath = process.env.CORE_HANDOFF_PATH || path.join(mainRoot, 'data', 'core-next-input.json');
        if (fs.existsSync(handoffPath)) {
          lastHandoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
        }
      } catch { /* non-fatal */ }
    }
    findings.push(
      ...evaluateLivePolyLogTriggers({
        cwd,
        mainRepoRoot: mainRoot,
        postmortem,
        dbPath: opts.dbPath || process.env.PAPER_TRADES_DB || path.join(mainRoot, 'data', 'paper-trades.db'),
        nowMs,
        stageOnly,
        recentStagedMissionIds,
        lastHandoff,
      }),
    );
  }

  // ALPHA-04: Wire Non-Candle Cross-Venue Price-Transfer + Maker Auto-Cancel into scout-packet & ambush sweep
  const crossVenueExists = fs.existsSync(
    path.join(cwd, 'src/desk/paper-recorder/poly-cross-venue-transfer-engine.ts'),
  );
  if (crossVenueExists) {
    const ambushSrc = readTextSafe(path.join(cwd, 'src/desk/paper-recorder/poly-binh-phap-ambush.ts'));
    const ambushTestSrc = readTextSafe(
      path.join(cwd, 'src/desk/paper-recorder/__tests__/poly-binh-phap-ambush.test.ts'),
    );
    const crossVenueWired =
      /evaluateCrossVenueTransfer/.test(cliCmdSrc) &&
      /evaluateMakerQuoteMaintenance/.test(ambushSrc) &&
      (/evaluateCrossVenueTransfer|evaluateMakerQuoteMaintenance|cross-venue-price-transfer/i.test(e2eTestSrc) ||
        /evaluateMakerQuoteMaintenance|CANCEL_ADVERSE/.test(ambushTestSrc));
    if (crossVenueWired) {
      mitigatedIds.push('ALPHA-04');
    } else {
      findings.push({
        id: 'ALPHA-04',
        weight: 25,
        title: 'Wire Non-Candle Cross-Venue Price-Transfer & Maker Auto-Cancel into Runtime',
        evidence:
          'poly-cross-venue-transfer-engine.ts + fail-closed resolution-equivalence gate + 8th arm `cross-venue-price-transfer` are ready, but `scout-packet` (`paper-recorder-commands.ts`) and `sweepAndFillMakerAmbushes` (`poly-binh-phap-ambush.ts`) do not yet wire live cross-venue scoring and resting-quote auto-cancel.',
        diagnosisHint:
          'Wire `evaluateCrossVenueTransfer` into `scout-packet` (feeding verified Kalshi/CEX L2 quotes, zero candles) and call `evaluateMakerQuoteMaintenance` inside `sweepAndFillMakerAmbushes` to auto-cancel adverse resting Maker bids; verify with deterministic replay tests and `node --import tsx scripts/alpha-rd-benchmark.mjs`.',
        targetFiles: [
          'src/desk/cli/paper-recorder-commands.ts',
          'src/desk/paper-recorder/poly-binh-phap-ambush.ts',
          'src/desk/paper-recorder/poly-intel-kalshi.ts',
        ],
        testFile: 'src/desk/paper-recorder/__tests__/poly-cross-venue-transfer.test.ts',
      });
    }
  }

  // ALPHA-05: Add Real-Time Deribit / CEX Implied-Probability Reference Adapter for Cross-Venue Transfer
  const impliedAdapterPath = path.join(cwd, 'src/desk/paper-recorder/poly-cross-venue-implied-adapter.ts');
  const impliedAdapterSrc = readTextSafe(impliedAdapterPath);
  const crossVenueTestSrc = readTextSafe(
    path.join(cwd, 'src/desk/paper-recorder/__tests__/poly-cross-venue-transfer.test.ts'),
  );
  const impliedAdapterWired =
    /export\s+(?:async\s+)?function\s+\w*(?:Implied|Deribit|Cex|VenueL2Quote)\w*/i.test(impliedAdapterSrc) &&
    /poly-cross-venue-implied-adapter|deribit_implied|cex_barrier_implied/i.test(impliedAdapterSrc) &&
    /poly-cross-venue-implied-adapter/.test(crossVenueTestSrc);
  if (crossVenueExists && !impliedAdapterWired) {
    findings.push({
      id: 'ALPHA-05',
      weight: 20,
      title: 'Build Non-Candle Deribit/CEX Implied-Probability Reference Adapter for Cross-Venue Engine',
      evidence:
        'Cross-venue foundation supports `deribit_implied` and `cex_barrier_implied` VenueL2Quote feeds, but `poly-cross-venue-implied-adapter.ts` is not yet implemented with exported normalization functions and unit tests.',
      diagnosisHint:
        'Create `src/desk/paper-recorder/poly-cross-venue-implied-adapter.ts` (<200 LOC, zero candles/OHLCV) exporting implied-probability -> `VenueL2Quote` normalizers with strict freshness timestamps and unit tests in `poly-cross-venue-transfer.test.ts`, then verify `alpha-rd-benchmark.mjs` stays PASS.',
      targetFiles: [
        'src/desk/paper-recorder/poly-cross-venue-implied-adapter.ts',
        'src/desk/paper-recorder/poly-cross-venue-transfer-engine.ts',
      ],
      testFile: 'src/desk/paper-recorder/__tests__/poly-cross-venue-transfer.test.ts',
    });
  } else if (impliedAdapterWired) {
    mitigatedIds.push('ALPHA-05');
  }

  // Tier 0B Extended: ALPHA-06 .. ALPHA-08 (D1 Mirror, Brier Calibration, 2.0x Cross-Venue Stress)
  const extended = evaluateExtendedAlphaMissions(cwd, opts);
  findings.push(...extended.findings);
  mitigatedIds.push(...extended.mitigatedIds);

  // Tier 1 Perpetual Evergreen Queue: activates automatically when Tier 0A + Tier 0B reach 0.
  // Alpha-first policy: when live modern closed PnL < 0, freeze MOD-*/TEST-* chores so qwen-code
  // prioritizes Alpha / Calibration / Invariant verification over refactors.
  if (
    findings.length === 0 &&
    (postmortem?.postmortemScore ?? 0) === 0 &&
    opts.includeEvergreen !== false
  ) {
    const livePnlUsd = Number(postmortem?.summary?.modernClosedPnlUsd ?? 0);
    findings.push(...discoverEvergreenMissions(cwd, { freezeChores: livePnlUsd < 0 }));
  }

  const alphaScore = findings.reduce((acc, f) => acc + f.weight, 0);
  return { alphaScore, findings, mitigatedIds };
}

/**
 * Fast read-only wake gate for event-driven `qwen-code` Alpha R&D loop.
 * Wakes when any active PolyKit Post-Mortem, Alpha R&D mission, or PolyKit ESLint error exists;
 * otherwise sleeps cleanly to reserve 100% CPU/GPU for `qwen-poly`.
 */
export async function evaluateWakeDecision(cwd, opts = {}) {
  const idleSleepSec = Math.max(30, Number(opts.idleSleepSec ?? process.env.QWEN_CODE_IDLE_POLL_SEC) || 180);
  const postmortem = analyzeTradeLedgerPostMortem(cwd, opts);
  if (postmortem.dbReadError) {
    return {
      shouldWake: false,
      reason: 'transient-db-busy-retry-later',
      postmortemScore: postmortem.postmortemScore,
      alphaScore: 0,
      eslintErrors: 0,
      totalWorkScore: 0,
      nextMissionId: null,
      nextMissionTitle: null,
      nextTargetFiles: [],
      idleSleepSec,
    };
  }

  const alpha = evaluateAlphaRdBacklog(cwd, postmortem, opts);
  let eslintErrors = 0;
  let eslintErrorFiles = [];

  if (postmortem.postmortemScore === 0 && alpha.alphaScore === 0 && opts.checkEslint !== false) {
    try {
      const { ESLint } = require('eslint');
      const targets = CORE_TARGET_DIRS.map((rel) => path.join(cwd, rel)).filter((abs) => fs.existsSync(abs));
      if (targets.length > 0) {
        const eslint = new ESLint({ cwd });
        const results = await eslint.lintFiles(targets);
        for (const r of results) {
          if (r.errorCount > 0) {
            eslintErrors += r.errorCount;
            eslintErrorFiles.push(path.relative(cwd, r.filePath));
          }
        }
      }
    } catch {
      // Non-fatal in synthetic temp repos lacking eslint config
    }
  }

  const allCandidates = [...postmortem.findings, ...alpha.findings];
  const slotNum = Number(opts.slot ?? process.env.QWEN_CODE_SLOT ?? 0);
  let topMission = allCandidates[0] || null;
  let peerConflict = false;
  if (allCandidates.length > 0 && slotNum >= 1 && opts.useLease !== false) {
    try {
      const ownerPid = Number(opts.ownerPid || process.env.QWEN_CODE_OWNER_PID || process.pid);
      const leaseRes = claimMissionForSlot({
        slot: slotNum,
        pid: Number.isInteger(ownerPid) && ownerPid > 1 ? ownerPid : process.pid,
        candidates: allCandidates,
        persist: Boolean(opts.claimLease),
      });
      topMission = leaseRes.mission;
      peerConflict = leaseRes.conflictWithPeer;
    } catch {
      // Non-fatal fallback to default candidate
    }
  }
  if (peerConflict && eslintErrors === 0) {
    return {
      shouldWake: false,
      reason: 'peer-slot-file-conflict-wait',
      postmortemScore: postmortem.postmortemScore,
      alphaScore: alpha.alphaScore,
      eslintErrors,
      totalWorkScore: 0,
      nextMissionId: null,
      nextMissionTitle: null,
      nextTargetFiles: [],
      idleSleepSec: 45,
    };
  }
  const totalWorkScore = postmortem.postmortemScore + alpha.alphaScore + eslintErrors * 1000;
  const shouldWake = totalWorkScore > 0;

  return {
    shouldWake,
    reason: topMission
      ? `active-mission:${topMission.id}`
      : eslintErrors > 0
        ? `polykit-eslint-errors:${eslintErrors}`
        : 'idle-zero-polykit-pm-or-alpha-hypotheses',
    postmortemScore: postmortem.postmortemScore,
    alphaScore: alpha.alphaScore,
    eslintErrors,
    totalWorkScore,
    nextMissionId: topMission ? topMission.id : eslintErrors > 0 ? 'POLYKIT-ESLINT-ERR' : null,
    nextMissionTitle: topMission
      ? topMission.title
      : eslintErrors > 0
        ? `Fix ${eslintErrors} ESLint error(s) in PolyKit core`
        : null,
    nextTargetFiles: topMission ? topMission.targetFiles : eslintErrorFiles.slice(0, 2),
    idleSleepSec,
  };
}

function appendLoopLog(args) {
  const tsvPath = path.resolve(args.get('tsv') || DEFAULT_TSV_PATH);
  fs.mkdirSync(path.dirname(tsvPath), { recursive: true });
  if (!fs.existsSync(tsvPath)) {
    fs.writeFileSync(
      tsvPath,
      'timestamp\twave\tbefore_score\tafter_score\twarnings\terrors\tkept\tcommit\tdescription\n',
      'utf8',
    );
  }
  const clean = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  const row = [
    new Date().toISOString(),
    clean(args.get('wave') || 'unknown'),
    clean(args.get('before') || '0'),
    clean(args.get('after') || '0'),
    clean(args.get('warnings') || '0'),
    clean(args.get('errors') || '0'),
    clean(args.get('kept') || 'no'),
    clean(args.get('commit') || 'none'),
    clean(args.get('desc') || '-'),
  ].join('\t');
  fs.appendFileSync(tsvPath, `${row}\n`, 'utf8');
  return tsvPath;
}

export function pickMissionForSlot(report, slotNum, { leaseRootDir } = {}) {
  const allCandidates = [...(report?.postmortem?.findings || []), ...(report?.alpha?.findings || [])];
  if (allCandidates.length === 0) return null;
  if (Number.isInteger(slotNum) && slotNum >= 1) {
    try {
      const active = readActiveLeases(leaseRootDir ? { leaseRootDir } : {});
      const ownLease = active.find((l) => Number(l.slot) === slotNum);
      if (ownLease) {
        const matched = allCandidates.find((c) => c.id === ownLease.missionId);
        if (matched) return matched;
      }
      const res = claimMissionForSlot({
        ...(leaseRootDir ? { leaseRootDir } : {}),
        slot: slotNum,
        candidates: allCandidates,
        persist: false,
      });
      return res.mission;
    } catch {
      return allCandidates[0];
    }
  }
  return allCandidates[0];
}

async function readCoreHandoff(args, getReport) {
  const handoffPath = path.resolve(args.get('handoff-file') || DEFAULT_HANDOFF_PATH);
  const slotNum = Number(args.get('slot') || process.env.QWEN_CODE_SLOT || 0);
  if (fs.existsSync(handoffPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
      const report = typeof getReport === 'function' ? await getReport() : getReport;
      // Always elevate Tier-0 Trade Post-Mortem or Tier-0B Alpha R&D if active (respecting slot lease)!
      const topMission = pickMissionForSlot(report, slotNum);
      if (topMission && !String(parsed.nextTier || '').includes(topMission.id)) {
        const tierLabel = topMission.id.startsWith('EVERGREEN-')
          ? 'Tier 1 Evergreen'
          : topMission.id.startsWith('ALPHA-')
            ? 'Tier 0B'
            : 'Tier 0';
        return {
          ...parsed,
          afterScore: report.debtScore,
          nextTier: `${tierLabel} (${topMission.id}: ${topMission.title})`,
          nextTargetFiles: topMission.targetFiles,
          firstSafeStep: `Invoke Skill('ak-debug') on ${topMission.id} (${topMission.targetFiles.join(', ')}) and add regression test in ${topMission.testFile}`,
        };
      }
      return parsed;
    } catch {
      // fall through
    }
  }
  const report = typeof getReport === 'function' ? await getReport() : getReport;
  const tsvPath = path.resolve(args.get('tsv') || DEFAULT_TSV_PATH);
  let lastRow = null;
  if (fs.existsSync(tsvPath)) {
    const lines = fs.readFileSync(tsvPath, 'utf8').trim().split('\n');
    if (lines.length > 1) {
      const cols = lines[lines.length - 1].split('\t');
      lastRow = {
        updatedAt: cols[0] || new Date().toISOString(),
        fromWave: cols[1] || 'unknown',
        beforeScore: Number(cols[2] || report.debtScore),
        afterScore: Number(cols[3] || report.debtScore),
        kept: cols[6] === 'yes',
        lastCommit: cols[7] || 'none',
        completedSummary: cols[8] || '',
      };
    }
  }
  const topMission = pickMissionForSlot(report, slotNum);
  const nextFiles = topMission
    ? topMission.targetFiles
    : (report.topFiles || []).slice(0, 2).map((f) => f.file);
  const topRules = Object.keys(report.byRule || {});
  return {
    updatedAt: lastRow?.updatedAt || report.measuredAt,
    updatedAtMs: Date.now(),
    fromWave: lastRow?.fromWave || 'baseline',
    lastCommit: lastRow?.lastCommit || 'HEAD',
    beforeScore: lastRow?.beforeScore ?? report.debtScore,
    afterScore: report.debtScore,
    delta: lastRow ? lastRow.afterScore - lastRow.beforeScore : 0,
    kept: lastRow?.kept ?? true,
    completedSummary: lastRow?.completedSummary || 'Synthesized from live trade post-mortem + Alpha R&D backlog',
    nextTier: topMission
      ? `${topMission.id.startsWith('EVERGREEN-') ? 'Tier 1 Evergreen' : topMission.id.startsWith('ALPHA-') ? 'Tier 0B' : 'Tier 0'} (${topMission.id}: ${topMission.title})`
      : report.eslintErrors > 0
        ? `PolyKit ESLint Error (${topRules[0] || 'syntax'})`
        : 'IDLE_SLEEP (0 active PolyKit Post-Mortem/Alpha hypotheses)',
    nextTargetFiles: nextFiles,
    avoidPatterns: [],
    firstSafeStep: topMission
      ? `Invoke Skill('ak-debug') on ${topMission.id} (${topMission.targetFiles.join(', ')}) and write regression test in ${topMission.testFile}`
      : report.eslintErrors > 0 && nextFiles[0]
        ? `Fix PolyKit ESLint error in ${nextFiles[0]}`
        : 'No active PolyKit Alpha/Post-Mortem tasks — enter IDLE_SLEEP to save CPU/GPU for qwen-poly',
  };
}

function writeCoreHandoff(args) {
  const handoffPath = path.resolve(args.get('handoff-file') || DEFAULT_HANDOFF_PATH);
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  const beforeScore = Number(args.get('before') || '0');
  const afterScore = Number(args.get('after') || '0');
  const rawFiles = String(args.get('next-files') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawAvoid = String(args.get('avoid') || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const nowMs = Date.now();
  const payload = {
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs,
    fromWave: String(args.get('wave') || 'unknown').trim(),
    tierRan: String(args.get('tier-ran') || '').trim(),
    lastCommit: String(args.get('commit') || 'none').trim(),
    beforeScore,
    afterScore,
    delta: afterScore - beforeScore,
    kept: String(args.get('kept') || 'yes').toLowerCase() === 'yes',
    completedSummary: String(args.get('summary') || '').trim(),
    nextTier: String(args.get('next-tier') || '').trim(),
    nextTargetFiles: rawFiles,
    avoidPatterns: rawAvoid,
    firstSafeStep: String(args.get('first-step') || '').trim(),
  };
  const tmpPath = `${handoffPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, handoffPath);
  const slotNum = Number(args.get('slot') || process.env.QWEN_CODE_SLOT || 0);
  if (slotNum >= 1) {
    try {
      releaseSlotLease({ slot: slotNum });
    } catch {
      // Non-fatal lease release
    }
  }
  return { handoffPath, payload };
}

export async function measureCore(cwd, opts = {}) {
  const { ESLint } = require('eslint');
  const includeMessages = Boolean(opts.includeMessages);
  const targets = CORE_TARGET_DIRS.map((rel) => path.join(cwd, rel)).filter((abs) => fs.existsSync(abs));

  const eslint = new ESLint({ cwd });
  const results = await eslint.lintFiles(targets);

  let eslintErrors = 0;
  let eslintWarnings = 0;
  const byRule = {};
  const fileEntries = [];
  const messagesByFile = new Map();

  for (const r of results) {
    eslintErrors += r.errorCount;
    eslintWarnings += r.warningCount;
    if (r.errorCount === 0 && r.warningCount === 0) continue;

    const rel = path.relative(cwd, r.filePath);
    const fileRules = {};
    const msgList = [];
    for (const msg of r.messages) {
      const ruleId = msg.ruleId || 'syntax';
      byRule[ruleId] = (byRule[ruleId] || 0) + 1;
      fileRules[ruleId] = (fileRules[ruleId] || 0) + 1;
      if (includeMessages) {
        msgList.push({
          line: msg.line || 0,
          column: msg.column || 0,
          severity: msg.severity === 2 ? 'error' : 'warn',
          ruleId,
          message: msg.message,
        });
      }
    }
    if (includeMessages) messagesByFile.set(rel, msgList);
    fileEntries.push({
      file: rel,
      errors: r.errorCount,
      warnings: r.warningCount,
      rules: fileRules,
    });
  }

  fileEntries.sort((a, b) => b.errors - a.errors || b.warnings - a.warnings || a.file.localeCompare(b.file));

  let wiringExcluded = false;
  const tsconfigPath = path.join(cwd, 'tsconfig.json');
  if (fs.existsSync(tsconfigPath)) {
    const rawTs = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8'));
    const excl = Array.isArray(rawTs.exclude) ? rawTs.exclude : [];
    wiringExcluded = excl.some((p) => p.includes('src/desk/wiring') || p.includes('src/wiring'));
  }

  const raasShimPresent = fs.existsSync(path.join(cwd, 'src', 'raas'));

  let randomSettlementPresent = false;
  const persistPath = path.join(cwd, 'src', 'desk', 'wiring', 'paper-trading-persistence.ts');
  if (fs.existsSync(persistPath)) {
    randomSettlementPresent = fs.readFileSync(persistPath, 'utf8').includes('Math.random(');
  }

  const postmortem = analyzeTradeLedgerPostMortem(cwd, opts);
  const alpha = evaluateAlphaRdBacklog(cwd, postmortem, opts);

  let fleetDossier = null;
  let fleetP0Score = 0;
  let fleetDriftScore = 0;
  const fleetP0Findings = [];
  const fleetDriftFindings = [];
  try {
    const fleetDossierPath =
      opts.fleetDossierPath ||
      process.env.QUANTKIT_FLEET_DOSSIER_PATH ||
      path.join(os.homedir(), '.local', 'share', 'quantkit', 'fleet-telemetry', 'dossiers', 'latest-research-dossier.json');
    if (fs.existsSync(fleetDossierPath)) {
      const parsed = JSON.parse(fs.readFileSync(fleetDossierPath, 'utf8'));
      const rawP0 = Array.isArray(parsed.fastTrackBugsP0) ? parsed.fastTrackBugsP0 : [];
      const seenP0 = new Set();
      for (const b of rawP0) {
        if (!b || typeof b !== 'object') continue;
        const dKey = String(b.dedupKey || `${b.kit || 'kit'}:${b.eventType || 'BUG_P0'}:${b.instrument || 'unknown'}`);
        if (seenP0.has(dKey)) continue;
        seenP0.add(dKey);
        const evId = String(b.eventId || dKey).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 24);
        fleetP0Findings.push({
          id: `PM-P0-${evId}`,
          weight: 100,
          severity: 'BUG_P0',
          agent: 'debugger',
          dedupKey: dKey,
          kit: String(b.kit || 'unknown'),
          nodeId: String(b.nodeId || 'unknown'),
          eventType: String(b.eventType || 'BUG_P0'),
          rootCauseTag: String(b.rootCauseTag || 'EXECUTION_BUG'),
          title: `Fleet P0 Execution Bug: ${b.kit || 'kit'}/${b.nodeId || 'node'} ${b.eventType || 'BUG_P0'} (${b.instrument || 'unknown'})`,
          evidence: `latest-research-dossier.json fastTrackBugsP0 dedupKey=${dKey} rootCause=${b.rootCauseTag || 'EXECUTION_BUG'}.`,
        });
      }
      const rawDrift = Array.isArray(parsed.statDriftClusters) ? parsed.statDriftClusters : [];
      const seenDrift = new Set();
      for (const c of rawDrift) {
        if (!c || typeof c !== 'object') continue;
        const kit = String(c.kit || 'unknown').trim();
        const arm = String(c.strategyArm || 'unknown').trim();
        const dKey = `${kit}:${arm}`.toLowerCase();
        if (seenDrift.has(dKey)) continue;
        seenDrift.add(dKey);
        const slug = `${kit}-${arm}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32);
        const n = Number(c.uniqueN ?? c.rawN ?? 0);
        const pnl = Number(c.totalPnlUsd ?? 0);
        const clv = c.avgClvBps !== null && c.avgClvBps !== undefined && Number.isFinite(Number(c.avgClvBps))
          ? `${Number(c.avgClvBps).toFixed(1)}bp`
          : 'n/a';
        fleetDriftFindings.push({
          id: `PM-LIVE-OODA-DRIFT-${slug}`,
          weight: 60,
          severity: 'STAT_DRIFT',
          agent: 'quant-engineer',
          dedupKey: dKey,
          kit,
          strategyArm: arm,
          eventType: String(c.eventType || 'TRADE_CLOSED'),
          rootCauseTag: String(c.rootCauseTag || 'STAT_DRIFT'),
          title: `OODA Stat Drift: ${kit}/${arm} (N=${n}, pnl=${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}, CLV=${clv})`,
          evidence: `latest-research-dossier.json statDriftClusters kit=${kit} arm=${arm} N=${n} ci95Upper=${c.ci95UpperUsd ?? 'n/a'} clv=${clv}.`,
        });
      }
      if ((fleetP0Findings.length > 0 || fleetDriftFindings.length > 0) && Array.isArray(postmortem?.findings)) {
        fleetP0Score = fleetP0Findings.length * 100;
        fleetDriftScore = fleetDriftFindings.length * 60;
        postmortem.findings = [...fleetP0Findings, ...fleetDriftFindings, ...postmortem.findings];
        postmortem.postmortemScore = (postmortem.postmortemScore || 0) + fleetP0Score + fleetDriftScore;
      }
      fleetDossier = {
        available: true,
        path: fleetDossierPath,
        generatedAt: parsed.generatedAt ?? null,
        nodes: Array.isArray(parsed.nodeSummaries) ? parsed.nodeSummaries.length : 0,
        fastTrackBugsP0: rawP0.length,
        statDriftClusters: rawDrift.length,
        nearMissClusters: Array.isArray(parsed.nearMissClusters) ? parsed.nearMissClusters.length : 0,
      };
    }
  } catch {
    fleetDossier = null;
  }

  // Scope debtScore strictly to Fleet P0 + Fleet OODA Drift + PolyKit Post-Mortem + Alpha R&D + PolyKit ESLint errors/warnings
  const eslintDebtScore = eslintErrors * 1000 + eslintWarnings;
  const debtScore = postmortem.postmortemScore + alpha.alphaScore + eslintDebtScore;

  return {
    cwd,
    measuredAt: new Date().toISOString(),
    filesScanned: results.length,
    debtScore,
    fleetP0Score,
    fleetDriftScore,
    postmortemScore: postmortem.postmortemScore,
    alphaScore: alpha.alphaScore,
    eslintDebtScore,
    eslintErrors,
    eslintWarnings,
    wiringExcluded,
    raasShimPresent,
    randomSettlementPresent,
    postmortem,
    alpha,
    fleetDossier,
    byRule: Object.fromEntries(Object.entries(byRule).sort((a, b) => b[1] - a[1])),
    topFiles: fileEntries.slice(0, 15),
    ...(includeMessages ? { _messagesByFile: Object.fromEntries(messagesByFile) } : {}),
  };
}

function walkTsFiles(rootDir, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  const skipBuild = 'd' + 'ist';
  const skipModules = 'node_' + 'modules';
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === skipModules || entry.name === skipBuild || entry.name.startsWith('.')) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function collectWaveTargetContext(cwd, relFile, messages, tsFiles) {
  const abs = path.join(cwd, relFile);
  const srcLines = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8').split('\n') : [];
  const baseName = path.basename(relFile, path.extname(relFile));
  const moduleDir = path.dirname(relFile);

  const diagnostics = (messages || []).slice(0, 12).map((m) => {
    const start = Math.max(1, (m.line || 1) - 1);
    const end = Math.min(srcLines.length, (m.line || 1) + 1);
    const snippet = [];
    for (let ln = start; ln <= end; ln++) {
      snippet.push(`      ${ln}: ${srcLines[ln - 1] ?? ''}`);
    }
    return { ...m, snippet: snippet.join('\n') };
  });

  const callers = [];
  const nearestTests = [];
  const testDirTests = [];
  for (const f of tsFiles) {
    const rel = path.relative(cwd, f);
    if (rel === relFile) continue;
    const isTest = /\.(test|spec)\.(ts|tsx|mts|cts)$/.test(rel);
    if (isTest && (rel.startsWith(`${moduleDir}/`) || rel.includes(`/${path.basename(moduleDir)}/`))) {
      testDirTests.push(rel);
    }
    let content = '';
    try {
      content = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    if (content.includes(baseName)) {
      if (isTest) {
        if (!nearestTests.includes(rel)) nearestTests.push(rel);
      } else if (callers.length < 12) {
        callers.push(rel);
      }
    }
  }

  for (const t of testDirTests) {
    if (!nearestTests.includes(t)) nearestTests.push(t);
  }

  return {
    file: relFile,
    diagnostics,
    callers: callers.slice(0, 12),
    nearestTests: nearestTests.slice(0, 8),
  };
}

async function buildWavePacket(cwd, args) {
  const report = await measureCore(cwd, {
    includeMessages: true,
    dbPath: args.get('db'),
    polyHandoffPath: args.get('poly-handoff'),
  });
  const handoff = await readCoreHandoff(args, () => Promise.resolve(report));
  const messagesMap = report._messagesByFile || {};
  const publicReport = { ...report };
  delete publicReport._messagesByFile;

  const topMission = publicReport.postmortem?.findings?.[0] || publicReport.alpha?.findings?.[0] || null;
  let chosen = [];
  if (topMission) {
    chosen = topMission.targetFiles.slice(0, 2);
  } else if (publicReport.eslintErrors > 0) {
    const handoffTargets = Array.isArray(handoff.nextTargetFiles)
      ? handoff.nextTargetFiles.filter((f) => Array.isArray(messagesMap[f]) && messagesMap[f].length > 0)
      : [];
    chosen = handoffTargets.slice(0, 2);
    if (chosen.length === 0 && publicReport.topFiles.length > 0) {
      chosen = [publicReport.topFiles[0].file];
    }
  }

  const tsFiles = [...walkTsFiles(path.join(cwd, 'src')), ...walkTsFiles(path.join(cwd, 'tests'))];
  const targets = chosen.map((f) => collectWaveTargetContext(cwd, f, messagesMap[f], tsFiles));

  const tsvPath = path.resolve(args.get('tsv') || DEFAULT_TSV_PATH);
  const recentLoop = fs.existsSync(tsvPath)
    ? fs.readFileSync(tsvPath, 'utf8').trim().split('\n').slice(-5)
    : [];

  return {
    handoff,
    postmortem: publicReport.postmortem,
    alpha: publicReport.alpha,
    metrics: {
      debtScore: publicReport.debtScore,
      postmortemScore: publicReport.postmortemScore,
      alphaScore: publicReport.alphaScore,
      eslintDebtScore: publicReport.eslintDebtScore,
      eslintErrors: publicReport.eslintErrors,
      eslintWarnings: publicReport.eslintWarnings,
      filesScanned: publicReport.filesScanned,
      topRules: Object.entries(publicReport.byRule).slice(0, 6),
      topFiles: publicReport.topFiles.slice(0, 6),
    },
    targets,
    recentLoop,
  };
}

async function runCli() {
  const args = parseArgs(process.argv.slice(2));
  if (args.has('log')) {
    const tsvPath = appendLoopLog(args);
    process.stdout.write(`Logged core optimization iteration -> ${tsvPath}\n`);
    return;
  }
  if (args.has('handoff-write')) {
    const { handoffPath, payload } = writeCoreHandoff(args);
    if (args.has('json')) {
      process.stdout.write(`${JSON.stringify({ path: handoffPath, handoff: payload }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Wrote core-auto next input -> ${handoffPath} (wave=${payload.fromWave}, after=${payload.afterScore}, next=${payload.nextTargetFiles.join(',') || 'auto'})\n`,
      );
    }
    return;
  }

  const cwd = path.resolve(args.get('cwd') || process.cwd());

  if (args.has('should-wake')) {
    const slotNum = Number(args.get('slot') || process.env.QWEN_CODE_SLOT || 1);
    const ownerPid = Number(args.get('owner-pid') || process.env.QWEN_CODE_OWNER_PID || 0);
    const wake = await evaluateWakeDecision(cwd, {
      dbPath: args.get('db'),
      polyHandoffPath: args.get('poly-handoff'),
      slot: slotNum,
      ownerPid: Number.isInteger(ownerPid) && ownerPid > 1 ? ownerPid : undefined,
      claimLease: args.has('slot') || Boolean(process.env.QWEN_CODE_SLOT),
    });
    if (args.has('json')) {
      process.stdout.write(`${JSON.stringify(wake, null, 2)}\n`);
    } else {
      process.stdout.write(
        `shouldWake=${wake.shouldWake} reason=${wake.reason} pm=${wake.postmortemScore} alpha=${wake.alphaScore} eslintErrors=${wake.eslintErrors} next=${wake.nextMissionId || 'IDLE_SLEEP'}\n`,
      );
    }
    return;
  }

  if (args.has('trade-postmortem')) {
    const pm = analyzeTradeLedgerPostMortem(cwd, {
      dbPath: args.get('db'),
      polyHandoffPath: args.get('poly-handoff'),
    });
    process.stdout.write(`${JSON.stringify(pm, null, 2)}\n`);
    return;
  }

  if (args.has('wave-packet')) {
    const pkt = await buildWavePacket(cwd, args);
    if (args.has('json')) {
      process.stdout.write(`${JSON.stringify(pkt, null, 2)}\n`);
      return;
    }
    const h = pkt.handoff;
    const m = pkt.metrics;
    const pm = pkt.postmortem;
    const alpha = pkt.alpha;
    const lines = [
      '=== CORE-AUTO AGENTKIT WAVE PACKET (POLYKIT ALPHA R&D MODE) ===',
      `PrevWave  : ${h.fromWave} (commit=${h.lastCommit}, score=${h.beforeScore}->${h.afterScore}, kept=${h.kept})`,
      `Summary   : ${h.completedSummary}`,
      `Baseline  : totalScore=${m.debtScore} (postmortemScore=${m.postmortemScore} + alphaScore=${m.alphaScore} + polykitEslint=${m.eslintDebtScore} | errors=${m.eslintErrors} | warnings=${m.eslintWarnings})`,
    ];

    if (pm?.available) {
      const s = pm.summary;
      lines.push(
        `TradeLog  : trades=${s.totalTrades} (open=${s.openTrades}, closed=${s.closedTrades}) | realizedPnl=$${s.realizedPnl} | openMtm=$${s.openMtmPnl} | zeroTradeStreak=${s.zeroTradeStreak} | mitigated=[${pm.mitigatedIds.join(',') || 'none'}]`,
      );
      if (s.underwaterStrategies?.length > 0) {
        lines.push(`WeakArms  : ${s.underwaterStrategies.join(', ')}`);
      }
    }
    if (pm?.behavior) {
      const l = pm.behavior.linter;
      const d = pm.behavior.devilAb;
      lines.push(
        `Behavior  : lint24h=${l.lint24h} (L1=${l.L1},L2=${l.L2},L3=${l.L3},L4=${l.L4}) | devilAB subagent=${d.subagent.reviews}/${d.subagent.linkedTrades}/${d.subagent.wins} inline=${d.inline.reviews}/${d.inline.linkedTrades}/${d.inline.wins}`,
      );
    }

    if (pm?.findings?.length > 0) {
      lines.push('', '=== TIER 0 (PRIORITY #1): LIVE TRADE POST-MORTEM FINDINGS (USE FULL AGENTKIT) ===');
      for (const f of pm.findings) {
        lines.push(
          `[${f.id}] (+${f.weight} pts) ${f.title}`,
          `  LedgerEvidence : ${f.evidence}`,
          `  RootCauseHint  : ${f.diagnosisHint}`,
          `  TargetFiles    : ${f.targetFiles.join(', ')}`,
          `  RequiredTest   : ${f.testFile}`,
        );
      }
      lines.push(
        '',
        `ACTIVE MANDATE: Fix ONLY [${pm.findings[0].id}] in this wave via full AgentKit chain: Skill('ak-debug') -> Skill('ak-fix') / Skill('ak-cook') + regression test in ${pm.findings[0].testFile} -> m1-gate typecheck+vitest -> isolated foreground Agent('code-reviewer'). NEVER mutate data/paper-trades.db directly!`,
      );
    } else if (alpha?.findings?.length > 0) {
      lines.push('', '=== TIER 0B (PRIORITY #2): POLYKIT ALPHA R&D MISSIONS (WIN POLYMARKET) ===');
      for (const f of alpha.findings) {
        lines.push(
          `[${f.id}] (+${f.weight} pts) ${f.title}`,
          `  AlphaEvidence  : ${f.evidence}`,
          `  ActionHint     : ${f.diagnosisHint}`,
          `  TargetFiles    : ${f.targetFiles.join(', ')}`,
          `  RequiredTest   : ${f.testFile}`,
        );
      }
      lines.push(
        '',
        `ACTIVE MANDATE: Implement ONLY [${alpha.findings[0].id}] in this wave via AgentKit chain: Skill('ak-cook') / Skill('ak-fix') + unit test in ${alpha.findings[0].testFile} -> m1-gate typecheck+vitest -> isolated foreground Agent('code-reviewer'). NEVER waste waves cleaning unrelated ESLint warnings!`,
      );
    } else if (m.eslintErrors > 0) {
      lines.push(
        `TopRules  : ${m.topRules.map(([r, c]) => `${r}:${c}`).join(', ') || 'none'}`,
        `TopFiles  : ${m.topFiles.map((f) => `${f.file}(${f.errors}E/${f.warnings}W)`).join(', ') || 'none'}`,
        `FirstStep : Fix PolyKit ESLint error cleanly`,
      );
    } else {
      lines.push(
        '',
        '=== IDLE_SLEEP: 0 ACTIVE POLYKIT POST-MORTEMS OR ALPHA MISSIONS ===',
        'ACTIVE MANDATE: Do NOT edit unrelated files or chase no-unused-vars. Write --handoff-write with --kept no --next-tier "IDLE_SLEEP" and stop cleanly so qwen-code sleeps and reserves 100% CPU/GPU for qwen-poly.',
      );
    }

    if (h.avoidPatterns && h.avoidPatterns.length > 0) {
      lines.push(`Avoid     : ${h.avoidPatterns.join(' | ')}`);
    }
    for (const t of pkt.targets) {
      lines.push('', `--- TARGET CONTEXT: ${t.file} ---`);
      for (const d of t.diagnostics.slice(0, 6)) {
        lines.push(`  L${d.line}:${d.column} [${d.ruleId}] ${d.message}`, d.snippet);
      }
      lines.push(`  Callers (${t.callers.length}): ${t.callers.join(', ') || 'none'}`);
      lines.push(`  NearestTests (${t.nearestTests.length}): ${t.nearestTests.join(', ') || 'none'}`);
    }
    if (pkt.recentLoop.length > 0) {
      lines.push('', '--- RECENT LOOP (tail) ---', ...pkt.recentLoop);
    }
    process.stdout.write(`${lines.join('\n').slice(0, 6500)}\n`);
    return;
  }

  if (args.has('handoff-read')) {
    const h = await readCoreHandoff(args, () =>
      measureCore(cwd, { dbPath: args.get('db'), polyHandoffPath: args.get('poly-handoff') }),
    );
    if (args.has('json')) {
      process.stdout.write(`${JSON.stringify(h, null, 2)}\n`);
    } else {
      const out = [
        '=== CORE-AUTO NEXT WAVE INPUT ===',
        `PrevWave  : ${h.fromWave} (commit=${h.lastCommit}, score=${h.beforeScore}->${h.afterScore}, kept=${h.kept})`,
        `Summary   : ${h.completedSummary}`,
        `NextTier  : ${h.nextTier}`,
        `Targets   : ${(h.nextTargetFiles || []).join(', ') || '(inspect topFiles)'}`,
        `FirstStep : ${h.firstSafeStep}`,
      ];
      if (h.avoidPatterns && h.avoidPatterns.length > 0) {
        out.push(`Avoid     : ${h.avoidPatterns.join(' | ')}`);
      }
      process.stdout.write(`${out.join('\n')}\n`);
    }
    return;
  }

  const report = await measureCore(cwd, {
    dbPath: args.get('db'),
    polyHandoffPath: args.get('poly-handoff'),
  });

  if (args.has('score')) {
    process.stdout.write(`${report.debtScore}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli().catch((err) => {
    console.error(`[core-opt-metrics] ERROR: ${err?.message || err}`);
    process.exit(1);
  });
}
