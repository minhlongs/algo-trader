#!/usr/bin/env node
/**
 * qk.mjs — QuantKit Unified Multi-Kit CLI Dispatcher (AgentKit-inspired, Zero Backdoor).
 *
 * Commands:
 *   qk auth activate <key-or-file> [--json]   Verify & save Ed25519 license key (0600)
 *   qk auth status [--kit <id>] [--json]      Show verified license status & entitlements
 *   qk auth machine-id [--json]               Print exact 32-char hardware machineHash for issuer signing
 *   qk kit list [--json]                      List installed sub-kits & entitlement status
 *   qk kit validate [--json]                  Validate sub-kit manifest schemas
 *   qk poly <daemon|hud|...> [args...]        Dispatch to PolyKit (enforces `polykit` key)
 *   qk cashclaw <subcmd> [args...]            Dispatch to CashClawKit (enforces `cashclawkit` key)
 *   qk hyperforest <subcmd> [args...]         Dispatch to HyperForestKit (enforces `hyperforestkit` key)
 *   qk doctor [--json]                        Check license gate, :8090 Metal, :8091 QoS GW
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  activateLicenseKey,
  computeMachineHash,
  defaultLicensePath,
  readAndVerifyLocalLicense,
} from './ed25519-license-runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KITS_DIR = path.join(__dirname, 'kits');

export function loadKitManifests(kitsDir = KITS_DIR) {
  if (!fs.existsSync(kitsDir)) return [];
  const files = fs.readdirSync(kitsDir).filter((f) => f.endsWith('.kit.json')).sort();
  return files.map((file) => {
    const full = path.join(kitsDir, file);
    const data = JSON.parse(fs.readFileSync(full, 'utf8'));
    return { file, full, data };
  });
}

export function validateKitManifest(manifest) {
  const errs = [];
  if (!manifest || typeof manifest !== 'object') return ['manifest must be a JSON object'];
  for (const key of ['id', 'displayName', 'version', 'requiredEntitlement', 'requiredTier']) {
    if (typeof manifest[key] !== 'string' || !manifest[key].trim()) errs.push(`missing string field: ${key}`);
  }
  if (!manifest.localPlane || typeof manifest.localPlane !== 'object') {
    errs.push('missing localPlane object');
  }
  if (!manifest.entrypoints || typeof manifest.entrypoints !== 'object') {
    errs.push('missing entrypoints object');
  }
  return errs;
}

export function resolveHyperforestCli(manifest, env = process.env) {
  const envCli = env.HYPERFOREST_CLI_PATH?.trim();
  if (envCli) return path.resolve(envCli);
  const candidates = [];
  const manifestCli = manifest?.entrypoints?.cli;
  if (typeof manifestCli === 'string' && manifestCli.trim()) {
    candidates.push(path.isAbsolute(manifestCli) ? manifestCli : path.resolve(REPO_ROOT, manifestCli));
  }
  candidates.push(
    path.resolve(REPO_ROOT, '..', 'hyperforest_ai_fund', 'scripts', 'hyperforest-metal', 'hyperforest-metal.mjs'),
    path.resolve(REPO_ROOT, '..', '..', '..', '..', 'hyperforest_ai_fund', 'scripts', 'hyperforest-metal', 'hyperforest-metal.mjs'),
  );
  const unique = [...new Set(candidates)];
  return unique.find((p) => fs.existsSync(p)) || unique[0];
}

function outResult(payload, asJson, lines) {
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const l of lines) console.log(l);
  }
}

export async function runQkCli(argv = process.argv.slice(2), env = process.env) {
  const asJson = argv.includes('--json');
  const args = argv.filter((a) => a !== '--json');
  const [group, sub, ...rest] = args;
  const licensePath = defaultLicensePath(env);
  const machineHash = computeMachineHash();

  if (group === 'auth' && sub === 'activate') {
    const input = rest[0] || '';
    if (!input) {
      outResult({ ok: false, reason: 'usage: qk auth activate <qk_live_... | path>' }, asJson, [
        'Usage: qk auth activate <qk_live_... | /path/to/keyfile>',
      ]);
      return 7;
    }
    const rawToken = fs.existsSync(input) ? fs.readFileSync(input, 'utf8').trim() : input.trim();
    const res = activateLicenseKey(rawToken, { licensePath, machineHash });
    const v = res.verification;
    outResult(
      { ok: res.saved, status: v.status, tier: v.claims?.tier ?? null, kits: v.claims?.kits ?? [], exp: v.claims?.exp ?? null, reason: v.reason },
      asJson,
      res.saved
        ? [`[qk] License activated: tier=${v.claims?.tier} status=${v.status} kits=${(v.claims?.kits || []).join(',')}`]
        : [`[qk] Activation rejected (${v.status}): ${v.reason}`],
    );
    return res.saved ? 0 : v.exitCode;
  }

  if (group === 'auth' && sub === 'machine-id') {
    outResult(
      { machineHash, length: machineHash.length },
      asJson,
      [machineHash],
    );
    return 0;
  }

  if (group === 'auth' && sub === 'status') {
    const kitIdx = rest.indexOf('--kit');
    const requiredKit = kitIdx >= 0 ? rest[kitIdx + 1] : undefined;
    const v = readAndVerifyLocalLicense({ licensePath, requiredKit, machineHash });
    const summary = {
      status: v.status,
      allowEntries: v.allowEntries,
      closeOnly: v.closeOnly,
      tier: v.claims?.tier ?? null,
      sub: v.claims?.sub ?? null,
      kits: v.claims?.kits ?? [],
      expIso: v.claims ? new Date(v.claims.exp * 1000).toISOString() : null,
      graceDaysLeft: v.graceDaysLeft,
      machineHashPrefix: machineHash.slice(0, 8),
      reason: v.reason,
    };
    outResult(summary, asJson, [
      `[qk] status=${summary.status} tier=${summary.tier ?? 'none'} allowEntries=${summary.allowEntries} closeOnly=${summary.closeOnly}`,
      `[qk] kits=${summary.kits.join(',') || 'none'} exp=${summary.expIso ?? 'n/a'} machine=${summary.machineHashPrefix}...`,
    ]);
    return v.exitCode;
  }

  if (group === 'kit' && (sub === 'list' || sub === 'validate')) {
    const lic = readAndVerifyLocalLicense({ licensePath, machineHash });
    const kits = loadKitManifests();
    const rows = kits.map(({ file, data }) => {
      const errors = validateKitManifest(data);
      const reqEnt = String(data.requiredEntitlement || '').trim().toLowerCase();
      const entitled = Boolean(
        lic.allowEntries && lic.claims?.kits?.some((k) => String(k).trim().toLowerCase() === reqEnt),
      );
      return { id: data.id, version: data.version, file, entitled, valid: errors.length === 0, errors };
    });
    const allValid = rows.every((r) => r.valid);
    outResult(
      { ok: allValid, licenseStatus: lic.status, kits: rows },
      asJson,
      rows.map((r) => `- ${r.id}@${r.version} | schema=${r.valid ? 'OK' : 'ERR'} | entitled=${r.entitled ? 'YES' : 'NO'}`),
    );
    return allValid ? 0 : 7;
  }

  if (group === 'poly') {
    const lic = readAndVerifyLocalLicense({ licensePath, requiredKit: 'polykit', machineHash });
    const isReadOnlyOrStop =
      sub === 'hud' ||
      sub === 'status' ||
      sub === 'doctor' ||
      sub === 'stop' ||
      (sub === 'daemon' && (rest[0] === 'status' || rest[0] === 'stop'));
    if (!isReadOnlyOrStop && !lic.allowEntries) {
      outResult(
        { ok: false, status: lic.status, closeOnly: lic.closeOnly, reason: lic.reason },
        asJson,
        [`[qk] PolyKit command blocked (${lic.status}): ${lic.reason}. Run \`qk auth activate <key>\`.`],
      );
      return lic.exitCode;
    }
    const polyCli = path.join(REPO_ROOT, 'scripts', 'polykit-metal', 'polykit-metal.mjs');
    const child = spawnSync(process.execPath, [polyCli, ...(sub ? [sub] : []), ...rest], { stdio: 'inherit', env });
    return child.status ?? 1;
  }

  if (group === 'cashclaw') {
    const lic = readAndVerifyLocalLicense({ licensePath, requiredKit: 'cashclawkit', machineHash });
    const READ_ONLY_LEDGER_SUBS = new Set([
      'list',
      'stats',
      'scorecard',
      'multi-asset-scorecard',
      'strategies',
      'fair-values',
      'posture',
    ]);
    const isReadOnlyOrStop =
      sub === 'status' ||
      sub === 'doctor' ||
      sub === 'stop' ||
      (sub === 'paper-ledger' && READ_ONLY_LEDGER_SUBS.has(rest[0]));
    if (!isReadOnlyOrStop && !lic.allowEntries) {
      outResult(
        { ok: false, status: lic.status, closeOnly: lic.closeOnly, reason: lic.reason },
        asJson,
        [`[qk] CashClawKit command blocked (${lic.status}): ${lic.reason}. Run \`qk auth activate <key>\`.`],
      );
      return lic.exitCode;
    }
    const cliPath = path.join(REPO_ROOT, 'dist', 'desk', 'cli', 'cashclaw-cli.js');
    if (!fs.existsSync(cliPath)) {
      outResult(
        { ok: false, reason: `CashClaw CLI not built at ${cliPath}; run pnpm run build:fast` },
        asJson,
        [`[qk] CashClaw CLI not found at ${cliPath}. Run \`pnpm run build:fast\` first.`],
      );
      return 1;
    }
    const child = spawnSync(process.execPath, [cliPath, ...(sub ? [sub] : []), ...rest], { stdio: 'inherit', env });
    return child.status ?? 1;
  }

  if (group === 'hyperforest') {
    const lic = readAndVerifyLocalLicense({ licensePath, requiredKit: 'hyperforestkit', machineHash });
    const isReadOnlyOrStop =
      sub === 'status' ||
      sub === 'doctor' ||
      sub === 'hud' ||
      sub === 'stop' ||
      sub === 'kill' ||
      sub === 'promote-check' ||
      (sub === 'gate' && rest[0] === 'status');
    if (!isReadOnlyOrStop && !lic.allowEntries) {
      outResult(
        { ok: false, status: lic.status, closeOnly: lic.closeOnly, reason: lic.reason },
        asJson,
        [`[qk] HyperForestKit command blocked (${lic.status}): ${lic.reason}. Run \`qk auth activate <key>\`.`],
      );
      return lic.exitCode;
    }
    const manifest = loadKitManifests().find((k) => k.data?.id === 'hyperforestkit')?.data;
    const hfCli = resolveHyperforestCli(manifest, env);
    if (!fs.existsSync(hfCli)) {
      outResult(
        { ok: false, reason: `HyperForestKit CLI not found at ${hfCli}` },
        asJson,
        [`[qk] HyperForestKit CLI not found at ${hfCli}.`],
      );
      return 1;
    }
    const forwardArgs = [...(sub ? [sub] : []), ...rest, ...(asJson ? ['--json'] : [])];
    const child = spawnSync(process.execPath, [hfCli, ...forwardArgs], { stdio: 'inherit', env });
    return child.status ?? 1;
  }

  if (group === 'doctor') {
    const lic = readAndVerifyLocalLicense({ licensePath, machineHash });
    const kits = loadKitManifests();
    const manifestsOk = kits.every(({ data }) => validateKitManifest(data).length === 0);
    const [metalOk, gwOk] = await Promise.all([
      fetch('http://127.0.0.1:8090/health', { signal: AbortSignal.timeout(800) }).then((r) => r.ok).catch(() => false),
      fetch('http://127.0.0.1:8091/gateway/health', { signal: AbortSignal.timeout(800) }).then((r) => r.ok).catch(() => false),
    ]);
    const report = {
      ok: lic.allowEntries && manifestsOk && metalOk && gwOk,
      license: { status: lic.status, tier: lic.claims?.tier ?? null, allowEntries: lic.allowEntries, closeOnly: lic.closeOnly },
      manifestsOk,
      metal8090: metalOk,
      qosGateway8091: gwOk,
    };
    outResult(report, asJson, [
      `[qk doctor] license=${lic.status} (tier=${lic.claims?.tier ?? 'none'}) | manifests=${manifestsOk ? 'OK' : 'ERR'} | :8090=${metalOk ? 'UP' : 'DOWN'} | :8091=${gwOk ? 'UP' : 'DOWN'}`,
    ]);
    return report.ok ? 0 : lic.allowEntries ? 1 : lic.exitCode;
  }

  outResult({ usage: 'qk <auth activate|auth status|auth machine-id|kit list|kit validate|poly|cashclaw|hyperforest|doctor> [--json]' }, asJson, [
    'QuantKit CLI (qk) — Multi-Kit Solo High Quant Platform',
    '  qk auth activate <key-or-file> [--json]',
    '  qk auth status [--kit <id>] [--json]',
    '  qk auth machine-id [--json]',
    '  qk kit list | validate [--json]',
    '  qk poly daemon <start|stop|status> | hud [--once]',
    '  qk cashclaw <subcmd> [args...]',
    '  qk hyperforest <status|doctor|hud|start|stop|...> [args...]',
    '  qk doctor [--json]',
  ]);
  return 0;
}

function isMainEntry(argv1, selfFile) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(selfFile);
  } catch {
    return path.resolve(argv1) === path.resolve(selfFile);
  }
}

if (isMainEntry(process.argv[1], __filename)) {
  runQkCli().then((code) => process.exit(code));
}
