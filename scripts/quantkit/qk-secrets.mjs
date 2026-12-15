/**
 * qk-secrets.mjs — Fail-closed secret file & macOS Keychain loader (zero external deps).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function isInsideDir(targetPath, rootDir) {
  const normTarget = path.resolve(targetPath);
  const normRoot = path.resolve(rootDir);
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
}

function isGitMarker(dotGitPath) {
  if (!fs.existsSync(dotGitPath)) return false;
  try {
    const stat = fs.statSync(dotGitPath);
    if (stat.isFile()) return true; // git worktree / submodule pointer file
    if (stat.isDirectory()) return fs.existsSync(path.join(dotGitPath, 'HEAD'));
    return false;
  } catch {
    return false;
  }
}

function findEnclosingGitRepo(filePath) {
  let current = path.dirname(path.resolve(filePath));
  while (true) {
    if (isGitMarker(path.join(current, '.git'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function checkSecretFileSafety(filePath, { repoRoots = [] } = {}) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, reason: 'missing', filePath: resolved };
  }

  let realPath = resolved;
  try {
    realPath = fs.realpathSync(resolved);
  } catch {
    realPath = resolved;
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    return { ok: false, reason: 'not_a_file', filePath: realPath };
  }

  const permBits = stat.mode & 0o777;
  if ((permBits & 0o077) !== 0) {
    return {
      ok: false,
      reason: 'insecure_permissions',
      filePath: realPath,
      mode: permBits.toString(8).padStart(4, '0'),
    };
  }

  for (const root of repoRoots) {
    if (root && (isInsideDir(resolved, root) || isInsideDir(realPath, root))) {
      return { ok: false, reason: 'inside_git_repo', filePath: realPath, repoRoot: path.resolve(root) };
    }
  }

  const gitRoot = findEnclosingGitRepo(realPath) || findEnclosingGitRepo(resolved);
  if (gitRoot) {
    return { ok: false, reason: 'inside_git_repo', filePath: realPath, repoRoot: gitRoot };
  }

  return {
    ok: true,
    reason: 'ok',
    filePath: realPath,
    mode: permBits.toString(8).padStart(4, '0'),
  };
}

export function loadSecret(
  name,
  {
    secretsDir,
    keychainService = 'quantkit',
    repoRoots = [],
    env = process.env,
    platform = process.platform,
    execFileSyncImpl = execFileSync,
  } = {},
) {
  if (typeof name !== 'string' || name === '.' || name === '..' || !/^[a-zA-Z0-9._-]+$/.test(name)) {
    throw new Error('Invalid secret name');
  }

  const homeDir = env.HOME || os.homedir();
  const dir = secretsDir || path.join(homeDir, '.config', 'quantkit', 'secrets');
  const candidate = path.join(dir, name);

  if (fs.existsSync(candidate)) {
    const check = checkSecretFileSafety(candidate, { repoRoots });
    if (!check.ok) {
      throw new Error(`Secret file rejected (${check.reason}): ${check.filePath}`);
    }
    const value = fs.readFileSync(check.filePath, 'utf8').trim();
    return { ok: true, source: 'file', value };
  }

  if (platform === 'darwin') {
    try {
      const value = execFileSyncImpl(
        '/usr/bin/security',
        ['find-generic-password', '-s', keychainService, '-a', name, '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
      if (value) {
        return { ok: true, source: 'keychain', value };
      }
    } catch {
      // Keychain item not found or unavailable; fall through to not_found
    }
  }

  return { ok: false, source: 'none', value: null, reason: 'not_found' };
}

export function auditSecrets({ secretsDir, configFiles = [], repoRoots = [], env = process.env } = {}) {
  const homeDir = env.HOME || os.homedir();
  const dir = secretsDir || path.join(homeDir, '.config', 'quantkit', 'secrets');
  const filesToCheck = [...configFiles];

  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir).sort()) {
      filesToCheck.push(path.join(dir, entry));
    }
  }

  const results = filesToCheck
    .filter((p) => fs.existsSync(p))
    .map((p) => checkSecretFileSafety(p, { repoRoots }));

  return {
    ok: results.every((r) => r.ok),
    checked: results.length,
    results,
  };
}
