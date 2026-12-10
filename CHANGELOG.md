# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `isValidUtf8TextAndPadding(bytes)` is exported from the package root
  ([#73](https://github.com/andyshinn/meshcore-mock-radio/issues/73)). It is the check fw-1.19 runs on an inbound
  DM / CLI text (`mesh::isValidUtf8TextAndPadding`, which drops the message with no ACK when it fails) and the one the
  mock's radio and remote nodes already use, so a client can test its own pre-send check against it instead of porting
  the function: bytes 0x01-0x1F before the NUL are rejected except TAB / LF / CR (DEL 0x7F passes), a NUL ends the
  text, the byte right after the NUL may be an extended attempt byte (≥ 4, ≠ 0xFF), and any other non-zero padding is
  rejected.
- **Companion board options for the fw-1.19 companion CLI**
  ([#74](https://github.com/andyshinn/meshcore-mock-radio/issues/74)). `world.radio({ board: { buzzer, adcMultiplier } })`
  turns on PIN_BUZZER `get/set buzzer` (`> on|off`, `OK`, `Error: state must be on or off`; new profile switch
  `cliBuzzer`, off on fw-1.18 / fw-1.17, which have no buzzer command) and an adjustable battery
  ADC: `set adc.multiplier` stores the value (`OK - multiplier set to %.3f`, `OK - using default board multiplier` for
  0) and `get adc.multiplier` reports the multiplier in use (`> %.3f`); boot drops a stored value the board no longer
  accepts. `world.radio({ gps: true | { fix, sats, lat, lon, ageSec, active, hwEnabled, acquisitionSec,
  firstFixTimeout, once, fixStats, diagnostics, enabled, period } })` puts a scriptable GPS (`MockGps`) on the board:
  every CommonGpsPrefs command (`gps`, `gps fix`, `gps once [-s]`, `gps on|off`, `gps period [<t>]`,
  `gps firstfix [<t>]`, `gps sync`, `gps fix_stats`, `gps diag`) answers with firmware's reply strings, stores the gps
  prefs and drives the GPS, and a reboot reapplies the prefs. Change it mid-test through `radio.gps` (live fields,
  `update()`; a lost fix ages with the world clock) or `radio.setGps(opts | false)`; `radio.board` is mutable.
  `radio.cliPrefs` exposes the CLI-only NodePrefs (`tzOffset`, `bleName`, `buzzerQuiet`, `adcMultiplier`,
  `gpsEnabled`, `gpsPeriod`, `gpsFirstFix`, …) so tests can assert what the CLI stored. Scenario files accept
  `radio.board` and `radio.gps`. Exports `MockGps`, `MockGpsOptions`, `MockGpsUpdate`, `GpsFixStats`,
  `RadioBoardOptions`, `RadioBoard`, `resolveRadioBoard` and `CompanionCliPrefs`. Defaults are unchanged: no buzzer,
  no adjustable ADC, no GPS.
- `faults.replyTo` takes an optional `frames` list to fault only response frames of those types
  ([#75](https://github.com/andyshinn/meshcore-mock-radio/issues/75)), e.g.
  `faults.replyTo('GET_CONTACTS', { drop: true, frames: ['CONTACTS_START'] })` loses the start frame while the
  contacts and `END_OF_CONTACTS` still arrive, without counting frames for `dropNext`. It works with `delay` too, and
  covers every frame of a listed type in that reply. An empty list or a name that is not a response frame throws a
  `TypeError` when armed. `ReplyFault` gains the optional `frames` field.
- `faults.replyTo(command, { duplicate: true }, where?)` sends each response frame of that reply twice
  ([#75](https://github.com/andyshinn/meshcore-mock-radio/issues/75)); with `frames` only the listed ones, e.g.
  `{ duplicate: true, frames: ['END_OF_CONTACTS'] }` for a repeated end-of-list. The copy goes to the faulted
  connection only, right after the original (same delay, order kept), and is its own frame on the link (it can be
  taken by `dropNext` / `cutNext` like any frame). It has its own `radio.frames` entry with `fault` and is marked
  `(duplicated by fault)` in transcripts; the original entry is unmarked. `ReplyFault` gains `{ duplicate: true }`.

## [0.3.0] - 2026-12-08

### Added

- `RepeaterNode.seedStats(seed)` and `RepeaterOptions.stats`: start a repeater's GET_STATUS counters from given
  values without pushing the traffic through the world
  ([#58](https://github.com/andyshinn/meshcore-mock-radio/issues/58)), e.g.
  `hill.seedStats({ directDups: 70_000, errFlags: 0x100 })` to show what a client displays when fw-1.19 saturates
  the dup counters at 65535 (fw-1.18 wraps them to 4464). The router counters (`rawRecv`, `rawSent`, `sentFlood`,
  `sentDirect`, `recvFlood`, `recvDirect`, `recvErrors`, `floodDups`, `directDups`) add to the live counts, so later
  traffic keeps counting, and `errFlags` is OR-ed into `state.errFlags`. They also show in the `stats-packets` /
  `stats-core` CLI replies, and `clear stats` and `reboot()` zero them like the RAM counters they are. Counters are
  uint32 like firmware's: a sum wraps at 2^32 (fw-1.19 clamps the wrapped dup count), and `stats-packets` prints the
  wrapped value. Unknown keys and values outside 0..0xFFFFFFFF (0..0xFFFF for `errFlags`) throw; an invalid
  `stats` option throws before the node is added to the world. Exports the `RepeaterStatsSeed` type.
- **A `sensors` hook for the board's SensorManager settings**
  ([#21](https://github.com/andyshinn/meshcore-mock-radio/issues/21)). `SensorSettings` is
  `{ get(): { name, value }[]; set(name, value): boolean }`: GET_CUSTOM_VARS (and a repeater's `sensor list` /
  `sensor get`) report `get()`, SET_CUSTOM_VAR (and `sensor set`) call `set()`, `false` → ERR ILLEGAL_ARG / "can't
  find custom var". Pass it as `world.radio({ sensors })` / `world.repeater({ sensors })` or replace it later with
  `radio.sensors = …` / `repeater.sensors = …`. `customVars` (radio) and `sensorSettings` (repeater) stay as the
  shorthand that builds the default hook (`sensorSettingsFromRecord`: every key readable and writable); passing
  both a map and `sensors` throws. `gpsSensorSettings({ detected?, active?, intervalSec? })` models a GPS board's
  EnvironmentSensorManager: only `gps` is listed, as `"1"` / `"0"` whatever was written, and `gps_interval` is
  write-only (`atoi`, 0 → 1), so GET_CUSTOM_VARS no longer has to report it to make it settable.
- `SensorNode.onCli(key, reply)`, `sensor.on('cli', key, fn)` and the `cli` sensor option: the repeater's CLI
  overrides on a sensor, with the same semantics (longest whole-word key, a string, `null` for no reply,
  `{ reply, delay }` for a late reply on top of the sensor's 1 s CLI reply delay, a function that may return a promise,
  `ctx.runDefault()`), so a sensor command that never answers or answers late can be scripted. Also
  `sensor.cliAsync()`, `sensor.pendingReplies` and `sensor.cli(text, { senderTimestamp })`. `cliHandler` is
  deprecated; it still runs after the overrides, before the built-in commands
  ([#23](https://github.com/andyshinn/meshcore-mock-radio/issues/23)).

### Changed

- **Dependabot replaces Renovate** (whose app was never installed). It opens weekly update PRs, with
  `@andyshinn/meshcore-ts` always in its own PR so a session change that breaks against the mock shows up in CI, and
  raises the 0.x caret range when a new minor lands ([#24](https://github.com/andyshinn/meshcore-mock-radio/issues/24)).
- **CI also tests on Node 26** (the current LTS), alongside Node 22 and 24. Lint, typecheck, tests, build and the
  pack smoke test all pass on Node 26 with no changes; `engines.node` stays `>=22`.
- `radio.state.customVars` (a `Map`) is replaced by `radio.state.sensors` (a `SensorSettings`), and the repeater's
  `state.sensorSettings` `Map` by `state.sensors`; read them with `.get()` and write with `.set(name, value)`
  ([#21](https://github.com/andyshinn/meshcore-mock-radio/issues/21)).

### Fixed

- Sensors answer the CommonCLI command set (`ver`, `board`, `get/set name`, `get/set owner.info`, the radio prefs,
  `advert`, `clock`, `stats-*`, …) with the repeater's reply strings, as `SensorMesh::handleCommand` falls through to
  `_cli.handleCommand`; they used to reply `mock: not implemented` and record a warning. The sensor runs the repeater's
  CLI table over its own NodePrefs (sensor defaults: `repeat` off, no flood adverts, `direct.txdelay` 0.2), with
  `setperm`, serial `get acl` and `io` first, and the sensor's callbacks (`neighbors` → "not supported",
  `neighbor.remove` / `clear stats` do nothing). `set name`, `set lat` / `set lon` and `set advert.loc` change the
  sensor's adverts. The `region …` commands and `reboot` / `clkreboot` still answer `mock: not implemented` (the
  sensor models one default region and no reboot). `SensorNode.state` holds the prefs; `password`, `guestPassword`,
  `roPassword`, `battMv` and `errFlags` are views over it
  ([#23](https://github.com/andyshinn/meshcore-mock-radio/issues/23)).
- Companion `FACTORY_RESET` no longer replies OK. Firmware disables the serial interface before it formats and
  writes the OK (`companion_radio-MyMesh.cpp:1966-1972`), so a BLE or WiFi client never receives it; the mock logged
  an OK and could flush it over TCP or WebSocket before closing. Now the connection just drops and the radio reboots
  with factory defaults ([#22](https://github.com/andyshinn/meshcore-mock-radio/issues/22)).
- A second `world.radio({ name })` without an `id` threw `World: duplicate node id "radio"`. The world's first radio
  still defaults to id `'radio'`; a later radio now defaults like the other node kinds, to the slug of its name
  (`'peer'`), else `radio-<n>`. Ids stay unique across all node kinds, so a default that is already taken still
  throws; pass `id`. A radio whose `channels` fail to resolve now throws before it is added to the world, so the
  id is not left taken ([#20](https://github.com/andyshinn/meshcore-mock-radio/issues/20)).
- Partials (`toHaveReceivedCommand`, `toHavePushed`, `toHaveResponded`, `toHaveSentOnAir`, `toHaveHeard`,
  `expectCommand`, `waitForPush` / `waitForFrame`, `faults.replyTo`) accept a predicate for any field or array
  element in the types too, e.g. `{ command: (c) => c.endsWith('|get tz.offset') }`; before, it matched at runtime
  but failed to typecheck. On a union frame (the STATS variants) a partial now spans every variant's fields, each
  typed as the union across variants (`undefined` where a variant lacks it), so `{ statsType: (t) => … }` infers
  and `{ lastSnr: (s) => … }` gets `number | undefined`, as at runtime. Vitest / Jest asymmetric matchers
  (`expect.stringMatching(…)`, `expect.any(…)`, anything with `asymmetricMatch`) now match at any depth, including
  the whole partial; they used to be compared with `Object.is` and never matched.
  Failure messages print them as `[StringMatching /…/]` instead of `{"sample":{},"inverse":false}`
  ([#59](https://github.com/andyshinn/meshcore-mock-radio/issues/59)).

## [0.2.0] - 2026-12-07

### Added

- **MeshCore firmware v1.19.0 support: the `fw-1.19` profile.** It is checked against the `companion-v1.19.0` sources
  (cited `fw-1.19:`, fetched into `docs/firmware/v1.19.0/` by `pnpm firmware:fetch`; `fw:` keeps citing v1.18.0). 1.19
  adds no companion command, response or push code and changes no frame layout (`FIRMWARE_VER_CODE` stays 14); every
  behaviour change is a profile switch that `fw-1.18` and `fw-1.17` set to the old behaviour. `FW_1_19_PROFILE`,
  `FW_1_19_FEATURES`, `FW_1_19_COMMANDS`, `FW_1_19_REPEATER` and `FW_1_19_SENSOR` are exported.
  - Companion radio: a `SEND_CHANNEL_TXT_MSG` frame shorter than 7 bytes answers ERR UNSUPPORTED_CMD; an inbound DM
    or CLI text that is not valid UTF-8 (or has control characters or non-zero padding) is dropped with no push and
    no ACK; empty (all-zero key) contact slots no longer match lookups, hash searches or adverts; a flooded ACK from
    a contact with a known path triggers the return-path retry (a direct PATH 3 s later); a 32-byte contact name is
    cut to 31 bytes. Companion CLI: float `tz.offset`, `get/set ble.name`, `get/set adc.multiplier`, the `gps …`
    family (answered as a board with no GPS), and 1.19-only "nan" rejection for `set af` / `set dutycycle` and signed
    `get tx`; remote CLI replies may be up to 162 bytes (160 before; a 163-byte reply does not fit a datagram and is
    not sent). New `CompanionFeatures.cliReplyMaxBytes` switch.
  - Repeater: read-only password logins (`roPassword` option, `get/set ro.password`), with read-only and guest logins
    kept as unsaved shared logins that are evicted first and never change a saved entry; a client table full of
    admins refuses new logins; `SUBSCRIBE` / `UNSUBSCRIBE` requests with telemetry pushes when a watched value
    changes; requests use their own replay timestamp; GET_STATUS dup counters saturate at 0xFFFF; invalid UTF-8 CLI
    text is dropped and sets `ERR_EVENT_DIAG1`; the repeater's own CLI replies coming back as commands are dropped;
    CLI replies may be up to 162 bytes; the scope 0 rule for transport floods; new CLI texts (`gps …`,
    `get/set advert.loc` — `share` advertises the sensor manager's location, which is 0,0 on the mock board —,
    `sensor list` paging, password "must differ" checks). On every profile, passwords
    (CLI and options) and CLI reply text are cut at the byte like `StrHelper::strncpy` / `snprintf`, so a cut
    multi-byte character keeps its lead byte: logins compare and replies carry the raw bytes, and `cli()` shows such
    a byte as U+FFFD.
  - Sensor: admin, read-only and guest password logins (`guestPassword` / `roPassword` options) with the same
    shared-login rules; telemetry limited by role (guests get base telemetry, read-only password logins get no
    location); GPS-movement subscriptions (an LPP_GPS delta is a distance in metres); the UTF-8 and reply-echo
    guards; the stricter `io` command (`gpio` option); the CommonCLI password commands (`password`,
    `get/set guest.password`, `get/set ro.password`, with fw-1.19's must-differ checks; on fw-1.18 / fw-1.17 only
    `password` and `get/set guest.password`, unchecked). Scenario files accept `gpio` and `defaultRegion` on sensors
    (without a region a sensor refuses every `SUBSCRIBE`).
  - The simulated remote `CompanionNode` follows the same 1.19 rules (ACK return-path retry, UTF-8 drop, empty
    slots skipped). On `fw-1.17` it now also ignores CLI_COMMAND texts and answers a flooded CLI_DATA with a
    reciprocal PATH, as the companion radio already did.
- `faults.replyTo(command, { delay } | { drop: true }, where?)` on every transport's `faults`: delay or drop the
  response frame(s) to the next matching command from that connection, without touching pushes, other commands or
  other connections ([#25](https://github.com/andyshinn/meshcore-mock-radio/issues/25)). `where` is a partial or a
  predicate, as `toHaveReceivedCommand` takes, and meshcore-ts command aliases work. A delayed reply keeps
  radio→client order (later frames wait behind it). One-shot, cleared by `reset()`, and the returned function
  disarms it. Faulted frames carry `fault` in `radio.frames` and transcripts show `(dropped by fault: …)` /
  `(delayed by fault: …)`.
  On a TCP / WebSocket listener it applies to any of the listener's connections. `ClientConnection.write` takes an
  optional `ReplyFault`, and `ClientConnection` has an optional `takeReplyFault(command)` the radio calls.
- `world.advanceUntil(condition | promise, { timeout?, step?, what? })`
  ([#29](https://github.com/andyshinn/meshcore-mock-radio/issues/29)): moves the world clock in steps (default 25 ms)
  until a condition holds or a promise settles, so a test can await `radio.expectCommand`, `waitForPush`,
  `waitForFrame` or a client call on the `'vitest'` and `'virtual'` clocks without picking a fixed duration. The
  promise form resolves or rejects with the promise's own value or error. After `timeout` of clock time (default
  5000 ms, like `ExpectOptions.timeout`) it rejects with an `ExpectationError` naming `what`. Works on every clock
  kind; on the real clock it waits in real time. Exports `AdvanceUntilOptions` and `DEFAULT_ADVANCE_STEP_MS`. The
  quick start and the meshcore-ts example use it in place of fixed or hand-written waits.
- `expect(radio).toHaveResponded(name, partial?, opts?)` Vitest matcher: asserts that the radio sent a response frame
  (code < 0x80: `OK`, `ERR`, `SENT`, `CURR_TIME`, …) of that name, e.g.
  `toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND })`. Like `toHavePushed`, but for the response half of the
  frame log. `.not` works, and a failure lists the responses of that type (or counts the responses seen). A push
  name throws a `TypeError`. Takes the same third `{ since }` argument (`LogMatcherOptions`) as `toHavePushed`, so
  `toHaveResponded('ERR', { errCode }, { since: 'mark' })` checks only the responses sent after the latest
  `radio.frameLog.mark()`. New `ResponseType` type (response names that have a codec), the counterpart of
  `PushType` ([#34](https://github.com/andyshinn/meshcore-mock-radio/issues/34)).
- `world.delivered`: every copy that reached a node, oldest first (the `DeliveryEvent`s that `'deliver'` emits; drops
  are not included). `serve` bounds it with `retain` like `world.onAir`
  ([#35](https://github.com/andyshinn/meshcore-mock-radio/issues/35)).
- `toHaveHeard(payloadType, match?)` matcher in `/vitest`: `expect(hill).toHaveHeard('ADVERT', { from: radio.id })`,
  `expect(farNode).not.toHaveHeard('ADVERT')`. It filters `world.delivered` by receiver, as `toHaveSentOnAir` filters
  `world.onAir` by sender, so tests no longer need a `'deliver'` listener set up before the traffic. A partial
  matches the copy's `OnAirEntry`; a predicate gets the whole `DeliveryEvent` (`snr`, `rssi`, delivery `at`)
  ([#35](https://github.com/andyshinn/meshcore-mock-radio/issues/35)).
- `withoutCommands(profile, types)`: a copy of a profile (name or object) whose firmware lacks `types`, so the radio
  answers them ERR UNSUPPORTED_CMD with no warning. The remaining commands come from the profile itself, so
  `withoutCommands('fw-1.18', ['GET_STATS'])` keeps `RUN_CLI_COMMAND`. The id gets a suffix per removed command
  (`'fw-1.18-GET_STATS'`), and an unknown command name throws. `FW_1_18_COMMANDS` is exported as the full fw-1.18
  set; `FW_1_18_PROFILE.commands` stays undefined ([#39](https://github.com/andyshinn/meshcore-mock-radio/issues/39)).
- `radio.forgets(...nodes)`: removes contacts as if another client had sent `REMOVE_CONTACT` for each one
  (`state.removeContact`, so the reserved-slot shift is modelled), with no frames, as on firmware. A node that is not
  stored is skipped; an unknown node or the radio itself throws, like `knows()`
  ([#37](https://github.com/andyshinn/meshcore-mock-radio/issues/37)).
- `TranscriptOptions.at`: the time printed in the transcript header (default `world.clock.now()`), so a direct
  `formatTranscript(world, { at })` call can stamp it with a chosen time
  ([#31](https://github.com/andyshinn/meshcore-mock-radio/issues/31)).
- `VitestClockOptions.startTime` and a `setSystemTime` hook (`(ms) => vi.setSystemTime(ms)`), which
  `createClock('vitest', …)` passes through. The constructor applies `startTime` through the hook
  ([#30](https://github.com/andyshinn/meshcore-mock-radio/issues/30)).
- `failOnWarnings` in the Vitest fixture options (`MockRadioTestOptions`): after the test, fail it if
  `world.warnings` is not empty, listing each warning. It defaults to `world.strict`, so a strict-mode warning
  fails the test even when the client swallowed the `StrictModeError` (a rejected write it caught and logged, or a
  TCP socket it reconnected). Set `false` for a test that provokes a warning on purpose and asserts
  `world.warnings` itself, or `true` to check a non-strict world. A test that already failed keeps its own error
  ([#32](https://github.com/andyshinn/meshcore-mock-radio/issues/32)).
- `since` option on `toHaveReceivedCommand` and `toHavePushed`, as a third argument (`LogMatcherOptions`, exported
  from `/vitest`): `'start'` (default, the whole log), `'mark'` (only frames after the radio's latest
  `radio.frameLog.mark()`) or a mark object. `expect(radio).not.toHaveReceivedCommand('GET_CONTACTS', undefined,
  { since: 'mark' })` now ignores handshake traffic. Failure messages name the window and count the matching frames
  before it. `since: 'mark'` with no mark set, a mark from another radio's `frameLog`, or `{ since }` passed as the
  second argument (where it would be read as a partial) throws a `TypeError`
  ([#33](https://github.com/andyshinn/meshcore-mock-radio/issues/33)).
- `frameLog.ofType(type, dir?)` is typed by name, like `waitForFrame` and `expectCommand`: a frame name returns
  `LoggedFrame<FrameOf<K>>[]` and a command name (meshcore-ts aliases included) `LoggedFrame<CommandOfName<N>>[]`,
  so `ofType('SENT')[0]?.frame.expectedAck` needs no cast. `LoggedFrame<F>` is exported. A plain `string` still
  returns `FrameLogEntry[]` ([#36](https://github.com/andyshinn/meshcore-mock-radio/issues/36)).
- Frames a transport fault dropped are marked in the frame log
  ([#28](https://github.com/andyshinn/meshcore-mock-radio/issues/28)). `FrameLogEntry.dropped` lists the connection
  ids (a subset of `conns`) that never got the frame, and its frame log / transcript line ends in
  ` (dropped by fault: in-process-1)`.
  - Outgoing frames dropped by `faults.dropNext` or a `faults.replyTo` drop, and delayed frames (`faults.delay` or a
    `replyTo` delay) thrown away by a disconnect, marked when the discard happens. A `replyTo` delay shows as
    `(delayed by fault: 7s)` in the same marker. A push written to two clients and dropped on one lists only that one.
  - Commands dropped by `faults.dropNextIn` are now logged as an `in` entry, decoded as usual, with `dropped`. The
    radio still never handles them.
  - `toHavePushed` skips a push that no connection got, and `toHaveReceivedCommand` and `expectCommand` skip dropped
    commands. When nothing matches, the failure message counts the dropped frames of that type
    (`Dropped by fault: ADVERT ×1`).
  - Transports report drops through an optional `onDropped` callback, the new third argument of
    `ClientConnection.write` (after `fault`), and an optional `RadioLink.handleDroppedFrame(bytes, conn)`.
- `cutNext` fault (`FaultSettings` / `Faults`) for TCP and WebSocket `'serial'` connections: the next radio→client
  frame is written only up to its first N bytes, then the connection closes (reason `'fault: cut'`), so a client's
  de-framer can be tested against a link that drops partway through a frame. One-shot, cleared by `reset()`; in-process
  and WebSocket `'frame'` framing ignore it ([#27](https://github.com/andyshinn/meshcore-mock-radio/issues/27)).
  - It fires on the next frame actually written: a `dropNext` or `faults.replyTo` drop does not use it up, and a
    `delay` or `replyTo` delay is waited out first.
  - The cut frame is marked in the frame log: its connection is in `dropped` and, with the byte count, in the new
    `FrameLogEntry.cut`; the transcript line ends in `(cut by fault: tcp-1 after 3 bytes)`. Frames queued behind it
    are never written and are marked `(dropped by fault: tcp-1)`. `onDropped` gets the byte count for a cut frame.
- `InProcessTransport.reconnect()`: after `faults.disconnect()`, `close()` or a radio-side close (REBOOT,
  `radio.stop()`), the same transport opens a new link: the next `in-process-N` connection is attached, the state goes
  `'connected'` and `onStateChange('connected')` fires, so a client session that keeps its transport re-runs its
  handshake. The `faults` object and the `onData` / `onStateChange` callbacks carry over; `faults.refuse` → `'error'`
  (also from a transport created refused). `transport.connection` is the current link. Sends still queued on a
  link that dropped reject rather than reach the new one. Throws when already connected
  ([#26](https://github.com/andyshinn/meshcore-mock-radio/issues/26)).
- `radio.frameLog.since(mark?)`: the entries after a mark (the latest one by default), e.g. to check their order.

### Changed

- **The MeshCore firmware sources are no longer checked in** (the v1.18.0 copy in `docs/firmware/` and the v1.19.0
  copy in `docs/firmware/v1.19.0/`). `pnpm firmware:fetch` downloads them at the pinned commits and verifies them
  against `docs/firmware/SHA256SUMS`, so every `fw:` / `fw-1.19:` cite still resolves; tests read derived fixtures
  (`tests/fixtures/firmware/`, `pnpm firmware:fixtures`) and need neither the sources nor the network.
- **The default profile is now `fw-1.19`** (was `fw-1.18`): DEVICE_INFO reports `v1.19.0` / `3 Dec 2026`, repeaters
  and sensors report `v1.19.0`, and the 1.19 behaviour listed under Added applies. Pass `profile: 'fw-1.18'` to keep
  the previous behaviour. `companionFeatures()`, `repeaterProfile()` and `sensorProfile()` fill missing fields with
  the fw-1.19 values, and `withoutCommands` ids start with `fw-1.19` for the default profile.
- Sensor nodes now push telemetry to subscribers on every profile that has `SUBSCRIBE` (fw-1.18 too): a read every
  60 s of node RTC time runs while a subscription is active and a changed value is sent as a RESPONSE with the
  subscription tag. Reads and expiry follow the node's RTC (a skewed RTC reads early or late, a frozen one never
  reads again, and setting the RTC re-evaluates the next read), on repeaters too. A sensor push uses the transport
  key of the region the subscription was made under (changing `defaultRegion` later does not move it), and a
  `$private` region, whose keys the mock does not model, gets no pushes. Subscription deltas and snapshots use
  firmware's 32-bit `LPPData` arithmetic (`lppGetFloatFw` / `lppPutFloatFw`), so a GPS, accelerometer or gyrometer
  field keeps only its last 4 bytes as on the device (shift counts of 32 or more taken mod 32, as on ESP32).
  `SensorSubscription.minDeltas` is the fixed 14-byte `min_deltas` buffer with a separate `minDeltasLen`: a shorter
  re-subscribe overwrites only its own bytes, and UNSUBSCRIBE clears just the length. Before,
  subscriptions were stored but never pushed.
- The remote `CompanionNode`'s peer search uses the profile's `maxSearchResults` (8 on fw-1.17) instead of 24.
- **`clock: 'vitest'` fixtures start fake time at a fixed instant**
  ([#30](https://github.com/andyshinn/meshcore-mock-radio/issues/30)). When the fixture installs fake timers it
  passes `now: world.clockOptions.startTime ?? DEFAULT_VIRTUAL_START_TIME` (2026-01-01, the virtual clock's start),
  so frame-log, on-air and transcript timestamps, advert timestamps and RTC readings repeat from run to run. An
  explicit `fakeTimers.now` still wins. When fake timers are already on, a given `startTime` is applied with
  `vi.setSystemTime`. Tests that expected fake time to start at the real wall clock now start at 2026-01-01; pass
  `fakeTimers: { ...DEFAULT_FAKE_TIMERS, now: Date.now() }` for the old behaviour.
- `frameLog.ofType` resolves meshcore-ts command aliases (`ofType('SEND_CHAN_TXT_MSG')` used to return nothing) and
  leaves out pre-encoded outbound frames that did not decode (logged under their code's name with
  `frame: undefined`); they are still in `entries` ([#36](https://github.com/andyshinn/meshcore-mock-radio/issues/36)).

### Fixed

- With `clock: 'vitest'`, the failure transcript header showed the real time at teardown above frames stamped in
  fake time: `onTestFailed` runs after the fixture has restored real timers. The fixture now stamps the header with
  the world time when the test and its `afterEach` hooks ended. If the test's own `afterEach` already restored real
  timers (`fakeTimers: false`), it uses the newest time the world logged
  ([#31](https://github.com/andyshinn/meshcore-mock-radio/issues/31)).
- Client frames are copied into plain `Uint8Array`s, so the bytes the radio decodes are never Node `Buffer`s. A client
  that sends `Buffer`s over the in-process transport (meshcore-ts does) used to get `Buffer`s back in `radio.frames`,
  `radio.state.sendScope`, `radio.state.prefs.defaultScope.key` and the other byte fields of decoded commands, and
  Vitest's `toEqual` / `toMatchObject` against a `Uint8Array` (e.g. `hashtagKey('#portland')`) failed on the
  constructor. The copy is also taken when `send` / `handleFrame` is called, not later: a `Buffer`'s `slice()` is a
  view, so changing the client's buffer after `send` used to change what the radio read
  ([#38](https://github.com/andyshinn/meshcore-mock-radio/issues/38)).

## [0.1.2] - 2026-11-29

### Added

- `relays` on `ReceivedText` and `ReceivedChannelText` (companion `messages` / `channelMessages` and their events):
  how many relays the accepted copy actually crossed, whatever its route. With several routes to the receiver it
  describes the copy that was accepted. Also on `OnAirEntry` (`world.onAir`, so `toHaveSentOnAir` can match it) and,
  as simulation metadata, on each delivered copy's `RxInfo`. Node routers pass it along with every relay they make
  (flood, direct, ACK / multipart ACK, TRACE) through a new `TxMeta` argument of `MeshOptions.transmit` and an
  optional third argument of `world.transmit` ([#4](https://github.com/andyshinn/meshcore-mock-radio/issues/4)).
- On-air log lines (`formatOnAirEntry` in transcripts and `serve` output) show `relays=N` for direct packets that
  already crossed relays; flood lines are unchanged.
- **Late repeater replies** ([#2](https://github.com/andyshinn/meshcore-mock-radio/issues/2)): a repeater can answer
  after the client's request timed out, so a client can be tested against a late reply arriving while a second
  request is pending.
  - `rpt.onCli(key, { reply, delay })`. A CLI override may also return `{ reply, delay }`, `null` or a promise.
  - `requestHandlers` entries may return `{ reply, delay }` or a promise (late status, telemetry, ACL, neighbours,
    owner info and custom requests). The built-in handlers (`handleStatusReq`, …) are typed
    `RepeaterRequestHandlerSync`, so they are easy to wrap.
  - `loginHook` may return `{ permissions, delay }` or a promise (late login).
  - `delay` is a duration (`'45s'` or ms) added to firmware's own reply delay. It runs on the world clock, so
    virtual, real and `clock: 'vitest'` fake timers all see it. A reboot or `world.stop()` cancels pending replies,
    and a node that is offline when its reply is due does not send it.
  - `rpt.pendingReplies` counts pending late replies. `rpt.cliAsync()` runs a console command whose override
    returns a promise.
  - The `'cli'`, `'request'` and `'login'` events carry `delayMs` for a late reply.
  - Scenarios: a `delay` on the `cli` step (YAML / JSON and `s.cli(node, cmd, { reply, delay })`), and
    `{ reply, delay }` entries in a repeater's `cli` map. The JSON Schema is regenerated.
  - `serve` stdin: `cli <node> "<key>" "<reply>"|none [delay <duration>]`.
- `radio.hears(node, { as?, timestamp?, via?, snr?, rssi? })`: the radio hears a node's advert now, through the same
  receive path as an on-air advert, so a contact can appear mid-session the way it does on firmware. Connected
  clients get `LOG_RX_DATA`, then `PUSH_ADVERT` (stored), `PUSH_NEW_ADVERT` (manual add, not stored), or
  `PUSH_NEW_ADVERT` + `PUSH_CONTACTS_FULL` (table full), with `PUSH_CONTACT_DELETED` when overwrite-oldest
  evicts a contact. `as: 'auto-add' | 'new-advert'` overrides the radio's auto-add settings for that advert. A
  known contact is updated. `knows()` is unchanged and still sends no frames (#5).
- `node.buildAdvert(timestamp?)`: the self advert `node.advert()` sends, built but not sent.
- The `advert` receiver takes optional per-advert options (`AdvertRecvOptions`) and returns an `AdvertOutcome`;
  `processAdvert` returns it too.
- `radio.frameLog.mark(label?)`: a "since" marker (also `frameLog.marks`, `frameLog.lastMark`). Failure transcripts
  start at the radio's latest mark, with a note of how many earlier frames were hidden. Mark once a client's
  handshake is done and a failing test shows only what came after it.
- `TranscriptOptions.since`: `'mark'` (default) or `'start'`, which shows every frame with each mark as a
  `== mark "…" ==` divider line.
- `TranscriptOptions.omit`: frame type names and/or predicates to leave out of the frame logs, with a note that
  counts what was left out by type.
- `TranscriptOptions.collapse` (default `true`) and `formatFrameLogLines(log, opts)` / `formatFrameLogMark` from
  `/vitest`.
- Raw name bytes alongside the decoded strings, set only when the bytes are not valid UTF-8: `nameBytes` on
  `ContactRecord` (CONTACT / NEW_ADVERT), `AddUpdateContactCommand`, `SetChannelCommand`, `ChannelInfoFrame`,
  `SetAdvertNameCommand`, `SelfInfoFrame`, `FloodScope` and `AdvertData`; `commandBytes` on `RunCliCommandCommand`;
  `replyBytes` on `CliReplyFrame`; `nameBytes` on the `ContactEntry`, `ChannelEntry` and `AdvertPathEntry` state
  records and `RadioPrefs.nodeNameBytes`. Encoders write the bytes instead of the string, like `textBytes`.

### Changed

- `clockOptions.startTime` with `clock: 'vitest'` is no longer silently ignored: `createClock('vitest', { startTime })`
  without a `setSystemTime` hook throws a `TypeError`, and the fixture throws for `startTime` with
  `fakeTimers: false` while fake timers are off.
- `handleLoginReq(ctx, req, send)` hands the login reply to a callback instead of returning it, since a late
  `loginHook` decision replies later. `executeCli` returns `{ command, reply, delayMs }` (or a promise of it for an
  async override). `rpt.cli()` throws a `TypeError` when an override returns a promise; use `rpt.cliAsync()`.
- Failure transcripts collapse three or more consecutive repeats of the same command / response exchange into one
  line by default. A 40-slot channel sweep, about 80 lines before, is now slot 0 plus
  `#3–#80 … GET_CHANNEL → CHANNEL_INFO ×39 (channelIdx 1–39, name "", secret 0x0000…)`. A slot that differs breaks
  the run and prints in full. `collapse: false` restores one line per frame.
- `TranscriptOptions.limit` counts rendered lines (a collapsed run is one line) rather than frames, so collapsing frees
  room for the frames at the end of the test. The default stays 200.

### Fixed

- The doc comments of `hops` on `ReceivedText`, `ReceivedChannelText` and `OnAirEntry` now say what it is: the
  path length on arrival (firmware's view). That is the relay count for floods but the path left (normally 0) for
  direct-routed messages, whose path shrinks at every relay ([#4](https://github.com/andyshinn/meshcore-mock-radio/issues/4)).
- Companion FACTORY_RESET also restores the CLI-only prefs (`tz.offset`, `cad`, `int.thresh`, `agc.reset.interval`,
  `radio.rxgain`, `radio.fem.rxgain` / `txgain`) to their defaults. Firmware formats the filesystem, so every NodePrefs
  field comes back as the constructor default; these values survived the reset before.
- fw-1.17 profile: a repeater answers `power` with "Unknown command", as repeater-v1.17.1 does. The command was added in
  1.18. New optional `RepeaterProfile.powerCommand` switch (undefined = fw-1.18 behaviour).
- Repeater `clear stats` no longer zeroes `last_rssi` / `last_snr` in `stats-radio` and GET_STATUS. Firmware resets only
  the packet and error counters; the last RSSI/SNR are read from the radio (upstream `RadioLibWrappers.h:71`). A reboot
  still clears them.
- Transcripts and matcher messages print `Buffer` fields (as a client's decoded command can carry) as `0x…` hex
  instead of `{"type":"Buffer","data":[…]}`.
- **Companion reboot replays firmware boot state** (`MyMesh::begin()`): `REBOOT` / `FACTORY_RESET` (and the first
  boot) clamp the stored prefs like firmware's sanitise pass, so an out-of-range value a SET_* command accepted
  (`SET_TUNING_PARAMS` rx delay > 20 or airtime factor > 9, a 7.0–7.8 kHz bandwidth, CLI `set tx` beyond
  -9..MAX_LORA_TX_POWER) reads back clamped only after the reboot; and the RTC is set to the newest contact `lastmod`
  + 1 (`bootstrapRTCfromContacts`), even when that moves it backwards.
- **`getCurrentTimeUnique()` restarts after a reboot** (its `last_unique` is RAM): after a repeater `clkreboot`, login
  and CLI reply timestamps follow the reset RTC instead of counting on from the pre-reboot time; the same for the
  companion's CLI / login / request timestamps after its RTC is bootstrapped backwards.
- The companion's 8 reserved anon contact slots are now always present as all-zero entries, as firmware's
  `resetContacts()` leaves them (`helpers-BaseChatMesh.h:97-100`). Key lookups match them, so `GET_CONTACT_BY_KEY`
  with a zero key returns an all-zero CONTACT and `SEND_TXT_MSG` to prefix `00…` is sent zero-hop, where the mock
  answered ERR NOT_FOUND. `REMOVE_CONTACT` of a zero key (or a short, zero-filled frame) shifts the table, so the first
  real contact drops out of GET_CONTACTS. On fw-1.17 the 8 empty slots use up every hash-0x00 peer candidate. When
  every anon slot has been retyped (e.g. by `ADD_UPDATE_CONTACT`), `SEND_ANON_REQ` to an unknown key answers
  ERR TABLE_FULL instead of overwriting a slot.
- Names keep their raw bytes like firmware, which copies them with memcpy / `StrHelper::strncpy` and echoes them
  verbatim. The mock decoded them with TextDecoder, so a name that is not valid UTF-8 (a multi-byte character cut at
  byte 31, or a Latin-1 byte like 0xE9) came back with U+FFFD (EF BF BD) in place of the bytes, and a later cut could
  leave a stray 0xEF. Affected: inbound advert names in NEW_ADVERT / CONTACT records, SET_ADVERT_NAME and the CLI's
  `set name` in SELF_INFO and `get name`, SET_CHANNEL in CHANNEL_INFO, ADD_UPDATE_CONTACT in CONTACT, and
  SET_DEFAULT_FLOOD_SCOPE in DEFAULT_FLOOD_SCOPE. The node name's raw bytes also go into the self advert (cut to their
  valid UTF-8 prefix, `helpers-AdvertDataHelpers.cpp:21`) and the `"<name>: "` prefix of channel messages. The CLI's
  `set name` now cuts at 31 bytes like `StrHelper::strncpy`, not at a UTF-8 boundary. An advert whose name bytes decode
  to an empty string (a lone BOM) is no longer dropped as nameless.

### Documentation

- DESIGN: the default profile is `fw-1.18` (§2, §10 still said `fw-1.17`), and `KEEP_ALIVE` gets no reply and refreshes
  nothing (§5.2 said it refreshes the login). Fixed stale `Mesh.cpp` line citations, and noted on the sensor advert that
  an unset location is omitted where firmware sends 0,0 (the repeater already documented this).

## [0.1.1] - 2026-11-29

No library changes since 0.1.0. This is the first release published from CI through npm trusted publishing (OIDC),
with a provenance attestation.

### Fixed

- CI: the post-release job that bumps `main` to the next `-dev.0` version no longer fails pnpm's clean-tree check
  after its first `pnpm version` call.

### Documentation

- README: release steps (changelog, GitHub Release, what CI does, verification, one-time trusted-publisher setup) and
  a "Vibe Coded" section with AI disclaimers.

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

[Unreleased]: https://github.com/andyshinn/meshcore-mock-radio/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/andyshinn/meshcore-mock-radio/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/andyshinn/meshcore-mock-radio/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/andyshinn/meshcore-mock-radio/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/andyshinn/meshcore-mock-radio/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/andyshinn/meshcore-mock-radio/releases/tag/v0.1.0
