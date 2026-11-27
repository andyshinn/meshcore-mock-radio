/**
 * `@andyshinn/meshcore-mock-radio/playwright` — a worker-scoped fixture that runs `serve` for e2e suites
 * (DESIGN §12a, §14 item 3; docs/M3-CONTRACTS.md §7.5).
 *
 * ```ts
 * import { test, expect } from '@andyshinn/meshcore-mock-radio/playwright';
 * test.use({ mockRadioScenario: 'e2e/scenarios/busy-channel.yaml' });
 * test('chat', async ({ page, mockRadio }) => {
 *   await page.goto(`/connect?tcp=${mockRadio.tcpPort}&ws=${encodeURIComponent(mockRadio.wsUrl ?? '')}`);
 *   // `exec` only queues the DM: it reaches the radio after its hops on the real clock, and the radio pushes
 *   // MSG_WAITING to the connected client (the page) — wait for the push rather than checking right away.
 *   await mockRadio.exec('dm alice "hi"');
 *   await mockRadio.radio.waitForPush('MSG_WAITING');
 * });
 * ```
 *
 * One server per Playwright worker: real clock, TCP and WebSocket on ephemeral ports (unless `mockRadioServe`
 * names listeners), so parallel workers never collide; closed when the worker ends. The fixture value is the
 * `ServeHandle` (`world`, `radio`, `nodes`, `ports`, `urls`, `run`, `exec`, `close`) plus its address flattened
 * (`host`, `tcpPort`, `tcpUrl`, `wsPort`, `wsUrl`, `address`). Nothing here launches a browser: a suite that only
 * uses `mockRadio` (a Node client, an Electron app) runs without Playwright's browsers installed.
 *
 * `@playwright/test` is an optional peer imported at top level here only.
 */
import { test as base, expect, type Fixtures } from '@playwright/test';
import { type MockRadioServeOptions, type MockRadioServer, type ScenarioSource, startMockRadio } from './server.js';

export type { MockRadioAddress, MockRadioServeOptions, MockRadioServer, ScenarioSource } from './server.js';
export { startMockRadio } from './server.js';
export { expect };

/** Worker options (`test.use({ … })` / project `use`). */
export interface MockRadioWorkerOptions {
  /**
   * Scenario path (relative to the process cwd — Playwright runs from the config directory's project), a `file:`
   * URL, or a parsed file. Required.
   */
  mockRadioScenario: ScenarioSource | undefined;
  /** Extra serve options (defaults: real clock, `tcp: 0` + `ws: 0` when neither listener is named). */
  mockRadioServe: MockRadioServeOptions;
}

export interface MockRadioWorkerFixtures {
  /** The running server for this worker. */
  mockRadio: MockRadioServer;
}

/** The error a worker gets when no scenario was configured. */
export const MISSING_SCENARIO_MESSAGE =
  'meshcore-mock-radio: the mockRadio fixture needs a scenario. Set it with ' +
  "`test.use({ mockRadioScenario: 'path/to/scenario.yaml' })` or `use: { mockRadioScenario: … }` in playwright.config.";

/**
 * The worker fixture body, exported for runners other than Playwright and for tests: start the server, hand it
 * to `use`, close it afterwards (also when `use` throws).
 */
export async function runMockRadioFixture(
  scenario: ScenarioSource | undefined,
  serveOpts: MockRadioServeOptions,
  use: (server: MockRadioServer) => Promise<void>,
): Promise<void> {
  if (scenario === undefined || scenario === '') throw new Error(MISSING_SCENARIO_MESSAGE);
  const server = await startMockRadio(scenario, serveOpts);
  try {
    await use(server);
  } finally {
    await server.close();
  }
}

/**
 * The fixtures, for merging into a project's own `test.extend(...)`:
 * `base.extend<{}, MockRadioWorkerOptions & MockRadioWorkerFixtures>(mockRadioFixtures)`.
 */
// biome-ignore lint/complexity/noBannedTypes: Playwright uses `{}` for "no extra test-scoped fixtures"
export const mockRadioFixtures: Fixtures<{}, MockRadioWorkerOptions & MockRadioWorkerFixtures> = {
  mockRadioScenario: [undefined, { scope: 'worker', option: true }],
  mockRadioServe: [{}, { scope: 'worker', option: true }],
  mockRadio: [
    async ({ mockRadioScenario, mockRadioServe }, use) => {
      await runMockRadioFixture(mockRadioScenario, mockRadioServe, use);
    },
    { scope: 'worker' },
  ],
};

/** Playwright's `test` (page, context, …) plus the worker fixtures above. */
// biome-ignore lint/complexity/noBannedTypes: Playwright uses `{}` for "no extra test-scoped fixtures"
export const test = base.extend<{}, MockRadioWorkerOptions & MockRadioWorkerFixtures>(mockRadioFixtures);
