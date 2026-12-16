/**
 * qk-tui.mjs — Interactive Alternate-Screen TUI Runner for `qk canvas` / `qk tui`.
 *
 * Zero external dependencies, flicker-free single-write rendering, non-blocking async
 * SOP execution via `spawn`, guaranteed TTY restoration on exit, and `--once` snapshot mode.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadCanvasState } from './qk-tui-data.mjs';
import { loadCashClawDetail, loadHyperForestDetail, loadPolyKitDetail } from './qk-tui-kit-data.mjs';
import { getKitSopPlaybooks, renderKitCanvas } from './qk-tui-kit-cashclaw.mjs';
import { renderHighQuantCanvas } from './qk-tui-quant-kits.mjs';
import { renderWarRoomCanvas } from './qk-tui-war-room.mjs';
import { normalizeLang } from './qk-tui-glossary.mjs';
import { createLiveTracker } from './qk-tui-live.mjs';
import {
  renderCardDetail,
  renderGlossaryOverlay,
  renderMainCanvas,
  renderSopDrawer,
} from './qk-tui-render.mjs';
import {
  appendSopAudit,
  runQkSubcommandAsync,
  validateTwoStepConfirm,
} from './qk-tui-sops.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_QK_PATH = path.join(__dirname, 'qk.mjs');

function summarizeSopResult(stepId, res) {
  const p = res.parsed;
  const cleanErr = String(p?.reason || res.stderr || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!res.ok) return `FAIL (exit=${res.exitCode}) ${cleanErr}`.trim();
  if (stepId === 'doctor' && p) return `OK | license=${p.license?.status} :8090=${p.metal8090} :8091=${p.qosGateway8091}`;
  if (stepId === 'secrets' && p) return `OK | checked=${p.checked} files (all 0600)`;
  if (stepId === 'fleet-sync' && p) return `OK | nodes=${p.sync?.nodes?.length ?? 0} events=${p.eventsCount ?? 0} P0=${p.fastTrackBugsP0 ?? 0}`;
  if (stepId === 'backup-now' && p) return `OK | backedUp=${p.backedUp?.length ?? 0} failed=${p.failed?.length ?? 0}`;
  if (stepId === 'kill-all' && p) return `HALTED | flag=${p.flagPath} remote=${p.remote?.ok ?? 'local'}`;
  if (stepId === 'revive-all' && p) return `REVIVED | cleared=${p.clearedSideEffects?.length ?? 0} remote=${p.remote?.ok ?? 'local'}`;
  return 'OK';
}

const VALID_KITS = new Set(['admin', 'poly', 'hyperforest', 'cashclaw']);
const LANG_CYCLE = ['bi', 'vi', 'en'];
export const QK_TUI_RELOAD_EXIT_CODE = 75;

export async function runSupervisedReloadLoop({
  qkScriptPath = DEFAULT_QK_PATH,
  argv = process.argv,
  env = process.env,
  initialRestorePayload = '',
  spawnImpl = spawn,
  resolveCmdImpl = resolveReloadCommand,
} = {}) {
  const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-tui-restore-'));
  const restoreFile = path.join(restoreDir, 'restore.json');
  let payload = initialRestorePayload;
  try {
    while (true) {
      const { cmd, args } = resolveCmdImpl({ qkScriptPath, argv, env });
      const exitCode = await new Promise((resolveExit) => {
        const child = spawnImpl(cmd, args, {
          stdio: 'inherit',
          env: {
            ...env,
            QK_TUI_SUPERVISED: '1',
            QK_TUI_RESTORE_JSON: payload,
            QK_TUI_RESTORE_FILE: restoreFile,
          },
        });
        child.on('exit', (code) => resolveExit(code ?? 0));
        child.on('error', () => resolveExit(1));
      });
      if (exitCode !== QK_TUI_RELOAD_EXIT_CODE) return exitCode;
      try {
        if (fs.existsSync(restoreFile)) {
          payload = fs.readFileSync(restoreFile, 'utf8');
          fs.unlinkSync(restoreFile);
        }
      } catch { /* keep previous payload */ }
    }
  } finally {
    try { fs.rmSync(restoreDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
const VIEW_MODES = ['non-quant', 'quant', 'war-room'];
const VALID_ORDER_FILTERS = new Set(['all', 'open', 'closed']);
const VALID_TAPE_FILTERS = new Set(['exc', 'all']);

export function computeTuiBuildFingerprint({ qkScriptPath = DEFAULT_QK_PATH, env = process.env } = {}) {
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const currentLink = path.join(stateDir, 'current');
  let currentReal = '';
  try {
    if (fs.existsSync(currentLink)) currentReal = fs.realpathSync(currentLink);
  } catch { /* ignore */ }
  let maxMtime = 0;
  try {
    const dir = path.dirname(qkScriptPath);
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.mjs')) continue;
        try {
          const mt = fs.statSync(path.join(dir, name)).mtimeMs;
          if (mt > maxMtime) maxMtime = mt;
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return `${currentReal}|${Math.floor(maxMtime)}`;
}

export function resolveReloadCommand({ qkScriptPath = DEFAULT_QK_PATH, argv = process.argv, env = process.env } = {}) {
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const localWrapper = path.join(home, '.local', 'bin', 'qk');
  const otaCurrentQk = path.join(stateDir, 'current', 'scripts', 'quantkit', 'qk.mjs');
  const cliArgs = argv.slice(2);
  if (env.QK_DEV === '1' && fs.existsSync(qkScriptPath)) {
    return { cmd: process.execPath, args: ['--no-warnings', qkScriptPath, ...cliArgs] };
  }
  if (fs.existsSync(otaCurrentQk)) {
    return { cmd: process.execPath, args: ['--no-warnings', otaCurrentQk, ...cliArgs] };
  }
  if (fs.existsSync(localWrapper)) {
    try {
      const real = fs.realpathSync(localWrapper);
      if (!real.includes('/Cellar/') && !real.startsWith('/opt/homebrew/')) {
        return { cmd: localWrapper, args: cliArgs };
      }
    } catch { /* ignore */ }
  }
  return { cmd: process.execPath, args: ['--no-warnings', qkScriptPath, ...cliArgs] };
}

export function parseRestoredTuiState(env = process.env) {
  const raw = env?.QK_TUI_RESTORE_JSON;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      activeKit: VALID_KITS.has(parsed.activeKit) ? parsed.activeKit : null,
      activeViewMode: VIEW_MODES.includes(parsed.activeViewMode) ? parsed.activeViewMode : null,
      activeLang: LANG_CYCLE.includes(parsed.activeLang) ? parsed.activeLang : null,
      orderFilter: VALID_ORDER_FILTERS.has(parsed.orderFilter) ? parsed.orderFilter : null,
      tapeFilter: VALID_TAPE_FILTERS.has(parsed.tapeFilter) ? parsed.tapeFilter : null,
      zoomZone: Number.isInteger(parsed.zoomZone) && parsed.zoomZone >= 0 && parsed.zoomZone <= 3 ? parsed.zoomZone : null,
      selectedUnitIdx: Number.isInteger(parsed.selectedUnitIdx) && parsed.selectedUnitIdx >= 0 ? parsed.selectedUnitIdx : null,
      studyOpen: typeof parsed.studyOpen === 'boolean' ? parsed.studyOpen : null,
    };
  } catch {
    return null;
  }
}

function resolveInitialKit(initialKit, entitledKits) {
  if (initialKit && VALID_KITS.has(initialKit) && initialKit !== 'admin') return initialKit;
  if (initialKit === 'admin') return 'admin';
  // Solo 1-kit RaaS customer with no explicit --kit opens directly into their kit
  if (Array.isArray(entitledKits) && entitledKits.length === 1) return entitledKits[0];
  return 'admin';
}

export async function runQuantKitCanvas({
  repoRoot,
  qkScriptPath = DEFAULT_QK_PATH,
  once = false,
  compact = false,
  lang = 'bi',
  viewMode = 'non-quant',
  initialSop = null,
  initialKit = null,
  cols,
  rows,
  env = process.env,
} = {}) {
  let activeLang = normalizeLang(lang);
  let activeViewMode = VIEW_MODES.includes(viewMode) ? viewMode : 'non-quant';
  const getCols = () => Number(cols) || process.stdout.columns || 120;
  const getRows = () => (rows !== undefined && rows !== null && rows !== '' && Number.isFinite(Number(rows)) ? Math.floor(Number(rows)) : process.stdout.isTTY ? process.stdout.rows || 36 : undefined);
  const tracker = createLiveTracker();

  const buildLiveBundle = (curLang) => {
    const state = loadCanvasState({ repoRoot, env, lang: curLang });
    const opts = { repoRoot, env, nowMs: state.nowMs, lang: curLang };
    const polyDetail = loadPolyKitDetail(state, opts);
    const hfDetail = loadHyperForestDetail(state, opts);
    const ccDetail = loadCashClawDetail(state, opts);
    const live = tracker.sample({ polyDetail, hfDetail, ccDetail, nowMs: state.nowMs });
    return { state, liveCtx: { polyDetail, hfDetail, ccDetail, live } };
  };

  if (once || !process.stdin.isTTY || !process.stdout.isTTY) {
    const { state, liveCtx } = buildLiveBundle(activeLang);
    const startKit = resolveInitialKit(initialKit, state.entitledKits);
    let frame = '';
    if (initialSop) {
      frame = renderSopDrawer(state, { sopId: initialSop, kit: startKit, cols: getCols(), lang: activeLang });
    } else if (activeViewMode === 'war-room' && startKit === 'admin') {
      frame = renderWarRoomCanvas(state, { cols: getCols(), rows: getRows(), compact, lang: activeLang, liveCtx, env });
    } else if (activeViewMode === 'quant' || activeViewMode === 'war-room') {
      const detail = startKit === 'poly' ? liveCtx.polyDetail : startKit === 'hyperforest' ? liveCtx.hfDetail : startKit === 'cashclaw' ? liveCtx.ccDetail : null;
      frame = renderHighQuantCanvas(startKit, state, detail, { cols: getCols(), rows: getRows(), compact, lang: activeLang, liveCtx, env });
    } else if (startKit !== 'admin') {
      const detail = startKit === 'poly' ? liveCtx.polyDetail : startKit === 'hyperforest' ? liveCtx.hfDetail : liveCtx.ccDetail;
      frame = renderKitCanvas(startKit, state, detail, { cols: getCols(), rows: getRows(), compact, lang: activeLang, liveCtx });
    } else {
      frame = renderMainCanvas(state, { cols: getCols(), rows: getRows(), compact, lang: activeLang, liveCtx });
    }
    process.stdout.write(`${frame}\n`);
    return 0;
  }

  const restored = parseRestoredTuiState(env);
  if (restored?.activeLang) activeLang = restored.activeLang;
  if (restored?.activeViewMode) activeViewMode = restored.activeViewMode;
  const initState = loadCanvasState({ repoRoot, env, lang: activeLang });
  let activeKit = restored?.activeKit || resolveInitialKit(initialKit, initState.entitledKits);
  let view = initialSop ? 'sop' : 'main'; // main | sop | detail | glossary
  let activeSopId = initialSop || 1;
  let selectedStep = 0;
  let selectedCard = 0;
  let selectedUnitIdx = restored?.selectedUnitIdx ?? 0;
  let activeUnitCount = Math.max(1, initState.kitManifests?.length || 3);
  let studyOpen = restored?.studyOpen ?? false;
  let tapeFilter = restored?.tapeFilter || 'exc'; // exc | all
  let orderFilter = restored?.orderFilter || 'all'; // all | open | closed
  let zoomZone = restored?.zoomZone ?? 0; // 0=all, 1=zone1, 2=zone2, 3=zone3
  let busyText = '';
  let confirmState = null; // { sopId, step, expectedWord, typed }
  const stepResults = {};
  let cleanedUp = false;
  let activeRun = false;
  let activeChild = null;
  let timer = null;
  let reloadHandler = null;

  const bootFingerprint = computeTuiBuildFingerprint({ qkScriptPath, env });
  let lastMtimeCheckMs = Date.now();
  let updateAvailable = false;

  const draw = () => {
    if (cleanedUp) return;
    const nowDrawMs = Date.now();
    if (nowDrawMs - lastMtimeCheckMs >= 5_000) {
      lastMtimeCheckMs = nowDrawMs;
      if (computeTuiBuildFingerprint({ qkScriptPath, env }) !== bootFingerprint) {
        updateAvailable = true;
      }
    }
    if (updateAvailable && !confirmState && !activeRun && view === 'main' && typeof reloadHandler === 'function') {
      reloadHandler();
      return;
    }
    const effectiveBusyText = busyText || (updateAvailable ? '[AUTO-RELOAD PENDING...]' : '');
    const { state, liveCtx } = buildLiveBundle(activeLang);
    activeUnitCount = Math.max(1, state.kitManifests?.length || 3);
    let frame = '';
    if (view === 'glossary') {
      frame = renderGlossaryOverlay({ cols: getCols(), lang: activeLang });
    } else if (view === 'detail') {
      frame = renderCardDetail(state, { cardIndex: selectedCard, cols: getCols(), lang: activeLang });
    } else if (view === 'sop') {
      frame = renderSopDrawer(state, {
        sopId: activeSopId,
        kit: activeKit,
        selectedStep,
        stepResults,
        confirmState,
        cols: getCols(),
        lang: activeLang,
        busyText,
      });
    } else if (activeViewMode === 'war-room' && activeKit === 'admin') {
      frame = renderWarRoomCanvas(state, {
        cols: getCols(),
        rows: getRows(),
        compact,
        lang: activeLang,
        busyText: effectiveBusyText,
        liveCtx,
        env,
        selectedUnitIdx,
        studyOpen,
      });
    } else if (activeViewMode === 'quant' || activeViewMode === 'war-room') {
      const detail = activeKit === 'poly' ? liveCtx.polyDetail : activeKit === 'hyperforest' ? liveCtx.hfDetail : activeKit === 'cashclaw' ? liveCtx.ccDetail : null;
      frame = renderHighQuantCanvas(activeKit, state, detail, {
        cols: getCols(),
        rows: getRows(),
        compact,
        lang: activeLang,
        busyText: effectiveBusyText,
        liveCtx,
        env,
        tapeFilter,
        orderFilter,
        zoomZone,
      });
    } else if (activeKit !== 'admin') {
      const detail = activeKit === 'poly' ? liveCtx.polyDetail : activeKit === 'hyperforest' ? liveCtx.hfDetail : liveCtx.ccDetail;
      frame = renderKitCanvas(activeKit, state, detail, {
        cols: getCols(),
        rows: getRows(),
        compact,
        lang: activeLang,
        busyText,
        liveCtx,
      });
    } else {
      frame = renderMainCanvas(state, {
        cols: getCols(),
        rows: getRows(),
        compact,
        lang: activeLang,
        selectedCard,
        busyText: effectiveBusyText,
        liveCtx,
      });
    }
    const cleared = frame
      .split('\n')
      .map((l) => `${l}\x1b[K`)
      .join('\n');
    // DEC 2026 Synchronized Output eliminates macOS terminal tearing/flicker at 1Hz
    process.stdout.write(`\x1b[?2026h\x1b[H${cleared}\x1b[J\x1b[?2026l`);
  };

  const runSingleStep = async (sopId, step) => {
    if (cleanedUp) return;
    busyText = activeLang === 'en' ? `Running ${step.id}...` : `Đang chạy ${step.id}...`;
    draw();
    const res = await runQkSubcommandAsync(qkScriptPath, step.qkArgs, {
      env,
      onSpawn: (child) => {
        activeChild = child;
      },
    });
    activeChild = null;
    if (cleanedUp) return;
    const summary = summarizeSopResult(step.id, res);
    stepResults[step.id] = { ok: res.ok, summary };
    appendSopAudit({ sopId, action: step.id, ok: res.ok, summary, env });
    busyText = '';
    draw();
  };

  const executeStep = async (sopId, step) => {
    if (activeRun || cleanedUp) return;
    activeRun = true;
    try {
      await runSingleStep(sopId, step);
    } finally {
      activeRun = false;
      busyText = '';
      if (!cleanedUp) draw();
    }
  };

  const executeAutoSteps = async (sop) => {
    if (activeRun || cleanedUp) return;
    activeRun = true;
    try {
      for (const step of sop.steps) {
        if (cleanedUp) break;
        if (step.safeAuto && !step.confirmWord) {
          await runSingleStep(sop.id, step);
        }
      }
    } finally {
      activeRun = false;
      busyText = '';
      if (!cleanedUp) draw();
    }
  };

  return await new Promise((resolve) => {
    const cleanup = (code = 0) => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (timer) clearInterval(timer);
      if (activeChild) {
        try { activeChild.kill('SIGTERM'); } catch { /* ignore */ }
        activeChild = null;
      }
      process.stdin.off('data', onData);
      process.stdout.off('resize', draw);
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      process.stdin.pause();
      process.stdout.write('\x1b[?2026l\x1b[?25h\x1b[?1049l');
      resolve(code);
    };
    const onSig = () => cleanup(0);
    const triggerInPlaceReload = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (timer) clearInterval(timer);
      if (activeChild) {
        try { activeChild.kill('SIGTERM'); } catch { /* ignore */ }
        activeChild = null;
      }
      process.stdin.off('data', onData);
      process.stdout.off('resize', draw);
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      process.stdin.pause();
      process.stdout.write('\x1b[?2026l\x1b[?25h\x1b[?1049l');
      const restorePayload = JSON.stringify({
        activeKit,
        activeViewMode,
        activeLang,
        orderFilter,
        tapeFilter,
        zoomZone,
        selectedUnitIdx,
        studyOpen,
      });
      if (env.QK_TUI_SUPERVISED === '1') {
        if (env.QK_TUI_RESTORE_FILE) {
          try { fs.writeFileSync(env.QK_TUI_RESTORE_FILE, restorePayload, { mode: 0o600, flag: 'wx' }); } catch { /* ignore */ }
        }
        resolve(QK_TUI_RELOAD_EXIT_CODE);
        return;
      }
      runSupervisedReloadLoop({
        qkScriptPath,
        argv: process.argv,
        env,
        initialRestorePayload: restorePayload,
      }).then((code) => resolve(code), () => resolve(1));
    };
    reloadHandler = triggerInPlaceReload;

    const onData = (buf) => {
      const ch = buf.toString('utf8');
      if (ch === '\x03') return cleanup(0); // Ctrl+C

      if (confirmState) {
        if (ch === '\x1b') {
          confirmState = null;
          draw();
          return;
        }
        if (ch === '\r' || ch === '\n') {
          const pending = confirmState;
          confirmState = null;
          if (validateTwoStepConfirm(pending.expectedWord, pending.typed)) {
            void executeStep(pending.sopId, pending.step);
          } else {
            stepResults[pending.step.id] = {
              ok: false,
              summary: activeLang === 'en' ? 'Cancelled (confirmation mismatch)' : 'Đã hủy (gõ sai từ xác nhận)',
            };
            draw();
          }
          return;
        }
        if (ch === '\x7f' || ch === '\b') {
          confirmState.typed = confirmState.typed.slice(0, -1);
          draw();
          return;
        }
        if (/^[a-zA-Z0-9_-]$/.test(ch) && confirmState.typed.length < 16) {
          confirmState.typed += ch;
          draw();
        }
        return;
      }

      if (ch === 'q' || ch === 'Q') return cleanup(0);
      if (ch === 'R') {
        triggerInPlaceReload();
        return;
      }
      if (ch === 'l' || ch === 'L') {
        activeLang = LANG_CYCLE[(LANG_CYCLE.indexOf(activeLang) + 1) % LANG_CYCLE.length];
        draw();
        return;
      }
      if (ch === 'v' || ch === 'V') {
        activeViewMode = VIEW_MODES[(VIEW_MODES.indexOf(activeViewMode) + 1) % VIEW_MODES.length];
        if (view === 'detail') view = 'main';
        draw();
        return;
      }
      if (ch === 'i' || ch === 'I') {
        if (activeViewMode === 'war-room') {
          studyOpen = !studyOpen;
          draw();
          return;
        }
      }
      if (ch === 'e' || ch === 'E') {
        tapeFilter = tapeFilter === 'exc' ? 'all' : 'exc';
        draw();
        return;
      }
      if (ch === 'o' || ch === 'O') {
        const ORDER_FILTERS = ['all', 'open', 'closed'];
        orderFilter = ORDER_FILTERS[(ORDER_FILTERS.indexOf(orderFilter) + 1) % ORDER_FILTERS.length];
        draw();
        return;
      }
      if (ch === 'z' || ch === 'Z') {
        zoomZone = (zoomZone + 1) % 4;
        draw();
        return;
      }
      if (ch === '0') { activeKit = 'admin'; view = 'main'; zoomZone = 0; draw(); return; }
      if (ch === 'p' || ch === 'P') { activeKit = 'poly'; view = 'main'; zoomZone = 0; draw(); return; }
      if (ch === 'h' || ch === 'H') { activeKit = 'hyperforest'; view = 'main'; zoomZone = 0; draw(); return; }
      if (ch === 'c' || ch === 'C') { activeKit = 'cashclaw'; view = 'main'; zoomZone = 0; draw(); return; }
      if (ch === '?') {
        view = view === 'glossary' ? 'main' : 'glossary';
        draw();
        return;
      }
      if (ch === '\x1b') {
        view = 'main';
        zoomZone = 0;
        draw();
        return;
      }
      if (ch === ' ') {
        draw();
        return;
      }
      if (ch >= '1' && ch <= '5') {
        activeSopId = Number(ch);
        selectedStep = 0;
        view = 'sop';
        draw();
        return;
      }
      if (view === 'main') {
        if (ch === '\t' && activeViewMode === 'war-room' && activeKit === 'admin') {
          selectedUnitIdx = (selectedUnitIdx + 1) % activeUnitCount;
          draw();
        } else if (ch === '\t' && activeKit === 'admin' && activeViewMode === 'non-quant') {
          selectedCard = (selectedCard + 1) % 4;
          draw();
        } else if ((ch === '\r' || ch === '\n') && activeKit === 'admin' && activeViewMode === 'non-quant') {
          if (selectedCard === 0) activeKit = 'poly';
          else if (selectedCard === 1) activeKit = 'hyperforest';
          else if (selectedCard === 2) activeKit = 'cashclaw';
          else view = 'detail';
          draw();
        } else if (ch === 's' || ch === 'S') {
          void executeStep(1, { id: 'fleet-sync', qkArgs: ['fleet', 'sync', '--json'] });
        } else if (ch === 'd' || ch === 'D') {
          void executeStep(1, { id: 'doctor', qkArgs: ['doctor', '--json'] });
        }
        return;
      }
      if (view === 'sop') {
        const state = loadCanvasState({ repoRoot, env, lang: activeLang });
        const sop = getKitSopPlaybooks(activeKit, state, activeLang).find((p) => p.id === activeSopId);
        if (!sop) return;
        if (ch === '\x1b[A' || ch === 'k') {
          selectedStep = (selectedStep - 1 + sop.steps.length) % sop.steps.length;
          draw();
        } else if (ch === '\x1b[B' || ch === 'j') {
          selectedStep = (selectedStep + 1) % sop.steps.length;
          draw();
        } else if (ch === '\r' || ch === '\n') {
          const step = sop.steps[selectedStep];
          if (!step) return;
          if (step.confirmWord) {
            confirmState = { sopId: sop.id, step, expectedWord: step.confirmWord, typed: '' };
            draw();
          } else {
            void executeStep(sop.id, step);
          }
        } else if (ch === 'a' || ch === 'A') {
          void executeAutoSteps(sop);
        }
      }
    };

    process.stdout.write('\x1b[?1049h\x1b[?25l');
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
    process.stdout.on('resize', draw);
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    draw();
    timer = setInterval(draw, 1000);
    timer.unref?.();
  });
}
