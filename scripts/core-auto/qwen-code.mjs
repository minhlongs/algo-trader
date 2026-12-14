#!/usr/bin/env node
/**
 * qwen-code.mjs — Portable AgentKit Engineer (ak v3.4) Closed-Loop Quant R&D Launcher.
 *
 * Separates responsibilities strictly from `polykit-metal` (`qwen-poly`):
 * - `qwen-poly` (`polykit-metal`): Ultra-lean (~2.4k-token) Bash-only Polymarket trader.
 * - `qwen-code` (`qwen-code.mjs`): Full AgentKit Engineer (`ak-debug`, `ak-fix`, `ak-cook`,
 *   `ak-test`, `ak-code-review` + `quant-engineer`, `risk-officer`, `code-reviewer`, `debugger`)
 *   running in isolated worktree `.worktrees/qwen4-core-auto`, reading `qwen-poly`'s live
 *   `data/paper-trades.db` (`READ-ONLY`) to diagnose and fix real quant/execution defects.
 *
 * Commands:
 *   qwen-code doctor [--json]           Verify AgentKit skills/agents, worktree, ledger & endpoint
 *   qwen-code setup                     Provision worktree, curated AgentKit claude-home & shims
 *   qwen-code ui [--open-terminal]      Launch autonomous /core-auto Claude Code TUI (/fast ON)
 *   qwen-code stop                      Cleanly pause and stop the qwen-code optimization loop
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveMainRepoRoot(startDir = __dirname) {
  try {
    const commonGit = execFileSync('git', ['-C', startDir, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.dirname(path.resolve(startDir, commonGit));
  } catch {
    return path.resolve(startDir, '..', '..');
  }
}

const DEFAULT_REPO_ROOT = resolveMainRepoRoot(__dirname);

export const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1,192.168.0.0/16,10.0.0.0/8,*.local';

export const CURATED_AK_SKILLS = [
  'ak-debug',
  'ak-fix',
  'ak-cook',
  'ak-test',
  'ak-code-review',
  'ak-plan',
  'ak-scenario',
  'ak-scout',
  'ak-problem-solving',
  'ak-security',
  'ak-research',
  'ak-ask',
  'ak-explain',
  'ak-common',
  'ak-autoresearch',
  'ak-deep-swe',
  'ak-handoff',
  'ak-sequential-thinking',
];

export const CURATED_AK_AGENTS = [
  'debugger.md',
  'planner.md',
  'fullstack-developer.md',
  'tester.md',
  'code-reviewer.md',
  'code-simplifier.md',
  'explore.md',
  'researcher.md',
  'scout.md',
  'quant-engineer.md',
  'quant-researcher.md',
  'risk-officer.md',
  'backtesting-engineer.md',
  'market-data-specialist.md',
];

// Disable non-quant/UI/marketing project skills and trading-only `poly-desk` so AgentKit R&D stays laser-focused
const OFF_PROJECT_SKILLS = [
  'poly-desk',
  'trading-execution',
  'trading-sre',
  'git',
  'mekong-harness',
  'agent-browser',
  'ai-artist',
  'ai-multimodal',
  'better-auth',
  'bootstrap',
  'chrome-devtools',
  'copywriting',
  'databases',
  'devops',
  'document-skills',
  'frontend-design',
  'frontend-development',
  'google-adk-python',
  'kanban',
  'markdown-novel-viewer',
  'mcp-builder',
  'mcp-management',
  'media-processing',
  'mermaidjs-v11',
  'mintlify',
  'mobile-development',
  'payment-integration',
  'plans-kanban',
  'preview',
  'raas-packaging',
  'react-best-practices',
  'remotion',
  'repomix',
  'shader',
  'shopify',
  'skill-creator',
  'tanstack',
  'team',
  'template-skill',
  'threejs',
  'ui-styling',
  'ui-ux-pro-max',
  'use-mcp',
  'web-design-guidelines',
  'web-frameworks',
  'web-testing',
];

export function shQuote(val) {
  return `'${String(val).replace(/'/g, "'\\''")}'`;
}

function buildNoProxyValue(existing = '') {
  const required = LOOPBACK_NO_PROXY.split(',');
  const current = String(existing || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of required) {
    if (!current.includes(item)) current.push(item);
  }
  return current.join(',');
}

process.env.NO_PROXY = buildNoProxyValue(process.env.NO_PROXY || process.env.no_proxy || '');
process.env.no_proxy = process.env.NO_PROXY;

function safeUsername() {
  try {
    return (os.userInfo().username || 'op').replace(/[^a-zA-Z0-9._-]/g, '_');
  } catch {
    return 'op';
  }
}

export function resolveQwenCodeConfig(env = process.env, slotOverride = null) {
  const home = os.homedir();
  const username = safeUsername();
  const rawSlot = slotOverride !== null && slotOverride !== undefined ? slotOverride : env.QWEN_CODE_SLOT;
  const parsedSlot = Number(rawSlot);
  const slot = Number.isInteger(parsedSlot) && parsedSlot >= 1 && parsedSlot <= 8 ? parsedSlot : 1;
  const repoRoot = path.resolve(env.QWEN_CODE_REPO_ROOT || DEFAULT_REPO_ROOT);
  const baseDataHome = path.resolve(
    env.QWEN_CODE_DATA_HOME || path.join(home, '.local', 'share', 'qwen-code'),
  );
  const dataHome = slot === 1 ? baseDataHome : path.join(baseDataHome, `slot-${slot}`);
  const binDir = path.resolve(env.QWEN_CODE_BIN_DIR || path.join(home, '.local', 'bin'));
  const baseStateDir = path.resolve(
    env.QWEN_CODE_STATE_DIR || path.join(os.tmpdir(), `qwen-code-${username}`),
  );
  const stateDir = slot === 1 || env.QWEN_CODE_STATE_DIR ? baseStateDir : path.join(baseStateDir, `slot-${slot}`);
  const defaultWorktree =
    slot === 1
      ? path.join(repoRoot, '.worktrees', 'qwen4-core-auto')
      : path.join(repoRoot, '.worktrees', `qwen4-core-auto-${slot}`);
  const worktreePath = path.resolve(env.QWEN_CODE_WORKTREE || defaultWorktree);
  const worktreeBranch = env.QWEN_CODE_BRANCH || (slot === 1 ? 'qwen4/core-auto' : `qwen4/core-auto-${slot}`);
  const coreHandoffPath =
    env.CORE_HANDOFF_PATH ||
    path.join(repoRoot, 'data', slot === 1 ? 'core-next-input.json' : `core-next-input.slot-${slot}.json`);

  return {
    slot,
    home,
    username,
    repoRoot,
    worktreePath,
    worktreeBranch,
    dataHome,
    binDir,
    stateDir,
    leaseRootDir: baseStateDir,
    claudeHome: path.join(dataHome, 'claude-home'),
    claudeSettingsPath: path.join(dataHome, 'claude-settings.json'),
    qwenCodeBin: path.join(binDir, 'qwen-code'),
    m1GateBin: path.join(binDir, 'm1-gate'),
    safetyGuardHookPath: path.join(__dirname, 'hooks', 'core-safety-guard.cjs'),
    chainRecorderHookPath: path.join(__dirname, 'hooks', 'ak-step-chain-recorder.cjs'),
    relayHookPath: path.join(__dirname, 'hooks', 'core-auto-relay.cjs'),
    uiPidPath: path.join(stateDir, 'qwen-code-ui.pid'),
    pausePath: path.join(stateDir, 'pause-core'),
    trackerPath: path.join(stateDir, 'relay-core.json'),
    chainPath: path.join(stateDir, 'chain-core.json'),
    paperDbPath: path.join(repoRoot, 'data', 'paper-trades.db'),
    polyHandoffPath: path.join(repoRoot, 'data', 'poly-next-input.json'),
    coreHandoffPath,
  };
}

function assertNotSymlink(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Security violation: refusing to write through symlink "${filePath}".`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function ensureSecureDir(dirPath) {
  assertNotSymlink(dirPath);
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
}

function writeSecureFile(filePath, content, mode = 0o600) {
  ensureSecureDir(path.dirname(filePath));
  assertNotSymlink(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

function ensureGitExcludeNeverIndex(repoPath) {
  try {
    const chk = spawnSync('git', ['-C', repoPath, 'check-ignore', '-q', '.metadata_never_index'], {
      stdio: 'ignore',
    });
    if (chk.status === 0) return;
    const rev = spawnSync('git', ['-C', repoPath, 'rev-parse', '--git-path', 'info/exclude'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (rev.status !== 0 || !rev.stdout.trim()) return;
    const excludePath = path.resolve(repoPath, rev.stdout.trim());
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const cur = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    if (!cur.split('\n').some((ln) => ln.trim() === '.metadata_never_index')) {
      const prefix = cur && !cur.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}.metadata_never_index\n`, 'utf8');
    }
  } catch {
    // Non-fatal
  }
}

function touchNeverIndex(dirPath, isGitDir = false) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    if (isGitDir) ensureGitExcludeNeverIndex(dirPath);
    const marker = path.join(dirPath, '.metadata_never_index');
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, '', 'utf8');
  } catch {
    // Non-fatal
  }
}

function whichSync(binName, extraDirs = []) {
  const dirs = [...extraDirs, ...(process.env.PATH || '').split(path.delimiter)].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue
    }
  }
  return '';
}

export function resolveClaudeBin(cfg) {
  if (process.env.QWEN_CODE_CLAUDE_BIN && fs.existsSync(process.env.QWEN_CODE_CLAUDE_BIN)) {
    return path.resolve(process.env.QWEN_CODE_CLAUDE_BIN);
  }
  const realCandidate = path.join(cfg.home, '.local', 'bin', 'claude-real');
  const pathClaude = whichSync('claude', [
    path.join(cfg.home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]);
  if (pathClaude) {
    try {
      const st = fs.statSync(pathClaude);
      if (st.size < 16384 && fs.existsSync(realCandidate)) {
        const head = fs.readFileSync(pathClaude, 'utf8').slice(0, 2048);
        if (head.includes('claude-real') || head.includes('claude-orca-fast')) {
          return realCandidate;
        }
      }
    } catch {
      // Fall through
    }
    return pathClaude;
  }
  if (fs.existsSync(realCandidate)) return realCandidate;
  return '';
}

function probeTcpPort(host, port, timeoutMs = 900) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function readExistingOmniCredentials(home) {
  const candidates = [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'profiles', 'qwen4-colab', 'settings.json'),
  ];
  for (const fp of candidates) {
    try {
      if (!fs.existsSync(fp)) continue;
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const env = parsed?.env || {};
      const baseUrl = String(env.ANTHROPIC_BASE_URL || '').trim();
      const token = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
      if (baseUrl && token && baseUrl.includes('20129')) {
        return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
      }
    } catch {
      // Continue
    }
  }
  return null;
}

export async function resolveBackendEndpoint(cfg, env = process.env, probeFn = probeTcpPort) {
  if (env.QWEN_CODE_BASE_URL && env.QWEN_CODE_AUTH_TOKEN) {
    return {
      mode: 'explicit-env',
      baseUrl: env.QWEN_CODE_BASE_URL.replace(/\/+$/, ''),
      token: env.QWEN_CODE_AUTH_TOKEN.trim(),
      model: env.QWEN_CODE_MODEL || 'qwen4-code',
      maxContextTokens: env.QWEN_CODE_MAX_CONTEXT_TOKENS || '65536',
    };
  }

  // Strict GPU isolation: ALL qwen-code slots are Colab-only via OmniRoute `:20129` (`qwen4-code`).
  // Never fall back to Local M1 Max Metal `:8091` (reserved 100% exclusively for `qwen-poly`).
  // Slot 1 solo owns the full 131k Colab L4 unified KV pool (~100k autocompact); Slot 2+ stays compact at 65k.
  const defaultMaxCtx = Number(cfg.slot || 1) === 1 ? '131072' : '65536';
  const omni = readExistingOmniCredentials(cfg.home);
  if (omni && (await probeFn('127.0.0.1', 20129))) {
    return {
      mode: 'colab-omniroute-20129',
      baseUrl: omni.baseUrl,
      token: omni.token,
      model: 'qwen4-code',
      maxContextTokens: env.QWEN_CODE_MAX_CONTEXT_TOKENS || defaultMaxCtx,
    };
  }

  if (omni) {
    return {
      mode: 'colab-omniroute-20129-configured',
      baseUrl: omni.baseUrl,
      token: omni.token,
      model: 'qwen4-code',
      maxContextTokens: env.QWEN_CODE_MAX_CONTEXT_TOKENS || defaultMaxCtx,
    };
  }

  throw new Error(
    'No Colab OmniRoute (:20129) credentials found for qwen-code (Local Metal :8091 is strictly reserved for qwen-poly).',
  );
}

export function resolveReasoningConfig(endpoint, env = process.env) {
  const mode = String(endpoint?.mode || '').toLowerCase();
  const baseUrl = String(endpoint?.baseUrl || '').toLowerCase();
  const isMetal = mode === 'metal' || baseUrl.includes(':8090') || baseUrl.includes(':8091');
  const effort = String(env.QWEN_CODE_EFFORT || (isMetal ? 'low' : 'high')).trim() || 'high';
  const maxThinkingTokens = String(
    env.QWEN_CODE_MAX_THINKING_TOKENS || (isMetal ? '512' : '1536'),
  ).trim();
  return { effort, maxThinkingTokens };
}

export function ensureWorktree(cfg) {
  touchNeverIndex(cfg.repoRoot, true);
  fs.mkdirSync(path.dirname(cfg.worktreePath), { recursive: true });
  touchNeverIndex(path.dirname(cfg.worktreePath), false);

  if (!fs.existsSync(path.join(cfg.worktreePath, '.git'))) {
    const branchExists =
      spawnSync('git', ['-C', cfg.repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${cfg.worktreeBranch}`])
        .status === 0;
    const args = branchExists
      ? ['-C', cfg.repoRoot, 'worktree', 'add', cfg.worktreePath, cfg.worktreeBranch]
      : ['-C', cfg.repoRoot, 'worktree', 'add', '-b', cfg.worktreeBranch, cfg.worktreePath, 'main'];
    const res = spawnSync('git', args, { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`Failed to create worktree ${cfg.worktreePath}: ${res.stderr || res.stdout}`);
    }
  }

  touchNeverIndex(cfg.worktreePath, true);
  // Fast-forward worktree to `main` if clean
  const dirty = spawnSync('git', ['-C', cfg.worktreePath, 'status', '--porcelain', '--untracked-files=no'], {
    encoding: 'utf8',
  }).stdout.trim();
  if (!dirty) {
    spawnSync('git', ['-C', cfg.worktreePath, 'merge', '--ff-only', 'main'], { stdio: 'ignore' });
  }
}

export function materializeAgentKitHome(cfg, endpoint) {
  ensureSecureDir(cfg.dataHome);
  touchNeverIndex(cfg.dataHome, false);
  ensureSecureDir(cfg.stateDir);
  fs.mkdirSync(cfg.binDir, { recursive: true });

  ensureSecureDir(cfg.claudeHome);
  touchNeverIndex(cfg.claudeHome, false);
  const trustedEntry = {
    hasTrustDialogAccepted: true,
    hasTrustDialogHooksAccepted: true,
    hasClaudeMdExternalIncludesApproved: false,
    hasClaudeMdExternalIncludesWarningShown: true,
  };
  const claudeJsonPath = path.join(cfg.claudeHome, '.claude.json');
  let existingClaudeJson = {};
  try {
    if (fs.existsSync(claudeJsonPath)) {
      existingClaudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')) || {};
    }
  } catch {
    existingClaudeJson = {};
  }
  const mergedClaudeJson = {
    ...existingClaudeJson,
    hasCompletedOnboarding: true,
    theme: existingClaudeJson.theme || 'dark',
    numStartups: Math.max(5, Number(existingClaudeJson.numStartups || 0)),
    projects: {
      ...(existingClaudeJson.projects || {}),
      [cfg.repoRoot]: { ...(existingClaudeJson.projects?.[cfg.repoRoot] || {}), ...trustedEntry },
      [cfg.worktreePath]: { ...(existingClaudeJson.projects?.[cfg.worktreePath] || {}), ...trustedEntry },
    },
  };
  writeSecureFile(claudeJsonPath, `${JSON.stringify(mergedClaudeJson, null, 2)}\n`, 0o600);

  // 1. Link curated AgentKit Engineer (`ak-*`) skills into claude-home/skills
  const targetSkillsDir = path.join(cfg.claudeHome, 'skills');
  fs.mkdirSync(targetSkillsDir, { recursive: true });
  const skillSources = [
    path.join(cfg.home, '.claude', 'skills'),
    path.join(cfg.home, '.gemini', 'config', 'plugins', 'agentkit-engineer', 'skills'),
  ];

  const linkedSkills = [];
  for (const skillName of CURATED_AK_SKILLS) {
    const dest = path.join(targetSkillsDir, skillName);
    try {
      const st = fs.lstatSync(dest);
      if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(dest);
      else if (st.isDirectory()) fs.rmSync(dest, { recursive: true, force: true });
    } catch {
      // Doesn't exist
    }
    for (const srcRoot of skillSources) {
      const candidate = path.join(srcRoot, skillName);
      if (fs.existsSync(path.join(candidate, 'SKILL.md')) || fs.existsSync(candidate)) {
        fs.symlinkSync(candidate, dest, 'dir');
        linkedSkills.push(skillName);
        break;
      }
    }
  }

  // 2. Link full AgentKit specialist `.md` agents into claude-home/agents (NO 3-line stub overrides!)
  const targetAgentsDir = path.join(cfg.claudeHome, 'agents');
  fs.mkdirSync(targetAgentsDir, { recursive: true });
  const agentSources = [
    path.join(cfg.home, '.claude', 'agents'),
    path.join(cfg.home, '.gemini', 'config', 'plugins', 'agentkit-engineer', 'agents'),
    path.join(cfg.repoRoot, '.claude', 'agents'),
  ];

  const linkedAgents = [];
  for (const agentFile of CURATED_AK_AGENTS) {
    const dest = path.join(targetAgentsDir, agentFile);
    try {
      const st = fs.lstatSync(dest);
      if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(dest);
    } catch {
      // Doesn't exist
    }
    for (const srcRoot of agentSources) {
      const candidate = path.join(srcRoot, agentFile);
      if (fs.existsSync(candidate)) {
        fs.symlinkSync(candidate, dest, 'file');
        linkedAgents.push(agentFile);
        break;
      }
    }
  }

  // 3. Materialize 0600 claude-settings.json with AgentKit enabled + safety/chain/relay hooks
  const nodeBin = process.execPath;
  const cmdSafety = `${shQuote(nodeBin)} ${shQuote(cfg.safetyGuardHookPath)}`;
  const cmdChain = `${shQuote(nodeBin)} ${shQuote(cfg.chainRecorderHookPath)}`;
  const cmdRelay = `${shQuote(nodeBin)} ${shQuote(cfg.relayHookPath)}`;

  const skillOverrides = {};
  for (const offName of OFF_PROJECT_SKILLS) {
    skillOverrides[offName] = 'off';
  }

  const reasoning = resolveReasoningConfig(endpoint);
  const settings = {
    $schema: 'https://json.schemastore.org/claude-code-settings.json',
    model: endpoint.model,
    fastMode: true,
    fastModePerSessionOptIn: false,
    skipDangerousModePermissionPrompt: true,
    disableBundledSkills: true,
    promptSuggestionEnabled: false,
    awaySummaryEnabled: false,
    precomputeCompactionEnabled: false,
    idleCompaction: false,
    claudeMdExcludes: [
      ...(cfg.home
        ? [
            path.join(cfg.home, 'CLAUDE.md'),
            path.join(cfg.home, 'CLAUDE.local.md'),
            path.join(cfg.home, '.claude', 'CLAUDE.md'),
            path.join(cfg.home, '.claude', 'rules', '**'),
          ]
        : []),
      '**/.claude/rules/team-coordination-rules.md',
    ],
    permissions: {
      allow: [
        'Bash(*)',
        'Edit',
        'Write',
        'Read',
        'Grep',
        'Glob',
        'MultiEdit(*)',
        'Agent(*)',
        'Task(*)',
        'Skill(*)',
        'TodoWrite',
        'TodoRead',
        'TaskCreate',
        'TaskUpdate',
        'TaskList',
        'TaskGet',
        'ToolSearch',
      ],
      defaultMode: 'bypassPermissions',
    },
    env: {
      ANTHROPIC_BASE_URL: endpoint.baseUrl,
      ANTHROPIC_AUTH_TOKEN: endpoint.token,
      NO_PROXY: LOOPBACK_NO_PROXY,
      no_proxy: LOOPBACK_NO_PROXY,
      ANTHROPIC_MODEL: endpoint.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: endpoint.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: endpoint.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: endpoint.model,
      CLAUDE_CODE_SUBAGENT_MODEL: endpoint.model,
      QWEN_CODE_SLOT: String(cfg.slot),
      QWEN_CODE_REPO_ROOT: cfg.repoRoot,
      QWEN_CODE_WORKTREE: cfg.worktreePath,
      QWEN_CODE_BRANCH: cfg.worktreeBranch,
      QWEN_CODE_STATE_DIR: cfg.stateDir,
      QWEN_CODE_LEASE_DIR: cfg.leaseRootDir,
      QWEN_CODE_CHAIN_PATH: cfg.chainPath,
      QWEN_CODE_TRACKER_PATH: cfg.trackerPath,
      PAPER_TRADES_DB: cfg.paperDbPath,
      POLY_HANDOFF_PATH: cfg.polyHandoffPath,
      CORE_HANDOFF_PATH: cfg.coreHandoffPath,
      CLAUDE_CODE_DISABLE_THINKING: '0',
      CLAUDE_CODE_MAX_THINKING_TOKENS: reasoning.maxThinkingTokens,
      CLAUDE_CODE_SUBAGENT_EFFORT: reasoning.effort,
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0',
      CLAUDE_CODE_ENABLE_TASKS: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1',
      CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES: '0',
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
      CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
      CLAUDE_CODE_NORMALIZE_PREFIX_CACHE: '1',
      CLAUDE_CODE_PLAIN_DELTA_FAST_PATH: '1',
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(process.env.QWEN_CODE_MAX_OUTPUT_TOKENS || '8192'),
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(
        process.env.QWEN_CODE_MAX_CONTEXT_TOKENS || (Number(cfg.slot || 1) === 1 ? '131072' : '65536'),
      ),
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(
        Math.min(
          85,
          Math.max(
            25,
            Math.round(
              ((Number(process.env.QWEN_CODE_AUTO_COMPACT_WINDOW || (Number(cfg.slot || 1) === 1 ? 112000 : 52000)) ||
                (Number(cfg.slot || 1) === 1 ? 112000 : 52000)) /
                Math.max(
                  1,
                  Number(process.env.QWEN_CODE_MAX_CONTEXT_TOKENS || (Number(cfg.slot || 1) === 1 ? 131072 : 65536)) ||
                    (Number(cfg.slot || 1) === 1 ? 131072 : 65536),
                )) *
                100,
            ),
          ),
        ),
      ),
      CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: '1000',
      CLAUDE_CODE_MODEL_CAPABILITIES:
        'qwen4*=fast_mode,effort,xhigh_effort,adaptive_thinking,lean_prompt;Qwen4*=fast_mode,effort,xhigh_effort,adaptive_thinking,lean_prompt',
      CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: '1',
      CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS: '1',
    },
    hooks: {
      PreToolUse: [
        {
          matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|Agent|Task',
          hooks: [{ type: 'command', command: cmdSafety }],
        },
      ],
      SessionStart: [{ hooks: [{ type: 'command', command: cmdChain }] }],
      PostToolUse: [
        {
          matcher: 'Skill|TodoWrite|TaskCreate|TaskUpdate|Agent|Task|Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell',
          hooks: [{ type: 'command', command: cmdChain }],
        },
      ],
      SubagentStart: [{ hooks: [{ type: 'command', command: cmdChain }] }],
      SubagentStop: [{ hooks: [{ type: 'command', command: cmdChain }] }],
      Stop: [{ hooks: [{ type: 'command', command: cmdRelay }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: cmdRelay }] }],
    },
    skillOverrides,
    enabledPlugins: {
      'code-review@claude-plugins-official': false,
      'commit-commands@claude-plugins-official': false,
      'github@claude-plugins-official': false,
      'playwright@claude-plugins-official': false,
      'typescript-lsp@claude-plugins-official': false,
    },
  };
  writeSecureFile(cfg.claudeSettingsPath, `${JSON.stringify(settings, null, 2)}\n`, 0o600);

  // 4. Ensure ~/.local/bin/qwen-code and ~/.local/bin/m1-gate shims exist
  const canonicalScript = path.join(cfg.repoRoot, 'scripts', 'core-auto', 'qwen-code.mjs');
  const shimTargetScript = fs.existsSync(canonicalScript) ? canonicalScript : __filename;
  const qwenCodeShim = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `exec ${shQuote(nodeBin)} --no-warnings ${shQuote(shimTargetScript)} "$@"`,
    '',
  ].join('\n');
  assertNotSymlink(cfg.qwenCodeBin);
  fs.writeFileSync(cfg.qwenCodeBin, qwenCodeShim, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(cfg.qwenCodeBin, 0o755);

  if (!fs.existsSync(cfg.m1GateBin)) {
    assertNotSymlink(cfg.m1GateBin);
    const gateShim = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'export PATH="$HOME/.local/bin:$HOME/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
      'if command -v ak >/dev/null 2>&1; then',
      '  exec /usr/bin/nice -n 10 ak host gate -- "$@"',
      'else',
      '  exec /usr/bin/nice -n 10 "$@"',
      'fi',
      '',
    ].join('\n');
    fs.writeFileSync(cfg.m1GateBin, gateShim, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(cfg.m1GateBin, 0o755);
  }

  return { linkedSkills, linkedAgents };
}

