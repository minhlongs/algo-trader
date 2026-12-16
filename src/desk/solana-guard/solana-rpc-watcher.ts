import { logger } from '../../shared/utils/logger';
import { DEFAULT_SOLANA_RPC_URL, DEFAULT_SOLANA_WS_URL } from './solana-guard-config';
import type {
  FetchLike,
  OnChainSnapshot,
  SnapshotDiff,
} from './solana-guard-types';

export interface MinimalWebSocket {
  send(data: string): void;
  close(): void;
  addEventListener(event: string, listener: (ev: { data?: unknown }) => void): void;
}

export type WebSocketFactory = (url: string) => MinimalWebSocket;

export interface SolanaRpcWatcherOptions {
  rpcUrl?: string;
  wsUrl?: string;
  fetchFn?: FetchLike;
  wsFactory?: WebSocketFactory;
  maxRetries?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
}

interface RpcResponse<T> {
  result?: T;
  error?: { code: number; message: string };
}

interface ParsedTokenAccountInfo {
  data?: {
    parsed?: {
      info?: {
        tokenAmount?: {
          amount?: string;
        };
      };
    };
  };
}

interface TokenAccountsByOwnerResult {
  value?: Array<{
    pubkey: string;
    account?: ParsedTokenAccountInfo;
  }>;
}

interface MultipleAccountsResult {
  value?: Array<ParsedTokenAccountInfo | null>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractTokenAmountBigInt(account: ParsedTokenAccountInfo | null | undefined): bigint {
  const raw = account?.data?.parsed?.info?.tokenAmount?.amount;
  if (!raw || !/^\d+$/.test(raw)) {
    return 0n;
  }
  return BigInt(raw);
}

function computeDropPct(initial: bigint, current: bigint): number {
  if (initial <= 0n) {
    return 0;
  }
  if (current >= initial) {
    return 0;
  }
  const dropped = initial - current;
  const scaled = (dropped * 10_000n) / initial;
  return Number(scaled) / 100;
}

export class SolanaRpcWatcher {
  private readonly rpcUrl: string;
  private readonly wsUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly wsFactory?: WebSocketFactory;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly timeoutMs: number;
  private rpcId = 1;

  constructor(options: SolanaRpcWatcherOptions = {}) {
    this.rpcUrl = options.rpcUrl ?? DEFAULT_SOLANA_RPC_URL;
    this.wsUrl = options.wsUrl ?? DEFAULT_SOLANA_WS_URL;
    this.fetchFn = options.fetchFn ?? fetch;
    this.wsFactory = options.wsFactory;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 250;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  warnIfPublicRpcOverloaded(openPositionCount: number): boolean {
    if (
      this.rpcUrl.includes('api.mainnet-beta.solana.com') &&
      openPositionCount > 2
    ) {
      logger.warn(
        `SolanaRpcWatcher: using public api.mainnet-beta.solana.com with ${openPositionCount} open positions; set SOLANA_RPC_URL to a dedicated RPC to avoid 429 rate limits.`,
      );
      return true;
    }
    return false;
  }

  async captureEntrySnapshot(
    mint: string,
    creator: string,
    topHolderTokenAccounts: readonly string[],
    devEntryPct: number = 0,
  ): Promise<OnChainSnapshot> {
    if (!creator || creator.trim().length === 0) {
      throw new Error(`Cannot capture snapshot for ${mint}: missing creator wallet`);
    }

    const devBalance = await this.getOwnerTokenBalance(creator, mint);
    const uniqueTopAccounts = [...new Set(topHolderTokenAccounts)].slice(0, 10);
    const { balances, total } = await this.getMultipleTokenAccountBalances(uniqueTopAccounts);

    const topHolderBalancesRaw: Record<string, string> = {};
    for (const acct of uniqueTopAccounts) {
      topHolderBalancesRaw[acct] = (balances.get(acct) ?? 0n).toString();
    }

    return {
      mint,
      creator,
      capturedAt: new Date().toISOString(),
      devBalanceRaw: devBalance.toString(),
      devEntryPct,
      topHolderAccounts: uniqueTopAccounts,
      topHolderBalancesRaw,
      top10TotalRaw: total.toString(),
    };
  }

  async pollSnapshotDiff(snapshot: OnChainSnapshot): Promise<SnapshotDiff> {
    const currentDev = await this.getOwnerTokenBalance(snapshot.creator, snapshot.mint);
    const { balances, total, closedAccounts } =
      await this.getMultipleTokenAccountBalances(snapshot.topHolderAccounts);

    const initialDev = BigInt(snapshot.devBalanceRaw || '0');
    const initialTop10 = BigInt(snapshot.top10TotalRaw || '0');

    // Ensure every tracked account is accounted for (closed/null -> 0n).
    for (const acct of snapshot.topHolderAccounts) {
      if (!balances.has(acct)) {
        balances.set(acct, 0n);
      }
    }

    return {
      mint: snapshot.mint,
      polledAt: new Date().toISOString(),
      devBalanceRaw: currentDev.toString(),
      devDropPct: computeDropPct(initialDev, currentDev),
      top10TotalRaw: total.toString(),
      top10DropPct: computeDropPct(initialTop10, total),
      closedTopHolderAccounts: closedAccounts,
    };
  }

  subscribeAccountChanges(
    accountPubkey: string,
    onChange: (payload: unknown) => void,
    options: { reconnectDelayMs?: number } = {},
  ): { close: () => void } {
    if (!this.wsFactory) {
      return { close: () => undefined };
    }

    let closed = false;
    let activeSocket: MinimalWebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const reconnectDelayMs = options.reconnectDelayMs ?? 2000;

    const connect = (): void => {
      if (closed || !this.wsFactory) {
        return;
      }
      const ws = this.wsFactory(this.wsUrl);
      activeSocket = ws;

      ws.addEventListener('open', () => {
        const subMsg = JSON.stringify({
          jsonrpc: '2.0',
          id: this.rpcId++,
          method: 'accountSubscribe',
          params: [accountPubkey, { encoding: 'jsonParsed', commitment: 'confirmed' }],
        });
        ws.send(subMsg);
      });

      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') {
          try {
            const parsed: unknown = JSON.parse(ev.data);
            onChange(parsed);
          } catch {
            /* ignore malformed ws frame */
          }
        }
      });

