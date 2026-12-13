/**
 * Invariant / property suite for the MAINTENANCE layer of the PolyKit
 * real-time streamer engine (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN).
 *
 * StreamerMaintenance.periodicMaintenance() is the 60s cycle invoked as
 * `void this.periodicMaintenance()` from lifecycle.ts — its implicit
 * contracts:
 *   I1      stopped guard: a stopped engine runs ZERO phases
 *   I2      strict phase ORDER: flushMtm -> resolve -> syncCache ->
 *           tournament -> autoMutate -> refreshSigma -> refreshUniverse
 *   I3-I6   D-M1 regression: EVERY phase failure is fail-soft — the cycle
 *           CONTINUES through downstream phases and the promise ALWAYS
 *           resolves (a rejection here is an unhandled promise rejection
 *           from the `void` call site, which CRASHES the Node process in
 *           default >=15 mode; pre-fix one transient SQLite/CLOB error
 *           killed the streamer AND skipped cache sync, tournament
 *           evaluation and pruned-arm mutation — fail-open)
 *   I7      property: the FULL 2^6 failure-subset sweep never rejects
 *   I8-I12  pruned-arm mutation gate: PRUNED_NOW | pruned∧gen=1 |
 *           pruned∧shadowGenTrades>=4∧shadowGenAvgClvBps<0 (null CLV is
 *           fail-closed via `?? 0`; boundary 3 vs 4 shadow trades; active
 *           arms never mutate)
 *   I13     LLM response validation: HTTP !ok, missing/ambiguous braces
 *           (`st === -1 || en <= st`), JSON.parse throw and the
 *           hypothesis>=10 / rule>=15 trim-length boundaries all skip the
 *           evolve call deterministically
 *   I14     per-arm isolation: one arm's fetch rejection never skips the
 *           next arm (try/catch lives INSIDE the loop)
 *   I15     the LLM fetch is wired with an AbortSignal timeout guard
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { StreamerMaintenance } from '../poly-realtime-streamer-engine-maintenance';
import { resolveOpenPaperTrades } from '../resolution-tracker';
import { evaluateStrategyTournament, evolveStrategyArm } from '../strategy-tournament';
import type { StrategyLeaderboardEntry } from '../strategy-tournament';

const { loggerWarn } = vi.hoisted(() => ({ loggerWarn: vi.fn() }));
vi.mock('../../../shared/utils/logger', () => ({
  logger: { info: vi.fn(), warn: loggerWarn, debug: vi.fn(), error: vi.fn() },
}));
vi.mock('../resolution-tracker', () => ({
  resolveOpenPaperTrades: vi.fn(),
}));
// The engine chain (watch/parse/entry-gate/fair-value) also imports these
// from strategy-tournament; provide them so the mock module is complete.
vi.mock('../strategy-tournament', () => ({
  evaluateStrategyTournament: vi.fn(),
  evolveStrategyArm: vi.fn(),
  ensureTournamentStrategies: vi.fn(() => []),
  DEFAULT_STRATEGY_ARMS: [],
}));

const mockedResolve = vi.mocked(resolveOpenPaperTrades);
const mockedTournament = vi.mocked(evaluateStrategyTournament);
const mockedEvolve = vi.mocked(evolveStrategyArm);

type MaintainerInternals = {
  stopped: boolean;
  periodicMaintenance(): Promise<void>;
  autoMutatePrunedArms(board: StrategyLeaderboardEntry[], now: number): Promise<void>;
};

/** Phase keys used to inject failures into the cycle. */
type Phase = 'flushMtm' | 'resolve' | 'syncCache' | 'tournament' | 'refreshSigma' | 'refreshUniverse';

/**
 * Test subclass: records every inherited-phase call in `calls` and can be
 * told to THROW/REJECT a specific phase (pre-fix those abort the whole
 * cycle; post-fix each phase is fail-soft). autoMutatePrunedArms is the
 * REAL implementation (exercise via the mocked strategy-tournament module).
 */
class TestMaintainer extends StreamerMaintenance {
  readonly calls: string[] = [];
  readonly failPhases = new Set<Phase>();