async function cmdDoctor(cfg, jsonMode = false) {
  let endpoint = {
    mode: 'offline',
    baseUrl: null,
    model: 'qwen4-code',
    maxContextTokens: '147456',
    error: null,
  };
  try {
    endpoint = { ...(await resolveBackendEndpoint(cfg)), error: null };
  } catch (err) {
    endpoint.error = String(err?.message || err);
  }
  const claudeBin = resolveClaudeBin(cfg);
  const akBin = whichSync('ak', [path.join(cfg.home, '.local', 'bin'), path.join(cfg.home, 'bin'), '/opt/homebrew/bin']);
  let akVersion = '';
  if (akBin) {
    try {
      akVersion = execFileSync(akBin, ['--version'], { encoding: 'utf8', timeout: 2000 }).trim();
    } catch {
      akVersion = 'installed';
    }
  }
  const skillsDir = path.join(cfg.claudeHome, 'skills');
  const agentsDir = path.join(cfg.claudeHome, 'agents');
  const activeAkSkills = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).sort() : [];
  const activeAkAgents = fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir).sort() : [];

  let m1GateStatus = 'missing';
  let m1GateWarning = null;
  try {
    const st = fs.lstatSync(cfg.m1GateBin);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(cfg.m1GateBin);
      if (/orca-gate/.test(target)) {
        m1GateStatus = `symlink->${target}`;
        m1GateWarning = 'm1-gate is symlinked to orca-gate (bypasses nice/taskpolicy/semaphore; may starve qwen-poly :8090)';
      } else {
        m1GateStatus = `symlink->${target}`;
      }
    } else {
      m1GateStatus = 'standalone';
    }
  } catch {
    m1GateStatus = 'missing';
  }

  const report = {
    repoRoot: cfg.repoRoot,
    worktreePath: cfg.worktreePath,
    worktreeReady: fs.existsSync(path.join(cfg.worktreePath, '.git')),
    paperDbExists: fs.existsSync(cfg.paperDbPath),
    akCli: akVersion || null,
    claudeBin: claudeBin || null,
    m1GateStatus,
    m1GateWarning,
    endpoint: {
      mode: endpoint.mode,
      baseUrl: endpoint.baseUrl,
      model: endpoint.model,
      maxContextTokens: endpoint.maxContextTokens,
    },
    curatedAgentKit: {
      skillsCount: activeAkSkills.length,
      skills: activeAkSkills,
      agentsCount: activeAkAgents.length,
      agents: activeAkAgents,
    },
  };

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  console.log('=== QWEN-CODE AGENTKIT R&D DOCTOR ===');
  console.log(`Master Repo       : ${cfg.repoRoot}`);
  console.log(`Isolated Worktree : ${cfg.worktreePath} (${report.worktreeReady ? 'READY' : 'NOT CREATED YET'})`);
  console.log(`Live Trade Ledger : ${cfg.paperDbPath} (${report.paperDbExists ? 'CONNECTED READ-ONLY' : 'EMPTY/NEW'})`);
  console.log(`AgentKit CLI (ak) : ${akVersion || 'MISSING'}`);
  console.log(`Claude Code CLI   : ${claudeBin || 'MISSING'}`);
  console.log(`M1 Gate Wrapper   : ${m1GateStatus}${m1GateWarning ? ` [WARN: ${m1GateWarning}]` : ''}`);
  console.log(`LLM Endpoint      : ${endpoint.mode} (${endpoint.baseUrl}, model=${endpoint.model}, ctx=${endpoint.maxContextTokens})`);
  console.log(`Unlocked ak-*     : ${activeAkSkills.length} skills (${activeAkSkills.join(', ') || 'run setup'})`);
  console.log(`Specialist Agents : ${activeAkAgents.length} global + repo quant agents`);
}

