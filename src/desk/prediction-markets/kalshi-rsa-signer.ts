/** Clean-room RSA-PSS SHA-256 request signer for Kalshi Trade API v2. */

import { constants, sign, verify } from 'node:crypto';

export interface KalshiSignParams {
  apiKeyId: string;
  privateKeyPem: string;
  method: string;
  path: string;
  timestampMs?: number;
}

export interface KalshiAuthHeaders {
  'KALSHI-ACCESS-KEY': string;
  'KALSHI-ACCESS-TIMESTAMP': string;
  'KALSHI-ACCESS-SIGNATURE': string;
}

export interface KalshiVerifyParams {
  publicKeyPem: string;
  method: string;
  path: string;
  timestampMs: number | string;
  signatureBase64: string;
}

export function stripKalshiQueryString(path: string): string {
  const idx = path.indexOf('?');
  return idx === -1 ? path : path.slice(0, idx);
}

export function buildKalshiSignPayload(
  method: string,
  path: string,
  timestampMs: number | string,
): string {
  return `${String(timestampMs)}${method.trim().toUpperCase()}${stripKalshiQueryString(path.trim())}`;
}

export function signKalshiRequest(params: KalshiSignParams): KalshiAuthHeaders {
  const apiKeyId = params.apiKeyId?.trim() ?? '';
  const privateKeyPem = params.privateKeyPem?.trim() ?? '';
  const method = params.method?.trim() ?? '';
  const path = params.path?.trim() ?? '';
  const timestampMs = params.timestampMs ?? Date.now();

  if (!apiKeyId) throw new Error('Kalshi signing failed: apiKeyId is required');
  if (!privateKeyPem) throw new Error('Kalshi signing failed: privateKeyPem is required');
  if (!method) throw new Error('Kalshi signing failed: HTTP method is required');
  if (!path) throw new Error('Kalshi signing failed: request path is required');
  const cleanPath = stripKalshiQueryString(path);
  if (!cleanPath.startsWith('/')) {
    throw new Error('Kalshi signing failed: request path must start with /');
  }
  if (!Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new Error('Kalshi signing failed: timestampMs must be a non-negative finite number');
  }

  const tsString = String(Math.trunc(timestampMs));
  const payload = buildKalshiSignPayload(method, path, tsString);
  const signature = sign('sha256', Buffer.from(payload, 'utf8'), {
    key: privateKeyPem,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
  }).toString('base64');

  return {
    'KALSHI-ACCESS-KEY': apiKeyId,
    'KALSHI-ACCESS-TIMESTAMP': tsString,
    'KALSHI-ACCESS-SIGNATURE': signature,
  };
}

export function verifyKalshiSignature(params: KalshiVerifyParams): boolean {
  const publicKeyPem = params.publicKeyPem?.trim() ?? '';
  const method = params.method?.trim() ?? '';
  const path = params.path?.trim() ?? '';
  const signatureBase64 = params.signatureBase64?.trim() ?? '';
  const ts = typeof params.timestampMs === 'number'
    ? (Number.isFinite(params.timestampMs) ? String(Math.trunc(params.timestampMs)) : '')
    : params.timestampMs.trim();

  if (!publicKeyPem || !method || !path || !ts || !signatureBase64) return false;

  const payload = buildKalshiSignPayload(method, path, ts);
  return verify(
    'sha256',
    Buffer.from(payload, 'utf8'),
    {
      key: publicKeyPem,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    },
    Buffer.from(signatureBase64, 'base64'),
  );
}
