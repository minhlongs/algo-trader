/**
 * ed25519-license.ts — Asymmetric Ed25519 Offline-Verifiable License Gate (Zero Backdoor).
 *
 * Key format: `qk_live_<base64url(payloadJson)>.<base64url(ed25519Sig)>`
 * Private signing key lives ONLY on the issuer server (Cloudflare Worker secret) / offline
 * founder issuer keystore — NEVER in the repo or client binaries.
 *
 * Cryptographic hardening:
 *   - Strict canonical base64url + exact 64-byte Ed25519 signature check (zero trailing garbage).
 *   - `Object.hasOwn(keyMap, kid)` + `keyObj.asymmetricKeyType === 'ed25519'` (no Ed448 / proto lookup).
 *   - Signature verified BEFORE full claims schema validation.
 *   - Fail-closed machine binding when `claims.machineHash` is set.
 *   - 7-day offline grace + soft fail-closed `close-only` mode (never crashes live daemon).
 */

import * as crypto from 'node:crypto';

export type QuantKitTier = 'founder' | 'solo' | 'pro' | 'desk';

export interface QuantKitLicenseClaims {
  readonly v: 1;
  readonly kid: string;
  readonly jti: string;
  readonly sub: string;
  readonly tier: QuantKitTier;
  readonly kits: readonly string[];
  readonly seats: number;
  readonly machineHash: string | null;
  readonly iat: number;
  readonly exp: number;
  readonly graceDays: number;
}

export type LicenseStatus =
  | 'active'
  | 'grace'
  | 'expired'
  | 'revoked'
  | 'missing_entitlement'
  | 'machine_mismatch'
  | 'invalid_format'
  | 'unknown_kid'
  | 'invalid_signature';

export interface LicenseVerificationResult {
  readonly status: LicenseStatus;
  readonly allowEntries: boolean;
  readonly closeOnly: boolean;
  readonly exitCode: 0 | 4 | 7;
  readonly reason: string;
  readonly claims: QuantKitLicenseClaims | null;
  readonly graceDaysLeft: number | null;
}

export interface VerifyLicenseOptions {
  readonly requiredKit?: string;
  readonly machineHash?: string | null;
  readonly revokedJtis?: ReadonlySet<string>;
  readonly publicKeysByKid?: Readonly<Record<string, string>>;
  readonly nowSec?: number;
}

export const KEY_PREFIX = 'qk_live_';
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ED25519_SIG_BYTES = 64;

/** Embedded Ed25519 public keys keyed by `kid` for zero-downtime key rotation. */
export const DEFAULT_QUANTKIT_PUBLIC_KEYS: Readonly<Record<string, string>> = Object.freeze({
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

const VALID_TIERS = new Set<string>(['founder', 'solo', 'pro', 'desk']);

function fail(status: LicenseStatus, exitCode: 4 | 7, reason: string, claims: QuantKitLicenseClaims | null = null): LicenseVerificationResult {
  return { status, allowEntries: false, closeOnly: true, exitCode, reason, claims, graceDaysLeft: status === 'revoked' || status === 'expired' ? 0 : null };
}

function isValidClaims(raw: unknown): raw is QuantKitLicenseClaims {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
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
    typeof c.graceDays === 'number' && Number.isFinite(c.graceDays) && c.graceDays >= 0 && c.graceDays <= 30
  );
}

/** Signs a QuantKit license payload with an Ed25519 private key (issuer-side only). */
export function signQuantKitLicense(claims: QuantKitLicenseClaims, privateKeyPem: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sigBuf = crypto.sign(null, Buffer.from(payloadB64, 'utf8'), privateKeyPem);
  return `${KEY_PREFIX}${payloadB64}.${sigBuf.toString('base64url')}`;
}

/** Verifies an Ed25519 QuantKit license token offline with zero backdoors. */
export function verifyQuantKitLicense(
  token: string,
  opts: VerifyLicenseOptions = {},
): LicenseVerificationResult {
  const trimmed = String(token || '').trim();
  if (!trimmed.startsWith(KEY_PREFIX)) {
    return fail('invalid_format', 7, 'missing qk_live_ prefix');
  }
  const body = trimmed.slice(KEY_PREFIX.length);
  const parts = body.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return fail('invalid_format', 7, 'malformed token structure');
  }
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

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadBuf.toString('utf8'));
  } catch {
    return fail('invalid_format', 7, 'unparseable payload');
  }

  // Extract ONLY `kid` before signature verification so claims schema is never an unauthenticated oracle
  const rawKid = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).kid : null;
  if (typeof rawKid !== 'string' || rawKid.length === 0 || rawKid.length > 64) {
    return fail('invalid_format', 7, 'missing signing kid');
  }

  const keyMap = opts.publicKeysByKid ?? DEFAULT_QUANTKIT_PUBLIC_KEYS;
  if (!Object.hasOwn(keyMap, rawKid)) {
    return fail('unknown_kid', 7, 'unknown signing kid');
  }

  let sigValid = false;
  try {
    const keyObj = crypto.createPublicKey(keyMap[rawKid]!);
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      return fail('invalid_signature', 7, 'signing key is not Ed25519');
    }
    sigValid = crypto.verify(null, Buffer.from(payloadB64, 'utf8'), keyObj, sigBuf);
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    return fail('invalid_signature', 7, 'Ed25519 signature verification failed');
  }

  // Signature is cryptographically verified; now validate claims schema & policy
  if (!isValidClaims(parsed)) {
    return fail('invalid_format', 7, 'invalid claims schema');
  }

  if (opts.revokedJtis?.has(parsed.jti)) {
    return fail('revoked', 4, `license jti=${parsed.jti} revoked`, parsed);
  }

  if (parsed.machineHash && (!opts.machineHash || parsed.machineHash !== opts.machineHash)) {
    return fail('machine_mismatch', 7, 'license bound to a different machine', parsed);
  }

  if (opts.requiredKit) {
    const req = opts.requiredKit.trim().toLowerCase();
    const hasKit = parsed.kits.some((k) => k.trim().toLowerCase() === req);
    if (!hasKit) {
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
    return {
      status: 'grace',
      allowEntries: true,
      closeOnly: false,
      exitCode: 0,
      reason: `license expired; offline grace active (${daysLeft}d left)`,
      claims: parsed,
      graceDaysLeft: daysLeft,
    };
  }

  return fail('expired', 4, 'license expired past offline grace window (close-only mode)', parsed);
}
