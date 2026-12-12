import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { shouldRunMultiAssetShadowScan } from './desk-watchdog-core.mjs';
import { applySignedOtaRelease } from './fleet-ota-updater.mjs';

function isPrivateOrReservedIp(ip) {
  const clean = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const fam = net.isIP(clean);
  if (fam === 4) {
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(clean)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(clean)) return true;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(clean)) return true;
    return false;
  }
  if (fam === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('::ffff:')) return true;
    if (/^(fe[89ab][0-9a-f]:|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:)/.test(clean)) return true;
    return false;
  }
  return false;
}

export function isSafePublicHttpsUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!h || h === 'localhost') return false;
    if (h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (net.isIP(h) && isPrivateOrReservedIp(h)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Non-blocking hourly anonymized R&D telemetry export (1,000-node fleet -> central collector).
 * Strictly read-only paper stats, zero PII, public HTTPS allowlist, deterministic per-node jitter.
 */
export function maybeExportFleetTelemetry({
  nowMs = Date.now(),
  bootMs = 0,
  history,
  paths,
  jitterMs = 0,
  pauseAll = false,
  halted = false,
  state = { telemetryPid: 0 },
  logLine = () => {},
  endpoint = process.env.FLEET_TELEMETRY_ENDPOINT || '',
  intervalMs = 3_600_000,
}) {
  if (!endpoint || !isSafePublicHttpsUrl(endpoint)) return false;
  const lastRunMs = Number(history.lastTelemetryExportMs || 0);
  if (
    !shouldRunMultiAssetShadowScan({
      nowMs,
      lastRunMs,
      bootMs,
      intervalMs,
      jitterMs,
      paused: pauseAll,
      halted,
      inFlight: state.telemetryPid > 0,
    })
  ) {
    return false;
  }
  try {
    const compiledCli = path.join(paths.repoRoot, 'dist', 'desk', 'cli', 'cashclaw-cli.js');
    const spawnArgs = fs.existsSync(compiledCli)
      ? ['--no-warnings', compiledCli, 'paper-ledger', 'fleet-telemetry', '--export', '--endpoint', endpoint]
      : ['--import', 'tsx', 'src/desk/cli/cashclaw-cli.ts', 'paper-ledger', 'fleet-telemetry', '--export', '--endpoint', endpoint];
    const child = spawn(process.execPath, spawnArgs, { cwd: paths.repoRoot, detached: true, stdio: 'ignore' });
    const pid = Number(child.pid || 0);
    if (pid <= 1) return false;
    state.telemetryPid = pid;
    history.lastTelemetryExportMs = nowMs;
    let settled = false;
    let killEsc = null;
    const done = (tag) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEsc) clearTimeout(killEsc);
      if (state.telemetryPid === pid) state.telemetryPid = 0;
      logLine(paths, `[FLEET-TELEMETRY] ${tag}`);
    };
    const timer = setTimeout(() => {
      try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
      killEsc = setTimeout(() => {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
        done('timeout-60s');
      }, 3000);
      killEsc.unref?.();
    }, 60_000);
    timer.unref?.();
    child.once('exit', (code, sig) => done(sig ? `sig=${sig}` : `exit=${code ?? 0}`));
    child.once('error', (err) => done(`error=${err?.message || 'spawn'}`));
    child.unref();
    return true;
  } catch (err) {
    logLine(paths, `[FLEET-TELEMETRY] spawn-failed: ${err?.message || err}`);
    return false;
  }
}

/**
 * Remote Global Kill-Switch & signed manifest poller for 1,000-node fleet control.
 * Polls public HTTPS manifest JSON every 30m (+ jitter); if `killSwitch: true`, atomically writes
 * `pause-all` (O_NOFOLLOW) and stops the local Metal runtime.
 */
export async function maybePollRemoteKillSwitch({
  nowMs = Date.now(),
  bootMs = 0,
  history,
  paths,
  jitterMs = 0,
  state = { manifestInFlight: false },
  logLine = () => {},
  manifestUrl = process.env.FLEET_MANIFEST_URL || '',
  intervalMs = 1_800_000,
  fetchImpl = fetch,
  stopMetalOnKill = true,
}) {
  if (!manifestUrl || !isSafePublicHttpsUrl(manifestUrl)) return { polled: false, killSwitch: false };
  const lastRunMs = Number(history.lastManifestPollMs || 0);
  if (
    !shouldRunMultiAssetShadowScan({
      nowMs,
      lastRunMs,
      bootMs,
      intervalMs,
      jitterMs,
      paused: false,
      halted: false,
      inFlight: Boolean(state.manifestInFlight),
    })
  ) {
    return { polled: false, killSwitch: false };
  }
  state.manifestInFlight = true;
  history.lastManifestPollMs = nowMs;
  try {
    const resp = await fetchImpl(manifestUrl, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      logLine(paths, `[FLEET-MANIFEST] http=${resp.status}`);
      return { polled: true, killSwitch: false };
    }
    const manifest = await resp.json();
    if (manifest && manifest.killSwitch === true) {
      const reason = String(manifest.reason || 'remote-fleet-kill-switch').slice(0, 120);
      await applySignedOtaRelease({
        baseDir: paths.stateDir,
        version: String(manifest.version || 'kill-switch'),
        expectedSha256: '0'.repeat(64),
        artifactPath: '',
        releaseDir: '',
        pauseAllPath: paths.pauseAllPath,
        killSwitch: true,
      });
      logLine(paths, `[FLEET-KILL-SWITCH] HALTED by remote manifest (${reason})`);
      if (stopMetalOnKill && paths.polyScript && fs.existsSync(paths.polyScript)) {
        spawnSync(process.execPath, ['--no-warnings', paths.polyScript, 'stop'], {
          cwd: paths.repoRoot,
          stdio: 'ignore',
          timeout: 20_000,
        });
      }
      return { polled: true, killSwitch: true, reason };
    }
    return { polled: true, killSwitch: false, version: manifest?.version || null };
  } catch (err) {
    logLine(paths, `[FLEET-MANIFEST] err=${err?.message || err}`);
    return { polled: true, killSwitch: false };
  } finally {
    state.manifestInFlight = false;
  }
}
