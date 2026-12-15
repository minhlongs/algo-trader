/**
 * ed25519-license-runtime.mjs — Zero-dep ESM Ed25519 License Verifier for `qk`, `poly-quant-daemon`, and HUD.
 *
 * Strict parity with `src/core/license/ed25519-license.ts`:
 *   - Canonical base64url + exact 64-byte Ed25519 signature check
 *   - `Object.hasOwn(keyMap, kid)` + `keyObj.asymmetricKeyType === 'ed25519'`
 *   - Signature verified BEFORE claims schema validation
 *   - Fail-closed machine binding + process-lifetime memoized `computeMachineHash()`
 *   - Zero backdoors, never prints raw license tokens or private keys
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const KEY_PREFIX = 'qk_live_';
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ED25519_SIG_BYTES = 64;

export const QUANTKIT_PUBLIC_KEYS = Object.freeze({
  '2026-q4': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEATLoyStsnSPig8CdcSGjtnuikeoLxg2eT0jwneBL71K0=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
  '2026-q4-web': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAKUTpEkguYE38a9bYQLi+ZmiUPguXxq0jpEVRhr9KDv0=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
});

const VALID_TIERS = new Set(['founder', 'solo', 'pro', 'desk']);
let cachedMachineHash = null;

export function defaultQuantKitHome(env = process.env) {
  return path.resolve(env.QUANTKIT_HOME || path.join(os.homedir(), '.local', 'share', 'quantkit'));
}

export function defaultLicensePath(env = process.env) {
  return path.resolve(env.QUANTKIT_LICENSE_FILE || path.join(defaultQuantKitHome(env), 'license.key'));
}

export function computeMachineHash() {
  if (cachedMachineHash) return cachedMachineHash;
  let hwId = '';
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 2000,
      });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (m?.[1]) hwId = m[1].trim();
    } catch { /* fallback below */ }
  }
  if (!hwId) {
    hwId = `${os.hostname()}:${process.platform}:${process.arch}`;
  }
  cachedMachineHash = crypto.createHash('sha256').update(`quantkit-machine-v1:${hwId}`, 'utf8').digest('hex').slice(0, 32);
  return cachedMachineHash;
}

function fail(status, exitCode, reason, claims = null) {
  return {
    status,
    allowEntries: false,
    closeOnly: true,
    exitCode,
    reason,
    claims,
    graceDaysLeft: status === 'revoked' || status === 'expired' ? 0 : null,
  };
}

function isValidClaims(c) {
  return Boolean(
    c && typeof c === 'object' &&
    c.v === 1 &&
    typeof c.kid === 'string' && c.kid.length > 0 &&
    typeof c.jti === 'string' && c.jti.length > 0 &&
    typeof c.sub === 'string' && c.sub.length > 0 &&
    typeof c.tier === 'string' && VALID_TIERS.has(c.tier) &&
    Array.isArray(c.kits) && c.kits.every((k) => typeof k === 'string' && k.length > 0) &&
    typeof c.seats === 'number' && Number.isInteger(c.seats) && c.seats >= 1 &&
    (c.machineHash === null || (typeof c.machineHash === 'string' && c.machineHash.length >= 16)) &&
    typeof c.iat === 'number' && Number.isFinite(c.iat) && c.iat > 0 &&
    typeof c.exp === 'number' && Number.isFinite(c.exp) && c.exp >= c.iat &&
    typeof c.graceDays === 'number' && Number.isFinite(c.graceDays) && c.graceDays >= 0 && c.graceDays <= 30,
  );
}

export function signQuantKitLicense(claims, privateKeyPem) {
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sigBuf = crypto.sign(null, Buffer.from(payloadB64, 'utf8'), privateKeyPem);
  return `${KEY_PREFIX}${payloadB64}.${sigBuf.toString('base64url')}`;
}

