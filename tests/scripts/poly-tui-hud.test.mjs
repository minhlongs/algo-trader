import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { renderTopHudFrame } from '../../scripts/polykit-metal/hud/poly-top-hud.mjs';
import {
  readCockpitDbSnapshot,
  readDaemonState,
  readTailEventLines,
  toggleDaemonPause,
} from '../../scripts/polykit-metal/hud/poly-hud-data.mjs';
import { findRunningPolyUiPid, resolveConfig } from '../../scripts/polykit-metal/polykit-metal.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const {
  writeHudSnapshot,
  formatHudLines,
  readHudPortfolioSnapshot,
} = require('../../scripts/polykit-metal/hud/poly-hud-writer.cjs');
const { formatCompactPoly } = require('../../scripts/polykit-metal/hooks/poly-metal-relay.cjs');
const { buildSessionBriefText } = require('../../scripts/polykit-metal/hooks/poly-session-brief.cjs');
const STATUSLINE_SH = path.join(REPO_ROOT, 'scripts/polykit-metal/hud/poly-statusline.sh');

test('poly-hud-writer formats HUD with exposure/+hidden, merges state, and strips control chars', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-hud-'));
  try {
    const first = writeHudSnapshot(tmp, {
      posture: 'CHINH_CHIEN', openPositions: 4, maxPositions: 8, openExposure: 95, dailyPnl: 14.2, openMtm: -3.1,
      topPositions: [{ label: 'a' }, { label: 'b' }, { label: 'c' }],
      ambushCount: 2, brierScore: 0.142, seq: 2566, lastMode: 'watch', nextMode: 'deep-tournament',
      relayCount: 0, maxRelays: 3, status: 'ACTIVE',
    });
    assert.ok(first);
    assert.equal(first.lines.length, 5);
    assert.match(first.line1, /\[CHINH_CHIEN\].*Pos 4\/8 \(\$95, \+1\)/);
    assert.match(first.line1, /Ambush.*2/);
    assert.match(first.line2, /watch -> deep-tournament.*#2566 \(R0\/3\)/);

    const second = writeHudSnapshot(tmp, { status: 'Cool 25s', seq: 2567 });
    assert.equal(second.state.posture, 'CHINH_CHIEN');
    assert.equal(second.state.openPositions, 4);
    assert.equal(second.state.seq, 2567);

    assert.equal(formatHudLines({ posture: 'AN_BINH', dailyPnl: -25, equity: null }).line1.includes('Eq '), false);
    const sanitized = formatHudLines({ lastMode: 'watch\x1b[31m\nEVIL', nextMode: 'watch' });
    assert.ok(!sanitized.line2.includes('\n') && !sanitized.line2.includes('\x1b[31m'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('poly-statusline.sh renders fallback, full HUD, STALE/GW STALE detection, and runs fast', () => {
  assert.equal(spawnSync('/bin/sh', ['-n', STATUSLINE_SH]).status, 0);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-hud-sh-'));
  try {
    const fb = spawnSync('/bin/sh', [STATUSLINE_SH], { input: '', encoding: 'utf8', env: { ...process.env, POLYKIT_STATE_DIR: tmp } });
    assert.equal(fb.status, 0);
    assert.match(fb.stdout, /Metal HUD initializing/);

    writeHudSnapshot(tmp, {
      posture: 'CHINH_CHIEN', openPositions: 6, maxPositions: 8, dailyPnl: 12.5, openMtm: 1.25,
      ambushCount: 3, brierScore: 0.135, seq: 2570, lastMode: 'watch', nextMode: 'watch',
      relayCount: 2, maxRelays: 3, status: 'ACTIVE',
    });
    const gwFile = path.join(tmp, 'gw-hud.txt');
    fs.writeFileSync(gwFile, 'KV 88.5% | req 6500\n');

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
    assert.match(lines[1], /KV 88\.5% \| req 6500.*\[####------\] 41%/);
    times.sort((a, b) => a - b);
    assert.ok(times[2] < 100, `poly-statusline.sh median latency too slow: ${times[2].toFixed(1)}ms`);

    // Leading-zero octal safety (08) + STALE / GW STALE mtime detection
    const oldHud = new Date(Date.now() - 400_000);
    const oldGw = new Date(Date.now() - 700_000);
    fs.utimesSync(path.join(tmp, 'hud.ansi'), oldHud, oldHud);
    fs.utimesSync(gwFile, oldGw, oldGw);
    const staleRes = spawnSync('/bin/sh', [STATUSLINE_SH], {
      input: '{"context_window":{"used_percentage":08}}',
      encoding: 'utf8',
      env: { ...process.env, POLYKIT_STATE_DIR: tmp },
    });
    assert.equal(staleRes.status, 0);
    assert.match(staleRes.stdout, /8%/);
    assert.match(staleRes.stdout, /GW STALE/);
    assert.match(staleRes.stdout, /STALE 6m/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Fleet 1000-node invariants: unified STATE_DIR, PID lock, plist env, gatewayVersion, zero /Users/', () => {
  const cfg = resolveConfig({ POLYKIT_STATE_DIR: '' });
  assert.ok(cfg.stateDir.endsWith(path.join('.local', 'share', 'polykit-metal', 'state')));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-pid-'));
  try {
    assert.equal(findRunningPolyUiPid(tmp), null);
    fs.writeFileSync(path.join(tmp, 'poly-ui.pid'), '99999999\n');
    assert.equal(findRunningPolyUiPid(tmp), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const plist = fs.readFileSync(path.join(REPO_ROOT, 'scripts/polykit-metal/templates/com.polykit.metal.plist.tmpl'), 'utf8');
  assert.ok(plist.includes('<key>POLYKIT_STATE_DIR</key>'));
  const gwSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/polykit-metal/metal-gateway.mjs'), 'utf8');
  assert.ok(gwSrc.includes('gatewayVersion') && gwSrc.includes('flushGwHudThrottled(true)'));
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts/polykit-metal/polykit-metal.mjs'), 'utf8');
  for (const needle of [
    'prefersReducedMotion: true', 'statusLine:', "CLAUDE_CODE_NO_FLICKER: '1'",
    'POLYKIT QUANT CARD', "const prompt = '/poly-live'", 'poly-ui.pid',
  ]) {
    assert.ok(src.includes(needle), `polykit-metal.mjs missing ${needle}`);
  }
  for (const rel of [
    'scripts/polykit-metal/hud/poly-hud-writer.cjs',
    'scripts/polykit-metal/hud/poly-statusline.sh',
    'scripts/polykit-metal/hud/poly-top-hud.mjs',
  ]) {
    assert.ok(!/\/Users\/[a-zA-Z0-9_-]+/.test(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')), `${rel} hardcoded /Users/`);
  }
});

test('1-Tab Quant Cockpit SQLite exposure, SessionStart R0 reset, auto-compact <26 rows, and compact relay', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-top-hud-'));
  try {
    assert.match(renderTopHudFrame({ stateDir: tmp, repoRoot: tmp, dbPath: path.join(tmp, 'none.db'), columns: 88 }), /POLYKIT DESK/);
    const dbPath = path.join(tmp, 'paper-trades.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE paper_trades_v3 (
      id TEXT, market_id TEXT, theme TEXT, side TEXT, size_usd REAL,
      entry_price REAL, mtm_price REAL, mtm_pnl REAL, pnl REAL, strategy TEXT, status TEXT, mode TEXT, created_at INTEGER, closed_at INTEGER
    )`);
    db.prepare(`INSERT INTO paper_trades_v3 VALUES ('p1','m1','weather-nyc','YES',25,0.61,0.68,2.85,0,'weather','open','active',100,NULL)`).run();
    db.close();

    // Pre-seed stale R3/3 then verify SessionStart resets relayCount to 0
    writeHudSnapshot(tmp, { relayCount: 3, maxRelays: 3, seq: 2604 });
    buildSessionBriefText({ stateDir: tmp, dbPath, handoffPath: path.join(tmp, 'none.json') });
    const afterBrief = JSON.parse(fs.readFileSync(path.join(tmp, 'hud-state.json'), 'utf8'));
    assert.equal(afterBrief.relayCount, 0);

    const snap = readHudPortfolioSnapshot(dbPath, 3);
    assert.equal(snap.openExposure, 25);
    assert.equal(snap.equity, 1002.85);
    fs.writeFileSync(path.join(tmp, 'gw-hud.txt'), 'KV 91.2% | req 7000\n');

    const cockpitFull = spawnSync('/bin/sh', [STATUSLINE_SH], {
      input: '{"context_window":{"used_percentage":35}}',
      encoding: 'utf8',
      env: { ...process.env, POLYKIT_STATE_DIR: tmp, POLYKIT_HUD_LINES: '40' },
    });
    const fullLines = cockpitFull.stdout.trimEnd().split('\n');
    assert.equal(fullLines.length, 3);
    assert.match(fullLines[0], /Eq.*\$1002\.85.*Pos 1\/8 \(\$25\)/);
    assert.match(fullLines[1], /weather-nyc.*YES.*\$25.*0\.610->0\.680/);
    assert.match(fullLines[2], /\(R0\/5\).*KV 91\.2% \| req 7000.*35%/);

    const cockpitCompact = spawnSync('/bin/sh', [STATUSLINE_SH], {
      input: '{"context_window":{"used_percentage":35}}',
      encoding: 'utf8',
      env: { ...process.env, POLYKIT_STATE_DIR: tmp, POLYKIT_HUD_LINES: '24' },
    });
    assert.equal(cockpitCompact.stdout.trimEnd().split('\n').length, 2);
    assert.ok(!formatCompactPoly({ sessionSeq: 1, watchPositions: ['paper-123'] }).includes('WatchPositions='));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Solo High Quant Cockpit reads daemon heartbeat, resting Maker ambushes, Brier/CLV, 8KB log tail, and pause toggle', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-'));
  try {
    const nowMs = Date.parse('2026-12-14T08:00:00Z');
    const dbPath = path.join(tmp, 'paper-trades.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE paper_trades_v3 (
      id TEXT, market_id TEXT, theme TEXT, side TEXT, size_usd REAL,
      entry_price REAL, mtm_price REAL, mtm_pnl REAL, pnl REAL, clv_bps REAL,
      est_prob REAL, resolved_outcome INTEGER, strategy TEXT, status TEXT, mode TEXT, created_at INTEGER, closed_at INTEGER
    );
    CREATE TABLE poly_maker_ambushes (
      id TEXT, condition_id TEXT, question TEXT, token_id TEXT, side TEXT,
      limit_price REAL, size_usd REAL, est_prob_yes REAL, confidence REAL,
      strategy_arm TEXT, theme TEXT, thesis TEXT, status TEXT, created_at INTEGER, expires_at INTEGER, filled_trade_id TEXT
    );`);
    db.prepare(`INSERT INTO paper_trades_v3 VALUES ('p1','m1','weather-nyc','YES',25,0.6,0.68,3.3,0,80,0.72,NULL,'weather-metar','open','active',100,NULL)`).run();
    db.prepare(`INSERT INTO paper_trades_v3 VALUES ('p2','m2','btc','NO',20,0.5,0.5,0,10,120,0.2,0,'cross-venue-price-transfer','closed','active',90,95)`).run();
    db.prepare(`INSERT INTO paper_trades_v3 VALUES ('p3','m3','eth','YES',20,0.4,0.4,0,0,NULL,0.3,0,'barrier-vol-quant','open','shadow',92,NULL)`).run();
    db.prepare(`INSERT INTO poly_maker_ambushes VALUES ('a1','m4','Will BTC stay > 50k?','t4','YES',0.55,15,0.68,0.8,'cross-venue-price-transfer','crypto','thesis','resting',100,?,NULL)`).run(nowMs + 3600_000);
    db.close();

    fs.writeFileSync(path.join(tmp, 'quant-daemon.pid'), `${process.pid}\n`);
    fs.writeFileSync(
      path.join(tmp, 'quant-daemon.json'),
      JSON.stringify({
        pid: process.pid,
        updatedAtMs: nowMs - 5_000,
        mode: 'maker-only-daemon',
        paused: false,
        disableMtmStopLoss: true,
        trackedMarkets: 68,
        wsMessages: 120,
        binanceTicks: 4000,
        qwenCalibrations: 9,
      }),
    );
    fs.writeFileSync(
      path.join(tmp, 'quant-daemon.log'),
      [
        'noise line ignored in EVENTS',
        '[2026-12-14T07:59:50Z] INFO: [QWEN:CAL] pYes=0.680 conf=0.80 arm=cross-venue-price-transfer',
        '[2026-12-14T07:59:55Z] INFO: [MAKER:FILL] Filled 1 resting 0%-fee Maker Ambush(es)',
      ].join('\n'),
    );

    const ds = readDaemonState(tmp, nowMs);
    assert.equal(ds.alive, true);
    assert.equal(ds.stale, false);
    assert.equal(ds.paused, false);

    const snap = readCockpitDbSnapshot(dbPath, { nowMs });
    assert.equal(snap.openCount, 1);
    assert.equal(snap.shadowOpenCount, 1);
    assert.equal(snap.restingAmbushCount, 1);
    assert.equal(snap.avgClvBps, 120);
    assert.equal(snap.activeResolvedN, 1);
    assert.ok(Math.abs(snap.activeBrier - 0.04) < 1e-6);

    assert.equal(readTailEventLines(path.join(tmp, 'quant-daemon.log'), 'EVENTS', 5).length, 2);
    assert.equal(readTailEventLines(path.join(tmp, 'quant-daemon.log'), 'QWEN', 5).length, 1);
    assert.equal(readTailEventLines(path.join(tmp, 'quant-daemon.log'), 'ALL', 5).length, 3);

    const full = renderTopHudFrame({
      stateDir: tmp, repoRoot: tmp, dbPath, columns: 110, rows: 32, nowMs,
      telemetry: { kvHitPct: 93.9, activeSlots: 0, maxSlots: 3, reqs: 2800, errs: 0, tokPerSec: 64.4 },
    });
    assert.match(full, /POLYKIT DESK.*DAEMON:.*ALIVE/);
    assert.match(full, /EPOCH: N=1\/50.*\/7 PAPER-LOCKED/);
    assert.match(full, /RESTING MAKER AMBUSHES \(0% fee\)/);
    assert.match(full, /Will BTC stay > 50k/);
    assert.match(full, /LIVE EVENT TAPE \[filter: EVENTS\]/);
    assert.match(full, /64\.4 tok\/s/);

    // Pause toggle writes flag file without touching SQLite; unpause is blocked when unlicensed
    assert.equal(toggleDaemonPause(tmp).paused, true);
    fs.writeFileSync(path.join(tmp, 'gw-hud.txt'), 'KV 91.5% | req 1234\n');
    const pausedFrame = renderTopHudFrame({ stateDir: tmp, repoRoot: tmp, dbPath, columns: 110, rows: 32, nowMs });
    assert.match(pausedFrame, /PAUSED/);
    assert.match(pausedFrame, /KV 91\.5% \| req 1234/);
    assert.equal(toggleDaemonPause(tmp, { licenseStatus: { allowEntries: false } }).lockedByLicense, true);
    assert.equal(toggleDaemonPause(tmp, { licenseStatus: { allowEntries: true } }).paused, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
