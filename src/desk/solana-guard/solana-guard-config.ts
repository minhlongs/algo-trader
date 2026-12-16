import * as fs from 'fs';
import { z } from 'zod';
import type { SolanaGuardConfig, SolanaGuardEnv } from './solana-guard-types';

export const DEFAULT_SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';
export const DEFAULT_SOLANA_WS_URL = 'wss://api.mainnet-beta.solana.com';

export const SolanaGuardConfigSchema = z
  .object({
    paperMode: z.boolean().default(true),
    ticketUsd: z.number().positive().default(25),
    dailyLossLimitUsd: z.number().positive().default(50),
    maxOpenPositions: z.number().int().min(1).default(5),
    minLiquidityUsd: z.number().min(0).default(30000),
    minAgeMinutes: z.number().min(0).default(30),
    maxAgeHours: z.number().positive().default(48),
    maxDevHoldPct: z.number().min(0).max(100).default(5),
    maxTop10HoldPct: z.number().min(0).max(100).default(35),
    minLpLockedPct: z.number().min(0).max(100).default(80),
    devSellArmMinPct: z.number().min(0).max(100).default(0.5),
    devSellTriggerDropPct: z.number().positive().max(100).default(25),
    top10ExitTriggerDropPct: z.number().positive().max(100).default(20),
    lpDropTriggerPct: z.number().positive().max(100).default(30),
    priceStopLossPct: z.number().positive().max(100).default(30),
    timeStopHours: z.number().positive().default(24),
    pollIntervalSec: z.number().positive().default(15),
    reactionDelaySec: z.number().min(0).default(15),
    priorityFeeSol: z.number().min(0).default(0.0005),
    dailyXaiBudgetUsd: z.number().min(0).default(2.0),
    qwenBaseUrl: z.string().url().default('http://127.0.0.1:8091/v1'),
    qwenTimeoutMs: z.number().int().min(100).default(4000),
  })
  .strict();

export function readSolanaGuardEnv(
  env: NodeJS.ProcessEnv = process.env,
): Readonly<SolanaGuardEnv> {
  const rawBudget = env['DAILY_XAI_BUDGET_USD'];
  const parsedBudget =
    rawBudget !== undefined && rawBudget.trim() !== ''
      ? Number(rawBudget)
      : undefined;

  const envConfig: SolanaGuardEnv = {
    solanaRpcUrl: env['SOLANA_RPC_URL']?.trim() || DEFAULT_SOLANA_RPC_URL,
    solanaWsUrl: env['SOLANA_WS_URL']?.trim() || DEFAULT_SOLANA_WS_URL,
    ...(env['XAI_API_KEY']?.trim()
      ? { xaiApiKey: env['XAI_API_KEY'].trim() }
      : {}),
    ...(parsedBudget !== undefined && Number.isFinite(parsedBudget) && parsedBudget >= 0
      ? { dailyXaiBudgetUsd: parsedBudget }
      : {}),
    ...(env['QWEN_BASE_URL']?.trim()
      ? { qwenBaseUrl: env['QWEN_BASE_URL'].trim() }
      : {}),
  };

  return Object.freeze(envConfig);
}

export function loadSolanaGuardConfig(
  overridePath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Readonly<SolanaGuardConfig> {
  let fileOverrides: Record<string, unknown> = {};

  if (overridePath && fs.existsSync(overridePath)) {
    const raw = fs.readFileSync(overridePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fileOverrides = parsed as Record<string, unknown>;
    }
  }

  const envVars = readSolanaGuardEnv(env);
  const merged: Record<string, unknown> = {
    ...fileOverrides,
    ...(envVars.dailyXaiBudgetUsd !== undefined
      ? { dailyXaiBudgetUsd: envVars.dailyXaiBudgetUsd }
      : {}),
    ...(envVars.qwenBaseUrl !== undefined
      ? { qwenBaseUrl: envVars.qwenBaseUrl }
      : {}),
  };

  const validated = SolanaGuardConfigSchema.parse(merged);
  return Object.freeze(validated);
}
