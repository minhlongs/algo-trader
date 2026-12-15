import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildRelease, renderHomebrewFormula } from '../release/build-release.mjs';

const RELEASE_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'release');
const INSTALL_SH = path.join(RELEASE_DIR, 'install.sh');

test('buildRelease packages clean ESM tarball (no tests/secrets), SHA256SUMS, and valid Homebrew Formula', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-dist-out-'));
  try {
    const res = buildRelease({ version: '1.2.3-rc.1', outDir, repo: 'minhlongs/algo-trader' });
    assert.equal(res.ok, true);
    assert.match(res.sha256, /^[a-f0-9]{64}$/);
    assert.ok(fs.existsSync(res.tarballPath));
    assert.ok(fs.existsSync(res.shaPath));
    assert.ok(fs.existsSync(res.formulaPath));

    const listing = execFileSync('tar', ['-tzf', res.tarballPath], { encoding: 'utf8' });
    assert.ok(listing.includes('quantkit-v1.2.3-rc.1/scripts/quantkit/qk.mjs'));
    assert.ok(listing.includes('quantkit-v1.2.3-rc.1/scripts/quantkit/kits/polykit.kit.json'));
    assert.ok(!listing.includes('__tests__'), 'tarball must exclude __tests__');
    assert.ok(!listing.includes('.secret') && !listing.includes('.pem'), 'tarball must exclude secrets');

    const formula = fs.readFileSync(res.formulaPath, 'utf8');
    assert.ok(formula.includes('depends_on "node"'));
    assert.ok(formula.includes(`sha256 "${res.sha256}"`));
    assert.ok(formula.includes('libexec.install Dir["*"]'));
    assert.ok(formula.includes('assert_match "machineHash"'));

    assert.throws(() => renderHomebrewFormula({ version: 'bad;ver', sha256: res.sha256 }), /invalid_version/);
    assert.throws(() => renderHomebrewFormula({ version: '1.0.0', repo: 'bad repo', sha256: res.sha256 }), /invalid_repo/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('install.sh verifies SHA-256, installs standalone qk, runs machine-id/validate/war-room, and fails closed on tampered hash', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-dist-inst-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-dist-home-'));
  try {
    const res = buildRelease({ version: '1.0.0', outDir, repo: 'minhlongs/algo-trader' });
    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      QUANTKIT_VERSION: '1.0.0',
      QUANTKIT_LOCAL_TARBALL: res.tarballPath,
      QUANTKIT_LOCAL_SHA256: res.shaPath,
    };

    const installOut = execFileSync('sh', [INSTALL_SH], { encoding: 'utf8', env: baseEnv });
    assert.ok(installOut.includes('SHA-256 verified'));

    const qkBin = path.join(fakeHome, '.local', 'bin', 'qk');
    assert.ok(fs.existsSync(qkBin));

    const mid = JSON.parse(execFileSync(qkBin, ['auth', 'machine-id', '--json'], { encoding: 'utf8', env: baseEnv }));
    assert.match(mid.machineHash, /^[a-f0-9]{32}$/);

    const val = JSON.parse(execFileSync(qkBin, ['kit', 'validate', '--json'], { encoding: 'utf8', env: baseEnv }));
    assert.equal(val.ok, true);
    assert.ok(val.kits.length >= 3);

    const wr = execFileSync(qkBin, ['canvas', '--mode', 'war-room', '--once', '--cols', '120', '--rows', '36'], {
      encoding: 'utf8',
      env: { ...baseEnv, NO_COLOR: '1' },
    });
    assert.ok(wr.includes('[v: WAR-ROOM]'));
    assert.ok(wr.includes('PolyKit'));

    // Tampered SHA256SUMS must fail closed
    const badShaPath = path.join(outDir, 'BAD_SHA256SUMS');
    fs.writeFileSync(badShaPath, `${'0'.repeat(64)}  ${res.tarballName}\n`, 'utf8');
    const badHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-dist-badhome-'));
    try {
      let failed = false;
      try {
        execFileSync('sh', [INSTALL_SH], {
          encoding: 'utf8',
          stdio: 'pipe',
          env: { ...baseEnv, HOME: badHome, QUANTKIT_LOCAL_SHA256: badShaPath },
        });
      } catch (err) {
        failed = true;
        assert.match(String(err.stderr || err.message), /SHA-256 mismatch/);
      }
      assert.equal(failed, true);
      assert.equal(fs.existsSync(path.join(badHome, '.local', 'bin', 'qk')), false);
    } finally {
      fs.rmSync(badHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
