import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildBestShadowProbeCmd,
  evaluateHarvestCandidates,
} from '../poly-harvest-and-shadow-weapons';

const RISK_GUARD_PATH = path.resolve(
  __dirname,
  '../../../../scripts/polykit-metal/hooks/poly-risk-guard.cjs',
);

describe('poly-harvest-and-shadow-weapons', () => {
  it('flags [HARVEST_NOW] on YES and NO sides (captured>=80%, remainingEdge<1.5%, ceiling) and ignores shadow/null/NaN', () => {
    const out = evaluateHarvestCandidates([
      // YES captured 90% of edge (entry 0.35, fair 0.55, mtm 0.53) -> HARVEST
      { id: 'kex20', side: 'YES', mode: 'active', entry_price: 0.35, mtm_price: 0.53, mtm_pnl: 4.22, est_prob: 0.55 },
      // NO side below 0.93 ceiling: entry 0.60, fairYes 0.20 (sideFair 0.80), mtm 0.77 -> 85% captured -> HARVEST
      { id: 'noCap', side: 'NO', mode: 'active', entry_price: 0.6, mtm_price: 0.77, mtm_pnl: 3.1, est_prob: 0.2 },
      // NO side thin remaining edge (<1.5%): entry 0.70, fairYes 0.25 (sideFair 0.75), mtm 0.738 -> rem=1.2% (76% captured) -> HARVEST
      { id: 'noThin', side: 'NO', mode: 'active', entry_price: 0.7, mtm_price: 0.738, mtm_pnl: 1.8, est_prob: 0.25 },
      // Shadow, null MTM, low captured, losing, NaN -> all excluded
      { id: 'shd1', side: 'YES', mode: 'shadow', entry_price: 0.35, mtm_price: 0.54, mtm_pnl: 5.0, est_prob: 0.55 },
      { id: 'null1', side: 'YES', mode: 'active', entry_price: 0.35, mtm_price: null, mtm_pnl: null, est_prob: 0.55 },
      { id: 'hold1', side: 'YES', mode: 'active', entry_price: 0.35, mtm_price: 0.4, mtm_pnl: 2.0, est_prob: 0.55 },
      { id: 'loss1', side: 'YES', mode: 'active', entry_price: 0.5, mtm_price: 0.45, mtm_pnl: -3.0, est_prob: 0.6 },
      { id: 'nan1', side: 'YES', mode: 'active', entry_price: Number.NaN, mtm_price: 0.95, mtm_pnl: 5.0, est_prob: 0.6 },
    ]);

    expect(out.map((c) => c.tradeId)).toEqual(['kex20', 'noCap', 'noThin']);
    expect(out[0].capturedPct).toBe(90);
    expect(out[1].reason).toBe('captured_85pct_of_edge');
    expect(out[2].reason).toBe('remaining_edge_thin(120bps)');
    expect(out[2].remainingEdgeBps).toBe(120);
  });

  it('emits poly-risk-guard-compliant BEST_SHADOW_CMD with --price, edge in [2%,35%], valid theme, and >=15-char thesis', () => {
    // Normal mode with low streak -> null
    expect(
      buildBestShadowProbeCmd({
        postureMode: 'CHINH_CHIEN',
        zeroTradeStreak: 2,
        candidates: [
          { conditionId: '0xabc', side: 'YES', entryPrice: 0.5, probYes: 0.62, edgeBps: 1200, strategyArm: 'macro-consensus-arb', theme: 'macro', thesis: 'Clean macro edge verification test' },
        ],
      }),
    ).toBeNull();

    // Implausible >35% raw edge must be filtered out (prevents P3_THESIS_INVERSION_EDGE)
    expect(
      buildBestShadowProbeCmd({
        postureMode: 'AN_BINH',
        zeroTradeStreak: 10,
        candidates: [
          { conditionId: '0xhuge', side: 'YES', entryPrice: 0.4, probYes: 0.9, edgeBps: 5000, strategyArm: 'catalyst-news-lag', theme: 'weather', thesis: 'Implausible 50pct gap exceeds risk guard cap' },
        ],
      }),
    ).toBeNull();

    // AN_BINH with Weather + Macro -> picks Weather first, sanitizes untagged theme & short thesis, escapes quotes
    const res = buildBestShadowProbeCmd({
      postureMode: 'AN_BINH',
      zeroTradeStreak: 0,
      shadowSizeUsd: Number.NaN,
      candidates: [
        { conditionId: '0xmacro', side: 'NO', entryPrice: 0.7, probYes: 0.2, edgeBps: 1000, strategyArm: 'macro-consensus-arb', theme: 'untagged', thesis: 'Short' },
        { conditionId: '0xwx1', side: 'NO', entryPrice: 0.82, probYes: 0.08, edgeBps: 1000, strategyArm: 'catalyst-news-lag', theme: 'weather', thesis: "METAR KJFK obsMax > 75F; it's deterministic", isWeatherOracle: true },
      ],
    });
    expect(res).not.toBeNull();
    expect(res!.candidate.conditionId).toBe('0xwx1');
    expect(res!.line).toContain('--price 0.8200 --prob 0.080');
    expect(res!.line).toContain('--size 25');
    expect(res!.line).toContain("'METAR KJFK obsMax > 75F; it'\\''s deterministic'");

    // End-to-end verification: pipe emitted command directly through poly-risk-guard.cjs under AN_BINH!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-cmd-guard-'));
    try {
      const cmd = res!.line.replace(/^BEST_SHADOW_CMD:\s*/, '');
      const guard = spawnSync(process.execPath, [RISK_GUARD_PATH], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
        encoding: 'utf8',
        // Point PAPER_TRADES_DB (the var poly-risk-guard.cjs resolveDefaultDbPath()
        // actually reads) at a NEVER-CREATED file: the guard's fs.existsSync(dbPath)
        // gate then intentionally skips ALL DB-dependent checks (P3_MAX_SHADOW_OPEN,
        // duplicate-shadow, strategy-prune), so this verifies only the command-shape
        // guards (price format, size, theme sanitization, thesis escaping) without
        // touching the live ledger. DB state is nondeterministic by design.
        env: { ...process.env, PAPER_TRADES_DB: path.join(tmpDir, 'nonexistent.db') },
      });
      expect(guard.status, `poly-risk-guard rejected emitted BEST_SHADOW_CMD: ${guard.stderr}`).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
