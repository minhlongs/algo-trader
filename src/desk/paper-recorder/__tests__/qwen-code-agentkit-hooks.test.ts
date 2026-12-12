import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);
const CORE_AUTO_DIR = path.resolve(__dirname, '../../../../scripts/core-auto');
const REPO_ROOT = path.resolve(__dirname, '../../../..');

describe('qwen-code AgentKit launcher, PreToolUse safety guard, and relay gate', () => {
  let tmpDir: string;
  let chainFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-code-hooks-test-'));
    chainFile = path.join(tmpDir, 'chain-core.json');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('contains zero hardcoded /Users/<user> paths and resolves main repo root even from a git worktree', async () => {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...walk(full));
        else out.push(full);
      }
      return out;
    };

    for (const file of [...walk(CORE_AUTO_DIR), path.join(REPO_ROOT, 'scripts', 'core-opt-metrics.mjs')]) {
      expect(fs.readFileSync(file, 'utf8'), path.basename(file)).not.toMatch(/\/Users\/[a-zA-Z0-9_-]+/);
    }

    const { resolveQwenCodeConfig } = await import('../../../../scripts/core-auto/qwen-code.mjs');
    const cfg = resolveQwenCodeConfig({});
    expect(cfg.repoRoot).not.toContain('.worktrees/');
    expect(cfg.paperDbPath).toBe(path.join(cfg.repoRoot, 'data', 'paper-trades.db'));
  });

  it('blocks protected mutations & unreviewed main merges, and enforces ak-* skill + code-reviewer', async () => {
    const guardPath = path.join(CORE_AUTO_DIR, 'hooks', 'core-safety-guard.cjs');
    const recorderPath = path.join(CORE_AUTO_DIR, 'hooks', 'ak-step-chain-recorder.cjs');
    const relayPath = path.join(CORE_AUTO_DIR, 'hooks', 'core-auto-relay.cjs');
    const { materializeAgentKitHome } = await import('../../../../scripts/core-auto/qwen-code.mjs');

    const runGuardRes = (payload: unknown, extraEnv: Record<string, string> = {}) =>
      spawnSync(process.execPath, [guardPath], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        // Isolate BOTH chain-path resolvers: the guard prefers QWEN_CODE_CHAIN_PATH
        // over QWEN_CODE_STATE_DIR, so an ambient chain path from the host session
        // would leak into the test and break the reviewer-gate assertions below.
        env: { ...process.env, QWEN_CODE_STATE_DIR: tmpDir, QWEN_CODE_CHAIN_PATH: chainFile, ...extraEnv },
      });
    const runGuard = (payload: unknown, extraEnv: Record<string, string> = {}) =>
      runGuardRes(payload, extraEnv).status;

    expect(runGuard({ tool_name: 'Bash', tool_input: { command: 'sqlite3 data/paper-trades.db "DELETE FROM paper_trades_v3"' } })).toBe(2);
    expect(runGuard({ tool_name: 'Bash', tool_input: { command: 'node -e "fs.writeFileSync(\'data/paper-trades.db\', \'\')"' } })).toBe(2);
    expect(runGuard({ tool_name: 'Bash', tool_input: { command: 'lsof -ti :8090 | xargs kill -9' } })).toBe(2);
    expect(runGuard({ tool_name: 'Bash', tool_input: { command: 'node scripts/polykit-metal/polykit-metal.mjs stop' } })).toBe(2);
    expect(runGuard({ tool_name: 'Edit', tool_input: { file_path: 'scripts/core-auto/hooks/ak-step-chain-recorder.cjs' } })).toBe(2);
    expect(runGuard({ tool_name: 'Edit', tool_input: { file_path: 'scripts/polykit-metal/metal-gateway.mjs' } })).toBe(2);
    expect(runGuard({ tool_name: 'Bash', tool_input: { command: 'node scripts/core-opt-metrics.mjs --wave-packet' } })).toBe(0);

    // Pre-merge gate blocks main merge before code-reviewer, allows after SubagentStop on matching HEAD, and re-blocks after post-review Edit!
    const wtEnv = { QWEN_CODE_WORKTREE: REPO_ROOT };
    const beforeRev = runGuardRes({ tool_name: 'Bash', tool_input: { command: 'git -C "$MAIN_ROOT" merge --ff-only HEAD' } }, wtEnv);
    expect(beforeRev.status).toBe(2);
    expect(beforeRev.stderr).toContain('code-reviewer');

    const recorder = requireCjs(recorderPath);
    recorder.recordChainEvent({ hook_event_name: 'SubagentStop', session_id: 's1', agent_type: 'code-reviewer', cwd: REPO_ROOT }, { chainPath: chainFile });
    const afterRev = runGuardRes({ tool_name: 'Bash', tool_input: { command: 'git -C "$MAIN_ROOT" merge --ff-only HEAD' } }, wtEnv);
    const dirtyCheck = spawnSync('git', ['-C', REPO_ROOT, 'status', '--porcelain', '--', 'src/', 'scripts/'], { encoding: 'utf8' });
    if (String(dirtyCheck.stdout || '').trim()) {
      // Uncommitted local edits reach the clean-worktree OOS gate, proving the SHA-bound code-reviewer gate passed
      expect(afterRev.stderr).not.toContain('code-reviewer');
      expect(afterRev.stderr).toContain('uncommitted');
    } else {
      expect(afterRev.status).toBe(0);
    }

    recorder.recordChainEvent({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Edit', tool_input: {}, cwd: REPO_ROOT }, { chainPath: chainFile });
    const afterEdit = runGuardRes({ tool_name: 'Bash', tool_input: { command: 'git -C "$MAIN_ROOT" merge --ff-only HEAD' } }, wtEnv);
    expect(afterEdit.status).toBe(2);
    expect(afterEdit.stderr).toContain('code-reviewer');

    // Relay Tier-0 check detects PM-01 even if --tier-ran is omitted
    const relay = requireCjs(relayPath);
    const t0 = Date.now();
    const pmHandoff = { updatedAtMs: t0 + 20, kept: true, tierRan: '', completedSummary: 'Fixed PM-01 side inversion' };
    expect(
      relay.verifyAgentKitChain(pmHandoff, { startedAtMs: t0, skillsCalled: [], completedAgents: ['code-reviewer'] }, {}, false, t0).ok,
    ).toBe(false);
    expect(
      relay.verifyAgentKitChain(pmHandoff, { startedAtMs: t0, skillsCalled: ['ak-debug'], completedAgents: ['code-reviewer'] }, {}, false, t0).ok,
    ).toBe(true);

    const alphaHandoff = { updatedAtMs: t0 + 20, kept: true, tierRan: 'Tier 0B', completedSummary: 'Wired ALPHA-01 Weather Oracle' };
    expect(
      relay.verifyAgentKitChain(alphaHandoff, { startedAtMs: t0, skillsCalled: [], completedAgents: ['code-reviewer'] }, {}, false, t0).ok,
    ).toBe(false);
    expect(
      relay.verifyAgentKitChain(alphaHandoff, { startedAtMs: t0, skillsCalled: ['ak-cook'], completedAgents: ['code-reviewer'] }, {}, false, t0).ok,
    ).toBe(true);

    // Post-edit invalidation (completedAgents: [] while agentsSpawned still lists code-reviewer) MUST block relay
    expect(
      relay.verifyAgentKitChain(
        alphaHandoff,
        { startedAtMs: t0, skillsCalled: ['ak-cook'], agentsSpawned: ['code-reviewer'], completedAgents: [], subagentsCompleted: 1 },
        {},
        false,
        t0,
      ).ok,
    ).toBe(false);

    // Explicit IDLE_SLEEP handoff sleeps cleanly even without invoking subprocess
    const idleWake = relay.checkShouldWake(REPO_ROOT, {
      mainRepoRoot: REPO_ROOT,
      handoff: { kept: false, nextTier: 'IDLE_SLEEP' },
    });
    expect(idleWake.shouldWake).toBe(false);
    expect(idleWake.reason).toBe('explicit-idle-sleep-handoff');

    // sleepInterruptible returns immediately when pausePath exists
    const { sleepInterruptible } = await import('../../../../scripts/core-auto/qwen-code.mjs');
    const pauseFile = path.join(tmpDir, 'pause-core');
    fs.writeFileSync(pauseFile, 'paused');
    const tSleep = Date.now();
    await sleepInterruptible(60, pauseFile);
    expect(Date.now() - tSleep).toBeLessThan(500);

    const dataHome = path.join(tmpDir, 'data');
    const cfg = {
      home: os.homedir(),
      repoRoot: REPO_ROOT,
      worktreePath: path.join(tmpDir, 'wt'),
      dataHome,
      binDir: path.join(tmpDir, 'bin'),
      stateDir: tmpDir,
      claudeHome: path.join(dataHome, 'claude-home'),
      claudeSettingsPath: path.join(dataHome, 'claude-settings.json'),
      qwenCodeBin: path.join(tmpDir, 'bin', 'qwen-code'),
      m1GateBin: path.join(tmpDir, 'bin', 'm1-gate'),
      safetyGuardHookPath: guardPath,
      chainRecorderHookPath: recorderPath,
      relayHookPath: relayPath,
      paperDbPath: path.join(tmpDir, 'paper-trades.db'),
      polyHandoffPath: path.join(tmpDir, 'poly-next-input.json'),
      coreHandoffPath: path.join(tmpDir, 'core-next-input.json'),
    };
    materializeAgentKitHome(cfg, { mode: 'test', baseUrl: 'http://127.0.0.1:20129/api', token: 'tok', model: 'qwen4-code', maxContextTokens: '147456' });
    const settings = JSON.parse(fs.readFileSync(cfg.claudeSettingsPath, 'utf8'));
    expect(settings.skillOverrides['poly-desk']).toBe('off');
    expect(settings.skillOverrides['ak-debug']).toBeUndefined();
    expect(settings.claudeMdExcludes).toContain(path.join(cfg.home, 'CLAUDE.md'));
    expect(settings.claudeMdExcludes).toContain(path.join(cfg.home, '.claude', 'CLAUDE.md'));
    expect(settings.claudeMdExcludes).toContain(path.join(cfg.home, '.claude', 'rules', '**'));
    expect(settings.claudeMdExcludes).toContain('**/.claude/rules/team-coordination-rules.md');
    expect(settings.env?.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBeUndefined();
    expect(settings.env?.CLAUDE_CODE_SUBAGENT_EFFORT).toBe('high');
    expect(settings.env?.CLAUDE_CODE_MAX_THINKING_TOKENS).toBe('1536');

    const metalEp = { mode: 'metal', baseUrl: 'http://127.0.0.1:8091', model: 'Qwen4-35B-A3B', maxContextTokens: '65536', token: 'local' };
    materializeAgentKitHome(cfg, metalEp);
    const metalSettings = JSON.parse(fs.readFileSync(cfg.claudeSettingsPath, 'utf8'));
    expect(metalSettings.env?.CLAUDE_CODE_SUBAGENT_EFFORT).toBe('low');
    expect(metalSettings.env?.CLAUDE_CODE_MAX_THINKING_TOKENS).toBe('512');
  });
});
