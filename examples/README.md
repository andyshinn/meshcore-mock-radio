# Examples

Runnable examples land here as the API comes together (DESIGN §13):

| Example | Shows | Status |
|---|---|---|
| `vitest-meshcore-ts/` | Vitest fixtures driving a meshcore-ts `Session` through `radio.connectInProcess()` | planned |
| `meshcore-js/` | A meshcore.js connection over the TCP transport | planned |
| `cli-serve/` | `npx meshcore-mock-radio serve` with a YAML scenario, for manual testing against a real client | planned |

Each example is type-checked with the rest of the repo (`tsconfig.json` includes `examples/`).
