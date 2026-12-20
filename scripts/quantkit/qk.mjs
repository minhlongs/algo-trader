#!/usr/bin/env node
/**
 * qk.mjs — QuantKit Unified Multi-Kit CLI Dispatcher (AgentKit-inspired, Zero Backdoor).
 *
 * Commands:
 *   qk auth activate <key-or-file> [--json]   Verify & save Ed25519 license key (0600)
 *   qk auth status [--kit <id>] [--json]      Show verified license status & entitlements
 *   qk auth machine-id [--json]               Print exact 32-char hardware machineHash for issuer signing
 *   qk kit list [--json]                      List installed sub-kits & entitlement status
 *   qk kit validate [--json]                  Validate sub-kit manifest schemas
 *   qk poly <daemon|hud|...> [args...]        Dispatch to PolyKit (enforces `polykit` key)
 *   qk cashclaw <subcmd> [args...]            Dispatch to CashClawKit (enforces `cashclawkit` key)
 *   qk hyperforest <subcmd> [args...]         Dispatch to HyperForestKit (enforces `hyperforestkit` key)
 *   qk doctor [--json]                        Check license gate, :8090 Metal, :8091 QoS GW
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  activateLicenseKey,
  computeMachineHash,
  defaultLicensePath,
  readAndVerifyLocalLicense,
} from './ed25519-license-runtime.mjs';
import { ALERT_EVENTS, sendAlert } from './qk-alert.mjs';
import { exportTelemetrySnapshot, runBackup } from './qk-backup.mjs';
import { auditSecrets } from './qk-secrets.mjs';
import { defaultFleetLakeDir, NODE_ID_RE, runFleetSync } from './fleet-sync.mjs';
import { normalizeFleetTelemetry } from './fleet-telemetry-normalizer.mjs';
import {
  buildCanaryComparison,
  buildResearchDossier,
  recordExperiment,
  renderDigestMarkdown,
} from './fleet-dossier-builder.mjs';
import { runQuantKitCanvas } from './qk-tui.mjs';
import { dispatchFleetTriage } from './qk-triage-dispatch.mjs';
import {
  defaultProviderPath,
  detectHardwareProfile,
  installLlamaServerLaunchd,
  readProviderConfig,
  runFirstRunBootstrap,
  selectGgufUrlForRam,
  writeProviderConfig0600,
} from './qk-bootstrap.mjs';
import { claimLicenseCode, DEFAULT_PORTAL_API_URL, installAddonKit } from './qk-claim.mjs';
import {
  installFleetAgentLaunchd,
  joinFleetAgent,
  pollFleetOta,
  pullFleetNodesCache,
  pushFleetHeartbeat,
} from './qk-fleet-agent.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KITS_DIR = path.join(__dirname, 'kits');

export function loadKitManifests(kitsDir = KITS_DIR) {
  if (!fs.existsSync(kitsDir)) return [];
  const files = fs.readdirSync(kitsDir).filter((f) => f.endsWith('.kit.json')).sort();
  return files.map((file) => {
    const full = path.join(kitsDir, file);
    const data = JSON.parse(fs.readFileSync(full, 'utf8'));
    return { file, full, data };
  });
}

export function validateKitManifest(manifest) {
  const errs = [];
  if (!manifest || typeof manifest !== 'object') return ['manifest must be a JSON object'];
  for (const key of ['id', 'displayName', 'version', 'requiredEntitlement', 'requiredTier']) {
    if (typeof manifest[key] !== 'string' || !manifest[key].trim()) errs.push(`missing string field: ${key}`);
  }
  if (!manifest.localPlane || typeof manifest.localPlane !== 'object') {
    errs.push('missing localPlane object');
  }
  if (!manifest.entrypoints || typeof manifest.entrypoints !== 'object') {
    errs.push('missing entrypoints object');
  }
  return errs;
}

export function resolveHyperforestCli(manifest, env = process.env) {
  const envCli = env.HYPERFOREST_CLI_PATH?.trim();
  if (envCli) return path.resolve(envCli);
  const homeDir = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(homeDir, '.local', 'share', 'quantkit');
  const candidates = [
    path.join(stateDir, 'kits', 'hyperforest', 'scripts', 'hyperforest-metal', 'hyperforest-metal.mjs'),
  ];
  const manifestCli = manifest?.entrypoints?.cli;
  if (typeof manifestCli === 'string' && manifestCli.trim()) {
    candidates.push(path.isAbsolute(manifestCli) ? manifestCli : path.resolve(REPO_ROOT, manifestCli));
  }
  candidates.push(
    path.resolve(REPO_ROOT, '..', 'hyperforest_ai_fund', 'scripts', 'hyperforest-metal', 'hyperforest-metal.mjs'),
    path.resolve(REPO_ROOT, '..', '..', '..', '..', 'hyperforest_ai_fund', 'scripts', 'hyperforest-metal', 'hyperforest-metal.mjs'),
  );
  const unique = [...new Set(candidates)];
  return unique.find((p) => fs.existsSync(p)) || unique[0];
}

export function resolveCashclawCli(manifest, env = process.env, { sub } = {}) {
  const legacyCli = path.join(REPO_ROOT, 'dist', 'desk', 'cli', 'cashclaw-cli.js');
  if (sub === 'paper-ledger') return legacyCli;
  const envCli = env.CASHCLAW_METAL_CLI?.trim();
  if (envCli) return path.resolve(envCli);
  const homeDir = env.HOME || os.homedir();
  const bundledCli = path.join(REPO_ROOT, 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs');
  const candidates = [bundledCli];
  const manifestCli = manifest?.entrypoints?.cli;
  if (typeof manifestCli === 'string' && manifestCli.trim()) {
    candidates.push(path.isAbsolute(manifestCli) ? manifestCli : path.resolve(REPO_ROOT, manifestCli));
  }
  candidates.push(
    path.join(homeDir, 'trade-bot', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs'),
    path.join(homeDir, 'projects', 'trade-bot', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs'),
    legacyCli,
  );
  const unique = [...new Set(candidates)];
  return unique.find((p) => fs.existsSync(p)) || unique[0];
}

function getFlagValue(list, flag) {
  const idx = list.indexOf(flag);
  if (idx < 0 || idx + 1 >= list.length) return undefined;
  return list[idx + 1];
}

function writeAtomicJson0600(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

const REMOTE_TARGET_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/;

function outResult(payload, asJson, lines) {
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const l of lines) console.log(l);
  }
}

export async function runQkCli(argv = process.argv.slice(2), env = process.env) {
  const asJson = argv.includes('--json');
  const args = argv.filter((a) => a !== '--json');
  const [group, sub, ...rest] = args;
  const licensePath = defaultLicensePath(env);
  const machineHash = computeMachineHash();

  if (group === 'auth' && sub === 'activate') {
    const input = rest[0] || '';
    if (!input) {
      outResult({ ok: false, reason: 'usage: qk auth activate <qk_live_... | path>' }, asJson, [
        'Usage: qk auth activate <qk_live_... | /path/to/keyfile>',
      ]);
      return 7;
    }
    const rawToken = fs.existsSync(input) ? fs.readFileSync(input, 'utf8').trim() : input.trim();
    const res = activateLicenseKey(rawToken, { licensePath, machineHash });
    const v = res.verification;
    outResult(
      { ok: res.saved, status: v.status, tier: v.claims?.tier ?? null, kits: v.claims?.kits ?? [], exp: v.claims?.exp ?? null, reason: v.reason },
      asJson,
      res.saved
        ? [`[qk] License activated: tier=${v.claims?.tier} status=${v.status} kits=${(v.claims?.kits || []).join(',')}`]
        : [`[qk] Activation rejected (${v.status}): ${v.reason}`],
    );
    return res.saved ? 0 : v.exitCode;
  }

  if (group === 'auth' && sub === 'machine-id') {
    outResult(
      { machineHash, length: machineHash.length },
      asJson,
      [machineHash],
    );
    return 0;
  }

  if (group === 'auth' && sub === 'status') {
    const kitIdx = rest.indexOf('--kit');
    const requiredKit = kitIdx >= 0 ? rest[kitIdx + 1] : undefined;
    const v = readAndVerifyLocalLicense({ licensePath, requiredKit, machineHash });
    const summary = {
      status: v.status,
      allowEntries: v.allowEntries,
      closeOnly: v.closeOnly,
      tier: v.claims?.tier ?? null,
      sub: v.claims?.sub ?? null,
      kits: v.claims?.kits ?? [],
      expIso: v.claims ? new Date(v.claims.exp * 1000).toISOString() : null,
      graceDaysLeft: v.graceDaysLeft,
      machineHashPrefix: machineHash.slice(0, 8),
      reason: v.reason,
    };
    outResult(summary, asJson, [
      `[qk] status=${summary.status} tier=${summary.tier ?? 'none'} allowEntries=${summary.allowEntries} closeOnly=${summary.closeOnly}`,
      `[qk] kits=${summary.kits.join(',') || 'none'} exp=${summary.expIso ?? 'n/a'} machine=${summary.machineHashPrefix}...`,
    ]);
    return v.exitCode;
  }

  if (group === 'kit' && (sub === 'list' || sub === 'validate')) {
    const lic = readAndVerifyLocalLicense({ licensePath, machineHash });
    const kits = loadKitManifests();
    const rows = kits.map(({ file, data }) => {
      const errors = validateKitManifest(data);
      const reqEnt = String(data.requiredEntitlement || '').trim().toLowerCase();
      const entitled = Boolean(
        lic.allowEntries && lic.claims?.kits?.some((k) => String(k).trim().toLowerCase() === reqEnt),
      );
      return { id: data.id, version: data.version, file, entitled, valid: errors.length === 0, errors };
    });
    const allValid = rows.every((r) => r.valid);
    outResult(
      { ok: allValid, licenseStatus: lic.status, kits: rows },
      asJson,
      rows.map((r) => `- ${r.id}@${r.version} | schema=${r.valid ? 'OK' : 'ERR'} | entitled=${r.entitled ? 'YES' : 'NO'}`),
    );
    return allValid ? 0 : 7;
  }

  const launchCanvas = async (subArgs, forcedKit = null) => {
    const once = subArgs.includes('--once');
    const compact = subArgs.includes('--compact');
    const langRaw = (getFlagValue(subArgs, '--lang') || 'bi').toLowerCase();
    const lang = langRaw === 'en' || langRaw === 'vi' || langRaw === 'bi' ? langRaw : 'bi';
    const modeRaw = (getFlagValue(subArgs, '--mode') || '').toLowerCase();
    const viewMode = subArgs.includes('--war-room') || modeRaw === 'war-room' || modeRaw === 'binh-phap'
      ? 'war-room'
      : subArgs.includes('--quant') || modeRaw === 'quant' || modeRaw === 'high-quant'
        ? 'quant'
        : 'non-quant';
    const sopRaw = getFlagValue(subArgs, '--sop');
    const initialSop = sopRaw && /^[1-5]$/.test(sopRaw) ? Number(sopRaw) : null;
    const colsRaw = getFlagValue(subArgs, '--cols');
    const cols = colsRaw && Number.isFinite(Number(colsRaw)) ? Number(colsRaw) : undefined;
    const rowsRaw = getFlagValue(subArgs, '--rows');
    const rows = rowsRaw && Number.isFinite(Number(rowsRaw)) ? Number(rowsRaw) : undefined;
    const kitFlag = getFlagValue(subArgs, '--kit');
    const initialKit = forcedKit || (kitFlag ? kitFlag.toLowerCase() : null);
    return await runQuantKitCanvas({
      repoRoot: REPO_ROOT,
      once,
      compact,
      lang,
      viewMode,
      initialSop,
      initialKit,
      cols,
      rows,
      env,
    });
  };

  if (group === 'poly') {
    if (sub === 'canvas' || sub === 'tui') return await launchCanvas(rest, 'poly');
    const lic = readAndVerifyLocalLicense({ licensePath, requiredKit: 'polykit', machineHash });
    const isReadOnlyOrStop =
      sub === 'hud' ||
      sub === 'status' ||
      sub === 'doctor' ||
      sub === 'tearsheet' ||
      sub === 'stop' ||
      (sub === 'daemon' && (rest[0] === 'status' || rest[0] === 'stop'));
    if (!isReadOnlyOrStop && !lic.allowEntries) {
      outResult(
        { ok: false, status: lic.status, closeOnly: lic.closeOnly, reason: lic.reason },
        asJson,
        [`[qk] PolyKit command blocked (${lic.status}): ${lic.reason}. Run \`qk auth activate <key>\`.`],
      );
      return lic.exitCode;
    }
    if (sub === 'tearsheet') {
      const { formatPolyTearsheetLines, runPolyTearsheetCli } = await import('./qk-poly-tearsheet.mjs');
      const flagVal = (flag) => {
        const idx = rest.indexOf(flag);
        const val = idx >= 0 ? rest[idx + 1] : undefined;
        return val && !String(val).startsWith('-') ? val : undefined;
      };
      const modeVal = String(flagVal('--mode') || 'all').toLowerCase();
      const mode = modeVal === 'active' || modeVal === 'shadow' ? modeVal : 'all';
      try {
        const res = await runPolyTearsheetCli({
          dbPath: flagVal('--db'),
          outDir: flagVal('--out'),
          mode,
          env,
        });
        outResult(res, asJson, formatPolyTearsheetLines(res));
        return 0;
      } catch (err) {
        outResult({ ok: false, reason: err instanceof Error ? err.message : String(err) }, asJson, [`[qk] tearsheet failed: ${err instanceof Error ? err.message : String(err)}`]);
        return 1;
      }
    }
    if (sub === 'daemon') {
      const daemonCli = path.join(REPO_ROOT, 'scripts', 'polykit-metal', 'poly-quant-daemon.mjs');
      if (!fs.existsSync(daemonCli)) {
        outResult({ ok: false, reason: 'poly_quant_daemon_missing' }, asJson, ['[qk] poly-quant-daemon.mjs not found in this installation.']);
        return 1;
      }
      const child = spawnSync(process.execPath, ['--no-warnings', daemonCli, ...rest, ...(asJson ? ['--json'] : [])], { stdio: 'inherit', env });
      return child.status ?? 1;
    }
    const polyCli = path.join(REPO_ROOT, 'scripts', 'polykit-metal', 'polykit-metal.mjs');
    if (!fs.existsSync(polyCli)) {
      outResult(
        { ok: false, reason: 'polykit_standalone_use_daemon' },
        asJson,
        ['[qk] Standalone PolyKit uses `qk poly daemon <start|stop|status>` or `qk poly canvas`.'],
      );
      return 1;
    }
    const child = spawnSync(process.execPath, [polyCli, ...(sub ? [sub] : []), ...rest], { stdio: 'inherit', env });
    return child.status ?? 1;
  }

  if (group === 'cashclaw') {
    if (sub === 'canvas' || sub === 'tui') return await launchCanvas(rest, 'cashclaw');
    const lic = readAndVerifyLocalLicense({ licensePath, requiredKit: 'cashclawkit', machineHash });
    const READ_ONLY_LEDGER_SUBS = new Set([
      'list',
      'stats',
      'scorecard',
      'multi-asset-scorecard',
      'strategies',
      'fair-values',
      'posture',
    ]);
    const isReadOnlyOrStop =
      sub === 'status' ||
      sub === 'doctor' ||
      sub === 'stop' ||
      (sub === 'paper-ledger' && READ_ONLY_LEDGER_SUBS.has(rest[0]));
    if (!isReadOnlyOrStop && !lic.allowEntries) {
      outResult(
        { ok: false, status: lic.status, closeOnly: lic.closeOnly, reason: lic.reason },
        asJson,
        [`[qk] CashClawKit command blocked (${lic.status}): ${lic.reason}. Run \`qk auth activate <key>\`.`],
      );
      return lic.exitCode;
    }
    const manifest = loadKitManifests().find((k) => k.data?.id === 'cashclawkit')?.data;
    const cliPath = resolveCashclawCli(manifest, env, { sub });
    if (!fs.existsSync(cliPath)) {
      outResult(
        { ok: false, optional: true, status: 'NOT_INSTALLED', reason: `CashClawKit optional external kit not installed (${cliPath})` },
        asJson,
        ['[qk] CashClawKit: NOT INSTALLED (optional external kit; QuantKit + PolyKit standalone is ready).'],
      );
      return 1;
    }
    const forwardArgs = [...(sub ? [sub] : []), ...rest, ...(asJson ? ['--json'] : [])];
    const child = spawnSync(process.execPath, [cliPath, ...forwardArgs], { stdio: 'inherit', env });
    return child.status ?? 1;
  }

  if (group === 'hyperforest') {
    if (sub === 'canvas' || sub === 'tui') return await launchCanvas(rest, 'hyperforest');
    const lic = readAndVerifyLocalLicense({ licensePath, requiredKit: 'hyperforestkit', machineHash });
    const isReadOnlyOrStop =
      sub === 'status' ||
      sub === 'doctor' ||
      sub === 'hud' ||
      sub === 'stop' ||
      sub === 'kill' ||
      sub === 'promote-check' ||
      (sub === 'gate' && rest[0] === 'status');
    if (!isReadOnlyOrStop && !lic.allowEntries) {
      outResult(
        { ok: false, status: lic.status, closeOnly: lic.closeOnly, reason: lic.reason },
        asJson,
        [`[qk] HyperForestKit command blocked (${lic.status}): ${lic.reason}. Run \`qk auth activate <key>\`.`],
      );
      return lic.exitCode;
    }
    const manifest = loadKitManifests().find((k) => k.data?.id === 'hyperforestkit')?.data;
    const hfCli = resolveHyperforestCli(manifest, env);
    if (!fs.existsSync(hfCli)) {
      outResult(
        { ok: false, optional: true, status: 'NOT_INSTALLED', reason: `HyperForestKit optional external kit not installed (${hfCli})` },
        asJson,
        ['[qk] HyperForestKit: NOT INSTALLED (optional external kit; QuantKit + PolyKit standalone is ready).'],
      );
      return 1;
    }
    const forwardArgs = [...(sub ? [sub] : []), ...rest, ...(asJson ? ['--json'] : [])];
    const child = spawnSync(process.execPath, [hfCli, ...forwardArgs], { stdio: 'inherit', env });
    return child.status ?? 1;
  }

  if (group === 'agent') {
    if (sub === 'heartbeat') {
      const res = await pushFleetHeartbeat({ env });
      outResult(res, asJson, [`[qk agent heartbeat] ok=${res.ok} node=${res.nodeId || 'n/a'} status=${res.status || res.reason || 'err'}`]);
      return res.ok ? 0 : 1;
    }
    if (sub === 'ota') {
      const res = await pollFleetOta({ env });
      outResult(res, asJson, [`[qk agent ota] ok=${res.ok} action=${res.action || res.reason || 'err'}`]);
      return res.ok ? 0 : 1;
    }
    if (sub === 'pull') {
      const res = await pullFleetNodesCache({ env });
      outResult(res, asJson, [`[qk agent pull] ok=${res.ok} nodes=${res.count ?? 0}`]);
      return res.ok ? 0 : 1;
    }
    if (sub === 'join') {
      const res = joinFleetAgent({
        url: getFlagValue(rest, '--url'),
        token: getFlagValue(rest, '--token'),
        nodeId: getFlagValue(rest, '--node-id'),
        env,
        qkScriptPath: __filename,
      });
      outResult(res, asJson, [res.ok ? `[qk agent join] OK node=${res.nodeId} api=${res.apiUrl} (0600 saved + LaunchAgent installed)` : `[qk agent join] FAIL: ${res.reason}`]);
      return res.ok ? 0 : 2;
    }
    if (sub === 'install-launchd') {
      const res = installFleetAgentLaunchd({ env, qkScriptPath: __filename });
      outResult(res, asJson, [`[qk agent] Installed LaunchAgent: ${res.plistPath} (${res.startIntervalSec}s)`]);
      return 0;
    }
    if (sub === 'run') {
      const hb = await pushFleetHeartbeat({ env });
      const ota = await pollFleetOta({ env, manifestOverride: hb.response?.manifest ?? null });
      const pullRes = await pullFleetNodesCache({ env });
      const pull = pullRes.reason === 'missing_admin_token' ? { skipped: true } : pullRes;
      const ok = Boolean(hb.ok || ota.ok);
      outResult({ ok, heartbeat: hb, ota, pull }, asJson, [`[qk agent run] hb=${hb.ok} ota=${ota.action || ota.ok}`]);
      return ok ? 0 : 1;
    }
    outResult({ ok: false, usage: 'qk agent <heartbeat|ota|pull|run|install-launchd> [--json]' }, asJson, [
      'Usage: qk agent <heartbeat|ota|pull|run|install-launchd> [--json]',
    ]);
    return 2;
  }

  if (group === 'kill-all') {
    const subArgs = [sub, ...rest].filter(Boolean);
    const remote = getFlagValue(subArgs, '--remote');
    const reason = getFlagValue(subArgs, '--reason') || 'manual_kill_all';
    if (remote && !REMOTE_TARGET_RE.test(remote)) {
      outResult({ ok: false, reason: 'invalid_remote_target' }, asJson, ['[qk kill-all] Invalid --remote target.']);
      return 2;
    }
    const homeDir = env.HOME || os.homedir();
    const stateDir = env.QUANTKIT_STATE_DIR || path.join(homeDir, '.local', 'share', 'quantkit');
    const flagPath = path.join(stateDir, 'KILL_ALL.flag');
    const createdSideEffects = [];

    const polyPause = path.join(
      env.POLYKIT_STATE_DIR || path.join(homeDir, '.local', 'share', 'polykit-metal', 'state'),
      'quant-daemon.pause',
    );
    if (fs.existsSync(path.dirname(polyPause)) && !fs.existsSync(polyPause)) {
      writeAtomicJson0600(polyPause, { pausedAt: new Date().toISOString(), reason, source: 'qk-kill-all' });
      createdSideEffects.push(polyPause);
    }

    const cashclawPause = env.CASHCLAW_PAUSE_FILE
      ? path.resolve(env.CASHCLAW_PAUSE_FILE)
      : path.join(
          env.CASHCLAW_STATE_DIR || path.join(homeDir, '.local', 'share', 'cashclaw-metal', 'state'),
          'pause.flag',
        );
    if (fs.existsSync(path.dirname(cashclawPause)) && !fs.existsSync(cashclawPause)) {
      writeAtomicJson0600(cashclawPause, { pausedAt: new Date().toISOString(), reason, source: 'qk-kill-all' });
      createdSideEffects.push(cashclawPause);
    }

    const hfRoot = env.HYPERFOREST_REPO_ROOT
      ? path.resolve(env.HYPERFOREST_REPO_ROOT)
      : path.resolve(REPO_ROOT, '..', 'hyperforest_ai_fund');
    const hfFlag = env.HYPERFOREST_KILL_FILE
      ? path.resolve(env.HYPERFOREST_KILL_FILE)
      : path.join(hfRoot, 'data', 'kill_switch.flag');
    if (fs.existsSync(path.dirname(hfFlag)) && !fs.existsSync(hfFlag)) {
      writeAtomicJson0600(hfFlag, { activatedAt: new Date().toISOString(), reason, source: 'qk-kill-all' });
      createdSideEffects.push(hfFlag);
    }

    const payload = {
      activatedAt: new Date().toISOString(),
      reason,
      host: os.hostname(),
      createdSideEffects,
    };
    writeAtomicJson0600(flagPath, payload);

    let remoteResult = null;
    if (remote) {
      const safeReason = String(reason).replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 64) || 'remote_kill_all';
      const remoteCmd = [
        'umask 077',
        'TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
        'mkdir -p ~/.local/share/quantkit',
        `printf '{"activatedAt":"%s","reason":"${safeReason}","source":"qk-kill-all"}\\n' "$TS" > ~/.local/share/quantkit/KILL_ALL.flag`,
        `[ -d ~/.local/share/polykit-metal/state ] && printf '{"pausedAt":"%s","reason":"${safeReason}","source":"qk-kill-all"}\\n' "$TS" > ~/.local/share/polykit-metal/state/quant-daemon.pause || true`,
        `[ -d ~/.local/share/cashclaw-metal/state ] && printf '{"pausedAt":"%s","reason":"${safeReason}","source":"qk-kill-all"}\\n' "$TS" > ~/.local/share/cashclaw-metal/state/pause.flag || true`,
        `[ -d ~/projects/hyperforest_ai_fund/data ] && printf '{"activatedAt":"%s","reason":"${safeReason}","source":"qk-kill-all"}\\n' "$TS" > ~/projects/hyperforest_ai_fund/data/kill_switch.flag || true`,
      ].join(' && ');
      try {
        execFileSync(
          'ssh',
          ['-o', 'IdentitiesOnly=yes', '-i', path.join(homeDir, '.ssh', 'id_ed25519'), '-o', 'BatchMode=yes', '--', remote, remoteCmd],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        remoteResult = { ok: true, target: remote };
      } catch (err) {
        remoteResult = { ok: false, target: remote, reason: err instanceof Error ? err.message : 'ssh_failed' };
      }
    }

    const alertRes = await sendAlert({
      event: 'KILL_SWITCH',
      message: `kill-all activated: ${reason}`,
      stateDir,
      env,
    });

    const ok = !remoteResult || remoteResult.ok;
    outResult(
      { ok, flagPath, ...payload, remote: remoteResult, alert: alertRes },
      asJson,
      [`[qk kill-all] KILL_ALL.flag written at ${flagPath} (reason=${reason})`],
    );
    return ok ? 0 : 1;
  }

  if (group === 'revive-all') {
    const subArgs = [sub, ...rest].filter(Boolean);
    const remote = getFlagValue(subArgs, '--remote');
    if (remote && !REMOTE_TARGET_RE.test(remote)) {
      outResult({ ok: false, reason: 'invalid_remote_target' }, asJson, ['[qk revive-all] Invalid --remote target.']);
      return 2;
    }
    const homeDir = env.HOME || os.homedir();
    const stateDir = env.QUANTKIT_STATE_DIR || path.join(homeDir, '.local', 'share', 'quantkit');
    const flagPath = path.join(stateDir, 'KILL_ALL.flag');
    const clearedSideEffects = [];

    if (fs.existsSync(flagPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(flagPath, 'utf8'));
        for (const p of Array.isArray(data?.createdSideEffects) ? data.createdSideEffects : []) {
          if (typeof p === 'string' && fs.existsSync(p)) {
            fs.rmSync(p, { force: true });
            clearedSideEffects.push(p);
          }
        }
      } catch {
        // Ignore malformed flag JSON; still remove the flag file
      }
      fs.rmSync(flagPath, { force: true });
    }

    let remoteResult = null;
    if (remote) {
      try {
        execFileSync(
          'ssh',
          [
            '-o',
            'IdentitiesOnly=yes',
            '-i',
            path.join(homeDir, '.ssh', 'id_ed25519'),
            '-o',
            'BatchMode=yes',
            '--',
            remote,
            'rm -f ~/.local/share/quantkit/KILL_ALL.flag ~/.local/share/polykit-metal/state/quant-daemon.pause ~/.local/share/cashclaw-metal/state/pause.flag ~/projects/hyperforest_ai_fund/data/kill_switch.flag',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        remoteResult = { ok: true, target: remote };
      } catch (err) {
        remoteResult = { ok: false, target: remote, reason: err instanceof Error ? err.message : 'ssh_failed' };
      }
    }

    const ok = !remoteResult || remoteResult.ok;
    outResult(
      { ok, flagPath, clearedSideEffects, remote: remoteResult },
      asJson,
      [`[qk revive-all] Cleared ${flagPath}`],
    );
    return ok ? 0 : 1;
  }

  if (group === 'alert' && (sub === 'test' || sub === 'send')) {
    const event = getFlagValue(rest, '--event') || (sub === 'test' ? 'DAEMON_CRASH' : '');
    const message = getFlagValue(rest, '--message') || (sub === 'test' ? 'QuantKit test alert' : '');
    if (!ALERT_EVENTS.includes(event)) {
      outResult(
        { ok: false, reason: `invalid_event`, supported: ALERT_EVENTS },
        asJson,
        [`[qk alert] --event must be one of: ${ALERT_EVENTS.join(', ')}`],
      );
      return 2;
    }
    const res = await sendAlert({ event, message, isTest: sub === 'test', env });
    outResult(res, asJson, [
      `[qk alert] event=${res.event} deduplicated=${res.deduplicated} telegram=${res.telegramStatus}`,
    ]);
    return res.ok ? 0 : 1;
  }

  if (group === 'backup') {
    const subArgs = [sub, ...rest].filter(Boolean);
    const homeDir = env.HOME || os.homedir();
    if (subArgs.includes('--export-telemetry')) {
      const nodeId = getFlagValue(subArgs, '--node-id') || os.hostname();
      if (!NODE_ID_RE.test(nodeId)) {
        outResult({ ok: false, reason: 'invalid_node_id' }, asJson, ['[qk backup] Invalid --node-id']);
        return 2;
      }
      const exportDir = getFlagValue(subArgs, '--export-dir') || env.QUANTKIT_TELEMETRY_EXPORT_DIR;
      const res = exportTelemetrySnapshot({
        repoRoot: REPO_ROOT,
        homeDir,
        nodeId,
        exportDir,
        env,
      });
      outResult(res, asJson, [
        `[qk backup --export-telemetry] ok=${res.ok} nodeId=${res.manifest.nodeId} files=${res.manifest.files.length}`,
      ]);
      return res.ok ? 0 : 1;
    }
    const retentionRaw = getFlagValue(subArgs, '--retention-days');
    const retentionDays = retentionRaw ? Number(retentionRaw) : 7;
    if (!Number.isFinite(retentionDays) || retentionDays < 1) {
      outResult({ ok: false, reason: 'invalid_retention_days' }, asJson, ['[qk backup] --retention-days must be >= 1']);
      return 2;
    }
    const res = runBackup({
      repoRoot: REPO_ROOT,
      homeDir,
      backupRoot: env.QUANTKIT_BACKUP_DIR,
      retentionDays,
    });
    outResult(res, asJson, [
      `[qk backup] ok=${res.ok} backedUp=${res.backedUp.length} failed=${res.failed.length} pruned=${res.pruned.length}`,
    ]);
    return res.ok ? 0 : 1;
  }

  if (group === 'fleet' && sub === 'sync') {
    const lakeDir = defaultFleetLakeDir(env);
    const ledgerPath = env.QUANTKIT_EXPERIMENT_LEDGER || path.join(REPO_ROOT, 'data', 'experiment-ledger.jsonl');
    const syncRes = await runFleetSync({ repoRoot: REPO_ROOT, lakeDir, env });
    const normRes = normalizeFleetTelemetry({ lakeDir });
    const dossierRes = buildResearchDossier({
      events: normRes.events,
      nodeSummaries: normRes.nodeSummaries,
      lakeDir,
      ledgerPath,
    });
    let triageRes = { ok: false, alertsSent: [], issuesCreated: [], issuesFailed: [], error: 'uninitialized' };
    try {
      triageRes = await dispatchFleetTriage({
        dossier: dossierRes.dossier,
        syncNodes: syncRes.nodes,
        env,
      });
    } catch (err) {
      triageRes = {
        ok: false,
        alertsSent: [],
        issuesCreated: [],
        issuesFailed: [],
        error: err instanceof Error ? err.message : 'triage_dispatch_failed',
      };
    }
    const payload = {
      ok: syncRes.ok,
      sync: syncRes,
      eventsCount: normRes.events.length,
      normalizedPath: normRes.normalizedPath,
      dossierPath: dossierRes.dossierPath,
      dossierBytes: dossierRes.byteLength,
      fastTrackBugsP0: dossierRes.dossier.fastTrackBugsP0.length,
      statDriftClusters: dossierRes.dossier.statDriftClusters.length,
      nearMissClusters: dossierRes.dossier.nearMissClusters.length,
      triage: triageRes,
    };
    outResult(payload, asJson, [
      `[qk fleet sync] ok=${payload.ok} nodes=${syncRes.nodes.length} events=${payload.eventsCount} bugsP0=${payload.fastTrackBugsP0} statDrift=${payload.statDriftClusters} nearMiss=${payload.nearMissClusters} alerts=${triageRes.alertsSent.length} issues=${triageRes.issuesCreated.length} dossierBytes=${payload.dossierBytes}`,
    ]);
    return syncRes.ok ? 0 : 1;
  }

  if (group === 'rd') {
    const lakeDir = defaultFleetLakeDir(env);
    const ledgerPath = env.QUANTKIT_EXPERIMENT_LEDGER || path.join(REPO_ROOT, 'data', 'experiment-ledger.jsonl');
    if (sub === 'digest') {
      const asMarkdown = rest.includes('--markdown');
      const writeDaily = rest.includes('--write-daily');
      const normRes = normalizeFleetTelemetry({ lakeDir });
      const { dossier, dossierPath, byteLength } = buildResearchDossier({
        events: normRes.events,
        nodeSummaries: normRes.nodeSummaries,
        lakeDir,
        ledgerPath,
      });
      const canary = buildCanaryComparison(normRes.nodeSummaries);
      const markdown = renderDigestMarkdown(dossier, canary);
      let dailyPath = null;
      if (writeDaily) {
        const outDir = path.join(path.resolve(lakeDir), 'dossiers');
        fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
        dailyPath = path.join(outDir, `daily-${new Date().toISOString().slice(0, 10)}.md`);
        fs.writeFileSync(dailyPath, markdown, { mode: 0o600 });
      }
      if (asMarkdown && !asJson) {
        console.log(markdown);
        return 0;
      }
      outResult({ ok: true, dossierPath, dailyPath, byteLength, dossier, canary }, asJson, [markdown.trimEnd()]);
      return 0;
    }

    if (sub === 'record-experiment') {
      const kit = getFlagValue(rest, '--kit') || 'polykit';
      const strategyArm = getFlagValue(rest, '--arm') || '';
      const verdict = getFlagValue(rest, '--verdict') || '';
      const hypothesis = getFlagValue(rest, '--hypothesis') || '';
      const notes = getFlagValue(rest, '--notes') || '';
      const experimentId = getFlagValue(rest, '--id') || undefined;
      if (!strategyArm || !verdict || !hypothesis) {
        outResult(
          { ok: false, reason: 'missing_required_flags' },
          asJson,
          ['Usage: qk rd record-experiment --kit <kit> --arm <arm> --verdict <PASS|FAIL|COOLDOWN|SHADOW_RUNNING> --hypothesis "<text>"'],
        );
        return 2;
      }
      try {
        const entry = recordExperiment({ ledgerPath, experimentId, kit, strategyArm, hypothesis, verdict, notes });
        outResult({ ok: true, ledgerPath, entry }, asJson, [
          `[qk rd record-experiment] recorded ${entry.experimentId} (${entry.kit}/${entry.strategyArm} -> ${entry.verdict})`,
        ]);
        return 0;
      } catch (err) {
        outResult({ ok: false, reason: err instanceof Error ? err.message : 'record_failed' }, asJson, [
          `[qk rd record-experiment] ${err instanceof Error ? err.message : 'record_failed'}`,
        ]);
        return 2;
      }
    }

    if (sub === 'canary') {
      const normRes = normalizeFleetTelemetry({ lakeDir });
      const controlNodeId = getFlagValue(rest, '--control') || 'node1-local';
      const canary = buildCanaryComparison(normRes.nodeSummaries, { controlNodeId });
      outResult({ ok: true, lakeDir, ...canary }, asJson, [
        `[qk rd canary] control=${canary.control?.nodeId ?? 'none'} canaries=${canary.canaries.length}`,
        ...canary.canaries.map(
          (c) => `- ${c.nodeId} (${c.gitHeadSha}): N=${c.resolvedN} PnL=$${c.realizedPnlUsd} delta=$${c.deltaPnlUsd ?? 'n/a'} ready=${c.readyForPromotion}`,
        ),
      ]);
      return 0;
    }

    outResult({ ok: false, reason: 'unknown_rd_subcommand' }, asJson, [
      'Usage: qk rd <digest|record-experiment|canary> [--json]',
    ]);
    return 2;
  }

  if (group === 'secrets' && sub === 'check') {
    const homeDir = env.HOME || os.homedir();
    const res = auditSecrets({
      configFiles: [
        path.join(homeDir, '.config', 'quantkit', 'alert.json'),
        defaultProviderPath(env),
        path.join(homeDir, '.local', 'share', 'quantkit', 'license.key'),
        path.join(homeDir, '.local', 'share', 'quantkit', 'issuer-private.pem'),
        path.join(homeDir, '.local', 'share', 'polykit-metal', 'api-key.secret'),
        path.join(homeDir, '.local', 'share', 'cashclaw-metal', 'api-key.secret'),
        path.join(homeDir, '.local', 'share', 'hyperforest-metal', 'state', 'api-key.secret'),
      ],
      repoRoots: [REPO_ROOT],
      env,
    });
    const warning = res.checked === 0 ? 'no_secret_files_found' : null;
    outResult({ ...res, warning }, asJson, [
      `[qk secrets check] ok=${res.ok} checked=${res.checked}${warning ? ` warning=${warning}` : ''}`,
      ...res.results.map((r) => `- ${r.filePath}: ${r.ok ? 'OK' : r.reason}`),
    ]);
    return res.ok ? 0 : 1;
  }

  if (group === 'setup') {
    if (asJson) {
      const hw = await detectHardwareProfile();
      const cfg = readProviderConfig(env);
      outResult({
        ok: true,
        hardware: hw,
        provider: cfg ? { brain: cfg.brain, provider: cfg.provider ?? null, hasApiKey: Boolean(cfg.apiKey), configuredAt: cfg.configuredAt ?? null } : null,
      }, true, []);
      return 0;
    }
    const res = await runFirstRunBootstrap({
      env,
      force: true,
      licensePath,
      machineHash,
      activateFn: activateLicenseKey,
      readLicenseFn: readAndVerifyLocalLicense,
    });
    return res.ok ? 0 : 1;
  }

  if (group === 'canvas' || group === 'tui') {
    const subArgs = [sub, ...rest].filter(Boolean);
    return await launchCanvas(subArgs, null);
  }

  if (group === 'claim') {
    const code = sub && !sub.startsWith('--') ? sub : getFlagValue(argv, '--code');
    const apiUrl = getFlagValue(argv, '--url') || env.QUANTKIT_PORTAL_URL || DEFAULT_PORTAL_API_URL;
    const nodeId = getFlagValue(argv, '--node-id');
    const res = await claimLicenseCode({ code, apiUrl, nodeId, env, licensePath, machineHash });
    outResult(res, asJson, res.ok
      ? [`[qk claim] OK tier=${res.tier} kits=${res.kits.join(',')} nodeId=${res.nodeId} fleet=${res.fleetJoined ? 'JOINED' : 'SKIPPED'}`]
      : [`[qk claim] FAILED: ${res.reason}`]);
    return res.ok ? 0 : 1;
  }

  if (group === 'login') {
    const portalUrl = getFlagValue(argv, '--url') || env.QUANTKIT_PORTAL_URL || DEFAULT_PORTAL_API_URL;
    outResult({ ok: true, portalUrl, hint: `Open ${portalUrl} -> redeem coupon -> run: qk claim <CODE>` }, asJson, [
      `[qk login] Mở trình duyệt tại: ${portalUrl}`,
      '           Nhập mã giảm giá (vd: MYTHO100) để nhận Claim Code, rồi chạy:',
      '           qk claim QK-XXXX-XXXX-XXXX',
    ]);
    return 0;
  }

  if (group === 'metal' && sub === 'setup-m1max') {
    const ramGb = Number(getFlagValue(rest, '--ram')) || Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
    const modelDir = path.join(env.HOME || os.homedir(), '.local', 'share', 'quantkit', 'models');
    const modelUrl = selectGgufUrlForRam(ramGb, env);
    if (!/^https:\/\/[^\s]+$/i.test(modelUrl)) {
      outResult({ ok: false, reason: 'invalid_model_url_https_required' }, asJson, ['[qk metal] FAILED: model URL must be https://']);
      return 1;
    }
    fs.mkdirSync(modelDir, { recursive: true, mode: 0o700 });
    const modelPath = path.join(modelDir, path.basename(modelUrl.split('?')[0]) || 'qwen4.gguf');
    const partPath = `${modelPath}.part`;
    if (!fs.existsSync(modelPath) && env.QUANTKIT_SKIP_MODEL_DOWNLOAD !== '1') {
      const dl = spawnSync('curl', ['-fL', '-C', '-', '-o', partPath, '--', modelUrl], { stdio: 'inherit' });
      if (dl.status === 0 && fs.existsSync(partPath)) {
        fs.renameSync(partPath, modelPath);
      }
    }
    writeProviderConfig0600(defaultProviderPath(env), {
      mode: 'local-metal',
      brain: 'local-metal',
      endpoint: 'http://127.0.0.1:8090/v1',
      modelPath,
      configuredAt: new Date().toISOString(),
    });
    const ld = fs.existsSync(modelPath) ? installLlamaServerLaunchd({ env, modelPath }) : { ok: false, reason: 'model_pending' };
    outResult({ ok: true, ramGb, modelPath, launchd: ld }, asJson, [
      `[qk metal] M1 Max configured (${ramGb}GB) -> ${ld.ok ? `LaunchAgent :8090 (${ld.bootstrapped ? 'BOOTSTRAPPED' : 'PLIST_SAVED'})` : ld.reason}`,
    ]);
    return 0;
  }

  if (group === 'kit' && sub === 'install') {
    const targetKit = rest[0];
    const res = installAddonKit({ kitId: targetKit, repoRoot: REPO_ROOT, env });
    outResult(res, asJson, [
      res.ok
        ? `[qk kit install] ${res.kit} -> ${res.note || res.reason || 'READY'}`
        : `[qk kit install] FAILED: ${res.reason}`,
    ]);
    return res.ok ? 0 : 1;
  }

  if (group === 'doctor') {
    const lic = readAndVerifyLocalLicense({ licensePath, machineHash });
    const kits = loadKitManifests();
    const manifestsOk = kits.every(({ data }) => validateKitManifest(data).length === 0);
    const providerCfg = readProviderConfig(env);
    // Backend :8090 must be UP and pass a real inference probe (not just .ok on /health).
    // The gateway :8091 returns HTTP 200 even when its backend is down, so gateway health
    // also requires backend up + a successful inference probe through the gateway.
    async function probeInference(baseUrl, token) {
      try {
        const res = await fetch(`${baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}`, 'x-api-key': token } : {}),
          },
          body: JSON.stringify({ model: 'llama', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
          signal: AbortSignal.timeout(5000),
        });
        return res.ok;
      } catch { return false; }
    }
    const homeDir = env.HOME || os.homedir();
    const sharedKeyFile = env.QUANTKIT_API_KEY_FILE || path.join(homeDir, '.local', 'share', 'polykit-metal', 'api-key.secret');
    const sharedToken = fs.existsSync(sharedKeyFile) ? fs.readFileSync(sharedKeyFile, 'utf8').trim() : '';
    const metalHealth = await fetch('http://127.0.0.1:8090/health', { signal: AbortSignal.timeout(1200) })
      .then((r) => r.ok)
      .catch(() => false);
    const metalInference = metalHealth ? await probeInference('http://127.0.0.1:8090', sharedToken) : false;
    const gwHealth = await fetch('http://127.0.0.1:8091/gateway/health', { signal: AbortSignal.timeout(1200) })
      .then(async (r) => {
        if (!r.ok) return false;
        const data = await r.json().catch(() => null);
        return data?.gateway === 'up' && data?.backend === 'up';
      })
      .catch(() => false);
    const gwInference = gwHealth ? await probeInference('http://127.0.0.1:8091', sharedToken) : false;
    const metalOk = metalHealth && metalInference;
    const gwOk = gwHealth && gwInference;
    const brain = providerCfg?.mode ?? providerCfg?.brain ?? (metalOk ? 'local-metal' : 'unconfigured');
    const brainReady = brain === 'observer' || brain === 'cloud-byok' ? true : metalOk;
    const bundledDaemon = fs.existsSync(path.join(REPO_ROOT, 'scripts', 'polykit-metal', 'poly-daemon-bundle.mjs'));
    const shadowBinaries = ['/opt/homebrew/bin/qk', '/usr/local/bin/qk'].filter((p) => {
      try { return fs.existsSync(p); } catch { return false; }
    });
    const realSelf = (() => { try { return fs.realpathSync(__filename); } catch { return __filename; } })();
    const runtimeMode = realSelf.includes(`${path.sep}quantkit${path.sep}releases${path.sep}`) ? 'ota-current' : 'dev-repo';
    const report = {
      ok: lic.allowEntries && manifestsOk && brainReady,
      brain,
      bundledDaemon,
      runtimeMode,
      shadowBinaries,
      license: { status: lic.status, tier: lic.claims?.tier ?? null, allowEntries: lic.allowEntries, closeOnly: lic.closeOnly },
      manifestsOk,
      metal8090: metalOk,
      qosGateway8091: gwOk,
      metalInference,
      gwInference,
      inferenceProbe: metalInference && gwInference,
    };
    const humanLines = [
      `[qk doctor] brain=${brain} | runtime=${runtimeMode} | license=${lic.status} (tier=${lic.claims?.tier ?? 'none'}) | manifests=${manifestsOk ? 'OK' : 'ERR'} | :8090=${metalOk ? 'UP' : 'DOWN'} | :8091=${gwOk ? 'UP' : 'OPT'}`,
    ];
    if (shadowBinaries.length > 0) {
      humanLines.push(`[qk doctor] WARN: shadow binary detected (${shadowBinaries.join(', ')}) — run \`brew uninstall qk\` to prevent PATH shadowing.`);
    }
    outResult(report, asJson, humanLines);
    return report.ok ? 0 : lic.allowEntries ? 1 : lic.exitCode;
  }

  if (!group && process.stdin.isTTY && !asJson && !argv.includes('--help') && !argv.includes('-h')) {
    await runFirstRunBootstrap({
      env,
      force: false,
      licensePath,
      machineHash,
      activateFn: activateLicenseKey,
      readLicenseFn: readAndVerifyLocalLicense,
    });
    return await launchCanvas(['--mode', 'war-room'], null);
  }

  outResult({ usage: 'qk [setup|canvas|tui|auth|kit|poly|cashclaw|hyperforest|fleet|rd|kill-all|revive-all|alert|backup|secrets|doctor] [--json]' }, asJson, [
    'QuantKit CLI (qk) — Multi-Kit Solo High Quant Platform',
    '  qk                                       Smart First-Run Setup + open War Room Binh Phap TUI',
    '  qk setup [--json]                        Re-run hardware/AI Brain/license setup wizard',
    '  qk canvas | tui [--kit admin|poly|hyperforest|cashclaw] [--mode non-quant|quant|war-room] [--once] [--compact] [--lang bi|vi|en] [--sop 1-5] [--cols N] [--rows N]',
    '  qk poly|hyperforest|cashclaw canvas [--mode non-quant|quant|--quant] [--once] [--compact] [--lang bi|vi|en] [--sop 1-5] [--cols N] [--rows N]',
    '  qk auth activate <key-or-file> [--json]',
    '  qk auth status [--kit <id>] [--json]',
    '  qk auth machine-id [--json]',
    '  qk kit list | validate [--json]',
    '  qk poly daemon <start|stop|status> | hud [--once]',
    '  qk cashclaw <subcmd> [args...]',
    '  qk hyperforest <status|doctor|hud|start|stop|...> [args...]',
    '  qk kill-all [--remote <ssh-target>] [--reason <text>] [--json]',
    '  qk revive-all [--remote <ssh-target>] [--json]',
    '  qk alert <test|send> [--event <EVENT>] [--message <text>] [--json]',
    '  qk backup [--retention-days <N>] [--json]',
    '  qk secrets check [--json]',
    '  qk doctor [--json]',
  ]);
  return 0;
}

function isMainEntry(argv1, selfFile) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(selfFile);
  } catch {
    return path.resolve(argv1) === path.resolve(selfFile);
  }
}

if (isMainEntry(process.argv[1], __filename)) {
  runQkCli().then((code) => process.exit(code));
}
