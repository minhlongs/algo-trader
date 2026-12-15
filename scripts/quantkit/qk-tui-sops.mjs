/**
 * qk-tui-sops.mjs — 5 Guided Interactive SOP Playbooks, 2-Step Confirmation Guard,
 * Async `spawn` Runner (zero shell interpolation), and `0600` Audit Trail.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { defaultSopAuditPath } from './qk-tui-data.mjs';

export function appendSopAudit({ auditPath, sopId, action, ok, summary, env = process.env, now = new Date() }) {
  const target = path.resolve(auditPath || defaultSopAuditPath(env));
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const entry = {
    ts: now.toISOString(),
    sopId: Number(sopId),
    action: String(action || ''),
    operatorHost: os.hostname(),
    ok: Boolean(ok),
    summary: String(summary || '').slice(0, 240),
  };
  fs.appendFileSync(target, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
  return entry;
}

export function validateTwoStepConfirm(expectedWord, typedText) {
  const expected = String(expectedWord || '').trim().toUpperCase();
  if (!expected) return false;
  return String(typedText || '').trim().toUpperCase() === expected;
}

export function runQkSubcommandAsync(qkScriptPath, args, { env = process.env, timeoutMs = 45_000, onSpawn } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(process.execPath, ['--no-warnings', qkScriptPath, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (typeof onSpawn === 'function') {
      try { onSpawn(child); } catch { /* ignore */ }
    }
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        resolve({ ok: false, exitCode: 124, parsed: null, stdout, stderr: 'timeout' });
      }
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, exitCode: 1, parsed: null, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let parsed = null;
      try {
        const trimmed = stdout.trim();
        const start = trimmed.indexOf('{');
        if (start >= 0) parsed = JSON.parse(trimmed.slice(start));
      } catch {
        parsed = null;
      }
      resolve({ ok: code === 0, exitCode: code ?? 1, parsed, stdout, stderr });
    });
  });
}