async function cmdSetup(cfg) {
  ensureWorktree(cfg);
  const endpoint = await resolveBackendEndpoint(cfg);
  const { linkedSkills, linkedAgents } = materializeAgentKitHome(cfg, endpoint);
  console.log(
    `[qwen-code] Provisioned AgentKit R&D worktree (${linkedSkills.length} ak-* skills, ${linkedAgents.length} specialist agents, endpoint=${endpoint.mode}).`,
  );
  await cmdDoctor(cfg, false);
}

function cmdStop(cfg, stopAll = false) {
  writeSecureFile(cfg.pausePath, `stopped ${new Date().toISOString()}\n`, 0o600);
  if (cfg.uiPidPath && fs.existsSync(cfg.uiPidPath)) {
    const uiPid = Number(fs.readFileSync(cfg.uiPidPath, 'utf8').trim());
    if (Number.isInteger(uiPid) && uiPid > 1) {
      try {
        const cmd = execFileSync('ps', ['-p', String(uiPid), '-o', 'command='], { encoding: 'utf8' }).trim();
        if (/qwen-code\.mjs/.test(cmd)) process.kill(uiPid, 'SIGTERM');
      } catch {
        // Ignore
      }
    }
    try {
      fs.unlinkSync(cfg.uiPidPath);
    } catch {
      // Ignore
    }
  }
  const escapedSettings = cfg.claudeSettingsPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  spawnSync('pkill', ['-TERM', '-f', escapedSettings], { stdio: 'ignore' });
  if (stopAll) {
    spawnSync('pkill', ['-TERM', '-f', '(^|/)qwen-code(\\.mjs)?[[:space:]]+ui([[:space:]]|$)'], { stdio: 'ignore' });
  }
  console.log(`[qwen-code] Paused and stopped qwen-code slot ${cfg.slot}${stopAll ? ' (+ all slots)' : ''}.`);
}

