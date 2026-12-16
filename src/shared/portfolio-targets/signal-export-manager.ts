/**
 * Signal Export Manager & Exporters
 *
 * Adapted from QuantConnect/Lean `SignalExportManager` & `ISignalExporter`
 * (Apache-2.0 License, Copyright QuantConnect Corporation).
 *
 * Pure TypeScript (Node 22 + Cloudflare Workers compatible).
 */

import type { PortfolioTarget } from './portfolio-target';

export interface SignalExportOutcome {
  readonly exporter: string;
  readonly ok: boolean;
  readonly sentCount: number;
  readonly error?: string;
  readonly latencyMs: number;
}

export interface SignalExportTarget {
  readonly name: string;
  send(
    targets: readonly PortfolioTarget[],
    metadata?: Readonly<Record<string, string>>,
  ): Promise<SignalExportOutcome>;
}

export type PayloadSigner = (payload: string) => Promise<string> | string;

export interface WebhookExporterOptions {
  readonly name?: string;
  readonly url: string;
  readonly timeoutMs?: number;
  readonly bearerToken?: string;
  readonly signer?: PayloadSigner;
  readonly signatureHeader?: string;
  readonly fetchFn?: typeof fetch;
}

const PRIVATE_IPV4_PATTERNS: readonly RegExp[] = [
  /^127\./,
  /^10\./,
  /^169\.254\./,
  /^192\.168\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
];

/**
 * Validates that a webhook URL uses `https:` and does not target
 * loopback, link-local, CGNAT, or RFC1918/ULA private addresses (static SSRF guard).
 * Note: static URL validation does not perform DNS resolution; pair with network egress controls.
 */
export function assertSafeWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid webhook URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Webhook URL must use https:// protocol (got ${parsed.protocol})`);
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`Webhook host is blocked by SSRF guard: ${host}`);
  }
  if (host.includes(':')) {
    if (
      host === '::1' ||
      host === '::' ||
      host.startsWith('::ffff:') ||
      /^f[cd][0-9a-f]{2}:/.test(host) ||
      /^fe[89ab][0-9a-f]:/.test(host)
    ) {
      throw new Error(`Webhook IPv6 host is blocked by SSRF guard: ${host}`);
    }
  }
  for (const pattern of PRIVATE_IPV4_PATTERNS) {
    if (pattern.test(host)) {
      throw new Error(`Webhook IPv4 host is blocked by SSRF guard: ${host}`);
    }
  }

  return parsed;
}

/**
 * SSRF-safe HTTP POST exporter using global `fetch` with `AbortController` timeout.
 * Supports optional bearer token or injectable HMAC-SHA256 signer (CF Workers / WebCrypto safe).
 */
export class WebhookSignalExporter implements SignalExportTarget {
  readonly name: string;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly bearerToken?: string;
  private readonly signer?: PayloadSigner;
  private readonly signatureHeader: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: WebhookExporterOptions) {
    const validated = assertSafeWebhookUrl(options.url);
    this.url = validated.toString();
    this.name = options.name ?? `webhook:${validated.hostname}`;
    const timeout = options.timeoutMs ?? 5_000;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new RangeError('Webhook timeoutMs must be a positive finite number');
    }
    this.timeoutMs = timeout;
    this.bearerToken = options.bearerToken;
    this.signer = options.signer;
    this.signatureHeader = options.signatureHeader ?? 'X-Signature-256';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async send(
    targets: readonly PortfolioTarget[],
    metadata?: Readonly<Record<string, string>>,
  ): Promise<SignalExportOutcome> {
    const start = Date.now();
    const body = JSON.stringify({ targets, metadata: metadata ?? {} });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };

    if (this.bearerToken) {
      headers['Authorization'] = `Bearer ${this.bearerToken}`;
    }
    if (this.signer) {
      headers[this.signatureHeader] = await this.signer(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(this.url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
        redirect: 'error',
      });
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        return {
          exporter: this.name,
          ok: false,
          sentCount: 0,
          error: `HTTP ${res.status}`,
          latencyMs,
        };
      }
      return { exporter: this.name, ok: true, sentCount: targets.length, latencyMs };
    } catch (err) {
      return {
        exporter: this.name,
        ok: false,
        sentCount: 0,
        error: err instanceof Error ? err.message : 'Webhook export failed',
        latencyMs: Date.now() - start,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export type SignalExportCallback = (
  targets: readonly PortfolioTarget[],
  metadata?: Readonly<Record<string, string>>,
) => Promise<void> | void;

/**
 * In-process callback adapter for wiring `sseBroadcaster`, `telegramSignalPusher`,
 * or custom sinks without tight coupling.
 */
export class CallbackSignalExporter implements SignalExportTarget {
  readonly name: string;
  private readonly callback: SignalExportCallback;

  constructor(name: string, callback: SignalExportCallback) {
    this.name = name;
    this.callback = callback;
  }

  async send(
    targets: readonly PortfolioTarget[],
    metadata?: Readonly<Record<string, string>>,
  ): Promise<SignalExportOutcome> {
    const start = Date.now();
    try {
      await this.callback(targets, metadata);
      return {
        exporter: this.name,
        ok: true,
        sentCount: targets.length,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        exporter: this.name,
        ok: false,
        sentCount: 0,
        error: err instanceof Error ? err.message : 'Callback export failed',
        latencyMs: Date.now() - start,
      };
    }
  }
}

/**
 * Fans out `PortfolioTarget[]` to all registered exporters via `Promise.allSettled`,
 * isolating failures so one failing exporter never blocks others.
 */
export class SignalExportManager {
  private readonly exporters: SignalExportTarget[] = [];

  constructor(initialExporters: readonly SignalExportTarget[] = []) {
    this.exporters.push(...initialExporters);
  }

  register(exporter: SignalExportTarget): void {
    this.exporters.push(exporter);
  }

  get exporterNames(): string[] {
    return this.exporters.map((e) => e.name);
  }

  async export(
    targets: readonly PortfolioTarget[],
    metadata?: Readonly<Record<string, string>>,
  ): Promise<SignalExportOutcome[]> {
    const settled = await Promise.allSettled(
      this.exporters.map((exporter) => exporter.send(targets, metadata)),
    );

    return settled.map((result, idx) => {
      if (result.status === 'fulfilled') {
        return result.value;
      }
      const reason = result.reason;
      return {
        exporter: this.exporters[idx]?.name ?? `exporter-${idx}`,
        ok: false,
        sentCount: 0,
        error: reason instanceof Error ? reason.message : 'Exporter rejected',
        latencyMs: 0,
      };
    });
  }
}