  private maybeFail(phase: Phase): void {
    if (this.failPhases.has(phase)) throw new Error(`${phase}-boom`);
  }

  protected override flushMtmSnapshot(): void {
    this.calls.push('flushMtm');
    this.maybeFail('flushMtm');
  }

  protected override syncOpenTradesCache(): void {
    this.calls.push('syncCache');
    this.maybeFail('syncCache');
  }

  protected override async refreshSigmaAndSpots(): Promise<void> {
    this.calls.push('refreshSigma');
    this.maybeFail('refreshSigma');
  }

  protected override async refreshMarketUniverse(): Promise<void> {
    this.calls.push('refreshUniverse');
    this.maybeFail('refreshUniverse');
  }
}

/** Synthetic leaderboard entry — autoMutatePrunedArms consumes the board as data. */
const entry = (over: Partial<StrategyLeaderboardEntry> = {}): StrategyLeaderboardEntry => ({
  name: 'endgame-bond',
  status: 'active',
  kellyMultiplier: 1,
  generation: 1,
  alpha: 2,
  beta: 3,
  activeTrades: 0,
  evaluatedTrades: 0,
  shadowGenTrades: 0,
  combinedPnl: 0,
  shadowGenPnl: 0,
  avgClvBps: null,
  shadowGenAvgClvBps: null,
  brierScore: null,
  brierSkill: null,
  pruneReason: null,
  ruleDirective: 'buy when pWin > 0.55 and spread <= 3bps',
  transition: null,
  ...over,
});

/** OpenAI-style chat completion payload wrapping `content`. */
const llmBody = (content: string) => ({ choices: [{ message: { content } }] });

const VALID_HYPOTHESIS = 'negative CLV over four shadow trades'; // >= 10 chars
const VALID_RULE = 'require spread <= 2bps and book depth >= 500'; // >= 15 chars
const validLlmContent = JSON.stringify({ hypothesis: VALID_HYPOTHESIS, rule: VALID_RULE });

