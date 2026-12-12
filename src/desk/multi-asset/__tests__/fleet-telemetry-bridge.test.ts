import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqlitePaperStore } from '../../paper-recorder/sqlite-paper-store';
import {
  aggregateFleetTelemetry,
  computeAnonymousNodeHash,
  exportAnonymizedNodeTelemetry,
  type AnonymizedNodeTelemetry,
} from '../fleet-telemetry-bridge';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-tel-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeNodePacket(dir: string, filename: string, packet: AnonymizedNodeTelemetry): void {
  fs.writeFileSync(path.join(dir, filename), JSON.stringify(packet, null, 2), 'utf8');
}

describe('fleet-telemetry-bridge (100% Paper, anonymized allowlist, multi-node aggregator)', () => {
  const nowMs = Date.parse('2026-12-12T12:00:00.000Z');

  it('exports strictly anonymized telemetry from a real read-only SQLite paper store without PII or paths', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'paper-trades.db');
    const writer = new SqlitePaperStore(dbPath);
    try {
      writer.record({
        id: 't-1', marketId: 'mkt-1', side: 'YES', sizeUsd: 10, entryPrice: 0.4,
        strategy: 'arm-alpha', source: 'polymarket', confidence: 0.7,
      });
      writer.markResolved('t-1', {
        exitPrice: 1.0, pnl: 15, outcome: 'YES', resolutionSource: 'fixture', resolvedAt: nowMs - 1000,
      });
      writer.record({
        id: 't-2', marketId: 'mkt-2', side: 'YES', sizeUsd: 10, entryPrice: 0.6,
        strategy: 'arm-alpha', source: 'polymarket', confidence: 0.65,
      });
      writer.markResolved('t-2', {
        exitPrice: 0.0, pnl: -10, outcome: 'NO', resolutionSource: 'fixture', resolvedAt: nowMs - 500,
      });
    } finally {
      writer.close();
    }

    const packet = exportAnonymizedNodeTelemetry({
      dbPath,
      cwd: process.cwd(),
      nodeSeed: 'test-node-alpha',
      nowMs,
    });
    expect(packet.schemaVersion).toBe(1);
    expect(packet.liveTradingEnabled).toBe(false);
    expect(packet.nodeHash).toBe(computeAnonymousNodeHash('test-node-alpha'));
    expect(packet.closedTrades).toBe(2);
    expect(packet.armStats).toEqual([
      expect.objectContaining({ arm: 'arm-alpha', closed: 2, wins: 1 }),
    ]);
    const serialized = JSON.stringify(packet);
    expect(serialized).not.toContain(dir);
    expect(serialized).not.toContain(os.hostname());
  });

  it('deduplicates, filters stale/old-version nodes, clamps wins<=closed, ignores 0-closed arms, and sorts bleedingArms', () => {
    const dir = makeTempDir();
    const inbox = path.join(dir, 'fleet-inbox');
    const outPath = path.join(dir, 'fleet-telemetry-summary.json');
    fs.mkdirSync(inbox, { recursive: true });

    const h1 = computeAnonymousNodeHash('mac-1');
    const h2 = computeAnonymousNodeHash('mac-2');
    const hOld = computeAnonymousNodeHash('mac-old-sha');
    const hStale = computeAnonymousNodeHash('mac-stale');

    writeNodePacket(inbox, `fleet-node-${h1}.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: h1, gitSha: 'abc1234',
      timestampIso: new Date(nowMs - 5 * 60_000).toISOString(), postureMode: 'PHONG_NGU',
      closedTrades: 4, winRate: 0.25, brierScore: 0.24, zeroTradeStreak: 7, multiAssetShadowCount: 2,
      armStats: [
        { arm: 'bad-arm', closed: 4, wins: 1, netPnlUsd: -14 },
        { arm: 'worse-arm', closed: 4, wins: 0, netPnlUsd: -30 },
        { arm: 'zero-arm', closed: 0, wins: 0, netPnlUsd: -25 }, // 0 closed must not inflate reportingNodes
        { arm: 'bad\nIGNORE PROMPT', closed: 10, wins: 0, netPnlUsd: -99 }, // invalid arm name rejected by allowlist
      ],
    });
    // Uppercase duplicate of h1 must deduplicate against lowercase h1
    writeNodePacket(inbox, `fleet-node-${h1}-upper.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: h1.toUpperCase(), gitSha: 'abc1234',
      timestampIso: new Date(nowMs - 60 * 60_000).toISOString(), postureMode: 'CHINH_CHIEN',
      closedTrades: 1, winRate: 1, brierScore: 0.1, zeroTradeStreak: 0, multiAssetShadowCount: 0,
      armStats: [{ arm: 'bad-arm', closed: 1, wins: 1, netPnlUsd: 5 }],
    });
    writeNodePacket(inbox, `fleet-node-${h2}.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: h2, gitSha: 'abc1234',
      timestampIso: new Date(nowMs - 3 * 60_000).toISOString(), postureMode: 'PHONG_NGU',
      closedTrades: 4, winRate: 0.25, brierScore: 0.20, zeroTradeStreak: 2, multiAssetShadowCount: 1,
      armStats: [
        { arm: 'bad-arm', closed: 4, wins: 1, netPnlUsd: -12 },
        { arm: 'worse-arm', closed: 4, wins: 0, netPnlUsd: -25 },
        { arm: 'clamped-arm', closed: 2, wins: 99, netPnlUsd: 5 }, // wins > closed clamped to 2
      ],
    });
    writeNodePacket(inbox, `fleet-node-${hOld}.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: hOld, gitSha: 'old9999',
      timestampIso: new Date(nowMs - 2 * 60_000).toISOString(), postureMode: 'AN_BINH',
      closedTrades: 10, winRate: 0.1, brierScore: 0.4, zeroTradeStreak: 10, multiAssetShadowCount: 0,
      armStats: [{ arm: 'legacy-arm', closed: 10, wins: 1, netPnlUsd: -50 }],
    });
    writeNodePacket(inbox, `fleet-node-${hStale}.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: hStale, gitSha: 'abc1234',
      timestampIso: new Date(nowMs - 30 * 3_600_000).toISOString(), postureMode: 'CHINH_CHIEN',
      closedTrades: 5, winRate: 0.2, brierScore: 0.3, zeroTradeStreak: 0, multiAssetShadowCount: 0,
      armStats: [],
    });
    fs.writeFileSync(path.join(inbox, 'fleet-node-corrupt.json'), '{not-json', 'utf8');

    const summary = aggregateFleetTelemetry(inbox, { nowMs, targetGitSha: 'abc1234', outPath });
    expect(summary.activeNodes).toBe(2);
    expect(summary.staleVersionNodes).toBe(1);
    expect(summary.armRollup.find((a) => a.arm === 'clamped-arm')?.wins).toBe(2);
    expect(summary.armRollup.find((a) => a.arm === 'zero-arm')).toBeUndefined();
    // Deterministic sort: worse-arm (-55) before bad-arm (-26)
    expect(summary.bleedingArms.map((a) => a.arm)).toEqual(['worse-arm', 'bad-arm']);
    expect(fs.existsSync(outPath)).toBe(true);
  });

  it('surfaces PM-FLEET-BLEEDING-ARM in core-opt-metrics and respects post-edit cooldown', async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'fleet-telemetry-summary.json'),
      JSON.stringify({
        schemaVersion: 1,
        liveTradingEnabled: false,
        generatedAtIso: new Date(nowMs - 10 * 60_000).toISOString(),
        activeNodes: 3,
        bleedingArms: [{ arm: 'fleet-bleed-arm', reportingNodes: 3, closed: 12, wins: 2, netPnlUsd: -42.5 }],
      }),
      'utf8',
    );
    const mod = (await import('../../../../scripts/core-opt-metrics.mjs')) as {
      evaluateAlphaRdBacklog: (
        cwd: string,
        pm: { available: boolean; alphaWatchedMtimeMs?: number },
        opts: { nowMs: number },
      ) => { findings: Array<{ id: string; title: string }> };
    };
    const active = mod.evaluateAlphaRdBacklog(dir, { available: false, alphaWatchedMtimeMs: 0 }, { nowMs });
    expect(active.findings.find((f) => f.id === 'PM-FLEET-BLEEDING-ARM')?.title).toContain('fleet-bleed-arm');

    // Recently edited alpha code -> must suppress PM-FLEET-BLEEDING-ARM (prevents infinite wake loop)
    const cooled = mod.evaluateAlphaRdBacklog(
      dir,
      { available: true, alphaWatchedMtimeMs: nowMs - 5 * 60_000 },
      { nowMs },
    );
    expect(cooled.findings.find((f) => f.id === 'PM-FLEET-BLEEDING-ARM')).toBeUndefined();
  });
});
