# @andyshinn/meshcore-mock-radio — Design

Status: draft, 2026-11-27. Written in the CoreSense repo as the hand-off brief for a
new repository, `andyshinn/meshcore-mock-radio`. Copy this file into that repo as
its first commit.

## 1. What this is

A scriptable fake MeshCore **companion radio** for TypeScript tests. A client
connects to it the way it connects to a real radio, sends companion-protocol commands, and gets
back the frames and pushes the firmware would send. Behind the radio sits a small
simulated **world** of other nodes (companions, repeaters, room servers, sensors)
that send adverts, channel posts and DMs. Those nodes also answer requests, including the full
remote-admin surface of a repeater. Scenarios script that world on a clock you
control: "channel post, wait 5 s, another post, wait 2 s, a DM".

### Goals

1. **CoreSense PR confidence.** Drive CoreSense's main process (vitest) and the
   packaged app (e2e) against realistic radio behaviour, including the
   remote-admin panels, without hardware.
2. **General purpose.** Usable by any TypeScript MeshCore client: meshcore-ts,
   meshcore.js, or a hand-rolled one. Nothing CoreSense-specific in the package.
3. **Own quality bar.** Its own tests, lint, typecheck and build in GitHub Actions,
   published to npm from a GitHub Release.
4. **Real bytes.** The radio emits genuine, encrypted, signed on-air packets in
   its RX-log pushes (`0x88`), so packet inspectors, decryption and heard-path
   features are testable, not just the decoded result frames.

### Non-goals (v1)

