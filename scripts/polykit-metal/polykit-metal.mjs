#!/usr/bin/env node
/**
 * polykit-metal.mjs — Turnkey Apple Silicon (M1/M2/M3/M4 Max & Ultra) Local Metal
 * Installer, Optimizer & Autonomous Polymarket Desk Launcher.
 *
 * Zero hardcoded machine paths. Zero external npm runtime dependencies.
 *
 * Commands:
 *   polykit-metal doctor [--json]                  Check Apple Silicon hardware, binaries, model & thermals
 *   polykit-metal setup [--skip-model] [--install-llama]  Provision Spotlight guards, shims, workspace & GGUF
 *   polykit-metal start [--restart]                Start Always-On Gateway (:8091) + Full-Resident Metal (:8090)
 *   polykit-metal restart                          Zero-drop hot-reload Metal (:8090) while Gateway (:8091) holds requests
 *   polykit-metal stop                             Thermal 0W GPU kill-switch (stops Gateway + Metal + desk loop)
 *   polykit-metal status                           Live Gateway/Metal health, RSS GB, swap, thermals & desk scorecard
 *   polykit-metal bench                            Measure cold TTFT, warm sticky-KV ms, decode tok/s & scout speed
 *   polykit-metal ui [--open-terminal]             Run ultra-lean (~2.4k-token) /poly-live Claude Code TUI (/fast)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeMetalServerPlan, detectAppleHardware } from './hardware-profile.mjs';
import {
  evaluateSupervisorPreflight,
  readHandoffSafe,
  sampleHostLoad,
  touchHandoffHeartbeat,
} from './poly-supervisor-preflight.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

export const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1,192.168.0.0/16,10.0.0.0/8,*.local';

export function buildNoProxyValue(existing = '') {
  const required = LOOPBACK_NO_PROXY.split(',');
  const current = String(existing || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of required) {
    if (!current.includes(item)) current.push(item);
  }
  return current.join(',');
}

// Shield this process immediately so Node fetch() never routes 127.0.0.1 through HTTP_PROXY
process.env.NO_PROXY = buildNoProxyValue(process.env.NO_PROXY || process.env.no_proxy || '');
process.env.no_proxy = process.env.NO_PROXY;

export function shQuote(val) {
  return `'${String(val).replace(/'/g, "'\\''")}'`;
}

function safeUsername() {
  try {
    return (os.userInfo().username || 'operator').replace(/[^a-zA-Z0-9._-]/g, '_');
  } catch {
    return 'operator';
  }
}

export function resolveConfig(env = process.env) {
  const home = os.homedir();
  const username = safeUsername();
  const repoRoot = path.resolve(env.POLYKIT_REPO_ROOT || DEFAULT_REPO_ROOT);
  const dataHome = path.resolve(
    env.POLYKIT_DATA_HOME || path.join(home, '.local', 'share', 'polykit-metal'),
  );
  const binDir = path.resolve(env.POLYKIT_BIN_DIR || path.join(home, '.local', 'bin'));
  const stateDir = path.resolve(
    env.POLYKIT_STATE_DIR || path.join(home, '.local', 'share', 'polykit-metal', 'state'),
  );
  const rawPort = Number(env.POLYKIT_PORT) || 8090;
  const port = rawPort >= 1 && rawPort <= 65535 ? rawPort : 8090;
  const defaultGwPort = port < 65535 ? port + 1 : port - 1;
  const rawGwPort = Number(env.POLYKIT_GATEWAY_PORT) || defaultGwPort;
  const gatewayPort =
    rawGwPort >= 1 && rawGwPort <= 65535 && rawGwPort !== port ? rawGwPort : defaultGwPort;
  const host = '127.0.0.1';
  const remoteUrl = (env.POLYKIT_REMOTE_URL || '').trim();
  const isRemoteEndpoint = Boolean(remoteUrl);
  const backendUrl = `http://${host}:${port}`;
  const gatewayUrl = `http://${host}:${gatewayPort}`;

  return {
    home,
    username,
    repoRoot,
    dataHome,
    binDir,
    stateDir,
    host,
    port,
    gatewayPort,
    backendUrl,
    gatewayUrl,
    isRemoteEndpoint,
    baseUrl: isRemoteEndpoint ? remoteUrl.replace(/\/+$/, '') : gatewayUrl,
    modelDir: path.resolve(env.POLYKIT_MODEL_DIR || path.join(dataHome, 'models')),
    legacyModelDir: path.join(home, '.local', 'share', 'qwen4', 'models'),
    apiKeyFile: path.join(dataHome, 'api-key.secret'),
    claudeHome: path.join(dataHome, 'claude-home'),
    deskWorkspace: path.join(dataHome, 'desk-workspace'),
    claudeSettingsPath: path.join(dataHome, 'claude-settings.json'),
    cyclePacketPath: `/tmp/poly-${username}-cycle-packet.md`,
    benchPacketPath: `/tmp/poly-${username}-bench-packet.md`,
    serverLogPath: path.join(stateDir, 'metal-llama.log'),
    serverPidPath: path.join(stateDir, 'metal-llama.pid'),
    startLockPath: path.join(stateDir, 'metal-start.lock'),
    gatewayLogPath: path.join(stateDir, 'metal-gateway.log'),
    gatewayPidPath: path.join(stateDir, 'metal-gateway.pid'),
    gatewayScriptPath: path.join(__dirname, 'metal-gateway.mjs'),
    pauseAllPath: path.join(stateDir, 'pause-all'),
    pausePolyPath: path.join(stateDir, 'pause-poly'),
    trackerPath: path.join(stateDir, 'relay-poly.json'),
    jinjaPath: path.join(__dirname, 'templates', 'qwen4_claude_code.jinja'),
    harnessDir: path.join(__dirname, 'harness'),
    sessionBriefHookPath: path.join(__dirname, 'hooks', 'poly-session-brief.cjs'),
    contextFirewallHookPath: path.join(__dirname, 'hooks', 'poly-context-firewall.cjs'),
    riskGuardHookPath: path.join(__dirname, 'hooks', 'poly-risk-guard.cjs'),
    relayHookPath: path.join(__dirname, 'hooks', 'poly-metal-relay.cjs'),
    polyLedgerBin: path.join(binDir, 'poly-ledger'),
    polykitBin: path.join(binDir, 'polykit-metal'),
  };
}

function assertNotSymlink(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Security violation: refusing to write secret/config through symlink "${filePath}".`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function ensureSecureDir(dirPath) {
  assertNotSymlink(dirPath);
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
}

function writeSecureFile(filePath, content, mode = 0o600) {
  ensureSecureDir(path.dirname(filePath));
  assertNotSymlink(filePath);
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
  fs.chmodSync(filePath, mode);
}

function ensureGitExcludeNeverIndex(repoRoot) {
  try {
    const chk = spawnSync('git', ['-C', repoRoot, 'check-ignore', '-q', '.metadata_never_index'], {
      stdio: 'ignore',
    });
    if (chk.status === 0) return;
    const rev = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--git-path', 'info/exclude'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (rev.status !== 0 || !rev.stdout.trim()) return;
    const excludePath = path.resolve(repoRoot, rev.stdout.trim());
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const cur = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    if (!cur.split('\n').some((ln) => ln.trim() === '.metadata_never_index')) {
      const prefix = cur && !cur.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}.metadata_never_index\n`, 'utf8');
    }
  } catch {
    // Non-fatal outside git repos
  }
}

function touchNeverIndex(dirPath, isGitRepo = false) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    if (isGitRepo) ensureGitExcludeNeverIndex(dirPath);
    const marker = path.join(dirPath, '.metadata_never_index');
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, '', 'utf8');
    }
  } catch {
    // Non-fatal on read-only paths
  }
}

export function ensureApiKey(apiKeyFile) {
  ensureSecureDir(path.dirname(apiKeyFile));
  assertNotSymlink(apiKeyFile);
  if (fs.existsSync(apiKeyFile)) {
    const existing = fs.readFileSync(apiKeyFile, 'utf8').trim();
    if (existing.length >= 24) {
      fs.chmodSync(apiKeyFile, 0o600);
      return existing;
    }
  }
  const token = `pk-metal-${crypto.randomBytes(24).toString('hex')}`;
  writeSecureFile(apiKeyFile, `${token}\n`, 0o600);
  return token;
}

function resolveActiveApiToken(cfg, createIfMissing = true) {
  if (cfg.isRemoteEndpoint && process.env.POLYKIT_REMOTE_API_KEY) {
    return process.env.POLYKIT_REMOTE_API_KEY.trim();
  }
  if (createIfMissing) return ensureApiKey(cfg.apiKeyFile);
  return fs.existsSync(cfg.apiKeyFile) ? fs.readFileSync(cfg.apiKeyFile, 'utf8').trim() : '';
}

function whichSync(binName, extraDirs = []) {
  const pathDirs = [...extraDirs, ...(process.env.PATH || '').split(path.delimiter)].filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // Continue
    }
  }
  return '';
}

export function resolveClaudeBin(cfg) {
  if (process.env.POLYKIT_CLAUDE_BIN && fs.existsSync(process.env.POLYKIT_CLAUDE_BIN)) {
    return path.resolve(process.env.POLYKIT_CLAUDE_BIN);
  }
  const pathClaude = whichSync('claude', [
    path.join(cfg.home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]);
  const realCandidate = path.join(cfg.home, '.local', 'bin', 'claude-real');

  if (pathClaude) {
    try {
      const st = fs.statSync(pathClaude);
      // If `claude` on PATH is a small shell wrapper around `claude-real` (e.g. claude-orca-fast), unwrap to claude-real
      if (st.size < 16384 && fs.existsSync(realCandidate)) {
        const head = fs.readFileSync(pathClaude, 'utf8').slice(0, 2048);
        if (head.includes('claude-real') || head.includes('claude-orca-fast')) {
          return realCandidate;
        }
      }
    } catch {
      // Fall through to pathClaude
    }
    return pathClaude;
  }

  if (fs.existsSync(realCandidate)) return realCandidate;

  const versionsDir = path.join(cfg.home, '.local', 'share', 'claude', 'versions');
  if (fs.existsSync(versionsDir)) {
    const entries = fs
      .readdirSync(versionsDir)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((name) => path.join(versionsDir, name))
      .filter((full) => {
        try {
          fs.accessSync(full, fs.constants.X_OK);
          return fs.statSync(full).isFile();
        } catch {
          return false;
        }
      });
    if (entries.length > 0) return entries[entries.length - 1];
  }
  return '';
}

export function resolveLlamaBin(cfg) {
  if (process.env.POLYKIT_LLAMA_BIN && fs.existsSync(process.env.POLYKIT_LLAMA_BIN)) {
    return path.resolve(process.env.POLYKIT_LLAMA_BIN);
  }
  return whichSync('llama', [path.join(cfg.home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']);
}

export function findGgufPart1(rootDir, preferredQuant = '') {
  if (!rootDir || !fs.existsSync(rootDir)) return '';
  const hits = [];
  const visited = new Set();
  const walk = (dir) => {
    let realDir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(realDir)) return;
    visited.add(realDir);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const st = fs.statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        walk(full);
      } else if (isFile && entry.name.endsWith('.gguf')) {
        hits.push(full);
      }
    }
  };
  walk(rootDir);
  hits.sort();
  if (preferredQuant) {
    const escaped = String(preferredQuant).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefRe = new RegExp(`${escaped}.*00001-of-\\d+\\.gguf$|${escaped}\\.gguf$`, 'i');
    const prefHit = hits.find((p) => prefRe.test(p));
    if (prefHit) return prefHit;
  }
  const iq4Part1 = hits.find(
    (p) => /UD-IQ4_XS.*00001-of-\d+\.gguf$/i.test(p) || /UD-IQ4_XS\.gguf$/i.test(p),
  );
  if (iq4Part1) return iq4Part1;
  const anyPart1 = hits.find((p) => /00001-of-\d+\.gguf$/i.test(p));
  return anyPart1 || hits[0] || '';
}

function resolveModelPath(cfg) {
  const plan = computeMetalServerPlan(detectAppleHardware(cfg.dataHome));
  const preferredQuant = plan.recommendedQuant || '';
  return findGgufPart1(cfg.modelDir, preferredQuant) || findGgufPart1(cfg.legacyModelDir, preferredQuant);
}

function probeClaudeFlags(claudeBin) {
  const empty = {
    hasSystemPrompt: false,
    hasSystemPromptSnapshot: false,
    hasExcludeDynamic: false,
    hasAutocompact: false,
    hasEffort: false,
    hasSettingSources: false,
    hasStrictMcpConfig: false,
    hasTools: false,
  };
  if (!claudeBin) return empty;
  try {
    const help = execFileSync(claudeBin, ['--help'], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      hasSystemPrompt: /--system-prompt\b/.test(help),
      hasSystemPromptSnapshot: /--system-prompt-snapshot\b/.test(help),
      hasExcludeDynamic: /--exclude-dynamic-system-prompt-sections\b/.test(help),
      hasAutocompact: /--autocompact\b/.test(help),
      hasEffort: /--effort\b/.test(help),
      hasSettingSources: /--setting-sources\b/.test(help),
      hasStrictMcpConfig: /--strict-mcp-config\b/.test(help),
      hasTools: /--tools\b/.test(help),
    };
  } catch {
    return empty;
  }
}

async function httpRequestJson({ baseUrl, reqPath, method = 'GET', token = '', body = null, timeoutMs = 4000 }) {
  const url = new URL(reqPath, `${baseUrl.replace(/\/+$/, '')}/`).toString();
  const headers = { Accept: 'application/json' };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
    headers['x-api-key'] = token;
  }
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
    headers['anthropic-version'] = '2023-06-01';
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      signal: ac.signal,
    });
    const raw = await res.text();
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {
      json = null;
    }
    return { status: res.status, raw, json };
  } finally {
    clearTimeout(timer);
  }
}

async function isEndpointHealthy(cfg, token = '') {
  try {
    const res = await httpRequestJson({
      baseUrl: cfg.baseUrl,
      reqPath: '/health',
      token,
      timeoutMs: 2500,
    });
    return res.status === 200 && (res.json?.status === 'ok' || res.raw.includes('ok'));
  } catch {
    return false;
  }
}

async function isBackendHealthy(cfg, token = '') {
  try {
    const res = await httpRequestJson({
      baseUrl: cfg.backendUrl || `http://${cfg.host}:${cfg.port}`,
      reqPath: '/health',
      token,
      timeoutMs: 2500,
    });
    return res.status === 200 && (res.json?.status === 'ok' || res.raw.includes('ok'));
  } catch {
    return false;
  }
}

async function probeGatewayHealth(cfg) {
  try {
    const res = await httpRequestJson({
      baseUrl: cfg.gatewayUrl || `http://${cfg.host}:${cfg.gatewayPort}`,
      reqPath: '/gateway/health',
      timeoutMs: 2000,
    });
    return {
      ok: res.status === 200 && res.json?.gateway === 'up',
      gatewayVersion: typeof res.json?.gatewayVersion === 'string' ? res.json.gatewayVersion : null,
    };
  } catch {
    return { ok: false, gatewayVersion: null };
  }
}

async function isGatewayHealthy(cfg) {
  return (await probeGatewayHealth(cfg)).ok;
}

export const LEAN_DESK_SYSTEM_PROMPT = [
  'You are the PolyKit v4 "Binh Pháp Định Lượng" (Sun Tzu Quant Warfare) General on Apple Metal ($1,000 Paper Mode in data/paper-trades.db, ZERO real money).',
  'Tools available: Bash + on-demand Skill only (0 subagents). Keep <think> under 90 words.',
  'Sun Tzu Strategic Laws (enforced mechanically by poly-risk-guard.cjs & poly-context-firewall.cjs):',
  '1. Thủy Kế / Quân Hình (WarPosture): Obey active `Chiến Thế` (`TONG_CONG` <=$50 >=5% edge | `CHINH_CHIEN` <=$40 >=5% | `PHONG_NGU` <=$15 >=8% LOW-UMA only | `AN_BINH` $0 new active risk, harvest/trim only). Execute `Thu Quân` (`close-early --reason stop-loss`) on flagged zombies/losers first.',
  '2. Địa Hình & Dụng Gián: Never touch `[VETO TUYET_DIA]`/`[VETO QUAI_DIA]` or `TỬ_GIÁN` whale-distribution traps. `--prob` is ALWAYS estimated YES probability (0.01..0.99); rawEdge <= 35%.',
  '3. Weapons: `PHỤC_KÍCH_MAKER` (`poly-ledger ambush` 0%-fee limit < ask) on `ÁI_ĐỊA`/`<3/5` spies; `KỲ_CHÍNH_BASKET` (`poly-ledger add-basket`) on paired NegRisk; `HỎA_CÔNG_TAKER` (`poly-ledger add`) on >=3/5 liquid ground; `Đổi Quân` >=2.5x via `close-early --reason capital-rotation`.',
  '4. On-demand Playbooks (load via `Skill`, fallback `cat .claude/skills/<name>/SKILL.md`; never preload): `poly-binh-phap`, `poly-uma-lawyer`, `poly-microstructure`, `poly-autoresearch`, `poly-postmortem`.',
  '5. Never edit repo files, never run git/sqlite3/scan/stream, and always end with `poly-ledger handoff --write ... && poly-ledger scorecard` followed ONLY by a clean 4-line framed Vietnamese Quant Card (`┌─ POLYKIT QUANT CARD ─┐` containing `Chiến Thế`, `Quân Lệnh`, `Scorecard`, `NextMode` and `└──────────────────────┘`) with ZERO open questions.',
].join('\n');

const HARNESS_HOOK_FILES = [
  'poly-session-brief.cjs',
  'poly-context-firewall.cjs',
  'poly-quant-linter.cjs',
  'poly-risk-guard.cjs',
  'poly-metal-relay.cjs',
];

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function computeHarnessManifest(harnessDir, hooksDir) {
  const files = {};
  const skillsRoot = path.join(harnessDir, 'skills');
  if (fs.existsSync(skillsRoot)) {
    const walkSkills = (dir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkSkills(full);
        else if (entry.isFile()) {
          const rel = path.relative(harnessDir, full).split(path.sep).join('/');
          files[rel] = sha256File(full);
        }
      }
    };
    walkSkills(skillsRoot);
  }
  for (const name of [...HARNESS_HOOK_FILES].sort()) {
    const full = path.join(hooksDir, name);
    if (fs.existsSync(full)) files[`hooks/${name}`] = sha256File(full);
  }
  const sorted = {};
  for (const k of Object.keys(files).sort()) sorted[k] = files[k];
  return { version: 1, files: sorted };
}

function inspectHarnessState(cfg) {
  const harnessDir = cfg.harnessDir || path.join(__dirname, 'harness');
  const hooksDir = path.dirname(cfg.riskGuardHookPath || path.join(__dirname, 'hooks', 'poly-risk-guard.cjs'));
  const skillsRoot = path.join(harnessDir, 'skills');
  const skillsCount = fs.existsSync(skillsRoot)
    ? fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).length
    : 0;
  const hooksCount = ['poly-session-brief.cjs', 'poly-context-firewall.cjs', 'poly-quant-linter.cjs'].filter((f) =>
    fs.existsSync(path.join(hooksDir, f)),
  ).length;
  const manifestPath = path.join(harnessDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { status: 'MISSING', skillsCount, hooksCount, driftedFiles: [] };
  }
  let committed;
  try {
    committed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { status: 'DRIFT', skillsCount, hooksCount, driftedFiles: ['manifest.json'] };
  }
  const live = computeHarnessManifest(harnessDir, hooksDir);
  const allKeys = new Set([...Object.keys(committed?.files || {}), ...Object.keys(live.files)]);
  const driftedFiles = [];
  for (const k of [...allKeys].sort()) {
    if (committed?.files?.[k] !== live.files[k]) driftedFiles.push(k);
  }
  const status = driftedFiles.length === 0 ? 'READY' : 'DRIFT';
  return { status, skillsCount, hooksCount, driftedFiles };
}

function buildLeanPolyLiveCommandMd(cyclePacketPath) {
  return `---
description: "PolyKit v4 Sun Tzu Quant Warfare 1-Slot Loop (WarPosture + 5-Terrain + 5-Spies + 0%-Fee Maker Ambush + Kỳ-Chính Baskets, 0 Subagents)"
---

Execute one closed-loop PolyKit v4 Sun Tzu cycle on this single hot Metal KV slot (\`<think>\` < 90 words, \`0\` subagents):

### Path A — When \`NextMode\` is \`deep-tournament\`
1. Run in ONE \`Bash\` call (sweeps 0%-fee Maker Ambushes, evaluates WarPosture/Terrain/5-Spies/PreemptiveSwaps, and prints packet):
   \`\`\`bash
   poly-ledger scout-packet --deep --out ${cyclePacketPath} && head -n 120 ${cyclePacketPath}
   \`\`\`
2. Read \`## Chiến Cục Binh Pháp\` first:
   - If \`Thu Quân\` or \`! [STOP_LOSS_WARNING]\` is listed, execute verified \`poly-ledger close-early <tradeId> --reason stop-loss\`.
   - If \`Đổi Quân [QUÂN_TRANH]\` shows a >=2.5x higher-velocity setup clearing \`Chiến Thế\` edge/UMA gates, execute \`poly-ledger close-early <weakId> --reason capital-rotation\` to free the theme slot.
3. **FAST-GATE (0 actionable non-vetoed candidates, 0 exits/swaps, 0 pruned arms)**:
   - If \`AN_BINH\` is active or \`zeroTradeStreak >= 10\`, do NOT spin idle: load \`poly-postmortem\` or \`poly-autoresearch\` once per streak to audit closed losers and evolve \`poly_strategies\` past generation 1, then log at most 1 \`SHADOW_PROBE\` (\`--mode shadow --size 25\`, requires \`>= 2%\` edge, \`$0\` active risk) if any non-vetoed market clears \`>= 2%\` edge.
   \`\`\`bash
   poly-ledger handoff --write --mode-ran deep-tournament --entered 0 --skip-markets "<comma-ids>" --skip-ttl-min 30 --watch-pos "<open-pos>" --summary "<Chiến Thế + reason>" --first-step "Run poly-ledger watch --timeout 35 --top 2" && poly-ledger scorecard
   \`\`\`
4. **1-SLOT SUN TZU WAR-ROOM (when >= 1 actionable candidate survives Terrain/Decoy filter)**:
   - \`[LAWYER]\`: Audit UMA oracle source, 1m wick traps, ET/UTC cutoffs, NegRisk rules -> \`SAFE | CAUTION | AVOID\`.
   - \`[DEVIL]\`: For active candidates run \`poly-ledger devil --market <id> --side <YES|NO> --prob <pYes> --size <usd> --query "<3-5 words>"\`. If \`arm=subagent\` & \`KILL\`, skip; if \`CAUTION\`, adopt \`adjPYes\`. If \`arm=inline\`, run <=1 \`poly-ledger news "<3-5 words>" --limit 5\` and penalize opposing \`OBI4c\`/\`Tape\`.
   - \`[EXECUTOR]\`: Obey \`Chiến Thế\` \`minEdge\`, \`maxStake\`, and tail-risk cap (\`price < 0.25\` or \`> 0.85\` capped at \`<= $17.50\`):
     * Thin book (\`ÁI_ĐỊA\`), \`<3/5\` spies, or tail price (\`<0.25\`/\`>0.85\`) -> prefer \`poly-ledger ambush ...\` (0%-fee resting Maker bid below \`bestAsk\`).
     * Coupled 2-leg NegRisk event -> \`poly-ledger add-basket ...\` (\`CHINH\` + \`KY\` within \`maxStake\`).
     * \`>=3/5\` spies on \`THÔNG_ĐỊA\`/\`TRANH_ĐỊA\` -> \`poly-ledger add ...\` (\`HỎA_CÔNG_TAKER\`).
     * \`SHADOW_PROBE\` (\`AN_BINH\`) -> at most 1 \`poly-ledger add --mode shadow --size 25 ...\` per cycle (\`>= 2%\` edge, \`$0\`-risk learning, no devil needed).
     * Finish with \`poly-ledger handoff --write ... && poly-ledger scorecard\`.

### Path B — When \`NextMode\` is \`watch\`
1. Run \`poly-ledger watch --timeout 35 --top 2\` in \`Bash\` (auto-sweeps 0%-fee Maker Ambushes, up to 2 waves).
2. On \`ALERT!\` or uncapped mispricing >= \`Chiến Thế\` \`minEdge\`: run \`poly-ledger scout-packet --deep --out ${cyclePacketPath} && head -n 120 ${cyclePacketPath}\` and execute Step 4 above.
3. After 2 quiet waves: run \`poly-ledger handoff --write --mode-ran watch --entered 0 --skip-markets "<ids>" --watch-pos "<pos>" --summary "2 quiet WS waves" --first-step "Run deep-tournament Binh Pháp scan" && poly-ledger scorecard\`.

End with a strict 4-line Vietnamese summary (<= 110 words total, zero markdown tables or prose preambles: \`Chiến Thế & Trận Địa\`, \`Quân Lệnh Thi Hành\`, \`Scorecard & Phục Kích\`, \`WatchPos & NextMode\`).
`;
}

export function buildTrustedClaudeJson(existing, trustedDirs = []) {
  const base = existing && typeof existing === 'object' ? existing : {};
  const trustedEntry = {
    hasTrustDialogAccepted: true,
    hasTrustDialogHooksAccepted: true,
    hasClaudeMdExternalIncludesApproved: false,
    hasClaudeMdExternalIncludesWarningShown: true,
  };
  const projects = { ...(base.projects && typeof base.projects === 'object' ? base.projects : {}) };
  for (const dir of trustedDirs) {
    if (!dir) continue;
    projects[dir] = { ...(projects[dir] || {}), ...trustedEntry };
  }
  return {
    ...base,
    hasCompletedOnboarding: true,
    theme: base.theme || 'dark',
    numStartups: Math.max(5, Number(base.numStartups || 0)),
    projects,
  };
}

export function materializeRuntimeFiles(cfg, apiToken) {
  touchNeverIndex(cfg.repoRoot, true);
  ensureSecureDir(cfg.dataHome);
  touchNeverIndex(cfg.dataHome, false);
  ensureSecureDir(cfg.stateDir);
  fs.mkdirSync(cfg.binDir, { recursive: true });
  fs.mkdirSync(path.join(cfg.repoRoot, 'data'), { recursive: true });

  // Runtime harness manifest integrity check (~2ms): warn on DRIFT/MISSING, fail-closed when POLYKIT_STRICT_MANIFEST=1
  const harnessState = inspectHarnessState(cfg);
  if (harnessState.status !== 'READY') {
    const detail =
      harnessState.status === 'MISSING'
        ? 'manifest.json missing'
        : harnessState.driftedFiles.join(', ');
    const msg = `[polykit-metal] WARN: harness/manifest.json integrity check ${harnessState.status} (${detail}); run 'polykit-metal harness-manifest --write' after verified edits.`;
    if (process.env.POLYKIT_STRICT_MANIFEST === '1') {
      throw new Error(msg);
    }
    console.warn(msg);
  }

  // 0. Isolated clean CLAUDE_CONFIG_DIR so personal ~/.claude/CLAUDE.md (5k+ tokens) never bloats Turn 1
  const claudeHome = cfg.claudeHome || path.join(cfg.dataHome, 'claude-home');
  ensureSecureDir(claudeHome);
  touchNeverIndex(claudeHome, false);
  const claudeJsonPath = path.join(claudeHome, '.claude.json');
  let existingClaudeJson = {};
  try {
    if (fs.existsSync(claudeJsonPath)) {
      existingClaudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')) || {};
    }
  } catch {
    existingClaudeJson = {};
  }
  const mergedClaudeJson = buildTrustedClaudeJson(existingClaudeJson, [
    cfg.deskWorkspace,
    cfg.repoRoot,
    cfg.home || os.homedir(),
  ]);
  writeSecureFile(claudeJsonPath, `${JSON.stringify(mergedClaudeJson, null, 2)}\n`, 0o600);

  // 1. Lean isolated desk-workspace (zero 111KB .claude/agents or 3.4MB .claude/skills bloat!)
  const cmdDir = path.join(cfg.deskWorkspace, '.claude', 'commands');
  fs.mkdirSync(cmdDir, { recursive: true });
  touchNeverIndex(cfg.deskWorkspace, false);
  const packetPath = cfg.cyclePacketPath || '/tmp/poly-cycle-packet.md';
  fs.writeFileSync(
    path.join(cmdDir, 'poly-live.md'),
    buildLeanPolyLiveCommandMd(packetPath),
    'utf8',
  );

  const dataLink = path.join(cfg.deskWorkspace, 'data');
  const targetData = path.join(cfg.repoRoot, 'data');
  try {
    const st = fs.lstatSync(dataLink);
    if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(dataLink);
  } catch {
    // Doesn't exist yet
  }
  if (!fs.existsSync(dataLink)) {
    fs.symlinkSync(targetData, dataLink, 'dir');
  }

  const harnessDir = cfg.harnessDir || path.join(__dirname, 'harness');
  const srcSkillsDir = path.join(harnessDir, 'skills');
  const dstSkillsDir = path.join(cfg.deskWorkspace, '.claude', 'skills');
  fs.mkdirSync(dstSkillsDir, { recursive: true });
  const wantedSkills = fs.existsSync(srcSkillsDir)
    ? fs.readdirSync(srcSkillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  const wantedSet = new Set(wantedSkills);
  for (const entry of fs.readdirSync(dstSkillsDir, { withFileTypes: true })) {
    if (!wantedSet.has(entry.name) || !entry.isDirectory()) {
      fs.rmSync(path.join(dstSkillsDir, entry.name), { recursive: true, force: true });
    }
  }
  for (const name of wantedSkills) {
    const dstSkill = path.join(dstSkillsDir, name);
    fs.mkdirSync(dstSkill, { recursive: true });
    fs.copyFileSync(path.join(srcSkillsDir, name, 'SKILL.md'), path.join(dstSkill, 'SKILL.md'));
  }

  // 2. Portable Claude Code settings.json (0600, Bearer ANTHROPIC_AUTH_TOKEN, 512 thinking cap)
  const nodeBin = process.execPath;
  const dbPath = path.join(cfg.repoRoot, 'data', 'paper-trades.db');
  const handoffPath = path.join(cfg.repoRoot, 'data', 'poly-next-input.json');
  const briefPath = cfg.sessionBriefHookPath || path.join(__dirname, 'hooks', 'poly-session-brief.cjs');
  const hookCmdBrief = `${shQuote(nodeBin)} ${shQuote(briefPath)}`;
  const hookCmdGuard = `${shQuote(nodeBin)} ${shQuote(cfg.riskGuardHookPath)}`;
  const hookCmdRelay = `${shQuote(nodeBin)} ${shQuote(cfg.relayHookPath)}`;

  const planForCtx = computeMetalServerPlan(detectAppleHardware(), { modelPath: cfg.modelPath });
  const maxContextTokens = Number(planForCtx.perSlotCtxSize || 65536);
  // Keep Metal n_ctx <= ~29k (45% of 65536) and rotate transcripts before 220KB so p90 prefill/decode stays < 8s
  const autoCompactPct = String(Math.min(85, Math.max(25, Number(process.env.POLYKIT_AUTOCOMPACT_PCT || 45))));
  const maxTranscriptBytes = maxContextTokens <= 32768 ? 140_000 : 220_000;
  const statusLineScript = path.join(cfg.repoRoot, 'scripts', 'polykit-metal', 'hud', 'poly-statusline.sh');
  const settings = {
    $schema: 'https://json.schemastore.org/claude-code-settings.json',
    model: 'Qwen4-35B-A3B',
    fastMode: true,
    fastModePerSessionOptIn: false,
    skipDangerousModePermissionPrompt: true,
    disableBundledSkills: true,
    promptSuggestionEnabled: false,
    awaySummaryEnabled: false,
    precomputeCompactionEnabled: false,
    idleCompaction: false,
    includeGitInstructions: false,
    prefersReducedMotion: true,
    showTurnDuration: true,
    spinnerTipsEnabled: false,
    spinnerVerbs: {
      mode: 'replace',
      verbs: ['Scanning CLOB', 'Auditing UMA', 'Scoring Edge', 'Checking Risk Guard', 'Watching WS', 'Sweeping Ambush'],
    },
    statusLine: {
      type: 'command',
      command: `/bin/sh ${shQuote(statusLineScript)}`,
      padding: 0,
    },
    claudeMdExcludes: ['**/CLAUDE.md', '**/CLAUDE.local.md'],
    permissions: {
      allow: ['Bash(*)', 'Skill(*)'],
      defaultMode: 'bypassPermissions',
    },
    env: {
      ANTHROPIC_BASE_URL: cfg.baseUrl,
      ANTHROPIC_AUTH_TOKEN: apiToken,
      NO_PROXY: LOOPBACK_NO_PROXY,
      no_proxy: LOOPBACK_NO_PROXY,
      ANTHROPIC_MODEL: 'Qwen4-35B-A3B',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'Qwen4-35B-A3B',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'Qwen4-35B-A3B',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'Qwen4-35B-A3B',
      CLAUDE_CODE_SUBAGENT_MODEL: 'Qwen4-35B-A3B',
      POLYKIT_REPO_ROOT: cfg.repoRoot,
      POLYKIT_STATE_DIR: cfg.stateDir,
      POLYKIT_CYCLE_PACKET: packetPath,
      POLYKIT_DEVIL_AB: '1',
      PAPER_TRADES_DB: dbPath,
      POLY_HANDOFF_PATH: handoffPath,
      CLAUDE_CODE_MAX_THINKING_TOKENS: String(process.env.POLYKIT_MAX_THINKING_TOKENS || '256'),
      CLAUDE_CODE_DISABLE_THINKING: '0',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1',
      CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES: '0',
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
      CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
      CLAUDE_CODE_NORMALIZE_PREFIX_CACHE: '1',
      CLAUDE_CODE_PLAIN_DELTA_FAST_PATH: '1',
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(maxContextTokens),
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: autoCompactPct,
      POLYKIT_MAX_TRANSCRIPT_BYTES: String(process.env.POLYKIT_MAX_TRANSCRIPT_BYTES || maxTranscriptBytes),
      CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: '1000',
      CLAUDE_CODE_MODEL_CAPABILITIES:
        'qwen4*=fast_mode,effort,xhigh_effort,adaptive_thinking,lean_prompt;Qwen4*=fast_mode,effort,xhigh_effort,adaptive_thinking,lean_prompt',
      CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: '1',
      CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS: '1',
      CLAUDE_CODE_NO_FLICKER: '1',
      CLAUDE_CODE_SCROLL_SPEED: '3',
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    },
    hooks: {
      SessionStart: [
        {
          hooks: [{ type: 'command', command: hookCmdBrief }],
        },
      ],
      // Single-process PreToolUse: poly-risk-guard.cjs runs poly-context-firewall.cjs in-process for Bash/PowerShell
      PreToolUse: [
        {
          matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell',
          hooks: [{ type: 'command', command: hookCmdGuard }],
        },
      ],
      Stop: [{ hooks: [{ type: 'command', command: hookCmdRelay }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: hookCmdRelay }] }],
    },
    enabledPlugins: {
      'code-review@claude-plugins-official': false,
      'commit-commands@claude-plugins-official': false,
      'github@claude-plugins-official': false,
      'playwright@claude-plugins-official': false,
      'typescript-lsp@claude-plugins-official': false,
    },
  };
  writeSecureFile(cfg.claudeSettingsPath, `${JSON.stringify(settings, null, 2)}\n`, 0o600);

  // 3. Portable POSIX single-quoted poly-ledger & polykit-metal shims in ~/.local/bin
  const buildDir = 'd' + 'ist';
  const cliJs = path.join(cfg.repoRoot, buildDir, 'desk', 'cli', 'cashclaw-cli.js');
  const polyLedgerScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `export POLYKIT_REPO_ROOT=${shQuote(cfg.repoRoot)}`,
    `export PAPER_TRADES_DB=${shQuote(dbPath)}`,
    `export POLY_HANDOFF_PATH=${shQuote(handoffPath)}`,
    `cd ${shQuote(cfg.repoRoot)}`,
    `exec ${shQuote(nodeBin)} --no-warnings ${shQuote(cliJs)} paper-ledger "$@"`,
    '',
  ].join('\n');
  assertNotSymlink(cfg.polyLedgerBin);
  fs.writeFileSync(cfg.polyLedgerBin, polyLedgerScript, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(cfg.polyLedgerBin, 0o755);

  const polykitBinScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `exec ${shQuote(nodeBin)} --no-warnings ${shQuote(__filename)} "$@"`,
    '',
  ].join('\n');
  assertNotSymlink(cfg.polykitBin);
  fs.writeFileSync(cfg.polykitBin, polykitBinScript, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(cfg.polykitBin, 0o755);
}

