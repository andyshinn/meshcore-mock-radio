# Examples

| Example                                     | Shows                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`quick-start/`](quick-start)               | The README quick start (Vitest + meshcore-ts on fake timers; the same world without a test runner; `knows` vs `hears`; `forgets`), run as a test                                |
| [`vitest-meshcore-ts/`](vitest-meshcore-ts) | Vitest fixtures + matchers driving a meshcore-ts `MeshCoreSession` through `radio.connectInProcess()` on Vitest fake timers (handshake, inbound and outbound DM)                |
| [`meshcorejs/`](meshcorejs)                 | A meshcore.js `TCPConnection` against the mock's TCP listener                                                                                                                   |
| [`cli-serve/`](cli-serve)                   | `npx meshcore-mock-radio serve` with a YAML scenario for manual testing against a real client, plus the Vitest global setup and the Playwright fixture that run the same server |
| [`scenarios/`](scenarios)                   | Scenario files (YAML, validated by `schema/scenario.schema.json`)                                                                                                               |

The examples import `../../src/…` so they type-check and run against the working tree (`tsconfig.json` includes
`examples/`; `tests/integrations/examples.test.ts` runs them). In your project, import from
`@andyshinn/meshcore-mock-radio` / `@andyshinn/meshcore-mock-radio/vitest` / `…/playwright`.

Run them all: `pnpm exec vitest run --config examples/vitest.config.ts`.