- RF physics: collisions, airtime, half-duplex, propagation. Links are a simple
  graph with a hop count and an SNR/RSSI per link. Use
  [meshcore_simv2](https://github.com/stachuman/meshcore_simv2) for physics.
- BLE emulation. Clients test their BLE layer separately; the mock speaks the
  companion protocol over in-process, TCP and WebSocket transports.
- Running real firmware. This is a reimplementation checked against firmware
  source, not an emulator of it.
- Browser runtime. Node only (see §3).

## 2. Decisions so far

| Topic | Decision |
|---|---|
| Name | `@andyshinn/meshcore-mock-radio`, repo `andyshinn/meshcore-mock-radio`, MIT |
| Starting point | Mostly greenfield. MeshKeep's `mock-radio.ts` (MIT) and the MeshCore firmware are references, not a base |
| On-air fidelity | Real encoded, encrypted, signed packet bytes |
| Remote nodes | Simulated node models with default behaviour; scenarios override any reply |
| Remote admin | First-class: a repeater model that handles login, status, telemetry, neighbours, ACL, owner info, anon requests and the CLI |
| Transports (v1) | In-process, TCP server, WebSocket server |
| Runtime | Node only (`engines.node >= 22`, matching meshcore-ts) |
| Scenarios | Typed TS builder **and** JSON/YAML files, compiled to the same step list; CLI runner for files |
| Firmware target | Latest (1.19.0) by default, plus **firmware profiles** for older behaviour |
| Design doc | This Markdown file |

## 3. Dependencies and independence

The mock exists to catch client bugs. If it shared encoding code with a client
library, a bug in that shared code would look correct on both sides. So:

- **No runtime dependency on meshcore-ts or meshcore.js.** The package owns its
  constants, frame codec, packet codec and crypto.
- **meshcore-ts and `@michaelhart/meshcore-decoder` are devDependencies only,**
  used as test oracles. For example, `decodeSelfInfo(encodeSelfInfo(x))` deep-equals `x`, and
  `meshcore-decoder` decrypts and parses every on-air packet the mock emits.
- A test asserts the package's `CMD`/`RESP`/`PUSH`/`PAYLOAD_TYPE` tables agree
  with meshcore-ts's (`Protocol.CMD` etc.), so drift is caught without importing it
  at runtime.
- Runtime deps kept small: `@noble/curves` + `@noble/hashes` (Ed25519, the
  Ed25519→X25519 conversion that `node:crypto` lacks), `ws`, `yaml`. Everything else
  is `node:` built-ins.

## 4. Architecture

```
            ┌──────────────── transports ────────────────┐
 client ⇄   │ in-process │ TCP (serial framing) │ WebSocket │
            └──────────────────────┬─────────────────────┘
                                   │ companion frames (Uint8Array)
                     ┌─────────────▼─────────────┐
                     │  MockRadio (device under   │  command handlers, offline queue,
                     │  test: a companion node)   │  prefs, contacts, channels, RTC
                     └─────────────┬─────────────┘
                                   │ on-air packets (bytes) + link SNR/RSSI
                     ┌─────────────▼─────────────┐
                     │  World / Mesh              │  nodes, links, hop routing,
                     │  (simulated nodes)         │  flood + direct delivery
                     └─────────────┬─────────────┘
                     ┌─────────────▼─────────────┐
                     │  Clock (virtual | real)    │  ← Scenario engine drives time
                     └────────────────────────────┘
```

### 4.1 Module layout

```
src/
  constants/      CMD, RESP, PUSH, ERR, PAYLOAD_TYPE, ROUTE_TYPE, REQ/ANON_REQ, TXT_TYPE, ...
  codec/          companion frames: decodeCommand(bytes) → typed Command,
                  encodeResponse/encodePush(typed) → bytes. One file per feature.
  packet/         on-air packet header/path/payload encode+decode, per payload type
  crypto/         identities (Ed25519), shared secrets, AES-128 + 2-byte HMAC,
                  channel hashing/encryption, advert signing
  radio/          MockRadio: state + one handler module per command group
  world/          World, Link, routing; node models:
    nodes/        CompanionNode, RepeaterNode, RoomServerNode, SensorNode
    repeater/     login/ACL, request handlers, CLI dispatcher + command table
  clock/          VirtualClock, RealClock (same interface)
  scenario/       builder, step model, file loader (JSON/YAML) + JSON Schema, runner
  transports/     inProcess, tcp (serial framing), websocket
  profiles/       firmware profiles
  testing/        expectation helpers (expectCommand, waitForPush, frame log)
  cli.ts          `meshcore-mock-radio serve …`
```

### 4.2 Clock

One `Clock` interface: `now()`, `setTimeout`, `advance(ms)`.
`VirtualClock` makes all mock behaviour deterministic and instant. Ack delays,
reply latency and scenario `wait`s all go through it, and nothing in the package
calls the global `setTimeout`. `RealClock` is for e2e runs and manual demos.

The radio keeps its **own RTC** (`GET/SET_DEVICE_TIME`), which can be offset from the
clock. Each remote node also has an RTC with its own skew. That lets tests cover
sender timestamp ≠ receive time, which caused a real CoreSense bug (the
`fix/message-receive-time` branch).

All randomness (keys, ack codes, SNR jitter, tags) comes from one seeded PRNG
(`seed` option). Same seed, same bytes.

### 4.3 Identities and crypto

Every node gets an Ed25519 identity, derived from the seed by default or given
explicitly. The implementing session must confirm each item against firmware
(`src/Identity.cpp`, `src/Utils.cpp`, `src/Mesh.cpp`):

- Peer shared secret: Ed25519 → X25519 key exchange.
- DM/request payloads: AES-128 (key = first 16 bytes of the secret), with a 2-byte
  truncated HMAC-SHA256 MAC.
- Channels: 16-byte PSK, channel hash = first byte of SHA-256(PSK); the public
  channel's well-known key is built in.
- Adverts: signature over pubkey + timestamp + app data.

Risk: firmware stores 64-byte expanded private keys (orlp ed25519). v1 generates
its own keys from seeds. Importing a real device's expanded key
(`IMPORT_PRIVATE_KEY`) needs expanded-key signing. Defer it unless a profile needs it.

### 4.4 World and routing

- `World` holds nodes and an undirected link graph. Each link has `snr`, `rssi`,
  optional `jitter` and optional `drop` probability.
- **Flood** delivery walks the graph BFS-style through repeaters and appends each
  repeater's path hash. Path hash size follows `SET_PATH_HASH_MODE`
  (1/2/3 bytes). Every copy that reaches the radio is a separate RX-log push with
  that link's SNR/RSSI. This is what produces CoreSense's "✓×N heard" relays.
- **Direct** delivery follows a stored path. Delivery fails if the path is broken.
- Per-hop latency is configurable (default 300 ms virtual) so ordering and
  timeouts behave realistically.
- Nodes can be taken offline or online mid-scenario.

### 4.5 MockRadio (device under test)

State mirrors the companion firmware (`examples/companion_radio/MyMesh.cpp`):

- self info and prefs (name, lat/lon, radio params, tx power, other params,
  tuning, auto-add config, flood scope, path-hash mode, custom vars)
- contacts table with a capacity limit (`CONTACTS_FULL`) and out-paths
- channels table (index, name, secret)
- **offline queue**: inbound messages are queued and announced with
  `PUSH MSG_WAITING (0x83)`. The client pulls them with `GET_NEXT_MSG` until
  `NO_MORE_MESSAGES`. The mock never pushes a message frame unprompted, because
  firmware doesn't (MyMesh.cpp `addToOfflineQueue`, ~L455).
- pending-request slots, mirroring firmware matching rules, including quirks:
  login and status responses are matched by pubkey prefix (legacy); telemetry,
  binary and anon requests by tag (MyMesh.cpp `onContactResponse`, ~L659).
- RX log: every received on-air packet → `PUSH LOG_RX_DATA (0x88)` =
  `[0x88][snr*4 as int8][rssi as int8][raw packet]` (MyMesh.cpp `logRxRaw`, L282).
- advert handling per firmware `onDiscoveredContact` (L350): `NEW_ADVERT (0x8A)`
  with the full contact record vs `ADVERT (0x80)` with the pubkey only. Note the
  inverted-looking `is_new` semantics; mirror the firmware exactly.
- unknown or unimplemented commands → `ERR` with `ERR_CODE.UNSUPPORTED_CMD`, as
  firmware does.

### 4.6 Node models

All models share: identity, RTC, advert schedule (off by default; scenarios
trigger adverts), and a `handlers` override map.

- **CompanionNode**: a remote person. Sends DMs and channel posts, ACKs DMs it
  receives, optionally auto-replies (echo or custom function).
- **RepeaterNode**: relays floods and implements remote admin (§5).
- **RoomServerNode**: login, stores posts, pushes them to logged-in clients.
  This is v2 unless CoreSense needs it earlier.
- **SensorNode**: answers telemetry requests (CayenneLPP payload builder).

## 5. Remote-admin repeater

This model exists so CoreSense's repeater-admin panels (Login, Status,
Neighbours, ACL, Owner, Path, CLI) can be tested end to end. Firmware authority:
`examples/simple_repeater/MyMesh.cpp` and `src/helpers/CommonCLI.cpp`. CoreSense
already vendors both under `docs/firmware/` with a PROVENANCE file. This repo pins them
to a tagged commit but does not check them in: `pnpm firmware:fetch` downloads them
(docs/firmware/PROVENANCE.md).

