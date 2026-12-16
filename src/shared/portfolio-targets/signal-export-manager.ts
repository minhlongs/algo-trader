/**
 * Signal Export Manager & Exporters
 *
 * Adapted from QuantConnect/Lean `SignalExportManager` & `ISignalExporter`
 * (Apache-2.0 License, Copyright QuantConnect Corporation).
 *
 * Pure TypeScript (Node 22 + Cloudflare Workers compatible).
 */

import type { PortfolioTarget } from './portfolio-target';
import { assertSafeWebhookUrl } from './webhook-url-guard';

export { assertSafeWebhookUrl };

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

    if (this.bearerToken) headers['Authorization'] = `Bearer ${this.bearerToken}`;
    if (this.signer) headers[this.signatureHeader] = await this.signer(body);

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
      const { ok, status } = res;
      await res.body?.cancel().catch(() => {});
      if (!ok) {
        return { exporter: this.name, ok: false, sentCount: 0, error: `HTTP ${status}`, latencyMs };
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
      return { exporter: this.name, ok: true, sentCount: targets.length, latencyMs: Date.now() - start };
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

  getExporters(): readonly SignalExportTarget[] {
    return [...this.exporters];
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
