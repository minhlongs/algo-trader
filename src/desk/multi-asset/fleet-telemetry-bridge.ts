/**
 * fleet-telemetry-bridge.ts — Anonymized Federated Telemetry Exporter & Aggregator (< 195 LOC).
 *
 * Strictly 100% Paper Mode / Read-Only (`liveTradingEnabled: false`):
 *  - Export allowlist: `nodeHash` (12-char SHA-256), `gitSha`, `postureMode`, aggregate scorecard,
 *    per-arm stats, `zeroTradeStreak`, and `multiAssetShadowCount`. Zero PII, secrets, or paths.
 *  - Aggregator: deduplicates `fleet-node-*.json` by `nodeHash` (latest wins), drops stale (> 24h)
 *    or malformed payloads, clamps `wins <= closed`, and deterministically sorts `bleedingArms`.
 */

import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeWarPosture } from '../paper-recorder/poly-binh-phap-engine';
import { readPolySessionHandoff } from '../paper-recorder/poly-realtime-streamer';
import { SqlitePaperStore } from '../paper-recorder/sqlite-paper-store';
import { readShadowLedgerEntries } from './multi-asset-shadow-ledger';

export interface NodeArmStat {
  readonly arm: string; readonly closed: number; readonly wins: number; readonly netPnlUsd: number;
}

export interface AnonymizedNodeTelemetry {
  readonly schemaVersion: 1; readonly liveTradingEnabled: false; readonly nodeHash: string;
  readonly gitSha: string; readonly timestampIso: string; readonly postureMode: string;
  readonly closedTrades: number; readonly winRate: number; readonly brierScore: number | null;
  readonly zeroTradeStreak: number; readonly multiAssetShadowCount: number; readonly armStats: readonly NodeArmStat[];
}

export interface FleetArmRollup {
  readonly arm: string; readonly reportingNodes: number; readonly closed: number;
  readonly wins: number; readonly netPnlUsd: number;
}

export interface FleetTelemetrySummary {
  readonly schemaVersion: 1; readonly liveTradingEnabled: false; readonly generatedAtIso: string;
  readonly activeNodes: number; readonly staleVersionNodes: number; readonly totalClosedTrades: number;
  readonly starvedNodes: number; readonly avgBrierScore: number | null;
  readonly armRollup: readonly FleetArmRollup[]; readonly bleedingArms: readonly FleetArmRollup[];
}

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const finiteOr = (v: unknown, fb: number): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fb;
};
const round2 = (n: number): number => Math.round(n * 100) / 100 || 0;

let cachedHardwareUuid: string | null | undefined;
function detectHardwareUuid(): string | null {
  if (cachedHardwareUuid !== undefined) return cachedHardwareUuid;
  if (os.platform() !== 'darwin') { cachedHardwareUuid = null; return null; }
  try {
    const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500,
    });
    const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
    cachedHardwareUuid = m?.[1] || null;
  } catch { cachedHardwareUuid = null; }
  return cachedHardwareUuid;
}