### 5.1 State

`password` (admin, firmware default `"password"`), `guestPassword`, ACL entries
(pubkey prefix + role: guest / read-only / read-write / admin), owner info,
regions, prefs (the `get`/`set` keys), neighbours table (pubkey, last heard, SNR),
stats counters, clock, firmware version string, and a `FIRMWARE_VER_LEVEL`.

### 5.2 Requests and responses

| Client action | On-air | Repeater behaviour (firmware) | Companion push |
|---|---|---|---|
| `SEND_LOGIN` | ANON_REQ with password | blank password → ACL lookup; admin password; guest password; else no/failed reply (`handleLoginReq`, L90) | `LOGIN_SUCCESS (0x85)` with permissions, ACL role, FW level / `LOGIN_FAIL (0x86)` |
| `SEND_STATUS_REQ` | REQ `GET_STATUS` | guests allowed; returns `RepeaterStats` struct (L219) | `STATUS_RESPONSE (0x87)` |
| `SEND_TELEMETRY_REQ` | REQ `GET_TELEMETRY_DATA` | CayenneLPP payload (L243) | `TELEMETRY_RESPONSE (0x8B)` |
| `SEND_BINARY_REQ` `GET_ACCESS_LIST` | REQ | **admin only** (L265) | `BINARY_RESPONSE (0x8C)` |
| `SEND_BINARY_REQ` `GET_NEIGHBOURS` | REQ | paging, `order_by` (newest/oldest/strongest/weakest), prefix length clamp (L279–370) | `BINARY_RESPONSE` |
| `SEND_BINARY_REQ` `GET_OWNER_INFO` | REQ | FW level ≥ 2 (L375) | `BINARY_RESPONSE` |
| `SEND_BINARY_REQ` `KEEP_ALIVE` | REQ | not handled by `handleRequest` (no branch; returns 0 at L376), so no reply and nothing is refreshed (`last_activity` only updates after a non-zero reply, L678–681) | — |
| `SEND_ANON_REQ` regions / owner / basic | ANON_REQ | **direct route only** (L578–582) | `BINARY_RESPONSE` |
| CLI command (`SEND_TXT_MSG`, txt type CLI) | TXT_MSG | **admin only**; reply sent as TXT_TYPE_CLI_DATA (L690, L732) | reply arrives via offline queue → `GET_NEXT_MSG` |
| `SEND_PATH_DISCOVERY_REQ` | REQ | in/out path | `PATH_DISCOVERY_RESPONSE (0x8D)` |
| `SEND_TRACE_PATH` | TRACE | per-hop SNR | `TRACE_DATA (0x89)` |

