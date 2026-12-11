import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { SqlitePaperStore } from '../sqlite-paper-store';

const requireCjs = createRequire(import.meta.url);
const METAL_DIR = path.resolve(__dirname, '../../../../scripts/polykit-metal');
const HARNESS_DIR = path.join(METAL_DIR, 'harness');
const HOOKS_DIR = path.join(METAL_DIR, 'hooks');

const { evaluateContextBudget } = requireCjs(path.join(HOOKS_DIR, 'poly-context-firewall.cjs')) as {
  evaluateContextBudget: (
    hookData: Record<string, unknown>,
    opts?: { cwd?: string },
  ) => { blocked: boolean; code?: string; reason?: string };
};

const { lintCycle, appendLintRecord } = requireCjs(path.join(HOOKS_DIR, 'poly-quant-linter.cjs')) as {
  lintCycle: (input: {
    lastMessage?: string;
    handoff?: Record<string, unknown> | null;
    packetText?: string;
    lintRetries?: number;
  }) => { findings: Array<{ code: string; severity: string; note: string }>; blockReason: string | null };
  appendLintRecord: (stateDir: string, record: Record<string, unknown>) => void;
};

describe('PolyKit Lean Harness (skills, manifest, session brief, firewall, linter)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polykit-harness-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('matches committed manifest.json and keeps all 5 SKILL.md budgets under limit', async () => {
    const { computeHarnessManifest } = await import('../../../../scripts/polykit-metal/polykit-metal.mjs');
    const committed = JSON.parse(fs.readFileSync(path.join(HARNESS_DIR, 'manifest.json'), 'utf8')) as {
      version: number;
      files: Record<string, string>;
    };
    const live = computeHarnessManifest(HARNESS_DIR, HOOKS_DIR);
    expect(live).toEqual(committed);

    const skillDirs = fs.readdirSync(path.join(HARNESS_DIR, 'skills')).sort();
    expect(skillDirs).toEqual([
      'poly-autoresearch',
      'poly-binh-phap',
      'poly-microstructure',
      'poly-postmortem',
      'poly-uma-lawyer',
    ]);

    for (const dir of skillDirs) {
      const raw = fs.readFileSync(path.join(HARNESS_DIR, 'skills', dir, 'SKILL.md'), 'utf8');
      const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
      expect(m, `${dir}/SKILL.md missing frontmatter`).not.toBeNull();
      const descMatch = m![1].match(/description:\s*"([^"]+)"/);
      expect(descMatch, `${dir}/SKILL.md missing description`).not.toBeNull();
      expect(descMatch![1].length).toBeLessThanOrEqual(220);
      expect(m![2].trim().length).toBeLessThanOrEqual(2500);
    }
  });

  it('injects compact SessionStart WarPosture PHONG_NGU brief (<=1,200 chars) from real SQLite store', () => {
    const dbPath = path.join(tmpDir, 'paper-trades.db');
    const store = new SqlitePaperStore(dbPath);
    const now = Date.now();
    store.record({
      id: 'loss-today',
      marketId: '0xloss1',
      side: 'YES',
      sizeUsd: 42.24,
      entryPrice: 0.5,
      strategy: 'catalyst-news-lag',
      source: 'qwen',
      confidence: 0.7,
      theme: 'geopolitics',
      createdAt: now - 5000,
    });
    store.markResolved('loss-today', {
      exitPrice: 0,
      pnl: -42.24,
      outcome: 'NO',
      resolutionSource: 'clob-api',
      resolvedAt: now - 1000,
    });
    store.close();

    const out = execFileSync(process.execPath, [path.join(HOOKS_DIR, 'poly-session-brief.cjs')], {
      input: JSON.stringify({ hook_event_name: 'SessionStart' }),
      env: { ...process.env, PAPER_TRADES_DB: dbPath, POLYKIT_REPO_ROOT: tmpDir },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    const ctx = parsed.hookSpecificOutput.additionalContext;
    expect(parsed.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(ctx).toContain('PHONG_NGU');
    expect(ctx.length).toBeLessThanOrEqual(1200);
  });

  it('enforces context firewall limits on large dumps, ledger floods, HTTP, scans, and streams', () => {
    const bigFile = path.join(tmpDir, 'huge.log');
    const smallFile = path.join(tmpDir, 'small.md');
    fs.writeFileSync(bigFile, 'x'.repeat(20 * 1024));
    fs.writeFileSync(smallFile, 'short packet\n');

    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: `cat ${bigFile}` } }, { cwd: tmpDir }).code,
    ).toBe('F1_LARGE_FILE_DUMP');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: `cat ${bigFile} | head -n 50` } }, { cwd: tmpDir }).blocked,
    ).toBe(false);
    expect(
      evaluateContextBudget(
        { tool_name: 'Bash', tool_input: { command: `poly-ledger scout-packet --deep --out /tmp/poly-x.md && cat ${smallFile}` } },
        { cwd: tmpDir },
      ).blocked,
    ).toBe(false);

    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'poly-ledger list --limit 40' } }).code,
    ).toBe('F2_LEDGER_FLOOD');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'poly-ledger list --status open --limit 12' } }).blocked,
    ).toBe(false);
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'poly-ledger radar --json' } }).code,
    ).toBe('F2_LEDGER_FLOOD');

    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'curl -s https://example.com' } }).code,
    ).toBe('F3_UNBOUNDED_HTTP');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: "curl -s https://example.com | jq '.[0:5]'" } }).blocked,
    ).toBe(false);

    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'find ~ -name foo' } }).code,
    ).toBe('F4_RECURSIVE_SCAN');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'find ~/Documents -name foo' } }).blocked,
    ).toBe(false);
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'find ~/ -name foo' } }).code,
    ).toBe('F4_RECURSIVE_SCAN');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'tail -f /tmp/log' } }).code,
    ).toBe('F5_BLOCKING_STREAM');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'sleep 100s' } }).code,
    ).toBe('F5_BLOCKING_STREAM');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: `env -i cat ${bigFile}` } }, { cwd: tmpDir }).code,
    ).toBe('F1_LARGE_FILE_DUMP');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: `bash -c "cat ${bigFile}"` } }, { cwd: tmpDir }).code,
    ).toBe('F1_LARGE_FILE_DUMP');
    expect(
      evaluateContextBudget({ tool_name: 'Bash', tool_input: { command: 'curl -s "https://x.com/?q=>/tmp/poly-fake"' } }).code,
    ).toBe('F3_UNBOUNDED_HTTP');
  });

  it('lints open questions (without false-positives on quoted market questions), zero-trade streaks, and appends quant-linter.jsonl', () => {
    const quotedTitleOk = lintCycle({
      lastMessage: 'Chiến Thế : PHONG_NGU\nQuân Lệnh : "Will BTC dip to $42,000?" (NO @0.88)\nScorecard : 0 entries\nNextMode : watch',
      handoff: { consecutiveZeroTradeTurns: 0 },
    });
    expect(quotedTitleOk.blockReason).toBeNull();
    const q = lintCycle({
      lastMessage: 'Chiến Thế: PHONG_NGU\nShould I enter BTC now?',
      handoff: { consecutiveZeroTradeTurns: 25 },
      packetText: 'Thu Quân : paper-1(untagged mtm=$-10)',
      lintRetries: 0,
    });
    expect(q.blockReason).toContain('L1_OPEN_QUESTION');
    expect(q.findings.map((f) => f.code)).toEqual(
      expect.arrayContaining(['L1_OPEN_QUESTION', 'L2_MISSING_SUMMARY', 'L3_IGNORED_THU_QUAN', 'L4_ZERO_STREAK']),
    );

    const stateDir = path.join(tmpDir, 'state');
    appendLintRecord(stateDir, { ts: '2026-12-11T10:30:00Z', seq: 185, entered: 0, findings: q.findings });
    const rows = fs.readFileSync(path.join(stateDir, 'quant-linter.jsonl'), 'utf8').trim().split('\n');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]).seq).toBe(185);
  });
});
