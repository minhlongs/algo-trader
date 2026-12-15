/**
 * qk-bootstrap.mjs — Smart First-Run Bootstrap for QuantKit 1-Command UX (<= 200 LOC).
 *
 * Auto-probes hardware (Apple Silicon + RAM + :8090), picks optimal Brain Mode
 * (Local Qwen4 Metal via Hugging Face $0 bandwidth / Cloud BYOK 0600 / Observer 0 MB),
 * handles inline Ed25519 license activation, and hands off straight into War Room TUI.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { execFileSync, spawnSync } from 'node:child_process';

export const DEFAULT_HF_GGUF_URL = 'https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF/resolve/main/Qwen3-30B-A3B-Q4_K_M.gguf';
export const LIGHT_HF_GGUF_URL = 'https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF/resolve/main/Qwen3-30B-A3B-Q3_K_M.gguf';

export function selectGgufUrlForRam(ramGb, env = process.env) {
  if (env.QUANTKIT_MODEL_URL) return env.QUANTKIT_MODEL_URL;
  return Number(ramGb) >= 48 ? DEFAULT_HF_GGUF_URL : LIGHT_HF_GGUF_URL;
}

const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function resolveLlamaServerBin(env = process.env) {
  const home = env.HOME || os.homedir();
  const candidates = [
    env.QUANTKIT_LLAMA_BIN,
    path.join(home, '.local', 'share', 'quantkit', 'runtime', 'llama', 'llama-server'),
    '/opt/homebrew/bin/llama-server',
    '/usr/local/bin/llama-server',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  const found = spawnSync('sh', ['-c', 'command -v llama-server'], { encoding: 'utf8' });
  return found.status === 0 ? found.stdout.trim() : null;
}

export function installLlamaServerLaunchd({ env = process.env, modelPath, llamaBin, loadLaunchd = true } = {}) {
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const bin = llamaBin || resolveLlamaServerBin(env);
  if (!bin) return { ok: false, reason: 'llama_server_not_found' };
  if (!modelPath || !fs.existsSync(modelPath)) return { ok: false, reason: 'model_not_found' };

  const label = 'com.quantkit.llama-server';
  const plistPath = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const logDir = path.join(stateDir, 'logs');
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const args = [bin, '-m', modelPath, '--host', '127.0.0.1', '--port', '8090', '--ctx-size', '32768', '--parallel', '2', '-ngl', '99'];
  const argsXml = args.map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n');
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>Label</key><string>${label}</string>`,
    `  <key>ProgramArguments</key><array>\n${argsXml}\n  </array>`,
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    `  <key>StandardOutPath</key><string>${xmlEscape(path.join(logDir, 'llama-server.out.log'))}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(path.join(logDir, 'llama-server.err.log'))}</string>`,
    '</dict></plist>',
    '',
  ].join('\n');
  fs.writeFileSync(plistPath, plist, 'utf8');

  let bootstrapped = false;
  if (loadLaunchd && process.platform === 'darwin' && typeof process.getuid === 'function' && path.resolve(home) === path.resolve(os.homedir())) {
    const domain = `gui/${process.getuid()}`;
    try { execFileSync('launchctl', ['bootout', `${domain}/${label}`], { stdio: 'ignore' }); } catch { /* not loaded */ }
    try {
      execFileSync('launchctl', ['bootstrap', domain, plistPath], { stdio: 'ignore' });
      bootstrapped = true;
    } catch { /* non-fatal */ }
  }
  return { ok: true, label, plistPath, bin, modelPath, bootstrapped };
}

const BYOK_ENDPOINTS = Object.freeze({
  openrouter: 'https://openrouter.ai/api/v1',
  qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  deepseek: 'https://api.deepseek.com/v1',
});

export function defaultProviderPath(env = process.env) {
  return path.join(env.HOME || os.homedir(), '.config', 'quantkit', 'provider.json');
}

