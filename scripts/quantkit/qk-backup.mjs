/**
 * qk-backup.mjs — Safe SQLite .backup snapshot & integrity_check runner with retention pruning.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function formatTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function parseSnapshotTimestamp(dirName) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(dirName);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime();
}

function assertSafeSqlitePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('SQLite path must be a non-empty string');
  }
  if (/['\r\n\0]/.test(filePath)) {
    throw new Error(`Unsafe SQLite path rejected: ${filePath}`);
  }
}

function listDbFilesInDir(dirPath, extensions = ['.db', '.sqlite']) {
  if (!fs.existsSync(dirPath)) return [];
  try {
    return fs
      .readdirSync(dirPath)
      .filter((f) => extensions.some((ext) => f.endsWith(ext)))
      .sort()
      .map((f) => path.join(dirPath, f));
  } catch {
    return [];
  }
}

export function discoverSqliteDbs({ repoRoot, homeDir = os.homedir() } = {}) {
  const candidates = [];
  if (repoRoot) {
    candidates.push(path.join(repoRoot, 'data', 'paper-trades.db'));
    candidates.push(path.join(repoRoot, 'data', 'poly-live-orders.db'));
    candidates.push(...listDbFilesInDir(path.join(repoRoot, '..', 'trade-bot', 'data')));
    candidates.push(
      ...listDbFilesInDir(
        path.join(repoRoot, '..', 'trade-bot', '.wrangler', 'state', 'v3', 'd1', 'miniflare-D1DatabaseObject'),
        ['.sqlite'],
      ),
    );
    candidates.push(path.join(repoRoot, '..', 'hyperforest_ai_fund', 'data', 'cross_venue_shadow', 'orders_wal.db'));
  }
  candidates.push(...listDbFilesInDir(path.join(homeDir, '.local', 'share', 'cashclaw-metal', 'state')));

  const unique = [...new Set(candidates.map((p) => path.resolve(p)))];
  return unique.filter((p) => fs.existsSync(p) && fs.statSync(p).isFile());
}

export function runBackup({
  dbPaths,
  backupRoot,
  retentionDays = 7,
  now = new Date(),
  repoRoot,
  homeDir = os.homedir(),
  execFileSyncImpl = execFileSync,
} = {}) {
  const root = path.resolve(backupRoot || path.join(homeDir, '.local', 'share', 'quantkit', 'backups'));
  const sources = Array.isArray(dbPaths) ? dbPaths.map((p) => path.resolve(p)) : discoverSqliteDbs({ repoRoot, homeDir });

  fs.mkdirSync(root, { recursive: true });
  const snapshotDir = path.join(root, formatTimestamp(now));
  fs.mkdirSync(snapshotDir, { recursive: true });

  const backedUp = [];
  const failed = [];
  const usedNames = new Set();

  for (const srcDb of sources) {
    try {
      assertSafeSqlitePath(srcDb);
      if (!fs.existsSync(srcDb)) {
        failed.push({ srcDb, reason: 'missing' });
        continue;
      }

      let base = path.basename(srcDb);
      const ext = path.extname(srcDb) || '.db';
      let idx = 1;
      while (usedNames.has(base)) {
        base = `${path.basename(srcDb, ext)}-${idx++}${ext}`;
      }
      usedNames.add(base);

      const destPath = path.join(snapshotDir, base);
      assertSafeSqlitePath(destPath);

      execFileSyncImpl('sqlite3', [srcDb, `.backup '${destPath}'`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const integrity = execFileSyncImpl('sqlite3', [destPath, 'PRAGMA integrity_check;'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

      if (integrity !== 'ok') {
        failed.push({ srcDb, destPath, reason: `integrity_check_failed:${integrity}` });
      } else {
        backedUp.push({ srcDb, destPath, integrity: 'ok' });
      }
    } catch (err) {
      failed.push({ srcDb, reason: err instanceof Error ? err.message : 'backup_error' });
    }
  }

  const pruned = [];
  const cutoffMs = now.getTime() - retentionDays * 86400 * 1000;
  for (const entry of fs.readdirSync(root)) {
    const full = path.join(root, entry);
    if (full === snapshotDir) continue;
    const ts = parseSnapshotTimestamp(entry);
    if (ts === null) continue;
    if (ts < cutoffMs) {
      fs.rmSync(full, { recursive: true, force: true });
      pruned.push(entry);
    }
  }

  return {
    ok: failed.length === 0,
    snapshotDir,
    backedUp,
    failed,
    pruned,
  };
}
