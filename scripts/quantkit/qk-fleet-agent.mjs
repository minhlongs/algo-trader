/**
 * qk-fleet-agent.mjs — 100-Node Pull-OTA & Outbound HTTPS Heartbeat Agent (<= 200 LOC).
 *
 * 100% outbound HTTPS (port 443): works behind NAT, CGNAT, and macOS Firewall Stealth Mode.
 * Zero SQLite locks: reads only `quant-daemon.json`, `poly-blotter.json`, and fleet dossier JSON.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultFleetLakeDir, NODE_ID_RE } from './fleet-sync.mjs';
import { applyCanaryOtaRelease, verifyFileSha256 } from '../polykit-metal/fleet-ota-updater.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_API_URL = 'https://quantkit-fleet.minhlong-rice.workers.dev';
const VERSION_RE = /^(?!\.{1,2}$)[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
const TARBALL_URL_RE = /^https:\/\/(?:github\.com\/minhlongs\/algo-trader\/releases\/download\/qk-v[0-9A-Za-z._-]+|(?:dl\.)?quantkit\.us(?:\/releases)?\/v[0-9A-Za-z._-]+|quantkit-fleet\.minhlong-rice\.workers\.dev\/releases\/v[0-9A-Za-z._-]+)\/[A-Za-z0-9._-]+\.tar\.gz$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

function readJsonSafe(filePath) {
  try { return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null; } catch { return null; }
}

function classifyNetworkError(err) {
  const code = String(err?.cause?.code || err?.code || '').trim();
  const msg = String(err?.cause?.message || err?.message || 'network_error').trim();
  if (code === 'ENOTFOUND' || /ENOTFOUND/i.test(msg)) {
    return { reason: 'dns_enotfound', code: 'ENOTFOUND', transient: true };
  }
  if (['EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return { reason: `network_${code.toLowerCase()}`, code, transient: true };
  }
  return { reason: 'network_fetch_failed', code: code || 'FETCH_ERROR', transient: true };
}

function writeAtomic0600(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

export function defaultFleetAgentConfigPath(env = process.env) {
  const home = env.HOME || os.homedir();
  return path.join(env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit'), 'fleet-agent.json');
}

export function defaultRemoteNodesCachePath(env = process.env) {
  return path.join(defaultFleetLakeDir(env), 'remote-nodes-cache.json');
}

export function readFleetAgentConfig(env = process.env) {
  const cfgPath = env.QUANTKIT_FLEET_AGENT_CONFIG || defaultFleetAgentConfigPath(env);
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    const mode = fs.statSync(cfgPath).mode & 0o777;
    if ((mode & 0o077) !== 0) throw new Error(`insecure_fleet_agent_config_mode:${mode.toString(8)}`);
    fileCfg = readJsonSafe(cfgPath) || {};
  }
  const apiUrl = String(env.QUANTKIT_FLEET_API_URL || fileCfg.apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  const rawId = String(env.QUANTKIT_NODE_ID || fileCfg.nodeId || os.hostname().replace(/\.local$/i, '')).toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  return {
    cfgPath,
    apiUrl,
    nodeId: NODE_ID_RE.test(rawId) ? rawId : 'node-local',
    ingestToken: String(env.QUANTKIT_FLEET_INGEST_TOKEN || fileCfg.ingestToken || '').trim(),
    adminToken: String(env.QUANTKIT_FLEET_ADMIN_TOKEN || fileCfg.adminToken || '').trim(),
    otaEnabled: fileCfg.otaEnabled !== false && env.QUANTKIT_OTA_DISABLED !== '1',
  };
}

export function readInstalledVersion({ stateDir, env = process.env } = {}) {
  const home = env.HOME || os.homedir();
  const base = stateDir || env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const candidates = [
    path.join(base, 'current', 'VERSION'),
    path.resolve(__dirname, '..', '..', 'VERSION'),
  ];
  for (const vf of candidates) {
    try {
      if (fs.existsSync(vf)) {
        const v = fs.readFileSync(vf, 'utf8').trim();
        if (v) return v;
      }
    } catch { /* ignore */ }
  }
  return '0.0.0';
}

