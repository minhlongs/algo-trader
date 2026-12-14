import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import { loadKitManifests, resolveHyperforestCli, runQkCli, validateKitManifest } from '../../scripts/quantkit/qk.mjs';
import { issueQuantKitLicense } from '../../scripts/quantkit/qk-issue.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

test('QuantKit sub-kit manifests validate cleanly and contain zero hardcoded /Users/ paths', () => {
  const kits = loadKitManifests();
  assert.ok(kits.length >= 3);
  const ids = kits.map((k) => k.data.id);
  assert.ok(ids.includes('polykit'));
  assert.ok(ids.includes('cashclawkit'));
  assert.ok(ids.includes('hyperforestkit'));
  for (const { file, data } of kits) {
    assert.deepEqual(validateKitManifest(data), []);
    const raw = fs.readFileSync(path.join(REPO_ROOT, 'scripts/quantkit/kits', file), 'utf8');
    assert.ok(!/\/Users\/[a-zA-Z0-9_-]+/.test(raw), `${file} hardcoded /Users/`);
  }
  for (const rel of [
    'scripts/quantkit/ed25519-license-runtime.mjs',
    'scripts/quantkit/qk.mjs',
    'scripts/quantkit/qk-issue.mjs',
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

test('qk-issue.mjs enforces 0600 private key perms, signs per-machine Ed25519 tokens, and qk cashclaw fails closed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-issue-'));
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const keyFile = path.join(tmp, 'issuer-private.pem');
    const outFile = path.join(tmp, 'node2.license.key');
    const machineHash = computeMachineHash();

    // Loose permissions (0644) must be refused on POSIX
    fs.writeFileSync(keyFile, privateKey, { mode: 0o644 });
    fs.chmodSync(keyFile, 0o644);
    assert.throws(
      () => issueQuantKitLicense({
        keyFile,
        machineHash,
        floating: false,
        sub: 'node2-test',
        tier: 'founder',
        kits: ['polykit', 'cashclawkit'],
        days: 30,
        graceDays: 7,
        seats: 1,
        kid: 'test-k2',
      }),
      /insecure permissions/i,
    );

    // Tight 0600 permissions succeed and write atomic 0600 output
    fs.chmodSync(keyFile, 0o600);
    const issued = issueQuantKitLicense({
      keyFile,
      machineHash,
      floating: false,
      sub: 'node2-test',
      tier: 'founder',
      kits: ['polykit', 'cashclawkit'],
      days: 30,
      graceDays: 7,
      seats: 1,
      kid: 'test-k2',
      out: outFile,
    });
    assert.ok(issued.token.startsWith('qk_live_'));
    assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);

    // Round-trip verify with target machineHash
    const verified = readAndVerifyLocalLicense({
      licensePath: outFile,
      requiredKit: 'cashclawkit',
      machineHash,
      publicKeysByKid: { 'test-k2': publicKey },
    });
    assert.equal(verified.status, 'active');
    assert.equal(verified.allowEntries, true);

    // Invalid short machineHash rejected
    assert.throws(
      () => issueQuantKitLicense({
        keyFile,
        machineHash: '0f15930e',
        floating: false,
        sub: 'bad',
        tier: 'solo',
        kits: ['polykit'],
        days: 30,
        graceDays: 7,
        seats: 1,
        kid: 'test-k2',
      }),
      /32-char lowercase hex/i,
    );

    // qk auth machine-id returns 0 and qk cashclaw fails closed (both with subcmd and omitted subcmd)
    const idCode = await runQkCli(['auth', 'machine-id', '--json'], { QUANTKIT_HOME: tmp });
    assert.equal(idCode, 0);
    const blockedCode = await runQkCli(['cashclaw', 'start', '--json'], {
      QUANTKIT_LICENSE_FILE: path.join(tmp, 'missing.key'),
    });
    assert.equal(blockedCode, 7);
    const omittedSubCode = await runQkCli(['cashclaw', '--json'], {
      QUANTKIT_LICENSE_FILE: path.join(tmp, 'missing.key'),
    });
    assert.equal(omittedSubCode, 7);
    const mutatingLedgerCode = await runQkCli(['cashclaw', 'paper-ledger', 'open', '--json'], {
      QUANTKIT_LICENSE_FILE: path.join(tmp, 'missing.key'),
    });
    assert.equal(mutatingLedgerCode, 7);
    const hfBlockedCode = await runQkCli(['hyperforest', 'start', '--json'], {
      QUANTKIT_LICENSE_FILE: path.join(tmp, 'missing.key'),
    });
    assert.equal(hfBlockedCode, 7);
    const hfOmittedSubCode = await runQkCli(['hyperforest', '--json'], {
      QUANTKIT_LICENSE_FILE: path.join(tmp, 'missing.key'),
    });
    assert.equal(hfOmittedSubCode, 7);
    const hfMutatingGateCode = await runQkCli(['hyperforest', 'gate', 'resume', '--json'], {
      QUANTKIT_LICENSE_FILE: path.join(tmp, 'missing.key'),
    });
    assert.equal(hfMutatingGateCode, 7);
    assert.equal(
      resolveHyperforestCli({}, { HYPERFOREST_CLI_PATH: path.join(tmp, 'custom-hf.mjs') }),
      path.join(tmp, 'custom-hf.mjs'),
    );

    // Reject combining --floating with --machine-hash
    assert.throws(
      () => issueQuantKitLicense({
        keyFile,
        machineHash,
        floating: true,
        sub: 'bad',
        tier: 'solo',
        kits: ['polykit'],
        days: 30,
        graceDays: 7,
        seats: 1,
        kid: 'test-k2',
      }),
      /Cannot combine --floating/i,
    );

    // Reject non-Ed25519 private key (e.g., Ed448)
    const ed448KeyFile = path.join(tmp, 'ed448.pem');
    const ed448 = crypto.generateKeyPairSync('ed448', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    fs.writeFileSync(ed448KeyFile, ed448.privateKey, { mode: 0o600 });
    fs.chmodSync(ed448KeyFile, 0o600);
    assert.throws(
      () => issueQuantKitLicense({
        keyFile: ed448KeyFile,
        machineHash,
        floating: false,
        sub: 'bad',
        tier: 'solo',
        kits: ['polykit'],
        days: 30,
        graceDays: 7,
        seats: 1,
        kid: 'test-k2',
      }),
      /expected ed25519/i,
    );

    // Symlinked qk binary must execute CLI and output 32-char machineHash
    const symlinkBin = path.join(tmp, 'qk');
    fs.symlinkSync(path.join(REPO_ROOT, 'scripts', 'quantkit', 'qk.mjs'), symlinkBin);
    const symOut = execFileSync(symlinkBin, ['auth', 'machine-id', '--json'], { encoding: 'utf8' });
    const parsedSym = JSON.parse(symOut);
    assert.equal(parsedSym.machineHash, machineHash);
    assert.equal(parsedSym.length, 32);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