export function computeAnonymousNodeHash(seed?: string): string {
  const raw = seed ?? detectHardwareUuid() ?? `${os.hostname()}:${os.arch()}:${os.platform()}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

function detectGitSha(cwd: string): string {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim() || 'unknown';
  } catch { return 'unknown'; }
}

export function exportAnonymizedNodeTelemetry(opts: {
  readonly dbPath: string; readonly cwd?: string; readonly nodeSeed?: string; readonly nowMs?: number;
}): AnonymizedNodeTelemetry {
  const nowMs = opts.nowMs ?? Date.now();
  const dataDir = path.dirname(opts.dbPath);
  const handoff = readPolySessionHandoff(path.join(dataDir, 'poly-next-input.json'));
  const shadowCount = readShadowLedgerEntries(path.join(dataDir, 'multi-asset-shadow-ledger.jsonl')).length;
  let closedTrades = 0, winRate = 0, brierScore: number | null = null, postureMode = 'CHINH_CHIEN';
  const armMap = new Map<string, { closed: number; wins: number; netPnlUsd: number }>();

  if (fs.existsSync(opts.dbPath)) {
    const store = new SqlitePaperStore(opts.dbPath, { readOnly: true });
    try {
      const card = store.scorecard(nowMs, 2);
      closedTrades = finiteOr(card.closed, 0);
      winRate = finiteOr(card.winRate, 0);
      brierScore = card.brierScore !== null && Number.isFinite(card.brierScore) ? Number(card.brierScore.toFixed(4)) : null;
      const openMtmPnl = store.list({ status: 'open', limit: 1000 }).reduce((a, r) => a + finiteOr(r.mtm_pnl, 0), 0);
      postureMode = computeWarPosture({ dailyRealizedPnl: finiteOr(card.dailyRealizedPnl, 0), openMtmPnl, brierScore }).mode;
      for (const row of store.list({ status: 'closed', limit: 10_000 })) {
        const arm = String(row.strategy || 'unknown').trim().slice(0, 48) || 'unknown';
        const pnl = finiteOr(row.pnl, 0);
        const cur = armMap.get(arm) ?? { closed: 0, wins: 0, netPnlUsd: 0 };
        cur.closed += 1;
        if (pnl > 0) cur.wins += 1;
        cur.netPnlUsd = round2(cur.netPnlUsd + pnl);
        armMap.set(arm, cur);
      }
    } finally { store.close(); }
  }

  return {
    schemaVersion: 1, liveTradingEnabled: false,
    nodeHash: computeAnonymousNodeHash(opts.nodeSeed),
    gitSha: detectGitSha(opts.cwd ?? process.cwd()),
    timestampIso: new Date(nowMs).toISOString(),
    postureMode, closedTrades, winRate, brierScore,
    zeroTradeStreak: Math.max(0, Math.round(finiteOr(handoff.consecutiveZeroTradeTurns, 0))),
    multiAssetShadowCount: shadowCount,
    armStats: [...armMap.entries()].map(([arm, s]) => ({ arm, ...s })),
  };
}

export function aggregateFleetTelemetry(
  inboxDir: string,
  opts?: { readonly nowMs?: number; readonly targetGitSha?: string; readonly outPath?: string },
): FleetTelemetrySummary {
  const nowMs = opts?.nowMs ?? Date.now();
  const latestByNode = new Map<string, { tsMs: number; packet: AnonymizedNodeTelemetry }>();
  if (fs.existsSync(inboxDir)) {
    for (const name of fs.readdirSync(inboxDir)) {
      if (!name.startsWith('fleet-node-') || !name.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(inboxDir, name), 'utf8')) as Partial<AnonymizedNodeTelemetry>;
        if (!raw || typeof raw !== 'object' || typeof raw.nodeHash !== 'string' || !/^[a-f0-9]{8,32}$/i.test(raw.nodeHash)) continue;
        const nodeHash = raw.nodeHash.toLowerCase();
        const tsMs = Date.parse(String(raw.timestampIso ?? ''));
        if (!Number.isFinite(tsMs) || nowMs - tsMs > MAX_AGE_MS || tsMs > nowMs + 60_000) continue;
        const prev = latestByNode.get(nodeHash);
        if (!prev || tsMs > prev.tsMs) {
          latestByNode.set(nodeHash, { tsMs, packet: { ...(raw as AnonymizedNodeTelemetry), nodeHash } });
        }
      } catch { /* ignore malformed packet */ }
    }
  }

  let staleVersionNodes = 0, totalClosedTrades = 0, starvedNodes = 0;
  const briers: number[] = [];
  const arms = new Map<string, { nodes: Set<string>; closed: number; wins: number; netPnlUsd: number }>();

  for (const { packet } of latestByNode.values()) {
    if (opts?.targetGitSha && packet.gitSha !== opts.targetGitSha) { staleVersionNodes += 1; continue; }
    totalClosedTrades += Math.max(0, Math.round(finiteOr(packet.closedTrades, 0)));
    if (finiteOr(packet.zeroTradeStreak, 0) >= 6) starvedNodes += 1;
    if (typeof packet.brierScore === 'number' && Number.isFinite(packet.brierScore)) briers.push(packet.brierScore);
    for (const a of Array.isArray(packet.armStats) ? packet.armStats : []) {
      const armName = typeof a?.arm === 'string' ? a.arm.trim() : '';
      const closed = Math.max(0, Math.round(finiteOr(a?.closed, 0)));
      if (!/^[a-zA-Z0-9._-]{1,48}$/.test(armName) || closed <= 0) continue;
      const wins = Math.min(closed, Math.max(0, Math.round(finiteOr(a?.wins, 0))));
      const cur = arms.get(armName) ?? { nodes: new Set<string>(), closed: 0, wins: 0, netPnlUsd: 0 };
      cur.nodes.add(packet.nodeHash);
      cur.closed += closed;
      cur.wins += wins;
      cur.netPnlUsd = round2(cur.netPnlUsd + finiteOr(a?.netPnlUsd, 0));
      arms.set(armName, cur);
    }
  }

  const armRollup: FleetArmRollup[] = [...arms.entries()]
    .map(([arm, v]) => ({ arm, reportingNodes: v.nodes.size, closed: v.closed, wins: v.wins, netPnlUsd: v.netPnlUsd }))
    .sort((a, b) => a.netPnlUsd - b.netPnlUsd || a.arm.localeCompare(b.arm));
  const bleedingArms = armRollup.filter(
    (a) => a.reportingNodes >= 2 && a.closed >= 6 && a.wins / a.closed < 0.35 && a.netPnlUsd <= -20,
  );
  const summary: FleetTelemetrySummary = {
    schemaVersion: 1, liveTradingEnabled: false,
    generatedAtIso: new Date(nowMs).toISOString(),
    activeNodes: latestByNode.size - staleVersionNodes,
    staleVersionNodes, totalClosedTrades, starvedNodes,
    avgBrierScore: briers.length > 0 ? Number((briers.reduce((a, b) => a + b, 0) / briers.length).toFixed(4)) : null,
    armRollup, bleedingArms,
  };

  if (opts?.outPath) {
    const tmp = `${opts.outPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, opts.outPath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }
  return summary;
}
