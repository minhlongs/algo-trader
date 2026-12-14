#!/usr/bin/env node
/**
 * poly-top-hud.mjs — Attachable Read-Only Solo High Quant Cockpit (0 external deps, 0 LLM tokens).
 *
 * Pure ANSI alternate-screen TUI for `poly-quant-daemon` (with legacy `hud-state.json` & `--compact`
 * fallback). Open or close anytime without interrupting the 24/7 headless daemon.
 * Hotkeys: [q]uit  [space]refresh  [f]ilter(EVENTS/QWEN/ALL)  [p]ause/resume  [r]esolve(SIGUSR1)
 */

import os from 'node:os';
import path from 'node:path';
import {
  cleanText,
  pollMetalTelemetryAsync,
  readCleanEpochSinceMs,
  readCockpitDbSnapshot,
  readDaemonState,
  readFirstLineQuiet,
  readJsonQuiet,
  readLicenseHudStatus,
  readTailEventLines,
  signalDaemonResolve,
  toggleDaemonPause,
} from './poly-hud-data.mjs';

const ANSI = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m',
};
const FILTERS = ['EVENTS', 'QWEN', 'ALL'];

const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
function fitWidth(str, width) {
  const plain = stripAnsi(str);
  if (plain.length <= width) return str + ' '.repeat(Math.max(0, width - plain.length));
  return `${plain.slice(0, Math.max(1, width - 1))}~`;
}

function fmtUsd(val, signed = false) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '$0.00';
  const sign = signed ? (n > 0 ? '+' : n < 0 ? '-' : '') : n < 0 ? '-' : '';
  const col = !signed ? '' : n > 0 ? ANSI.green : n < 0 ? ANSI.red : ANSI.dim;
  return `${col}${sign}$${Math.abs(n).toFixed(2)}${col ? ANSI.reset : ''}`;
}

function fmtTtl(expiresAt, nowMs) {
  const mins = Math.max(0, Math.round((Number(expiresAt || 0) - nowMs) / 60_000));
  return mins >= 60 ? `${(mins / 60).toFixed(1)}h` : `${mins}m`;
}

function formatTelemetryLine(telemetry, stateDir) {
  if (telemetry && (telemetry.kvHitPct !== null || telemetry.tokPerSec !== null)) {
    const parts = [];
    if (telemetry.kvHitPct !== null) parts.push(`KV ${telemetry.kvHitPct.toFixed(1)}%`);
    if (telemetry.activeSlots !== null && telemetry.maxSlots !== null) parts.push(`Slots ${telemetry.activeSlots}/${telemetry.maxSlots}`);
    if (telemetry.tokPerSec !== null && telemetry.tokPerSec > 0) parts.push(`${telemetry.tokPerSec.toFixed(1)} tok/s`);
    if (telemetry.reqs !== null) parts.push(`req ${telemetry.reqs}${telemetry.errs ? ` err ${telemetry.errs}` : ''}`);
    if (parts.length > 0) return parts.join(' | ');
  }
  if (telemetry?.fallbackText) return telemetry.fallbackText;
  return readFirstLineQuiet(path.join(stateDir || '', 'gw-hud.txt')) || 'KV --';
}