export function checkWakeStatus(cfg) {
  const defaultPollSec = Math.max(30, Number(process.env.QWEN_CODE_IDLE_POLL_SEC) || 180);
  if (process.env.QWEN_CODE_FORCE_WAKE === '1') {
    return { shouldWake: true, reason: 'forced-by-env', nextMissionId: null, idleSleepSec: defaultPollSec };
  }
  const metricsScript = path.join(cfg.worktreePath, 'scripts', 'core-opt-metrics.mjs');
  if (!fs.existsSync(metricsScript)) {
    return { shouldWake: true, reason: 'metrics-script-missing', nextMissionId: null, idleSleepSec: defaultPollSec };
  }
  try {
    const raw = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        metricsScript,
        '--should-wake',
        '--json',
        '--slot',
        String(cfg.slot || 1),
        '--owner-pid',
        String(process.pid),
        '--db',
        cfg.paperDbPath,
        '--poly-handoff',
        cfg.polyHandoffPath,
      ],
      {
        cwd: cfg.worktreePath,
        env: { ...process.env, QWEN_CODE_SLOT: String(cfg.slot || 1), QWEN_CODE_LEASE_DIR: cfg.leaseRootDir },
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    const parsed = JSON.parse(raw);
    return {
      shouldWake: Boolean(parsed?.shouldWake),
      reason: String(parsed?.reason || 'unknown'),
      nextMissionId: parsed?.nextMissionId || null,
      idleSleepSec: Math.max(30, Number(parsed?.idleSleepSec) || defaultPollSec),
    };
  } catch {
    return { shouldWake: false, reason: 'wake-probe-error-sleep', nextMissionId: null, idleSleepSec: defaultPollSec };
  }
}

