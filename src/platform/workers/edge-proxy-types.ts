/**
 * Type definitions for the edge-proxy worker.
 * Extracted to avoid cross-file KV namespace type variance
 * from @cloudflare/workers-types.
 */

import type { D1Database, KVNamespace, R2Bucket } from '@cloudflare/workers-types';

export interface CloudflareSendEmailBinding {
  send(message: {
    to: string | string[];
    from: string;
    subject: string;
    html?: string;
    text?: string;
  }): Promise<{ messageId?: string }>;
}

/** Internal environment bindings used by the worker */
export interface _InternalEnv {
  CACHE: KVNamespace;
  ENVIRONMENT: string;
  VPS_ORIGIN?: string;
  JWT_SECRET: string;
  ALLOWED_ORIGINS?: string;
  REGION_ROUTING_ENABLED?: string;
  SUBSCRIBERS?: D1Database;
  DB?: D1Database;
  NOWPAYMENTS_IPN_SECRET?: string;
  /** Required to create a checkout invoice; absent means paid upgrade cannot proceed. */
  NOWPAYMENTS_API_KEY?: string;
  METRIC_PASSWORD?: string;
  /** Shared bearer token for 100-node outbound HTTPS fleet heartbeat ingestion. */
  FLEET_INGEST_TOKEN?: string;
  /** Admin bearer token for reading /v1/fleet/nodes and updating /v1/fleet/manifest. */
  FLEET_ADMIN_TOKEN?: string;
  /** Dedicated D1 database for atomic RaaS coupons, NOWPayments orders, claims, licenses, and fleet roster. */
  FLEET_DB?: D1Database;
  /** Dedicated R2 bucket (`quantkit-releases`) serving install.sh, tarballs, and assets with $0 egress. */
  RELEASES_R2?: R2Bucket;
  /** Native Cloudflare Email Service (`[[send_email]]`) for transactional Claim Code delivery ($0). */
  EMAIL?: CloudflareSendEmailBinding;
  /** Transactional sender address for Cloudflare Email Service. */
  EMAIL_FROM?: string;
  /** Isolated Ed25519 PKCS8 private key PEM (kid: 2026-q4-web) for Web Key Portal license minting. */
  QUANTKIT_ISSUER_PRIVATE_KEY?: string;
  /** Optional Cloudflare Turnstile ($0) anti-bot site & secret keys. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Latest QuantKit release version served by GET /install.sh. */
  QUANTKIT_LATEST_VERSION?: string;
}

/**
 * Public Env type — loose wrapper to avoid struct-assignment checks
 * between different workers-types version instances.
 */
export type Env = _InternalEnv & Record<string, unknown>;

/** Cloudflare Workers request.cf property type */
export interface CloudflareCf {
  country?: string;
  city?: string;
  region?: string;
  latitude?: string;
  longitude?: string;
  timezone?: string;
  asn?: number;
  asOrganization?: string;
}