      ws.addEventListener('close', () => {
        if (!closed) {
          reconnectTimer = setTimeout(connect, reconnectDelayMs);
        }
      });
    };

    connect();

    return {
      close: () => {
        closed = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        activeSocket?.close();
        activeSocket = null;
      },
    };
  }

  private async getOwnerTokenBalance(owner: string, mint: string): Promise<bigint> {
    const result = await this.rpcCall<TokenAccountsByOwnerResult>(
      'getTokenAccountsByOwner',
      [owner, { mint }, { encoding: 'jsonParsed' }],
    );
    let sum = 0n;
    for (const item of result.value ?? []) {
      sum += extractTokenAmountBigInt(item.account);
    }
    return sum;
  }

  private async getMultipleTokenAccountBalances(
    accounts: readonly string[],
  ): Promise<{
    balances: Map<string, bigint>;
    total: bigint;
    closedAccounts: string[];
  }> {
    const balances = new Map<string, bigint>();
    const closedAccounts: string[] = [];
    if (accounts.length === 0) {
      return { balances, total: 0n, closedAccounts };
    }

    const result = await this.rpcCall<MultipleAccountsResult>(
      'getMultipleAccounts',
      [accounts, { encoding: 'jsonParsed' }],
    );
    const values = result.value ?? [];
    let total = 0n;

    for (let i = 0; i < accounts.length; i += 1) {
      const pubkey = accounts[i] as string;
      const acctInfo = values[i] ?? null;
      if (acctInfo === null) {
        closedAccounts.push(pubkey);
        balances.set(pubkey, 0n);
        continue;
      }
      const amount = extractTokenAmountBigInt(acctInfo);
      balances.set(pubkey, amount);
      total += amount;
    }

    return { balances, total, closedAccounts };
  }

  private async rpcCall<T>(method: string, params: unknown[]): Promise<T> {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: this.rpcId++,
      method,
      params,
    });

    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const resp = await this.fetchFn(this.rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (resp.status === 429) {
          lastError = new Error(`Solana RPC 429 Too Many Requests on ${method}`);
          if (attempt < this.maxRetries) {
            await sleep(this.baseBackoffMs * Math.pow(2, attempt));
            continue;
          }
          throw lastError;
        }

        if (!resp.ok) {
          throw new Error(`Solana RPC HTTP ${resp.status} on ${method}`);
        }

        const body = (await resp.json()) as RpcResponse<T>;
        if (body.error) {
          throw new Error(
            `Solana RPC error (${body.error.code}) on ${method}: ${body.error.message}`,
          );
        }
        if (body.result === undefined) {
          throw new Error(`Solana RPC missing result on ${method}`);
        }
        return body.result;
      } catch (err: unknown) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < this.maxRetries && lastError.message.includes('429')) {
          await sleep(this.baseBackoffMs * Math.pow(2, attempt));
          continue;
        }
        throw lastError;
      }
    }

    throw lastError ?? new Error(`Solana RPC failed on ${method}`);
  }
}
