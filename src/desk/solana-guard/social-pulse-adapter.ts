import type { ApiCostLedger } from '../guard-core';
import type {
  FetchLike,
  SocialPulseLabel,
  SocialPulseMetrics,
  SocialPulseResult,
  SolanaGuardConfig,
} from './solana-guard-types';

export interface SocialPulseProvider {
  readonly name: 'qwen4-onchain' | 'xai-search';
  evaluatePulse(metrics: SocialPulseMetrics): Promise<SocialPulseResult>;
}

const VALID_LABELS = new Set<SocialPulseLabel>([
  'surging',
  'steady',
  'fading',
  'dead',
]);

const SAFE_SYMBOL_RE = /^[A-Za-z0-9._-]{1,16}$/;
const SAFE_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function sanitizePulseMetrics(
  metrics: SocialPulseMetrics,
): Record<string, string | number> {
  const sanitized: Record<string, string | number> = {};
  if (SAFE_MINT_RE.test(metrics.mint)) {
    sanitized.mint = metrics.mint;
  }
  if (metrics.symbol && SAFE_SYMBOL_RE.test(metrics.symbol)) {
    sanitized.symbol = metrics.symbol;
  }
  if (
    typeof metrics.volumeH1Usd === 'number' &&
    Number.isFinite(metrics.volumeH1Usd)
  ) {
    sanitized.volumeH1Usd = metrics.volumeH1Usd;
  }
  if (
    typeof metrics.buySellRatioH1 === 'number' &&
    Number.isFinite(metrics.buySellRatioH1)
  ) {
    sanitized.buySellRatioH1 = metrics.buySellRatioH1;
  }
  if (
    typeof metrics.liquidityChangePct === 'number' &&
    Number.isFinite(metrics.liquidityChangePct)
  ) {
    sanitized.liquidityChangePct = metrics.liquidityChangePct;
  }
  if (
    typeof metrics.devDropPct === 'number' &&
    Number.isFinite(metrics.devDropPct)
  ) {
    sanitized.devDropPct = metrics.devDropPct;
  }
  if (
    typeof metrics.top10DropPct === 'number' &&
    Number.isFinite(metrics.top10DropPct)
  ) {
    sanitized.top10DropPct = metrics.top10DropPct;
  }
  return sanitized;
}

export function parsePulseLabel(raw: string): SocialPulseLabel {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'steady';
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
    ) {
      const candidate = (parsed as Record<string, unknown>).label;
      if (typeof candidate === 'string') {
        const normalized = candidate.trim().toLowerCase() as SocialPulseLabel;
        if (VALID_LABELS.has(normalized)) {
          return normalized;
        }
      }
    }
  } catch {
    // Non-JSON single-word response — fall through to strict token matching
  }

  const normalized = trimmed.toLowerCase().replace(/^["'`.,!?:;]+|["'`.,!?:;]+$/g, '');
  if (VALID_LABELS.has(normalized as SocialPulseLabel)) {
    return normalized as SocialPulseLabel;
  }

  // Whole-word match only when exactly ONE valid label appears (rejects negated/ambiguous text)
  const matched: SocialPulseLabel[] = [];
  for (const label of VALID_LABELS) {
    const pattern = new RegExp(`\\b${label}\\b`, 'i');
    if (pattern.test(trimmed)) {
      matched.push(label);
    }
  }
  return matched.length === 1 ? (matched[0] as SocialPulseLabel) : 'steady';
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  usage?: {
    cost_in_usd_ticks?: number;
  };
}

export class Qwen4OnChainVelocityPulse implements SocialPulseProvider {
  readonly name = 'qwen4-onchain' as const;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly model: string;

  constructor(options: {
    config: Readonly<SolanaGuardConfig>;
    fetchFn?: FetchLike;
    model?: string;
  }) {
    this.baseUrl = options.config.qwenBaseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.config.qwenTimeoutMs;
    this.fetchFn = options.fetchFn ?? fetch;
    this.model = options.model ?? 'qwen4-local';
  }

  async evaluatePulse(metrics: SocialPulseMetrics): Promise<SocialPulseResult> {
    const checkedAt = new Date().toISOString();
    try {
      const resp = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          max_tokens: 60,
          messages: [
            {
              role: 'system',
              content:
                'Classify Solana on-chain velocity metrics into one word: surging, steady, fading, or dead. Summarize ONLY the provided metrics. Never fabricate social posts.',
            },
            {
              role: 'user',
              content: JSON.stringify(sanitizePulseMetrics(metrics)),
            },
          ],
        }),
      });

      if (!resp.ok) {
        return {
          label: 'steady',
          provider: this.name,
          costUsd: 0,
          degraded: true,
          summary: `Qwen4 offline (HTTP ${resp.status}); fail-open steady`,
          checkedAt,
        };
      }

      const data = (await resp.json()) as OpenAiChatResponse;
      const content = data.choices?.[0]?.message?.content?.trim() ?? '';
      return {
        label: parsePulseLabel(content),
        provider: this.name,
        costUsd: 0,
        degraded: false,
        summary: content || 'On-chain velocity steady',
        checkedAt,
      };
    } catch {
      return {
        label: 'steady',
        provider: this.name,
        costUsd: 0,
        degraded: true,
        summary: 'Qwen4 timeout/unavailable; fail-open steady ($0/day)',
        checkedAt,
      };
    }
  }
}

