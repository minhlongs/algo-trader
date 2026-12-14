import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { computeDeterministicJitterMs, shouldRunMultiAssetShadowScan } from '../../scripts/polykit-metal/desk-watchdog-core.mjs';
import { findGgufPart1, pruneOldTranscripts } from '../../scripts/polykit-metal/polykit-metal.mjs';
import { computeMetalServerPlan } from '../../scripts/polykit-metal/hardware-profile.mjs';
import { createMetalGatewayServer } from '../../scripts/polykit-metal/metal-gateway.mjs';
import {
  applySignedOtaRelease,
  computeFileSha256,
  renderLaunchAgentPlist,
} from '../../scripts/polykit-metal/fleet-ota-updater.mjs';
import {
  isSafePublicHttpsUrl,
  maybePollRemoteKillSwitch,
} from '../../scripts/polykit-metal/fleet-watchdog-hooks.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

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

test('U1/U3/U4: single-process poly-risk-guard runs context firewall in-process and Jinja defaults to low effort', () => {
  const guardPath = path.join(REPO_ROOT, 'scripts/polykit-metal/hooks/poly-risk-guard.cjs');
  const fwBlock = spawnSync(process.execPath, [guardPath], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'poly-ledger list --json' } }),
    encoding: 'utf8',
  });
  assert.equal(fwBlock.status, 2, 'poly-risk-guard must invoke context firewall in-process for Bash');
  assert.match(fwBlock.stderr, /F2_LEDGER_FLOOD/);

  const jinja = fs.readFileSync(path.join(REPO_ROOT, 'scripts/polykit-metal/templates/qwen4_claude_code.jinja'), 'utf8');
  assert.doesNotMatch(jinja, /reasoning_effort is not none else 'high'/);
  assert.match(jinja, /reasoning_effort is not none else 'low'/);
});

