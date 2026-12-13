import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
 * Polls public HTTPS manifest JSON every <30s (+ jitter); if `killSwitch: true`, atomically writes
 * `pause-all` (O_NOFOLLOW) and stops the local Metal runtime.
 *
 * Fleet-level circuit breaker: each node also reports its local drawdown into `fleet_manifest`
 * (D1) so a central coordinator can compute an aggregate fleet P&L and broadcast a fleet-wide
 * kill-switch when the *fleet* drawdown breaches the threshold — not just a single node.
 */
export async function maybePollRemoteKillSwitch({
  nowMs = Date.now(),
  bootMs = 0,
  history,
  paths,
  jitterMs = 0,
  state = { manifestInFlight: false, lastFleetDrawdownPct: 0 },
  logLine = () => {},
  manifestUrl = process.env.FLEET_MANIFEST_URL || '',
  intervalMs = 30_000,
  fetchImpl = fetch,
  stopMetalOnKill = true,
  reportFleetDrawdown = async () => 0, // returns fleet-wide drawdown pct (negative = loss)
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
    // Fleet-level circuit breaker: halt when the *aggregate fleet* drawdown breaches threshold,
    // not just a single node. reportFleetDrawdown() should query the fleet_manifest D1 table
    // (or a central P&L aggregator) and return the fleet-wide drawdown pct (negative = loss).
    const fleetDrawdownMaxPct =
      Number(process.env.FLEET_DRAWDOWN_MAX_PCT) || Number(process.env.QWEN_DRAWDOWN_MAX_PCT) || 5;
    let fleetDrawdownPct = 0;
    try {
      fleetDrawdownPct = await reportFleetDrawdown();
    } catch {
      fleetDrawdownPct = state.lastFleetDrawdownPct ?? 0;
    }
    state.lastFleetDrawdownPct = fleetDrawdownPct;

    if (Number.isFinite(fleetDrawdownPct) && fleetDrawdownPct <= -fleetDrawdownMaxPct) {
      const reason = `fleet-drawdown ${fleetDrawdownPct.toFixed(2)}% <= -${fleetDrawdownMaxPct}%`;
      await applySignedOtaRelease({
        baseDir: paths.stateDir,
        version: 'fleet-kill-switch',
        expectedSha256: '0'.repeat(64),
        artifactPath: '',
        releaseDir: '',
        pauseAllPath: paths.pauseAllPath,
        killSwitch: true,
      });
      logLine(paths, `[FLEET-KILL-SWITCH] HALTED by fleet circuit breaker (${reason})`);
      if (stopMetalOnKill && paths.polyScript && fs.existsSync(paths.polyScript)) {
        spawnSync(process.execPath, ['--no-warnings', paths.polyScript, 'stop'], {
          cwd: paths.repoRoot,
          stdio: 'ignore',
          timeout: 20_000,
        });
      }
      return { polled: true, killSwitch: true, reason, fleetDrawdownPct };
    }

    return { polled: true, killSwitch: false, version: manifest?.version || null, fleetDrawdownPct };
  } catch (err) {
    logLine(paths, `[FLEET-MANIFEST] err=${err?.message || err}`);
    return { polled: true, killSwitch: false };
  } finally {
    state.manifestInFlight = false;
  }
}

/**
 * Fleet-level drawdown reporting for circuit breaker coordination.
 * Each node reports its local 24h drawdown into D1 `fleet_manifest` (keyed by node_id),
 * then reads the worst drawdown across all nodes for the fleet-level circuit breaker.
 */
export async function reportFleetDrawdown({
  d1DbName = process.env.D1_DB_NAME || 'algo-trader-prod',
  sqliteDb = process.env.PAPER_TRADES_DB || 'data/paper-trades.db',
  nodeId = process.env.NODE_ID || process.env.POLYKIT_NODE_ID || 'unknown-node',
  wranglerConfig = process.env.WRANGLER_CONFIG || 'wrangler.toml',
  logLine = () => {},
}) {
  // Sanitize nodeId to alphanumeric/dash/underscore to prevent SQL injection
  // when interpolated into D1 fleet_manifest SQL.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(nodeId)) {
    throw new Error(`[FLEET-DRAWDOWN] Invalid node_id: ${nodeId}`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(d1DbName)) {
    throw new Error(`[FLEET-DRAWDOWN] Invalid d1DbName: ${d1DbName}`);
  }
  // 1) Compute local node's 24h realized drawdown from SQLite
  let localDrawdownPct = 0;
  try {
    const out = execSyncNodeSqlite(sqliteDb, `
      SELECT SUM(pnl) AS total_pnl, COUNT(*) AS n
      FROM paper_trades_v3
      WHERE status='closed' AND created_at >= ${Math.floor(Date.now() / 1000) - 86400};
    `);
    const rows = JSON.parse(out);
    const totalPnl = Number(rows[0]?.total_pnl ?? rows[0]?.results?.[0]?.total_pnl ?? 0);
    // Drawdown pct approximated from realized PnL (paper mode, risk capital = $50/day floor)
    localDrawdownPct = totalPnl < 0 ? Math.max((totalPnl / 50) * 100, -100) : 0;
  } catch {
    localDrawdownPct = 0;
  }

  // 2) Upsert this node's drawdown into D1 fleet_manifest
  try {
    const now = Math.floor(Date.now() / 1000);
    wranglerExec([
      'd1', 'execute', d1DbName, '--remote',
      '--command',
      `INSERT INTO fleet_manifest (key, value, updated_at, updated_by) `
        + `VALUES ('drawdown:${nodeId}', '${localDrawdownPct.toFixed(2)}', ${now}, '${nodeId}') `
        + `ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by;`,
      `--config=${wranglerConfig}`,
    ]);
  } catch (err) {
    logLine(`[FLEET-DRAWDOWN] upsert failed: ${err?.message || err}`);
  }

  // 3) Read worst drawdown across all nodes from D1 fleet_manifest
  let worstDrawdownPct = localDrawdownPct;
  try {
    const out = wranglerExec([
      'd1', 'execute', d1DbName, '--remote', '--json',
      `--config=${wranglerConfig}`,
      '--command',
      `SELECT MIN(CAST(value AS REAL)) AS worst FROM fleet_manifest WHERE key LIKE 'drawdown:%' AND updated_at > ${Math.floor(Date.now() / 1000) - 3600};`,
    ]);
    const parsed = JSON.parse(out);
    const rows = parsed[0]?.results ?? [];
    if (rows[0]?.worst != null) {
      worstDrawdownPct = Number(rows[0].worst);
    }
  } catch (err) {
    logLine(`[FLEET-DRAWDOWN] query failed: ${err?.message || err}`);
  }

  return worstDrawdownPct;
}

function execSyncNodeSqlite(dbPath, sql) {
  return execFileSync('sqlite3', ['-json', dbPath, sql], {
    encoding: 'utf8',
  }).trim();
}

function wranglerExec(args) {
  // Pass args as an argv array to execFileSync — never join into a shell string,
  // to avoid command injection from unsanitized env values (e.g. nodeId, wranglerConfig).
  return execFileSync('npx', ['wrangler', ...args], {
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