Every row must also handle "no reply": wrong password, non-admin CLI, an offline
node, a dropped link. Clients wait on timeouts, so the mock must make silence
testable as well as answers. So are late answers: a CLI override, a request
handler or the login hook may answer `{ reply, delay }` or a promise, so a reply can
land after the client timed out and a second request is pending (docs/M3-CONTRACTS.md
§2.9).

### 5.3 CLI

- A command table keyed by the CommonCLI grammar. Each entry: name, arg
  parser, handler against repeater state, and reply text **copied from firmware**,
  e.g. `"OK - clock set: …"`, `"ERR: clock cannot go backwards"`,
  `"Error: interval range is 3-168 hours"`.
- `get <key>` / `set <key> <value>` share one prefs map, so a `set` is visible
  to a later `get` and to `GET_STATUS`.
- Flags from firmware: **no-reply** (e.g. `reboot`), **reboot-required**,
  **destructive**. `reboot` takes the node offline for a configurable interval,
  then it re-adverts.
- Unknown command → the firmware's unknown-command reply. Unimplemented-but-real
  command → a clear `"mock: not implemented: <cmd>"` reply plus a warning event,
  so gaps are visible instead of silent.
- Handlers are overridable per command for one-off test replies.

CoreSense cross-check (lives in CoreSense, not the package): a test that walks
`src/shared/repeater-cli/catalog.ts` and asserts each command gets either a
mock implementation or an explicit "not implemented" reply. That keeps the
mock and the autocomplete catalog from drifting apart.

## 6. Message flows (must match firmware ordering)

**Inbound DM** (remote companion → radio): remote encrypts TXT_MSG → per-hop
delivery → radio `LOG_RX_DATA` (one per heard copy) → decrypt → offline queue →
`MSG_WAITING` → client `GET_NEXT_MSG` → `CONTACT_MSG_RECV_V3 (0x10)` → radio
ACKs back to sender on-air. V3 byte 2 is `reserved` (0), **not RSSI**.

**Outbound DM**: `SEND_TXT_MSG` → `SENT (0x06)` {flood?, expected ack, est.
timeout} → world delivers → recipient ACK travels back → `SEND_CONFIRMED (0x82)`
with round-trip time. Scenarios can drop the ACK to exercise retry/timeout.

**Channel post in**: GRP_TXT encrypted with the channel PSK → RX log per copy →
offline queue → `CHANNEL_MSG_RECV_V3 (0x11)`. Posts on channels the radio doesn't
have show up only in the RX log, as on real hardware.

**Channel post out**: `SEND_CHAN_TXT_MSG` → `OK` → flood → each repeater
rebroadcast heard back by the radio becomes a `LOG_RX_DATA` push (the "heard"
relays).

