# Implementation conventions

Companion to [DESIGN.md](DESIGN.md). Every contributor (human or agent) follows these.

## Firmware authority

- Default target is **firmware v1.19.0** (`FIRMWARE_VER_CODE` 14, version string `"v1.19.0"`),
  cited as `fw-1.19: <file>:<line>` against `docs/firmware/v1.19.0/`. v1.18.0 keeps the plain
  `fw: <file>:<line>` cite against `docs/firmware/`. Neither tree is checked in: `pnpm firmware:fetch` downloads
  both at their pinned commits and verifies them against `docs/firmware/SHA256SUMS` (see
  [firmware/PROVENANCE.md](firmware/PROVENANCE.md) for the commits and the file-name mapping in `sources.tsv`). Default profile `fw-1.19`, older profiles `fw-1.18` and `fw-1.17` (DESIGN.md §2, §10).
- A full upstream checkout (all tags) is at `/Users/andy/GitHub/meshcore-dev/MeshCore`
  for diffs against older tags (`companion-v1.17.1`, …). Use `git -C <path> show "<tag>:<file>"`.
- Every byte layout, constant and reply string must be confirmed against firmware.
  Cite it in a comment: `// fw: companion_radio-MyMesh.cpp:1061` (local file name + line).
- When firmware and DESIGN.md disagree, firmware wins; note the deviation in a comment.

## Independence (DESIGN §3)

- No runtime import of `@andyshinn/meshcore-ts`, `@liamcottle/meshcore.js` or
  `@michaelhart/meshcore-decoder`. They are devDependencies, used only in `tests/` as oracles.
- Runtime deps: `@noble/curves`, `@noble/hashes`, `ws`, `yaml`, and `node:` built-ins only.

## Code style

- TypeScript strict, ESM, `module`/`moduleResolution: NodeNext`: relative imports MUST use explicit `.js` extensions (`./foo.js`, `./dir/index.js`) so emitted `.d.ts` work for NodeNext consumers; Biome `useImportExtensions` enforces it.
- Biome formatting: 2 spaces, single quotes, trailing commas, semicolons, width 125.
  Run `pnpm lint` and `pnpm exec biome check --write <files>` on files you touch.
- Public byte data is `Uint8Array` (never `Buffer` in public types).
- Use `ByteWriter` / `ByteReader` / `toHex` / `fromHex` from `src/util/bytes.ts`.
- **No global timers or clocks**: never call `setTimeout`, `setInterval`, `Date.now()`, `new Date()`
  (argless) in `src/` — use the `Clock` from `src/clock/types.ts`. Exception: `RealClock` itself.
- **No `Math.random()`** in `src/` — use `Prng` from `src/util/prng.ts`.
- Names of constants mirror firmware/meshcore-ts names without the `CMD_`/`RESP_CODE_`/`PUSH_CODE_`
  prefixes, e.g. `CMD.APP_START`, `RESP.SELF_INFO`, `PUSH.MSG_WAITING`, `PAYLOAD_TYPE.TXT_MSG`.
- Typed frames are discriminated unions keyed by `type` whose value is the constant's key name,
  e.g. `{ type: 'SEND_TXT_MSG', ... }`, `{ type: 'SELF_INFO', ... }`.

## Tests

- Vitest, files under `tests/<area>/*.test.ts` mirroring `src/<area>/`.
- Golden vectors hand-derived from firmware cite `file:line` in the test.
- Tests never read `docs/firmware/` (it is not in git). Facts a test checks against firmware come from
  `tests/fixtures/firmware/*.json`, derived by `scripts/gen-firmware-fixtures.ts` (`pnpm firmware:fixtures`); add the
  extraction there, regenerate from a fetched tree, and commit the fixture.
- Each module owner keeps `pnpm typecheck`, `pnpm lint` and their tests green before finishing.

## Module ownership map (who may edit what)

