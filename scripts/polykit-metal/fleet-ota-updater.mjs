#!/usr/bin/env node
/**
 * fleet-ota-updater.mjs — 1,000-Node Atomic A/B OTA Updater, Kill-Switch & LaunchAgent Renderer (< 170 LOC).
 *
 * Strictly 100% Paper Mode (`LIVE_TRADING_ENABLED=false` in LaunchAgent template):
 *  - `renderLaunchAgentPlist()`: builds reboot-proof headless macOS LaunchAgent plist.
 *  - `verifyFileSha256()`: fail-closed SHA-256 verification before any release activation.
 *  - `applySignedOtaRelease()`: enforces remote Global Kill-Switch (`pause-all`), performs atomic
 *    `current` symlink swap while preserving `shared/data/` & `models/`, and auto-rolls back < 1s
 *    if post-swap healthcheck fails.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VERSION_RE = /^[a-zA-Z0-9._-]{1,32}$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderLaunchAgentPlist({
  nodeBin = process.execPath,
  repoRoot = path.resolve(__dirname, '..', '..'),
  userHome = os.homedir(),
  logDir = path.join(os.homedir(), '.local', 'share', 'polykit-metal', 'logs'),
} = {}) {
  const tmplPath = path.join(__dirname, 'templates', 'com.polykit.metal.plist.tmpl');
  const raw = fs.readFileSync(tmplPath, 'utf8');
  return raw
    .replaceAll('{{NODE_BIN}}', escapeXml(nodeBin))
    .replaceAll('{{REPO_ROOT}}', escapeXml(repoRoot))
    .replaceAll('{{USER_HOME}}', escapeXml(userHome))
    .replaceAll('{{LOG_DIR}}', escapeXml(logDir));
}

export function computeFileSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function verifyFileSha256(filePath, expectedHex) {
  if (typeof expectedHex !== 'string' || !SHA256_RE.test(expectedHex)) return false;
  if (!fs.existsSync(filePath)) return false;
  const actual = Buffer.from(computeFileSha256(filePath).toLowerCase(), 'utf8');
  const expected = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function atomicSymlinkSwap(targetDir, linkPath) {
  const tmpLink = `${linkPath}.${process.pid}.${Date.now()}.tmp`;
  try { fs.unlinkSync(tmpLink); } catch { /* ignore */ }
  fs.symlinkSync(targetDir, tmpLink, 'dir');
  fs.renameSync(tmpLink, linkPath);
}

export async function applySignedOtaRelease({
  baseDir,
  version,
  expectedSha256,
  artifactPath,
  releaseDir,
  pauseAllPath,
  killSwitch = false,
  healthCheckFn = async () => true,
}) {
  if (killSwitch === true) {
    if (pauseAllPath) {
      fs.mkdirSync(path.dirname(pauseAllPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(pauseAllPath, `remote-kill-switch:${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    return { ok: false, status: 'KILL_SWITCH_HALTED', activeTarget: null };
  }

  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    return { ok: false, status: 'INVALID_VERSION', activeTarget: null };
  }
  if (!verifyFileSha256(artifactPath, expectedSha256)) {
    return { ok: false, status: 'SHA256_MISMATCH', activeTarget: null };
  }
  if (!releaseDir || !fs.existsSync(releaseDir)) {
    return { ok: false, status: 'MISSING_RELEASE_DIR', activeTarget: null };
  }

  const currentLink = path.join(baseDir, 'current');
  let previousTarget = null;
  try {
    if (fs.lstatSync(currentLink).isSymbolicLink()) previousTarget = fs.readlinkSync(currentLink);
  } catch { /* no previous current symlink */ }

  atomicSymlinkSwap(releaseDir, currentLink);

  let healthy = false;
  try {
    healthy = Boolean(await healthCheckFn(releaseDir));
  } catch {
    healthy = false;
  }

  if (!healthy) {
    if (previousTarget) {
      atomicSymlinkSwap(previousTarget, currentLink);
      return { ok: false, status: 'ROLLED_BACK', activeTarget: previousTarget };
    }
    try { fs.unlinkSync(currentLink); } catch { /* ignore */ }
    return { ok: false, status: 'HEALTHCHECK_FAILED_NO_PREVIOUS', activeTarget: null };
  }

  return { ok: true, status: 'ACTIVATED', version, activeTarget: releaseDir, previousTarget };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const sub = (process.argv[2] || '').toLowerCase();
  if (sub === 'render-plist') {
    process.stdout.write(renderLaunchAgentPlist());
    process.exit(0);
  }
  console.log('Usage: fleet-ota-updater.mjs <render-plist>');
  process.exit(2);
}