**Advert in**: signed ADVERT → RX log → contact add/update per auto-add config →
`NEW_ADVERT` or `ADVERT` push (`CONTACTS_FULL` when full).

**Handshake**: `APP_START` → `SELF_INFO`; `DEVICE_QUERY` → `DEVICE_INFO`
(fw ver code, version string, build date, model, per profile); `GET_CONTACTS` →
`CONTACTS_START` / `CONTACT`×n / `END_OF_CONTACTS`; channels via `GET_CHANNEL`.

## 7. Command coverage

| Tier | Commands | Milestone |
|---|---|---|
| 1 — connect & chat | APP_START, DEVICE_QUERY, GET/SET_DEVICE_TIME, GET_CONTACTS, GET_CONTACT_BY_KEY, ADD_UPDATE/REMOVE_CONTACT, RESET_PATH, GET_NEXT_MSG, SEND_TXT_MSG, SEND_CHAN_TXT_MSG, GET/SET_CHANNEL, SEND_SELF_ADVERT, SET_ADVERT_NAME, SET_ADVERT_LATLON, GET_BATT_AND_STORAGE, GET_STATS (core/radio/packets), HAS_CONNECTION | M1–M2 |
| 2 — remote & config | SEND_LOGIN, LOGOUT, SEND_STATUS_REQ, SEND_TELEMETRY_REQ, SEND_BINARY_REQ, SEND_ANON_REQ, SEND_PATH_DISCOVERY_REQ, SEND_TRACE_PATH, GET_ADVERT_PATH, EXPORT/IMPORT/SHARE_CONTACT, SET_RADIO_PARAMS, SET_RADIO_TX_POWER, SET_OTHER_PARAMS, GET/SET_TUNING_PARAMS, GET/SET_AUTO_ADD_CONFIG, GET/SET_CUSTOM_VAR, SET_FLOOD_SCOPE_KEY, GET/SET_DEFAULT_FLOOD_SCOPE, SET_PATH_HASH_MODE, GET_ALLOWED_REPEAT_FREQ, REBOOT | M3 |
| 3 — rare | SIGN_START/DATA/FINISH, EXPORT/IMPORT_PRIVATE_KEY, SET_DEVICE_PIN, FACTORY_RESET, SEND_RAW_DATA, SEND_CONTROL_DATA, SEND_CHANNEL_DATA, SEND_RAW_PACKET | M4 / on demand |

Packet types: ADVERT, GRP_TXT, TXT_MSG, ACK, REQ, RESPONSE, ANON_REQ, PATH in
M2–M3; TRACE in M3; GRP_DATA, CONTROL, MULTIPART, RAW_CUSTOM later.

## 8. Public API (sketch)

```ts
import { createWorld } from '@andyshinn/meshcore-mock-radio';

const world = createWorld({ seed: 42, clock: 'virtual', profile: 'fw-1.17' });

const radio = world.radio({ name: 'Base', channels: [{ name: 'Public' }, { name: '#test', secret: '…' }] });
const alice = world.companion({ name: 'Alice' });
const rpt   = world.repeater({ name: 'Hilltop', password: 'hunter2', guestPassword: 'guest' });

world.link(radio, rpt, { snr: 9.5, rssi: -72 });
world.link(rpt, alice, { snr: 4.0, rssi: -101 });
radio.knows(alice, rpt);              // pre-seed contacts (as if adverts were heard), no frames
// radio.forgets(alice) drops a contact silently, as if another client had sent REMOVE_CONTACT
// mid-session: radio.hears(alice, { as: 'auto-add' | 'new-advert' }) runs the on-air advert path (pushes included)

// connect a client
const transport = radio.connectInProcess();       // meshcore-ts Ports.Transport-compatible
// or: await radio.listen({ tcp: 5000, ws: 8765 })

await world.play(s => s
  .channelPost({ from: alice, channel: 'Public', text: 'hi' })
  .wait('5s')
  .channelPost({ from: alice, channel: 'Public', text: 'still there?', sentAt: '-90s' })
  .wait('2s')
  .dm({ from: alice, text: 'psst' })
  .advert({ from: rpt })
);

// expectations
await radio.expectCommand('SEND_TXT_MSG', { text: 'hello' });
await world.advanceUntil(radio.expectCommand('SET_DEVICE_TIME')); // fake clocks: step time until it settles
const status = await radio.waitForPush('STATUS_RESPONSE');
rpt.on('cli', 'neighbors', () => '-none-');       // override one CLI reply
rpt.onCli('ver', { reply: 'v1', delay: '45s' });  // a late reply: lands after the client gave up
rpt.offline();                                    // silence: test client timeouts
world.clock.advance('30s');
```

