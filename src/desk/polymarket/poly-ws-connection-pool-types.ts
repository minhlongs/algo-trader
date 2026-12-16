/**
 * Shared types for PolyMarketWsPool.
 */
export interface PoolSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: string | Buffer | ArrayBuffer | Buffer[]) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): unknown;
  removeAllListeners?(): unknown;
}

export type SocketFactory = (url: string, shardId: number) => PoolSocket;

export interface PolyMarketWsPoolOptions {
  url?: string;
  maxSubscriptionsPerShard?: number;
  socketFactory?: SocketFactory;
  isGlobalEvent?: (raw: string) => boolean;
  pingIntervalMs?: number;
  autoReconnect?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  onMessage?: (raw: string, shardId: number) => void;
  onGlobalEvent?: (raw: string, shardId: number) => void;
  onError?: (err: Error, shardId: number) => void;
  onClose?: (code: number, shardId: number) => void;
  onShardReconnect?: (shardId: number, assets: readonly string[]) => void;
}

export interface PolyWsPoolStats {
  readonly shardCount: number;
  readonly primaryActive: boolean;
  readonly secondaryShardCount: number;
  readonly totalSubscriptions: number;
  readonly maxSubscriptionsPerShard: number;
  readonly discardedGlobalEvents: number;
  readonly subscriptionsByShard: Record<number, number>;
}