describe('StreamerMaintenance invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-maint-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    mockedResolve.mockReset();
    mockedTournament.mockReset();
    mockedEvolve.mockReset();
    mockedResolve.mockResolvedValue({ checked: 0, resolved: 0, stillOpen: 0, details: [] });
    mockedTournament.mockReturnValue([]);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const mk = (): TestMaintainer => new TestMaintainer(store, { silentLogs: true });
  const internals = (s: TestMaintainer): MaintainerInternals => s as unknown as MaintainerInternals;

  /** Record resolve/tournament into the same call log for ordering asserts. */
  const traceCycleCalls = (s: TestMaintainer): void => {
    mockedResolve.mockImplementation(async () => {
      s.calls.push('resolve');
      return { checked: 0, resolved: 0, stillOpen: 0, details: [] };
    });
    mockedTournament.mockImplementation(() => {
      s.calls.push('tournament');
      return [];
    });
  };

  // ─── I1: stopped guard ─────────────────────────────────────────────────────

  it('I1: a stopped engine runs zero maintenance phases', async () => {
    const s = mk();
    internals(s).stopped = true;
    traceCycleCalls(s);
    await expect(internals(s).periodicMaintenance()).resolves.toBeUndefined();
    expect(s.calls).toEqual([]);
    expect(mockedResolve).not.toHaveBeenCalled();
    expect(mockedTournament).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ─── I2: strict phase ordering ─────────────────────────────────────────────

  it('I2: phases run in strict order flush -> resolve -> syncCache -> tournament -> sigma -> universe', async () => {
    const s = mk();
    traceCycleCalls(s);
    await internals(s).periodicMaintenance();
    expect(s.calls).toEqual([
      'flushMtm',
      'resolve',
      'syncCache',
      'tournament',
      'refreshSigma',
      'refreshUniverse',
    ]);
  });

  // ─── I3-I6: D-M1 fail-soft phase boundaries ────────────────────────────────

  it('I3: a rejecting resolve pass does NOT abort the cycle (D-M1 regression)', async () => {
    const s = mk();
    s.failPhases.add('resolve');
    traceCycleCalls(s);
    mockedResolve.mockRejectedValue(new Error('resolve-boom'));
    // D-M1: pre-fix this rejection propagated to the `void` call site in
    // lifecycle.ts -> unhandled rejection -> process crash, and every
    // downstream phase (cache sync, tournament, mutation, refreshes) was
    // silently skipped.
    await expect(internals(s).periodicMaintenance()).resolves.toBeUndefined();
    expect(s.calls).toContain('syncCache');
    expect(s.calls).toContain('tournament');
    expect(s.calls).toContain('refreshSigma');
    expect(s.calls).toContain('refreshUniverse');
  });

  it('I4: a throwing tournament evaluation does NOT abort the cycle and skips auto-mutate (D-M1)', async () => {
    const s = mk();
    s.failPhases.add('tournament');
    traceCycleCalls(s);
    mockedTournament.mockImplementation(() => {
      s.calls.push('tournament');
      throw new Error('db-locked');
    });
    await expect(internals(s).periodicMaintenance()).resolves.toBeUndefined();
    expect(s.calls).toContain('refreshSigma');
    expect(s.calls).toContain('refreshUniverse');
    // No board -> no mutation attempt.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockedEvolve).not.toHaveBeenCalled();
  });

  it('I5: a rejecting universe refresh does NOT produce an unhandled rejection (D-M1)', async () => {
    const s = mk();
    s.failPhases.add('refreshUniverse');
    traceCycleCalls(s);
    // Last phase: pre-fix its rejection was the unhandled one that crashed
    // the process (Node >=15 default --unhandled-rejections=throw).
    await expect(internals(s).periodicMaintenance()).resolves.toBeUndefined();
    expect(s.calls).toContain('refreshUniverse');
  });

  it('I6: a throwing syncOpenTradesCache does NOT abort the cycle (D-M1)', async () => {
    const s = mk();
    s.failPhases.add('syncCache');
    traceCycleCalls(s);
    await expect(internals(s).periodicMaintenance()).resolves.toBeUndefined();
    expect(s.calls).toContain('tournament');
    expect(s.calls).toContain('refreshUniverse');
  });

  // ─── I7: property — full failure-subset sweep never rejects ────────────────

  it('I7: for EVERY subset of failing phases the cycle resolves, attempts ALL phases in order, and warns once per failure (M3)', async () => {
    const phases: Phase[] = ['flushMtm', 'resolve', 'syncCache', 'tournament', 'refreshSigma', 'refreshUniverse'];
    const fullOrder = ['flushMtm', 'resolve', 'syncCache', 'tournament', 'refreshSigma', 'refreshUniverse'];
    for (let mask = 0; mask < 1 << phases.length; mask += 1) {
      const s = mk();
      loggerWarn.mockClear();
      phases.forEach((p, i) => {
        if (mask & (1 << i)) s.failPhases.add(p);
      });
      traceCycleCalls(s);
      // resolve failure must be a REJECTION (async phase), the rest throw.
      mockedResolve.mockImplementation(async () => {
        s.calls.push('resolve');
        if (s.failPhases.has('resolve')) throw new Error('resolve-boom');
        return { checked: 0, resolved: 0, stillOpen: 0, details: [] };
      });
      // M3: the tournament bit must ACTUALLY inject a failure (traceCycleCalls
      // alone would silently return [] and leave the mask bit a no-op).
      mockedTournament.mockImplementation(() => {
        s.calls.push('tournament');
        if (s.failPhases.has('tournament')) throw new Error('tournament-boom');
        return [];
      });
      const result = await internals(s).periodicMaintenance().then(
        () => 'resolved' as const,
        () => 'rejected' as const,
      );
      expect(result, `mask=${mask}`).toBe('resolved');
      // M3(a): EVERY phase is attempted in strict order for every mask —
      // fail-soft means a failing phase records its attempt then the cycle
      // continues. A skip-everything implementation would fail this.
      expect(s.calls, `mask=${mask}`).toEqual(fullOrder);
      // M3(c): exactly one logger.warn per failing phase (no silent swallow).
      expect(loggerWarn, `mask=${mask}`).toHaveBeenCalledTimes(s.failPhases.size);
    }
  });

  // ─── I8-I12: pruned-arm mutation gate ──────────────────────────────────────

  const runMutate = async (s: TestMaintainer, board: StrategyLeaderboardEntry[]): Promise<void> => {
    await internals(s).autoMutatePrunedArms(board, 1_700_000_000_000);
  };

  it('I8: PRUNED_NOW transition mutates regardless of status/generation', async () => {
    const s = mk();
    fetchMock.mockResolvedValue({ ok: true, json: async () => llmBody(validLlmContent) });
    await runMutate(s, [entry({ status: 'active', generation: 0, transition: 'PRUNED_NOW' })]);
    expect(mockedEvolve).toHaveBeenCalledTimes(1);
    expect(mockedEvolve).toHaveBeenCalledWith(
      store,
      expect.objectContaining({
        strategy: 'endgame-bond',
        hypothesis: VALID_HYPOTHESIS,
        newRule: VALID_RULE,
        now: 1_700_000_000_000,
      }),
    );
  });

  it('I9: a pruned arm at generation 1 gets exactly one mutation attempt', async () => {
    const s = mk();
    fetchMock.mockResolvedValue({ ok: true, json: async () => llmBody(validLlmContent) });
    await runMutate(s, [entry({ status: 'pruned', generation: 1, shadowGenTrades: 0, shadowGenAvgClvBps: null })]);
    expect(mockedEvolve).toHaveBeenCalledTimes(1);
  });

  it('I10: shadow-proof gate boundaries — >=4 trades AND negative CLV (null is fail-closed)', async () => {
    const cases: Array<[Partial<StrategyLeaderboardEntry>, boolean]> = [
      // [entry overrides, expected evolve call]
      [{ status: 'pruned', generation: 2, shadowGenTrades: 4, shadowGenAvgClvBps: -0.5 }, true], // boundary 4
      [{ status: 'pruned', generation: 2, shadowGenTrades: 3, shadowGenAvgClvBps: -0.5 }, false], // 3 < 4
      [{ status: 'pruned', generation: 2, shadowGenTrades: 5, shadowGenAvgClvBps: null }, false], // null -> ?? 0 -> fail-closed
      [{ status: 'pruned', generation: 2, shadowGenTrades: 5, shadowGenAvgClvBps: 0 }, false], // 0 not < 0
      [{ status: 'pruned', generation: 2, shadowGenTrades: 5, shadowGenAvgClvBps: -0.0001 }, true], // tiny negative
      [{ status: 'pruned', generation: 2, shadowGenTrades: 5, shadowGenAvgClvBps: 12 }, false], // positive CLV
    ];
    for (const [over, shouldEvolve] of cases) {
      mockedEvolve.mockClear();
      fetchMock.mockClear();
      fetchMock.mockResolvedValue({ ok: true, json: async () => llmBody(validLlmContent) });
      const s = mk();
      await runMutate(s, [entry(over)]);
      expect(mockedEvolve, JSON.stringify(over)).toHaveBeenCalledTimes(shouldEvolve ? 1 : 0);
    }
  });

  it('I11: an active arm without a transition never mutates', async () => {
    const s = mk();
    await runMutate(s, [entry({ status: 'active', generation: 3, shadowGenTrades: 9, shadowGenAvgClvBps: -50 })]);
    expect(mockedEvolve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ─── I13: LLM response validation ──────────────────────────────────────────

  it('I13a: HTTP !ok skips the evolve call', async () => {
    const s = mk();
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    await runMutate(s, [entry({ status: 'pruned', generation: 1 })]);
    expect(mockedEvolve).not.toHaveBeenCalled();
  });

  it('I13b: missing braces, ambiguous brace order and parse throws are all skipped', async () => {
    const badBodies = [
      'no json here', // st === -1
      '{', // en === -1 <= st
      '}{', // en (0) <= st (1)
      '{"hypothesis": "unclosed', // parse throw
    ];
    for (const content of badBodies) {
      mockedEvolve.mockClear();
      fetchMock.mockClear();
      fetchMock.mockResolvedValue({ ok: true, json: async () => llmBody(content) });
      const s = mk();
      await expect(runMutate(s, [entry({ status: 'pruned', generation: 1 })])).resolves.toBeUndefined();
      expect(mockedEvolve, content).not.toHaveBeenCalled();
    }
  });

  it('I13c: hypothesis/rule trim-length boundaries (>=10 / >=15) gate the evolve call', async () => {
    const cases: Array<[string, string, boolean]> = [
      ['0123456789', VALID_RULE, true], // hypothesis exactly 10
      ['012345678', VALID_RULE, false], // hypothesis 9
      [VALID_HYPOTHESIS, '0123456789abcde', true], // rule exactly 15
      [VALID_HYPOTHESIS, '0123456789abcd', false], // rule 14
      ['   0123456789   ', VALID_RULE, true], // trim counts (10 after trim)
      [VALID_HYPOTHESIS, '  short  ', false], // rule 5 after trim
      [VALID_HYPOTHESIS, 42 as unknown as string, false], // non-string rule
      [VALID_HYPOTHESIS, null as unknown as string, false], // null rule
    ];
    for (const [hypothesis, rule, shouldEvolve] of cases) {
      mockedEvolve.mockClear();
      fetchMock.mockClear();
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => llmBody(JSON.stringify({ hypothesis, rule })),
      });
      const s = mk();
      await runMutate(s, [entry({ status: 'pruned', generation: 1 })]);
      expect(mockedEvolve, `h=${JSON.stringify(hypothesis)} r=${JSON.stringify(rule)}`).toHaveBeenCalledTimes(
        shouldEvolve ? 1 : 0,
      );
    }
  });

  it('I13d: a JSON object missing hypothesis/rule fields does not evolve', async () => {
    const s = mk();
    fetchMock.mockResolvedValue({ ok: true, json: async () => llmBody(JSON.stringify({ hypothesis: 'x'.repeat(10) })) });
    await runMutate(s, [entry({ status: 'pruned', generation: 1 })]);
    expect(mockedEvolve).not.toHaveBeenCalled();
  });

  // ─── I14: per-arm isolation ────────────────────────────────────────────────

  it('I14: one arm fetch rejection never skips the next arm', async () => {
    const s = mk();
    fetchMock
      .mockRejectedValueOnce(new Error('network-down'))
      .mockResolvedValueOnce({ ok: true, json: async () => llmBody(validLlmContent) });
    const board = [
      entry({ name: 'arm-a', status: 'pruned', generation: 1 }),
      entry({ name: 'arm-b', status: 'pruned', generation: 1 }),
    ];
    await expect(runMutate(s, board)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockedEvolve).toHaveBeenCalledTimes(1);
    expect(mockedEvolve).toHaveBeenCalledWith(
      store,
      expect.objectContaining({ strategy: 'arm-b' }),
    );
  });

  it('I14b: a throwing evolveStrategyArm is swallowed and the cycle continues', async () => {
    const s = mk();
    fetchMock.mockResolvedValue({ ok: true, json: async () => llmBody(validLlmContent) });
    mockedEvolve.mockImplementation(() => {
      throw new Error('EVOLVE_RATE_LIMITED');
    });
    await expect(
      runMutate(s, [
        entry({ name: 'arm-a', status: 'pruned', generation: 1 }),
        entry({ name: 'arm-b', status: 'pruned', generation: 1 }),
      ]),
    ).resolves.toBeUndefined();
    expect(mockedEvolve).toHaveBeenCalledTimes(2);
  });

  // ─── I15: LLM fetch timeout guard wiring ───────────────────────────────────

  it('I15: the LLM fetch carries an AbortSignal timeout guard', async () => {
    const s = mk();
    fetchMock.mockResolvedValue({ ok: true, json: async () => llmBody(validLlmContent) });
    await runMutate(s, [entry({ status: 'pruned', generation: 1 })]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});