/**
 * Child Playwright run used by tests/integrations/playwright.test.ts (not part of the Vitest suite). No browser
 * is launched: the specs only use the worker-scoped `mockRadio` fixture.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import type { MockRadioWorkerOptions } from '../../../src/integrations/playwright.js';

export default defineConfig<MockRadioWorkerOptions>({
  testDir: '.',
  testMatch: '*.pw.ts',
  workers: 2,
  fullyParallel: true,
  reporter: [['json']],
  // Keep Playwright's per-test artifacts out of the repository (the parent test passes a temp dir).
  outputDir: process.env.MMR_PW_OUTPUT_DIR ?? join(tmpdir(), 'meshcore-mock-radio-pw-results'),
  projects: [
    {
      name: 'served',
      testMatch: 'served.pw.ts',
      use: { mockRadioScenario: fileURLToPath(new URL('../fixtures/e2e.yaml', import.meta.url)) },
    },
    { name: 'missing-scenario', testMatch: 'missing.pw.ts' },
  ],
});