export function pruneOldReleases(stateDir, keepCount = 3, activeTarget = null) {
  const releasesDir = path.join(stateDir, 'releases');
  if (!fs.existsSync(releasesDir)) return [];
  const activeReal = activeTarget ? (() => { try { return fs.realpathSync(activeTarget); } catch { return path.resolve(activeTarget); } })() : null;
  let entries = [];
  try {
    entries = fs.readdirSync(releasesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const full = path.join(releasesDir, d.name);
        let mtimeMs = 0;
        let real = full;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        try { real = fs.realpathSync(full); } catch { /* ignore */ }
        return { name: d.name, full, real, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { return []; }
  const removed = [];
  let kept = 0;
  for (const item of entries) {
    if (activeReal && item.real === activeReal) {
      kept += 1;
      continue;
    }
    if (kept < keepCount) {
      kept += 1;
      continue;
    }
    try {
      fs.rmSync(item.full, { recursive: true, force: true });
      removed.push(item.name);
    } catch { /* ignore */ }
  }
  return removed;
}

function resolveRealOsHome() {
  try {
    const info = os.userInfo();
    if (info && typeof info.homedir === 'string' && info.homedir.trim()) {
      return path.resolve(info.homedir);
    }
  } catch { /* passwd entry unavailable */ }
  return null;
}

export function isRealUserHomeForLaunchd(home, env = process.env) {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') return false;
  if (String(env?.QUANTKIT_NO_LAUNCHD ?? process.env.QUANTKIT_NO_LAUNCHD ?? '').trim() === '1') return false;
  if (!home || typeof home !== 'string') return false;
  const resolvedHome = path.resolve(home);
  const realHome = resolveRealOsHome();
  if (!realHome || resolvedHome !== realHome) return false;
  const tmpRoots = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
    .filter(Boolean)
    .map((p) => path.resolve(p));
  if (tmpRoots.some((t) => resolvedHome === t || resolvedHome.startsWith(`${t}${path.sep}`))) return false;
  return true;
}

function defaultKickstartQuantDaemon({ home, env = process.env }) {
  if (!isRealUserHomeForLaunchd(home, env)) return false;
  const label = 'com.polykit.quant-daemon';
  const plistPath = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  if (!fs.existsSync(plistPath)) return false;
  try {
    // Strictly kickstart ONLY com.polykit.quant-daemon — NEVER touch llama-server :8090.
    execFileSync('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function defaultVerifyDaemonHealthy({ polyStateDir, swapStartedAtMs, timeoutMs = 15_000 }) {
  const daemonPath = path.join(polyStateDir, 'quant-daemon.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const snap = readJsonSafe(daemonPath);
    if (snap && Number.isFinite(Number(snap.updatedAtMs)) && Number(snap.updatedAtMs) >= swapStartedAtMs) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

export function buildLocalHeartbeatPayload({ env = process.env, nowMs = Date.now() } = {}) {
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const polyStateDir = env.POLYKIT_STATE_DIR || path.join(home, '.local', 'share', 'polykit-metal', 'state');
  const daemon = readJsonSafe(path.join(polyStateDir, 'quant-daemon.json')) || {};
  const blotter = readJsonSafe(path.join(polyStateDir, 'poly-blotter.json')) || {};
  const dossier = readJsonSafe(path.join(defaultFleetLakeDir(env), 'dossiers', 'latest-research-dossier.json')) || {};
  const cfg = readFleetAgentConfig(env);
  const localSummary = Array.isArray(dossier.nodeSummaries)
    ? dossier.nodeSummaries.find((n) => n && (n.nodeId === cfg.nodeId || n.nodeId === 'node1-local')) || dossier.nodeSummaries[0]
    : null;
  const poly = localSummary?.poly || {};
  const installedVer = readInstalledVersion({ stateDir, env });
  return {
    nodeId: cfg.nodeId,
    version: installedVer !== '0.0.0' ? installedVer : String(daemon.runtimeVersion || env.QUANTKIT_VERSION || '1.2.0'),
    os: `${process.platform}-${process.arch}`,
    mode: String(daemon.mode || 'paper-daemon'),
    equityUsd: daemon.equityUsd ?? null,
    bankrollUsd: daemon.bankrollUsd ?? null,
    realizedPnlUsd: Number(daemon.realizedPnlUsd ?? poly.realizedPnlUsd ?? 0),
    openMtmUsd: Number(blotter.openTotalMtmUsd ?? daemon.openMtmUsd ?? 0),
    openTrades: Number(blotter.openCount ?? daemon.openTrades ?? 0),
    trackedMarkets: Number(daemon.trackedMarkets ?? 0),
    resolvedN: Number(daemon.resolvedN ?? poly.resolvedN ?? 0),
    brier: poly.brier ?? null,
    avgClvBps: poly.avgClvBps ?? null,
    p0Count: Array.isArray(dossier.fastTrackBugsP0) ? dossier.fastTrackBugsP0.length : 0,
    daemonUpdatedAtMs: daemon.updatedAtMs ?? null,
    reportedAtMs: nowMs,
  };
}

export async function pushFleetHeartbeat({ env = process.env, fetchImpl = globalThis.fetch, nowMs = Date.now() } = {}) {
  const cfg = readFleetAgentConfig(env);
  if (!cfg.ingestToken) return { ok: false, reason: 'missing_ingest_token' };
  const payload = buildLocalHeartbeatPayload({ env, nowMs });
  let res;
  try {
    res = await fetchImpl(`${cfg.apiUrl}/v1/fleet/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.ingestToken}` },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    return { ok: false, nodeId: payload.nodeId, ...classifyNetworkError(err) };
  }
  const body = await res.json().catch(() => ({}));
  if (res.ok && typeof body.command === 'string' && body.command) {
    const home = env.HOME || os.homedir();
    const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
    const polyStateDir = env.POLYKIT_STATE_DIR || path.join(home, '.local', 'share', 'polykit-metal', 'state');
    const pausePath = path.join(polyStateDir, 'quant-daemon.pause');
    if (body.command === 'pause' && fs.existsSync(polyStateDir)) {
      writeAtomic0600(pausePath, { pausedAt: new Date(nowMs).toISOString(), reason: 'REMOTE_FLEET_PAUSE', source: 'qk-fleet-agent' });
    } else if (body.command === 'resume' && fs.existsSync(pausePath)) {
      try { fs.unlinkSync(pausePath); } catch { /* ignore */ }
    } else if (body.command === 'kill') {
      const flagPath = env.QUANTKIT_KILL_ALL_FLAG || path.join(stateDir, 'KILL_ALL.flag');
      writeAtomic0600(flagPath, { activatedAt: new Date(nowMs).toISOString(), reason: 'REMOTE_NODE_KILL', source: 'qk-fleet-agent' });
      if (fs.existsSync(polyStateDir)) writeAtomic0600(pausePath, { pausedAt: new Date(nowMs).toISOString(), reason: 'REMOTE_NODE_KILL', source: 'qk-fleet-agent' });
    }
  }
  return { ok: res.ok, status: res.status, nodeId: payload.nodeId, response: body };
}

export async function pollFleetOta({
  env = process.env,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
  manifestOverride = null,
  restartDaemonFn = null,
  verifyDaemonHealthyFn = null,
} = {}) {
  const cfg = readFleetAgentConfig(env);
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const polyStateDir = env.POLYKIT_STATE_DIR || path.join(home, '.local', 'share', 'polykit-metal', 'state');
  let manifest = manifestOverride;
  if (!manifest) {
    let res;
    try {
      res = await fetchImpl(`${cfg.apiUrl}/v1/fleet/manifest`, { method: 'GET' });
    } catch (err) {
      return { ok: false, ...classifyNetworkError(err) };
    }
    if (!res.ok) return { ok: false, status: res.status, reason: 'manifest_fetch_failed' };
    manifest = (await res.json().catch(() => ({})))?.manifest || {};
  }
  if (Array.isArray(manifest.revokedJtis)) {
    const cleanRevoked = manifest.revokedJtis.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 64);
    writeAtomic0600(path.join(stateDir, 'revoked-jtis.json'), cleanRevoked);
  }

  if (manifest.killSwitch === true) {
    const flagPath = env.QUANTKIT_KILL_ALL_FLAG || path.join(stateDir, 'KILL_ALL.flag');
    const payload = { activatedAt: new Date(nowMs).toISOString(), reason: 'REMOTE_FLEET_KILL_SWITCH', source: 'qk-fleet-agent' };
    writeAtomic0600(flagPath, payload);
    if (fs.existsSync(polyStateDir)) writeAtomic0600(path.join(polyStateDir, 'quant-daemon.pause'), { pausedAt: payload.activatedAt, reason: payload.reason, source: payload.source });
    return { ok: true, action: 'kill_switch_activated', flagPath };
  }

  const currentVersion = readInstalledVersion({ stateDir, env });
  const version = String(manifest.version || '').trim();
  const tarballUrl = String(manifest.tarballUrl || '').trim();
  const sha256 = String(manifest.sha256 || '').trim().toLowerCase();
  if (!cfg.otaEnabled || !version || !tarballUrl || !sha256 || version === currentVersion) {
    return { ok: true, action: 'up_to_date', currentVersion, manifestVersion: version || null };
  }
  if (!VERSION_RE.test(version)) return { ok: false, reason: 'invalid_manifest_version' };
  if (!TARBALL_URL_RE.test(tarballUrl)) return { ok: false, reason: 'invalid_manifest_tarball_url' };
  if (!SHA256_RE.test(sha256)) return { ok: false, reason: 'invalid_manifest_sha256' };

  const canaryPct = Number(manifest.canaryPct ?? 100);
  if (canaryPct <= 0) return { ok: true, action: 'canary_held', currentVersion, manifestVersion: version };
  const targetTier = canaryPct <= 1 ? 'canary1pct' : canaryPct <= 10 ? 'canary10pct' : 'full';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-ota-'));
  const tmpTar = path.join(tmpDir, `quantkit-v${version}.tar.gz`);
  const releaseDir = path.join(stateDir, 'releases', version);
  const doRestart = restartDaemonFn || (() => defaultKickstartQuantDaemon({ home, env }));
  const doVerify = verifyDaemonHealthyFn || ((swapStartedAtMs) => defaultVerifyDaemonHealthy({ polyStateDir, swapStartedAtMs }));
  let daemonRestarted = false;
  try {
    let dl;
    try {
      dl = await fetchImpl(tarballUrl);
    } catch (err) {
      return { ok: false, ...classifyNetworkError(err) };
    }
    if (!dl.ok) return { ok: false, reason: `tarball_download_${dl.status}` };
    fs.writeFileSync(tmpTar, Buffer.from(await dl.arrayBuffer()), { mode: 0o600 });
    if (!verifyFileSha256(tmpTar, sha256)) return { ok: false, reason: 'sha256_mismatch' };
    fs.mkdirSync(releaseDir, { recursive: true });
    execFileSync('tar', ['-xzf', tmpTar, '-C', releaseDir, '--strip-components=1'], { stdio: 'pipe' });
    const otaRes = await applyCanaryOtaRelease({
      baseDir: stateDir, version, expectedSha256: sha256, artifactPath: tmpTar, releaseDir,
      nodeId: cfg.nodeId, targetTier,
      healthCheckFn: async (destDir) => {
        if (!fs.existsSync(path.join(destDir, 'scripts', 'quantkit', 'qk.mjs'))) return false;
        const swapStartedAtMs = Date.now();
        daemonRestarted = Boolean(await doRestart());
        if (!daemonRestarted) return true;
        return Boolean(await doVerify(swapStartedAtMs));
      },
    });
    if (otaRes.status === 'ROLLED_BACK' && daemonRestarted) {
      try { await doRestart(); } catch { /* ignore */ }
    }
    const pruned = otaRes.ok && otaRes.status === 'ACTIVATED' ? pruneOldReleases(stateDir, 3, otaRes.activeTarget) : [];
    const action = otaRes.status === 'CANARY_WAIT' ? 'canary_skipped' : (otaRes.ok ? 'ota_applied' : 'ota_failed');
    return { ok: otaRes.ok || otaRes.status === 'CANARY_WAIT', action, releaseDir, daemonRestarted, pruned, otaRes };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function pullFleetNodesCache({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const cfg = readFleetAgentConfig(env);
  if (!cfg.adminToken) return { ok: false, reason: 'missing_admin_token' };
  let res;
  try {
    res = await fetchImpl(`${cfg.apiUrl}/v1/fleet/nodes`, { method: 'GET', headers: { Authorization: `Bearer ${cfg.adminToken}` } });
  } catch (err) {
    return { ok: false, ...classifyNetworkError(err) };
  }
  if (!res.ok) return { ok: false, status: res.status, reason: 'nodes_fetch_failed' };
  const data = await res.json().catch(() => ({}));
  const cachePath = defaultRemoteNodesCachePath(env);
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  writeAtomic0600(cachePath, { updatedAtMs: Date.now(), nodes });
  return { ok: true, count: nodes.length, cachePath };
}

const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function joinFleetAgent({ url, token, nodeId, env = process.env, qkScriptPath, installLaunchd = true } = {}) {
  const apiUrl = String(url || '').trim().replace(/\/+$/, '');
  let parsed;
  try { parsed = new URL(apiUrl); } catch { return { ok: false, reason: 'invalid_url' }; }
  if (parsed.protocol !== 'https:') return { ok: false, reason: 'https_required' };
  const tok = String(token || env.QUANTKIT_FLEET_INGEST_TOKEN || '').trim();
  if (tok.length < 16) return { ok: false, reason: 'invalid_token' };
  const cleanId = String(nodeId || os.hostname().replace(/\.local$/i, '')).toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  if (!NODE_ID_RE.test(cleanId)) return { ok: false, reason: 'invalid_node_id' };
  const cfgPath = env.QUANTKIT_FLEET_AGENT_CONFIG || defaultFleetAgentConfigPath(env);
  writeAtomic0600(cfgPath, { apiUrl, nodeId: cleanId, ingestToken: tok, otaEnabled: true });
  const launchd = installLaunchd ? installFleetAgentLaunchd({ env, qkScriptPath }) : null;
  return { ok: true, nodeId: cleanId, apiUrl, cfgPath, launchd };
}

export function installFleetAgentLaunchd({ env = process.env, qkScriptPath, loadLaunchd = true } = {}) {
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const label = 'com.quantkit.fleet-agent';
  const plistPath = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const logDir = path.join(stateDir, 'logs');
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const otaCurrentQk = path.join(stateDir, 'current', 'scripts', 'quantkit', 'qk.mjs');
  const script = fs.existsSync(otaCurrentQk) ? otaCurrentQk : (qkScriptPath || path.join(__dirname, 'qk.mjs'));
  const argsXml = [process.execPath, '--no-warnings', script, 'agent', 'run', '--json'].map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n');
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>Label</key><string>${label}</string>`,
    `  <key>ProgramArguments</key><array>\n${argsXml}\n  </array>`,
    '  <key>StartInterval</key><integer>120</integer>',
    '  <key>RunAtLoad</key><true/>',
    `  <key>StandardOutPath</key><string>${xmlEscape(path.join(logDir, 'fleet-agent.out.log'))}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(path.join(logDir, 'fleet-agent.err.log'))}</string>`,
    '</dict></plist>',
    '',
  ].join('\n');
  fs.writeFileSync(plistPath, plist, 'utf8');
  let bootstrapped = false;
  if (loadLaunchd && isRealUserHomeForLaunchd(home, env)) {
    const domain = `gui/${process.getuid()}`;
    try { execFileSync('launchctl', ['bootout', `${domain}/${label}`], { stdio: 'ignore' }); } catch { /* not loaded */ }
    try {
      execFileSync('launchctl', ['bootstrap', domain, plistPath], { stdio: 'ignore' });
      bootstrapped = true;
    } catch { /* non-fatal in headless CI */ }
  }
  return { ok: true, label, plistPath, bootstrapped, startIntervalSec: 120 };
}
