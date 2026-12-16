import { promises as fs } from 'fs';
import * as path from 'path';

export interface AtomicJsonStoreOptions {
  staleLockMs?: number;
  retryDelayMs?: number;
  maxWaitMs?: number;
}

const DEFAULT_STALE_LOCK_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 10;
const DEFAULT_MAX_WAIT_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AtomicJsonStore<T> {
  private readonly filePath: string;
  private readonly lockPath: string;
  private readonly staleLockMs: number;
  private readonly retryDelayMs: number;
  private readonly maxWaitMs: number;

  constructor(filePath: string, options: AtomicJsonStoreOptions = {}) {
    this.filePath = filePath;
    this.lockPath = `${filePath}.lock`;
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  async read(fallback: T): Promise<T> {
    return this.readUnlocked(fallback);
  }

  async write(data: T): Promise<void> {
    await this.withLock(async () => {
      await this.writeUnlocked(data);
    });
  }

  async update(
    fallback: T,
    mutator: (current: T) => T | Promise<T>,
  ): Promise<T> {
    return this.withLock(async () => {
      const current = await this.readUnlocked(fallback);
      const next = await mutator(current);
      await this.writeUnlocked(next);
      return next;
    });
  }

  private async readUnlocked(fallback: T): Promise<T> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return fallback;
      }
      throw err;
    }
  }

  private async writeUnlocked(data: T): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const uniqueSuffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
    const tmpPath = `${this.filePath}.${uniqueSuffix}.tmp`;
    const serialized = `${JSON.stringify(data, null, 2)}\n`;

    try {
      await fs.writeFile(tmpPath, serialized, 'utf8');
      await fs.rename(tmpPath, this.filePath);
    } catch (err: unknown) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async acquireLock(): Promise<void> {
    const dir = path.dirname(this.lockPath);
    await fs.mkdir(dir, { recursive: true });
    const deadline = Date.now() + this.maxWaitMs;

    while (true) {
      try {
        const handle = await fs.open(this.lockPath, 'wx');
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }),
            'utf8',
          );
        } finally {
          await handle.close();
        }
        return;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }

        const clearedStale = await this.tryClearStaleLock();
        if (clearedStale) {
          continue;
        }

        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for AtomicJsonStore lock: ${this.lockPath}`,
          );
        }

        const jitter = Math.floor(Math.random() * this.retryDelayMs);
        await sleep(this.retryDelayMs + jitter);
      }
    }
  }

  private async tryClearStaleLock(): Promise<boolean> {
    try {
      const stat = await fs.stat(this.lockPath);
      if (Date.now() - stat.mtimeMs > this.staleLockMs) {
        await fs.unlink(this.lockPath);
        return true;
      }
      return false;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'ENOENT';
    }
  }

  private async releaseLock(): Promise<void> {
    await fs.unlink(this.lockPath).catch(() => undefined);
  }

  private async withLock<TResult>(fn: () => Promise<TResult>): Promise<TResult> {
    await this.acquireLock();
    try {
      return await fn();
    } finally {
      await this.releaseLock();
    }
  }
}
