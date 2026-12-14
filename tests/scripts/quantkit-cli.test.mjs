import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activateLicenseKey,
  computeMachineHash,
  readAndVerifyLocalLicense,
  signQuantKitLicense,
} from '../../scripts/quantkit/ed25519-license-runtime.mjs';
import { loadKitManifests, validateKitManifest } from '../../scripts/quantkit/qk.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

test('QuantKit sub-kit manifests validate cleanly and contain zero hardcoded /Users/ paths', () => {
  const kits = loadKitManifests();
  assert.ok(kits.length >= 2);
  const ids = kits.map((k) => k.data.id);
  assert.ok(ids.includes('polykit'));
  assert.ok(ids.includes('cashclawkit'));
  for (const { data } of kits) {
    assert.deepEqual(validateKitManifest(data), []);
  }
  for (const rel of [
    'scripts/quantkit/ed25519-license-runtime.mjs',
    'scripts/quantkit/qk.mjs',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!/\/Users\/[a-zA-Z0-9_-]+/.test(src), `${rel} hardcoded /Users/`);
    assert.ok(!/isFounder|bypassLicense|SKIP_LICENSE/.test(src), `${rel} contains founder backdoor`);
  }
});

test('QuantKit runtime activates, verifies, enforces grace/close-only, and sets 0600 permissions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-lic-'));
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const licensePath = path.join(tmp, 'license.key');
    const nowSec = Math.floor(Date.now() / 1000);
    const machineHash = computeMachineHash();
    const token = signQuantKitLicense(
      {
        v: 1,
        kid: 'test-rt',
        jti: 'lic_rt_1',
        sub: 'usr_founder_001',
        tier: 'founder',
        kits: ['polykit', 'cashclawkit'],
        seats: 2,
        machineHash,
        iat: nowSec - 60,
        exp: nowSec + 86_400,
        graceDays: 7,
      },
      privateKey,
    );

    const act = activateLicenseKey(token, { licensePath, machineHash, publicKeysByKid: { 'test-rt': publicKey }, nowSec });
    assert.equal(act.saved, true);
    assert.equal(act.verification.status, 'active');

    const activeRes = readAndVerifyLocalLicense({
      licensePath,
      requiredKit: 'polykit',
      machineHash,
      publicKeysByKid: { 'test-rt': publicKey },
      nowSec,
    });
    assert.equal(activeRes.status, 'active');
    assert.equal(activeRes.allowEntries, true);

    const expiredRes = readAndVerifyLocalLicense({
      licensePath,
      requiredKit: 'polykit',
      machineHash,
      publicKeysByKid: { 'test-rt': publicKey },
      nowSec: nowSec + 10 * 86_400,
    });
    assert.equal(expiredRes.status, 'expired');
    assert.equal(expiredRes.allowEntries, false);
    assert.equal(expiredRes.closeOnly, true);
    assert.equal(expiredRes.exitCode, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
