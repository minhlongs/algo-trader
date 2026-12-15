/**
 * poly-live-orders-store.ts — SQLite WAL persistence and startup reconciliation
 * for live Polymarket CLOB orders, preventing duplicate buys across restarts.
 */

import { DatabaseSync } from 'node:sqlite';
import type { PositionBalanceMap } from './poly-live-clob-post-only-adapter';

export type LiveOrderStatus = 'OPEN' | 'PARTIAL' | 'FILLED' | 'CANCELLED' | 'FAILED';

export interface LiveOrderRecord {
  readonly clientOrderId: string;
  readonly exchangeOrderId: string | null;
  readonly conditionId: string;
  readonly tokenId: string;
  readonly side: 'BUY' | 'SELL';
  readonly price: number;
  readonly sizeUsd: number;
  readonly filledSizeUsd: number;
  readonly status: LiveOrderStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ExchangeOpenOrderSnapshot {
  readonly orderId: string;
  readonly tokenId: string;
  readonly side: 'BUY' | 'SELL';
  readonly price: number;
  readonly originalSize: number;
  readonly sizeMatched: number;
}

export interface StartupReconcileResult {
  readonly ok: boolean;
  readonly reconciledOpenOrders: number;
  readonly orphanedExchangeOrders: readonly string[];
  readonly positionDriftTokens: readonly string[];
  readonly reason: string;
}

export class PolyLiveOrdersStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS live_orders (
        client_order_id TEXT PRIMARY KEY,
        exchange_order_id TEXT,
        condition_id TEXT NOT NULL,
        token_id TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
        price REAL NOT NULL,
        size_usd REAL NOT NULL,
        filled_size_usd REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('OPEN', 'PARTIAL', 'FILLED', 'CANCELLED', 'FAILED')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_live_orders_status ON live_orders(status, condition_id);
      CREATE INDEX IF NOT EXISTS idx_live_orders_exchange_id ON live_orders(exchange_order_id);
    `);
  }

  close(): void {
    this.db.close();
  }

  upsertOrder(order: LiveOrderRecord): void {
    this.db
      .prepare(
        `INSERT INTO live_orders (
          client_order_id, exchange_order_id, condition_id, token_id, side,
          price, size_usd, filled_size_usd, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(client_order_id) DO UPDATE SET
          exchange_order_id = excluded.exchange_order_id,
          filled_size_usd = excluded.filled_size_usd,
          status = excluded.status,
          updated_at = excluded.updated_at`,
      )
      .run(
        order.clientOrderId,
        order.exchangeOrderId,
        order.conditionId,
        order.tokenId,
        order.side,
        order.price,
        order.sizeUsd,
        order.filledSizeUsd,
        order.status,
        order.createdAt,
        order.updatedAt,
      );
  }

  listOpenOrders(): LiveOrderRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM live_orders WHERE status IN ('OPEN', 'PARTIAL') ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      clientOrderId: String(r.client_order_id),
      exchangeOrderId: r.exchange_order_id ? String(r.exchange_order_id) : null,
      conditionId: String(r.condition_id),
      tokenId: String(r.token_id),
      side: r.side === 'SELL' ? 'SELL' : 'BUY',
      price: Number(r.price),
      sizeUsd: Number(r.size_usd),
      filledSizeUsd: Number(r.filled_size_usd),
      status: String(r.status) as LiveOrderStatus,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  hasActiveOrderForCondition(conditionId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS hit FROM live_orders WHERE condition_id = ? AND status IN ('OPEN', 'PARTIAL') LIMIT 1")
      .get(conditionId) as { hit?: number } | undefined;
    return row?.hit === 1;
  }

  totalOpenExposureUsd(conditionId?: string): number {
    if (conditionId) {
      const row = this.db
        .prepare(
          "SELECT COALESCE(SUM(size_usd), 0) AS total FROM live_orders WHERE condition_id = ? AND status IN ('OPEN', 'PARTIAL')",
        )
        .get(conditionId) as { total?: number } | undefined;
      return Number(row?.total ?? 0);
    }
    const row = this.db
      .prepare("SELECT COALESCE(SUM(size_usd), 0) AS total FROM live_orders WHERE status IN ('OPEN', 'PARTIAL')")
      .get() as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }

  /**
   * Startup reconciliation against exchange open orders and on-chain ERC-1155 balances.
   * Marks stale local OPEN orders no longer on the exchange as CANCELLED, and fails closed
   * if orphaned exchange orders or share drift exceed `maxDriftShares`.
   */
  async reconcileOnStartup(opts: {
    fetchExchangeOpenOrders: () => Promise<readonly ExchangeOpenOrderSnapshot[]>;
    fetchOnChainBalances: () => Promise<PositionBalanceMap>;
    localPositions: PositionBalanceMap;
    maxDriftShares?: number;
    nowMs?: number;
  }): Promise<StartupReconcileResult> {
    const now = opts.nowMs ?? Date.now();
    const maxDrift = opts.maxDriftShares ?? 0.01;
    let exOrders: readonly ExchangeOpenOrderSnapshot[];
    let onChain: PositionBalanceMap;
    try {
      [exOrders, onChain] = await Promise.all([
        opts.fetchExchangeOpenOrders(),
        opts.fetchOnChainBalances(),
      ]);
    } catch (err) {
      return {
        ok: false,
        reconciledOpenOrders: 0,
        orphanedExchangeOrders: [],
        positionDriftTokens: [],
        reason: `STARTUP_RECONCILE_FETCH_ERROR: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const localOpen = this.listOpenOrders();
    const exById = new Map(exOrders.map((o) => [o.orderId, o]));
    const localExIds = new Set(localOpen.map((o) => o.exchangeOrderId).filter((x): x is string => Boolean(x)));

    let reconciledOpen = 0;
    for (const lo of localOpen) {
      if (lo.exchangeOrderId && exById.has(lo.exchangeOrderId)) {
        const ex = exById.get(lo.exchangeOrderId)!;
        const filledUsd = Math.round(ex.sizeMatched * ex.price * 10_000) / 10_000;
        this.upsertOrder({
          ...lo,
          filledSizeUsd: filledUsd,
          status: filledUsd > 0 ? 'PARTIAL' : 'OPEN',
          updatedAt: now,
        });
        reconciledOpen += 1;
      } else {
        this.upsertOrder({ ...lo, status: 'CANCELLED', updatedAt: now });
      }
    }

    const orphaned = exOrders.filter((o) => !localExIds.has(o.orderId)).map((o) => o.orderId);
    const driftTokens: string[] = [];
    const allTokens = new Set([...Object.keys(opts.localPositions), ...Object.keys(onChain)]);
    for (const tok of allTokens) {
      const localQty = Number(opts.localPositions[tok] ?? 0);
      const chainQty = Number(onChain[tok] ?? 0);
      if (!Number.isFinite(localQty) || !Number.isFinite(chainQty) || Math.abs(localQty - chainQty) > maxDrift) {
        driftTokens.push(tok);
      }
    }

    if (orphaned.length > 0 || driftTokens.length > 0) {
      return {
        ok: false,
        reconciledOpenOrders: reconciledOpen,
        orphanedExchangeOrders: orphaned,
        positionDriftTokens: driftTokens,
        reason: `STARTUP_RECONCILE_DRIFT: orphaned=${orphaned.length} driftTokens=${driftTokens.length}`,
      };
    }

    return {
      ok: true,
      reconciledOpenOrders: reconciledOpen,
      orphanedExchangeOrders: [],
      positionDriftTokens: [],
      reason: 'ok',
    };
  }
}
