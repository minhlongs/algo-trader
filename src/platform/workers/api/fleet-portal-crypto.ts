/**
 * fleet-portal-crypto.ts — Pure WebCrypto Ed25519 License Signing & Token Helpers (Cloudflare Workers).
 *
 * Byte-for-byte compatible with `scripts/quantkit/ed25519-license-runtime.mjs` (`qk_live_<payloadB64>.<sigB64>`).
 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const KEY_PREFIX = 'qk_live_';

export interface WebLicenseClaims {
  readonly v: 1;
  readonly kid: string;
  readonly jti: string;
  readonly sub: string;
  readonly tier: 'founder' | 'solo' | 'pro' | 'desk';
  readonly kits: readonly string[];
  readonly seats: number;
  readonly machineHash: string;
  readonly iat: number;
  readonly exp: number;
  readonly graceDays: number;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  const raw = atob(clean);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes.buffer;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 12 Crockford Base32 chars (~60 bits entropy), formatted as QK-XXXX-XXXX-XXXX. */
export function generateClaimCode(): string {
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  let chars = '';
  for (let i = 0; i < 12; i += 1) chars += CROCKFORD[buf[i] % CROCKFORD.length];
  return `QK-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

export function normalizeClaimCode(raw: string): string {
  const clean = String(raw || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  const body = clean.startsWith('QK') ? clean.slice(2) : clean;
  if (body.length !== 12) return '';
  return `QK-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

export function generateRandomHex(bytesLen = 32): string {
  const buf = new Uint8Array(bytesLen);
  crypto.getRandomValues(buf);
  return Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function signEd25519LicenseWebCrypto(
  claims: WebLicenseClaims,
  privateKeyPem: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(privateKeyPem),
    { name: 'Ed25519' },
    false,
    ['sign'],
  );
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const sigBuf = await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuf));
  return `${KEY_PREFIX}${payloadB64}.${sigB64}`;
}
