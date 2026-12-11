import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'node:module';
import { SqlitePaperStore } from '../sqlite-paper-store';

const requireCjs = createRequire(import.meta.url);
const HOOK_PATH = path.resolve(
  __dirname,
  '../../../../scripts/polykit-metal/hooks/poly-risk-guard.cjs',
);
const { evaluateToolCall } = requireCjs(HOOK_PATH) as {
  evaluateToolCall: (
    hookData: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) => { blocked: boolean; code?: string; reason?: string };
};

describe('poly-risk-guard PreToolUse hook', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const now = Date.UTC(2026, 11, 11, 3, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-guard-test-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks Edit/Write, git mutations, nested scan, and raw Google News RSS curl (P1 & P2)', () => {
    expect(evaluateToolCall({ tool_name: 'Edit', tool_input: {} }).code).toBe('P1_READONLY_DESK');
    expect(
      evaluateToolCall({ tool_name: 'Bash', tool_input: { command: 'git commit -m "bad"' } }).code,
    ).toBe('P1_GIT_MUTATION');
    expect(
      evaluateToolCall({ tool_name: 'Bash', tool_input: { command: 'poly-ledger scan --once' } }).code,
    ).toBe('P2_NO_NESTED_SCAN');
    expect(
      evaluateToolCall({
        tool_name: 'Bash',
        tool_input: { command: 'curl -sL "https://news.google.com/rss/search?q=boe"' },
      }).code,
    ).toBe('P2_NO_RAW_RSS_XML');

    // Allows read-only poly-ledger commands, quoted /tmp/poly-* redirects, and non-RSS curl with 2>/dev/null
    expect(
      evaluateToolCall({
        tool_name: 'Bash',
        tool_input: {
          command:
            'poly-ledger radar --top 10 && echo "ok" > "/tmp/poly-cycle-packet.md" && poly-ledger inspect 0xabc --size 50 2>/dev/null',
        },
      }).blocked,
    ).toBe(false);

    // Blocks multiline rm/mv/cp filesystem mutations outside /tmp/poly-*
    expect(
      evaluateToolCall({
        tool_name: 'Bash',
        tool_input: { command: 'poly-ledger scorecard\nrm -rf src/desk' },
      }).code,
    ).toBe('P1_FS_WRITE');
  });

  it('enforces --prob, --theme, --thesis, net_edge >= 5%, and Quarter-Kelly cap on poly-ledger add (P3)', () => {
    // Missing --prob / --theme / --thesis
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger add --market 0xm1 --side YES --size 25 --price 0.40 --confidence 0.75' },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_MISSING_PROB');

    // Insufficient edge: YES prob=0.43 vs price=0.40 => 3% < 5%
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xm1 --side YES --size 15 --price 0.40 --prob 0.43 --confidence 0.75 --theme btc --thesis "Too thin edge after slippage"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_INSUFFICIENT_EDGE');

    // Quarter-Kelly oversize: YES prob=0.46 vs price=0.40 => fullKelly=0.06/0.60=0.10 => quarterKelly=$25.00; asking $45 -> blocked
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xm1 --side YES --size 45 --price 0.40 --prob 0.46 --confidence 0.75 --theme btc --thesis "Oversized vs Quarter Kelly"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_KELLY_OVERSIZE');

    // Valid NO trade (even with `;` and `>` inside quoted --thesis!): prob(YES)=0.70 => pWin(NO)=0.30 vs price=0.2084 => netEdge=9.16%, quarterKelly=$28.92.
    // Price < 0.25 sits in the long-shot tail band => P3_TAIL_RISK_STAKE_CAP = $17.50 (50 * 0.35), so size $17 is the largest allowed stake.
    const ok = evaluateToolCall(
      {
        tool_name: 'Bash',
        tool_input: {
          command:
            'poly-ledger add --market 0xboe --side NO --size 17 --price 0.2084 --prob 0.70 --confidence 0.72 --theme central-banks --thesis "MPC split vote > 3 dissenters makes 25bps hike overpriced at 80%; risk: wage surprise"',
        },
      },
      { dbPath, now },
    );
    expect(ok.blocked).toBe(false);

    // Same trade at $28 breaches the long-shot tail cap ($17.50) -> blocked with P3_TAIL_RISK_STAKE_CAP
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xboe --side NO --size 28 --price 0.2084 --prob 0.70 --confidence 0.72 --theme central-banks --thesis "Oversized vs long-shot tail cap at price 0.2084"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_TAIL_RISK_STAKE_CAP');
  });

  it('blocks duplicate market, theme >= 2 correlation cap, and -5% daily drawdown circuit breaker', () => {
    store.record({
      id: 't-btc-1',
      marketId: '0xbtc1',
      side: 'YES',
      sizeUsd: 25,
      entryPrice: 0.35,
      strategy: 'polykit-v1',
      source: 'qwen',
      confidence: 0.7,
      theme: 'btc',
      estProb: 0.45,
      thesis: 'First BTC position',
    });
    store.record({
      id: 't-btc-2',
      marketId: '0xbtc2',
      side: 'NO',
      sizeUsd: 25,
      entryPrice: 0.40,
      strategy: 'polykit-v1',
      source: 'qwen',
      confidence: 0.7,
      theme: 'btc',
      estProb: 0.50,
      thesis: 'Second BTC position',
    });

    // Duplicate market 0xbtc1
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xbtc1 --side YES --size 20 --price 0.35 --prob 0.45 --confidence 0.75 --theme equities-macro --thesis "Duplicate market check here"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_DUPLICATE_MARKET');

    // 3rd BTC trade hits 2/2 theme cap
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xbtc3 --side YES --size 20 --price 0.35 --prob 0.45 --confidence 0.75 --theme BTC --thesis "Third correlated BTC trade"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_THEME_CAP');

    // Trigger -$50 daily drawdown halt
    store.record({
      id: 't-loss-today',
      marketId: '0xloss',
      side: 'YES',
      sizeUsd: 50,
      entryPrice: 0.5,
      strategy: 'polykit-v1',
      source: 'qwen',
      confidence: 0.7,
      theme: 'us-fiscal',
    });
    store.markResolved('t-loss-today', {
      exitPrice: 0,
      pnl: -50,
      outcome: 'NO',
      resolutionSource: 'clob-api',
      resolvedAt: now - 60_000,
    });

    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xfresh --side YES --size 20 --price 0.35 --prob 0.45 --confidence 0.75 --theme geopolitics --thesis "Valid trade but halted by daily drawdown"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_DAILY_DRAWDOWN_HALT');
  });

  it('returns exit code 2 when invoked as a CLI subprocess on a blocked payload and 0 on valid payload', () => {
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [HOOK_PATH], {
        input: JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger add --market 0xbad --side YES --size 20 --price 0.40 --confidence 0.8' },
        }),
        env: { ...process.env, PAPER_TRADES_DB: dbPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      exitCode = (err as { status?: number }).status ?? 1;
    }
    expect(exitCode).toBe(2);

    const out = execFileSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: {
          command:
            'poly-ledger add --market 0xgood --side YES --size 20 --price 0.35 --prob 0.45 --confidence 0.75 --theme geopolitics --thesis "Verified primary source catalyst vs thin ask"',
        },
      }),
      env: { ...process.env, PAPER_TRADES_DB: dbPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(out.toString()).toBe('');
  });

  it('enforces Bandit PRUNED block on active mode, allows --mode shadow on pruned arms, and scales Kelly by kelly_multiplier', () => {
    store.seedStrategies(
      [
        { name: 'overreaction-fade', ruleDirective: 'Fade spikes' },
        { name: 'probation-arm', ruleDirective: 'Probation 0.55x Kelly' },
      ],
      now,
    );
    store.updateStrategyBandit('overreaction-fade', {
      status: 'pruned',
      kellyMultiplier: 0,
      alpha: 2,
      beta: 6,
      pruneReason: 'avgCLV -620bps <= -350bps',
      updatedAt: now,
    });
    store.updateStrategyBandit('probation-arm', {
      status: 'active',
      kellyMultiplier: 0.55,
      alpha: 2,
      beta: 3,
      pruneReason: null,
      updatedAt: now,
    });

    // Active trade on PRUNED arm -> blocked
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xfade1 --side NO --size 20 --price 0.35 --prob 0.55 --confidence 0.75 --strategy overreaction-fade --theme geopolitics --thesis "Trying active trade on pruned arm"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_STRATEGY_PRUNED');

    // Shadow trade on PRUNED arm -> allowed!
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --mode shadow --market 0xfade1 --side NO --size 25 --price 0.35 --prob 0.55 --confidence 0.75 --strategy overreaction-fade --theme geopolitics --thesis "Testing mutated generation-2 rule in shadow mode"',
          },
        },
        { dbPath, now },
      ).blocked,
    ).toBe(false);

    // Bandit Kelly multiplier scaling: YES prob=0.46 vs price=0.40 => rawQuarterKelly=$25.00 * 0.55 = $13.75 ceiling
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xprob1 --side YES --size 22 --price 0.40 --prob 0.46 --confidence 0.75 --strategy probation-arm --theme btc --thesis "Exceeds 0.55x Bandit Quarter-Kelly"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_KELLY_OVERSIZE');

    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xprob1 --side YES --size 13 --price 0.40 --prob 0.46 --confidence 0.75 --strategy probation-arm --theme btc --thesis "Fits within 0.55x Bandit Quarter-Kelly"',
          },
        },
        { dbPath, now },
      ).blocked,
    ).toBe(false);

    // 2 open shadow trades in theme=ai-tech must NOT block an active trade in theme=ai-tech
    store.record({
      id: 'sh-ai-1',
      marketId: '0xai1',
      side: 'YES',
      sizeUsd: 25,
      entryPrice: 0.4,
      strategy: 'overreaction-fade',
      source: 'qwen',
      confidence: 0.7,
      theme: 'ai-tech',
      mode: 'shadow',
    });
    store.record({
      id: 'sh-ai-2',
      marketId: '0xai2',
      side: 'YES',
      sizeUsd: 25,
      entryPrice: 0.4,
      strategy: 'overreaction-fade',
      source: 'qwen',
      confidence: 0.7,
      theme: 'ai-tech',
      mode: 'shadow',
    });

    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xai1 --side YES --size 20 --price 0.35 --prob 0.45 --confidence 0.75 --theme ai-tech --thesis "Active trade unaffected by shadow positions"',
          },
        },
        { dbPath, now },
      ).blocked,
    ).toBe(false);
  });

  it('allows harmless /dev/null and /tmp/poly-* writes while blocking non-/tmp/poly-* Bash redirects (HIGH #2)', () => {
    expect(
      evaluateToolCall({
        tool_name: 'Bash',
        tool_input: { command: 'git status >/dev/null && poly-ledger strategies 2>&1' },
      }).blocked,
    ).toBe(false);

    expect(
      evaluateToolCall({
        tool_name: 'Bash',
        tool_input: { command: 'poly-ledger scout-packet --deep --out /tmp/poly-cycle-packet.md' },
      }).blocked,
    ).toBe(false);

    expect(
      evaluateToolCall({
        tool_name: 'Bash',
        tool_input: { command: 'echo ok > /tmp/poly-cycle-packet.md' },
      }).blocked,
    ).toBe(false);

    expect(
      evaluateToolCall({
        tool_name: 'Bash',
        tool_input: { command: 'echo x > /tmp/qwen4-pause-all' },
      }).code,
    ).toBe('P1_FS_WRITE');

    expect(
      evaluateToolCall({
        tool_name: 'Bash',
        tool_input: { command: 'echo x | tee /tmp/qwen4-chain-poly.json >/dev/null' },
      }).code,
    ).toBe('P1_FS_WRITE');
  });

  it('defeats quoted-subcommand, pipe flag-overwrite, and backslash-newline PreToolUse bypasses, and supports --legs= JSON', () => {
    expect(
      evaluateToolCall({ tool_name: 'Bash', tool_input: { command: 'git "commit" -m "sneaky"' } }).code,
    ).toBe('P1_GIT_MUTATION');
    expect(
      evaluateToolCall({ tool_name: 'Bash', tool_input: { command: 'poly-ledger \'scan\' --once' } }).code,
    ).toBe('P2_NO_NESTED_SCAN');
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger "add" --market 0xm1 --side YES --size 25 --price 0.40 --confidence 0.75' },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_MISSING_PROB');
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command:
              'poly-ledger add --market 0xbad --side YES --size 999 --price 0.50 | echo --market 0xok --side YES --size 15 --price 0.35 --prob 0.45 --confidence 0.75 --theme btc --thesis "decoy flags after pipe"',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_MISSING_PROB');
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command: 'poly-ledger \\\n add --market \\\n 0xbad --side YES --size 20 --price 0.40 --confidence 0.8',
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_MISSING_PROB');

    // Supports --legs='[...]' with = assignment and enforces Bandit Kelly cap on add-basket
    const legsJson = JSON.stringify([
      { marketId: '0xbk1', side: 'YES', sizeUsd: 18, entryPrice: 0.4, estProbYes: 0.43, role: 'CHINH' },
      { marketId: '0xbk2', side: 'NO', sizeUsd: 18, entryPrice: 0.4, estProbYes: 0.57, role: 'KY' },
    ]);
    // Each leg has 3% edge -> rawQuarterKelly = 2 * $12.50 = $25.00, weightedEdge = 3% < 5% -> P3_INSUFFICIENT_EDGE (not JSON parse error!)
    expect(
      evaluateToolCall(
        {
          tool_name: 'Bash',
          tool_input: {
            command: `poly-ledger add-basket --theme=btc --strategy=negrisk-structural-arb --confidence=0.75 --thesis="Testing equals-quoted flags" --legs='${legsJson}'`,
          },
        },
        { dbPath, now },
      ).code,
    ).toBe('P3_INSUFFICIENT_EDGE');
  });
});
