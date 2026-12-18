import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStreamerRuntimeVersion } from '../poly-realtime-streamer-engine-core';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('resolveStreamerRuntimeVersion', () => {
  it('prefers release VERSION next to entry script over cwd package.json version', () => {
    const repoCwd = makeTempDir('qk-repo-cwd-');
    fs.writeFileSync(path.join(repoCwd, 'package.json'), JSON.stringify({ version: '3.3.10' }), 'utf8');

    const releaseRoot = makeTempDir('qk-release-');
    const scriptDir = path.join(releaseRoot, 'scripts', 'polykit-metal');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(releaseRoot, 'VERSION'), '1.4.35-d5accf6\n', 'utf8');
    const entryScriptPath = path.join(scriptDir, 'poly-quant-daemon.mjs');

    const resolved = resolveStreamerRuntimeVersion({
      env: {},
      cwd: repoCwd,
      entryScriptPath,
    });
    expect(resolved).toBe('1.4.35-d5accf6');
  });

  it('prefers explicit runtimeVersion over QUANTKIT_VERSION and release VERSION', () => {
    const releaseRoot = makeTempDir('qk-release-');
    const scriptDir = path.join(releaseRoot, 'scripts', 'polykit-metal');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(releaseRoot, 'VERSION'), '1.4.35-d5accf6\n', 'utf8');

    const resolved = resolveStreamerRuntimeVersion({
      explicitVersion: '1.5.0-abc1234',
      env: { QUANTKIT_VERSION: '1.4.99' },
      cwd: releaseRoot,
      entryScriptPath: path.join(scriptDir, 'poly-quant-daemon.mjs'),
    });
    expect(resolved).toBe('1.5.0-abc1234');
  });

  it('falls back to cwd package.json only when no VERSION exists', () => {
    const repoCwd = makeTempDir('qk-repo-cwd-');
    fs.writeFileSync(path.join(repoCwd, 'package.json'), JSON.stringify({ version: '3.3.10' }), 'utf8');

    const resolved = resolveStreamerRuntimeVersion({
      env: {},
      cwd: repoCwd,
      entryScriptPath: path.join(repoCwd, 'scripts', 'polykit-metal', 'poly-quant-daemon.mjs'),
    });
    expect(resolved).toBe('3.3.10');
  });
});