export function renderTopHudFrame({
  stateDir,
  repoRoot,
  dbPath,
  columns = 108,
  rows = 30,
  compact = false,
  filter = 'EVENTS',
  telemetry = null,
  statusMsg = '',
  nowMs = Date.now(),
} = {}) {
  const width = Math.max(64, Math.min(132, Number(columns) || 108));
  const inner = width - 4;
  const isCompact = compact || Number(rows) < 20;
  const topBar = `+${'='.repeat(width - 2)}+`;
  const midBar = `+${'-'.repeat(width - 2)}+`;
  const row = (txt) => `| ${fitWidth(txt, inner)} |`;

  const daemon = readDaemonState(stateDir, nowMs);
  const hudState = readJsonQuiet(path.join(stateDir || '', 'hud-state.json')) || {};
  const handoff = readJsonQuiet(path.join(repoRoot || '', 'data', 'poly-next-input.json')) || {};
  const posLimit = isCompact ? 3 : Math.max(3, Math.min(8, Number(rows) - 22));
  const cleanEpochSinceMs = readCleanEpochSinceMs(stateDir);
  const snap = readCockpitDbSnapshot(dbPath || path.join(repoRoot || '', 'data', 'paper-trades.db'), {
    posLimit,
    ambushLimit: isCompact ? 0 : 4,
    nowMs,
    cleanEpochSinceMs,
  });

  const equity = 1000 + snap.totalClosedPnl + (snap.dbOk ? snap.totalOpenMtm : Number(hudState.openMtm || 0));
  const liveMtm = snap.dbOk ? snap.totalOpenMtm : Number(hudState.openMtm || 0);
  const brierTxt = snap.activeBrier !== null ? `${snap.activeBrier.toFixed(3)}(n=${snap.activeResolvedN})` : 'n/a';
  const clvTxt = snap.avgClvBps !== null ? `${snap.avgClvBps >= 0 ? '+' : ''}${snap.avgClvBps}bp` : 'n/a';

  let headerLine;
  if (daemon.hasDaemon) {
    const stateTag = !daemon.alive
      ? `${ANSI.red}DEAD${ANSI.reset}`
      : daemon.paused
        ? `${ANSI.yellow}PAUSED${ANSI.reset}`
        : daemon.stale
          ? `${ANSI.red}STALE(${daemon.hbAgeSec}s)${ANSI.reset}`
          : `${ANSI.green}ALIVE${ANSI.reset}`;
    const hbTxt = daemon.hbAgeSec !== null ? ` hb ${daemon.hbAgeSec}s` : '';
    const slTxt = daemon.heartbeat?.disableMtmStopLoss ? 'MTM-SL:OFF' : 'MTM-SL:ON';
    const lic = readLicenseHudStatus();
    const licTag =
      lic.status === 'active'
        ? `${ANSI.green}LIC:${String(lic.tier || 'OK').toUpperCase()}${ANSI.reset}`
        : lic.status === 'grace'
          ? `${ANSI.yellow}LIC:GRACE(${lic.graceDaysLeft}d)${ANSI.reset}`
          : `${ANSI.red}LIC:CLOSE-ONLY${ANSI.reset}`;
    headerLine =
      `${ANSI.bold}POLYKIT DESK${ANSI.reset} | DAEMON: ${stateTag} (PID ${daemon.pid ?? '-'}${hbTxt}) | ` +
      `PAPER | MAKER | ${slTxt} | ${licTag}`;
  } else {
    const posture = cleanText(hudState.posture, 'CHINH_CHIEN').toUpperCase();
    const seq = Number(hudState.seq || handoff.sessionSeq || 0);
    headerLine = `${ANSI.bold}POLYKIT DESK${ANSI.reset} [${posture}] Seq #${seq} | ${cleanText(hudState.status, 'ACTIVE')}`;
  }

  const lines = [
    topBar,
    row(headerLine),
    midBar,
    row(
      `Eq ${ANSI.bold}${fmtUsd(equity)}${ANSI.reset} | Realized ${fmtUsd(snap.totalClosedPnl, true)} | ` +
        `MTM ${fmtUsd(liveMtm, true)} | Active ${snap.openCount}/20 | Ambush ${ANSI.cyan}${snap.restingAmbushCount}${ANSI.reset} | ` +
        `Brier ${brierTxt} | CLV ${clvTxt}`,
    ),
  ];

  if (daemon.hasDaemon && !isCompact) {
    const hb = daemon.heartbeat || {};
    const shBrier = snap.shadowBrier !== null ? snap.shadowBrier.toFixed(3) : 'n/a';
    lines.push(
      row(
        `Feed: ${hb.trackedMarkets ?? 0} mkts | WS ${hb.wsMessages ?? 0} | Binance ${hb.binanceTicks ?? 0} | ` +
          `QwenCal ${hb.qwenCalibrations ?? 0} | Shadow ${snap.shadowOpenCount} open (Brier ${shBrier}, n=${snap.shadowResolvedN})`,
      ),
    );
    if (snap.graduation) {
      const g = snap.graduation;
      const gBrier = g.brier !== null ? g.brier.toFixed(3) : 'n/a';
      const gBss = g.brierSkillScore !== null ? `${g.brierSkillScore >= 0 ? '+' : ''}${g.brierSkillScore.toFixed(3)}` : 'n/a';
      const gClv = g.avgClvBps !== null ? `${g.avgClvBps >= 0 ? '+' : ''}${g.avgClvBps}bp` : 'n/a';
      const gateTag = g.passed ? `${ANSI.green}7/7 GRADUATED${ANSI.reset}` : `${ANSI.yellow}${g.passedCount}/7 PAPER-LOCKED${ANSI.reset}`;
      lines.push(
        row(
          `EPOCH: N=${g.resolvedN}/50 | Arms ${g.distinctAnchorArms}/2 | BS ${gBrier} | BSS ${gBss} | CLV ${gClv} | ` +
            `ROI ${g.roiPct >= 0 ? '+' : ''}${g.roiPct.toFixed(1)}% | DD ${g.maxDrawdownPct.toFixed(1)}% | ${gateTag}`,
        ),
      );
    }
  }

  lines.push(midBar);
  lines.push(row(`${ANSI.dim}ACTIVE POSITIONS                 SIDE   SIZE   ENTRY    MARK      MTM     CLV   ARM${ANSI.reset}`));
  if (snap.positions.length === 0) {
    lines.push(row(`${ANSI.dim}(no active open positions in paper-trades.db)${ANSI.reset}`));
  } else {
    for (let i = 0; i < snap.positions.length; i += 1) {
      const p = snap.positions[i];
      const lbl = cleanText(p.theme || p.strategy || p.market_id || p.id, 'pos').slice(0, 26).padEnd(26, ' ');
      const side = cleanText(p.side, 'YES').toUpperCase().padEnd(4, ' ');
      const sz = `$${Number(p.size_usd || 0).toFixed(0)}`.padStart(5, ' ');
      const ep = Number(p.entry_price || 0).toFixed(3).padStart(6, ' ');
      const mk = Number(p.mtm_price ?? p.entry_price ?? 0).toFixed(3).padStart(6, ' ');
      const clv = p.clv_bps !== null && p.clv_bps !== undefined ? `${Number(p.clv_bps) >= 0 ? '+' : ''}${Math.round(Number(p.clv_bps))}bp`.padStart(6, ' ') : '   n/a';
      const arm = cleanText(p.strategy, '-').slice(0, 18);
      lines.push(row(`${i + 1}. ${lbl}  ${side}  ${sz}  ${ep}  ${mk}  ${fmtUsd(p.mtm_pnl, true)}  ${clv}  ${arm}`));
    }
  }

  if (!isCompact) {
    lines.push(midBar);
    lines.push(row(`${ANSI.dim}RESTING MAKER AMBUSHES (0% fee)  SIDE   SIZE   LIMIT   EST_P    EDGE   ARM               TTL${ANSI.reset}`));
    if (snap.ambushes.length === 0) {
      lines.push(row(`${ANSI.dim}(no resting 0%-fee Maker ambushes)${ANSI.reset}`));
    } else {
      for (let i = 0; i < snap.ambushes.length; i += 1) {
        const a = snap.ambushes[i];
        const q = cleanText(a.question, a.id).slice(0, 26).padEnd(26, ' ');
        const side = cleanText(a.side, 'YES').toUpperCase().padEnd(4, ' ');
        const sz = `$${Number(a.size_usd || 0).toFixed(0)}`.padStart(5, ' ');
        const lim = Number(a.limit_price || 0).toFixed(3).padStart(6, ' ');
        const pWin = side.trim() === 'YES' ? Number(a.est_prob_yes || 0) : 1 - Number(a.est_prob_yes || 0);
        const edgePct = (pWin - Number(a.limit_price || 0)) * 100;
        const edge = `${edgePct >= 0 ? '+' : ''}${edgePct.toFixed(1)}%`.padStart(6, ' ');
        const arm = cleanText(a.strategy_arm, '-').slice(0, 16).padEnd(16, ' ');
        lines.push(row(`${i + 1}. ${q}  ${side}  ${sz}  ${lim}  ${pWin.toFixed(3).padStart(6, ' ')}  ${edge}  ${arm}  ${fmtTtl(a.expires_at, nowMs)}`));
      }
    }

    lines.push(midBar);
    lines.push(row(`${ANSI.dim}LIVE EVENT TAPE [filter: ${filter}]${ANSI.reset}`));
    const events = readTailEventLines(path.join(stateDir || '', 'quant-daemon.log'), filter, 4);
    if (events.length === 0) {
      lines.push(row(`${ANSI.dim}(no matching daemon events yet in quant-daemon.log)${ANSI.reset}`));
    } else {
      for (const ev of events) lines.push(row(ev.slice(0, inner)));
    }
  }

  const metalLine = formatTelemetryLine(telemetry, stateDir);
  const note = statusMsg ? ` | ${ANSI.yellow}${statusMsg}${ANSI.reset}` : '';
  lines.push(midBar);
  lines.push(
    row(
      `${ANSI.cyan}METAL:${ANSI.reset} ${metalLine}${note} | ` +
        `${ANSI.dim}[q]uit [space]ref [f]ilter [p]ause [r]esolve${ANSI.reset}`,
    ),
  );
  lines.push(topBar);
  return `${lines.join('\n')}\n`;
}

