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

  it('allows safe 2>&1, /dev/null, quoted arrows, and safe-main-merge while blocking mutations, subshell merges, and repeated denied loops', () => {
    const guardPath = path.join(CORE_AUTO_DIR, 'hooks', 'core-safety-guard.cjs');
    const runBash = (command: string, dir = tmpDir) =>
      spawnSync(process.execPath, [guardPath], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
        encoding: 'utf8',
        env: {
          ...process.env,
          QWEN_CODE_STATE_DIR: dir,
          QWEN_CODE_CHAIN_PATH: path.join(dir, 'chain-core.json'),
          QWEN_CODE_WORKTREE: REPO_ROOT,
        },
      });

    const guardMod = requireCjs(guardPath);

    for (const safeCmd of [
      'node scripts/core-opt-metrics.mjs --wave-packet 2>&1 | tail -80',
      'bash -c "node scripts/core-opt-metrics.mjs --wave-packet 2>&1"',
      'node --import tsx scripts/alpha-rd-benchmark.mjs 2>&1 | tail -15',
      'node scripts/core-auto/safe-main-merge.mjs --slot 1 2>&1 | tail -20',
      'node scripts/core-opt-metrics.mjs --json 2>/dev/null | node -e "let d=\'\';process.stdin.on(\'data\',c=>d+=c)"',
      'git status && node scripts/core-auto/safe-main-merge.mjs --slot 1',
      'git commit -m "fix merge bug"',
      'git log --grep="merge" -n 5',
      'node scripts/core-opt-metrics.mjs --json 2>/dev/null | node -e "const f = r => r.source"',
    ]) {
      const r = runBash(safeCmd);
      expect(r.status, `${safeCmd} -> ${r.stderr}`).toBe(0);
    }

    // Direct helper assertions (H2 + R2: trailing paren, quoted -m w/ apostrophe, subshell/brace multi-match, octopus merge)
    expect(guardMod.extractMergeTargetRef('$(git merge qwen4/core-auto)')).toBe('qwen4/core-auto');
    expect(guardMod.extractMergeTargetRef('git merge -m "merge feature" qwen4/core-auto')).toBe('qwen4/core-auto');
    expect(guardMod.extractMergeTargetRef('git merge -m "don\'t break" unapproved-branch')).toBe('unapproved-branch');
    expect(guardMod.extractMergeTargetRefs('echo "git merge approved" && git merge unapproved')).toEqual([
      'approved',
      'unapproved',
    ]);
    expect(guardMod.extractMergeTargetRefs('echo "git merge HEAD" $(git merge unapproved-branch)')).toEqual([
      'HEAD',
      'unapproved-branch',
    ]);
    expect(guardMod.extractMergeTargetRefs('echo "git merge HEAD" { git merge unapproved-branch; }')).toEqual([
      'HEAD',
      'unapproved-branch',
    ]);
    expect(guardMod.extractMergeTargetRefs('git merge --no-ff HEAD unapproved-branch')).toEqual([
      'HEAD',
      'unapproved-branch',
    ]);
    expect(guardMod.extractMergeTargetRefs('"git" merge HEAD "unapproved-branch"')).toEqual([
      'HEAD',
      'unapproved-branch',
    ]);
    expect(guardMod.extractMergeTargetRefs('"git" merge -m "don\'t break" unapproved-branch')).toEqual([
      'unapproved-branch',
    ]);
    expect(guardMod.extractMergeTargetRefs('bash -c "echo ok && git merge qwen4/core-auto" && echo done')).toEqual([
      'qwen4/core-auto',
    ]);
    expect(guardMod.hasUnsafeOutputRedirection('node scripts/core-opt-metrics.mjs --wave-packet 2>&1')).toBe(false);

    // R1: Linear-time ReDoS immunity on repeated -c/-C flags and repeated quotes
    const tRedos = Date.now();
    expect(guardMod.extractMergeTargetRefs(`git ${'-c a=b '.repeat(120)}status`)).toEqual([]);
    expect(guardMod.extractMergeTargetRefs(`git ${'-C /tmp '.repeat(120)}status`)).toEqual([]);
    expect(guardMod.extractMergeTargetRefs(`${'"'.repeat(2000)}x`)).toEqual([]);
    expect(Date.now() - tRedos).toBeLessThan(250);

    // Real shell mutations & adversarial quote/subshell redirection bypasses (C2) MUST stay blocked
    for (const badMut of [
      'echo x > scripts/core-opt-metrics.mjs',
      'echo x 2>&1 >> scripts/core-opt-metrics.mjs',
      'echo x &> scripts/core-opt-metrics.mjs',
      'bash -c "echo x > scripts/core-opt-metrics.mjs"',
      'bash -c "echo x=>scripts/core-opt-metrics.mjs"',
      'bash -e -c "printf x =>scripts/core-opt-metrics.mjs"',
      'bash --norc -c "printf x =>scripts/core-opt-metrics.mjs"',
      '"bash" -c "printf x =>scripts/core-opt-metrics.mjs"',
      '/bin/csh -f -c "echo EXPLOITED =>scripts/core-opt-metrics.mjs"',
      '/bin/tcsh -c "echo EXPLOITED =>scripts/core-opt-metrics.mjs"',
      'printf "printf x =>scripts/core-opt-metrics.mjs\\n" | sh',
      'source <(echo "printf x =>scripts/core-opt-metrics.mjs")',
      'echo "$(printf x =>scripts/core-opt-metrics.mjs)"',
      'echo "`printf x =>scripts/core-opt-metrics.mjs`"',
      'printf x \\"=>scripts/core-opt-metrics.mjs',
      "printf x $'\\''=>scripts/core-opt-metrics.mjs",
      'echo x=>scripts/core-opt-metrics.mjs',
      'ln -sf /tmp/x scripts/core-opt-metrics.mjs',
    ]) {
      const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-mut-'));
      try {
        const r = runBash(badMut, iso);
        expect(r.status, badMut).toBe(2);
        expect(r.stderr, badMut).toContain('Shell mutation');
      } finally {
        fs.rmSync(iso, { recursive: true, force: true });
      }
    }

    // Adversarial git merge bypasses (C1, C3) MUST stay blocked
    for (const badMerge of [
      ' git merge qwen4/core-auto',
      '\tgit merge qwen4/core-auto',
      'GIT_EDITOR=true git merge qwen4/core-auto',
      'GIT_MERGE_AUTOEDIT=no git merge qwen4/core-auto',
      '/usr/bin/git merge qwen4/core-auto',
      'command git merge qwen4/core-auto',
      'exec git merge qwen4/core-auto',
      'env -i git merge qwen4/core-auto',
      'env -u GIT_DIR git merge qwen4/core-auto',
      'env -C /tmp git merge qwen4/core-auto',
      '! git merge qwen4/core-auto',
      'timeout 30 git merge qwen4/core-auto',
      'nice -n 5 git merge qwen4/core-auto',
      '{ git merge qwen4/core-auto; }',
      'if true; then git merge qwen4/core-auto; fi',
      'git --no-optional-locks merge qwen4/core-auto',
      'git -C/tmp/repo merge qwen4/core-auto',
      'git -cmerge.ff=only merge qwen4/core-auto',
      'git -c user.name="Bot User" merge qwen4/core-auto',
      '"git" merge qwen4/core-auto',
      'git "merge" qwen4/core-auto',
      '\\git merge qwen4/core-auto',
      'bash -c "git merge qwen4/core-auto"',
      '$(git merge qwen4/core-auto)',
      'git -C "$(git merge qwen4/core-auto)" merge --abort',
    ]) {
      const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-merge-'));
      try {
        const r = runBash(badMerge, iso);
        expect(r.status, badMerge).toBe(2);
        expect(r.stderr, badMerge).toContain('code-reviewer');
      } finally {
        fs.rmSync(iso, { recursive: true, force: true });
      }
    }

    // H2: Decoy first-match merge cannot smuggle an unapproved second branch past OOS/ref verification
    const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-decoy-'));
    try {
      const decoyChain = path.join(decoyDir, 'chain-core.json');
      const recorder = requireCjs(path.join(CORE_AUTO_DIR, 'hooks', 'ak-step-chain-recorder.cjs'));
      recorder.recordChainEvent({ hook_event_name: 'SubagentStop', session_id: 's1', agent_type: 'code-reviewer', cwd: REPO_ROOT }, { chainPath: decoyChain });
      const decoyRes = runBash('echo "git merge HEAD" && git merge nonexistent-unapproved-branch', decoyDir);
      expect(decoyRes.status).toBe(2);
    } finally {
      fs.rmSync(decoyDir, { recursive: true, force: true });
    }

    // H1: Two denied attempts followed by a remediated valid attempt MUST succeed (denied and allowed counts separated)
    const remediateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-remediate-'));
    try {
      const mergeCmd = 'git merge --ff-only HEAD';
      const d1 = runBash(mergeCmd, remediateDir);
      const d2 = runBash(mergeCmd, remediateDir);
      expect(d1.status).toBe(2);
      expect(d2.status).toBe(2);
      const recorder = requireCjs(path.join(CORE_AUTO_DIR, 'hooks', 'ak-step-chain-recorder.cjs'));
      recorder.recordChainEvent(
        { hook_event_name: 'SubagentStop', session_id: 's1', agent_type: 'code-reviewer', cwd: REPO_ROOT },
        { chainPath: path.join(remediateDir, 'chain-core.json') },
      );
      const okAfterFix = runBash(mergeCmd, remediateDir);
      const dirty = spawnSync('git', ['-C', REPO_ROOT, 'status', '--porcelain', '--', 'src/', 'scripts/'], { encoding: 'utf8' });
      if (!String(dirty.stdout || '').trim()) {
        expect(okAfterFix.status, okAfterFix.stderr).toBe(0);
      } else {
        // With a dirty candidate tree the guard's frozen-OOS gate denies EVERY
        // merge attempt, including the "remediated" one — the remediation the
        // test simulates (a completed reviewer chain) cannot clear a dirty tree.
        // The two prior attempts have already tripped the C6 repeat counter, so
        // asserting the marker is absent here is self-defeating: it can only pass
        // on a clean tree, which is the branch above. Assert the real invariant
        // instead — the merge stays blocked by the pre-merge gate, and the C6
        // marker is appended to that denial rather than replacing it.
        expect(okAfterFix.status, okAfterFix.stderr).toBe(2);
        expect(okAfterFix.stderr).toContain('Cannot run `git merge`');
        expect(okAfterFix.stderr).toContain('C6_REPEAT_TOOL_LOOP');
      }
    } finally {
      fs.rmSync(remediateDir, { recursive: true, force: true });
    }

    // Repeated blocked command MUST escalate to C6_REPEAT_TOOL_LOOP then C6_WAVE_ABORT instead of looping forever
    const loopDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-denied-loop-'));
    try {
      const badCmd = 'echo x > scripts/core-opt-metrics.mjs';
      const r1 = runBash(badCmd, loopDir);
      const r2 = runBash(badCmd, loopDir);
      const r3 = runBash(badCmd, loopDir);
      const r4 = runBash(badCmd, loopDir);
      const r5 = runBash(badCmd, loopDir);
      expect(r1.status).toBe(2);
      expect(r1.stderr).not.toContain('C6_REPEAT_TOOL_LOOP');
      expect(r2.status).toBe(2);
      expect(r3.status).toBe(2);
      expect(r3.stderr).toContain('Shell mutation');
      expect(r3.stderr).toContain('C6_REPEAT_TOOL_LOOP');
      expect(r4.status).toBe(2);
      expect(r5.status).toBe(2);
      expect(r5.stderr).toContain('C6_WAVE_ABORT');
      expect(fs.existsSync(path.join(loopDir, 'wave-abort.json'))).toBe(true);
    } finally {
      fs.rmSync(loopDir, { recursive: true, force: true });
    }
  });
});
