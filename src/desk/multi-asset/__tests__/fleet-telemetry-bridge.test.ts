import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

  it('exports strictly anonymized node telemetry without PII, hostnames, or file paths', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'paper-trades.db');
    const packet = exportAnonymizedNodeTelemetry({
      dbPath,
      cwd: process.cwd(),
      nodeSeed: 'test-node-alpha',
      nowMs,
    });
    expect(packet.schemaVersion).toBe(1);
    expect(packet.liveTradingEnabled).toBe(false);
    expect(packet.nodeHash).toBe(computeAnonymousNodeHash('test-node-alpha'));
    expect(packet.nodeHash).toMatch(/^[a-f0-9]{12}$/);
    const serialized = JSON.stringify(packet);
    expect(serialized).not.toContain(dir);
    expect(serialized).not.toContain(os.hostname());
  });

  it('deduplicates by nodeHash, filters stale/old-version nodes, and flags fleet-wide bleedingArms', () => {
    const dir = makeTempDir();
    const inbox = path.join(dir, 'fleet-inbox');
    const outPath = path.join(dir, 'fleet-telemetry-summary.json');
    fs.mkdirSync(inbox, { recursive: true });

    const h1 = computeAnonymousNodeHash('mac-1');
    const h2 = computeAnonymousNodeHash('mac-2');
    const hOld = computeAnonymousNodeHash('mac-old-sha');
    const hStale = computeAnonymousNodeHash('mac-stale');

    // Node 1 (older packet superseded by newer packet)
    writeNodePacket(inbox, `fleet-node-${h1}-old.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: h1, gitSha: 'abc1234',
      timestampIso: new Date(nowMs - 60 * 60_000).toISOString(), postureMode: 'CHINH_CHIEN',
      closedTrades: 1, winRate: 1, brierScore: 0.1, zeroTradeStreak: 0, multiAssetShadowCount: 0,
      armStats: [{ arm: 'bad-arm', closed: 1, wins: 1, netPnlUsd: 5 }],
    });
    writeNodePacket(inbox, `fleet-node-${h1}.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: h1, gitSha: 'abc1234',
      timestampIso: new Date(nowMs - 5 * 60_000).toISOString(), postureMode: 'PHONG_NGU',
      closedTrades: 4, winRate: 0.25, brierScore: 0.24, zeroTradeStreak: 7, multiAssetShadowCount: 2,
      armStats: [{ arm: 'bad-arm', closed: 4, wins: 1, netPnlUsd: -14 }],
    });
    // Node 2 (same gitSha, same bleeding arm)
    writeNodePacket(inbox, `fleet-node-${h2}.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: h2, gitSha: 'abc1234',
      timestampIso: new Date(nowMs - 3 * 60_000).toISOString(), postureMode: 'PHONG_NGU',
      closedTrades: 4, winRate: 0.25, brierScore: 0.20, zeroTradeStreak: 2, multiAssetShadowCount: 1,
      armStats: [{ arm: 'bad-arm', closed: 4, wins: 1, netPnlUsd: -12 }],
    });
    // Node 3 (outdated gitSha -> counted in staleVersionNodes, excluded from bleedingArms)
    writeNodePacket(inbox, `fleet-node-${hOld}.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: hOld, gitSha: 'old9999',
      timestampIso: new Date(nowMs - 2 * 60_000).toISOString(), postureMode: 'AN_BINH',
      closedTrades: 10, winRate: 0.1, brierScore: 0.4, zeroTradeStreak: 10, multiAssetShadowCount: 0,
      armStats: [{ arm: 'legacy-arm', closed: 10, wins: 1, netPnlUsd: -50 }],
    });
    // Node 4 (stale > 24h -> dropped completely)
    writeNodePacket(inbox, `fleet-node-${hStale}.json`, {
      schemaVersion: 1, liveTradingEnabled: false, nodeHash: hStale, gitSha: 'abc1234',
      timestampIso: new Date(nowMs - 30 * 3_600_000).toISOString(), postureMode: 'CHINH_CHIEN',
      closedTrades: 5, winRate: 0.2, brierScore: 0.3, zeroTradeStreak: 0, multiAssetShadowCount: 0,
      armStats: [],
    });
    // Corrupted JSON file -> safely ignored
    fs.writeFileSync(path.join(inbox, 'fleet-node-corrupt.json'), '{not-json', 'utf8');

    const summary = aggregateFleetTelemetry(inbox, { nowMs, targetGitSha: 'abc1234', outPath });
    expect(summary.activeNodes).toBe(2);
    expect(summary.staleVersionNodes).toBe(1);
    expect(summary.totalClosedTrades).toBe(8);
    expect(summary.starvedNodes).toBe(1);
    expect(summary.avgBrierScore).toBe(0.22);
    expect(summary.bleedingArms).toHaveLength(1);
    expect(summary.bleedingArms[0]).toMatchObject({
      arm: 'bad-arm',
      reportingNodes: 2,
      closed: 8,
      wins: 2,
      netPnlUsd: -26,
    });
    expect(fs.existsSync(outPath)).toBe(true);
  });

  it('surfaces PM-FLEET-BLEEDING-ARM inside core-opt-metrics evaluateAlphaRdBacklog for qwen-code', async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'fleet-telemetry-summary.json'),
      JSON.stringify({
        schemaVersion: 1,
        liveTradingEnabled: false,
        generatedAtIso: new Date(nowMs).toISOString(),
        activeNodes: 3,
        bleedingArms: [{ arm: 'fleet-bleed-arm', reportingNodes: 3, closed: 12, wins: 2, netPnlUsd: -42.5 }],
      }),
      'utf8',
    );
    const mod = (await import('../../../../scripts/core-opt-metrics.mjs')) as {
      evaluateAlphaRdBacklog: (cwd: string, pm: unknown, opts: { nowMs: number }) => { findings: Array<{ id: string; title: string }> };
    };
    const res = mod.evaluateAlphaRdBacklog(dir, { available: false }, { nowMs });
    const fleetFinding = res.findings.find((f) => f.id === 'PM-FLEET-BLEEDING-ARM');
    expect(fleetFinding).toBeDefined();
    expect(fleetFinding?.title).toContain('fleet-bleed-arm');
    expect(fleetFinding?.title).toContain('3 nodes');
  });
});
