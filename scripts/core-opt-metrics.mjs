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

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);

const CORE_TARGET_DIRS = ['src/desk', 'src/engine.ts', 'src/engine', 'src/risk'];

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
const DEFAULT_HANDOFF_PATH = path.join(MAIN_REPO_ROOT, 'data', 'core-next-input.json');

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
  const stats = { path: linterPath, available: fs.existsSync(linterPath), lint24h: 0, L1: 0, L2: 0, L3: 0, L4: 0 };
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

  // Inspect current codebase mitigations in `cwd`
  const streamerSrc = readTextSafe(path.join(cwd, 'src/desk/paper-recorder/poly-realtime-streamer.ts'));
  const cliCmdSrc = readTextSafe(path.join(cwd, 'src/desk/cli/paper-recorder-commands.ts'));
  const tournamentSrc = readTextSafe(path.join(cwd, 'src/desk/paper-recorder/strategy-tournament.ts'));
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

  // 5. Dynamic Continuous Post-Mitigation Detector: any NEW severe loss closed AFTER latest desk code update
  const watchedCodePaths = [
    path.join(cwd, 'src/desk/paper-recorder/poly-realtime-streamer.ts'),
    path.join(cwd, 'src/desk/paper-recorder/strategy-tournament.ts'),
    path.join(cwd, 'src/desk/paper-recorder/poly-western-alpha.ts'),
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

  return {
    available: true,
    dbPath,
    postmortemScore,
    summary: {
      totalTrades: rows.length,
      openTrades: openRows.length,
      closedTrades: closedRows.length,
      realizedPnl,
      openMtmPnl,
      zeroTradeStreak,
      underwaterStrategies: strategies
        .filter((s) => Number(s.beta || 0) > Number(s.alpha || 0))
        .map((s) => `${s.name}(a=${s.alpha},b=${s.beta},kelly=${s.kelly_multiplier})`),
    },
    behavior: { linter, devilAb },
    findings,
    mitigatedIds,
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

async function readCoreHandoff(args, getReport) {
  const handoffPath = path.resolve(args.get('handoff-file') || DEFAULT_HANDOFF_PATH);
  if (fs.existsSync(handoffPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
      const report = typeof getReport === 'function' ? await getReport() : getReport;
      // Always elevate Tier-0 Trade Post-Mortem if live paper-trades.db has unmitigated findings!
      if (report?.postmortem?.findings?.length > 0 && !String(parsed.nextTier || '').startsWith('Tier 0')) {
        const topPm = report.postmortem.findings[0];
        return {
          ...parsed,
          afterScore: report.debtScore,
          nextTier: `Tier 0 (${topPm.id}: ${topPm.title})`,
          nextTargetFiles: topPm.targetFiles,
          firstSafeStep: `Invoke Skill('ak-debug') on ${topPm.id} (${topPm.targetFiles.join(', ')}) and add regression test in ${topPm.testFile}`,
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
  const topPm = report.postmortem?.findings?.[0] || null;
  const nextFiles = topPm
    ? topPm.targetFiles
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
    completedSummary: lastRow?.completedSummary || 'Synthesized from live trade post-mortem + core scan',
    nextTier: topPm
      ? `Tier 0 (${topPm.id}: ${topPm.title})`
      : report.debtScore === 0
        ? 'Tier 4 (edge-case hardening + unit tests)'
        : topRules[0]
          ? `${topRules[0]} (${report.byRule[topRules[0]]} warnings)`
          : 'Tier 3 (@typescript-eslint/no-explicit-any)',
    nextTargetFiles: nextFiles,
    avoidPatterns: [],
    firstSafeStep: topPm
      ? `Invoke Skill('ak-debug') on ${topPm.id} (${topPm.targetFiles.join(', ')}) and write replay test in ${topPm.testFile}`
      : nextFiles[0]
        ? `Inspect ${nextFiles[0]} and execute one atomic wave cleanly`
        : 'Pick 1 high-leverage execution/risk module for edge-case hardening',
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
  fs.writeFileSync(handoffPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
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

  const eslintDebtScore =
    eslintErrors * 1000 +
    eslintWarnings +
    (wiringExcluded ? 25 : 0) +
    (raasShimPresent ? 25 : 0) +
    (randomSettlementPresent ? 25 : 0);

  const debtScore = postmortem.postmortemScore + eslintDebtScore;

  return {
    cwd,
    measuredAt: new Date().toISOString(),
    filesScanned: results.length,
    debtScore,
    postmortemScore: postmortem.postmortemScore,
    eslintDebtScore,
    eslintErrors,
    eslintWarnings,
    wiringExcluded,
    raasShimPresent,
    randomSettlementPresent,
    postmortem,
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

  const topPm = publicReport.postmortem?.findings?.[0] || null;
  let chosen = [];
  if (topPm) {
    chosen = topPm.targetFiles.slice(0, 2);
  } else {
    const handoffTargets = Array.isArray(handoff.nextTargetFiles)
      ? handoff.nextTargetFiles.filter((f) => Array.isArray(messagesMap[f]) && messagesMap[f].length > 0)
      : [];
    chosen = handoffTargets.slice(0, 2);
    if (chosen.length === 0 && publicReport.topFiles.length > 0) {
      const first = publicReport.topFiles[0].file;
      const second = publicReport.topFiles.find(
        (f) => f.file !== first && path.dirname(f.file) === path.dirname(first),
      );
      chosen = second ? [first, second.file] : [first];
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
    metrics: {
      debtScore: publicReport.debtScore,
      postmortemScore: publicReport.postmortemScore,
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
    const lines = [
      '=== CORE-AUTO AGENTKIT WAVE PACKET ===',
      `PrevWave  : ${h.fromWave} (commit=${h.lastCommit}, score=${h.beforeScore}->${h.afterScore}, kept=${h.kept})`,
      `Summary   : ${h.completedSummary}`,
      `Baseline  : totalScore=${m.debtScore} (postmortemScore=${m.postmortemScore} + eslintDebtScore=${m.eslintDebtScore} | errors=${m.eslintErrors} | warnings=${m.eslintWarnings})`,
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
    } else {
      lines.push(
        `TopRules  : ${m.topRules.map(([r, c]) => `${r}:${c}`).join(', ') || 'none'}`,
        `TopFiles  : ${m.topFiles.map((f) => `${f.file}(${f.errors}E/${f.warnings}W)`).join(', ') || 'none'}`,
        `FirstStep : ${h.firstSafeStep}`,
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
