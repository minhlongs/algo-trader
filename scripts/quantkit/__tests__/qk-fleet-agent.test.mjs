import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveQuantDaemonConfig } from '../../polykit-metal/poly-quant-daemon.mjs';
import { loadPolyKitDetail } from '../qk-tui-kit-data.mjs';
import { renderPolyHighQuantCanvas } from '../qk-tui-quant-admin.mjs';
import { loadCanvasState } from '../qk-tui-data.mjs';
import {
  buildLocalHeartbeatPayload,
  installFleetAgentLaunchd,
  isRealUserHomeForLaunchd,
  pollFleetOta,
  pruneOldReleases,
  pullFleetNodesCache,
  pushFleetHeartbeat,
  readInstalledVersion,
} from '../qk-fleet-agent.mjs';
import { buildRelease } from '../release/build-release.mjs';

test('Phase 1 SSOT: clean node with ONLY quant-daemon.json + poly-blotter.json displays numeric EQUITY & ENGINE with zero HUD EQ n/a or HANDOFF #n/a', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-clean-node-'));
  try {
    const nowMs = 1797335900000;
    fs.writeFileSync(path.join(tmp, 'quant-daemon.json'), JSON.stringify({
      pid: 98189,
      updatedAtMs: nowMs - 5000,
      runtimeVersion: '1.2.0',
      mode: 'maker-only-daemon',
      trackedMarkets: 20,
      openTrades: 20,
      bankrollUsd: 1000,
      realizedPnlUsd: 15.4,
      openMtmUsd: 68.17,
      equityUsd: 1083.57,
      resolvedN: 1,
    }));
    fs.writeFileSync(path.join(tmp, 'poly-blotter.json'), JSON.stringify({
      updatedAtMs: nowMs - 5000,
      openCount: 20,
      openTotalMtmUsd: 68.17,
      openTrades: [{ id: 't1', market: 'Will BTC > 48k', side: 'YES', sizeUsd: 25, entryPrice: 0.52, mtmUsd: 12.5, createdAtMs: nowMs - 60000 }],
      recentClosed: [],
    }));

    const env = { HOME: tmp, POLYKIT_STATE_DIR: tmp, NO_COLOR: '1' };
    const detail = loadPolyKitDetail({ poly: { realizedPnlUsd: 15.4 } }, { env, nowMs });
    assert.equal(detail.equityUsd, 1083.57);
    assert.equal(detail.equitySource, 'daemon');
    assert.equal(detail.daemonVersion, '1.2.0');

    const frame = renderPolyHighQuantCanvas(
      { nowMs, poly: { resolvedN: 1, realizedPnlUsd: 15.4, brier: null, avgClvBps: 4250, p0Count: 0 } },
      detail,
      { cols: 120, rows: 32, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env },
    );
    assert.ok(frame.includes('EQUITY') && frame.includes('$1083.57'), 'must render numeric daemon EQUITY');
    assert.ok(frame.includes('ENGINE') && frame.includes('v1.2.0'), 'must render ENGINE + runtimeVersion');
    assert.equal(frame.includes('HUD EQ'), false, 'legacy HUD EQ label must be gone');
    assert.equal(frame.includes('HANDOFF   #n/a'), false, 'legacy HANDOFF #n/a must be gone');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 2 qk-fleet-agent: pushes heartbeat, triggers KILL_ALL on remote killSwitch, pulls cloud nodes into loadCanvasState, and renders LaunchAgent plist', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-agent-'));
  try {
    const polyDir = path.join(tmp, 'poly-state');
    const qkDir = path.join(tmp, 'qk-state');
    fs.mkdirSync(polyDir, { recursive: true });
    fs.mkdirSync(qkDir, { recursive: true });
    const nowMs = Date.now();
    fs.writeFileSync(path.join(polyDir, 'quant-daemon.json'), JSON.stringify({
      updatedAtMs: nowMs, runtimeVersion: '1.2.0', mode: 'maker-only-daemon',
      bankrollUsd: 1000, realizedPnlUsd: 15.4, openMtmUsd: 68.17, equityUsd: 1083.57, openTrades: 20, trackedMarkets: 20, resolvedN: 1,
    }));

    const env = {
      HOME: tmp,
      POLYKIT_STATE_DIR: polyDir,
      QUANTKIT_STATE_DIR: qkDir,
      QUANTKIT_FLEET_API_URL: 'https://api.cashclaw.cc',
      QUANTKIT_FLEET_INGEST_TOKEN: 'ing-tok',
      QUANTKIT_FLEET_ADMIN_TOKEN: 'adm-tok',
      QUANTKIT_NODE_ID: 'thong',
    };

    const payload = buildLocalHeartbeatPayload({ env, nowMs });
    assert.equal(payload.nodeId, 'thong');
    assert.equal(payload.equityUsd, 1083.57);

    let postedUrl = '';
    const hbRes = await pushFleetHeartbeat({
      env,
      nowMs,
      fetchImpl: async (url, init) => {
        postedUrl = String(url);
        assert.equal(init.headers.Authorization, 'Bearer ing-tok');
        return { ok: true, status: 200, json: async () => ({ ok: true, nodeId: 'thong' }) };
      },
    });
    assert.equal(hbRes.ok, true);
    assert.equal(postedUrl, 'https://api.cashclaw.cc/v1/fleet/heartbeat');

    // Remote killSwitch -> writes KILL_ALL.flag AND quant-daemon.pause immediately
    const otaRes = await pollFleetOta({
      env,
      nowMs,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, manifest: { version: '1.2.0', killSwitch: true } }),
      }),
    });
    assert.equal(otaRes.action, 'kill_switch_activated');
    assert.equal(fs.existsSync(path.join(qkDir, 'KILL_ALL.flag')), true);
    assert.equal(fs.existsSync(path.join(polyDir, 'quant-daemon.pause')), true);

    // Real Pull-OTA: tamper SHA-256 rejected fail-closed, valid tarball extracts & swaps current symlink
    const relOut = path.join(tmp, 'rel-out');
    const rel = buildRelease({ version: '9.9.9', outDir: relOut, includeRuntime: false });
    const tarBytes = fs.readFileSync(rel.tarballPath);
    const validUrl = `https://github.com/minhlongs/algo-trader/releases/download/qk-v9.9.9/${rel.tarballName}`;

    // Reject path-traversal version & non-GitHub URL
    const badVer = await pollFleetOta({
      env,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ manifest: { version: '..', tarballUrl: validUrl, sha256: rel.sha256 } }) }),
    });
    assert.equal(badVer.ok, false);
    assert.equal(badVer.reason, 'invalid_manifest_version');

    const badUrl = await pollFleetOta({
      env,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ manifest: { version: '9.9.9', tarballUrl: 'https://evil.example/x.tar.gz', sha256: rel.sha256 } }) }),
    });
    assert.equal(badUrl.ok, false);
    assert.equal(badUrl.reason, 'invalid_manifest_tarball_url');

    // Reject tampered SHA-256 before extraction
    const badSha = await pollFleetOta({
      env,
      fetchImpl: async (url) => (String(url).includes('/v1/fleet/manifest')
        ? { ok: true, status: 200, json: async () => ({ manifest: { version: '9.9.9', tarballUrl: validUrl, sha256: '0'.repeat(64), canaryPct: 100 } }) }
        : { ok: true, status: 200, arrayBuffer: async () => tarBytes }),
    });
    assert.equal(badSha.ok, false);
    assert.equal(badSha.reason, 'sha256_mismatch');

    // Valid Pull-OTA extracts & swaps current symlink atomically
    const goodOta = await pollFleetOta({
      env,
      fetchImpl: async (url) => (String(url).includes('/v1/fleet/manifest')
        ? { ok: true, status: 200, json: async () => ({ manifest: { version: '9.9.9', tarballUrl: validUrl, sha256: rel.sha256, canaryPct: 100 } }) }
        : { ok: true, status: 200, arrayBuffer: async () => tarBytes }),
    });
    assert.equal(goodOta.ok, true);
    assert.equal(goodOta.action, 'ota_applied');
    assert.equal(fs.existsSync(path.join(qkDir, 'current', 'scripts', 'quantkit', 'qk.mjs')), true);

    // Pull cloud nodes -> merged into loadCanvasState
    const pullRes = await pullFleetNodesCache({
      env,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          nodes: [{ nodeId: 'cloud-node-42', version: '1.2.0', resolvedN: 12, realizedPnlUsd: 45.2, p0Count: 0, reportedAtMs: nowMs }],
        }),
      }),
    });
    assert.equal(pullRes.ok, true);
    assert.equal(pullRes.count, 1);

    const canvasState = loadCanvasState({ env, nowMs });
    const cloudNode = canvasState.nodes.find((n) => n.nodeId === 'cloud-node-42');
    assert.ok(cloudNode, 'loadCanvasState must merge cloud-reported nodes from remote-nodes-cache.json');
    assert.equal(cloudNode.role, 'Cloud');
    assert.equal(cloudNode.poly.resolvedN, 12);

    // LaunchAgent plist install
    const plistRes = installFleetAgentLaunchd({ env });
    assert.equal(plistRes.ok, true);
    assert.equal(fs.existsSync(plistRes.plistPath), true);
    const plistXml = fs.readFileSync(plistRes.plistPath, 'utf8');
    assert.ok(plistXml.includes('com.quantkit.fleet-agent') && plistXml.includes('<integer>120</integer>'));

    // Auto-rollback + daemon re-kickstart when post-swap healthcheck fails, plus release pruning
    const prevTarget = fs.realpathSync(path.join(qkDir, 'current'));
    const failVer = '1.4.999-badsha1';
    const failStage = path.join(tmp, 'fail-stage');
    fs.mkdirSync(path.join(failStage, `quantkit-v${failVer}`, 'scripts', 'quantkit'), { recursive: true });
    fs.writeFileSync(path.join(failStage, `quantkit-v${failVer}`, 'VERSION'), `${failVer}\n`);
    fs.writeFileSync(path.join(failStage, `quantkit-v${failVer}`, 'scripts', 'quantkit', 'qk.mjs'), '// fail-test\n');
    const failTar = path.join(tmp, `quantkit-v${failVer}.tar.gz`);
    execFileSync('tar', ['-czf', failTar, '-C', failStage, `quantkit-v${failVer}`]);
    const failBuf = fs.readFileSync(failTar);
    const failSha = crypto.createHash('sha256').update(failBuf).digest('hex');

    let restartCalls = 0;
    const rollbackOta = await pollFleetOta({
      env,
      nowMs,
      manifestOverride: {
        version: failVer,
        tarballUrl: `https://github.com/minhlongs/algo-trader/releases/download/qk-v${failVer}/quantkit-v${failVer}.tar.gz`,
        sha256: failSha,
        canaryPct: 100,
      },
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => failBuf }),
      restartDaemonFn: () => { restartCalls += 1; return true; },
      verifyDaemonHealthyFn: async () => false,
    });
    assert.equal(rollbackOta.ok, false);
    assert.equal(rollbackOta.action, 'ota_failed');
    assert.equal(rollbackOta.otaRes.status, 'ROLLED_BACK');
    assert.equal(restartCalls, 2, 'must kickstart after swap AND again after rollback');
    assert.equal(fs.realpathSync(path.join(qkDir, 'current')), prevTarget, 'current symlink must roll back to previousTarget');

    // readInstalledVersion reads current/VERSION
    fs.writeFileSync(path.join(prevTarget, 'VERSION'), '1.4.100-abc1234\n');
    assert.equal(readInstalledVersion({ stateDir: qkDir, env }), '1.4.100-abc1234');

    // pruneOldReleases keeps 3 newest + activeTarget
    for (const oldVer of ['1.4.1-aaa', '1.4.2-bbb', '1.4.3-ccc', '1.4.4-ddd']) {
      fs.mkdirSync(path.join(qkDir, 'releases', oldVer), { recursive: true });
    }
    const pruned = pruneOldReleases(qkDir, 3, prevTarget);
    assert.ok(pruned.length >= 2, 'pruneOldReleases must delete releases beyond keepCount=3');
    assert.equal(fs.existsSync(prevTarget), true, 'activeTarget must never be pruned');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 2 buildRelease packages unified runtime (poly-quant-daemon + fleet-ota-updater + esbuild bundle) and install.sh checks Homebrew PATH shadow', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-rel-runtime-'));
  const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-clean-mytho-'));
  try {
    const res = buildRelease({ version: '1.2.0', outDir, includeRuntime: true });
    assert.equal(res.ok, true);
    assert.ok(res.fileCount >= 20, 'unified release must include quantkit + polykit-metal runtime files');
    const installPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'release', 'install.sh');
    const installSrc = fs.readFileSync(installPath, 'utf8');
    assert.ok(installSrc.includes('/opt/homebrew/bin/qk'), 'install.sh must warn on Homebrew qk PATH shadow');
    assert.ok(installSrc.includes('node:sqlite'), 'install.sh must verify Node >= 22.5 + node:sqlite');

    // Simulate brand-new remote Mac (My Tho): ZERO git repo, ZERO node_modules
    const cleanEnv = {
      ...process.env,
      HOME: cleanHome,
      QUANTKIT_VERSION: '1.2.0',
      QUANTKIT_LOCAL_TARBALL: res.tarballPath,
      QUANTKIT_LOCAL_SHA256: res.shaPath,
      QUANTKIT_NO_LAUNCH: '1',
      NO_COLOR: '1',
    };
    execFileSync('sh', [installPath], { env: cleanEnv, stdio: 'pipe' });

    const currentLink = path.join(cleanHome, '.local', 'share', 'quantkit', 'current');
    assert.equal(fs.lstatSync(currentLink).isSymbolicLink(), true, 'install.sh must create OTA-aligned current symlink');
    const bundlePath = path.join(currentLink, 'scripts', 'polykit-metal', 'poly-daemon-bundle.mjs');
    assert.equal(fs.existsSync(bundlePath), true, 'standalone tarball must contain self-contained poly-daemon-bundle.mjs');
    assert.equal(fs.existsSync(path.join(currentLink, 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs')), true, 'standalone tarball must bundle CashClawKit Paper Lab');

    // Verify bundled daemon imports cleanly with ZERO node_modules
    const bundled = await import(pathToFileURL(bundlePath).href);
    assert.equal(typeof bundled.PolyRealtimeStreamer, 'function');
    assert.equal(typeof bundled.SqlitePaperStore, 'function');

    const qkBin = path.join(cleanHome, '.local', 'bin', 'qk');
    const midOut = JSON.parse(execFileSync(qkBin, ['auth', 'machine-id', '--json'], { env: cleanEnv, encoding: 'utf8' }));
    assert.ok(/^[a-f0-9]{32}$/.test(midOut.machineHash));

    // qk poly daemon status works standalone without polykit-metal.mjs AND direct symlink invocation executes main()
    const daemonStatusOut = execFileSync(
      process.execPath,
      ['--no-warnings', path.join(currentLink, 'scripts', 'polykit-metal', 'poly-quant-daemon.mjs'), 'status'],
      { env: cleanEnv, encoding: 'utf8' },
    );
    const daemonStatus = JSON.parse(daemonStatusOut);
    assert.equal(typeof daemonStatus.running, 'boolean', 'symlinked poly-quant-daemon.mjs must execute main() directly');
    assert.equal(daemonStatus.mode, '100%-paper-maker-only');
    execFileSync(qkBin, ['poly', 'daemon', 'status'], { env: cleanEnv, encoding: 'utf8' });

    // qk agent join writes 0600 fleet-agent.json + installs LaunchAgent
    const joinOut = JSON.parse(execFileSync(
      qkBin,
      ['agent', 'join', '--url', 'https://quantkit-fleet.minhlong-rice.workers.dev', '--token', 'a'.repeat(32), '--node-id', 'mytho-01', '--json'],
      { env: cleanEnv, encoding: 'utf8' },
    ));
    assert.equal(joinOut.ok, true);
    assert.equal(joinOut.nodeId, 'mytho-01');
    assert.equal(fs.statSync(joinOut.cfgPath).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(joinOut.launchd.plistPath), true);
    assert.equal(joinOut.launchd.bootstrapped, false, 'child process with temp HOME must NEVER bootstrap live macOS launchd');
    assert.equal(isRealUserHomeForLaunchd(cleanHome, cleanEnv), false, 'tmpdir HOME must fail closed for launchctl');
    assert.equal(isRealUserHomeForLaunchd(os.userInfo().homedir, { QUANTKIT_NO_LAUNCHD: '1' }), false, 'QUANTKIT_NO_LAUNCHD=1 must disable launchctl');
    assert.ok(fs.readFileSync(joinOut.launchd.plistPath, 'utf8').includes('/current/scripts/quantkit/qk.mjs'), 'LaunchAgent plist must track OTA current symlink');

    // Verify qk kit install cashclaw succeeds on standalone install (before includeRuntime:false upgrade)
    const ccInstall = JSON.parse(execFileSync(qkBin, ['kit', 'install', 'cashclaw', '--json'], { env: cleanEnv, encoding: 'utf8' }));
    assert.equal(ccInstall.ok, true);
    assert.equal(ccInstall.mode, 'PAPER_ONLY');

    // Upgrade regression: re-running install.sh with v1.2.1 atomically swaps `current` symlink (no nested dir bug)
    const resUpgrade = buildRelease({ version: '1.2.1', outDir, includeRuntime: false });
    execFileSync('sh', [installPath], {
      env: { ...cleanEnv, QUANTKIT_VERSION: '1.2.1', QUANTKIT_LOCAL_TARBALL: resUpgrade.tarballPath, QUANTKIT_LOCAL_SHA256: resUpgrade.shaPath },
      stdio: 'pipe',
    });
    assert.ok(fs.readlinkSync(currentLink).endsWith(path.join('releases', '1.2.1')), 'upgrade install.sh must atomically replace current symlink');

    // Cloud BYOK provider.json allowlist check (supports both `mode` and legacy `brain` key)
    const provDir = path.join(cleanHome, '.config', 'quantkit');
    fs.mkdirSync(provDir, { recursive: true, mode: 0o700 });
    const provPath = path.join(provDir, 'provider.json');
    fs.writeFileSync(provPath, JSON.stringify({ brain: 'cloud-byok', provider: 'openrouter', apiKey: 'sk-or-test-key-123456' }), { mode: 0o600 });
    const byokCfg = resolveQuantDaemonConfig({ HOME: cleanHome });
    assert.equal(byokCfg.llmUrl, 'https://openrouter.ai/api/v1');
    assert.equal(byokCfg.byokApiKey, 'sk-or-test-key-123456');

    assert.throws(() => resolveQuantDaemonConfig({ HOME: cleanHome, POLYKIT_DAEMON_LLM_URL: 'https://evil.example/v1' }), /allowlisted HTTPS BYOK/);
    assert.throws(() => resolveQuantDaemonConfig({ HOME: cleanHome, POLYKIT_DAEMON_LLM_URL: 'http://openrouter.ai/api/v1' }), /allowlisted HTTPS BYOK/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(cleanHome, { recursive: true, force: true });
  }
});
