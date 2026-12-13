import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { renderTopHudFrame } from '../../scripts/polykit-metal/hud/poly-top-hud.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const {
  writeHudSnapshot,
  formatHudLines,
  readHudPortfolioSnapshot,
} = require('../../scripts/polykit-metal/hud/poly-hud-writer.cjs');
const { formatCompactPoly } = require('../../scripts/polykit-metal/hooks/poly-metal-relay.cjs');
const STATUSLINE_SH = path.join(REPO_ROOT, 'scripts/polykit-metal/hud/poly-statusline.sh');

test('poly-hud-writer formats HUD, merges state atomically, and strips control chars', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-hud-'));
  try {
    const first = writeHudSnapshot(tmp, {
      posture: 'CHINH_CHIEN', openPositions: 7, maxPositions: 8, dailyPnl: 14.2, openMtm: -3.1,
      ambushCount: 2, brierScore: 0.142, seq: 2566, lastMode: 'watch', nextMode: 'deep-tournament',
      relayCount: 4, maxRelays: 12, status: 'ACTIVE',
    });
    assert.ok(first);
    assert.match(first.line1, /\[CHINH_CHIEN\]/);
    assert.match(first.line1, /Pos 7\/8/);
    assert.match(first.line1, /Ambush.*2/);
    assert.match(first.line2, /watch -> deep-tournament/);
    assert.match(first.line2, /#2566 \(R4\/12\)/);

    const second = writeHudSnapshot(tmp, { status: 'Cool 25s', seq: 2567 });
    assert.equal(second.state.posture, 'CHINH_CHIEN');
    assert.equal(second.state.openPositions, 7);
    assert.equal(second.state.seq, 2567);

    assert.ok(fs.readFileSync(path.join(tmp, 'hud.ansi')).length < 512);
    assert.equal(formatHudLines({ posture: 'AN_BINH', dailyPnl: -25 }).line1.includes('[AN_BINH]'), true);
    const sanitized = formatHudLines({ lastMode: 'watch\x1b[31m\nEVIL', nextMode: 'watch' });
    assert.ok(!sanitized.line2.includes('\n') && !sanitized.line2.includes('\x1b[31m'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('poly-statusline.sh renders fallback, full HUD + gw-hud + context bar, and runs fast', () => {
  assert.equal(spawnSync('/bin/sh', ['-n', STATUSLINE_SH]).status, 0);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-hud-sh-'));
  try {
    const fb = spawnSync('/bin/sh', [STATUSLINE_SH], { input: '', encoding: 'utf8', env: { ...process.env, POLYKIT_STATE_DIR: tmp } });
    assert.equal(fb.status, 0);
    assert.match(fb.stdout, /Metal HUD initializing/);

    writeHudSnapshot(tmp, {
      posture: 'CHINH_CHIEN', openPositions: 6, maxPositions: 8, dailyPnl: 12.5, openMtm: 1.25,
      ambushCount: 3, brierScore: 0.135, seq: 2570, lastMode: 'watch', nextMode: 'watch',
      relayCount: 2, maxRelays: 12, status: 'ACTIVE',
    });
    fs.writeFileSync(path.join(tmp, 'gw-hud.txt'), 'KV 88.5% | req 6500\n');

    const times = [];
    let lastOut = '';
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      const res = spawnSync('/bin/sh', [STATUSLINE_SH], {
        input: JSON.stringify({ context_window: { used_percentage: 41 } }),
        encoding: 'utf8',
        env: { ...process.env, POLYKIT_STATE_DIR: tmp },
      });
      times.push(performance.now() - t0);
      assert.equal(res.status, 0);
      lastOut = res.stdout;
    }
    const lines = lastOut.trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /Pos 6\/8/);
    assert.match(lines[1], /KV 88\.5% \| req 6500/);
    assert.match(lines[1], /\[####------\] 41%/);

    times.sort((a, b) => a - b);
    assert.ok(times[2] < 100, `poly-statusline.sh median latency too slow: ${times[2].toFixed(1)}ms`);

    const octalRes = spawnSync('/bin/sh', [STATUSLINE_SH], {
      input: '{"context_window":{"used_percentage":08}}',
      encoding: 'utf8',
      env: { ...process.env, POLYKIT_STATE_DIR: tmp },
    });
    assert.equal(octalRes.status, 0);
    assert.match(octalRes.stdout, /8%/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('polykit-metal.mjs emits 1-Tab Quant Cockpit settings and HUD files contain zero /Users/ paths', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts/polykit-metal/polykit-metal.mjs'), 'utf8');
  for (const needle of [
    'prefersReducedMotion: true',
    'showTurnDuration: true',
    'spinnerTipsEnabled: false',
    'spinnerVerbs:',
    'statusLine:',
    "CLAUDE_CODE_NO_FLICKER: '1'",
    "CLAUDE_CODE_SCROLL_SPEED: '3'",
    "CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1'",
    'POLYKIT QUANT CARD',
    "const prompt = '/poly-live'",
  ]) {
    assert.ok(src.includes(needle), `polykit-metal.mjs missing ${needle}`);
  }
  for (const rel of [
    'scripts/polykit-metal/hud/poly-hud-writer.cjs',
    'scripts/polykit-metal/hud/poly-statusline.sh',
    'scripts/polykit-metal/hud/poly-top-hud.mjs',
  ]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!/\/Users\/[a-zA-Z0-9_-]+/.test(content), `${rel} contains hardcoded /Users/<user> path`);
  }
});

test('1-Tab Quant Cockpit & poly-top-hud render SQLite positions, auto-compact <26 rows, and compact relay', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-top-hud-'));
  try {
    const emptyFrame = renderTopHudFrame({ stateDir: tmp, repoRoot: tmp, dbPath: path.join(tmp, 'none.db'), columns: 88 });
    assert.match(emptyFrame, /POLYKIT DESK/);
    assert.match(emptyFrame, /no active open positions/);

    const dbPath = path.join(tmp, 'paper-trades.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE paper_trades_v3 (
      id TEXT, market_id TEXT, theme TEXT, side TEXT, size_usd REAL,
      entry_price REAL, mtm_price REAL, mtm_pnl REAL, pnl REAL, strategy TEXT, status TEXT, mode TEXT, created_at INTEGER
    )`);
    db.prepare(
      `INSERT INTO paper_trades_v3 VALUES ('p1','m1','weather-nyc','YES',25,0.61,0.68,2.85,0,'weather','open','active',100)`,
    ).run();
    db.close();

    writeHudSnapshot(tmp, { posture: 'CHINH_CHIEN', dailyPnl: 8.5, openMtm: 2.85, seq: 2605, relayCount: 2, maxRelays: 3 });
    fs.writeFileSync(path.join(tmp, 'gw-hud.txt'), 'KV 91.2% | req 7000\n');

    const full = renderTopHudFrame({ stateDir: tmp, repoRoot: tmp, dbPath, columns: 62 });
    assert.match(full, /weather-nyc/);
    assert.match(full, /KV 91\.2% \| req 7000/);
    for (const line of full.trimEnd().split('\n')) {
      assert.ok(line.replace(/\x1b\[[0-9;]*m/g, '').length <= 62, `line overflowed narrow width: ${line}`);
    }

    const snap = readHudPortfolioSnapshot(dbPath, 3);
    assert.equal(snap.openPositions, 1);
    assert.equal(snap.equity, 1002.85);
    writeHudSnapshot(tmp, { ...snap, posture: 'CHINH_CHIEN', dailyPnl: 8.5, seq: 2605 });

    const cockpitFull = spawnSync('/bin/sh', [STATUSLINE_SH], {
      input: '{"context_window":{"used_percentage":35}}',
      encoding: 'utf8',
      env: { ...process.env, POLYKIT_STATE_DIR: tmp, POLYKIT_HUD_LINES: '40' },
    });
    assert.equal(cockpitFull.status, 0);
    const fullLines = cockpitFull.stdout.trimEnd().split('\n');
    assert.equal(fullLines.length, 3);
    assert.match(fullLines[0], /Eq.*\$1002\.85/);
    assert.match(fullLines[1], /weather-nyc.*YES.*\$25.*0\.610->0\.680/);
    assert.match(fullLines[2], /KV 91\.2% \| req 7000.*35%/);

    const cockpitCompact = spawnSync('/bin/sh', [STATUSLINE_SH], {
      input: '{"context_window":{"used_percentage":35}}',
      encoding: 'utf8',
      env: { ...process.env, POLYKIT_STATE_DIR: tmp, POLYKIT_HUD_LINES: '24' },
    });
    assert.equal(cockpitCompact.status, 0);
    assert.equal(cockpitCompact.stdout.trimEnd().split('\n').length, 2);
    assert.ok(!formatCompactPoly({ sessionSeq: 1, watchPositions: ['paper-123'] }).includes('WatchPositions='));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
