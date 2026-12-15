import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import {
  defaultProviderPath,
  detectHardwareProfile,
  readProviderConfig,
  runFirstRunBootstrap,
} from '../qk-bootstrap.mjs';

const QK_MJS = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'qk.mjs');

function makeInteractiveStream(lines, { outputIsTTY = true } = {}) {
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  output.isTTY = outputIsTTY;
  const queue = [...lines];
  let captured = '';
  output.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    captured += text;
    if (text.endsWith(': ') && queue.length > 0) {
      const next = queue.shift();
      setImmediate(() => input.write(`${next}\n`));
    }
  });
  return { input, output, getOutput: () => captured };
}

test('detectHardwareProfile recommends local-metal for >=32GB Apple Silicon and cloud-byok otherwise', async () => {
  const m1Max = await detectHardwareProfile({
    platform: 'darwin',
    arch: 'arm64',
    totalMemBytes: 64 * 1024 ** 3,
    cmdProbe: () => true,
    healthProbe: async () => true,
  });
  assert.equal(m1Max.recommendLocalMetal, true);
  assert.equal(m1Max.recommendedBrain, 'local-metal');
  assert.equal(m1Max.metal8090Up, true);

  const laptop16 = await detectHardwareProfile({
    platform: 'darwin',
    arch: 'arm64',
    totalMemBytes: 16 * 1024 ** 3,
    cmdProbe: () => false,
    healthProbe: async () => false,
  });
  assert.equal(laptop16.recommendLocalMetal, false);
  assert.equal(laptop16.recommendedBrain, 'cloud-byok');
});

test('runFirstRunBootstrap skips cleanly in non-TTY and runs idempotent 0600 Observer & BYOK flows', async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-boot-'));
  try {
    const env = { ...process.env, HOME: fakeHome };
    const nonTty = new PassThrough();
    nonTty.isTTY = false;
    const skipped = await runFirstRunBootstrap({ env, stdin: nonTty, stdout: new PassThrough() });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'non_tty');

    const skippedForce = await runFirstRunBootstrap({ env, force: true, stdin: nonTty, stdout: new PassThrough() });
    assert.equal(skippedForce.ok, false);
    assert.equal(skippedForce.skipped, true);
    assert.equal(skippedForce.reason, 'non_tty');

    // Ctrl+D / early EOF settles cleanly without writing provider.json
    const eofIn = new PassThrough();
    eofIn.isTTY = true;
    const eofOut = new PassThrough();
    eofOut.isTTY = true;
    setImmediate(() => eofIn.end());
    const eofRes = await runFirstRunBootstrap({
      env,
      stdin: eofIn,
      stdout: eofOut,
      detectHwFn: async () => ({
        platform: 'darwin', arch: 'arm64', ramGb: 16, isAppleSilicon: true,
        recommendLocalMetal: false, hasBrew: true, hasLlamaServer: false, metal8090Up: false, recommendedBrain: 'cloud-byok',
      }),
    });
    assert.equal(eofRes.ok, false);
    assert.equal(eofRes.reason, 'aborted_eof');
    assert.equal(readProviderConfig(env), null);

    // Interactive Observer mode on 16GB machine: select [2] Observer, press Enter to skip license
    const s1 = makeInteractiveStream(['2', '']);
    const r1 = await runFirstRunBootstrap({
      env,
      stdin: s1.input,
      stdout: s1.output,
      machineHash: 'a'.repeat(32),
      readLicenseFn: () => ({ allowEntries: false }),
      detectHwFn: async () => ({
        platform: 'darwin',
        arch: 'arm64',
        ramGb: 16,
        isAppleSilicon: true,
        recommendLocalMetal: false,
        hasBrew: true,
        hasLlamaServer: false,
        metal8090Up: false,
        recommendedBrain: 'cloud-byok',
      }),
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.skipped, false);
    assert.equal(r1.config.brain, 'observer');

    const pPath = defaultProviderPath(env);
    assert.equal(fs.statSync(pPath).mode & 0o777, 0o600);
    assert.equal(readProviderConfig(env)?.brain, 'observer');

    // Idempotent second call without force skips wizard
    const r2 = await runFirstRunBootstrap({ env, stdin: makeInteractiveStream([]).input, stdout: new PassThrough() });
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, 'already_configured');

    // Force re-setup with Cloud BYOK + inline license activation; verify key never echoed to stdout
    const secretVal = 'test_byok_placeholder_value_999';
    let activatedToken = null;
    const s3 = makeInteractiveStream(['1', 'qwen', secretVal, 'qk_live_demo_token']);
    const r3 = await runFirstRunBootstrap({
      env,
      force: true,
      stdin: s3.input,
      stdout: s3.output,
      machineHash: 'b'.repeat(32),
      readLicenseFn: () => ({ allowEntries: false }),
      activateFn: (tok) => {
        activatedToken = tok;
        return { saved: true, verification: { status: 'ACTIVE', allowEntries: true } };
      },
      detectHwFn: async () => ({
        platform: 'linux',
        arch: 'x64',
        ramGb: 16,
        isAppleSilicon: false,
        recommendLocalMetal: false,
        hasBrew: false,
        hasLlamaServer: false,
        metal8090Up: false,
        recommendedBrain: 'cloud-byok',
      }),
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.config.brain, 'cloud-byok');
    assert.equal(r3.config.provider, 'qwen');
    assert.equal(r3.licenseActivated, true);
    assert.equal(activatedToken, 'qk_live_demo_token');
    assert.equal(s3.getOutput().includes(secretVal), false, 'must never echo API key to stdout');

    // `qk setup --json` exposes redacted metadata only (never raw apiKey)
    const setupJson = JSON.parse(
      execFileSync(process.execPath, ['--no-warnings', QK_MJS, 'setup', '--json'], { encoding: 'utf8', env }),
    );
    assert.equal(setupJson.ok, true);
    assert.equal(setupJson.provider.brain, 'cloud-byok');
    assert.equal(setupJson.provider.hasApiKey, true);
    assert.equal('apiKey' in setupJson.provider, false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
