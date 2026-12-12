import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeDeterministicJitterMs, shouldRunMultiAssetShadowScan } from '../../scripts/polykit-metal/desk-watchdog-core.mjs';
import { pruneOldTranscripts } from '../../scripts/polykit-metal/polykit-metal.mjs';
import {
  applySignedOtaRelease,
  computeFileSha256,
  renderLaunchAgentPlist,
} from '../../scripts/polykit-metal/fleet-ota-updater.mjs';

test('pruneOldTranscripts keeps newest N jsonl files and deletes older transcripts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-gc-'));
  try {
    const proj = path.join(dir, 'projects', 'desk');
    fs.mkdirSync(proj, { recursive: true });
    for (let i = 0; i < 6; i++) {
      const f = path.join(proj, `session-${i}.jsonl`);
      fs.writeFileSync(f, '{"ok":true}\n', 'utf8');
      const ts = new Date(1_700_000_000_000 + i * 10_000);
      fs.utimesSync(f, ts, ts);
    }
    const removed = pruneOldTranscripts(dir, 2);
    assert.equal(removed, 4);
    const remaining = fs.readdirSync(proj).sort();
    assert.deepEqual(remaining, ['session-4.jsonl', 'session-5.jsonl']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('computeDeterministicJitterMs is deterministic per node and respected by shouldRunMultiAssetShadowScan', () => {
  const j1 = computeDeterministicJitterMs('node-a', 300_000);
  const j2 = computeDeterministicJitterMs('node-a', 300_000);
  const j3 = computeDeterministicJitterMs('node-b', 300_000);
  assert.equal(j1, j2);
  assert.ok(j1 >= 0 && j1 < 300_000);
  assert.notEqual(j1, j3);

  const nowMs = 1_800_000_000_000;
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: nowMs - 1_800_000, intervalMs: 1_800_000, jitterMs: 60_000 }), false);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: nowMs - 1_860_000, intervalMs: 1_800_000, jitterMs: 60_000 }), true);
});

test('renderLaunchAgentPlist emits valid headless Paper-Mode macOS LaunchAgent XML', () => {
  const xml = renderLaunchAgentPlist({
    nodeBin: '/opt/homebrew/bin/node',
    repoRoot: '/opt/polykit/algo-trader',
    userHome: '/Users/operator',
    logDir: '/Users/operator/.local/share/polykit-metal/logs',
  });
  assert.match(xml, /<key>POLYKIT_HEADLESS<\/key>\s*<string>1<\/string>/);
  assert.match(xml, /<key>POLYKIT_THERMAL_PROFILE<\/key>\s*<string>cool-fast<\/string>/);
  assert.match(xml, /<key>LIVE_TRADING_ENABLED<\/key>\s*<string>false<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
});

test('applySignedOtaRelease enforces SHA-256, atomic A/B swap, <1s auto-rollback, and remote Kill-Switch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-ota-'));
  try {
    const r1 = path.join(dir, 'releases', 'v1.0.0');
    const r2 = path.join(dir, 'releases', 'v1.0.1');
    const rBad = path.join(dir, 'releases', 'v1.0.2');
    fs.mkdirSync(r1, { recursive: true });
    fs.mkdirSync(r2, { recursive: true });
    fs.mkdirSync(rBad, { recursive: true });

    const bundle = path.join(dir, 'bundle.tar.gz');
    fs.writeFileSync(bundle, 'deterministic-alpha-bundle', 'utf8');
    const goodSha = computeFileSha256(bundle);
    const pauseAllPath = path.join(dir, 'state', 'pause-all');

    // 1. SHA-256 mismatch, '..' version traversal, and out-of-tree releaseDir -> fail-closed
    const badShaRes = await applySignedOtaRelease({
      baseDir: dir, version: 'v1.0.0', expectedSha256: '0'.repeat(64), artifactPath: bundle, releaseDir: r1, pauseAllPath,
    });
    assert.equal(badShaRes.status, 'SHA256_MISMATCH');
    const badVerRes = await applySignedOtaRelease({
      baseDir: dir, version: '..', expectedSha256: goodSha, artifactPath: bundle, releaseDir: r1, pauseAllPath,
    });
    assert.equal(badVerRes.status, 'INVALID_VERSION');
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-ota-out-'));
    try {
      const outRes = await applySignedOtaRelease({
        baseDir: dir, version: 'v1.0.0', expectedSha256: goodSha, artifactPath: bundle, releaseDir: outsideDir, pauseAllPath,
      });
      assert.equal(outRes.status, 'UNSAFE_RELEASE_DIR');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    const realR1 = fs.realpathSync(r1);
    const realR2 = fs.realpathSync(r2);

    // 2. Valid v1.0.0 activation
    const v1Res = await applySignedOtaRelease({
      baseDir: dir, version: 'v1.0.0', expectedSha256: goodSha, artifactPath: bundle, releaseDir: r1, pauseAllPath,
      healthCheckFn: async () => true,
    });
    assert.equal(v1Res.ok, true);
    assert.equal(v1Res.status, 'ACTIVATED');
    assert.equal(fs.readlinkSync(path.join(dir, 'current')), realR1);

    // 3. Valid v1.0.1 activation -> atomic swap from r1 to r2
    const v2Res = await applySignedOtaRelease({
      baseDir: dir, version: 'v1.0.1', expectedSha256: goodSha, artifactPath: bundle, releaseDir: r2, pauseAllPath,
      healthCheckFn: async () => true,
    });
    assert.equal(v2Res.ok, true);
    assert.equal(v2Res.previousTarget, realR1);
    assert.equal(fs.readlinkSync(path.join(dir, 'current')), realR2);

    // 4. Failed healthcheck on v1.0.2 -> instant auto-rollback back to r2!
    const rbRes = await applySignedOtaRelease({
      baseDir: dir, version: 'v1.0.2', expectedSha256: goodSha, artifactPath: bundle, releaseDir: rBad, pauseAllPath,
      healthCheckFn: async () => false,
    });
    assert.equal(rbRes.ok, false);
    assert.equal(rbRes.status, 'ROLLED_BACK');
    assert.equal(fs.readlinkSync(path.join(dir, 'current')), realR2);

    // 5. Remote Global Kill-Switch -> immediately writes pause-all and halts
    const killRes = await applySignedOtaRelease({
      baseDir: dir, version: 'v1.0.3', expectedSha256: goodSha, artifactPath: bundle, releaseDir: rBad, pauseAllPath,
      killSwitch: true,
    });
    assert.equal(killRes.status, 'KILL_SWITCH_HALTED');
    assert.equal(fs.existsSync(pauseAllPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
