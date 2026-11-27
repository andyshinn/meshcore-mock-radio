# Implementation conventions

Companion to [DESIGN.md](DESIGN.md). Every contributor (human or agent) follows these.

## Firmware authority

- Default target is **firmware v1.18.0** (`FIRMWARE_VER_CODE` 14, version string `"v1.18.0"`),
  vendored under `docs/firmware/` (see its PROVENANCE.md for the file-name mapping).
  DESIGN.md's "1.17.x default" is superseded: default profile `fw-1.18`, older profile `fw-1.17`.
- A full upstream checkout (all tags) is at `/Users/andy/GitHub/meshcore-dev/MeshCore`
  for diffs against older tags (`companion-v1.17.1`, …). Use `git -C <path> show "<tag>:<file>"`.
- Every byte layout, constant and reply string must be confirmed against firmware.
  Cite it in a comment: `// fw: companion_radio-MyMesh.cpp:1061` (vendored file name + line).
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
| `src/radio/` | MockRadio (device under test) |
| `src/world/` | World, links, routing, node models, repeater admin |
| `src/scenario/` | builder, step model, loader, schema, runner |
| `src/transports/` | in-process, TCP, WebSocket |
| `src/profiles/` | firmware profiles |
| `src/testing/` | expectation helpers |
| `src/integrations/` | vitest, playwright adapters |

## Build (supersedes DESIGN §13 "tsdown, ESM + CJS")

- **ESM-only.** No CommonJS output; `exports` has a single `types`/`default` pair per subpath.
- **Vite 8 library mode** (`vite.config.ts`, `build.ssr`, target node22) bundles `index`, `vitest`,
  `playwright` and `cli` entries; runtime deps, peers and `node:` built-ins stay external.
- Declarations come from `tsc -p tsconfig.build.json` (emit-only) into `dist/types/`.