function findRunningMetalPids(port) {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,rss=,pcpu=,command='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const matches = [];
    for (const ln of out.split('\n')) {
      const m = ln.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
      if (!m) continue;
      const cmd = m[4];
      if (/llama\s+serve\b/.test(cmd) && new RegExp(`--port\\s+${port}\\b`).test(cmd)) {
        matches.push({
          pid: Number(m[1]),
          rssKb: Number(m[2]),
          rssGb: Number((Number(m[2]) / (1024 * 1024)).toFixed(2)),
          pcpu: Number(m[3]),
          cmd,
        });
      }
    }
    return matches;
  } catch {
    return [];
  }
}

function findRunningGatewayPids(gatewayPort) {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,rss=,pcpu=,command='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const matches = [];
    for (const ln of out.split('\n')) {
      const m = ln.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
      if (!m) continue;
      const cmd = m[4];
      if (/metal-gateway\.mjs\b/.test(cmd) && new RegExp(`--port\\s+${gatewayPort}\\b`).test(cmd)) {
        matches.push({
          pid: Number(m[1]),
          rssKb: Number(m[2]),
          rssMb: Number((Number(m[2]) / 1024).toFixed(1)),
          pcpu: Number(m[3]),
          cmd,
        });
      }
    }
    return matches;
  } catch {
    return [];
  }
}

