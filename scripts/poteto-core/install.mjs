#!/usr/bin/env node
/**
 * scripts/poteto-core/install.mjs — Portable, idempotent 1,000-Mac fleet installer for poteto-core.
 * Resolves `process.execPath` and `os.homedir()` dynamically (zero hardcoded usernames or Homebrew paths),
 * stamps SHA-256 `manifest.json`, and updates ~/.claude/settings.json & ~/.gemini/settings.json with backups.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_FILES = [
  'repeat-loop-breaker.cjs',
  'sha-review-gate.cjs',
  'safe-merge-gate.mjs',
  'poteto-gemini-adapter.cjs',
];

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function replaceOrAppendHook(arr, matchSubstr, newEntry) {
  const idx = arr.findIndex((e) => (e.hooks || []).some((h) => String(h.command || '').includes(matchSubstr)));
  if (idx >= 0) arr[idx] = newEntry;
  else arr.push(newEntry);
}

function resolveStableNodeBin(rawExecPath = process.execPath) {
  if (process.env.POTETO_NODE_BIN) return process.env.POTETO_NODE_BIN;
  if (String(rawExecPath).includes('/Cellar/node/')) {
    for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
      try {
        if (fs.existsSync(candidate) && fs.realpathSync(candidate) === rawExecPath) return candidate;
      } catch {
        // Ignore broken symlink
      }
    }
  }
  return rawExecPath;
}

function writeAtomicJson(filePath, obj) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function installPotetoCore({
  homeDir = os.homedir(),
  nodeBin = resolveStableNodeBin(process.execPath),
  wireClaude = true,
  wireGemini = true,
} = {}) {
  const major = Number(process.versions.node.split('.')[0]);
  const minor = Number(process.versions.node.split('.')[1]);
  if (major < 22 || (major === 22 && minor < 5)) {
    throw new Error(`Node >= 22.5 required for PolyKit/poteto-core (detected ${process.versions.node}).`);
  }

  const targetCoreDir = path.join(homeDir, '.claude', 'poteto-core');
  const targetBinDir = path.join(homeDir, '.local', 'bin');
  const stateDir = path.join(homeDir, '.local', 'share', 'poteto-core', 'state');
  fs.mkdirSync(targetCoreDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetBinDir, { recursive: true, mode: 0o755 });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const manifest = { version: 1, installedAt: new Date().toISOString(), nodeBin, files: {} };
  for (const name of CORE_FILES) {
    const src = path.join(__dirname, name);
    const dst = path.join(targetCoreDir, name);
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o755);
    manifest.files[name] = sha256(dst);
  }

  const cliMap = [
    ['poteto-merge.mjs', 'poteto-merge'],
    ['poteto-omni-audit.sh', 'poteto-omni-audit'],
  ];
  for (const [srcName, dstName] of cliMap) {
    const dst = path.join(targetBinDir, dstName);
    fs.copyFileSync(path.join(__dirname, srcName), dst);
    fs.chmodSync(dst, 0o755);
    manifest.files[`bin/${dstName}`] = sha256(dst);
  }
  fs.writeFileSync(path.join(targetCoreDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });

  const claudeSettings = path.join(homeDir, '.claude', 'settings.json');
  if (wireClaude && fs.existsSync(claudeSettings)) {
    fs.copyFileSync(claudeSettings, `${claudeSettings}.bak-poteto-install`);
    const cfg = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'));
    const hooks = (cfg.hooks = cfg.hooks || {});
    const preCmd = `"${nodeBin}" "${path.join(targetCoreDir, 'repeat-loop-breaker.cjs')}"`;
    const shaCmd = `"${nodeBin}" "${path.join(targetCoreDir, 'sha-review-gate.cjs')}"`;
    replaceOrAppendHook((hooks.PreToolUse = hooks.PreToolUse || []), 'poteto-core/repeat-loop-breaker.cjs', {
      matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: preCmd }],
    });
    replaceOrAppendHook((hooks.PostToolUse = hooks.PostToolUse || []), 'poteto-core/sha-review-gate.cjs', {
      matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: shaCmd }],
    });
    replaceOrAppendHook((hooks.SubagentStop = hooks.SubagentStop || []), 'poteto-core/sha-review-gate.cjs', {
      matcher: '*',
      hooks: [{ type: 'command', command: shaCmd }],
    });
    writeAtomicJson(claudeSettings, cfg);
  }

  const geminiSettings = path.join(homeDir, '.gemini', 'settings.json');
  if (wireGemini && fs.existsSync(geminiSettings)) {
    fs.copyFileSync(geminiSettings, `${geminiSettings}.bak-poteto-install`);
    const gcfg = JSON.parse(fs.readFileSync(geminiSettings, 'utf8'));
    const ghooks = (gcfg.hooks = gcfg.hooks || {});
    const adapter = path.join(targetCoreDir, 'poteto-gemini-adapter.cjs');
    replaceOrAppendHook((ghooks.BeforeTool = ghooks.BeforeTool || []), 'poteto-gemini-adapter.cjs', {
      hooks: [{ type: 'command', command: `"${nodeBin}" "${adapter}" before`, timeout: 5000 }],
    });
    replaceOrAppendHook((ghooks.AfterTool = ghooks.AfterTool || []), 'poteto-gemini-adapter.cjs', {
      hooks: [{ type: 'command', command: `"${nodeBin}" "${adapter}" after`, timeout: 5000 }],
    });
    writeAtomicJson(geminiSettings, gcfg);
  }

  return { ok: true, targetCoreDir, targetBinDir, filesInstalled: Object.keys(manifest.files).length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = installPotetoCore();
  console.log(JSON.stringify(res, null, 2));
}
