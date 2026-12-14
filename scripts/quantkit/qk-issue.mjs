#!/usr/bin/env node
/**
 * qk-issue.mjs — Offline Ed25519 License Issuer CLI (RUN ONLY ON PRIMARY ISSUER NODE).
 *
 * Security invariants:
 *   - Never copies or prints private key material.
 *   - Refuses to sign if `issuer-private.pem` has group/world permissions (`mode & 0o077 !== 0`).
 *   - Verifies the key is strictly `ed25519` and self-verifies the issued token before writing.
 *   - Requires an explicit 32-char hex `--machine-hash` unless `--floating` is explicitly passed.
 *   - Writes atomic `0600` output when `--out <path>` is given.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultQuantKitHome,
  signQuantKitLicense,
  verifyQuantKitLicense,
} from './ed25519-license-runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const VALID_TIERS = new Set(['founder', 'solo', 'pro', 'desk']);
const MACHINE_HASH_RE = /^[0-9a-f]{32}$/;

function parseArgs(argv) {
  const opts = {
    machineHash: null,
    floating: false,
    sub: '',
    tier: 'solo',
    kits: ['polykit'],
    days: 365,
    graceDays: 7,
    seats: 1,
    kid: '2026-q4',
    keyFile: '',
    out: '',
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--floating') { opts.floating = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for flag ${a}`);
    }
    switch (a) {
      case '--machine-hash': opts.machineHash = next.trim().toLowerCase(); i += 1; break;
      case '--sub': opts.sub = next.trim(); i += 1; break;
      case '--tier': opts.tier = next.trim().toLowerCase(); i += 1; break;
      case '--kits': opts.kits = next.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean); i += 1; break;
      case '--days': opts.days = Number(next); i += 1; break;
      case '--grace-days': opts.graceDays = Number(next); i += 1; break;
      case '--seats': opts.seats = Number(next); i += 1; break;
      case '--kid': opts.kid = next.trim(); i += 1; break;
      case '--key-file': opts.keyFile = path.resolve(next); i += 1; break;
      case '--out': opts.out = path.resolve(next); i += 1; break;
      default: throw new Error(`Unknown flag: ${a}`);
    }
  }
  return opts;
}

export function issueQuantKitLicense(opts, env = process.env) {
  const keyFile = opts.keyFile || path.join(defaultQuantKitHome(env), 'issuer-private.pem');
  if (!fs.existsSync(keyFile)) {
    throw new Error(`Issuer private key not found at ${keyFile}`);
  }
  if (process.platform !== 'win32') {
    const mode = fs.statSync(keyFile).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(`Refusing to sign: ${keyFile} has insecure permissions 0${mode.toString(8)} (require 0600)`);
    }
  }

  if (!opts.sub) throw new Error('Required: --sub <subscriber-label>');
  if (!VALID_TIERS.has(opts.tier)) throw new Error(`Invalid --tier: ${opts.tier} (expected founder|solo|pro|desk)`);
  if (!Array.isArray(opts.kits) || opts.kits.length === 0) throw new Error('Required: --kits <csv>');
  if (!Number.isInteger(opts.days) || opts.days < 1 || opts.days > 3650) {
    throw new Error('Invalid --days (expected integer 1..3650)');
  }
  if (!Number.isInteger(opts.graceDays) || opts.graceDays < 0 || opts.graceDays > 30) {
    throw new Error('Invalid --grace-days (expected integer 0..30)');
  }
  if (!Number.isInteger(opts.seats) || opts.seats < 1 || opts.seats > 100) {
    throw new Error('Invalid --seats (expected integer 1..100)');
  }
  if (!opts.kid || opts.kid.length > 64) throw new Error('Invalid --kid');

  let machineHash = null;
  if (opts.floating) {
    if (opts.machineHash) throw new Error('Cannot combine --floating with --machine-hash');
    machineHash = null;
  } else {
    if (!opts.machineHash || !MACHINE_HASH_RE.test(opts.machineHash)) {
      throw new Error('Required: --machine-hash <32-char lowercase hex> (run `qk auth machine-id` on target node, or pass --floating)');
    }
    machineHash = opts.machineHash;
  }

  const privPem = fs.readFileSync(keyFile, 'utf8');
  const privKeyObj = crypto.createPrivateKey(privPem);
  if (privKeyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Issuer key is ${privKeyObj.asymmetricKeyType || 'unknown'}, expected ed25519`);
  }
  const pubPem = crypto.createPublicKey(privKeyObj).export({ type: 'spki', format: 'pem' }).toString();

  const nowSec = typeof opts.nowSec === 'number' && Number.isFinite(opts.nowSec)
    ? Math.trunc(opts.nowSec)
    : Math.floor(Date.now() / 1000);
  const claims = {
    v: 1,
    kid: opts.kid,
    jti: `qk_${opts.tier}_${crypto.randomBytes(6).toString('hex')}`,
    sub: opts.sub,
    tier: opts.tier,
    kits: [...new Set(opts.kits)],
    seats: opts.seats,
    machineHash,
    iat: nowSec,
    exp: nowSec + opts.days * 86_400,
    graceDays: opts.graceDays,
  };

  const token = signQuantKitLicense(claims, privPem);
  const selfCheck = verifyQuantKitLicense(token, {
    machineHash,
    publicKeysByKid: { [opts.kid]: pubPem },
    nowSec,
  });
  if (!selfCheck.allowEntries) {
    throw new Error(`Issued token failed self-verification: ${selfCheck.status} (${selfCheck.reason})`);
  }

  if (opts.out) {
    fs.mkdirSync(path.dirname(opts.out), { recursive: true, mode: 0o700 });
    const tmp = `${opts.out}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, opts.out);
  }

  return {
    token,
    claims,
    outPath: opts.out || null,
    expIso: new Date(claims.exp * 1000).toISOString(),
  };
}

export function runQkIssueCli(argv = process.argv.slice(2), env = process.env) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      console.log([
        'QuantKit Offline Ed25519 Issuer CLI (run ONLY on primary Issuer node)',
        'Usage:',
        '  node scripts/quantkit/qk-issue.mjs --machine-hash <32hex> --sub <label> --tier <founder|solo|pro|desk> --kits polykit,cashclawkit --days 365 [--out /tmp/node2.license.key] [--json]',
      ].join('\n'));
      return 0;
    }
    const res = issueQuantKitLicense(opts, env);
    if (opts.out) {
      const summary = {
        ok: true,
        jti: res.claims.jti,
        sub: res.claims.sub,
        tier: res.claims.tier,
        kits: res.claims.kits,
        machineHashPrefix: res.claims.machineHash ? res.claims.machineHash.slice(0, 8) : 'floating',
        expIso: res.expIso,
        outPath: res.outPath,
      };
      console.log(opts.json ? JSON.stringify(summary, null, 2) : `[qk-issue] Signed jti=${summary.jti} sub=${summary.sub} tier=${summary.tier} exp=${summary.expIso} -> ${summary.outPath} (0600)`);
    } else {
      console.log(opts.json ? JSON.stringify({ ok: true, token: res.token, claims: res.claims, expIso: res.expIso }, null, 2) : res.token);
    }
    return 0;
  } catch (err) {
    console.error(`[qk-issue] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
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
  process.exit(runQkIssueCli());
}