function isPidMatchingCommand(pid, pattern) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return Boolean(cmd && pattern.test(cmd));
  } catch {
    return false;
  }
}

function hasOtherActiveStartLock(lockPath) {
  if (!lockPath || !fs.existsSync(lockPath)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const pid = Number(data?.pid);
    const ts = Number(data?.ts);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
    if (Number.isFinite(ts) && Date.now() - ts > 120_000) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function ensureGatewayRunning(cfg, restartGateway = false) {
  if (cfg.isRemoteEndpoint) return;
  if (!restartGateway) {
    const health = await probeGatewayHealth(cfg);
    if (health.ok) {
      let expectedVer = null;
      try { expectedVer = String(Math.trunc(fs.statSync(cfg.gatewayScriptPath).mtimeMs)); } catch { /* ignore */ }
      if (process.env.POLYKIT_NO_GW_RESTART === '1' || !expectedVer || health.gatewayVersion === expectedVer) {
        return;
      }
      console.log('[polykit-metal] Gateway code updated; restarting stale gateway...');
    }
  }
  const existingGw = findRunningGatewayPids(cfg.gatewayPort);
  for (const p of existingGw) {
    try {
      process.kill(p.pid, 'SIGTERM');
    } catch {
      // Ignore
    }
  }
  if (existingGw.length > 0) {
    for (let w = 0; w < 12; w++) {
      if (findRunningGatewayPids(cfg.gatewayPort).length === 0) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    for (const p of findRunningGatewayPids(cfg.gatewayPort)) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        // Ignore
      }
    }
  }

  ensureSecureDir(cfg.stateDir);
  assertNotSymlink(cfg.gatewayLogPath);
  const logFd = fs.openSync(cfg.gatewayLogPath, 'w', 0o600);
  fs.fchmodSync(logFd, 0o600);
  const gatewayArgs = [
    '--no-warnings',
    cfg.gatewayScriptPath,
    '--host',
    cfg.host,
    '--port',
    String(cfg.gatewayPort),
    '--backend-port',
    String(cfg.port),
    '--api-key-file',
    cfg.apiKeyFile,
    '--pause-file',
    cfg.pauseAllPath,
    '--start-lock-file',
    cfg.startLockPath,
    '--polykit-script',
    __filename,
  ];
  const child = spawn(process.execPath, gatewayArgs, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      NO_PROXY: buildNoProxyValue(process.env.NO_PROXY || ''),
      no_proxy: buildNoProxyValue(process.env.no_proxy || ''),
    },
  });
  child.unref();
  fs.closeSync(logFd);
  writeSecureFile(cfg.gatewayPidPath, `${child.pid}\n`, 0o600);

  for (let i = 0; i < 25; i++) {
    if (await isGatewayHealthy(cfg)) {
      console.log(
        `[polykit-metal] Always-On Keep-Alive Gateway READY on ${cfg.host}:${cfg.gatewayPort} -> :${cfg.port} (PID ${child.pid})`,
      );
      return;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Local Metal Gateway :${cfg.gatewayPort} failed to start within 3s.`);
}

function runChecked(bin, args, opts, label) {
  const res = spawnSync(bin, args, opts);
  if (res.error) {
    throw new Error(`${label} failed to execute (${bin}): ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${label} exited with non-zero status ${res.status}.`);
  }
  return res;
}

async function cmdDoctor(cfg, jsonMode = false) {
  const hw = detectAppleHardware(cfg.repoRoot);
  const claudeBin = resolveClaudeBin(cfg);
  const llamaBin = resolveLlamaBin(cfg);
  const modelPath = resolveModelPath(cfg);
  const apiToken = resolveActiveApiToken(cfg, false);
  const plan = computeMetalServerPlan(hw, {
    host: cfg.host,
    port: cfg.port,
    modelPath,
    apiKeyFile: cfg.apiKeyFile,
    jinjaPath: cfg.jinjaPath,
  });
  const healthy = await isEndpointHealthy(cfg, apiToken);
  const gatewayHealthy = cfg.isRemoteEndpoint ? false : await isGatewayHealthy(cfg);
  const backendHealthy = cfg.isRemoteEndpoint ? healthy : await isBackendHealthy(cfg, apiToken);
  const buildDir = 'd' + 'ist';
  const compiledCli = fs.existsSync(path.join(cfg.repoRoot, buildDir, 'desk', 'cli', 'cashclaw-cli.js'));
  const harness = inspectHarnessState(cfg);

  const report = {
    hardware: hw,
    harness,
    mode: cfg.isRemoteEndpoint ? 'remote-endpoint' : 'local-apple-metal',
    plan: {
      supportedLocal35B: plan.supportedLocal35B,
      tier: plan.tier,
      loadMode: plan.loadMode || null,
      ctxSize: plan.ctxSize || null,
      parallel: plan.parallel || null,
      batchSize: plan.batchSize || null,
      ubatchSize: plan.ubatchSize || null,
      kvType: plan.kvType || null,
      reason: plan.reason || null,
    },
    paths: {
      repoRoot: cfg.repoRoot,
      dataHome: cfg.dataHome,
      claudeHome: cfg.claudeHome,
      deskWorkspace: cfg.deskWorkspace,
      claudeBin: claudeBin || null,
      llamaBin: llamaBin || null,
      modelPath: modelPath || null,
      compiledCli,
      spotlightExcluded: fs.existsSync(path.join(cfg.repoRoot, '.metadata_never_index')),
    },
    server: {
      endpoint: cfg.baseUrl,
      backendEndpoint: cfg.isRemoteEndpoint ? null : cfg.backendUrl,
      healthy,
      gatewayHealthy,
      backendHealthy,
      gatewayProcesses: cfg.isRemoteEndpoint ? [] : findRunningGatewayPids(cfg.gatewayPort),
      processes: cfg.isRemoteEndpoint ? [] : findRunningMetalPids(cfg.port),
    },
  };

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  console.log('=== POLYKIT-METAL APPLE SILICON DOCTOR ===');
  console.log(`Chip / Arch       : ${hw.chipBrand} (${hw.platform}/${hw.arch}, ${hw.pCores}P+${hw.eCores}E cores)`);
  console.log(`Unified Memory    : ${hw.totalRamGb} GB | Free SSD: ${hw.freeDiskGb ?? '?'} GB`);
  if (cfg.isRemoteEndpoint) {
    console.log(`Execution Mode    : REMOTE (${cfg.baseUrl})`);
  } else {
    console.log(
      `Metal Profile     : ${plan.tier}${plan.supportedLocal35B ? ` (load=${plan.loadMode}, slots=${plan.parallel}, ctx=${plan.ctxSize}, ubatch=${plan.ubatchSize}, kv=${plan.kvType})` : ` — ${plan.reason}`}`,
    );
  }
  console.log(`Node Binary       : ${process.execPath} (${process.version})`);
  console.log(`Claude CLI        : ${claudeBin || 'MISSING (install Claude Code CLI)'}`);
  console.log(`Metal llama       : ${llamaBin || (cfg.isRemoteEndpoint ? 'N/A (remote)' : 'MISSING (pass --install-llama to setup)')}`);
  console.log(`Qwen4 GGUF Model  : ${modelPath || (cfg.isRemoteEndpoint ? 'N/A (remote)' : 'MISSING (run: polykit-metal setup)')}`);
  console.log(`Compiled Desk CLI : ${compiledCli ? 'READY' : 'MISSING (run: npm run build:fast)'}`);
  console.log(`Spotlight Guard   : ${report.paths.spotlightExcluded ? 'ACTIVE (.metadata_never_index)' : 'NOT SET'}`);
  const harnessMsg =
    harness.status === 'READY'
      ? `READY (${harness.skillsCount} skills, ${harness.hooksCount} hooks, manifest OK)`
      : harness.status === 'DRIFT'
        ? `DRIFT (${harness.driftedFiles.length} files)`
        : 'MISSING';
  console.log(`Harness : ${harnessMsg}`);
  if (!cfg.isRemoteEndpoint) {
    console.log(
      `Gateway Shield    : ${gatewayHealthy ? `UP (${cfg.gatewayUrl} -> :${cfg.port}, NO_PROXY shielded)` : `STOPPED (${cfg.gatewayUrl})`}`,
    );
  }
  console.log(
    `Metal Backend     : ${backendHealthy ? `UP (${cfg.isRemoteEndpoint ? cfg.baseUrl : cfg.backendUrl})` : 'STOPPED (0W GPU)'}`,
  );
}

export function isCompiledDeskStale(repoRoot) {
  const buildDir = 'd' + 'ist';
  const cliJs = path.join(repoRoot, buildDir, 'desk', 'cli', 'cashclaw-cli.js');
  if (!fs.existsSync(cliJs)) return true;
  const srcRoot = path.join(repoRoot, 'src', 'desk');
  if (!fs.existsSync(srcRoot)) return false;
  const stack = [srcRoot];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === '__tests__' || ent.name === 'node_modules') continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith('.ts') && !ent.name.endsWith('.test.ts') && !ent.name.endsWith('.d.ts')) {
        try {
          const relTs = path.relative(srcRoot, full).replace(/\\/g, '/');
          // Skip paths excluded in tsconfig.json (wiring/ and polymarket/trading-pipeline*.ts)
          if (relTs.startsWith('wiring/') || /^polymarket\/trading-pipeline.*\.ts$/.test(relTs)) continue;
          const distJs = path.join(repoRoot, buildDir, 'desk', relTs.replace(/\.ts$/, '.js'));
          if (!fs.existsSync(distJs) || fs.statSync(full).mtimeMs > fs.statSync(distJs).mtimeMs + 1000) {
            return true;
          }
        } catch {
          return true;
        }
      }
    }
  }
  return false;
}

export function ensureCompiledDeskFresh(repoRoot) {
  if (!isCompiledDeskStale(repoRoot)) return false;
  console.log('[polykit-metal] Detected stale/missing compiled desk CLI — running clean build:fast...');
  try {
    const buildInfo = path.join(repoRoot, 'tsconfig.tsbuildinfo');
    if (fs.existsSync(buildInfo)) fs.unlinkSync(buildInfo);
  } catch {
    // ignore
  }
  const pnpmBin = whichSync('pnpm', ['/opt/homebrew/bin', '/usr/local/bin']);
  if (pnpmBin) {
    runChecked(pnpmBin, ['--config.verify-deps-before-run=false', 'build:fast'], { cwd: repoRoot, stdio: 'inherit' }, 'pnpm build:fast');
  } else {
    const npmBin = whichSync('npm', ['/opt/homebrew/bin', '/usr/local/bin']) || 'npm';
    runChecked(npmBin, ['run', 'build:fast'], { cwd: repoRoot, stdio: 'inherit' }, 'npm run build:fast');
  }
  return true;
}

async function cmdSetup(cfg, { skipModel = false, installLlama = false, skipBuild = false } = {}) {
  const hw = detectAppleHardware(cfg.repoRoot);
  console.log(`[polykit-metal] Provisioning on ${hw.chipBrand} (${hw.totalRamGb} GB RAM)...`);
  const apiToken = ensureApiKey(cfg.apiKeyFile);
  materializeRuntimeFiles(cfg, apiToken);
  touchNeverIndex(cfg.modelDir, false);
  if (!skipBuild) {
    ensureCompiledDeskFresh(cfg.repoRoot);
  }

  if (!cfg.isRemoteEndpoint) {
    let llamaBin = resolveLlamaBin(cfg);
    if (!llamaBin && hw.isAppleSilicon) {
      if (installLlama) {
        console.log('[polykit-metal] Installing official Apple Metal llama binary (https://llama-cpp.com/install.sh)...');
        runChecked('/bin/bash', ['-c', 'curl -fsSL https://llama-cpp.com/install.sh | sh'], { stdio: 'inherit' }, 'llama-cpp install');
        llamaBin = resolveLlamaBin(cfg);
      } else {
        console.warn(
          '[polykit-metal] NOTE: `llama` binary not found. Re-run `polykit-metal setup --install-llama` to download the official Apple Metal llama binary.',
        );
      }
    }

    let modelPath = resolveModelPath(cfg);
    const setupPlan = computeMetalServerPlan(hw, {});
    if (!modelPath && !skipModel && setupPlan.supportedLocal35B) {
      const quant = setupPlan.recommendedQuant || 'UD-IQ4_XS';
      const approxGb = setupPlan.recommendedModelGb || 30;
      console.log(`[polykit-metal] Downloading unsloth/Qwen4-35B-A3B-GGUF (${quant}, ~${approxGb} GB for ${hw.totalRamGb} GB RAM)...`);
      fs.mkdirSync(cfg.modelDir, { recursive: true });
      const pySnippet = [
        'from huggingface_hub import snapshot_download',
        `p = snapshot_download("unsloth/Qwen4-35B-A3B-GGUF", allow_patterns=[${JSON.stringify(`*${quant}*.gguf`)}], local_dir=${JSON.stringify(cfg.modelDir)})`,
        'print("MODEL_READY:", p)',
      ].join('; ');
      const uvx = whichSync('uvx', [path.join(cfg.home, '.local', 'bin'), '/opt/homebrew/bin']);
      if (uvx) {
        runChecked(
          uvx,
          ['--from', 'huggingface_hub[hf_transfer]', 'python', '-c', pySnippet],
          { stdio: 'inherit', env: { ...process.env, HF_HUB_ENABLE_HF_TRANSFER: '1' } },
          'GGUF model download (uvx)',
        );
      } else {
        runChecked('python3', ['-c', pySnippet], { stdio: 'inherit' }, 'GGUF model download (python3)');
      }
      modelPath = resolveModelPath(cfg);
    } else if (modelPath && !modelPath.startsWith(cfg.modelDir + path.sep)) {
      fs.mkdirSync(cfg.modelDir, { recursive: true });
      const linkTarget = path.dirname(modelPath);
      const linkPath = path.join(cfg.modelDir, path.basename(linkTarget));
      if (!fs.existsSync(linkPath)) {
        try {
          fs.symlinkSync(linkTarget, linkPath, 'dir');
        } catch {
          // Non-fatal; resolveModelPath checks legacyModelDir too
        }
      }
    }
  }

  console.log('[polykit-metal] Setup complete!');
  await cmdDoctor(cfg, false);
}

async function cmdStop(cfg) {
  writeSecureFile(cfg.pauseAllPath, `stopped ${new Date().toISOString()}\n`, 0o600);

  spawnSync('pkill', ['-TERM', '-f', 'polykit-metal.*\\bui\\b'], { stdio: 'ignore' });
  spawnSync('pkill', ['-TERM', '-f', 'qwen4-start-poly-local'], { stdio: 'ignore' });
  spawnSync('pkill', ['-TERM', '-f', cfg.claudeSettingsPath], { stdio: 'ignore' });

  if (!cfg.isRemoteEndpoint) {
    const pidTargets = [
      { file: cfg.gatewayPidPath, pattern: /metal-gateway\.mjs\b/ },
      { file: cfg.serverPidPath, pattern: /llama\s+serve\b/ },
    ];
    for (const { file: pidFile, pattern } of pidTargets) {
      if (pidFile && fs.existsSync(pidFile)) {
        const pidFromFile = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (isPidMatchingCommand(pidFromFile, pattern)) {
          try {
            process.kill(pidFromFile, 'SIGTERM');
          } catch {
            // Ignore already exited
          }
        }
        try {
          fs.unlinkSync(pidFile);
        } catch {
          // Ignore
        }
      }
    }
    for (const g of findRunningGatewayPids(cfg.gatewayPort)) {
      try {
        process.kill(g.pid, 'SIGTERM');
      } catch {
        // Ignore
      }
    }
    for (const p of findRunningMetalPids(cfg.port)) {
      try {
        process.kill(p.pid, 'SIGTERM');
      } catch {
        // Ignore
      }
    }
    await new Promise((r) => setTimeout(r, 900));
    for (const g of findRunningGatewayPids(cfg.gatewayPort)) {
      try {
        process.kill(g.pid, 'SIGKILL');
      } catch {
        // Ignore
      }
    }
    for (const p of findRunningMetalPids(cfg.port)) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        // Ignore
      }
    }
  }
  console.log(
    `[polykit-metal] Stopped Gateway (:${cfg.gatewayPort}) + Metal server (:${cfg.port}) + desk loop -> 0W GPU heat.`,
  );
}

async function cmdStart(cfg, forceRestartOrOpts = false) {
  const opts =
    typeof forceRestartOrOpts === 'boolean'
      ? { forceRestart: forceRestartOrOpts, backendOnly: false, restartGateway: false }
      : {
          forceRestart: Boolean(forceRestartOrOpts?.forceRestart),
          backendOnly: Boolean(forceRestartOrOpts?.backendOnly),
          restartGateway: Boolean(forceRestartOrOpts?.restartGateway),
        };

  if (opts.backendOnly && fs.existsSync(cfg.pauseAllPath)) {
    return;
  }

  const apiToken = resolveActiveApiToken(cfg, true);
  if (!opts.backendOnly) {
    ensureCompiledDeskFresh(cfg.repoRoot);
    materializeRuntimeFiles(cfg, apiToken);
    for (const f of [cfg.pauseAllPath, cfg.pausePolyPath]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // Ignore
      }
    }
  }

  if (cfg.isRemoteEndpoint) {
    if (await isEndpointHealthy(cfg, apiToken)) {
      console.log(`[polykit-metal] Remote endpoint ${cfg.baseUrl} is UP and reachable.`);
      return;
    }
    throw new Error(`Remote endpoint ${cfg.baseUrl} is unreachable (/health failed).`);
  }

  if (!opts.backendOnly) {
    // Bring up Always-On :8091 gateway FIRST and keep it alive across Metal :8090 hot-reloads
    await ensureGatewayRunning(cfg, opts.restartGateway);
  }

  if (!opts.forceRestart) {
    if (await isBackendHealthy(cfg, apiToken)) {
      console.log(
        `[polykit-metal] Gateway :${cfg.gatewayPort} -> Metal :${cfg.port} is already UP and authenticated.`,
      );
      return;
    }
    // If another start/restart owns metal-start.lock or llama serve is actively loading weights, wait for it instead of killing it
    if (hasOtherActiveStartLock(cfg.startLockPath) || findRunningMetalPids(cfg.port).length > 0) {
      for (let w = 0; w < 90; w++) {
        const ready = opts.backendOnly
          ? await isBackendHealthy(cfg, apiToken)
          : await isEndpointHealthy(cfg, apiToken);
        if (ready) return;
        if (!hasOtherActiveStartLock(cfg.startLockPath) && findRunningMetalPids(cfg.port).length === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (await isBackendHealthy(cfg, apiToken)) return;
    }
  }

  writeSecureFile(cfg.startLockPath, `${JSON.stringify({ pid: process.pid, ts: Date.now() })}\n`, 0o600);
  try {
    const staleProcs = findRunningMetalPids(cfg.port);
    for (const p of staleProcs) {
      try {
        process.kill(p.pid, 'SIGTERM');
      } catch {
        // Ignore
      }
    }
    if (staleProcs.length > 0) {
      for (let w = 0; w < 15; w++) {
        if (findRunningMetalPids(cfg.port).length === 0) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const stubborn = findRunningMetalPids(cfg.port);
      for (const p of stubborn) {
        try {
          process.kill(p.pid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
      if (stubborn.length > 0) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    const hw = detectAppleHardware(cfg.repoRoot);
    const llamaBin = resolveLlamaBin(cfg);
    if (!llamaBin) {
      throw new Error('Metal `llama` binary not found. Run `polykit-metal setup --install-llama` first.');
    }
    const modelPath = resolveModelPath(cfg);
    if (!modelPath) {
      throw new Error(`Qwen4 GGUF model not found in ${cfg.modelDir}. Run \`polykit-metal setup\` first.`);
    }

    const plan = computeMetalServerPlan(hw, {
      host: cfg.host,
      port: cfg.port,
      modelPath,
      apiKeyFile: cfg.apiKeyFile,
      jinjaPath: cfg.jinjaPath,
    });
    if (!plan.supportedLocal35B) {
      throw new Error(plan.reason);
    }

    console.log(
      `[polykit-metal] Starting Apple Metal Qwen4 (${plan.tier}: load=${plan.loadMode}, slots=${plan.parallel}, ctx=${plan.ctxSize}, ubatch=${plan.ubatchSize}, kv=${plan.kvType}) on ${cfg.host}:${cfg.port}...`,
    );
    ensureSecureDir(cfg.stateDir);
    assertNotSymlink(cfg.serverLogPath);
    const logFd = fs.openSync(cfg.serverLogPath, 'w', 0o600);
    fs.fchmodSync(logFd, 0o600);
    const child = spawn(llamaBin, plan.args, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    let childExited = null;
    child.once('exit', (code, sig) => {
      childExited = code ?? sig ?? 1;
    });
    child.unref();
    fs.closeSync(logFd);
    writeSecureFile(cfg.serverPidPath, `${child.pid}\n`, 0o600);

    for (let i = 0; i < 90; i++) {
      if (childExited !== null) break;
      const ready = opts.backendOnly
        ? await isBackendHealthy(cfg, apiToken)
        : await isEndpointHealthy(cfg, apiToken);
      if (ready) {
        const procs = findRunningMetalPids(cfg.port);
        const rssInfo = procs[0] ? `RSS=${procs[0].rssGb} GB` : '';
        console.log(
          `[polykit-metal] Gateway :${cfg.gatewayPort} -> Metal :${cfg.port} READY in ${i + 1}s! (${rssInfo})`,
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    const tail = fs.existsSync(cfg.serverLogPath)
      ? fs.readFileSync(cfg.serverLogPath, 'utf8').split('\n').slice(-30).join('\n')
      : '';
    throw new Error(`Metal :${cfg.port} failed to become healthy within 90s.\n${tail}`);
  } finally {
    try {
      if (fs.existsSync(cfg.startLockPath)) {
        const cur = JSON.parse(fs.readFileSync(cfg.startLockPath, 'utf8'));
        if (Number(cur?.pid) === process.pid) fs.unlinkSync(cfg.startLockPath);
      }
    } catch {
      // Ignore
    }
  }
}

async function cmdStatus(cfg) {
  const apiToken = resolveActiveApiToken(cfg, false);
  const healthy = await isEndpointHealthy(cfg, apiToken);
  const gatewayHealthy = cfg.isRemoteEndpoint ? false : await isGatewayHealthy(cfg);
  const gwProcs = cfg.isRemoteEndpoint ? [] : findRunningGatewayPids(cfg.gatewayPort);
  const procs = cfg.isRemoteEndpoint ? [] : findRunningMetalPids(cfg.port);
  console.log('=== POLYKIT-METAL LIVE STATUS ===');
  console.log(`Endpoint          : ${cfg.baseUrl} (${healthy ? 'HEALTHY' : 'DOWN / 0W GPU'})`);
  if (!cfg.isRemoteEndpoint) {
    const gwPidInfo = gwProcs[0] ? `PID ${gwProcs[0].pid}, ${gwProcs[0].rssMb} MB` : 'not running';
    console.log(
      `Keep-Alive Proxy  : ${cfg.gatewayUrl} -> :${cfg.port} (${gatewayHealthy ? `UP, ${gwPidInfo}` : 'STOPPED'})`,
    );
  }
  if (healthy) {
    try {
      const props = await httpRequestJson({
        baseUrl: cfg.baseUrl,
        reqPath: '/props',
        token: apiToken,
      });
      const nSlots = props.json?.total_slots;
      const nCtx = props.json?.default_generation_settings?.n_ctx;
      if (nSlots !== undefined) {
        console.log(`Slots / Context   : ${nSlots} slot(s) / ${nCtx} tokens`);
      }
    } catch {
      // Ignore
    }
    if (!cfg.isRemoteEndpoint && gatewayHealthy) {
      try {
        const gwM = await httpRequestJson({
          baseUrl: cfg.gatewayUrl,
          reqPath: '/gateway/metrics',
          timeoutMs: 2000,
        });
        if (gwM.status === 200 && gwM.json) {
          const m = gwM.json;
          const kvStr = m.kvCacheHitPct !== null && m.kvCacheHitPct !== undefined ? `${m.kvCacheHitPct}%` : 'n/a';
          console.log(
            `Gateway Telemetry : msgs=${m.messagesTotal ?? 0} active=${m.activeMessageRequests ?? 0}/${m.maxConcurrentMessages ?? 3} kvHit=${kvStr} 429=${m.status429 ?? 0} 504=${m.status504 ?? 0} idleKills=${m.idleKills ?? 0} maxTokCut=${m.maxTokensTruncated ?? 0}`,
          );
        }
      } catch {
        // Ignore
      }
    }
    if (!cfg.isRemoteEndpoint) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2000);
        const mHeaders = apiToken ? { Authorization: `Bearer ${apiToken}` } : {};
        const mResp = await fetch(`http://127.0.0.1:${cfg.port}/metrics`, { headers: mHeaders, signal: ctrl.signal });
        clearTimeout(t);
        if (mResp.ok) {
          const txt = await mResp.text();
          const metricVal = (re) => {
            const match = txt.match(re);
            return match ? Number(match[1]) : null;
          };
          const promptTps = metricVal(/^llamacpp:prompt_tokens_seconds\s+([0-9.eE+-]+)/m);
          const predTps = metricVal(/^llamacpp:predicted_tokens_seconds\s+([0-9.eE+-]+)/m);
          const cachedTok = metricVal(/^llamacpp:prompt_tokens_cached_total\s+([0-9.eE+-]+)/m);
          const draftTotal =
            metricVal(/^llamacpp:spec_decode_num_draft_tokens_total\s+([0-9.eE+-]+)/m) ??
            metricVal(/^llamacpp:n_draft_tokens_total\s+([0-9.eE+-]+)/m);
          const draftAcc =
            metricVal(/^llamacpp:spec_decode_num_accepted_tokens_total\s+([0-9.eE+-]+)/m) ??
            metricVal(/^llamacpp:n_draft_tokens_accepted_total\s+([0-9.eE+-]+)/m);
          const mtpStr = draftTotal && draftTotal > 0 && draftAcc !== null ? `${((draftAcc / draftTotal) * 100).toFixed(1)}%` : 'n/a';
          if (promptTps !== null || predTps !== null) {
            console.log(
              `Metal Telemetry   : prompt=${promptTps !== null ? promptTps.toFixed(1) : 'n/a'} tok/s | gen=${predTps !== null ? predTps.toFixed(1) : 'n/a'} tok/s | cached=${cachedTok ?? 0} tok | MTP-5 accept=${mtpStr}`,
            );
          }
        }
      } catch {
        // Ignore
      }
    }
  }
  if (!cfg.isRemoteEndpoint) {
    if (procs.length > 0) {
      for (const p of procs) {
        console.log(`Metal Process     : PID ${p.pid} | RSS=${p.rssGb} GB | CPU=${p.pcpu}%`);
      }
    } else {
      console.log('Metal Process     : stopped (0W GPU)');
    }
  }
  try {
    const swap = execFileSync('sysctl', ['vm.swapusage', 'vm.loadavg'], { encoding: 'utf8' }).trim();
    const therm = execFileSync('pmset', ['-g', 'therm'], { encoding: 'utf8' }).trim();
    console.log(swap);
    console.log(therm);
  } catch {
    // Ignore on non-macOS
  }
  if (fs.existsSync(cfg.polyLedgerBin)) {
    console.log('--- Desk Scorecard ---');
    spawnSync(cfg.polyLedgerBin, ['scorecard'], { stdio: 'inherit' });
  }
}

