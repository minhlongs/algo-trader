/**
 * qk-tui.mjs — Interactive Alternate-Screen TUI Runner for `qk canvas` / `qk tui`.
 *
 * Zero external dependencies, flicker-free single-write rendering, non-blocking async
 * SOP execution via `spawn`, guaranteed TTY restoration on exit, and `--once` snapshot mode.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCanvasState } from './qk-tui-data.mjs';
import { loadKitCanvasDetail } from './qk-tui-kit-data.mjs';
import { getKitSopPlaybooks, renderKitCanvas } from './qk-tui-kit-cashclaw.mjs';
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

export async function runQuantKitCanvas({
  repoRoot,
  qkScriptPath = DEFAULT_QK_PATH,
  once = false,
  compact = false,
  lang = 'vi',
  initialSop = null,
  initialKit = 'admin',
  cols,
  env = process.env,
} = {}) {
  const normLang = lang === 'en' ? 'en' : 'vi';
  const startKit = VALID_KITS.has(initialKit) ? initialKit : 'admin';
  const getCols = () => Number(cols) || process.stdout.columns || 120;

  if (once || !process.stdin.isTTY || !process.stdout.isTTY) {
    const state = loadCanvasState({ repoRoot, env, lang: normLang });
    let frame = '';
    if (initialSop) {
      frame = renderSopDrawer(state, { sopId: initialSop, kit: startKit, cols: getCols(), lang: normLang });
    } else if (startKit !== 'admin') {
      const detail = loadKitCanvasDetail(startKit, state, { repoRoot, env, nowMs: state.nowMs, lang: normLang });
      frame = renderKitCanvas(startKit, state, detail, { cols: getCols(), compact, lang: normLang });
    } else {
      frame = renderMainCanvas(state, { cols: getCols(), compact, lang: normLang });
    }
    process.stdout.write(`${frame}\n`);
    return 0;
  }

  let activeKit = startKit;
  let view = initialSop ? 'sop' : 'main'; // main | sop | detail | glossary
  let activeSopId = initialSop || 1;
  let selectedStep = 0;
  let selectedCard = 0;
  let busyText = '';
  let confirmState = null; // { sopId, step, expectedWord, typed }
  const stepResults = {};
  let cleanedUp = false;
  let activeRun = false;
  let activeChild = null;
  let timer = null;

  const draw = () => {
    if (cleanedUp) return;
    const state = loadCanvasState({ repoRoot, env, lang: normLang });
    let frame = '';
    if (view === 'glossary') {
      frame = renderGlossaryOverlay({ cols: getCols(), lang: normLang });
    } else if (view === 'detail') {
      frame = renderCardDetail(state, { cardIndex: selectedCard, cols: getCols(), lang: normLang });
    } else if (view === 'sop') {
      frame = renderSopDrawer(state, {
        sopId: activeSopId,
        kit: activeKit,
        selectedStep,
        stepResults,
        confirmState,
        cols: getCols(),
        lang: normLang,
        busyText,
      });
    } else if (activeKit !== 'admin') {
      const detail = loadKitCanvasDetail(activeKit, state, { repoRoot, env, nowMs: state.nowMs, lang: normLang });
      frame = renderKitCanvas(activeKit, state, detail, {
        cols: getCols(),
        compact,
        lang: normLang,
        busyText,
      });
    } else {
      frame = renderMainCanvas(state, {
        cols: getCols(),
        compact,
        lang: normLang,
        selectedCard,
        busyText,
      });
    }
    const cleared = frame
      .split('\n')
      .map((l) => `${l}\x1b[K`)
      .join('\n');
    process.stdout.write(`\x1b[H${cleared}\x1b[J`);
  };

  const runSingleStep = async (sopId, step) => {
    if (cleanedUp) return;
    busyText = normLang === 'en' ? `Running ${step.id}...` : `Dang chay ${step.id}...`;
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
      process.stdout.write('\x1b[?25h\x1b[?1049l');
      resolve(code);
    };
    const onSig = () => cleanup(0);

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
              summary: normLang === 'en' ? 'Cancelled (confirmation mismatch)' : 'Da huy (go sai tu xac nhan)',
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
      if (ch === '0') { activeKit = 'admin'; view = 'main'; draw(); return; }
      if (ch === 'p' || ch === 'P') { activeKit = 'poly'; view = 'main'; draw(); return; }
      if (ch === 'h' || ch === 'H') { activeKit = 'hyperforest'; view = 'main'; draw(); return; }
      if (ch === 'c' || ch === 'C') { activeKit = 'cashclaw'; view = 'main'; draw(); return; }
      if (ch === '?') {
        view = view === 'glossary' ? 'main' : 'glossary';
        draw();
        return;
      }
      if (ch === '\x1b') {
        view = 'main';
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
        if (ch === '\t' && activeKit === 'admin') {
          selectedCard = (selectedCard + 1) % 4;
          draw();
        } else if ((ch === '\r' || ch === '\n') && activeKit === 'admin') {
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
        const state = loadCanvasState({ repoRoot, env, lang: normLang });
        const sop = getKitSopPlaybooks(activeKit, state, normLang).find((p) => p.id === activeSopId);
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
    timer = setInterval(draw, 3000);
    timer.unref?.();
  });
}