- `connectInProcess()` returns an object with `send`, `onData`, `onStateChange` and
  `getState`. That is structurally meshcore-ts's `Ports.Transport`, so no import is needed. A
  small `toMeshcoreJsConnection()` adapter covers meshcore.js.
- `radio.frames` is a typed log of every command and response/push, decoded,
  for assertions and debugging. `world.onAir` logs every packet with its path;
  `world.delivered` logs every copy that reached a node.
- Errors and unimplemented paths emit `warning` events; a `strict: true` option
  turns them into test failures.

## 9. Scenario files and CLI

```yaml
# scenarios/busy-channel.yaml
seed: 42
profile: fw-1.17
radio: { name: Base, channels: [Public] }
nodes:
  - { id: alice, type: companion, name: Alice }
  - { id: hill,  type: repeater,  name: Hilltop, password: hunter2 }
links:
  - [radio, hill, { snr: 9.5, rssi: -72 }]
  - [hill, alice, { snr: 4, rssi: -101 }]
steps:
  - channelPost: { from: alice, channel: Public, text: hi }
  - wait: 5s
  - channelPost: { from: alice, channel: Public, text: still there? }
  - wait: 2s
  - dm: { from: alice, text: psst }
```

- A JSON Schema generated from the TS step types ships in the package for editor
  completion. The loader validates against it and reports errors with step
  index and path.
- `npx meshcore-mock-radio serve scenarios/busy-channel.yaml --tcp 5000 --ws 8765
  [--clock real] [--loop]` runs a scenario against real clients. Default clock is
  real for `serve`. The CLI prints the frame log and accepts stdin commands
  (`dm alice "hi"`, `advert hill`) for manual poking.

## 10. Firmware profiles

A profile is data: firmware version code and string, which commands exist
(others → `UNSUPPORTED_CMD`), V1 vs V3 message frames, login-response shape
(legacy `"OK"` vs `RESP_SERVER_LOGIN_OK`), path-hash modes allowed, repeater
`FIRMWARE_VER_LEVEL`. Ship `fw-1.18` (default) and `fw-1.17`, whose
differences are confirmed from firmware history (see docs/IMPLEMENTATION.md and
docs/M3-CONTRACTS.md §6.2). 1.17 can't be told apart from
1.16 by version code (both 13), so profiles also set the version *string*.

## 11. Transports

- **In-process**: one frame per `onData` call, as with BLE notifications. Zero
  copies, no sockets; used by unit tests.
- **TCP**: companion serial framing. Radio→client `'>' + len16le + frame`,
  client→radio `'<' + len16le + frame`. Verify against firmware
  `ArduinoSerialInterface` and meshcore-ts `serialFraming.ts`. Multiple clients
  allowed; pushes go to all of them, as meshcomod does.
- **WebSocket**: one binary message per frame (no serial framing), with an option
  for serial framing inside WS to match bridges that do that.
- All transports support injected faults: disconnect, delay, frame drop,
  partial/split writes (TCP), a cut partway through a frame (TCP, WS serial
  framing), and refusing connections.
- The in-process transport can `reconnect()` after a disconnect: a new
  connection on the same transport object, announced through `onStateChange`,
  so a client session is tested across a reconnect on the same timeline.

## 12. Testing the package