async function cmdBench(cfg) {
  await cmdStart(cfg, false);
  const apiToken = resolveActiveApiToken(cfg, true);
  const sharedPrefix = `${LEAN_DESK_SYSTEM_PROMPT}\n\n${buildLeanPolyLiveCommandMd(cfg.cyclePacketPath)}\n`;

  const runProbe = async (label, extraUserText) => {
    const t0 = performance.now();
    const res = await httpRequestJson({
      baseUrl: cfg.baseUrl,
      reqPath: '/v1/messages',
      method: 'POST',
      token: apiToken,
      timeoutMs: 60_000,
      body: {
        model: 'Qwen4-35B-A3B',
        max_tokens: 96,
        thinking: { type: 'enabled', budget_tokens: 256 },
        system: sharedPrefix,
        tools: [
          {
            name: 'Bash',
            description: 'Execute shell command',
            input_schema: {
              type: 'object',
              properties: { command: { type: 'string' } },
              required: ['command'],
            },
          },
        ],
        messages: [{ role: 'user', content: extraUserText }],
      },
    });
    const wallMs = performance.now() - t0;
    return { label, status: res.status, wallMs, usage: res.json?.usage || {} };
  };

  console.log('[polykit-metal] Running Cold + Warm Sticky-KV benchmark...');
  const cold = await runProbe('Cold Prefix + Turn 1', 'Benchmark cycle #1: reply with 1 line READY.');
  const warm = await runProbe('Warm Sticky-KV Turn 2', 'Benchmark cycle #2: reply with 1 line WARM_READY.');

  let scoutMs = 0;
  if (fs.existsSync(cfg.polyLedgerBin)) {
    const tScout = performance.now();
    spawnSync(cfg.polyLedgerBin, ['scout-packet', '--deep', '--out', cfg.benchPacketPath], {
      stdio: 'ignore',
    });
    scoutMs = performance.now() - tScout;
  }

  const procs = cfg.isRemoteEndpoint ? [] : findRunningMetalPids(cfg.port);
  console.log('\n=== POLYKIT-METAL BENCHMARK RESULTS ===');
  console.log(
    `1. ${cold.label.padEnd(22)}: HTTP ${cold.status} | ${(cold.wallMs / 1000).toFixed(2)}s total | in=${cold.usage.input_tokens ?? '?'} out=${cold.usage.output_tokens ?? '?'}`,
  );
  console.log(
    `2. ${warm.label.padEnd(22)}: HTTP ${warm.status} | ${(warm.wallMs / 1000).toFixed(2)}s total | cached=${warm.usage.cache_read_input_tokens ?? '?'} new_in=${warm.usage.input_tokens ?? '?'} out=${warm.usage.output_tokens ?? '?'}`,
  );
  if (scoutMs > 0) {
    console.log(`3. poly-ledger scout-packet: ${(scoutMs / 1000).toFixed(2)}s`);
  }
  if (procs[0]) {
    console.log(`4. Resident Metal Memory   : ${procs[0].rssGb} GB RSS (PID ${procs[0].pid})`);
  }
}

