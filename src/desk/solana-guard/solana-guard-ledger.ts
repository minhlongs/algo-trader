import { promises as fs } from 'fs';
import * as path from 'path';
import { ApiCostLedger, AtomicJsonStore } from '../guard-core';
import type {
  ClosedTrade,
  DoorCheckRecord,
  OpenPosition,
  ReaScorecard,
  SocialPulseResult,
} from './solana-guard-types';

const REA_GATE_TARGET = 150;
const STRUCTURAL_EXIT_REASONS = new Set(['dev_sold', 'top10_exit']);
const TRADES_LOCK_STALE_MS = 10_000;
const TRADES_LOCK_RETRY_MS = 10;
const TRADES_LOCK_MAX_WAIT_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return (left + right) / 2;
}

export class SolanaGuardLedger {
  readonly dataDir: string;
  readonly positionsStore: AtomicJsonStore<OpenPosition[]>;
  readonly costLedger: ApiCostLedger;
  private readonly checksPath: string;
  private readonly tradesPath: string;
  private readonly tradesLockPath: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.positionsStore = new AtomicJsonStore<OpenPosition[]>(
      path.join(dataDir, 'positions.json'),
    );
    this.costLedger = new ApiCostLedger(path.join(dataDir, 'costs.jsonl'));
    this.checksPath = path.join(dataDir, 'checks.jsonl');
    this.tradesPath = path.join(dataDir, 'trades.jsonl');
    this.tradesLockPath = `${this.tradesPath}.lock`;
  }

  async getOpenPositions(): Promise<OpenPosition[]> {
    return this.positionsStore.read([]);
  }

  async addOpenPosition(position: OpenPosition): Promise<OpenPosition[]> {
    return this.positionsStore.update([], (current) => {
      if (current.some((p) => p.mint === position.mint)) {
        return current;
      }
      return [...current, position];
    });
  }

  async tryAddOpenPosition(
    position: OpenPosition,
    maxOpenPositions: number,
  ): Promise<{
    added: boolean;
    reason?: 'duplicate' | 'max_open_positions';
    positions: OpenPosition[];
  }> {
    let added = false;
    let reason: 'duplicate' | 'max_open_positions' | undefined;
    const positions = await this.positionsStore.update([], (current) => {
      if (current.some((p) => p.mint === position.mint)) {
        reason = 'duplicate';
        return current;
      }
      if (current.length >= maxOpenPositions) {
        reason = 'max_open_positions';
        return current;
      }
      added = true;
      return [...current, position];
    });
    return { added, ...(reason ? { reason } : {}), positions };
  }

  async updatePositionPulse(
    mint: string,
    pulse: SocialPulseResult,
  ): Promise<boolean> {
    let updated = false;
    await this.positionsStore.update([], (current) => {
      const idx = current.findIndex((p) => p.mint === mint);
      if (idx === -1) {
        return current;
      }
      updated = true;
      const next = [...current];
      const existing = next[idx] as OpenPosition;
      next[idx] = { ...existing, lastPulse: pulse };
      return next;
    });
    return updated;
  }

  async reducePositionHalf(
    mint: string,
  ): Promise<OpenPosition | null> {
    let reduced: OpenPosition | null = null;
    await this.positionsStore.update([], (current) => {
      const idx = current.findIndex((p) => p.mint === mint);
      if (idx === -1) {
        return current;
      }
      const existing = current[idx] as OpenPosition;
      if (existing.halfSold) {
        return current;
      }
      const updatedPos: OpenPosition = {
        ...existing,
        tokenAmount: existing.tokenAmount / 2,
        remainingNotionalUsd: existing.remainingNotionalUsd / 2,
        entryPriorityFeeUsd: existing.entryPriorityFeeUsd / 2,
        halfSold: true,
      };
      reduced = updatedPos;
      const next = [...current];
      next[idx] = updatedPos;
      return next;
    });
    return reduced;
  }

  async closePosition(
    mint: string,
    trade: ClosedTrade,
  ): Promise<boolean> {
    let removed = false;
    await this.positionsStore.update([], (current) => {
      const filtered = current.filter((p) => p.mint !== mint);
      removed = filtered.length !== current.length;
      return filtered;
    });

    if (removed) {
      await this.appendClosedTrade(trade);
    }
    return removed;
  }

  async appendDoorCheck(record: DoorCheckRecord): Promise<void> {
    await this.appendJsonl(this.checksPath, record);
  }

  async appendClosedTrade(trade: ClosedTrade): Promise<void> {
    await this.withTradesLock(async () => {
      await this.appendJsonl(this.tradesPath, trade);
    });
  }

  async readDoorChecks(): Promise<DoorCheckRecord[]> {
    return this.readJsonl<DoorCheckRecord>(this.checksPath);
  }

  async readClosedTrades(): Promise<ClosedTrade[]> {
    return this.readJsonl<ClosedTrade>(this.tradesPath);
  }

  async recordPostExit1hReturn(
    tradeId: string,
    price1hAfterExit: number,
  ): Promise<ClosedTrade | null> {
    return this.withTradesLock(async () => {
      const trades = await this.readClosedTrades();
      let target: ClosedTrade | null = null;

      const updated = trades.map((trade) => {
        if (trade.id !== tradeId) {
          return trade;
        }
        const returnPct =
          trade.exitPriceUsd > 0
            ? ((price1hAfterExit - trade.exitPriceUsd) / trade.exitPriceUsd) * 100
            : 0;
        const nextTrade: ClosedTrade = {
          ...trade,
          postExit1hPriceUsd: price1hAfterExit,
          postExit1hReturnPct: returnPct,
        };
        target = nextTrade;
        return nextTrade;
      });

      if (!target) {
        return null;
      }

      await fs.mkdir(this.dataDir, { recursive: true });
      const serialized = updated.map((t) => JSON.stringify(t)).join('\n') + '\n';
      const tmpPath = `${this.tradesPath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpPath, serialized, 'utf8');
      await fs.rename(tmpPath, this.tradesPath);
      return target;
    });
  }

  async getTodayRealizedLossUsd(dateIso?: string): Promise<number> {
    const targetDate = (dateIso ?? new Date().toISOString()).slice(0, 10);
    const trades = await this.readClosedTrades();
    let netToday = 0;
    for (const trade of trades) {
      if (trade.closedAt.slice(0, 10) === targetDate) {
        netToday += trade.netPnlUsd;
      }
    }
    return netToday < 0 ? Math.abs(netToday) : 0;
  }

  async buildReaScorecard(dailyBudgetUsd: number): Promise<ReaScorecard> {
    const [checks, trades, todayCost] = await Promise.all([
      this.readDoorChecks(),
      this.readClosedTrades(),
      this.costLedger.getDailySpendUsd(),
    ]);

    const screenedCount = checks.length;
    const doorPassCount = checks.filter((c) => c.passed).length;
    const doorPassRatePct =
      screenedCount > 0 ? (doorPassCount / screenedCount) * 100 : 0;

    const exitCauses: Record<string, number> = {};
    const structuralPostExitReturns: number[] = [];
    let netJupiterPnlUsd = 0;

    for (const trade of trades) {
      exitCauses[trade.exitReason] = (exitCauses[trade.exitReason] ?? 0) + 1;
      netJupiterPnlUsd += trade.netPnlUsd;
      if (
        STRUCTURAL_EXIT_REASONS.has(trade.exitReason) &&
        trade.postExit1hReturnPct !== undefined &&
        Number.isFinite(trade.postExit1hReturnPct)
      ) {
        structuralPostExitReturns.push(trade.postExit1hReturnPct);
      }
    }

    return {
      screenedCount,
      doorPassCount,
      doorPassRatePct,
      closedTradesCount: trades.length,
      reaGateTarget: REA_GATE_TARGET,
      reaGateProgress: `${trades.length} / ${REA_GATE_TARGET}`,
      reaGateReached: trades.length >= REA_GATE_TARGET,
      exitCauses,
      medianStructuralPostExit1hReturnPct: computeMedian(structuralPostExitReturns),
      netJupiterPnlUsd,
      todayApiCostUsd: todayCost,
      dailyBudgetUsd,
    };
  }

  private async withTradesLock<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(this.dataDir, { recursive: true });
    const deadline = Date.now() + TRADES_LOCK_MAX_WAIT_MS;
    let handle: fs.FileHandle | null = null;

    while (!handle) {
      try {
        handle = await fs.open(this.tradesLockPath, 'wx');
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err;
        }
        try {
          const stat = await fs.stat(this.tradesLockPath);
          if (Date.now() - stat.mtimeMs > TRADES_LOCK_STALE_MS) {
            await fs.unlink(this.tradesLockPath).catch(() => undefined);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring trades lock: ${this.tradesLockPath}`);
        }
        await sleep(TRADES_LOCK_RETRY_MS);
      }
    }

    try {
      return await fn();
    } finally {
      await handle.close().catch(() => undefined);
      await fs.unlink(this.tradesLockPath).catch(() => undefined);
    }
  }

  private async appendJsonl(filePath: string, item: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.appendFile(filePath, `${JSON.stringify(item)}\n`, 'utf8');
  }

  private async readJsonl<T>(filePath: string): Promise<T[]> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const items: T[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      items.push(JSON.parse(trimmed) as T);
    }
    return items;
  }
}
