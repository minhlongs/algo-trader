/**
 * poly-auto-redeem-worker.ts — Post-Resolution On-Chain Redemption Worker for PolyKit.
 *
 * Scans resolved winning Polymarket CTF positions and submits `redeemPositions`
 * via an injectable relayer callback (e.g., `GnosisCtfSettlementRelayer` /
 * `PolymarketRelayerEngine`). Defaults strictly to `dryRun: true` in paper mode
 * and fails closed whenever global `KILL_ALL.flag` is present.
 */

import * as fs from 'node:fs';
import { DEFAULT_GLOBAL_KILL_FLAG_PATH } from './poly-execution-router';

export interface RedeemablePosition {
  readonly conditionId: string;
  readonly tokenId: string;
  readonly winningShares: number;
  readonly estimatedPayoutUsd: number;
  readonly isNegRisk?: boolean;
}

export interface RedeemSubmissionResult {
  readonly ok: boolean;
  readonly txHash?: string;
  readonly error?: string;
}

export interface AutoRedeemRunReport {
  readonly skippedReason?: string;
  readonly dryRun: boolean;
  readonly scanned: number;
  readonly redeemed: number;
  readonly failed: number;
  readonly totalPayoutUsd: number;
  readonly txHashes: readonly string[];
}

export interface PolyAutoRedeemWorkerOptions {
  readonly dryRun?: boolean;
  readonly minPayoutUsd?: number;
  readonly globalKillFlagPath?: string;
  readonly listRedeemable: () => Promise<readonly RedeemablePosition[]>;
  readonly submitRedeem: (pos: RedeemablePosition) => Promise<RedeemSubmissionResult>;
}

export class PolyAutoRedeemWorker {
  private readonly dryRun: boolean;
  private readonly minPayoutUsd: number;
  private readonly globalKillFlagPath: string;
  private readonly listRedeemable: PolyAutoRedeemWorkerOptions['listRedeemable'];
  private readonly submitRedeem: PolyAutoRedeemWorkerOptions['submitRedeem'];

  constructor(opts: PolyAutoRedeemWorkerOptions) {
    this.dryRun = opts.dryRun !== false;
    this.minPayoutUsd = typeof opts.minPayoutUsd === 'number' && opts.minPayoutUsd >= 0 ? opts.minPayoutUsd : 1.0;
    this.globalKillFlagPath = opts.globalKillFlagPath ?? DEFAULT_GLOBAL_KILL_FLAG_PATH;
    this.listRedeemable = opts.listRedeemable;
    this.submitRedeem = opts.submitRedeem;
  }

  async runOnce(): Promise<AutoRedeemRunReport> {
    if (fs.existsSync(this.globalKillFlagPath)) {
      return {
        skippedReason: `GLOBAL_KILL_SWITCH_ACTIVE: ${this.globalKillFlagPath}`,
        dryRun: this.dryRun,
        scanned: 0,
        redeemed: 0,
        failed: 0,
        totalPayoutUsd: 0,
        txHashes: [],
      };
    }

    const candidates = await this.listRedeemable();
    const eligible = candidates.filter(
      (p) =>
        Number.isFinite(p.winningShares) &&
        p.winningShares > 0 &&
        Number.isFinite(p.estimatedPayoutUsd) &&
        p.estimatedPayoutUsd >= this.minPayoutUsd,
    );

    if (this.dryRun) {
      const totalPayoutUsd = eligible.reduce((acc, p) => acc + p.estimatedPayoutUsd, 0);
      return {
        dryRun: true,
        scanned: candidates.length,
        redeemed: 0,
        failed: 0,
        totalPayoutUsd: Math.round(totalPayoutUsd * 100) / 100,
        txHashes: [],
      };
    }

    let redeemed = 0;
    let failed = 0;
    let totalPayoutUsd = 0;
    const txHashes: string[] = [];

    for (const pos of eligible) {
      try {
        const res = await this.submitRedeem(pos);
        if (res.ok) {
          redeemed += 1;
          totalPayoutUsd += pos.estimatedPayoutUsd;
          if (res.txHash) txHashes.push(res.txHash);
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
    }

    return {
      dryRun: false,
      scanned: candidates.length,
      redeemed,
      failed,
      totalPayoutUsd: Math.round(totalPayoutUsd * 100) / 100,
      txHashes,
    };
  }
}