export function classifyDeskSessionExit({
  pausedReason,
  consecutiveRecoverableBreakers = 0,
  maxRecoverableBreakers = 3,
}) {
  if (
    pausedReason === 'hardware-emergency-low-disk' ||
    pausedReason === 'fast-fail-circuit-breaker'
  ) {
    return { action: 'halt', nextConsecutive: consecutiveRecoverableBreakers };
  }
  if (
    pausedReason === 'max-stale-handoff-retries-exceeded' ||
    pausedReason === 'max-chain-retries-exceeded'
  ) {
    const nextConsecutive = consecutiveRecoverableBreakers + 1;
    return {
      action: nextConsecutive >= maxRecoverableBreakers ? 'halt' : 'rotate-recover',
      nextConsecutive,
    };
  }
  if (pausedReason === 'clean-session-rotation') {
    return { action: 'rotate-clean', nextConsecutive: 0 };
  }
  return { action: 'continue', nextConsecutive: 0 };
}

export function pruneOldTranscripts(claudeHome, keepCount = 20) {
  const projectsDir = path.join(claudeHome, 'projects');
  let removed = 0;
  try {
    const rootSt = fs.lstatSync(projectsDir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return 0;
    const files = [];
    for (const sub of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!sub.isDirectory() || sub.isSymbolicLink()) continue;
      const subPath = path.join(projectsDir, sub.name);
      try {
        for (const entry of fs.readdirSync(subPath, { withFileTypes: true })) {
          if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl')) continue;
          const full = path.join(subPath, entry.name);
          files.push({ full, mtimeMs: fs.lstatSync(full).mtimeMs });
        }
      } catch { /* ignore unreadable subdir */ }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of files.slice(Math.max(1, keepCount))) {
      try { fs.unlinkSync(old.full); removed += 1; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return removed;
}

export function findRunningPolyUiPid(stateDir) {
  const pidPath = path.join(stateDir, 'poly-ui.pid');
  try {
    if (!fs.existsSync(pidPath)) return null;
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return null;
    return isPidMatchingCommand(pid, /polykit-metal\.mjs\s+ui/) ? pid : null;
  } catch {
    return null;
  }
}

async function cmdUi(cfg, openTerminal = false, headless = false, dock = false) {
  ensureSecureDir(cfg.stateDir);
  const uiPidPath = path.join(cfg.stateDir, 'poly-ui.pid');
  const existingUiPid = findRunningPolyUiPid(cfg.stateDir);
  if (existingUiPid) {
    console.error(
      `[polykit-metal] Already running (PID ${existingUiPid}). Use \`polykit-metal hud\` for read-only view or \`polykit-metal stop\` first.`,
    );
    process.exitCode = 1;
    return;
  }
  const releaseUiPid = () => {
    try {
      if (fs.existsSync(uiPidPath) && Number(fs.readFileSync(uiPidPath, 'utf8').trim()) === process.pid) {
        fs.unlinkSync(uiPidPath);
      }
    } catch { /* ignore */ }
  };
  if (!openTerminal) {
    assertNotSymlink(uiPidPath);
    try {
      if (fs.existsSync(uiPidPath) && !findRunningPolyUiPid(cfg.stateDir)) fs.unlinkSync(uiPidPath);
    } catch { /* ignore */ }
    try {
      const fd = fs.openSync(uiPidPath, 'wx', 0o600);
      try { fs.writeFileSync(fd, `${process.pid}\n`, 'utf8'); } finally { fs.closeSync(fd); }
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        const holder = findRunningPolyUiPid(cfg.stateDir);
        console.error(
          `[polykit-metal] Already running${holder ? ` (PID ${holder})` : ''}. Use \`polykit-metal hud\` for read-only view or \`polykit-metal stop\` first.`,
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    process.once('exit', releaseUiPid);
    for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
      process.once(sig, () => { releaseUiPid(); process.exit(code); });
    }
  }
  await cmdStart(cfg, false);
  const apiToken = resolveActiveApiToken(cfg, true);
  materializeRuntimeFiles(cfg, apiToken);

  if (openTerminal) {
    const cmdLine = `${shQuote(cfg.polykitBin)} ui`;
    const hudLine = `${shQuote(cfg.polykitBin)} hud`;
    const hudAlreadyRunning =
      dock && spawnSync('pgrep', ['-f', 'poly-top-hud\\.mjs'], { stdio: 'ignore', timeout: 2000 }).status === 0;
    const spawnHud = dock && !hudAlreadyRunning;
    const osaLines = [
      'tell application "Terminal"',
      '  set hudWinId to ""',
      ...(spawnHud
        ? [
            `  set hudTab to do script ${JSON.stringify(hudLine)}`,
            '  delay 0.4',
            '  repeat with w in windows',
            '    try',
            '      repeat with t in tabs of w',
            '        if tty of t is (tty of hudTab) then',
            '          set bounds of w to {40, 45, 980, 285}',
            '          set hudWinId to (id of w as text)',
            '        end if',
            '      end repeat',
            '    end try',
            '  end repeat',
          ]
        : []),
      `  set newTab to do script ${JSON.stringify(cmdLine)}`,
      '  delay 0.8',
      '  repeat with w in windows',
      '    try',
      '      repeat with t in tabs of w',
      '        if tty of t is (tty of newTab) then',
      ...(spawnHud ? ['          set bounds of w to {40, 290, 980, 960}'] : []),
      '          return "TERMINAL_WINDOW_ID=" & (id of w as text) & " HUD_WINDOW_ID=" & hudWinId & " TTY=" & (tty of newTab)',
      '        end if',
      '      end repeat',
      '    end try',
      '  end repeat',
      '  return "TTY=" & (tty of newTab)',
      'end tell',
    ];
    try {
      const out = execFileSync('osascript', ['-e', osaLines.join('\n')], { encoding: 'utf8' }).trim();
      const layoutLabel = spawnHud ? '2-tier docked desk' : '1-tab Quant Cockpit';
      console.log(`[polykit-metal] Opened macOS Terminal ${layoutLabel} -> ${out}`);
    } catch (err) {
      console.error(
        `[polykit-metal] WARN: Could not open macOS Terminal via osascript (${err instanceof Error ? err.message : String(err)}).\n` +
          '  Grant Automation permission in System Settings > Privacy & Security > Automation, or run `polykit-metal ui`.',
      );
      process.exitCode = 1;
    }
    return;
  }

  const claudeBin = resolveClaudeBin(cfg);
  if (!claudeBin) {
    throw new Error('Claude Code CLI not found. Install Claude Code first.');
  }
  const flags = probeClaudeFlags(claudeBin);
  let fastExits = 0;
  let consecutiveRecoverableBreakers = 0;
  let consecutivePreflightBypasses = 0;
  let consecutiveHwBrakes = 0;
  let supervisorLoopIter = 0;

  while (!fs.existsSync(cfg.pauseAllPath) && !fs.existsSync(cfg.pausePolyPath)) {
    pruneOldTranscripts(cfg.claudeHome, 20);
    const handoffPath = path.join(cfg.repoRoot, 'data', 'poly-next-input.json');
    // Launch qwen-poly TUI immediately on first boot (iter 0); apply quiet/hw preflight between subsequent rotations
    if (supervisorLoopIter > 0) {
      const handoff = readHandoffSafe(handoffPath);
      const preflight = evaluateSupervisorPreflight({
        handoff,
        hw: sampleHostLoad(),
        consecutiveBypasses: consecutivePreflightBypasses,
        consecutiveHwBrakes,
        postureMode: handoff?.postureMode ?? null,
        tradeableCandidateCount: handoff?.tradeableCandidateCount ?? null,
      });
      if (
        preflight.action === 'sleep-hw-brake' ||
        preflight.action === 'bypass-zero-candidate' ||
        preflight.action === 'short-circuit-bat-chien'
      ) {
        if (preflight.action === 'sleep-hw-brake') {
          consecutiveHwBrakes += 1;
        } else {
          consecutivePreflightBypasses += 1;
        }
        touchHandoffHeartbeat(handoffPath);
        process.stdout.write(`[polykit-metal] supervisor preflight: ${preflight.reason} — sleeping ${preflight.sleepSec}s (0 LLM tokens)\n`);
        await new Promise((r) => setTimeout(r, preflight.sleepSec * 1000));
        continue;
      }
    }
    supervisorLoopIter += 1;
    consecutivePreflightBypasses = 0;
    consecutiveHwBrakes = 0;
    if (!(await isEndpointHealthy(cfg, apiToken))) {
      await cmdStart(cfg, false);
    }
    try {
      if (fs.existsSync(cfg.trackerPath)) fs.unlinkSync(cfg.trackerPath);
    } catch {
      // Ignore
    }

    // Concise visible Turn-1 prompt; full handoff is injected invisibly via SessionStart additionalContext
    const prompt = '/poly-live';
    const claudeArgs = ['--dangerously-skip-permissions', '--settings', cfg.claudeSettingsPath, '--model', 'Qwen4-35B-A3B'];
    if (flags.hasSettingSources) claudeArgs.push('--setting-sources', 'project');
    if (flags.hasStrictMcpConfig) claudeArgs.push('--strict-mcp-config');
    if (flags.hasTools) claudeArgs.push('--tools', 'Bash,Skill');
    if (flags.hasEffort) claudeArgs.push('--effort', 'low');
    if (flags.hasExcludeDynamic) claudeArgs.push('--exclude-dynamic-system-prompt-sections');
    const uiPlan = computeMetalServerPlan(detectAppleHardware(), { modelPath: cfg.modelPath });
    const uiMaxCtx = Number(uiPlan.perSlotCtxSize || 65536);
    const uiAutoCompactPct = String(Math.min(85, Math.max(25, Number(process.env.POLYKIT_AUTOCOMPACT_PCT || 45))));
    if (flags.hasAutocompact) claudeArgs.push('--autocompact', 'auto');
    if (flags.hasSystemPromptSnapshot) claudeArgs.push('--system-prompt-snapshot', 'on');
    if (flags.hasSystemPrompt) {
      claudeArgs.push('--system-prompt', LEAN_DESK_SYSTEM_PROMPT);
    } else {
      claudeArgs.push('--append-system-prompt', LEAN_DESK_SYSTEM_PROMPT);
    }
    if (headless) claudeArgs.push('-p');
    claudeArgs.push(prompt);

    const startTs = Date.now();
    const noProxyShield = buildNoProxyValue(process.env.NO_PROXY || process.env.no_proxy || '');
    const childEnv = {
      ...process.env,
      PATH: `${cfg.binDir}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
      CLAUDE_CONFIG_DIR: cfg.claudeHome,
      ANTHROPIC_BASE_URL: cfg.baseUrl,
      ANTHROPIC_AUTH_TOKEN: apiToken,
      NO_PROXY: noProxyShield,
      no_proxy: noProxyShield,
      POLYKIT_REPO_ROOT: cfg.repoRoot,
      POLYKIT_STATE_DIR: cfg.stateDir,
      POLYKIT_CYCLE_PACKET: cfg.cyclePacketPath,
      POLYKIT_SESSION_STARTED_AT_MS: String(startTs),
      POLYKIT_MAX_TRANSCRIPT_BYTES: String(
        process.env.POLYKIT_MAX_TRANSCRIPT_BYTES || (uiMaxCtx <= 32768 ? 140_000 : 220_000),
      ),
      PAPER_TRADES_DB: path.join(cfg.repoRoot, 'data', 'paper-trades.db'),
      POLY_HANDOFF_PATH: path.join(cfg.repoRoot, 'data', 'poly-next-input.json'),
      CLAUDE_CODE_MAX_THINKING_TOKENS: String(process.env.POLYKIT_MAX_THINKING_TOKENS || '256'),
      CLAUDE_CODE_DISABLE_WATCH: '1',
      CLAUDE_CODE_MODEL_CAPABILITIES:
        'qwen4*=fast_mode,effort,xhigh_effort,adaptive_thinking,lean_prompt;Qwen4*=fast_mode,effort,xhigh_effort,adaptive_thinking,lean_prompt',
      CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: '1',
      CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS: '1',
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
      CLAUDE_CODE_NORMALIZE_PREFIX_CACHE: '1',
      CLAUDE_CODE_PLAIN_DELTA_FAST_PATH: '1',
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
      LIVE_TRADING_ENABLED: 'false',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(uiMaxCtx),
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: uiAutoCompactPct,
    };
    delete childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ORCA_AGENT_HOOK_PORT;
    delete childEnv.ORCA_AGENT_HOOK_TOKEN;
    delete childEnv.ORCA_AGENT_HOOK_ENDPOINT;
    if (!cfg.isRemoteEndpoint && process.env.POLYKIT_ALLOW_OUTBOUND_PROXY !== '1') {
      delete childEnv.HTTP_PROXY;
      delete childEnv.HTTPS_PROXY;
      delete childEnv.ALL_PROXY;
      delete childEnv.http_proxy;
      delete childEnv.https_proxy;
      delete childEnv.all_proxy;
    }

    const caffeinate = whichSync('caffeinate', ['/usr/bin']);
    const runBin = caffeinate || claudeBin;
    const runArgs = caffeinate ? ['-i', claudeBin, ...claudeArgs] : claudeArgs;
    let headlessFd = null;
    if (headless) {
      const hLog = path.join(cfg.stateDir, 'poly-headless.log');
      try {
        if (fs.existsSync(hLog) && fs.statSync(hLog).size >= 2 * 1024 * 1024) {
          fs.renameSync(hLog, `${hLog}.1`);
        }
        headlessFd = fs.openSync(hLog, 'a', 0o600);
      } catch { headlessFd = null; }
    }
    let res;
    if (!headless) {
      const seqLabel = Number(readHandoffSafe(handoffPath)?.sessionSeq || 0);
      process.stdout.write(
        `\x1b[1;36m+========================================================================+\x1b[0m\n` +
          `\x1b[1;36m|\x1b[0m \x1b[1mPOLYKIT v4 METAL DESK\x1b[0m  Seq #${seqLabel} | Model: Qwen4-35B-A3B | Paper Mode\n` +
          `\x1b[1;36m|\x1b[0m \x1b[2mRead-only monitor: \`polykit-metal hud\` | Fleet daemon: \`install.sh --install-service\`\x1b[0m\n` +
          `\x1b[1;36m+========================================================================+\x1b[0m\n`,
      );
    }
    try {
      res = spawnSync(runBin, runArgs, {
        cwd: cfg.deskWorkspace,
        env: childEnv,
        stdio: headless ? ['ignore', headlessFd ?? 'ignore', headlessFd ?? 'ignore'] : 'inherit',
      });
    } finally {
      if (headlessFd !== null) { try { fs.closeSync(headlessFd); } catch { /* ignore */ } }
    }
    const exitCode =
      res.signal === 'SIGINT'
        ? 130
        : res.signal === 'SIGTERM'
          ? 143
          : (res.status ?? 1);
    const elapsedSec = (Date.now() - startTs) / 1000;

    let pausedReason = '';
    try {
      if (fs.existsSync(cfg.trackerPath)) {
        pausedReason = JSON.parse(fs.readFileSync(cfg.trackerPath, 'utf8')).pausedReason || '';
      }
    } catch {
      pausedReason = '';
    }

    if (fs.existsSync(cfg.pauseAllPath) || fs.existsSync(cfg.pausePolyPath)) break;
    const verdict = classifyDeskSessionExit({
      pausedReason,
      consecutiveRecoverableBreakers,
      maxRecoverableBreakers: 3,
    });
    consecutiveRecoverableBreakers = verdict.nextConsecutive;
    if (verdict.action === 'halt') {
      console.error(`[polykit-metal] Halting desk loop due to circuit breaker: ${pausedReason}`);
      process.exit(1);
    }
    if (verdict.action === 'rotate-recover') {
      fastExits = 0;
      console.warn(
        `[polykit-metal] Recovering from ${pausedReason} (${consecutiveRecoverableBreakers}/3) -> rotating to fresh lean KV context in 3s...`,
      );
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (verdict.action === 'rotate-clean') {
      fastExits = 0;
      console.log('[polykit-metal] Clean 4-cycle rotation -> starting fresh lean KV context in 1.5s...');
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    if (exitCode === 130 || exitCode === 143) {
      process.exit(exitCode);
    }
    if (exitCode !== 0 && elapsedSec < 12) {
      fastExits += 1;
      if (fastExits >= 2) {
        console.error(`[polykit-metal] Exiting rotation loop after 2 rapid error exits (<12s, code=${exitCode}).`);
        process.exit(exitCode);
      }
    } else {
      fastExits = 0;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const sub = (argv[0] || 'status').toLowerCase();
  const cfg = resolveConfig();

  switch (sub) {
    case 'doctor':
      await cmdDoctor(cfg, argv.includes('--json'));
      break;
    case 'setup':
    case 'install':
      await cmdSetup(cfg, {
        skipModel: argv.includes('--skip-model'),
        installLlama: argv.includes('--install-llama'),
        skipBuild: argv.includes('--skip-build'),
      });
      break;
    case 'start':
    case 'local':
      await cmdStart(cfg, {
        forceRestart: argv.includes('--restart'),
        backendOnly: argv.includes('--backend-only'),
        restartGateway: argv.includes('--restart-gateway'),
      });
      break;
    case 'restart':
      await cmdStart(cfg, {
        forceRestart: true,
        backendOnly: argv.includes('--backend-only'),
        restartGateway: argv.includes('--restart-gateway'),
      });
      break;
    case 'stop':
    case 'colab':
      await cmdStop(cfg);
      break;
    case 'status':
      await cmdStatus(cfg);
      break;
    case 'bench':
      await cmdBench(cfg);
      break;
    case 'ui':
      await cmdUi(
        cfg,
        argv.includes('--open-terminal'),
        argv.includes('--headless'),
        argv.includes('--dock') && !argv.includes('--no-hud'),
      );
      break;
    case 'hud': {
      const hudScript = path.join(cfg.repoRoot, 'scripts', 'polykit-metal', 'hud', 'poly-top-hud.mjs');
      const hudArgs = ['--no-warnings', hudScript, '--repo', cfg.repoRoot, '--state-dir', cfg.stateDir, ...argv.slice(1)];
      const r = spawnSync(process.execPath, hudArgs, { stdio: 'inherit' });
      process.exit(r.status ?? 0);
    }
    case 'daemon': {
      const daemonScript = path.join(cfg.repoRoot, 'scripts', 'polykit-metal', 'poly-quant-daemon.mjs');
      const daemonArgs = ['--no-warnings', daemonScript, ...(argv.slice(1).length ? argv.slice(1) : ['status'])];
      const r = spawnSync(process.execPath, daemonArgs, { stdio: 'inherit' });
      process.exit(r.status ?? 0);
    }
    case 'harness-manifest': {
      const hooksDir = path.dirname(cfg.riskGuardHookPath);
      const manifest = computeHarnessManifest(cfg.harnessDir, hooksDir);
      const manifestPath = path.join(cfg.harnessDir, 'manifest.json');
      if (argv.includes('--write')) {
        fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        console.log(`Wrote ${manifestPath} (${Object.keys(manifest.files).length} files)`);
      } else {
        const info = inspectHarnessState(cfg);
        if (info.status === 'READY') {
          console.log(`Harness manifest OK (${Object.keys(manifest.files).length} files)`);
        } else {
          console.error(`Harness manifest ${info.status}: ${info.driftedFiles.join(', ') || 'missing manifest.json'}`);
          process.exit(1);
        }
      }
      break;
    }
    default:
      console.log(
        'Usage: polykit-metal <doctor|setup [--skip-model] [--install-llama]|start|restart|stop|status|bench|ui [--open-terminal] [--dock]|hud [--once]|harness-manifest [--write]>',
      );
      process.exit(2);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`[polykit-metal] ERROR: ${err?.message || err}`);
    process.exit(1);
  });
}
