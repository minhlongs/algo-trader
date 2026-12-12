#!/usr/bin/env node
/**
 * fleet-ota-updater.mjs — 1,000-Node Atomic A/B OTA Updater, Kill-Switch & LaunchAgent Renderer (< 185 LOC).
 *
 * Strictly 100% Paper Mode (`LIVE_TRADING_ENABLED=false` in LaunchAgent template):
 *  - `renderLaunchAgentPlist()`: builds reboot-proof headless macOS LaunchAgent plist (single-pass XML safe).
 *  - `verifyFileSha256()`: fail-closed regular-file SHA-256 verification before release activation.
 *  - `applySignedOtaRelease()`: enforces symlink-safe Global Kill-Switch (`pause-all`), verifies
 *    `releaseDir` realpath containment under `baseDir/releases`, performs atomic `current` symlink swap,
 *    and auto-rolls back < 1s if post-swap healthcheck fails.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VERSION_RE = /^(?!\.{1,2}$)[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;

function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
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
  logDir = path.join(userHome, '.local', 'share', 'polykit-metal', 'logs'),
  telemetryEndpoint = process.env.FLEET_TELEMETRY_ENDPOINT || '',
  manifestUrl = process.env.FLEET_MANIFEST_URL || '',
} = {}) {
  const tmplPath = path.join(__dirname, 'templates', 'com.polykit.metal.plist.tmpl');
  const raw = fs.readFileSync(tmplPath, 'utf8');
  const map = {
    '{{NODE_BIN}}': escapeXml(nodeBin),
    '{{REPO_ROOT}}': escapeXml(repoRoot),
    '{{USER_HOME}}': escapeXml(userHome),
    '{{LOG_DIR}}': escapeXml(logDir),
    '{{FLEET_TELEMETRY_ENDPOINT}}': escapeXml(telemetryEndpoint),
    '{{FLEET_MANIFEST_URL}}': escapeXml(manifestUrl),
  };
  return raw.replace(
    /\{\{(?:NODE_BIN|REPO_ROOT|USER_HOME|LOG_DIR|FLEET_TELEMETRY_ENDPOINT|FLEET_MANIFEST_URL)\}\}/g,
    (m) => map[m] ?? m,
  );
}

export function computeFileSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function verifyFileSha256(filePath, expectedHex) {
  if (typeof expectedHex !== 'string' || !SHA256_RE.test(expectedHex)) return false;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
  } catch { return false; }
  const actual = Buffer.from(computeFileSha256(filePath).toLowerCase(), 'utf8');
  const expected = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function writePauseFlagSafe(pauseAllPath) {
  const dir = path.dirname(pauseAllPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirSt = fs.lstatSync(dir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory() || (typeof process.getuid === 'function' && dirSt.uid !== process.getuid())) {
    throw new Error(`Unsafe pauseAll directory: ${dir}`);
  }
  try {
    if (fs.lstatSync(pauseAllPath).isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${pauseAllPath}`);
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  const fd = fs.openSync(pauseAllPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    fs.writeFileSync(fd, `remote-kill-switch:${new Date().toISOString()}\n`, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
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
    if (pauseAllPath) writePauseFlagSafe(pauseAllPath);
    return { ok: false, status: 'KILL_SWITCH_HALTED', activeTarget: null };
  }

  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    return { ok: false, status: 'INVALID_VERSION', activeTarget: null };
  }
  if (!verifyFileSha256(artifactPath, expectedSha256)) {
    return { ok: false, status: 'SHA256_MISMATCH', activeTarget: null };
  }
  if (!releaseDir) return { ok: false, status: 'MISSING_RELEASE_DIR', activeTarget: null };

  const releasesRoot = path.join(baseDir, 'releases');
  let realRelease;
  try {
    const st = fs.lstatSync(releaseDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, status: 'UNSAFE_RELEASE_DIR', activeTarget: null };
    const realRoot = fs.realpathSync(releasesRoot);
    realRelease = fs.realpathSync(releaseDir);
    if (!realRelease.startsWith(`${realRoot}${path.sep}`)) {
      return { ok: false, status: 'UNSAFE_RELEASE_DIR', activeTarget: null };
    }
  } catch {
    return { ok: false, status: 'MISSING_RELEASE_DIR', activeTarget: null };
  }

  const currentLink = path.join(baseDir, 'current');
  let previousTarget = null;
  try {
    const curSt = fs.lstatSync(currentLink);
    if (!curSt.isSymbolicLink()) return { ok: false, status: 'CURRENT_NOT_SYMLINK', activeTarget: null };
    previousTarget = fs.readlinkSync(currentLink);
  } catch (err) {
    if (err && err.code !== 'ENOENT') return { ok: false, status: 'CURRENT_STAT_ERROR', activeTarget: null };
  }

  atomicSymlinkSwap(realRelease, currentLink);

  let healthy = false;
  try { healthy = Boolean(await healthCheckFn(realRelease)); } catch { healthy = false; }

  if (!healthy) {
    if (previousTarget) {
      atomicSymlinkSwap(previousTarget, currentLink);
      return { ok: false, status: 'ROLLED_BACK', activeTarget: previousTarget };
    }
    try { fs.unlinkSync(currentLink); } catch { /* ignore */ }
    return { ok: false, status: 'HEALTHCHECK_FAILED_NO_PREVIOUS', activeTarget: null };
  }

  return { ok: true, status: 'ACTIVATED', version, activeTarget: realRelease, previousTarget };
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
