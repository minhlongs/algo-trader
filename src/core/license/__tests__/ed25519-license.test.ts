import { describe, it, expect } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  signQuantKitLicense,
  verifyQuantKitLicense,
  type QuantKitLicenseClaims,
} from '../ed25519-license';

function makeTestKeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function makeClaims(overrides: Partial<QuantKitLicenseClaims> = {}): QuantKitLicenseClaims {
  const now = 1_800_000_000;
  return {
    v: 1,
    kid: 'test-k1',
    jti: 'lic_test_001',
    sub: 'usr_founder_001',
    tier: 'founder',
    kits: ['polykit', 'cashclawkit'],
    seats: 2,
    machineHash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    iat: now,
    exp: now + 90 * 86_400,
    graceDays: 7,
    ...overrides,
  };
}

describe('Asymmetric Ed25519 QuantKit License Gate (Zero Backdoor, 7d Grace, Close-Only)', () => {
  it('verifies valid signed founder/solo tokens and rejects tampered payloads or wrong keys', () => {
    const { publicKey, privateKey } = makeTestKeyPair();
    const { publicKey: wrongPub } = makeTestKeyPair();
    const claims = makeClaims();
    const token = signQuantKitLicense(claims, privateKey);

    const ok = verifyQuantKitLicense(token, {
      requiredKit: 'polykit',
      machineHash: claims.machineHash,
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.iat + 100,
    });
    expect(ok.status).toBe('active');
    expect(ok.allowEntries).toBe(true);
    expect(ok.closeOnly).toBe(false);
    expect(ok.exitCode).toBe(0);

    // Wrong public key -> invalid_signature
    const badKey = verifyQuantKitLicense(token, {
      publicKeysByKid: { 'test-k1': wrongPub },
      nowSec: claims.iat + 100,
    });
    expect(badKey.status).toBe('invalid_signature');
    expect(badKey.allowEntries).toBe(false);
    expect(badKey.closeOnly).toBe(true);

    // Tampered payload byte -> invalid_signature
    const [prefixAndPayload, sig] = token.split('.');
    const tampered = `${prefixAndPayload!.slice(0, -1)}A.${sig}`;
    const tamRes = verifyQuantKitLicense(tampered, {
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.iat + 100,
    });
    expect(tamRes.allowEntries).toBe(false);
    expect(tamRes.closeOnly).toBe(true);

    // Trailing garbage / base64url malleability -> rejected
    const garbage = verifyQuantKitLicense(`${token}!!!===GARBAGE\t`, {
      machineHash: claims.machineHash,
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.iat + 100,
    });
    expect(garbage.status).toBe('invalid_format');
    expect(garbage.allowEntries).toBe(false);

    // Algorithm confusion (Ed448 key) -> rejected
    const ed448 = crypto.generateKeyPairSync('ed448', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const ed448Token = signQuantKitLicense(claims, ed448.privateKey);
    const ed448Res = verifyQuantKitLicense(ed448Token, {
      machineHash: claims.machineHash,
      publicKeysByKid: { 'test-k1': ed448.publicKey },
      nowSec: claims.iat + 100,
    });
    expect(ed448Res.allowEntries).toBe(false);

    // Prototype kid ("toString") -> unknown_kid
    const protoClaims = makeClaims({ kid: 'toString' });
    const protoToken = signQuantKitLicense(protoClaims, privateKey);
    const protoRes = verifyQuantKitLicense(protoToken, {
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.iat + 100,
    });
    expect(protoRes.status).toBe('unknown_kid');

    // Machine-bound token without opts.machineHash -> fail-closed machine_mismatch
    const missingMachine = verifyQuantKitLicense(token, {
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.iat + 100,
    });
    expect(missingMachine.status).toBe('machine_mismatch');
    expect(missingMachine.allowEntries).toBe(false);
  });

  it('enforces 7-day offline grace then degrades to close-only mode (never kills daemon)', () => {
    const { publicKey, privateKey } = makeTestKeyPair();
    const claims = makeClaims({ graceDays: 7 });
    const token = signQuantKitLicense(claims, privateKey);

    // Day 3 past expiry -> grace mode (entries allowed with warning)
    const grace = verifyQuantKitLicense(token, {
      requiredKit: 'polykit',
      machineHash: claims.machineHash,
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.exp + 3 * 86_400,
    });
    expect(grace.status).toBe('grace');
    expect(grace.allowEntries).toBe(true);
    expect(grace.closeOnly).toBe(false);
    expect(grace.graceDaysLeft).toBe(4);

    // Day 8 past expiry -> expired close-only mode (exitCode 4)
    const expired = verifyQuantKitLicense(token, {
      requiredKit: 'polykit',
      machineHash: claims.machineHash,
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.exp + 8 * 86_400,
    });
    expect(expired.status).toBe('expired');
    expect(expired.allowEntries).toBe(false);
    expect(expired.closeOnly).toBe(true);
    expect(expired.exitCode).toBe(4);
  });

  it('enforces CRL revocation, machine binding, kit entitlements, and zero founder backdoor', () => {
    const { publicKey, privateKey } = makeTestKeyPair();
    const claims = makeClaims({ kits: ['polykit'] });
    const token = signQuantKitLicense(claims, privateKey);

    const revoked = verifyQuantKitLicense(token, {
      revokedJtis: new Set([claims.jti]),
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.iat + 10,
    });
    expect(revoked.status).toBe('revoked');
    expect(revoked.exitCode).toBe(4);

    const wrongMachine = verifyQuantKitLicense(token, {
      machineHash: 'ffffffffffffffffffffffffffffffff',
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.iat + 10,
    });
    expect(wrongMachine.status).toBe('machine_mismatch');
    expect(wrongMachine.allowEntries).toBe(false);

    const missingKit = verifyQuantKitLicense(token, {
      requiredKit: 'cashclawkit',
      machineHash: claims.machineHash,
      publicKeysByKid: { 'test-k1': publicKey },
      nowSec: claims.iat + 10,
    });
    expect(missingKit.status).toBe('missing_entitlement');
    expect(missingKit.allowEntries).toBe(false);

    // Static zero-backdoor invariant: no founder bypass anywhere in license gate
    const src = fs.readFileSync(path.resolve(__dirname, '../ed25519-license.ts'), 'utf8');
    expect(src).not.toMatch(/isFounder|bypassLicense|SKIP_LICENSE/);
  });
});
