/**
 * Static SSRF URL Guard for Webhook Exporters
 *
 * Pure TypeScript (Node 22 + Cloudflare Workers compatible).
 * Note: static URL validation does not perform DNS resolution;
 * pair with network egress controls in production.
 */

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const PRIVATE_IPV4_PATTERNS: readonly RegExp[] = [
  /^127\./,
  /^10\./,
  /^169\.254\./,
  /^192\.168\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^192\.0\.0\./,
  /^198\.1[89]\./,
  /^(?:22[4-9]|23\d|24\d|25[0-5])\./,
];

const BLOCKED_IPV6_PATTERNS: readonly RegExp[] = [
  /^f[cd][0-9a-f]{2}:/,
  /^fe[89ab][0-9a-f]:/,
  /^64:ff9b(?::1)?:/,
  /^2002:/,
  /^2001:0?:/,
  /^100::/,
  /^ff[0-9a-f]{2}:/,
];

/**
 * Validates that a webhook URL uses `https:`, has no embedded credentials,
 * and does not target loopback, link-local, CGNAT, multicast, reserved,
 * transition-mechanism, or RFC1918/ULA private addresses.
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

  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not contain embedded credentials');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'internal' ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Webhook host is blocked by SSRF guard: ${host}`);
  }

  if (host.includes(':')) {
    if (
      host === '::1' ||
      host === '::' ||
      host.startsWith('::ffff:') ||
      /^::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/.test(host) ||
      BLOCKED_IPV6_PATTERNS.some((pattern) => pattern.test(host))
    ) {
      throw new Error(`Webhook IPv6 host is blocked by SSRF guard: ${host}`);
    }
  }

  if (IPV4_LITERAL.test(host)) {
    for (const pattern of PRIVATE_IPV4_PATTERNS) {
      if (pattern.test(host)) {
        throw new Error(`Webhook IPv4 host is blocked by SSRF guard: ${host}`);
      }
    }
  }

  return parsed;
}