- **Codec unit tests**: every command decoder and response/push encoder, with
  golden vectors hand-derived from firmware source (cite file:line in the test)
  plus the [meshcore-spec](https://github.com/swaits/meshcore-spec) companion
  corpus (`corpus/companion/*.json`).
- **Oracle tests**: meshcore-ts decoders round-trip every encoder output;
  `@michaelhart/meshcore-decoder` parses and decrypts every emitted on-air packet
  (given the keys).
- **Integration**: a real meshcore-ts `Session` and a meshcore.js connection run
  each flow in §6 against the mock over each transport.
- **Scenario tests**: every example scenario file loads, validates and runs to
  completion on the virtual clock.
- **Determinism**: same seed, same frame log (snapshot).
- Coverage gate on `codec/`, `packet/`, `crypto/`.

## 12a. Test-runner integration

The core stays runner-agnostic; thin adapters ship as subpath exports.

- **`@andyshinn/meshcore-mock-radio/vitest`** (optional peer dep `vitest ^4 || ^5`:
  CoreSense is on 4.1, meshcore-ts on 5.0):
  - `test.extend` fixtures: `world`, `radio`, `transport`, torn down after
    each test, so tests read `test('…', async ({ radio, world }) => …)`.
  - `expect.extend` matchers: `toHaveReceivedCommand(name, partial?, opts?)`,
    `toHavePushed(name, partial?, opts?)`, `toHaveResponded(name, partial?, opts?)`,
    `toHaveSentOnAir(payloadType, partial?)`, `toHaveHeard(payloadType, partial?)`.
    `opts.since` (`'start'` default, `'mark'`, or a `FrameLogMark`) limits the
    radio matchers to the frames after a `radio.frameLog.mark()`; the on-air
    matchers take no `since` (marks belong to a radio's frame log).
  - `onTestFailed` hook that attaches the decoded frame log and on-air log to
    the failure, which turns "timed out" into a readable transcript. Repeated
    command / response runs (a 40-slot `GET_CHANNEL` sweep) collapse to one
    line, `radio.frameLog.mark()` hides the setup frames, and `transcript:
    { limit, collapse, since, omit, at }` tunes it. The header's time is the
    world time when the test ended (fake time with `clock: 'vitest'`).
  - `globalSetup` helper that starts a TCP/WS server from a scenario file for
    e2e suites and passes the port via `provide`/`inject`.
  - Virtual clock vs `vi.useFakeTimers()`: the mock never touches globals, so
    they don't conflict. A `clock: 'vitest'` option drives the mock from Vitest's
    fake timers, so `vi.advanceTimersByTime` advances both the client and the mock.
- **`/playwright`**: a worker-scoped fixture that runs `serve` for e2e (CoreSense's
  Electron e2e).

## 13. Tooling, CI, release

Mirror meshcore-ts so both repos work the same way:

- pnpm, TypeScript, tsdown (ESM + CJS + `.d.ts`), Biome, Vitest, tsx.
- `bin`: `meshcore-mock-radio`.
- `ci.yml` on PR and push: install (frozen lockfile) → `lint` → `typecheck` → `test`
  → `build` → **pack smoke test** (`npm pack`, install the tarball into a temp
  project, import both ESM and CJS entry points, run `meshcore-mock-radio --help`).
- Publish job on `release: published`: set version from the release tag, then
  `npm publish` with OIDC trusted publishing and provenance. Same lessons as
  meshcore-ts: the GitHub *Release*, not the tag, triggers publishing; green CI
  doesn't mean published; verify the tarball on npm after release.
- Dependabot for deps (`.github/dependabot.yml`; meshcore-ts gets its own PR); Node 22, 24 and 26 in the test matrix.
- README with a 30-second quick start, plus `examples/` (vitest + meshcore-ts,
  meshcore.js, CLI serve).

## 14. CoreSense adoption

1. **vitest integration (first and biggest win).** Main-process integration tests
   pass `radio.connectInProcess()` wherever they now use `Transports.Loopback`
   with hand-written hex. Concrete seams in CoreSense:
   - `tests/support/session-harness.ts` `makeTestSession()`: build the
     `SessionAdapter` over the mock instead of `Transports.Loopback`. Add a
     `connect: true` option that runs the real handshake; today's harness
     deliberately leaves the transport idle.
   - `tests/support/teardown.ts` `deferTeardown()`: register `world.stop()`.
     The integration project's global `afterEach` already drains these.
   - `tests/support/companionFrames.ts` (hand-written inbound encoders, about 30
     test files): migrate gradually; keep it for byte-exact edge cases.
   - Fake timers: 7 integration files use `vi.useFakeTimers()`, and the adapter
     arms watchdog and resync timers, so the `clock: 'vitest'` mode (§12a) is required.
   - API layer: `tests/support/server.ts` + `apiClient.ts` let a test go
     HTTP route → session → mock radio → push → bus → response, e.g. the
     repeater-admin routes. Targets: connect handshake, message receive ordering
   (sentTs vs receive time), heard relays, adverts and auto-add, contacts-full,
   repeater admin (login, status, neighbours, ACL, owner, CLI round-trips and
   timeouts).
2. **App-level transport switch.** Add `CORESENSE_TCP_TRANSPORT=host:port` beside
   `CORESENSE_FAKE_TRANSPORT` in `src/main/transport/select.ts`, using
   meshcore-ts's existing `tcpTransport`. It's useful with real WiFi radios too.
3. **e2e.** Packaged-app runs against `meshcore-mock-radio serve scenario.yaml`.
   Blocked until CoreSense's e2e harness is fixed; it currently isn't run locally.
4. **CLI catalog cross-check** (§5.3).

## 15. Milestones

- **M0 — scaffold.** Repo, tooling, CI, pack smoke test, publish dry-run, empty
  `createWorld`, pinned firmware + PROVENANCE (now fetched on demand, not vendored).
- **M1 — handshake.** Constants, companion codec, VirtualClock, in-process + TCP
  transports, Tier-1 handshake/contacts/channels/time. meshcore-ts session
  connects and lists contacts.
- **M2 — mesh & crypto.** Identities, packet codec, crypto, World/links/flood +
  direct, DMs both ways with ACK, channel posts both ways, adverts, RX log,
  heard relays, offline queue. Oracle tests green.
- **M3 — remote admin & scenarios.** RepeaterNode (all of §5), SensorNode,
  Tier-2 commands, scenario builder + YAML/JSON + schema, CLI `serve`,
  WebSocket transport, `/vitest` fixtures + matchers. First npm release (0.1.0).
- **M4 — breadth.** Firmware profiles, fault injection everywhere, Tier-3 as
  needed, RoomServerNode, meshcore.js adapter + docs.
- **CoreSense** adoption starts after M1 (handshake tests) and grows per milestone.

## 16. References

- MeshCore firmware: <https://github.com/meshcore-dev/MeshCore> — authority for
  everything. Pin `examples/companion_radio/MyMesh.cpp`,
  `examples/simple_repeater/MyMesh.cpp`, `src/helpers/CommonCLI.cpp`,
  `src/Mesh.cpp`, `src/Packet.*`, `src/Identity.cpp`, `src/Utils.cpp` at a
  tagged commit (fetched on demand: `pnpm firmware:fetch`). CoreSense's `docs/firmware/` has older copies and a PROVENANCE
  format to follow.
- Companion protocol docs: <https://docs.meshcore.io/companion_protocol/>
- meshcore-spec + test vectors: <https://github.com/swaits/meshcore-spec>
- MeshKeep `packages/server/src/radio/mock/mock-radio.ts` (MIT; credit in NOTICE
  for anything borrowed): <https://github.com/TMASoft/meshkeep>
- @dpup/meshcore-sim (MIT), ideas for world and scenario API ergonomics:
  <https://github.com/dpup/meshcore-sim>
- meshcore_simv2, if real-firmware cross-checks are ever wanted:
  <https://github.com/stachuman/meshcore_simv2>
- meshcore-ts (oracle, tooling template): <https://github.com/andyshinn/meshcore-ts>

## 17. Open questions

1. Room server in v1, or wait until CoreSense has a room-server UI to test?
2. Should RX-log pushes be emitted for packets the radio *sends* (firmware
   doesn't log its own TX)? Default: no, mirror firmware.
3. Advert cadence: should nodes advert on their own timers by default, or only
   when a scenario says so? Default: only when told, to keep tests deterministic.
4. Do we need `IMPORT_PRIVATE_KEY` with real expanded keys (§4.3)?
5. Which older firmware profile is worth shipping first: the one CoreSense's
   oldest supported radio runs?
