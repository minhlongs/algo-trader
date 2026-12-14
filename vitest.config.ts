import { defineConfig } from 'vitest/config';

const rawMaxWorkers = (process.env.VITEST_MAX_WORKERS || '').trim();
const vitestMaxWorkers =
  /^\d+$/.test(rawMaxWorkers) && Number(rawMaxWorkers) > 0 ? Number(rawMaxWorkers) : undefined;

export default defineConfig({
  resolve: {
    alias: {
      '@shared': '/src/shared',
      '@desk': '/src/desk',
      '@platform': '/src/platform',
    '@forest': '/src/forest',
    '@redis': '/src/redis/index',
    },
  },
  test: {
    globals: true,
    testTimeout: 30000,
    pool: 'forks',
    ...(vitestMaxWorkers ? { maxWorkers: vitestMaxWorkers } : {}),
    setupFiles: ['tests/setup-proxy-bypass.ts'],
    include: [
      'tests/**/*.{test,spec}.{ts,js,mts,mjs,cts,cjs}',
      'src/**/__tests__/**/*.{test,spec}.{ts,js,mts,mjs,cts,cjs}',
      'scripts/__tests__/*.{test,spec}.{ts,js,mts,mjs,cts,cjs}',
    ],
    exclude: [
      '**/node_modules/**',
      '.claude/**',
      '.opencode/**',
      // Playwright E2E tests have their own runner (npm run test:e2e).
      'tests/e2e/*.spec.ts',
      'tests/e2e/smoke.test.ts',
      // Node built-in `node:test` script harness suites run via `node --import tsx --test tests/scripts/*.test.mjs`.
      'tests/scripts/*.test.mjs',
      // .claude hooks tests reference deleted fixtures
      '**/.claude/hooks/__tests__/**',
      // Dashboard has its own vitest config (jsdom)
      'dashboard/**',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'html'],
      reportOnFailure: true,
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
});