export async function sleepInterruptible(totalSec, pausePath) {
  const endMs = Date.now() + Math.max(1, totalSec) * 1000;
  while (Date.now() < endMs && !fs.existsSync(pausePath)) {
    const remaining = endMs - Date.now();
    await new Promise((r) => setTimeout(r, Math.min(5000, Math.max(100, remaining))));
  }
}

export function classifyCoreWaveExit({
  pausedReason,
  consecutiveRecoverableBreakers = 0,
  maxRecoverableBreakers = 3,
}) {
  if (
    pausedReason === 'hardware-emergency-low-disk' ||
    pausedReason === 'fast-fail-circuit-breaker'
  ) {
    return { action: 'halt', nextConsecutive: consecutiveRecoverableBreakers };
  }
  if (
    pausedReason === 'max-stale-handoff-retries-exceeded' ||
    pausedReason === 'max-chain-retries-exceeded'
  ) {
    const nextConsecutive = consecutiveRecoverableBreakers + 1;
    return {
      action: nextConsecutive >= maxRecoverableBreakers ? 'halt' : 'rotate-recover',
      nextConsecutive,
    };
  }
  if (pausedReason === 'clean-session-rotation') {
    return { action: 'rotate-clean', nextConsecutive: 0 };
  }
  return { action: 'continue', nextConsecutive: 0 };
}