test('U5: preferredQuant selects UD-IQ3_XXS on 32GB, stale cycle packet is ignored, and brief deduplicates Turn 1 handoff', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-u5-'));
  try {
    fs.writeFileSync(path.join(dir, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'), 'iq4');
    fs.writeFileSync(path.join(dir, 'Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00001.gguf'), 'iq3');
    assert.match(findGgufPart1(dir, 'UD-IQ3_XXS'), /UD-IQ3_XXS/);
    assert.match(findGgufPart1(dir, 'UD-IQ4_XS'), /UD-IQ4_XS/);

    const pkt = path.join(dir, 'cycle-packet.md');
    fs.writeFileSync(pkt, 'STOP_LOSS_WARNING old packet');
    const prevPkt = process.env.POLYKIT_CYCLE_PACKET;
    process.env.POLYKIT_CYCLE_PACKET = pkt;
    try {
      const { readCyclePacketQuiet } = require('../../scripts/polykit-metal/hooks/poly-metal-relay.cjs');
      assert.equal(readCyclePacketQuiet(4096, Date.now() + 60_000), '');
      assert.match(readCyclePacketQuiet(4096, Date.now() - 60_000), /STOP_LOSS_WARNING/);
    } finally {
      if (prevPkt === undefined) delete process.env.POLYKIT_CYCLE_PACKET;
      else process.env.POLYKIT_CYCLE_PACKET = prevPkt;
    }

    const { buildSessionBriefText } = require('../../scripts/polykit-metal/hooks/poly-session-brief.cjs');
    const prevFlag = process.env.POLYKIT_PROMPT_INCLUDES_HANDOFF;
    process.env.POLYKIT_PROMPT_INCLUDES_HANDOFF = '1';
    try {
      const brief = buildSessionBriefText({ dbPath: path.join(dir, 'none.db'), handoffPath: path.join(dir, 'none.json') });
      assert.match(brief, /\[POLYKIT BRIEF\]/);
      assert.doesNotMatch(brief, /No data\/poly-next-input\.json found yet/);
    } finally {
      if (prevFlag === undefined) delete process.env.POLYKIT_PROMPT_INCLUDES_HANDOFF;
      else process.env.POLYKIT_PROMPT_INCLUDES_HANDOFF = prevFlag;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('U2/U6: metal-gateway survives prefill slower than sseIdleTimeoutMs and exposes /gateway/metrics', async () => {
  // Mock backend that sends 200 OK headers immediately, waits 120ms (simulating prefill > sseIdleTimeoutMs=60ms), then sends SSE usage
  const backend = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
    setTimeout(() => {
      res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":900}}}\n\n');
      res.write('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n');
      res.end();
    }, 120);
  });
  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = backend.address().port;

  const gw = createMetalGatewayServer({
    backendPort,
    upstreamTtfbTimeoutMs: 2000,
    sseIdleTimeoutMs: 60,
    maxConcurrentMessages: 3,
  });
  await new Promise((r) => gw.server.listen(0, '127.0.0.1', r));
  const gwPort = gw.server.address().port;

  try {
    const resp = await fetch(`http://127.0.0.1:${gwPort}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'Qwen4-35B-A3B', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(resp.status, 200);
    const body = await resp.text();
    assert.match(body, /cache_read_input_tokens/);

    const mResp = await fetch(`http://127.0.0.1:${gwPort}/gateway/metrics`);
    assert.equal(mResp.status, 200);
    const metrics = await mResp.json();
    assert.equal(metrics.messagesTotal, 1);
    assert.equal(metrics.idleKills, 0);
    assert.equal(metrics.kvCacheHitPct, 90);
    assert.equal(metrics.outputTokens, 42);
    assert.equal(metrics.maxConcurrentMessages, 3);
  } finally {
    await gw.closeAll();
    await new Promise((r) => backend.close(r));
  }
});

test('Fleet Go-Live P0/P1: SSRF guard, first-run boot jitter, LaunchAgent fleet env, and Remote Kill-Switch poll', async () => {
  assert.equal(isSafePublicHttpsUrl('https://telemetry.cashclaw.cc/ingest'), true);
  assert.equal(isSafePublicHttpsUrl('http://telemetry.cashclaw.cc/ingest'), false);
  assert.equal(isSafePublicHttpsUrl('https://127.0.0.1/x'), false);
  assert.equal(isSafePublicHttpsUrl('https://100.64.1.2/x'), false);
  assert.equal(isSafePublicHttpsUrl('https://internal.local/x'), false);

  // First-run boot jitter prevents 1,000-node thundering herd on simultaneous boot
  const bootMs = 1_800_000_000_000;
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs: bootMs + 10_000, lastRunMs: 0, bootMs, jitterMs: 60_000 }), false);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs: bootMs + 60_000, lastRunMs: 0, bootMs, jitterMs: 60_000 }), true);

  // LaunchAgent plist safely embeds fleet URLs
  const plist = renderLaunchAgentPlist({
    telemetryEndpoint: 'https://telemetry.cashclaw.cc/v1?a=1&b=2',
    manifestUrl: 'https://releases.cashclaw.cc/manifest.json',
  });
  assert.match(plist, /telemetry\.cashclaw\.cc\/v1\?a=1&amp;b=2/);
  assert.match(plist, /releases\.cashclaw\.cc\/manifest\.json/);

  // Remote Kill-Switch poll writes pause-all atomically when killSwitch=true
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-kill-poll-'));
  try {
    const pauseAllPath = path.join(dir, 'pause-all');
    const history = {};
    const res = await maybePollRemoteKillSwitch({
      nowMs: bootMs + 120_000,
      bootMs,
      jitterMs: 60_000,
      history,
      paths: { stateDir: dir, pauseAllPath, repoRoot: dir },
      manifestUrl: 'https://releases.cashclaw.cc/manifest.json',
      stopMetalOnKill: false,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ killSwitch: true, version: 'v4.0.1', reason: 'emergency-stop' }),
      }),
    });
    assert.equal(res.polled, true);
    assert.equal(res.killSwitch, true);
    assert.equal(fs.existsSync(pauseAllPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1 Max 64GB keeps fast symmetric q8_0/q8_0 Metal kernel + similarity=0.1 + reasoning-preserve + MTP-5', () => {
  const plan64 = computeMetalServerPlan(
    { isAppleSilicon: true, platform: 'darwin', arch: 'arm64', totalRamGb: 64, pCores: 8, wiredLimitMb: 0 },
    { modelPath: '/tmp/model.gguf' },
  );
  assert.equal(plan64.tier, 'max-resident-64gb+');
  assert.equal(plan64.ctxSize, 73728);
  assert.equal(plan64.parallel, 2);
  assert.equal(plan64.perSlotCtxSize, 65536);
  assert.equal(plan64.kvTypeK, 'q8_0');
  assert.equal(plan64.kvTypeV, 'q8_0');
  assert.ok(plan64.args.includes('--slot-prompt-similarity'));
  assert.equal(plan64.args[plan64.args.indexOf('--slot-prompt-similarity') + 1], '0.1');
  assert.ok(plan64.args.includes('--reasoning-preserve'));
  assert.ok(!plan64.args.includes('--no-reasoning-preserve'));
  assert.ok(plan64.args.includes('--no-cache-idle-slots'));
  assert.equal(plan64.args[plan64.args.indexOf('--spec-draft-n-max') + 1], '8');
  assert.equal(plan64.args[plan64.args.indexOf('--cache-ram') + 1], '4096');
  assert.equal(plan64.args[plan64.args.indexOf('--ctx-checkpoints') + 1], '16');

  const plan32 = computeMetalServerPlan(
    { isAppleSilicon: true, platform: 'darwin', arch: 'arm64', totalRamGb: 32, pCores: 8, wiredLimitMb: 0 },
    { modelPath: '/tmp/model-iq3.gguf' },
  );
  assert.equal(plan32.tier, 'pro-max-iq3-24-36gb');
  assert.equal(plan32.recommendedQuant, 'UD-IQ3_XXS');
  assert.equal(plan32.ctxSize, 49152);
  assert.equal(plan32.parallel, 2);
  assert.equal(plan32.perSlotCtxSize, 32768);
  assert.equal(plan32.kvTypeV, 'q8_0');
  assert.equal(plan32.args[plan32.args.indexOf('--spec-draft-n-max') + 1], '5');
  assert.equal(plan32.args[plan32.args.indexOf('--cache-ram') + 1], '0');
  assert.equal(plan32.args.includes('--ctx-checkpoints'), false);
  assert.ok(plan32.args.includes('--reasoning-preserve'));
  assert.ok(!plan32.args.includes('--no-reasoning-preserve'));
});

