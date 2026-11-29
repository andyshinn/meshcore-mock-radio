# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Raw name bytes alongside the decoded strings, set only when the bytes are not valid UTF-8: `nameBytes` on
  `ContactRecord` (CONTACT / NEW_ADVERT), `AddUpdateContactCommand`, `SetChannelCommand`, `ChannelInfoFrame`,
  `SetAdvertNameCommand`, `SelfInfoFrame`, `FloodScope` and `AdvertData`; `commandBytes` on `RunCliCommandCommand`;
  `replyBytes` on `CliReplyFrame`; `nameBytes` on the `ContactEntry`, `ChannelEntry` and `AdvertPathEntry` state
  records and `RadioPrefs.nodeNameBytes`. Encoders write the bytes instead of the string, like `textBytes`.

### Fixed

- Names keep their raw bytes like firmware, which copies them with memcpy / `StrHelper::strncpy` and echoes them
  verbatim. The mock decoded them with TextDecoder, so a name that is not valid UTF-8 (a multi-byte character cut at
  byte 31, or a Latin-1 byte like 0xE9) came back with U+FFFD (EF BF BD) in place of the bytes, and a later cut could
  leave a stray 0xEF. Affected: inbound advert names in NEW_ADVERT / CONTACT records, SET_ADVERT_NAME and the CLI's
  `set name` in SELF_INFO and `get name`, SET_CHANNEL in CHANNEL_INFO, ADD_UPDATE_CONTACT in CONTACT, and
  SET_DEFAULT_FLOOD_SCOPE in DEFAULT_FLOOD_SCOPE. The node name's raw bytes also go into the self advert (cut to their
  valid UTF-8 prefix, `helpers-AdvertDataHelpers.cpp:21`) and the `"<name>: "` prefix of channel messages. The CLI's
  `set name` now cuts at 31 bytes like `StrHelper::strncpy`, not at a UTF-8 boundary. An advert whose name bytes decode
  to an empty string (a lone BOM) is no longer dropped as nameless.

## [0.1.0] - 2026-11-29

First release. MeshCore firmware v1.18.0 is the reference (vendored under docs/firmware, cited `// fw: file:line`).

### Added

- **Companion radio (`MockRadio`)**: every companion command of firmware v1.18.0 — device, contacts, channels,
  messaging (offline queue, ACKs, retries, path learning) and the remote ones: `SEND_LOGIN`, `SEND_ANON_REQ`,
  `SEND_STATUS_REQ`, `SEND_TELEMETRY_REQ` (remote and self), `SEND_BINARY_REQ`, `SEND_PATH_DISCOVERY_REQ`,
  `SEND_TRACE_PATH`, `LOGOUT`, `SEND_RAW_DATA`, `SEND_CONTROL_DATA`, `SEND_CHANNEL_DATA`, `SEND_RAW_PACKET`,
  `RUN_CLI_COMMAND` (the companion CLI), with LOGIN_SUCCESS / LOGIN_FAIL, STATUS / TELEMETRY / BINARY responses,
  TRACE_DATA, CONTROL_DATA and RAW_DATA pushes; inbound remote CLI for REMOTE_CLI contacts. Text commands send the
  frame's text bytes unchanged, invalid UTF-8 included, like firmware.
- **Firmware profiles**: `fw-1.18` (default) and `fw-1.17` (`createWorld({ profile })`), with the confirmed
  behaviour differences as named switches (`companionFeatures`, `repeaterProfile`, `sensorProfile`).
- **World**: a simulated mesh medium (links with SNR / RSSI / jitter / loss / latency, virtual / real / Vitest
  clocks, seeded determinism, `world.onAir` log, strict mode), companions (optional `inboxLimit`), and repeaters that relay with
  flood / direct routing, hop limits, regions and loop detection.
- **Repeater remote admin** (simple_repeater): ACL, admin / guest / ACL logins (a wrong password gets silence),
  anonymous REGIONS / OWNER / BASIC requests (direct only), GET_STATUS, telemetry (CayenneLPP), ACL list,
  neighbours (paged), owner info, KEEP_ALIVE (no reply, like firmware), the CommonCLI / CommonRadioPrefs command set
  with firmware reply strings, regions, node discovery, reboot (offline, then a zero-hop advert), CLI overrides
  (`rpt.onCli`, `rpt.on('cli', key, fn)`), `requestHandlers` and `loginHook`.
- **Sensor node** (simple_sensor): login, CayenneLPP telemetry, min/max/avg series, ACL list, subscriptions stored.
- **CayenneLPP** encoder / decoder (`LppBuilder`, `decodeLpp`) and LPPData series helpers.
- **Scenarios**: a TypeScript builder (`world.play(s => …)`), YAML / JSON files (`loadScenario`, `parseScenario`)
  validated with line / column issues against a shipped draft-07 JSON Schema (`./scenario.schema.json`),
  `createWorldFromScenario`, `runScenario` (loop, stop, settle).
- **Transports**: in-process, TCP (serial framing) and WebSocket (`radio.listen({ ws })`, frame or serial framing),
  with fault injection. A client that stops reading is dropped once its unread backlog passes `maxBufferedBytes`
  (default `DEFAULT_MAX_BUFFERED_BYTES`, 1 MiB); WebSocket `close()` does not wait on such peers.
- **`meshcore-mock-radio serve <scenario>`** (and `serve()`): the radio over TCP / WebSocket for a real app, with a
  frame log and stdin commands (`dm`, `post`, `advert`, `reboot`, `cli`, `wait`, …). Logs, warnings, errors and
  companion inboxes are bounded by `retain`; `quit` / Ctrl-D on a terminal interrupt a running `wait`; a background
  `serve … &` does not read the terminal; a closed stdout stops the log, not serve.
- **`/vitest`**: `createMockRadioTest` fixtures (`world`, `radio`, `transport`, Vitest fake-timer clock),
  `toHaveReceivedCommand` / `toHavePushed` / `toHaveSentOnAir` matchers, failure transcripts, `createGlobalSetup` /
  `injectMockRadio`.
- **`/playwright`**: a worker-scoped `mockRadio` server fixture.
- Interop tests with real clients: @andyshinn/meshcore-ts (in-process, TCP, WebSocket) and @liamcottle/meshcore.js
  (TCP); on-air bytes checked by @michaelhart/meshcore-decoder.
- Project scaffolding: Vite library build (ESM-only, Node 22+) with tsc-emitted types, with `.`, `./vitest` and `./playwright` entry points.
- `meshcore-mock-radio` CLI with `--help` / `--version`; `VERSION` (and `--version`) is package.json's version,
  inlined at build time.

### Not yet

- Room servers; sensor alerts and telemetry pushes; repeater advert timers; `$private` regions; GPS / OTA / power
  hardware CLI commands (they answer `mock: not implemented: …` with a warning); repeater CLI differences of
  repeater-v1.17.1 (a `fw-1.17` repeater answers with the 1.18 CLI text).

### Infrastructure

- CI on Node 22 and 24: lint, typecheck, test, build, pack smoke test and publish dry run; npm publishing from GitHub Releases with provenance.

[Unreleased]: https://github.com/andyshinn/meshcore-mock-radio/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/andyshinn/meshcore-mock-radio/releases/tag/v0.1.0