export function getSopPlaybooks(state, lang = 'vi') {
  const isEn = lang === 'en';
  const primaryRemote = state.remoteTargets?.[0]?.sshTarget || null;
  const killArgs = primaryRemote
    ? ['kill-all', '--remote', primaryRemote, '--reason', 'tui_sop_emergency', '--json']
    : ['kill-all', '--reason', 'tui_sop_emergency', '--json'];
  const reviveArgs = primaryRemote
    ? ['revive-all', '--remote', primaryRemote, '--json']
    : ['revive-all', '--json'];

  const polyReady = (state.poly?.resolvedN ?? 0) >= 30 && (state.poly?.p0Count ?? 0) === 0;
  const hfReady = (state.hyperforest?.roundTrips ?? 0) >= 50 && (state.hyperforest?.p0Count ?? 0) === 0;

  return [
    {
      id: 1,
      title: isEn ? 'SOP [1]: Daily Morning Check (60s)' : 'SOP [1]: KIEM TRA BUOI SANG 60 GIAY (Daily Morning Check)',
      goal: isEn
        ? 'Verify M1 fleet health, 0600 secrets, fresh telemetry sync, P0 bugs, and alerts.'
        : 'Xac nhan 2 may M1 khoe, khoa bao mat 0600, dong bo moi, khong sot loi P0 va canh bao.',
      steps: [
        {
          id: 'doctor',
          label: isEn ? 'Check system health & license (`qk doctor`)' : 'Kiem tra suc khoe he thong & ban quyen (`qk doctor`)',
          qkArgs: ['doctor', '--json'],
          safeAuto: true,
        },
        {
          id: 'secrets',
          label: isEn ? 'Audit 0600 secret permissions (`qk secrets check`)' : 'Kiem tra an toan khoa bi mat 0600 (`qk secrets check`)',
          qkArgs: ['secrets', 'check', '--json'],
          safeAuto: true,
        },
        {
          id: 'fleet-sync',
          label: isEn ? 'Pull latest 2-node M1 snapshots (`qk fleet sync`)' : 'Keo du lieu moi nhat tu 2 may M1 (`qk fleet sync`)',
          qkArgs: ['fleet', 'sync', '--json'],
          safeAuto: true,
        },
        {
          id: 'p0-check',
          label: isEn ? 'Review P0 bugs in R&D Dossier (`qk rd digest`)' : 'Ra soat loi khan cap P0 trong Dossier (`qk rd digest`)',
          qkArgs: ['rd', 'digest', '--json'],
          safeAuto: true,
        },
        {
          id: 'alert-test',
          label: isEn ? 'Send test notification (`qk alert test`)' : 'Gui tin nhan canh bao thu (`qk alert test`)',
          qkArgs: ['alert', 'test', '--json'],
          safeAuto: false,
        },
      ],
    },
    {
      id: 2,
      title: isEn ? 'SOP [2]: EMERGENCY / Master Breaker (2-Step Guard)' : 'SOP [2]: KHAN CAP / CAT & MO CAU DAO 2 MAY (Chot 2 buoc)',
      goal: isEn
        ? 'Safely halt or revive all 3 kits across local + remote M1 nodes with 2-step confirmation.'
        : 'Cat hoac mo lai cau dao an toan cho ca 3 kit tren 2 may M1 (bat buoc go xac nhan).',
      steps: [
        {
          id: 'kill-all',
          label: isEn
            ? `HALT ALL BOTS (${primaryRemote ? `Local + ${primaryRemote}` : 'Local only'})`
            : `CAT CAU DAO TOAN CUM (${primaryRemote ? `Node 1 + ${primaryRemote}` : 'Chi Node 1'})`,
          qkArgs: killArgs,
          confirmWord: 'KILL',
          safeAuto: false,
        },
        {
          id: 'revive-all',
          label: isEn
            ? `REVIVE ALL BOTS (${primaryRemote ? `Local + ${primaryRemote}` : 'Local only'})`
            : `MO LAI CAU DAO TOAN CUM (${primaryRemote ? `Node 1 + ${primaryRemote}` : 'Chi Node 1'})`,
          qkArgs: reviveArgs,
          confirmWord: 'REVIVE',
          safeAuto: false,
        },
      ],
    },
    {
      id: 3,
      title: isEn ? 'SOP [3]: Pre-Live Graduation Readiness' : 'SOP [3]: KIEM TRA DIEU KIEN LEN TIEN THAT (Graduation Gate)',
      goal: isEn
        ? 'Verify objective statistical & safety gates before ever allocating real capital.'
        : 'Kiem tra du cong thong ke & an toan truoc khi bao gio nap tien that (hien 100% PAPER $0).',
      steps: [
        {
          id: 'poly-gate',
          label: isEn
            ? `PolyKit Gate: N=${state.poly?.resolvedN ?? 0}/30, P0=${state.poly?.p0Count ?? 0} -> ${polyReady ? 'READY' : 'LOCKED (PAPER)'}`
            : `Cong PolyKit: N=${state.poly?.resolvedN ?? 0}/30, loi P0=${state.poly?.p0Count ?? 0} -> ${polyReady ? 'DAT' : 'KHOA (GIU PAPER)'}`,
          qkArgs: ['rd', 'canary', '--status', '--json'],
          safeAuto: true,
        },
        {
          id: 'hf-gate',
          label: isEn
            ? `HyperForest Gate: RT=${state.hyperforest?.roundTrips ?? 0}/50, P0=${state.hyperforest?.p0Count ?? 0} -> ${hfReady ? 'READY' : 'LOCKED (SHADOW)'}`
            : `Cong HyperForest: RT=${state.hyperforest?.roundTrips ?? 0}/50, loi P0=${state.hyperforest?.p0Count ?? 0} -> ${hfReady ? 'DAT' : 'KHOA (GIU SHADOW)'}`,
          qkArgs: ['doctor', '--json'],
          safeAuto: true,
        },
        {
          id: 'cc-gate',
          label: isEn
            ? 'CashClawKit: FROZEN in Paper Lab ($0 real capital by doctrine)'
            : 'CashClawKit: DONG BANG tai Paper Lab ($0 von that theo ky luat)',
          qkArgs: ['secrets', 'check', '--json'],
          safeAuto: true,
        },
      ],
    },
    {
      id: 4,
      title: isEn ? 'SOP [4]: Kongming R&D Dossier & Canary Review' : 'SOP [4]: XU LY DE XUAT R&D KONGMING & CANARY',
      goal: isEn
        ? 'Separate P0 bugs (fix now) from variance noise (ignore until N>=30) and compare Canary nodes.'
        : 'Tach bach loi P0 (sua ngay) khoi nhieu mau nho (<30 lenh) va doi chung Canary 2 may.',
      steps: [
        {
          id: 'rd-digest',
          label: isEn ? 'Generate & save daily R&D digest (`qk rd digest --write-daily`)' : 'Tao & luu bao cao R&D ngay (`qk rd digest --write-daily`)',
          qkArgs: ['rd', 'digest', '--write-daily', '--json'],
          safeAuto: true,
        },
        {
          id: 'rd-canary',
          label: isEn ? 'Compare Control vs Canary node (`qk rd canary --status`)' : 'So sanh may Control vs Canary (`qk rd canary --status`)',
          qkArgs: ['rd', 'canary', '--status', '--json'],
          safeAuto: true,
        },
      ],
    },
    {
      id: 5,
      title: isEn ? 'SOP [5]: SQLite Backup & Recovery Check' : 'SOP [5]: SAO LUU & KHOI PHUC DU LIEU (Backup & Recovery)',
      goal: isEn
        ? 'Create WAL-safe SQLite backups with PRAGMA integrity_check and verify snapshot retention.'
        : 'Tao ban sao luu SQLite an toan (PRAGMA integrity_check = ok) cho ca 3 kit.',
      steps: [
        {
          id: 'backup-now',
          label: isEn
            ? `Run safe SQLite backup now (latest: ${state.backup?.latestDir || 'none'})`
            : `Chay sao luu SQLite ngay (gan nhat: ${state.backup?.latestDir || 'chua co'})`,
          qkArgs: ['backup', '--json'],
          safeAuto: true,
        },
      ],
    },
  ];
}
