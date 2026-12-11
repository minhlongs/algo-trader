import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);
const PKG_DIR = path.resolve(__dirname, '../../../../scripts/polykit-metal');

describe('polykit-metal portable Apple Silicon package', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polykit-metal-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('contains zero hardcoded /Users/<user> paths across the entire polykit-metal package', () => {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else out.push(full);
      }
      return out;
    };

    const files = walk(PKG_DIR);
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `Hardcoded macOS user path leaked in ${path.basename(file)}`).not.toMatch(
        /\/Users\/[a-zA-Z0-9_-]+/,
      );
    }
  });

  it('auto-tiers 64GB M1 Max to Full-Resident (--load-mode none) and 48GB default wired-limit Macs to safe mmap', async () => {
    const { computeMetalServerPlan } = await import(
      '../../../../scripts/polykit-metal/hardware-profile.mjs'
    );

    const m1Max64 = computeMetalServerPlan(
      {
        platform: 'darwin',
        arch: 'arm64',
        isAppleSilicon: true,
        chipBrand: 'Apple M1 Max',
        totalRamGb: 64,
        pCores: 8,
        eCores: 2,
        wiredLimitMb: 0,
      },
      {
        host: '127.0.0.1',
        port: 8090,
        modelPath: '/models/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf',
        apiKeyFile: '/secrets/api-key.secret',
        jinjaPath: '/templates/qwen4_claude_code.jinja',
      },
    );

    expect(m1Max64.supportedLocal35B).toBe(true);
    expect(m1Max64.tier).toBe('max-resident-64gb+');
    expect(m1Max64.loadMode).toBe('none');
    expect(m1Max64.parallel).toBe(2);
    expect(m1Max64.ctxSize).toBe(65536);
    expect(m1Max64.ubatchSize).toBe(2048);
    expect(m1Max64.kvType).toBe('q8_0');
    expect(m1Max64.args).toContain('--no-reasoning-preserve');
    expect(m1Max64.args).toContain('--api-key-file');
    expect(m1Max64.args).not.toContain('--lazy-mode');

    const m4Max48Default = computeMetalServerPlan(
      {
        platform: 'darwin',
        arch: 'arm64',
        isAppleSilicon: true,
        chipBrand: 'Apple M4 Max',
        totalRamGb: 48,
        pCores: 12,
        eCores: 4,
        wiredLimitMb: 0,
      },
      { host: '127.0.0.1', port: 8090, modelPath: '/models/qwen4.gguf' },
    );
    expect(m4Max48Default.supportedLocal35B).toBe(true);
    expect(m4Max48Default.tier).toBe('pro-max-mmap-36-48gb');
    expect(m4Max48Default.loadMode).toBe('mmap');
    expect(m4Max48Default.kvType).toBe('q4_0');

    const m1Pro16 = computeMetalServerPlan(
      {
        platform: 'darwin',
        arch: 'arm64',
        isAppleSilicon: true,
        chipBrand: 'Apple M1 Pro',
        totalRamGb: 16,
        pCores: 6,
        eCores: 2,
      },
      { host: '127.0.0.1', port: 8090 },
    );
    expect(m1Pro16.supportedLocal35B).toBe(false);

    expect(() =>
      computeMetalServerPlan(
        { platform: 'darwin', arch: 'arm64', isAppleSilicon: true, totalRamGb: 64, pCores: 8 },
        { host: '0.0.0.0', port: 8090 },
      ),
    ).toThrow(/loopback/);
  });

  it('enforces 0600 permissions on api-key.secret & claude-settings.json, traverses symlinked model dirs, and isolates claude-home', async () => {
    const { ensureApiKey, findGgufPart1, materializeRuntimeFiles, shQuote } = await import(
      '../../../../scripts/polykit-metal/polykit-metal.mjs'
    );

    expect(shQuote('/Users/dev/my $dir')).toBe("'/Users/dev/my $dir'");

    const secretFile = path.join(tmpDir, 'secrets', 'api-key.secret');
    // Pre-seed loose 0644 short file to verify overwrite tightens mode to 0600
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, 'short', { mode: 0o644 });
    fs.chmodSync(secretFile, 0o644);
    const tok = ensureApiKey(secretFile);
    expect(tok.startsWith('pk-metal-')).toBe(true);
    expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);

    // Symlinked GGUF directory traversal
    const externalModels = path.join(tmpDir, 'external-ssd', 'UD-IQ4_XS');
    fs.mkdirSync(externalModels, { recursive: true });
    const shard1 = path.join(externalModels, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf');
    fs.writeFileSync(shard1, 'GGUF');
    const localModels = path.join(tmpDir, 'local-models');
    fs.mkdirSync(localModels, { recursive: true });
    fs.symlinkSync(externalModels, path.join(localModels, 'UD-IQ4_XS'), 'dir');
    expect(findGgufPart1(localModels)).toBe(path.join(localModels, 'UD-IQ4_XS', path.basename(shard1)));

    const repoRoot = path.join(tmpDir, 'repo');
    const dataHome = path.join(tmpDir, 'data-home');
    const binDir = path.join(tmpDir, 'bin');
    const stateDir = path.join(tmpDir, 'state');
    const cfg = {
      repoRoot,
      dataHome,
      claudeHome: path.join(dataHome, 'claude-home'),
      binDir,
      stateDir,
      baseUrl: 'http://127.0.0.1:8090',
      deskWorkspace: path.join(dataHome, 'desk-workspace'),
      claudeSettingsPath: path.join(dataHome, 'claude-settings.json'),
      cyclePacketPath: '/tmp/poly-testuser-cycle-packet.md',
      riskGuardHookPath: path.join(PKG_DIR, 'hooks', 'poly-risk-guard.cjs'),
      relayHookPath: path.join(PKG_DIR, 'hooks', 'poly-metal-relay.cjs'),
      polyLedgerBin: path.join(binDir, 'poly-ledger'),
      polykitBin: path.join(binDir, 'polykit-metal'),
    };

    materializeRuntimeFiles(cfg, tok);

    expect(fs.statSync(cfg.claudeSettingsPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(cfg.stateDir).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(cfg.claudeHome, '.claude.json'))).toBe(true);
    expect(fs.existsSync(path.join(cfg.deskWorkspace, '.claude', 'agents'))).toBe(false);
    expect(fs.existsSync(path.join(cfg.deskWorkspace, '.claude', 'skills'))).toBe(false);

    const settings = JSON.parse(fs.readFileSync(cfg.claudeSettingsPath, 'utf8'));
    expect(settings.fastMode).toBe(true);
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe(tok);
    expect(settings.env.CLAUDE_CODE_MAX_THINKING_TOKENS).toBe('512');
    expect(settings.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('verifies Claude binary ancestor matching, 4-cycle rotation, and cross-session timestamp isolation in poly-metal-relay.cjs', () => {
    const relayPath = path.join(PKG_DIR, 'hooks', 'poly-metal-relay.cjs');
    const relay = requireCjs(relayPath);

    expect(relay.isClaudeProcessCommand('/opt/homebrew/bin/claude --settings foo')).toBe(true);
    expect(relay.isClaudeProcessCommand('/Users/op/.local/bin/claude-real --model Qwen4')).toBe(true);
    expect(relay.isClaudeProcessCommand('/Users/op/.local/share/claude/versions/2.1.337 --model Qwen4')).toBe(true);
    expect(relay.isClaudeProcessCommand('node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js')).toBe(true);
    expect(relay.isClaudeProcessCommand('caffeinate -i /opt/homebrew/bin/claude')).toBe(false);

    const repoRoot = path.join(tmpDir, 'relay-repo');
    const stateDir = path.join(tmpDir, 'relay-state');
    fs.mkdirSync(path.join(repoRoot, 'data'), { recursive: true });
    const handoffPath = path.join(repoRoot, 'data', 'poly-next-input.json');

    const runStopHook = (sessionId: string, startMs: number) => {
      fs.writeFileSync(
        handoffPath,
        JSON.stringify({
          sessionSeq: 10,
          updatedAtMs: Date.now() + 50,
          lastMode: 'deep-tournament',
          recommendedNextMode: 'watch',
          tradesEnteredLastTurn: 0,
          consecutiveZeroTradeTurns: 1,
          lastSummary: 'Fast-Gate clean',
          firstSafeStep: 'Run watch',
        }),
      );
      const res = spawnSync(
        process.execPath,
        [relayPath],
        {
          input: JSON.stringify({ hook_event_name: 'Stop', session_id: sessionId, last_assistant_message: 'Done' }),
          encoding: 'utf8',
          env: {
            ...process.env,
            POLYKIT_REPO_ROOT: repoRoot,
            POLYKIT_STATE_DIR: stateDir,
            POLYKIT_SESSION_STARTED_AT_MS: String(startMs),
            POLYKIT_DISABLE_ROTATION_KILL: '1',
            POLYKIT_HW_MOCK_JSON: JSON.stringify({
              cpuCount: 10,
              vmPressure: 1,
              swapUsedMb: 200,
              swapTotalMb: 2048,
              load1: 3.0,
              ssdFreeGb: 200,
              thermalThrottled: false,
            }),
          },
        },
      );
      expect(res.status).toBe(0);
      return JSON.parse(res.stdout.trim());
    };

    const tStart = Date.now();
    expect(runStopHook('sess-1', tStart).decision).toBe('block');
    expect(runStopHook('sess-1', tStart).decision).toBe('block');
    expect(runStopHook('sess-1', tStart).decision).toBe('block');
    // 4th cycle triggers clean-session-rotation
    const fourth = runStopHook('sess-1', tStart);
    expect(fourth.continue).toBe(true);
    const tracker = JSON.parse(fs.readFileSync(path.join(stateDir, 'relay-poly.json'), 'utf8'));
    expect(tracker.pausedReason).toBe('clean-session-rotation');
  });
});
