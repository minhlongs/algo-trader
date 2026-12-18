#!/usr/bin/env node
/**
 * poly-quant-daemon.mjs — Direct Qwen4 :8090 Quant Daemon (0 CLI shell, 100% Paper Mode).
 *
 * Replaces the Claude Code CLI TUI trading loop (`polykit-metal ui`) with a single-process
 * deterministic TypeScript quant engine (`PolyRealtimeStreamer`) talking directly to local
 * Qwen4-35B-A3B (`http://127.0.0.1:8090/v1`) over HTTP JSON:
 *   - 100% Paper Mode (`LIVE_TRADING_ENABLED=false`)
 *   - 100% Maker-Only default (`makerOnly: true`, 0%-fee resting Maker Ambushes)
 *   - Hold-to-resolution / TP-only (`disableMtmStopLoss: true`, zero MTM whipsaw stop-losses)
 *   - Anchor-arm active gating (`barrier-vol-quant`, `cross-venue-price-transfer`,
 *     `negrisk-structural-arb`, `weather-metar`; all other arms stay shadow-only)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultLicensePath, readAndVerifyLocalLicense } from '../quantkit/ed25519-license-runtime.mjs';
import { sendAlert } from '../quantkit/qk-alert.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_ANCHOR_ARMS = Object.freeze([
  'barrier-vol-quant',
  'cross-venue-price-transfer',
  'weather-metar',
]);

function parseFiniteNum(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ALLOWED_BYOK_HOSTS = new Set([
  'openrouter.ai',
  'api.openai.com',
  'api.anthropic.com',
  'api.deepseek.com',
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'generativelanguage.googleapis.com',
]);

const BYOK_PROVIDER_DEFAULTS = {
  openrouter: { url: 'https://openrouter.ai/api/v1', model: 'qwen/qwen3-30b-a3b' },
  openai: { url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  anthropic: { url: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5' },
  deepseek: { url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  dashscope: { url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
};

function readByokProviderConfig(env = process.env) {
  const home = env.HOME || os.homedir();
  const cfgPath = env.QUANTKIT_PROVIDER_CONFIG || path.join(home, '.config', 'quantkit', 'provider.json');
  try {
    if (!fs.existsSync(cfgPath)) return null;
    const st = fs.lstatSync(cfgPath);
    if (!st.isFile() || st.isSymbolicLink() || ((st.mode & 0o077) !== 0)) return null;
    const data = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export function resolveInstalledRuntimeVersion(env = process.env, scriptDir = __dirname) {
  const envVer = String(env.QUANTKIT_VERSION || '').trim();
  if (envVer) return envVer;
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const candidates = [
    path.resolve(scriptDir, '..', '..', 'VERSION'),
    path.join(stateDir, 'current', 'VERSION'),
  ];
  for (const vf of candidates) {
    try {
      if (fs.existsSync(vf)) {
        const v = fs.readFileSync(vf, 'utf8').trim();
        if (v) return v;
      }
    } catch {
      // Non-fatal version lookup
    }
  }
  return undefined;
}

export function resolveQuantDaemonConfig(env = process.env) {
  const repoRoot = path.resolve(env.POLYKIT_REPO_ROOT || path.resolve(__dirname, '..', '..'));
  const dataHome = path.resolve(
    env.POLYKIT_DATA_HOME || path.join(env.HOME || os.homedir(), '.local', 'share', 'polykit-metal'),
  );
  const stateDir = path.resolve(env.POLYKIT_STATE_DIR || path.join(dataHome, 'state'));
  const isStandaloneBundle = fs.existsSync(path.join(__dirname, 'poly-daemon-bundle.mjs'));
  const defaultPort = isStandaloneBundle ? 8090 : 8091;
  const gatewayPort = Math.trunc(parseFiniteNum(env.POLYKIT_GATEWAY_PORT, defaultPort));
  const explicitPort = env.POLYKIT_PORT !== undefined && String(env.POLYKIT_PORT).trim() !== ''
    ? Math.trunc(parseFiniteNum(env.POLYKIT_PORT, gatewayPort))
    : gatewayPort;
  if (explicitPort < 1 || explicitPort > 65535) {
    throw new Error(`Quant daemon port out of range: ${explicitPort}`);
  }
  const host = String(env.POLYKIT_HOST || '127.0.0.1').trim();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Quant daemon llm host must stay loopback, received ${host}`);
  }

  const byokCfg = readByokProviderConfig(env);
  const cfgMode = byokCfg ? String(byokCfg.mode || byokCfg.brain || '').trim().toLowerCase() : '';
  const useByok = !env.POLYKIT_DAEMON_LLM_URL && cfgMode === 'cloud-byok';
  const byokDefaults = useByok ? (BYOK_PROVIDER_DEFAULTS[String(byokCfg.provider || 'openrouter').toLowerCase()] || BYOK_PROVIDER_DEFAULTS.openrouter) : null;
  const llmUrl = String(
    env.POLYKIT_DAEMON_LLM_URL || (useByok ? (byokCfg.baseUrl || byokDefaults.url) : `http://${host}:${explicitPort}/v1`),
  ).replace(/\/+$/, '');

  let parsedUrl;
  try {
    parsedUrl = new URL(llmUrl);
  } catch {
    throw new Error(`Invalid quant daemon llmUrl: ${llmUrl}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Quant daemon llmUrl protocol must be http/https, received ${parsedUrl.protocol}`);
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsedUrl.hostname);
  const isAllowedByok = parsedUrl.protocol === 'https:' && ALLOWED_BYOK_HOSTS.has(parsedUrl.hostname.toLowerCase());
  if (!isLoopback && !isAllowedByok) {
    throw new Error(`Quant daemon llmUrl host must be loopback or allowlisted HTTPS BYOK provider, received ${parsedUrl.hostname}`);
  }
  const llmModel = String(
    env.POLYKIT_DAEMON_MODEL || (useByok ? (byokCfg.model || byokDefaults.model) : 'Qwen4-35B-A3B'),
  ).trim();
  const byokApiKey = useByok && typeof byokCfg.apiKey === 'string' ? byokCfg.apiKey.trim() : '';
  const apiKeyFile = path.resolve(env.POLYKIT_API_KEY_FILE || path.join(dataHome, 'api-key.secret'));
  const repoDb = path.join(repoRoot, 'data', 'paper-trades.db');
  const dbPath = path.resolve(env.PAPER_TRADES_DB || (fs.existsSync(path.dirname(repoDb)) ? repoDb : path.join(dataHome, 'paper-trades.db')));
  const handoffPath = path.resolve(env.POLY_HANDOFF_PATH || path.join(repoRoot, 'data', 'poly-next-input.json'));
  const anchorArmsRaw = String(env.POLYKIT_DAEMON_ANCHOR_ARMS || '').trim();
  const activeAnchorArms = anchorArmsRaw
    ? anchorArmsRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [...DEFAULT_ANCHOR_ARMS];

  return {
    repoRoot,
    dataHome,
    stateDir,
    llmUrl,
    llmModel,
    byokApiKey,
    apiKeyFile,
    dbPath,
    handoffPath,
    pidPath: path.join(stateDir, 'quant-daemon.pid'),
    logPath: path.join(stateDir, 'quant-daemon.log'),
    heartbeatPath: path.join(stateDir, 'quant-daemon.json'),
    pausePath: path.join(stateDir, 'quant-daemon.pause'),
    epochPath: path.join(stateDir, 'quant-daemon-epoch.json'),
    licensePath: defaultLicensePath(env),
    maxMarkets: Math.max(10, Math.trunc(parseFiniteNum(env.POLYKIT_DAEMON_MAX_MARKETS, 60))),
    minEdge: Math.max(0.03, parseFiniteNum(env.POLYKIT_DAEMON_MIN_EDGE, 0.05)),
    minConfidence: Math.max(0.5, parseFiniteNum(env.POLYKIT_DAEMON_MIN_CONF, 0.62)),
    bankrollUsd: Math.max(100, parseFiniteNum(env.POLYKIT_DAEMON_BANKROLL_USD, 1000)),
    activeAnchorArms,
    runtimeVersion: resolveInstalledRuntimeVersion(env, __dirname),
  };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readDaemonPid(pidPath) {
  try {
    if (!fs.existsSync(pidPath)) return null;
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    return isPidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

function readApiKeySilent(apiKeyFile) {
  try {
    if (!apiKeyFile || !fs.existsSync(apiKeyFile)) return '';
    return fs.readFileSync(apiKeyFile, 'utf8').trim();
  } catch {
    return '';
  }
}

async function loadRuntimeModules(repoRoot) {
  const bundled = path.join(__dirname, 'poly-daemon-bundle.mjs');
  if (fs.existsSync(bundled)) {
    const mod = await import(pathToFileURL(bundled).href);
    return {
      PolyRealtimeStreamer: mod.PolyRealtimeStreamer,
      SqlitePaperStore: mod.SqlitePaperStore,
      createPolyDaemonExecutionRuntime: mod.createPolyDaemonExecutionRuntime ?? null,
    };
  }
  const distStreamer = path.join(repoRoot, 'dist', 'desk', 'paper-recorder', 'poly-realtime-streamer.js');
  const distStore = path.join(repoRoot, 'dist', 'desk', 'paper-recorder', 'sqlite-paper-store.js');
  const distWiring = path.join(repoRoot, 'dist', 'desk', 'polymarket', 'poly-live-daemon-wiring.js');
  if (fs.existsSync(distStreamer) && fs.existsSync(distStore)) {
    const [streamerMod, storeMod, wiringMod] = await Promise.all([
      import(pathToFileURL(distStreamer).href),
      import(pathToFileURL(distStore).href),
      fs.existsSync(distWiring) ? import(pathToFileURL(distWiring).href) : Promise.resolve(null),
    ]);
    return {
      PolyRealtimeStreamer: streamerMod.PolyRealtimeStreamer,
      SqlitePaperStore: storeMod.SqlitePaperStore,
      createPolyDaemonExecutionRuntime: wiringMod?.createPolyDaemonExecutionRuntime ?? null,
    };
  }
  const srcStreamer = path.join(repoRoot, 'src', 'desk', 'paper-recorder', 'poly-realtime-streamer.ts');
  const srcStore = path.join(repoRoot, 'src', 'desk', 'paper-recorder', 'sqlite-paper-store.ts');
  const srcWiring = path.join(repoRoot, 'src', 'desk', 'polymarket', 'poly-live-daemon-wiring.ts');
  const [streamerMod, storeMod, wiringMod] = await Promise.all([
    import(pathToFileURL(srcStreamer).href),
    import(pathToFileURL(srcStore).href),
    fs.existsSync(srcWiring) ? import(pathToFileURL(srcWiring).href) : Promise.resolve(null),
  ]);
  return {
    PolyRealtimeStreamer: streamerMod.PolyRealtimeStreamer,
    SqlitePaperStore: storeMod.SqlitePaperStore,
    createPolyDaemonExecutionRuntime: wiringMod?.createPolyDaemonExecutionRuntime ?? null,
  };
}

export async function cmdRun(cfg) {
  const requestedMode = String(process.env.POLYKIT_EXECUTION_MODE || 'paper').trim().toLowerCase();
  const executionMode = requestedMode === 'live' && process.env.LIVE_TRADING_ENABLED === 'true' ? 'live' : 'paper';
  if (executionMode !== 'live') {
    process.env.LIVE_TRADING_ENABLED = 'false';
  }
  const globalKillFlagPath = path.resolve(
    process.env.QUANTKIT_KILL_ALL_FLAG || path.join(os.homedir(), '.local', 'share', 'quantkit', 'KILL_ALL.flag'),
  );
  fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  if (cfg.epochPath && !fs.existsSync(cfg.epochPath)) {
    const epochNow = Date.now();
    fs.writeFileSync(
      cfg.epochPath,
      `${JSON.stringify({ cleanEpochSinceMs: epochNow, startedAt: new Date(epochNow).toISOString(), label: 'maker-only-v1' }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
  const existing = readDaemonPid(cfg.pidPath);
  if (existing && existing !== process.pid) {
    console.log(`[poly-quant-daemon] already running (pid=${existing})`);
    return;
  }
  fs.writeFileSync(cfg.pidPath, `${process.pid}\n`, { mode: 0o600 });
  const cleanupPid = () => {
    try {
      if (fs.existsSync(cfg.pidPath) && Number(fs.readFileSync(cfg.pidPath, 'utf8').trim()) === process.pid) {
        fs.unlinkSync(cfg.pidPath);
      }
    } catch { /* ignore */ }
  };
  process.on('exit', cleanupPid);

  const { PolyRealtimeStreamer, SqlitePaperStore, createPolyDaemonExecutionRuntime } = await loadRuntimeModules(cfg.repoRoot);
  const store = new SqlitePaperStore(cfg.dbPath);
  const apiKey = cfg.byokApiKey || readApiKeySilent(cfg.apiKeyFile);
  const execRuntime = createPolyDaemonExecutionRuntime
    ? createPolyDaemonExecutionRuntime({
        repoRoot: cfg.repoRoot,
        executionMode,
        liveTradingEnabled: process.env.LIVE_TRADING_ENABLED === 'true',
        globalKillFlagPath,
        licenseCheck: () => {
          const lic = readAndVerifyLocalLicense({ licensePath: cfg.licensePath, requiredKit: 'polykit' });
          return { allowEntries: Boolean(lic.allowEntries), reason: String(lic.reason || lic.status) };
        },
      })
    : null;

  if (execRuntime && executionMode === 'live') {
    const reconcileRes = await execRuntime.reconcileStartup();
    if (reconcileRes && !reconcileRes.ok) {
      void sendAlert({
        event: 'RECONCILE_DRIFT',
        message: `PolyKit startup reconcile drift: reason=${reconcileRes.reason} orphaned=${reconcileRes.orphanedExchangeOrders.length} driftTokens=${reconcileRes.positionDriftTokens.length}`,
      });
    }
  }

  let lastKillAlerted = false;
  let killCancelConfirmed = false;
  let lastLicenseLogMs = 0;
  let lastCloseOnlyLogMs = 0;
  const applyLicenseGate = () => {
    const globalKilled = fs.existsSync(globalKillFlagPath);
    const lic = readAndVerifyLocalLicense({ licensePath: cfg.licensePath, requiredKit: 'polykit' });
    if (globalKilled) {
      if (!fs.existsSync(cfg.pausePath)) {
        fs.writeFileSync(cfg.pausePath, `${new Date().toISOString()} global-kill-switch\n`, { mode: 0o600 });
      }
      if (!lastKillAlerted) {
        lastKillAlerted = true;
        console.warn(`[poly-quant-daemon] global KILL_ALL.flag active (${globalKillFlagPath}) — entries paused & emergencyCancelAll triggered`);
        void sendAlert({ event: 'KILL_SWITCH', message: `PolyKit paused on KILL_ALL.flag (${globalKillFlagPath})` });
      }
      if (!killCancelConfirmed) {
        void Promise.resolve(execRuntime?.emergencyCancelAll('global_kill_all_flag')).then((res) => {
          if (!res || res.ok) killCancelConfirmed = true;
        });
      }
      return;
    }
    lastKillAlerted = false;
    killCancelConfirmed = false;
    if (!lic.allowEntries) {
      // Preserve an existing manual user pause so restoring a license never clears manual pause
      if (!fs.existsSync(cfg.pausePath)) {
        fs.writeFileSync(cfg.pausePath, `${new Date().toISOString()} license-close-only:${lic.status}\n`, { mode: 0o600 });
      }
      const now = Date.now();
      if (now - lastCloseOnlyLogMs >= 60_000) {
        lastCloseOnlyLogMs = now;
        console.warn(`[poly-quant-daemon] license ${lic.status} (${lic.reason}) — safe close-only mode active`);
      }
    } else {
      try {
        if (fs.existsSync(cfg.pausePath)) {
          const content = fs.readFileSync(cfg.pausePath, 'utf8');
          if (content.includes('license-close-only:') || content.includes('global-kill-switch')) {
            fs.unlinkSync(cfg.pausePath);
          }
        }
      } catch { /* non-fatal */ }
      const now = Date.now();
      if (now - lastLicenseLogMs >= 60_000) {
        lastLicenseLogMs = now;
        console.log(`[poly-quant-daemon] license status=${lic.status} tier=${lic.claims?.tier ?? 'unknown'}${lic.graceDaysLeft !== null ? ` graceDaysLeft=${lic.graceDaysLeft}` : ''}`);
      }
    }
  };
  applyLicenseGate();
  // Poll KILL_ALL.flag every 5s for fast emergency halt + cancelAll
  const licenseTimer = setInterval(applyLicenseGate, 5_000);
  licenseTimer.unref?.();

  console.log(
    `[poly-quant-daemon] starting pid=${process.pid} ver=${cfg.runtimeVersion || 'dev'} mode=${executionMode === 'live' ? 'live-2lock-maker-only' : '100%-paper-maker-only'} router=${execRuntime ? execRuntime.mode : 'unwired'} llm=${cfg.llmUrl} model=${cfg.llmModel} anchors=${cfg.activeAnchorArms.join(',')}`,
  );
  const streamer = new PolyRealtimeStreamer(store, {
    llmUrl: cfg.llmUrl,
    llmModel: cfg.llmModel,
    llmApiKey: apiKey,
    makerOnly: true,
    disableMtmStopLoss: true,
    activeAnchorArms: cfg.activeAnchorArms,
    heartbeatFile: cfg.heartbeatPath,
    pauseFile: cfg.pausePath,
    handoffPath: cfg.handoffPath,
    maxMarkets: cfg.maxMarkets,
    minEdge: cfg.minEdge,
    minConfidence: cfg.minConfidence,
    bankrollUsd: cfg.bankrollUsd,
    runtimeVersion: cfg.runtimeVersion,
  });

  const onUsr1 = () => {
    console.log('[poly-quant-daemon] SIGUSR1 received — running immediate maintenance pass');
    void streamer.triggerMaintenanceNow();
    void execRuntime?.runAutoRedeemPass();
  };
  process.on('SIGUSR1', onUsr1);

  try {
    await streamer.start();
  } finally {
    clearInterval(licenseTimer);
    process.removeListener('SIGUSR1', onUsr1);
    execRuntime?.close();
    store.close();
    cleanupPid();
  }
}

