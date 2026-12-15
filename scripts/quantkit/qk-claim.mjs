/**
 * qk-claim.mjs — 1-Command RaaS Claim Code Activation & Addon Kit Installer (<= 180 LOC).
 *
 * Exchanges a short-lived Web Portal Claim Code (`QK-XXXX-XXXX-XXXX`) for a machine-bound
 * Ed25519 license (`kid: 2026-q4-web`) and per-node Fleet ingest token over HTTPS POST.
 * Never prints raw license tokens or ingest tokens to stdout/stderr.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  activateLicenseKey,
  computeMachineHash,
  defaultLicensePath,
} from './ed25519-license-runtime.mjs';
import { joinFleetAgent } from './qk-fleet-agent.mjs';

export const DEFAULT_PORTAL_API_URL = 'https://quantkit-fleet.minhlong-rice.workers.dev';

export async function claimLicenseCode({
  code,
  apiUrl = DEFAULT_PORTAL_API_URL,
  nodeId,
  env = process.env,
  fetchImpl = globalThis.fetch,
  licensePath = defaultLicensePath(env),
  machineHash = computeMachineHash(),
  activateFn = activateLicenseKey,
  installLaunchd = true,
} = {}) {
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode) return { ok: false, reason: 'missing_claim_code' };

  const baseUrl = String(env.QUANTKIT_PORTAL_URL || apiUrl || DEFAULT_PORTAL_API_URL).trim().replace(/\/+$/, '');
  let parsed;
  try { parsed = new URL(baseUrl); } catch { return { ok: false, reason: 'invalid_portal_url' }; }
  if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    return { ok: false, reason: 'https_required' };
  }

  const ramGb = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
  const res = await fetchImpl(`${baseUrl}/v1/license/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      claimCode: cleanCode,
      machineHash,
      nodeId: nodeId || undefined,
      os: `${process.platform}-${process.arch}`,
      ramGb,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok || typeof data.licenseToken !== 'string') {
    return { ok: false, status: res.status, reason: String(data?.error || 'claim_failed') };
  }

  const act = activateFn(data.licenseToken, { licensePath, machineHash });
  if (!act?.saved) {
    return { ok: false, reason: `license_verify_failed:${act?.verification?.reason || 'invalid'}` };
  }

  let fleet = null;
  if (data.fleet?.apiUrl && data.fleet?.ingestToken) {
    fleet = joinFleetAgent({
      url: data.fleet.apiUrl,
      token: data.fleet.ingestToken,
      nodeId: data.fleet.nodeId || nodeId,
      env,
      installLaunchd,
    });
  }

  return {
    ok: true,
    jti: data.jti || act.verification?.claims?.jti || null,
    tier: data.tier || act.verification?.claims?.tier || 'pro',
    kits: Array.isArray(data.kits) ? data.kits : (act.verification?.claims?.kits || []),
    nodeId: fleet?.nodeId || data.fleet?.nodeId || null,
    apiUrl: baseUrl,
    licensePath,
    fleetJoined: Boolean(fleet?.ok),
  };
}

export function installAddonKit({
  kitId,
  repoRoot,
  env = process.env,
  runCmdFn = (cmd, args) => spawnSync(cmd, args, { stdio: 'inherit' }).status === 0,
} = {}) {
  const id = String(kitId || '').trim().toLowerCase();
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');

  if (id === 'cashclaw' || id === 'cashclawkit') {
    const bundledCli = path.join(repoRoot, 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs');
    const ccStateDir = path.join(home, '.local', 'share', 'cashclaw-metal', 'state');
    fs.mkdirSync(ccStateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(ccStateDir, 'paper-only.lock'),
      `${JSON.stringify({ mode: 'PAPER_ONLY', realCapitalUsd: 0, configuredAt: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o600 },
    );
    return {
      ok: fs.existsSync(bundledCli),
      kit: 'cashclawkit',
      mode: 'PAPER_ONLY',
      cliPath: bundledCli,
      reason: fs.existsSync(bundledCli) ? 'bundled_ready' : 'cli_not_bundled',
    };
  }

  if (id === 'hyperforest' || id === 'hyperforestkit') {
    const hfDir = path.join(stateDir, 'kits', 'hyperforest');
    fs.mkdirSync(hfDir, { recursive: true, mode: 0o700 });
    const hasUv = spawnSync('sh', ['-c', 'command -v uv >/dev/null 2>&1'], { stdio: 'ignore' }).status === 0;
    if (!hasUv) {
      runCmdFn('sh', ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh']);
    }
    const repoUrl = String(env.HYPERFOREST_REPO_URL || '').trim();
    if (repoUrl && /^https:\/\/[^\s]+$/i.test(repoUrl) && !fs.existsSync(path.join(hfDir, 'start_hyperforest.py'))) {
      runCmdFn('git', ['clone', '--depth', '1', repoUrl, hfDir]);
    }
    const venvDir = path.join(hfDir, '.venv');
    if (fs.existsSync(path.join(hfDir, 'pyproject.toml')) || fs.existsSync(path.join(hfDir, 'requirements.txt'))) {
      runCmdFn('uv', ['venv', venvDir]);
      if (fs.existsSync(path.join(hfDir, 'requirements.txt'))) {
        runCmdFn('uv', ['pip', 'install', '--python', path.join(venvDir, 'bin', 'python'), '-r', path.join(hfDir, 'requirements.txt')]);
      }
    }
    const installed = fs.existsSync(path.join(hfDir, 'start_hyperforest.py'));
    return {
      ok: true,
      kit: 'hyperforestkit',
      kitDir: hfDir,
      installed,
      note: installed
        ? 'HyperForest isolated uv venv ready.'
        : 'HyperForest uv environment prepared. Set HYPERFOREST_REPO_URL=https://... and re-run `qk kit install hyperforest` to pull Python engine.',
    };
  }

  return { ok: false, reason: `unknown_kit:${id}` };
}
