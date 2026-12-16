import { promises as fs } from 'fs';
import * as path from 'path';

export const USD_TICKS_PER_DOLLAR = 10_000_000_000;

export function ticksToUsd(ticks: number): number {
  if (!Number.isFinite(ticks) || ticks < 0) {
    throw new RangeError(`Invalid cost_in_usd_ticks value: ${ticks}`);
  }
  return ticks / USD_TICKS_PER_DOLLAR;
}

export interface RecordTickCostInput {
  provider: string;
  endpoint: string;
  costInUsdTicks: number;
  metadata?: Record<string, unknown>;
  timestampIso?: string;
}

export interface RecordUsdCostInput {
  provider: string;
  endpoint: string;
  costUsd: number;
  metadata?: Record<string, unknown>;
  timestampIso?: string;
}

export interface ApiCostEntry {
  timestamp: string;
  date: string;
  provider: string;
  endpoint: string;
  costUsd: number;
  costInUsdTicks?: number;
  metadata?: Record<string, unknown>;
}

export interface ApiCostSummary {
  date: string;
  totalUsd: number;
  count: number;
  byProvider: Record<string, number>;
}

function resolveDateIso(dateIso?: string): string {
  if (dateIso) {
    return dateIso.slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

export class ApiCostLedger {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async recordTickCost(input: RecordTickCostInput): Promise<ApiCostEntry> {
    const costUsd = ticksToUsd(input.costInUsdTicks);
    const timestamp = input.timestampIso ?? new Date().toISOString();
    const entry: ApiCostEntry = {
      timestamp,
      date: timestamp.slice(0, 10),
      provider: input.provider,
      endpoint: input.endpoint,
      costUsd,
      costInUsdTicks: input.costInUsdTicks,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    await this.appendEntry(entry);
    return entry;
  }

  async recordUsdCost(input: RecordUsdCostInput): Promise<ApiCostEntry> {
    if (!Number.isFinite(input.costUsd) || input.costUsd < 0) {
      throw new RangeError(`Invalid costUsd value: ${input.costUsd}`);
    }
    const timestamp = input.timestampIso ?? new Date().toISOString();
    const entry: ApiCostEntry = {
      timestamp,
      date: timestamp.slice(0, 10),
      provider: input.provider,
      endpoint: input.endpoint,
      costUsd: input.costUsd,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    await this.appendEntry(entry);
    return entry;
  }

  async getDailySpendUsd(dateIso?: string): Promise<number> {
    const summary = await this.getSummary(dateIso);
    return summary.totalUsd;
  }

  async canSpend(
    estimatedUsd: number,
    dailyBudgetUsd: number,
    dateIso?: string,
  ): Promise<boolean> {
    if (!Number.isFinite(estimatedUsd) || estimatedUsd < 0) {
      return false;
    }
    if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0) {
      return false;
    }
    const spent = await this.getDailySpendUsd(dateIso);
    return spent + estimatedUsd <= dailyBudgetUsd;
  }

  async getSummary(dateIso?: string): Promise<ApiCostSummary> {
    const targetDate = resolveDateIso(dateIso);
    const entries = await this.readAllEntries();
    let totalUsd = 0;
    let count = 0;
    const byProvider: Record<string, number> = {};

    for (const entry of entries) {
      if (entry.date !== targetDate) {
        continue;
      }
      totalUsd += entry.costUsd;
      count += 1;
      byProvider[entry.provider] = (byProvider[entry.provider] ?? 0) + entry.costUsd;
    }

    return {
      date: targetDate,
      totalUsd,
      count,
      byProvider,
    };
  }

  private async appendEntry(entry: ApiCostEntry): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.appendFile(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  private async readAllEntries(): Promise<ApiCostEntry[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const entries: ApiCostEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const parsed = JSON.parse(trimmed) as ApiCostEntry;
      entries.push(parsed);
    }
    return entries;
  }
}
