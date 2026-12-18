import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveInstalledRuntimeVersion } from '../../polykit-metal/poly-quant-daemon.mjs';

test('resolveInstalledRuntimeVersion reads release VERSION from script release root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-daemon-ver-'));
  try {
    const releaseRoot = path.join(tmp, 'releases', '1.4.35-d5accf6');
    const scriptDir = path.join(releaseRoot, 'scripts', 'polykit-metal');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(releaseRoot, 'VERSION'), '1.4.35-d5accf6\n', 'utf8');

    const ver = resolveInstalledRuntimeVersion({ HOME: tmp, QUANTKIT_STATE_DIR: tmp }, scriptDir);
    assert.equal(ver, '1.4.35-d5accf6');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveInstalledRuntimeVersion falls back to QUANTKIT_STATE_DIR/current/VERSION', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-daemon-state-ver-'));
  try {
    const currentDir = path.join(tmp, 'current');
    fs.mkdirSync(currentDir, { recursive: true });
    fs.writeFileSync(path.join(currentDir, 'VERSION'), '1.4.36-deadbee\n', 'utf8');
    const devScriptDir = path.join(tmp, 'repo', 'scripts', 'polykit-metal');
    fs.mkdirSync(devScriptDir, { recursive: true });

    const ver = resolveInstalledRuntimeVersion({ HOME: tmp, QUANTKIT_STATE_DIR: tmp }, devScriptDir);
    assert.equal(ver, '1.4.36-deadbee');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveInstalledRuntimeVersion honors QUANTKIT_VERSION env override', () => {
  const ver = resolveInstalledRuntimeVersion({ QUANTKIT_VERSION: '2.0.0-custom' }, '/nonexistent/scripts/polykit-metal');
  assert.equal(ver, '2.0.0-custom');
});
