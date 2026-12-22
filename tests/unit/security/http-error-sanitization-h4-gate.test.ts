/**
 * HTTP Error Sanitization Contract Gate
 *
 * Ensures API route handlers under src/platform/api/routes/ and src/api/routes/
 * do not leak raw error stacks or unsanitized internal error messages in 5xx
 * HTTP JSON responses. Enforces sanitizeHttpError / sanitizeError usage mechanically.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sanitizeHttpError } from '../../../src/shared/utils/error-sanitize';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const ROUTE_DIRS = [
  path.join(REPO_ROOT, 'src/platform/api/routes'),
  path.join(REPO_ROOT, 'src/api/routes'),
];

/**
 * Known legacy files pending interactive review (kept explicit and bounded so
 * zero new violations can be introduced anywhere else).
 */
const KNOWN_EXCEPTIONS = new Set<string>([
  'src/platform/api/routes/credentials-routes.ts',
]);

function collectRouteFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      results.push(...collectRouteFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      results.push(full);
    }
  }
  return results;
}

const RAW_STACK_IN_RESPONSE_RE = /res\.status\(\s*5\d\d\s*\)\.json\([^;]*\.(stack)\b/;
const RAW_MSG_IN_5XX_RE =
  /res\.status\(\s*5\d\d\s*\)\.json\(\s*\{[^}]*(?:err|error)\s+instanceof\s+Error\s*\?\s*(?:err|error)\.message/;
const RAW_MSG_VAR_IN_500_RE =
  /const\s+message\s*=\s*(?:err|error)\s+instanceof\s+Error\s*\?\s*(?:err|error)\.message[\s\S]{0,260}?res\.status\(\s*500\s*\)\.json\(\s*\{[^}]*\bmessage\b/;

describe('HTTP error sanitization contract gate', () => {
  it('sanitizeHttpError strips internal paths, credentials, and stack traces', () => {
    const leaky = new Error('postgres://admin:secret@db.internal/prod at /Users/dev/app.ts:42');
    const body = sanitizeHttpError(leaky);
    expect(body.error.statusCode).toBe(500);
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(body.error.message).toBe('An unexpected error occurred');
    expect(JSON.stringify(body)).not.toMatch(/postgres:\/\/|secret|\/Users\//i);
  });

  it('forbids raw err.stack or unsanitized err.message in 5xx route responses', () => {
    const files = ROUTE_DIRS.flatMap(collectRouteFiles);
    expect(files.length).toBeGreaterThan(20);

    const violations: string[] = [];

    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');
      if (KNOWN_EXCEPTIONS.has(rel)) continue;

      const content = fs.readFileSync(filePath, 'utf8');

      if (RAW_STACK_IN_RESPONSE_RE.test(content)) {
        violations.push(`${rel}: raw error.stack returned in 5xx response`);
      }
      if (RAW_MSG_IN_5XX_RE.test(content)) {
        violations.push(`${rel}: raw err.message returned directly in 5xx response`);
      }
      if (RAW_MSG_VAR_IN_500_RE.test(content)) {
        violations.push(`${rel}: unsanitized err.message variable returned in 500 response`);
      }
    }

    expect(violations).toEqual([]);
  });
});