export function verifyQuantKitLicense(token, opts = {}) {
  const trimmed = String(token || '').trim();
  if (!trimmed.startsWith(KEY_PREFIX)) return fail('invalid_format', 7, 'missing qk_live_ prefix');
  const parts = trimmed.slice(KEY_PREFIX.length).split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return fail('invalid_format', 7, 'malformed token structure');
  const [payloadB64, sigB64] = parts;
  if (!BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) {
    return fail('invalid_format', 7, 'non-canonical base64url encoding');
  }

  const payloadBuf = Buffer.from(payloadB64, 'base64url');
  const sigBuf = Buffer.from(sigB64, 'base64url');
  if (
    payloadBuf.toString('base64url') !== payloadB64 ||
    sigBuf.length !== ED25519_SIG_BYTES ||
    sigBuf.toString('base64url') !== sigB64
  ) {
    return fail('invalid_format', 7, 'non-canonical payload or signature length');
  }

  let parsed;
  try {
    parsed = JSON.parse(payloadBuf.toString('utf8'));
  } catch {
    return fail('invalid_format', 7, 'unparseable payload');
  }

  const rawKid = parsed && typeof parsed === 'object' ? parsed.kid : null;
  if (typeof rawKid !== 'string' || rawKid.length === 0 || rawKid.length > 64) {
    return fail('invalid_format', 7, 'missing signing kid');
  }

  const keyMap = opts.publicKeysByKid || QUANTKIT_PUBLIC_KEYS;
  if (!Object.hasOwn(keyMap, rawKid)) {
    return fail('unknown_kid', 7, 'unknown signing kid');
  }

  let sigValid = false;
  try {
    const keyObj = crypto.createPublicKey(keyMap[rawKid]);
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      return fail('invalid_signature', 7, 'signing key is not Ed25519');
    }
    sigValid = crypto.verify(null, Buffer.from(payloadB64, 'utf8'), keyObj, sigBuf);
  } catch {
    sigValid = false;
  }
  if (!sigValid) return fail('invalid_signature', 7, 'Ed25519 signature verification failed');

  if (!isValidClaims(parsed)) return fail('invalid_format', 7, 'invalid claims schema');

  if (opts.revokedJtis?.has(parsed.jti)) {
    return fail('revoked', 4, `license jti=${parsed.jti} revoked`, parsed);
  }
  if (parsed.machineHash && (!opts.machineHash || parsed.machineHash !== opts.machineHash)) {
    return fail('machine_mismatch', 7, 'license bound to a different machine', parsed);
  }
  if (opts.requiredKit) {
    const req = String(opts.requiredKit).trim().toLowerCase();
    if (!parsed.kits.some((k) => k.trim().toLowerCase() === req)) {
      return fail('missing_entitlement', 7, `license does not include kit=${req}`, parsed);
    }
  }

  const nowSec = typeof opts.nowSec === 'number' && Number.isFinite(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000);
  if (nowSec <= parsed.exp) {
    return { status: 'active', allowEntries: true, closeOnly: false, exitCode: 0, reason: 'ok', claims: parsed, graceDaysLeft: null };
  }
  const graceEnd = parsed.exp + Math.trunc(parsed.graceDays) * 86_400;
  if (nowSec <= graceEnd) {
    const daysLeft = Math.max(1, Math.ceil((graceEnd - nowSec) / 86_400));
    return { status: 'grace', allowEntries: true, closeOnly: false, exitCode: 0, reason: `offline grace (${daysLeft}d left)`, claims: parsed, graceDaysLeft: daysLeft };
  }
  return fail('expired', 4, 'expired past grace window (close-only)', parsed);
}

function loadCachedRevokedJtis(licensePath) {
  try {
    const revPath = path.join(path.dirname(licensePath), 'revoked-jtis.json');
    if (!fs.existsSync(revPath)) return undefined;
    const arr = JSON.parse(fs.readFileSync(revPath, 'utf8'));
    if (Array.isArray(arr) && arr.length > 0) return new Set(arr.filter((x) => typeof x === 'string'));
  } catch { /* ignore */ }
  return undefined;
}

export function readAndVerifyLocalLicense({ licensePath = defaultLicensePath(), requiredKit, machineHash = computeMachineHash(), publicKeysByKid, revokedJtis, nowSec } = {}) {
  try {
    if (!licensePath || !fs.existsSync(licensePath)) {
      return fail('missing', 7, `license file not found at ${licensePath}`);
    }
    const token = fs.readFileSync(licensePath, 'utf8').trim();
    const effectiveRevoked = revokedJtis ?? loadCachedRevokedJtis(licensePath);
    return verifyQuantKitLicense(token, { requiredKit, machineHash, publicKeysByKid, revokedJtis: effectiveRevoked, nowSec });
  } catch (err) {
    return fail('invalid_format', 7, err instanceof Error ? err.message : String(err));
  }
}

export function activateLicenseKey(rawToken, { licensePath = defaultLicensePath(), machineHash = computeMachineHash(), publicKeysByKid, nowSec } = {}) {
  const res = verifyQuantKitLicense(rawToken, { machineHash, publicKeysByKid, nowSec });
  if (!res.allowEntries) {
    return { saved: false, verification: res };
  }
  fs.mkdirSync(path.dirname(licensePath), { recursive: true, mode: 0o700 });
  const tmp = `${licensePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${String(rawToken).trim()}\n`, { mode: 0o600 });
  fs.renameSync(tmp, licensePath);
  return { saved: true, licensePath, verification: res };
}