function defaultStateDir() {
  return path.resolve(
    process.env.POLYKIT_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'polykit-metal', 'state'),
  );
}

export async function runTopHudCli(argv = process.argv.slice(2)) {
  const once = argv.includes('--once');
  const compact = argv.includes('--compact');
  const getArg = (flag, fb = '') => {
    const i = argv.lastIndexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fb;
  };
  const repoRoot = getArg('--repo', process.env.POLYKIT_REPO_ROOT || path.resolve(import.meta.dirname, '..', '..', '..'));
  const stateDir = getArg('--state-dir', defaultStateDir());
  const dataHome = path.resolve(process.env.POLYKIT_DATA_HOME || path.dirname(stateDir));
  const dbPath = getArg('--db', process.env.PAPER_TRADES_DB || path.join(repoRoot, 'data', 'paper-trades.db'));

  if (once) {
    const telemetry = await pollMetalTelemetryAsync({ stateDir, dataHome });
    process.stdout.write(
      renderTopHudFrame({
        stateDir, repoRoot, dbPath, compact, telemetry,
        columns: process.stdout.columns || 108,
        rows: process.stdout.rows || 30,
      }),
    );
    return;
  }

  let restored = false;
  let timer = null;
  let filterIdx = 0;
  let telemetry = null;
  let statusMsg = '';
  const cleanup = () => {
    if (timer) { clearInterval(timer); timer = null; }
    if (process.stdin.isTTY && process.stdin.isRaw) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    }
    if (!restored) { restored = true; process.stdout.write('\x1b[?25h\x1b[?1049l'); }
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { cleanup(); process.exit(0); });
  }
  process.on('exit', cleanup);
  process.stdout.write('\x1b[?1049h\x1b[?25l');

  const draw = () => {
    const frame = renderTopHudFrame({
      stateDir, repoRoot, dbPath, compact, telemetry, statusMsg,
      filter: FILTERS[filterIdx],
      columns: process.stdout.columns || 108,
      rows: process.stdout.rows || 30,
    });
    process.stdout.write(`\x1b[H\x1b[2J${frame}`);
  };
  const refreshAsync = async () => {
    telemetry = await pollMetalTelemetryAsync({ stateDir, dataHome });
    draw();
  };

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', (chunk) => {
      const key = chunk.toString('utf8');
      if (key === 'q' || key === 'Q' || key === '\x03') { cleanup(); process.exit(0); }
      if (key === ' ') { statusMsg = 'refreshed'; void refreshAsync(); }
      if (key === 'f' || key === 'F') { filterIdx = (filterIdx + 1) % FILTERS.length; statusMsg = `filter=${FILTERS[filterIdx]}`; draw(); }
      if (key === 'p' || key === 'P') {
        const res = toggleDaemonPause(stateDir);
        statusMsg = res.paused ? 'DAEMON PAUSED' : 'DAEMON RESUMED';
        draw();
      }
      if (key === 'r' || key === 'R') {
        const res = signalDaemonResolve(stateDir);
        statusMsg = res.signaled ? `SIGUSR1 -> PID ${res.pid}` : 'daemon not running';
        draw();
      }
    });
  }

  draw();
  void refreshAsync();
  process.stdout.on('resize', draw);
  timer = setInterval(() => { statusMsg = ''; void refreshAsync(); }, 2_000);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  void runTopHudCli();
}