| Path | Contents |
|---|---|
| `src/util/` | bytes, prng, events (shared; edit only to add, never change signatures) |
| `src/clock/` | Clock interface + VirtualClock, RealClock, VitestClock, duration parsing |
| `src/constants/companion.ts` | CMD, RESP, PUSH, ERR_CODE, companion enums |
| `src/constants/packet.ts` | PAYLOAD_TYPE, ROUTE_TYPE, REQ_TYPE, ANON_REQ_TYPE, TXT_TYPE, ADV_TYPE, … |
| `src/codec/` | companion frame codec (commands ⇄ bytes, responses/pushes ⇄ bytes) |
| `src/packet/` | on-air packet codec (structural; no crypto) |
| `src/crypto/` | identities, ECDH, AES/HMAC, channels, advert signing |
| `src/mesh/` | composition of packet + crypto: build/open encrypted payloads, adverts |
| `src/radio/` | MockRadio (device under test): dispatcher, `handlers/{device,contacts,channels,messaging,remote}.ts`, on-air receivers `receive/**`, the companion's own CLI (`cli.ts`), state, air time |
| `src/profiles/` | firmware profiles: `fw-1.19` (default), `fw-1.18` and `fw-1.17` data + `companionFeatures` / `repeaterProfile` / `sensorProfile` / `pathHashModes` switches, `withoutCommands` (`src/radio/profile.ts` re-exports) |
| `src/world/` | World medium, links, timers, `BaseNode`, `createWorld` |
| `src/world/nodes/` | `CompanionNode`, `RepeaterNode` (relay + remote-admin glue), `SensorNode` (simple_sensor) |
| `src/world/repeater/` | repeater remote admin by concern: `state`, `acl` (ClientACL), `login`, `anon`, `requests` (GET_STATUS, telemetry, ACL, neighbours, owner), `text` (CLI transport), `neighbours`, `regions` (RegionMap), `control` (discovery), `routing` (reply route / scope) |
| `src/world/repeater/cli/` | CommonCLI + CommonRadioPrefs command table (`commands.ts`, `radioPrefs.ts`, `region.ts`), C formatting helpers, `runCli` and the override lookup |
| `src/world/lpp.ts` | CayenneLPP encoder / decoder (`LppBuilder`, `decodeLpp`) and the LPPData min/max/avg helpers |
| `src/scenario/` | scenario builder, step model, YAML/JSON loader, schema (`schema.ts`, the single source) + validator, runner (`runScenario`, `world.play`), `createWorldFromScenario` |
| `src/serve/` | `serve()` (scenario + TCP / WebSocket listeners + logging) and the stdin command grammar; `src/cli.ts` is the `meshcore-mock-radio` bin |
| `src/transports/` | in-process, TCP, WebSocket (`ws.ts`), fault injection |
| `src/testing/` | expectation helpers |
| `src/integrations/` | `/vitest` (fixtures, matchers, global setup), `/playwright` (worker fixture); the only files that import a test runner |
| `schema/scenario.schema.json` | generated from `src/scenario/schema.ts` by `scripts/gen-schema.ts` (`pnpm schema`; `--check` fails when stale) |

## Build (supersedes DESIGN §13 "tsdown, ESM + CJS")

- **ESM-only.** No CommonJS output; `exports` has a single `types`/`default` pair per subpath.
- **Vite 8 library mode** (`vite.config.ts`, `build.ssr`, target node22) bundles `index`, `vitest`,
  `playwright` and `cli` entries; runtime deps, peers and `node:` built-ins stay external.
- Declarations come from `tsc -p tsconfig.build.json` (emit-only) into `dist/types/`.
- `pnpm build` regenerates `schema/scenario.schema.json` first; it ships as the `./scenario.schema.json` subpath.
- Package exports: `.` (src/index.ts), `./vitest`, `./playwright`, `./scenario.schema.json`, `./package.json`.
  `vitest` and `@playwright/test` are optional peers imported only by their adapter. `scripts/pack-smoke.sh` packs
  the tarball, installs it without the peers, imports every subpath, checks the schema ships and matches
  `SCENARIO_SCHEMA`, plays a scenario from the installed root entry, type-checks the root without the peers and the
  adapters with them, and runs the bin.
