/**
 * Runs the examples as tests: `pnpm exec vitest run --config examples/vitest.config.ts`.
 * (tests/integrations/examples.test.ts does this as part of `pnpm test`, so the examples cannot rot.)
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  // Share the repository's Vite cache instead of creating examples/node_modules/.
  cacheDir: '../node_modules/.vite/examples',
  test: {
    include: ['**/*.test.ts'],
    testTimeout: 20_000,
  },
});
