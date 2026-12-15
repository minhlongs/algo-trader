/**
 * qk-backup.mjs — Safe SQLite .backup snapshot & integrity_check runner with retention pruning.
 */

import crypto from 'node:crypto';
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

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function readGitHeadSha(repoRoot, execFileSyncImpl = execFileSync) {
  if (!repoRoot) return 'unknown';
  try {
    return execFileSyncImpl('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function discoverTelemetryJsonFiles({ repoRoot, homeDir = os.homedir(), env = process.env } = {}) {
  const candidates = [];
  if (repoRoot) {
    candidates.push(
      { key: 'poly-next-input.json', src: path.join(repoRoot, 'data', 'poly-next-input.json') },
      { key: 'hf-shadow-records.jsonl', src: path.join(repoRoot, '..', 'hyperforest_ai_fund', 'data', 'cross_venue_shadow', 'shadow_records.jsonl') },
      { key: 'hf-shadow-state.json', src: path.join(repoRoot, '..', 'hyperforest_ai_fund', 'data', 'cross_venue_shadow', 'shadow_state.json') },
    );
  }
  const polyState = env.POLYKIT_STATE_DIR || path.join(homeDir, '.local', 'share', 'polykit-metal', 'state');
  const ccState = env.CASHCLAW_STATE_DIR || path.join(homeDir, '.local', 'share', 'cashclaw-metal', 'state');
  const tmpLinter = path.join(os.tmpdir(), `polykit-metal-${os.userInfo().username}`, 'quant-linter.jsonl');
  candidates.push(
    { key: 'poly-heartbeat.json', src: path.join(polyState, 'quant-daemon.json') },
    { key: 'poly-quant-linter.jsonl', src: env.POLY_QUANT_LINTER_PATH || tmpLinter },
    { key: 'cc-binh-phap-telemetry.json', src: path.join(ccState, 'binh-phap-telemetry.json') },
    { key: 'cc-binh-phap-positions.json', src: path.join(ccState, 'binh-phap-positions.json') },
  );
  return candidates.filter((c) => fs.existsSync(c.src) && fs.statSync(c.src).isFile());
}

/**
 * Exports a lightweight, WAL-safe telemetry snapshot (`sqlite3 .backup` + atomic JSON copies + manifest.json)
 * to `~/.local/share/quantkit/telemetry-export/latest/` for Hub-Pull fleet sync without locking live DBs.
 */
export function exportTelemetrySnapshot({
  repoRoot,
  homeDir = os.homedir(),
  nodeId = os.hostname(),
  exportDir,
  dbPaths,
  now = new Date(),
  env = process.env,
  execFileSyncImpl = execFileSync,
} = {}) {
  const targetDir = path.resolve(
    exportDir || path.join(homeDir, '.local', 'share', 'quantkit', 'telemetry-export', 'latest'),
  );
  if (targetDir === '/' || targetDir === path.resolve(homeDir)) {
    throw new Error(`Unsafe exportDir rejected: ${targetDir}`);
  }
  const stagingDir = `${targetDir}.staging-${process.pid}-${now.getTime()}`;
  fs.mkdirSync(path.dirname(targetDir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

  const files = [];
  const failed = [];
  const usedNames = new Set();
  const sources = Array.isArray(dbPaths) ? dbPaths.map((p) => path.resolve(p)) : discoverSqliteDbs({ repoRoot, homeDir });
  const prevDir = `${targetDir}.prev-${process.pid}`;
  let movedPrev = false;

  try {
    for (const srcDb of sources) {
      try {
        assertSafeSqlitePath(srcDb);
        if (!fs.existsSync(srcDb)) continue;
        let base = path.basename(srcDb);
        const ext = path.extname(srcDb) || '.db';
        let idx = 1;
        while (usedNames.has(base)) {
          base = `${path.basename(srcDb, ext)}-${idx++}${ext}`;
        }
        usedNames.add(base);
        const destPath = path.join(stagingDir, base);
        assertSafeSqlitePath(destPath);
        execFileSyncImpl('sqlite3', [srcDb, `.backup '${destPath}'`], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        fs.chmodSync(destPath, 0o600);
        const stat = fs.statSync(destPath);
        files.push({ relPath: base, kind: 'sqlite', bytes: stat.size, sha256: sha256File(destPath) });
      } catch (err) {
        failed.push({ src: srcDb, reason: err instanceof Error ? err.message : 'sqlite_export_failed' });
      }
    }

    for (const item of discoverTelemetryJsonFiles({ repoRoot, homeDir, env })) {
      try {
        const destPath = path.join(stagingDir, item.key);
        fs.copyFileSync(item.src, destPath);
        fs.chmodSync(destPath, 0o600);
        const stat = fs.statSync(destPath);
        files.push({ relPath: item.key, kind: 'json', bytes: stat.size, sha256: sha256File(destPath) });
      } catch (err) {
        failed.push({ src: item.src, reason: err instanceof Error ? err.message : 'json_export_failed' });
      }
    }

    const manifest = {
      schemaVersion: '1.0',
      nodeId: String(nodeId),
      gitHeadSha: readGitHeadSha(repoRoot, execFileSyncImpl),
      exportedAtMs: now.getTime(),
      exportedAt: now.toISOString(),
      files,
      failed,
    };
    const manifestPath = path.join(stagingDir, 'manifest.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, prevDir);
      movedPrev = true;
    }
    fs.renameSync(stagingDir, targetDir);
    if (movedPrev && fs.existsSync(prevDir)) {
      fs.rmSync(prevDir, { recursive: true, force: true });
    }

    return { ok: failed.length === 0, exportDir: targetDir, manifest };
  } catch (err) {
    if (movedPrev && !fs.existsSync(targetDir) && fs.existsSync(prevDir)) {
      try { fs.renameSync(prevDir, targetDir); } catch { /* ignore */ }
    }
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}
