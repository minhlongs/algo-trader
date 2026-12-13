import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertSafePolyTmpOutPath } from '../../src/desk/cli/paper-recorder-commands';
import { computeCanaryRollout } from '../polykit-metal/fleet-ota-updater.mjs';
import { reportFleetDrawdown } from '../polykit-metal/fleet-watchdog-hooks.mjs';

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('PR #307: P2 Security Hardening (CLI --out, Fleet OTA/Watchdog, D1 Sync, Signal Daemon)', () => {
  const cleanupPaths: string[] = [];

  afterEach(() => {
    for (const p of cleanupPaths.splice(0)) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  });

  it('assertSafePolyTmpOutPath allows /tmp/poly-* and blocks path traversal & symlink escape', () => {
    const okPath = `/tmp/poly-test-out-${Date.now()}.json`;
    expect(assertSafePolyTmpOutPath(okPath)).toBe(path.resolve(okPath));
    expect(() => assertSafePolyTmpOutPath('/etc/passwd')).toThrow(/\/tmp\/poly-\*/);
    expect(() => assertSafePolyTmpOutPath('/tmp/poly-ok/../../etc/passwd')).toThrow(/\/tmp\/poly-\*/);

    // Symlink target file inside /tmp/poly-* must be rejected
    const symTarget = `/tmp/poly-sym-target-${Date.now()}.json`;
    const realFile = path.join(os.tmpdir(), `real-file-${Date.now()}.json`);
    fs.writeFileSync(realFile, '{}', 'utf8');
    fs.symlinkSync(realFile, symTarget);
    cleanupPaths.push(symTarget, realFile);
    expect(() => assertSafePolyTmpOutPath(symTarget)).toThrow(/symlink/i);

    // Symlinked parent directory escaping /tmp (both direct and nested non-existent subdir) must be rejected
    const escapeDir = `/tmp/poly-escape-dir-${Date.now()}`;
    fs.symlinkSync(REPO_ROOT, escapeDir);
    cleanupPaths.push(escapeDir);
    expect(() => assertSafePolyTmpOutPath(path.join(escapeDir, 'report.json'))).toThrow(/escapes \/tmp/i);
    expect(() => assertSafePolyTmpOutPath(path.join(escapeDir, 'nested', 'report.json'))).toThrow(/escapes \/tmp/i);

    // Dangling parent symlink must be rejected explicitly
    const danglingDir = `/tmp/poly-dangling-dir-${Date.now()}`;
    fs.symlinkSync('/nonexistent-poly-target-dir', danglingDir);
    cleanupPaths.push(danglingDir);
    expect(() => assertSafePolyTmpOutPath(path.join(danglingDir, 'report.json'))).toThrow(/dangling symlink/i);
  });

  it('computeCanaryRollout fails closed (0%) on unknown targetTier or invalid version/nodeId', () => {
    const unknownTier = computeCanaryRollout({ nodeId: 'node-1', version: 'v4.1.0', targetTier: 'canary5pct' });
    expect(unknownTier.shouldRollout).toBe(false);
    expect(unknownTier.rolloutPercent).toBe(0);

    const badVer = computeCanaryRollout({ nodeId: 'node-1', version: '../etc/passwd', targetTier: 'full' });
    expect(badVer.shouldRollout).toBe(false);
    expect(badVer.rolloutPercent).toBe(0);

    const emptyNode = computeCanaryRollout({ nodeId: '   ', version: 'v4.1.0', targetTier: 'full' });
    expect(emptyNode.shouldRollout).toBe(false);
    expect(emptyNode.rolloutPercent).toBe(0);
  });

  it('reportFleetDrawdown rejects unsafe nodeId and d1DbName including leading-hyphen flags', async () => {
    await expect(
      reportFleetDrawdown({ nodeId: "node'; DROP TABLE fleet_manifest;--", d1DbName: 'algo-trader-prod' }),
    ).rejects.toThrow(/Invalid node_id/);
    await expect(
      reportFleetDrawdown({ nodeId: 'node-1', d1DbName: '--config=/etc/passwd' }),
    ).rejects.toThrow(/Invalid d1DbName/);
    await expect(
      reportFleetDrawdown({ nodeId: 'node-1', d1DbName: '--local' }),
    ).rejects.toThrow(/Invalid d1DbName/);
  });

  it('scripts/sync-sqlite-to-d1.ts uses execFileSync (zero execSync) and aligns correct column', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts/sync-sqlite-to-d1.ts'), 'utf8');
    expect(src).not.toMatch(/\bexecSync\b/);
    expect(src).toMatch(/\bexecFileSync\b/);
    expect(src).toContain('resolved,outcome,correct,resolution_source');
  });

  it('scripts/qwen-signal-daemon/signal-generator-daemon.py parses cleanly in-memory and enforces HTTPS ingest URL', () => {
    const pyPath = path.join(REPO_ROOT, 'scripts/qwen-signal-daemon/signal-generator-daemon.py');
    execFileSync(
      'python3',
      ['-B', '-c', 'import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_text())', pyPath],
      { stdio: 'pipe' },
    );
    const src = fs.readFileSync(pyPath, 'utf8');
    expect(src).not.toContain('hmac_prefix');
    expect(src).toContain('follow_redirects=False');
    expect(src).toContain('def _validate_ingest_url');
  });
});