export function cmdStart(cfg) {
  fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  const existing = readDaemonPid(cfg.pidPath);
  if (existing) {
    console.log(`[poly-quant-daemon] already running (pid=${existing})`);
    return { started: false, pid: existing };
  }
  const outFd = fs.openSync(cfg.logPath, 'a', 0o600);
  const child = spawn(process.execPath, ['--no-warnings', __filename, 'run'], {
    cwd: cfg.repoRoot,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: {
      ...process.env,
      LIVE_TRADING_ENABLED: 'false',
      POLYKIT_REPO_ROOT: cfg.repoRoot,
      POLYKIT_STATE_DIR: cfg.stateDir,
    },
  });
  child.unref();
  fs.closeSync(outFd);
  console.log(`[poly-quant-daemon] started pid=${child.pid} log=${cfg.logPath}`);
  return { started: true, pid: child.pid };
}

export function cmdStop(cfg) {
  const pid = readDaemonPid(cfg.pidPath);
  if (!pid) {
    try { if (fs.existsSync(cfg.pidPath)) fs.unlinkSync(cfg.pidPath); } catch { /* ignore */ }
    console.log('[poly-quant-daemon] not running');
    return { stopped: false, pid: null };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch { /* already gone */ }
  console.log(`[poly-quant-daemon] sent SIGTERM to pid=${pid}`);
  return { stopped: true, pid };
}

export function cmdStatus(cfg) {
  const pid = readDaemonPid(cfg.pidPath);
  let heartbeat = null;
  try {
    if (fs.existsSync(cfg.heartbeatPath)) {
      heartbeat = JSON.parse(fs.readFileSync(cfg.heartbeatPath, 'utf8'));
    }
  } catch { /* ignore */ }
  const status = {
    running: Boolean(pid),
    pid,
    mode: '100%-paper-maker-only',
    llmUrl: cfg.llmUrl,
    heartbeatPath: cfg.heartbeatPath,
    heartbeat,
  };
  console.log(JSON.stringify(status, null, 2));
  return status;
}

async function main() {
  const sub = process.argv[2] || 'status';
  const cfg = resolveQuantDaemonConfig(process.env);
  switch (sub) {
    case 'run':
      await cmdRun(cfg);
      break;
    case 'start':
      cmdStart(cfg);
      break;
    case 'stop':
      cmdStop(cfg);
      break;
    case 'status':
      cmdStatus(cfg);
      break;
    default:
      console.log('Usage: poly-quant-daemon <start|stop|status|run>');
      process.exit(2);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
})();

if (isDirectRun) {
  main().catch(async (err) => {
    const msg = err?.message || String(err);
    console.error(`[poly-quant-daemon] ERROR: ${msg}`);
    try {
      await sendAlert({ event: 'DAEMON_CRASH', message: `poly-quant-daemon fatal error: ${msg}` });
    } catch { /* non-fatal */ }
    process.exit(1);
  });
}
