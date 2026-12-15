import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { checkSecretFileSafety, loadSecret } from '../qk-secrets.mjs';
import { runBackup } from '../qk-backup.mjs';
import { sendAlert, loadAlertConfig } from '../qk-alert.mjs';
import { runQkCli, resolveCashclawCli, loadKitManifests, validateKitManifest } from '../qk.mjs';

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('qk-secrets rejects 0644 file, rejects file inside .git repo, and accepts 0600 outside git', () => {
  const dir = mkTempDir('qk-sec-');
  try {
    const looseFile = path.join(dir, 'loose.secret');
    fs.writeFileSync(looseFile, 'top-secret-value\n', { mode: 0o644 });
    fs.chmodSync(looseFile, 0o644);
    const looseRes = checkSecretFileSafety(looseFile);
    assert.equal(looseRes.ok, false);
    assert.equal(looseRes.reason, 'insecure_permissions');

    const gitDir = path.join(dir, 'fake-repo');
    fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const inGitFile = path.join(gitDir, 'api.key');
    fs.writeFileSync(inGitFile, 'inside-git-secret\n', { mode: 0o600 });
    fs.chmodSync(inGitFile, 0o600);
    const gitRes = checkSecretFileSafety(inGitFile);
    assert.equal(gitRes.ok, false);
    assert.equal(gitRes.reason, 'inside_git_repo');

    const safeDir = path.join(dir, 'safe-secrets');
    fs.mkdirSync(safeDir, { recursive: true });
    const safeFile = path.join(safeDir, 'telegram_token');
    fs.writeFileSync(safeFile, 'safe-secret-123\n', { mode: 0o600 });
    fs.chmodSync(safeFile, 0o600);
    const safeRes = checkSecretFileSafety(safeFile);
    assert.equal(safeRes.ok, true);
    assert.equal(safeRes.mode, '0600');

    const loaded = loadSecret('telegram_token', { secretsDir: safeDir, platform: 'linux' });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.source, 'file');
    assert.equal(loaded.value, 'safe-secret-123');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('qk-backup backs up real SQLite DB with .backup, verifies integrity_check, and prunes expired dirs', () => {
  const dir = mkTempDir('qk-bkp-');
  try {
    const dbPath = path.join(dir, 'sample.db');
    execFileSync('sqlite3', [dbPath, 'CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t(v) VALUES ("ok");']);

    const backupRoot = path.join(dir, 'backups');
    const expiredDir = path.join(backupRoot, '20260101-000000');
    fs.mkdirSync(expiredDir, { recursive: true });
    fs.writeFileSync(path.join(expiredDir, 'old.db'), 'stale');

    const now = new Date(2026, 11, 15, 10, 0, 0);
    const res = runBackup({
      dbPaths: [dbPath],
      backupRoot,
      retentionDays: 7,
      now,
    });

    assert.equal(res.ok, true);
    assert.equal(res.backedUp.length, 1);
    assert.equal(res.backedUp[0].integrity, 'ok');
    assert.equal(fs.existsSync(res.backedUp[0].destPath), true);
    assert.deepEqual(res.pruned, ['20260101-000000']);
    assert.equal(fs.existsSync(expiredDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('qk-alert deduplicates within cooldown, appends alerts.jsonl, rejects 0644 config, and posts on 0600 config', async () => {
  const dir = mkTempDir('qk-alert-');
  try {
    const stateDir = path.join(dir, 'state');
    const looseCfg = path.join(dir, 'loose-alert.json');
    fs.writeFileSync(looseCfg, JSON.stringify({ telegramBotToken: '123:ABC', telegramChatId: '999' }), { mode: 0o644 });
    fs.chmodSync(looseCfg, 0o644);

    const cfgCheck = loadAlertConfig(looseCfg);
    assert.equal(cfgCheck.ok, false);
    assert.equal(cfgCheck.reason, 'insecure_permissions');

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    };

    const validCfg = path.join(dir, 'alert.json');
    fs.writeFileSync(validCfg, JSON.stringify({ telegramBotToken: '12345:SECRET_TOKEN', telegramChatId: '777' }), { mode: 0o600 });
    fs.chmodSync(validCfg, 0o600);

    const env = { ...process.env, QK_ALERT_NO_OSASCRIPT: '1' };
    const t0 = 1_700_000_000_000;
    const first = await sendAlert({
      event: 'DAEMON_CRASH',
      message: 'daemon exited',
      stateDir,
      configPath: validCfg,
      fetchImpl: mockFetch,
      env,
      nowMs: t0,
    });
    assert.equal(first.ok, true);
    assert.equal(first.deduplicated, false);
    assert.equal(first.telegramSent, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.chat_id, '777');

    const second = await sendAlert({
      event: 'DAEMON_CRASH',
      message: 'daemon exited again',
      stateDir,
      configPath: validCfg,
      fetchImpl: mockFetch,
      env,
      nowMs: t0 + 60_000,
    });
    assert.equal(second.ok, true);
    assert.equal(second.deduplicated, true);
    assert.equal(calls.length, 1);

    const lines = fs.readFileSync(path.join(stateDir, 'alerts.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).event, 'DAEMON_CRASH');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('qk kill-all and revive-all create and remove KILL_ALL.flag, side effects (incl. CashClaw), and cashclaw manifest validates', async () => {
  const dir = mkTempDir('qk-kill-');
  try {
    const stateDir = path.join(dir, 'state');
    const polyStateDir = path.join(dir, 'poly-state');
    const cashclawStateDir = path.join(dir, 'cashclaw-state');
    const hfDataDir = path.join(dir, 'hf-data');
    fs.mkdirSync(polyStateDir, { recursive: true });
    fs.mkdirSync(cashclawStateDir, { recursive: true });
    fs.mkdirSync(hfDataDir, { recursive: true });
    const hfKillFile = path.join(hfDataDir, 'kill_switch.flag');
    const env = {
      ...process.env,
      HOME: dir,
      QUANTKIT_STATE_DIR: stateDir,
      POLYKIT_STATE_DIR: polyStateDir,
      CASHCLAW_STATE_DIR: cashclawStateDir,
      HYPERFOREST_KILL_FILE: hfKillFile,
      QK_ALERT_NO_OSASCRIPT: '1',
    };

    const badRemoteCode = await runQkCli(['kill-all', '--remote', 'user@host;rm -rf /', '--json'], env);
    assert.equal(badRemoteCode, 2);

    const killCode = await runQkCli(['kill-all', '--reason', 'unit_test', '--json'], env);
    assert.equal(killCode, 0);

    const flagPath = path.join(stateDir, 'KILL_ALL.flag');
    assert.equal(fs.existsSync(flagPath), true);
    assert.equal(fs.statSync(flagPath).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(polyStateDir, 'quant-daemon.pause')), true);
    assert.equal(fs.existsSync(path.join(cashclawStateDir, 'pause.flag')), true);
    assert.equal(fs.existsSync(hfKillFile), true);

    const reviveCode = await runQkCli(['revive-all', '--json'], env);
    assert.equal(reviveCode, 0);
    assert.equal(fs.existsSync(flagPath), false);
    assert.equal(fs.existsSync(path.join(polyStateDir, 'quant-daemon.pause')), false);
    assert.equal(fs.existsSync(path.join(cashclawStateDir, 'pause.flag')), false);
    assert.equal(fs.existsSync(hfKillFile), false);

    const cashclawManifest = loadKitManifests().find((k) => k.data?.id === 'cashclawkit')?.data;
    assert.ok(cashclawManifest);
    assert.deepEqual(validateKitManifest(cashclawManifest), []);
    assert.equal(cashclawManifest.entrypoints.cli, '../trade-bot/scripts/cashclaw-metal/cashclaw-metal.mjs');
    assert.equal(
      resolveCashclawCli(cashclawManifest, { ...env, CASHCLAW_METAL_CLI: '/tmp/custom-cashclaw.mjs' }),
      '/tmp/custom-cashclaw.mjs',
    );
    assert.ok(resolveCashclawCli(cashclawManifest, env, { sub: 'paper-ledger' }).endsWith('cashclaw-cli.js'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