export function readProviderConfig(env = process.env) {
  const p = defaultProviderPath(env);
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

export function writeProviderConfig0600(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

function hasCommand(cmd) {
  return spawnSync('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', '_', String(cmd)], { stdio: 'ignore' }).status === 0;
}

export async function detectHardwareProfile({
  platform = os.platform(),
  arch = os.arch(),
  totalMemBytes = os.totalmem(),
  cmdProbe = hasCommand,
  healthProbe = null,
} = {}) {
  const ramGb = Math.max(1, Math.round(totalMemBytes / (1024 ** 3)));
  const isAppleSilicon = platform === 'darwin' && arch === 'arm64';
  const recommendLocalMetal = isAppleSilicon && ramGb >= 32;
  const hasBrew = Boolean(cmdProbe('brew'));
  const hasLlamaServer = Boolean(cmdProbe('llama-server'));
  const metal8090Up = healthProbe
    ? Boolean(await healthProbe())
    : await fetch('http://127.0.0.1:8090/health', { signal: AbortSignal.timeout(500) }).then((r) => r.ok).catch(() => false);
  return {
    platform, arch, ramGb, isAppleSilicon, recommendLocalMetal,
    hasBrew, hasLlamaServer, metal8090Up,
    recommendedBrain: recommendLocalMetal ? 'local-metal' : 'cloud-byok',
  };
}

function defaultRunCmd(cmd, args) {
  return spawnSync(cmd, args, { stdio: 'inherit' }).status === 0;
}

export async function runFirstRunBootstrap({
  env = process.env,
  force = false,
  stdin = process.stdin,
  stdout = process.stdout,
  licensePath,
  machineHash,
  activateFn,
  readLicenseFn,
  detectHwFn = detectHardwareProfile,
  runCmdFn = defaultRunCmd,
} = {}) {
  const providerPath = defaultProviderPath(env);
  const existing = readProviderConfig(env);
  if (!force && existing) return { ok: true, skipped: true, reason: 'already_configured', config: existing };
  if (!stdin?.isTTY) return { ok: !force, skipped: true, reason: 'non_tty', config: existing };

  const hw = await detectHwFn();
  const write = (line) => stdout.write(`${line}\n`);
  write('\n=== QuantKit First-Run Setup (1-Command Bootstrap) ===');
  write(`[1/3] Hardware: ${hw.platform}/${hw.arch} | RAM ${hw.ramGb} GB | :8090=${hw.metal8090Up ? 'UP' : 'OFF'} | Recommend: ${hw.recommendedBrain}`);

  let muteEcho = false;
  const mutedOut = new Writable({
    write(chunk, _enc, cb) {
      if (!muteEcho) stdout.write(chunk);
      cb();
    },
  });
  mutedOut.isTTY = Boolean(stdout?.isTTY);
  const rl = readline.createInterface({ input: stdin, output: mutedOut, terminal: Boolean(stdout?.isTTY) });
  const ac = new AbortController();
  rl.once('close', () => ac.abort());

  const ask = async (promptText, secret = false) => {
    if (ac.signal.aborted) return null;
    try {
      if (secret) {
        stdout.write(promptText);
        muteEcho = true;
      }
      const ans = await rl.question(secret ? '' : promptText, { signal: ac.signal });
      if (secret) {
        muteEcho = false;
        stdout.write('\n');
      }
      return ans.trim();
    } catch {
      muteEcho = false;
      return null;
    }
  };

  try {
    write('\n[2/3] Choose AI Brain Mode:');
    if (hw.recommendLocalMetal) {
      write('  [1] Local Qwen4 Metal (Recommended — >=32GB Apple Silicon, $0/mo)');
      write('  [2] Cloud BYOK (OpenRouter / Qwen Cloud / DeepSeek API key)');
      write('  [3] Paper / Observer Mode (0 MB download, open War Room now)');
    } else {
      write('  [1] Cloud BYOK (Recommended — OpenRouter / Qwen Cloud / DeepSeek)');
      write('  [2] Paper / Observer Mode (0 MB download, open War Room now)');
      write('  [3] Local Qwen4 Metal (Warning: needs >=32GB RAM, slow on smaller machines)');
    }
    const rawChoice = await ask('Select [1-3] (default 1): ');
    if (rawChoice === null) return { ok: false, skipped: true, reason: 'aborted_eof', config: existing };
    const choice = rawChoice || '1';
    const brain = hw.recommendLocalMetal
      ? (choice === '2' ? 'cloud-byok' : choice === '3' ? 'observer' : 'local-metal')
      : (choice === '2' ? 'observer' : choice === '3' ? 'local-metal' : 'cloud-byok');

    let config = { mode: brain, brain, configuredAt: new Date().toISOString() };
    if (brain === 'local-metal') {
      const modelDir = path.join(env.HOME || os.homedir(), '.local', 'share', 'quantkit', 'models');
      const modelUrl = selectGgufUrlForRam(hw.ramGb, env);
      if (!/^https:\/\/[^\s]+$/i.test(modelUrl)) throw new Error('invalid_model_url_https_required');
      const modelPath = path.join(modelDir, path.basename(modelUrl.split('?')[0]) || 'qwen4.gguf');
      if (hw.metal8090Up) {
        write('[qk] Local Metal server on :8090 is already UP — reusing it.');
      } else {
        if (!hw.hasLlamaServer && hw.hasBrew) {
          write('[qk] Installing llama.cpp via Homebrew (signed, $0 Apple Dev)...');
          if (!runCmdFn('brew', ['install', 'llama.cpp'])) write('[qk] Warning: brew install llama.cpp exited non-zero.');
        }
        fs.mkdirSync(modelDir, { recursive: true, mode: 0o700 });
        if (!fs.existsSync(modelPath)) {
          write(`[qk] Downloading GGUF with resume (curl -C -) -> ${modelPath}`);
          if (!runCmdFn('curl', ['-fL', '-C', '-', '-o', modelPath, '--', modelUrl])) {
            write('[qk] Warning: model download incomplete — re-run `qk setup` to resume.');
          }
        }
        if (fs.existsSync(modelPath)) {
          const ld = installLlamaServerLaunchd({ env, modelPath });
          if (ld.ok) write(`[qk] Installed llama-server LaunchAgent (:8090) -> ${ld.plistPath}`);
        }
      }
      config = { ...config, endpoint: 'http://127.0.0.1:8090/v1', modelPath };
    } else if (brain === 'cloud-byok') {
      const provIn = await ask('Provider [openrouter/qwen/deepseek] (default openrouter): ');
      if (provIn === null) return { ok: false, skipped: true, reason: 'aborted_eof', config: existing };
      const provRaw = provIn.toLowerCase() || 'openrouter';
      const provider = BYOK_ENDPOINTS[provRaw] ? provRaw : 'openrouter';
      const apiKey = await ask(`Paste ${provider} API key (hidden, saved 0600, Enter to skip): `, true);
      if (apiKey === null) return { ok: false, skipped: true, reason: 'aborted_eof', config: existing };
      config = { ...config, provider, baseUrl: BYOK_ENDPOINTS[provider], ...(apiKey ? { apiKey } : {}) };
    }

    writeProviderConfig0600(providerPath, config);
    write(`[qk] Saved Brain config (0600): brain=${config.brain}`);

    const lic = readLicenseFn ? readLicenseFn({ licensePath, machineHash }) : { allowEntries: false };
    let licenseActivated = Boolean(lic?.allowEntries);
    if (!licenseActivated) {
      write(`\n[3/3] License (Optional — press Enter for Observer/Demo mode)\n  Machine ID: ${machineHash || 'unknown'}`);
      const keyInput = await ask('Paste license key (qk_live_...) or Enter to open War Room: ');
      if (keyInput && activateFn) {
        const res = activateFn(keyInput, { licensePath, machineHash });
        licenseActivated = Boolean(res?.saved ?? res?.ok);
        const failReason = res?.verification?.reason || res?.reason || 'invalid';
        write(licenseActivated ? '[qk] License activated.' : `[qk] License skipped (${failReason}). Entering Observer mode.`);
      }
    } else {
      write(`\n[3/3] License already active (tier=${lic.claims?.tier ?? 'licensed'}).`);
    }

    return { ok: true, skipped: false, config, hw, licenseActivated };
  } finally {
    rl.close();
  }
}