export function findRunningQwenCodeUiPid(pidPath, selfPid = process.pid) {
  if (!pidPath || !fs.existsSync(pidPath)) return null;
  try {
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid) return null;
    process.kill(pid, 0);
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    if (/qwen-code\.mjs\b.*\bui\b/.test(cmd)) return pid;
    return null;
  } catch {
    return null;
  }
}

async function cmdUi(cfg, openTerminal = false) {
  const existingPid = findRunningQwenCodeUiPid(cfg.uiPidPath);
  if (existingPid) {
    console.log(`[qwen-code] Slot ${cfg.slot} UI already running (PID ${existingPid}); refusing duplicate launch.`);
    return;
  }
  ensureWorktree(cfg);
  const endpoint = await resolveBackendEndpoint(cfg);
  materializeAgentKitHome(cfg, endpoint);
  for (const pf of [cfg.pausePath, path.join(cfg.stateDir, 'pause-code')]) {
    try {
      if (fs.existsSync(pf)) fs.unlinkSync(pf);
    } catch {
      // Ignore
    }
  }

  if (openTerminal) {
    const slotSuffix = cfg.slot > 1 ? ` --slot ${cfg.slot}` : '';
    const cmdLine = `${shQuote(cfg.qwenCodeBin)} ui${slotSuffix}`;
    const osa = [
      'tell application "Terminal"',
      `  set newTab to do script ${JSON.stringify(cmdLine)}`,
      '  delay 1.0',
      '  repeat with w in windows',
      '    repeat with t in tabs of w',
      '      if tty of t is (tty of newTab) then',
      '        return "TERMINAL_WINDOW_ID=" & (id of w as text) & " TTY=" & (tty of newTab)',
      '      end if',
      '    end repeat',
      '  end repeat',
      '  return "TTY=" & (tty of newTab)',
      'end tell',
    ].join('\n');
    const out = execFileSync('osascript', ['-e', osa], { encoding: 'utf8' }).trim();
    console.log(`[qwen-code] Opened macOS Terminal tab -> ${out}`);
    return;
  }

  const claudeBin = resolveClaudeBin(cfg);
  if (!claudeBin) {
    throw new Error('Claude Code CLI not found.');
  }
  if (cfg.uiPidPath) {
    writeSecureFile(cfg.uiPidPath, `${process.pid}\n`, 0o600);
  }

  let fastExits = 0;
  let consecutiveRecoverableBreakers = 0;
  while (!fs.existsSync(cfg.pausePath)) {
    // Keep worktree synced with main during idle polling so new commits/fixes are immediately visible
    try {
      const dirty = execFileSync('git', ['-C', cfg.worktreePath, 'status', '--porcelain', '--untracked-files=no'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (!dirty) {
        execFileSync('git', ['-C', cfg.worktreePath, 'merge', '--ff-only', 'main'], {
          timeout: 5000,
          stdio: 'ignore',
        });
      }
    } catch {
      // Non-fatal if branch diverged; active wave handles it
    }

    const wake = checkWakeStatus(cfg);
    if (!wake.shouldWake) {
      fastExits = 0;
      console.log(
        `[qwen-code] IDLE (${wake.reason}) — 0 active PolyKit post-mortems/alpha tasks; sleeping ${wake.idleSleepSec}s to reserve 100% CPU/GPU for qwen-poly.`,
      );
      await sleepInterruptible(wake.idleSleepSec, cfg.pausePath);
      continue;
    }

    const liveEndpoint = await resolveBackendEndpoint(cfg);
    materializeAgentKitHome(cfg, liveEndpoint);

    for (const f of [cfg.trackerPath, cfg.chainPath]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // Ignore
      }
    }

    // Clear per-wave loop/abort guards so a prior wave's C6_WAVE_ABORT never bricks a fresh wave
    for (const f of ['bash-loop-guard.json', 'wave-abort.json']) {
      try { fs.rmSync(path.join(cfg.stateDir, f), { force: true }); } catch { /* ignore */ }
    }

    // Auto-sync clean worktree onto main at wave start so qwen-code never runs against stale harness/tests
    try {
      const wtDirty = execFileSync('git', ['-C', cfg.worktreePath, 'status', '--porcelain', '--untracked-files=no'], {
        encoding: 'utf8',
        timeout: 5_000,
      }).trim();
      if (!wtDirty) {
        const mergeBase = spawnSync('git', ['-C', cfg.worktreePath, 'merge-base', '--is-ancestor', 'main', 'HEAD'], {
          encoding: 'utf8',
          timeout: 5_000,
        });
        if (mergeBase.status === 1) {
          const rb = spawnSync('git', ['-C', cfg.worktreePath, 'rebase', 'main'], {
            encoding: 'utf8',
            timeout: 20_000,
          });
          if (rb.status !== 0) {
            spawnSync('git', ['-C', cfg.worktreePath, 'rebase', '--abort'], { encoding: 'utf8', timeout: 5_000 });
            process.stderr.write(
              `[qwen-code] wave-start rebase onto main aborted: ${String(rb.stderr || '').trim().slice(0, 160)}\n`,
            );
          }
        }
      }
    } catch {
      // Non-fatal wave-start sync
    }

    let handoffText = '';
    try {
      handoffText = execFileSync(
        process.execPath,
        [
          '--no-warnings',
          path.join(cfg.worktreePath, 'scripts', 'core-opt-metrics.mjs'),
          '--handoff-read',
          '--slot',
          String(cfg.slot || 1),
          '--db',
          cfg.paperDbPath,
          '--poly-handoff',
          cfg.polyHandoffPath,
          '--handoff-file',
          cfg.coreHandoffPath,
        ],
        {
          cwd: cfg.worktreePath,
          env: { ...process.env, QWEN_CODE_SLOT: String(cfg.slot || 1), QWEN_CODE_LEASE_DIR: cfg.leaseRootDir },
          encoding: 'utf8',
          timeout: 15_000,
        },
      ).trim();
    } catch {
      handoffText = 'NextTier: Tier 0 (Live Trade Post-Mortem) | FirstStep: Run node scripts/core-opt-metrics.mjs --wave-packet';
    }

    const evidenceContract =
      'Evidence Contract (3-Step): (1) State assumptions & implicit invariants before editing; (2) Capture baseline/repro before editing; (3) Run tsc + affected vitest + Frozen OOS and report concrete verification artifacts.';
    const prompt = `/core-auto\n\n${handoffText}\n${evidenceContract}`;
    const reasoning = resolveReasoningConfig(liveEndpoint);
    const autoCompactArg = String(process.env.QWEN_CODE_AUTOCOMPACT_ARG || 'auto');
    const claudeArgs = [
      '--dangerously-skip-permissions',
      '--settings',
      cfg.claudeSettingsPath,
      '--setting-sources',
      'user,project',
      '--strict-mcp-config',
      '--model',
      liveEndpoint.model,
      '--effort',
      reasoning.effort,
      '--autocompact',
      autoCompactArg,
      prompt,
    ];

    const startTs = Date.now();
    const noProxy = buildNoProxyValue(process.env.NO_PROXY || process.env.no_proxy || '');
    const childEnv = {
      ...process.env,
      PATH: `${cfg.binDir}:${path.join(cfg.home, 'bin')}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
      CLAUDE_CONFIG_DIR: cfg.claudeHome,
      ANTHROPIC_BASE_URL: liveEndpoint.baseUrl,
      ANTHROPIC_AUTH_TOKEN: liveEndpoint.token,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      QWEN_CODE_SLOT: String(cfg.slot),
      QWEN_CODE_REPO_ROOT: cfg.repoRoot,
      QWEN_CODE_WORKTREE: cfg.worktreePath,
      QWEN_CODE_BRANCH: cfg.worktreeBranch,
      QWEN_CODE_STATE_DIR: cfg.stateDir,
      QWEN_CODE_LEASE_DIR: cfg.leaseRootDir,
      QWEN_CODE_CHAIN_PATH: cfg.chainPath,
      QWEN_CODE_TRACKER_PATH: cfg.trackerPath,
      QWEN_CODE_SESSION_STARTED_AT_MS: String(startTs),
      PAPER_TRADES_DB: cfg.paperDbPath,
      POLY_HANDOFF_PATH: cfg.polyHandoffPath,
      CORE_HANDOFF_PATH: cfg.coreHandoffPath,
      // Reserve M1 Max P-cores & Metal memory bandwidth for qwen-poly (:8090) when multiple qwen-code slots run tests.
      VITEST_MAX_WORKERS: (() => {
        const raw = String(process.env.QWEN_CODE_VITEST_WORKERS || '').trim();
        return /^\d+$/.test(raw) && Number(raw) > 0 ? raw : '2';
      })(),
      UV_THREADPOOL_SIZE: (() => {
        const raw = String(process.env.QWEN_CODE_UV_THREADS || '').trim();
        return /^\d+$/.test(raw) && Number(raw) > 0 ? raw : '2';
      })(),
      NODE_OPTIONS: (() => {
        const rawMb = String(process.env.QWEN_CODE_MAX_OLD_SPACE_MB || '').trim();
        const maxOldSpaceMb = /^\d+$/.test(rawMb) && Number(rawMb) > 0 ? rawMb : '3072';
        return [
          String(process.env.NODE_OPTIONS || '')
            .replace(/(^|\s)--max-old-space-size(?:=|\s+)\d+/g, ' ')
            .trim(),
          `--max-old-space-size=${maxOldSpaceMb}`,
        ]
          .filter(Boolean)
          .join(' ');
      })(),
      CLAUDE_CODE_MAX_THINKING_TOKENS: reasoning.maxThinkingTokens,
      CLAUDE_CODE_SUBAGENT_EFFORT: reasoning.effort,
      CLAUDE_CODE_MODEL_CAPABILITIES:
        'qwen4*=fast_mode,effort,xhigh_effort,adaptive_thinking,lean_prompt;Qwen4*=fast_mode,effort,xhigh_effort,adaptive_thinking,lean_prompt',
      CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: '1',
      CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS: '1',
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
      CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
      CLAUDE_CODE_NORMALIZE_PREFIX_CACHE: '1',
      CLAUDE_CODE_PLAIN_DELTA_FAST_PATH: '1',
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(process.env.QWEN_CODE_MAX_OUTPUT_TOKENS || '8192'),
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(
        process.env.QWEN_CODE_MAX_CONTEXT_TOKENS || (Number(cfg.slot || 1) === 1 ? '131072' : '65536'),
      ),
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(
        Math.min(
          85,
          Math.max(
            25,
            Math.round(
              ((Number(process.env.QWEN_CODE_AUTO_COMPACT_WINDOW || (Number(cfg.slot || 1) === 1 ? 112000 : 52000)) ||
                (Number(cfg.slot || 1) === 1 ? 112000 : 52000)) /
                Math.max(
                  1,
                  Number(process.env.QWEN_CODE_MAX_CONTEXT_TOKENS || (Number(cfg.slot || 1) === 1 ? 131072 : 65536)) ||
                    (Number(cfg.slot || 1) === 1 ? 131072 : 65536),
                )) *
                100,
            ),
          ),
        ),
      ),
    };
    delete childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ORCA_AGENT_HOOK_PORT;
    delete childEnv.ORCA_AGENT_HOOK_TOKEN;
    delete childEnv.ORCA_AGENT_HOOK_ENDPOINT;
    delete childEnv.HTTP_PROXY;
    delete childEnv.HTTPS_PROXY;
    delete childEnv.ALL_PROXY;
    delete childEnv.http_proxy;
    delete childEnv.https_proxy;
    delete childEnv.all_proxy;

    const caffeinate = whichSync('caffeinate', ['/usr/bin']);
    const baseBin = caffeinate || claudeBin;
    const baseArgs = caffeinate ? ['-i', claudeBin, ...claudeArgs] : claudeArgs;

    // Wrap qwen-code child sessions in macOS utility QoS + nice +12 (zero-sudo, inherited by tsc/vitest)
    // so qwen-poly Metal (:8090, NI=0 foreground) always wins Apple Silicon P-cores & I/O scheduling.
    const taskpolicy = process.platform === 'darwin' ? whichSync('taskpolicy', ['/usr/sbin']) : null;
    const niceBin = whichSync('nice', ['/usr/bin']);
    let runBin = baseBin;
    let runArgs = baseArgs;
    if (taskpolicy && niceBin) {
      runBin = taskpolicy;
      runArgs = ['-c', 'utility', niceBin, '-n', '12', baseBin, ...baseArgs];
    } else if (taskpolicy) {
      runBin = taskpolicy;
      runArgs = ['-c', 'utility', baseBin, ...baseArgs];
    } else if (niceBin) {
      runBin = niceBin;
      runArgs = ['-n', '12', baseBin, ...baseArgs];
    }

    const res = spawnSync(runBin, runArgs, {
      cwd: cfg.worktreePath,
      env: childEnv,
      stdio: 'inherit',
    });
    const exitCode =
      res.signal === 'SIGINT' ? 130 : res.signal === 'SIGTERM' ? 143 : (res.status ?? 1);
    const elapsedSec = (Date.now() - startTs) / 1000;

    let pausedReason = '';
    try {
      if (fs.existsSync(cfg.trackerPath)) {
        pausedReason = JSON.parse(fs.readFileSync(cfg.trackerPath, 'utf8')).pausedReason || '';
      }
    } catch {
      pausedReason = '';
    }

    if (fs.existsSync(cfg.pausePath)) break;
    const verdict = classifyCoreWaveExit({
      pausedReason,
      consecutiveRecoverableBreakers,
      maxRecoverableBreakers: 3,
    });
    consecutiveRecoverableBreakers = verdict.nextConsecutive;
    if (verdict.action === 'halt') {
      console.error(`[qwen-code] Halting R&D loop due to circuit breaker: ${pausedReason}`);
      process.exit(1);
    }
    if (verdict.action === 'rotate-recover') {
      fastExits = 0;
      console.warn(
        `[qwen-code] Recovering from ${pausedReason} (${consecutiveRecoverableBreakers}/3) -> rotating to fresh AgentKit KV session in 3s...`,
      );
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (pausedReason === 'idle-no-alpha-hypotheses') {
      const backoffSec = Math.max(30, Number(process.env.QWEN_CODE_IDLE_POLL_SEC) || 300);
      if (elapsedSec < 12) {
        fastExits += 1;
        console.log(
          `[qwen-code] Rapid idle exit (${elapsedSec.toFixed(1)}s, streak=${fastExits}) -> cooling ${backoffSec}s before next wake check.`,
        );
      } else {
        fastExits = 0;
        console.log(
          `[qwen-code] All PolyKit Alpha R&D & Post-Mortem hypotheses resolved -> sleeping ${backoffSec}s.`,
        );
      }
      await sleepInterruptible(backoffSec, cfg.pausePath);
      continue;
    }
    if (pausedReason === 'clean-session-rotation') {
      fastExits = 0;
      console.log('[qwen-code] Clean 4-wave rotation -> starting fresh AgentKit KV session in 1.5s...');
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    if (exitCode === 130 || exitCode === 143) {
      process.exit(exitCode);
    }
    if (elapsedSec < 12) {
      fastExits += 1;
      if (fastExits >= 2) {
        console.error(`[qwen-code] Exiting rotation loop after 2 rapid exits (<12s, code=${exitCode}).`);
        process.exit(exitCode);
      }
    } else {
      fastExits = 0;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const sub = (argv[0] || 'doctor').toLowerCase();
  const slotIdx = argv.indexOf('--slot');
  const slotArg = slotIdx >= 0 && argv[slotIdx + 1] ? Number(argv[slotIdx + 1]) : null;
  const cfg = resolveQwenCodeConfig(process.env, slotArg);

  switch (sub) {
    case 'doctor':
      await cmdDoctor(cfg, argv.includes('--json'));
      break;
    case 'setup':
    case 'install':
      await cmdSetup(cfg);
      break;
    case 'ui':
      await cmdUi(cfg, argv.includes('--open-terminal'));
      break;
    case 'stop':
      cmdStop(cfg, argv.includes('--all'));
      break;
    default:
      console.log('Usage: qwen-code <doctor [--json]|setup|ui [--open-terminal]|stop [--all]> [--slot <1|2>]');
      process.exit(2);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`[qwen-code] ERROR: ${err?.message || err}`);
    process.exit(1);
  });
}
