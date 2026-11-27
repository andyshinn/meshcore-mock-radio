/** Child Vitest run used by tests/integrations/vitest-child.test.ts (not part of the main suite). */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  // Share the repository's Vite cache instead of creating node_modules/ next to the fixtures.
  cacheDir: '../../../../node_modules/.vite/integrations-child',
  test: {
    include: ['*.spec.ts'],
    globalSetup: ['./global-setup.ts'],
  },
});