export class XaiSearchPulseAdapter implements SocialPulseProvider {
  readonly name = 'xai-search' as const;
  private readonly apiKey: string;
  private readonly config: Readonly<SolanaGuardConfig>;
  private readonly costLedger: ApiCostLedger;
  private readonly fallback: SocialPulseProvider;
  private readonly fetchFn: FetchLike;
  private readonly estimatedCallUsd: number;
  private readonly endpointUrl: string;

  constructor(options: {
    apiKey: string;
    config: Readonly<SolanaGuardConfig>;
    costLedger: ApiCostLedger;
    fallback?: SocialPulseProvider;
    fetchFn?: FetchLike;
    estimatedCallUsd?: number;
    endpointUrl?: string;
  }) {
    this.apiKey = options.apiKey;
    this.config = options.config;
    this.costLedger = options.costLedger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.fallback =
      options.fallback ??
      new Qwen4OnChainVelocityPulse({
        config: options.config,
        fetchFn: this.fetchFn,
      });
    this.estimatedCallUsd = options.estimatedCallUsd ?? 0.02;
    this.endpointUrl =
      options.endpointUrl ?? 'https://api.x.ai/v1/chat/completions';
  }

  async evaluatePulse(metrics: SocialPulseMetrics): Promise<SocialPulseResult> {
    const allowed = await this.costLedger.canSpend(
      this.estimatedCallUsd,
      this.config.dailyXaiBudgetUsd,
    );
    if (!allowed) {
      return this.fallback.evaluatePulse(metrics);
    }

    const checkedAt = new Date().toISOString();
    try {
      const resp = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          model: 'grok-3-mini',
          temperature: 0,
          max_tokens: 80,
          messages: [
            {
              role: 'system',
              content:
                'Classify Solana token attention pulse into surging, steady, fading, or dead.',
            },
            {
              role: 'user',
              content: JSON.stringify(sanitizePulseMetrics(metrics)),
            },
          ],
        }),
      });

      if (!resp.ok) {
        return this.fallback.evaluatePulse(metrics);
      }

      const data = (await resp.json()) as OpenAiChatResponse;
      const content = data.choices?.[0]?.message?.content?.trim() ?? '';
      const ticks = data.usage?.cost_in_usd_ticks;
      let recordedCostUsd = 0;

      if (typeof ticks === 'number' && Number.isFinite(ticks) && ticks >= 0) {
        const entry = await this.costLedger.recordTickCost({
          provider: 'xai',
          endpoint: 'chat/completions',
          costInUsdTicks: ticks,
          metadata: { mint: metrics.mint },
        });
        recordedCostUsd = entry.costUsd;
      } else {
        const entry = await this.costLedger.recordUsdCost({
          provider: 'xai',
          endpoint: 'chat/completions',
          costUsd: this.estimatedCallUsd,
          metadata: { mint: metrics.mint, estimated: true },
        });
        recordedCostUsd = entry.costUsd;
      }

      return {
        label: parsePulseLabel(content),
        provider: this.name,
        costUsd: recordedCostUsd,
        degraded: false,
        summary: content || 'xAI pulse steady',
        checkedAt,
      };
    } catch {
      return this.fallback.evaluatePulse(metrics);
    }
  }
}

export function createSocialPulseProvider(options: {
  config: Readonly<SolanaGuardConfig>;
  costLedger: ApiCostLedger;
  xaiApiKey?: string;
  fetchFn?: FetchLike;
}): SocialPulseProvider {
  const qwen = new Qwen4OnChainVelocityPulse({
    config: options.config,
    fetchFn: options.fetchFn,
  });

  if (options.xaiApiKey && options.xaiApiKey.trim().length > 0) {
    return new XaiSearchPulseAdapter({
      apiKey: options.xaiApiKey.trim(),
      config: options.config,
      costLedger: options.costLedger,
      fallback: qwen,
      fetchFn: options.fetchFn,
    });
  }

  return qwen;
}
