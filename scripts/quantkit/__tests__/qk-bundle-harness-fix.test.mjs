import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { buildRelease } from '../release/build-release.mjs';
import { QK_TUI_RELOAD_EXIT_CODE, runSupervisedReloadLoop } from '../qk-tui.mjs';
import {
  pollFleetOta,
  pullFleetNodesCache,
  pushFleetHeartbeat,
} from '../qk-fleet-agent.mjs';

test('poly-daemon-bundle.mjs exports and wires Lean + Nautilus runtime stack', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-bundle-test-'));
  const extractDir = path.join(tmpOut, 'extracted');
  fs.mkdirSync(extractDir, { recursive: true });
  try {
    const rel = buildRelease({ version: '9.9.9-test', outDir: tmpOut, includeRuntime: true });
    assert.equal(rel.ok, true);
    execFileSync('tar', ['-xzf', rel.tarballPath, '-C', extractDir, '--strip-components=1'], { stdio: 'pipe' });
    const bundlePath = path.join(extractDir, 'scripts', 'polykit-metal', 'poly-daemon-bundle.mjs');
    assert.equal(fs.existsSync(bundlePath), true, 'poly-daemon-bundle.mjs must exist in release tarball');

    const mod = await import(pathToFileURL(bundlePath).href);
    for (const sym of [
      'createPolyDaemonExecutionRuntime',
      'PolyBookIntegrityGate',
      'PolyMarketWsPool',
      'PolyResolveWatchlist',
      'PreTradeRiskThrottler',
      'CompositeRiskManagementPipeline',
      'PreTradeThrottleRiskModel',
    ]) {
      assert.equal(typeof mod[sym], 'function', `expected ${sym} export on poly-daemon-bundle.mjs`);
    }

    const rt = mod.createPolyDaemonExecutionRuntime({
      repoRoot: tmpOut,
      executionMode: 'paper',
      licenseCheck: () => ({ allowEntries: true, reason: 'ok' }),
    });
    assert.equal(rt.mode, 'paper');
    assert.ok(rt.bookIntegrityGate instanceof mod.PolyBookIntegrityGate);
    assert.ok(rt.marketWsPool instanceof mod.PolyMarketWsPool);
    assert.ok(rt.resolveWatchlist instanceof mod.PolyResolveWatchlist);
    assert.ok(rt.preTradeRiskThrottler instanceof mod.PreTradeRiskThrottler);
    assert.ok(rt.riskPipeline instanceof mod.CompositeRiskManagementPipeline);
    rt.close();
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('runSupervisedReloadLoop respawns flatly across multiple OTA reloads without stacking', async () => {
  const calls = [];
  let attempt = 0;
  const fakeSpawn = (cmd, args, opts) => {
    attempt += 1;
    calls.push({
      cmd,
      args,
      supervised: opts.env.QK_TUI_SUPERVISED,
      restoreJson: opts.env.QK_TUI_RESTORE_JSON,
    });
    const child = new EventEmitter();
    queueMicrotask(() => {
      if (attempt < 4) {
        fs.writeFileSync(opts.env.QK_TUI_RESTORE_FILE, JSON.stringify({ generation: attempt }), { mode: 0o600 });
        child.emit('exit', QK_TUI_RELOAD_EXIT_CODE);
      } else {
        child.emit('exit', 0);
      }
    });
    return child;
  };

  const exitCode = await runSupervisedReloadLoop({
    initialRestorePayload: JSON.stringify({ generation: 0 }),
    spawnImpl: fakeSpawn,
    resolveCmdImpl: () => ({ cmd: 'node', args: ['qk.mjs', 'canvas'] }),
  });

  assert.equal(exitCode, 0);
  assert.equal(calls.length, 4);
  assert.equal(calls.every((c) => c.supervised === '1'), true);
  assert.equal(JSON.parse(calls[0].restoreJson).generation, 0);
  assert.equal(JSON.parse(calls[3].restoreJson).generation, 3);
});

test('qk-fleet-agent catches transient ENOTFOUND DNS errors without throwing', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-dns-test-'));
  const env = {
    HOME: tmpHome,
    QUANTKIT_STATE_DIR: path.join(tmpHome, 'state'),
    QUANTKIT_FLEET_INGEST_TOKEN: 'tok_ingest_0123456789abcdef',
    QUANTKIT_FLEET_ADMIN_TOKEN: 'tok_admin_0123456789abcdef',
  };
  const dnsErrorFetch = async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('getaddrinfo ENOTFOUND quantkit-fleet.minhlong-rice.workers.dev'), {
      code: 'ENOTFOUND',
    });
    throw err;
  };

  try {
    const hb = await pushFleetHeartbeat({ env, fetchImpl: dnsErrorFetch });
    assert.equal(hb.ok, false);
    assert.equal(hb.reason, 'dns_enotfound');
    assert.equal(hb.code, 'ENOTFOUND');
    assert.equal(hb.transient, true);

    const ota = await pollFleetOta({ env, fetchImpl: dnsErrorFetch });
    assert.equal(ota.ok, false);
    assert.equal(ota.reason, 'dns_enotfound');
    assert.equal(ota.transient, true);

    const nodes = await pullFleetNodesCache({ env, fetchImpl: dnsErrorFetch });
    assert.equal(nodes.ok, false);
    assert.equal(nodes.reason, 'dns_enotfound');
    assert.equal(nodes.transient, true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
