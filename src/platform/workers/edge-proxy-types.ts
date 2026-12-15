/**
 * Type definitions for the edge-proxy worker.
 * Extracted to avoid cross-file KV namespace type variance
 * from @cloudflare/workers-types.
 */

import type { D1Database, KVNamespace } from '@cloudflare/workers-types';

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
