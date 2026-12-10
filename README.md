# meshcore-mock-radio

A scriptable fake [MeshCore](https://github.com/meshcore-dev/MeshCore) **companion radio** with a simulated mesh, for TypeScript tests.

A client connects to it the way it connects to a real radio, sends companion-protocol commands, and gets back the frames and pushes the firmware would send. Behind the radio sits a small simulated **world** of other nodes (companions, repeaters, sensors) that send adverts, channel posts and DMs, and answer requests, including the full remote-admin surface of a repeater. Scenarios script that world on a clock you control.

- **Real bytes.** RX-log pushes carry genuine, encrypted, signed on-air packets, so packet inspectors and decryption are testable too.
- **Firmware is the authority.** Byte layouts, constants and reply strings are checked against MeshCore firmware source (v1.19.0 by default) and cited line by line.
- **Client-agnostic.** Works with [meshcore-ts](https://github.com/andyshinn/meshcore-ts), meshcore.js or a hand-rolled client, over in-process, TCP and WebSocket transports.
- **Deterministic.** One seed and a virtual clock give the same frame log every run.

```
pnpm add -D @andyshinn/meshcore-mock-radio
```

> [!NOTE]
> Node-only (22+). Not a firmware emulator and no RF physics: links are a simple graph with hop counts and SNR/RSSI.

## Vibe Coded

This is a Vibe Coded package and comes with all the usual LLM disclaimers. While I have reviewed what went into at a reasonable level, I cannot guarantee the usual AI weirdness. Consider this your AI warning.

## Status

Published on npm as [`@andyshinn/meshcore-mock-radio`](https://www.npmjs.com/package/@andyshinn/meshcore-mock-radio). The API is pre-1.0 and may change between minor versions. See [CHANGELOG.md](CHANGELOG.md) for what each release changed.

What works today:

- **The companion radio.** It implements every companion command of firmware v1.19.0, including the remote ones: login, status, telemetry, binary and anonymous requests, trace, path discovery, raw / control / channel data and `RUN_CLI_COMMAND`. It also sends every push and the offline message queue.
- **Three firmware profiles.** `fw-1.19` is the default. `fw-1.18` and `fw-1.17` have the behaviour changes confirmed from the firmware diffs. `withoutCommands(profile, types)` derives a profile whose firmware lacks some commands.
- **Mesh nodes.** Companions and repeaters relay with flood/direct routing, regions and loop detection. Repeaters also have the full remote-admin surface: ACL, login, status, telemetry, neighbours, owner info, anonymous requests, the CommonCLI command set and reboot. Sensors offer CayenneLPP telemetry and min/max/avg series. Telemetry subscriptions push changed readings to subscribers: sensors on every profile with `SUBSCRIBE` (fw-1.18 and fw-1.19), repeaters on fw-1.19.
- **Scenarios.** Write them with a TypeScript builder or as YAML/JSON files, checked against a shipped JSON Schema.
- **Ways to run it.** In-process, TCP and WebSocket transports; the `serve` CLI; Vitest fixtures and matchers; a Playwright fixture.

Not yet: room servers, sensor alerts, repeater advert timers, `$private` regions, and GPS / OTA hardware commands. These reply `mock: not implemented: …` and record a warning. Design and plan: [docs/DESIGN.md](docs/DESIGN.md). Contributor conventions and the module map: [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md).

## Quick start

```
pnpm add -D @andyshinn/meshcore-mock-radio vitest @andyshinn/meshcore-ts
```

A Vitest test that drives a real client ([meshcore-ts](https://github.com/andyshinn/meshcore-ts) here; any client that takes a `send` / `onData` transport works):

```ts
// my-client.test.ts
import { MeshCoreSession } from '@andyshinn/meshcore-ts';
import { createMockRadioTest, expect } from '@andyshinn/meshcore-mock-radio/vitest';

// Fixtures `world`, `radio`, `transport`, fresh for every test. `clock: 'vitest'` puts the mock on Vitest's fake
// timers, so advancing fake time moves your client and the simulated mesh together. Fake time starts at 2026-01-01
// UTC, like the virtual clock, so timestamps repeat from run to run; `world: { clockOptions: { startTime } }` moves it.
const test = createMockRadioTest({ clock: 'vitest' });

test('my client receives a DM', async ({ world, radio, transport }) => {
  // The mesh behind the radio: Alice, one hop away, already in the radio's contacts.
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, alice, { snr: 8, rssi: -80 });
  radio.knows(alice);

  // Your client talks to the radio over an in-process transport (TCP and WebSocket work too).
  const session = new MeshCoreSession({ transport });
  session.start();
  // Your client's handshake runs on fake time: step it until the handshake is done (5 s at most).
  await world.advanceUntil(() => session.getSyncProgress().phase === 'done');

  // Script the world: Alice sends a DM, two seconds pass.
  await world.play((s) => s.dm({ from: alice, text: 'psst' }).wait('2s'));

  expect(alice).toHaveSentOnAir('TXT_MSG');
  expect(radio).toHaveHeard('TXT_MSG', { from: alice.id });
  expect(radio).toHavePushed('MSG_WAITING');
  expect(radio).toHaveReceivedCommand('SYNC_NEXT_MESSAGE');
  session.stop();
});
```

`toHaveSentOnAir` checks `world.onAir` (what a node transmitted); `toHaveHeard` checks `world.delivered` (what reached a node over a link). Dropped copies (link loss, receiver offline) were not heard, and the sender never hears itself, so `expect(farNode).not.toHaveHeard('ADVERT')` asserts that a zero-hop advert stayed local. A partial matches the transmission (`OnAirEntry`); a predicate gets the whole delivery: `expect(hill).toHaveHeard('ADVERT', (d) => d.entry.from === radio.id && d.snr > 5)`. Both matchers take a node or the `world` and check only what already happened, so advance the clock first. Unlike the frame-log matchers below, they take no `since`: marks belong to a radio's frame log, not to `world.onAir` / `world.delivered`.

If it fails, the error carries a transcript: every companion frame decoded, every packet on air, every warning. To assert on a command's reply, use `expect(radio).toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND })` (add `{ since: 'mark' }` as a third argument to check only the replies after `radio.frameLog.mark()`, see below). Any field of a partial can be a predicate or a Vitest asymmetric matcher, e.g. `expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND', { command: expect.stringMatching(/\|get tz\.offset$/) })` for meshcore-ts's prefixed CLI commands. More matchers, fixtures and options: [`/vitest`](src/integrations/vitest.ts).

Byte fields the radio decodes from your client's commands (`radio.frames`, `radio.state.sendScope`, `radio.state.prefs.defaultScope.key`, …) are plain `Uint8Array`s even when the client sends Node `Buffer`s, so `expect(radio.state.sendScope).toEqual(hashtagKey('#portland'))` works.

On the `'vitest'` and `'virtual'` clocks, time moves only when the test moves it. `radio.expectCommand`, `waitForPush` and `waitForFrame` time out on the world clock but never move it, and neither does a client call whose reply sits behind a timer. `world.advanceUntil` moves the clock in steps until a condition holds or a promise settles:

```ts
await world.advanceUntil(() => session.getSyncProgress().phase === 'done', { timeout: '30s' });
const cmd = await world.advanceUntil(radio.expectCommand('SET_DEVICE_TIME')); // resolves with the command
await expect(world.advanceUntil(session.repeaterLogin(key, 'nope'), { timeout: '60s' })).rejects.toThrow(/timed out/);
```

The condition is checked before the first step and after each `world.advance(step)`. A promise settles with its own value or error, and a rejection while time moves is not reported as unhandled. Options: `timeout` (clock time, default `5000` ms like `ExpectOptions.timeout`), `step` (default `25` ms) and `what` (a string, or a function called only on timeout, named in the error). If `timeout` passes first, it rejects with an `ExpectationError` and the clock stands exactly `timeout` later. It works on every clock kind; on the real clock it waits in real time.

The transcript keeps the noise down so the frames that matter fit in a terminal or CI log:

- **Repeats collapse.** Three or more consecutive repeats of the same command / response exchange print as one line. A client walking 40 channel slots becomes slot 0 in full plus `#3–#80 @… [in-process-1] GET_CHANNEL → CHANNEL_INFO ×39 (channelIdx 1–39, name "", secret 0x0000…)`. A slot that differs (a named channel) breaks the run and prints in full. A run whose frames all differ, like the `CONTACT`s of a `GET_CONTACTS` reply, prints as one line that lists the values that vary.
- **Fault drops are marked.** A frame a transport fault dropped is still logged, with ` (dropped by fault: in-process-1)` at the end of its line and the connection ids in the entry's `dropped`. That covers `faults.dropNext`, a `faults.replyTo` drop, delayed frames a disconnect threw away, and `faults.dropNextIn` (logged decoded, never handled by the radio). `toHavePushed` skips a push no client got, and `toHaveReceivedCommand` and `expectCommand` skip a command the radio never got.
- **Marks.** Call `radio.frameLog.mark('handshake done')` once setup is over. The transcript then starts at the latest mark, with a note of how many earlier frames it hid.
- **Options.** Set them with `createMockRadioTest({ transcript: { … } })`, `test.override({ mockRadioOptions: { transcript: { … } } })`, or pass them to `formatTranscript(world, { … })`:

| Option | Default | What |
|---|---|---|
| `limit` | `200` | Lines kept per section, newest first. A collapsed run counts as one line. |
| `collapse` | `true` | `false` prints every frame on its own line. |
| `since` | `'mark'` | `'start'` shows every frame, with each mark as a `== mark "…" ==` divider. |
| `omit` | none | Frame type names and/or predicates to leave out of the frame log, e.g. `['GET_CHANNEL', 'CHANNEL_INFO']` or `(e) => e.kind === 'push'`. |
| `at` | when the test ended | The time in the header (`clock vitest @…`). `formatTranscript` uses `world.clock.now()`. The fixture uses the world time when the test and its `afterEach` hooks ended, so with `clock: 'vitest'` the header shows fake time like the frames, not the real time at teardown. |

Every hidden frame is announced with a `… ` line that says what was hidden and why (`… 80 frames before the latest mark hidden`, `… 12 frames omitted (omit: LOG_RX_DATA ×12)`, `… 3 earlier lines omitted (80 frames)`). `omit` and `since` only apply to the frame logs. The on-air log and the warnings are shown in full, up to `limit`.

With `world: { strict: true }`, a warning (`mock: not implemented: …`, a dropped frame) throws `StrictModeError` where it is raised. For a bad client frame that is the client's write, and a client that catches and logs its write errors would swallow it. So in a strict world the fixture also fails the test afterwards if `world.warnings` is not empty, listing each warning. Set `failOnWarnings: false` (in `createMockRadioTest({ … })` or `test.override({ mockRadioOptions: { … } })`) for a test that provokes a warning on purpose and asserts `world.warnings` itself, or `failOnWarnings: true` to check a non-strict world too.

`toHaveReceivedCommand`, `toHavePushed` and `toHaveResponded` check the whole frame log by default. Marks work there too: to check only what happened after the client's handshake, pass `since` as a third argument: `'mark'` for the latest mark, or a mark returned by that radio's `radio.frameLog.mark()`. `radio.frameLog.since(mark?)` returns those entries, for checks a matcher cannot express, such as order.

```ts
radio.frameLog.mark('handshake done');
// … the code under test …
expect(radio).not.toHaveReceivedCommand('GET_CONTACTS', undefined, { since: 'mark' }); // handshake traffic ignored
const commands = radio.frameLog.since().filter((e) => e.kind === 'command');
expect(commands.map((e) => e.type)).toEqual(['GET_DEVICE_TIME', 'SYNC_NEXT_MESSAGE']); // in this order
```

`since: 'mark'` throws a `TypeError` when the radio has no mark, so a missing `mark()` call does not quietly check the whole log. A failure message names the window (`after mark "handshake done"`) and counts the matching frames before it that were not checked.

Without a test runner, the same world by hand:

```ts
import { createWorld } from '@andyshinn/meshcore-mock-radio';

const world = createWorld({ seed: 42 }); // virtual clock: time moves only when you move it
const radio = world.radio({ name: 'Base', channels: [{ name: 'Public' }] });
const alice = world.companion({ name: 'Alice' });
const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
world.link(radio, hill, { snr: 9.5, rssi: -72 });
world.link(hill, alice, { snr: 4, rssi: -101 });
radio.knows(alice, hill); // as if their adverts had been heard

const transport = radio.connectInProcess(); // { send, onData, onStateChange, getState }: hand it to your client

await world.play((s) =>
  s.channelPost({ from: alice, channel: 'Public', text: 'hi' }).wait('5s').dm({ from: alice, text: 'psst' }).wait('2s'),
);
console.log(radio.frameLog.format()); // every companion frame, decoded
console.log(radio.frameLog.ofType('LOG_RX_DATA').map((e) => e.frame.snr)); // typed by frame name, no casts
console.log(world.onAir.map((p) => `${p.from} ${p.payloadType} hops=${p.hops} relays=${p.relays}`)); // every packet on air
console.log(world.delivered.map((d) => `${d.entry.from} → ${d.to} ${d.entry.payloadType} snr=${d.snr}`)); // every copy heard
await world.stop();
```

`hops` is the packet's path length, as firmware sees it: a flood's path grows by one per relay, but a direct packet's path shrinks by one per relay, so a direct message arrives with `hops: 0`. To assert how many relays a message crossed, whatever its route, use `relays` (on received texts, on `world.onAir` entries and on each copy's `rx`). With several routes to a node it describes the copy that node accepted.

Against a real app instead (TCP like a WiFi radio, or WebSocket), from a YAML scenario:

```
npx meshcore-mock-radio serve examples/scenarios/busy-channel.yaml --tcp 5000 --ws 8765
```

More in [examples/](examples): meshcore-ts on fake timers, meshcore.js over TCP, `serve` with stdin commands, the Vitest global setup and the Playwright fixture.

## Contacts: `knows` vs `hears`

`radio.knows(...nodes)` seeds the contact table and sends no frames. Use it for the state the radio is in before your
client connects: the client finds those contacts in `GET_CONTACTS`.

`radio.hears(node, opts?)` makes the radio hear `node`'s advert now, the way firmware learns about a contact
mid-session. It runs the same receive path as an advert that arrives over a link, so connected clients get what
firmware sends: `LOG_RX_DATA`, then

| Situation | Pushes | Stored |
|---|---|---|
| new node, auto-add (`as: 'auto-add'`, or the radio's prefs) | `PUSH_ADVERT` (0x80, public key only) | yes |
| new node, manual add (`as: 'new-advert'`, or `manualAddContacts` without the type's auto-add bit) | `PUSH_NEW_ADVERT` (0x8A, full record) | no |
| table full, `AUTO_ADD_OVERWRITE_OLDEST` set | `PUSH_CONTACT_DELETED` (oldest non-favourite), `PUSH_ADVERT` | yes, in that slot |
| table full, no overwrite (or every contact a favourite) | `PUSH_NEW_ADVERT`, `PUSH_CONTACTS_FULL` (0x90) | no |
| more hops (`via`) than `autoaddMaxHops` allows | `PUSH_NEW_ADVERT` | no |
| already a contact | `PUSH_ADVERT`; name, type, location, advert timestamp and advert path updated | yes |

```ts
const alice = world.companion({ name: 'Alice' });
const bob = world.companion({ name: 'Bob' });
const carol = world.companion({ name: 'Carol' });
const hill = world.repeater({ name: 'Hilltop' });
radio.knows(alice); // silent: the client finds Alice in GET_CONTACTS

radio.hears(bob); // the radio's auto-add settings decide (default auto-add: stored, PUSH_ADVERT)
expect(radio).toHavePushed('ADVERT', { publicKey: bob.publicKey });

radio.hears(carol, { as: 'new-advert' }); // manual-add mode: PUSH_NEW_ADVERT with the full record, not stored
expect(radio).toHavePushed('NEW_ADVERT', { name: 'Carol' });

radio.hears(carol, { as: 'auto-add', via: [hill], snr: 4, rssi: -101, timestamp: '1s' }); // flooded via Hilltop
radio.hears(alice, { timestamp: '10s' }); // a newer advert from a known contact: updated, PUSH_ADVERT
```

No link is needed and nothing goes on air (except the radio's own relay of the flood when `clientRepeat` is on).
`hears` throws when the radio would ignore the advert: a replay (its timestamp, by default the node's RTC now, is not
newer than the stored contact's, as when you call `hears` right after `knows` without moving the clock) or a packet
it has already heard. It also throws for `as: 'new-advert'` on a node that is already a contact, because firmware
always updates a stored contact and sends `PUSH_ADVERT`.

`radio.forgets(...nodes)` removes contacts as if another client had sent `REMOVE_CONTACT` for each one, and sends no
frames: firmware pushes nothing when a contact is removed, so a connected client keeps listing it until it syncs
again. Use it to test a client against a contact the radio lost behind its back. A node that is not stored is
skipped, and the calls chain like `knows`:

```ts
const bob = world.companion({ name: 'Bob' });
const carol = world.companion({ name: 'Carol' });
radio.knows(bob); // the client syncs and lists Bob

radio.forgets(bob).knows(carol); // another client removed Bob: no frames, the client still lists him
expect(radio.state.findContact(bob.publicKey)).toBeUndefined();
// RESET_PATH / REMOVE_CONTACT / a DM for Bob now get ERR NOT_FOUND; the next GET_CONTACTS lists only Carol
```

## Link faults

Every transport has live `faults`: `dropNext` / `dropNextIn` (lose the next N frames out / in), `delay` (latency on the radio clock, order kept), `splitWrites` (TCP / serial WebSocket), `cutNext` (TCP / serial WebSocket: write only the first N bytes of the next frame, then close), `refuse`, `disconnect()` and `reset()`. They apply to every frame on the connection. To fault the reply to one command, use `faults.replyTo`:

```ts
transport.faults.replyTo('SEND_CHANNEL_TXT_MSG', { delay: '7s' }); // the OK is 7 s late; later frames wait behind it
const disarm = transport.faults.replyTo('SEND_CHANNEL_TXT_MSG', { drop: true }, { text: 'a' }); // lost, only for "a"
transport.faults.replyTo('GET_CONTACTS', { drop: true, frames: ['CONTACTS_START'] }); // only the start frame is lost
transport.faults.replyTo('GET_CONTACTS', { duplicate: true, frames: ['END_OF_CONTACTS'] }); // the end frame comes twice
```

It takes the response frames the radio writes while it handles the next matching command from that connection. Pushes are not affected. `frames` narrows it to response frames of those types (every one of them in that reply), so you can lose a `CONTACTS_START` or an `END_OF_CONTACTS` without counting frames for `dropNext`. `{ duplicate: true }` sends each faulted frame twice to that connection: the copy follows the original, has its own `radio.frames` entry and is marked `(duplicated by fault)`. The command name and the optional partial (or predicate) are the ones `toHaveReceivedCommand` takes. It is one-shot, `reset()` clears it, and the returned function disarms it if it has not fired yet. Faulted responses carry `fault` in `radio.frames`, and the transcript marks them `(dropped by fault: in-process-1)` / `(delayed by fault: 7s)`. A frame `cutNext` cut short is marked `(cut by fault: tcp-1 after 3 bytes)`; a `replyTo` drop does not use up `cutNext`, and a `replyTo` delay is waited out before it. On a TCP / WebSocket listener's `faults` it applies to the next matching command on any of its connections.

## Disconnects and reconnects

The in-process `transport` can drop and come back, so a client is tested across a reconnect with the same session
and transport, on the same (fake) timeline:

```ts
transport.faults.disconnect(); // radio side drops the link: state 'idle', onStateChange('idle')
// (or transport.close() from the client side, or a REBOOT / radio.stop() closing it)
transport.reconnect(); // a new link: state 'connected', onStateChange('connected'); your client re-handshakes
transport.connection.id; // 'in-process-2': each link gets the next id, so the frame log tells them apart
```

`reconnect()` keeps the `onData` / `onStateChange` callbacks and the `faults` object, and throws when the transport is
already connected. Frames still in flight on the old link are dropped, and sends queued on it reject. With
`faults.refuse = true` it goes to `'error'` instead; clear `refuse` and call it again.

## Repeater and sensor admin

`world.repeater()` answers a client's admin panel the way simple_repeater firmware does. That covers login (admin, guest, ACL, and silence for a wrong password), GET_STATUS, telemetry, neighbours, the ACL list, owner info, anonymous REGIONS / OWNER / CLOCK requests, and the remote CLI with firmware reply strings. Each CLI command can be overridden.

```ts
import { MeshCoreSession } from '@andyshinn/meshcore-ts';
import { vi } from 'vitest';
import { toHex } from '@andyshinn/meshcore-mock-radio';
import { createMockRadioTest, expect } from '@andyshinn/meshcore-mock-radio/vitest';

const test = createMockRadioTest({ clock: 'vitest' });

test('my admin panel logs in to a repeater and runs CLI commands', async ({ world, radio, transport }) => {
  const hill = world.repeater({
    name: 'Hilltop',
    password: 'hunter2', // admin; guestPassword defaults to "" like firmware
    owner: 'Ops|ops@example.com',
    battMv: 4020,
    telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 21.5 }],
    cli: { 'get bootloader.ver': '> 0.9.1' }, // canned reply for a command the mock cannot know
  });
  world.link(radio, hill, { snr: 9.5, rssi: -72 });
  radio.knows(hill);
  hill.onCli('neighbors', null); // null = never answer: test your client's timeout

  const session = new MeshCoreSession({ transport });
  session.start();
  await vi.advanceTimersByTimeAsync(5_000);
  const key = `c:${toHex(hill.publicKey)}`;

  const login = session.repeaterLogin(key, 'hunter2');
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(login).resolves.toMatchObject({ isAdmin: true, firmwareVerLevel: 2 });

  const reply = session.repeaterSendCli(key, 'get bootloader.ver');
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(reply).resolves.toBe('> 0.9.1');
  expect(hill.cli('get owner.info')).toBe('> Ops|ops@example.com'); // the repeater's own console

  // A wrong password gets no answer at all, as on real firmware: the client times out.
  const wrong = expect(session.repeaterLogin(key, 'nope')).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(20_000);
  await wrong;

  expect(radio).toHavePushed('LOGIN_SUCCESS', { aclPermissions: 3 });
  expect(hill.clients.map((c) => toHex(c.publicKey))).toEqual([toHex(radio.publicKey)]);
  session.stop();
});
```

- **State.** `hill.state.prefs` is the live prefs table. CLI `get`/`set`, logins, requests and the relay all read and write it.
- **Hooks.** `hill.requestHandlers` and `hill.loginHook` override binary requests and login decisions.
- **Late replies.** Any of these hooks can answer late, so a reply can land after your client's request timed out and a second one is pending. Use `{ reply, delay }` (`{ permissions, delay }` for `loginHook`) or return a promise. The delay comes on top of firmware's own reply delay (600 ms CLI, 300 ms responses). It runs on the world clock, so `clock: 'vitest'` with fake timers works. A reboot or `world.stop()` cancels pending replies.

  ```ts
  hill.onCli('get bootloader.ver', { reply: '> 0.9.1', delay: '45s' });
  hill.onCli('ping', (args, ctx) => ({ reply: ctx.runDefault() ?? 'pong', delay: 30_000 }));
  hill.onCli('slow', async () => { await world.timers.sleep('5s'); return '> done'; });
  hill.requestHandlers.set(REQ_TYPE.GET_STATUS, (req, node) => ({ reply: handleStatusReq(req, node), delay: '45s' }));
  hill.loginHook = ({ password }) => (password === 'hunter2' ? { permissions: PERM_ACL.ADMIN, delay: '25s' } : null);
  ```

  The companion matches late responses the way firmware does. CLI replies arrive as ordinary contact messages, with no matching. Telemetry and binary responses are matched by tag, so a late one surfaces as an unmatched `BINARY_RESPONSE`. Status and login responses are matched by the repeater's key only, so a late one is delivered as the newer request's `STATUS_RESPONSE` / `LOGIN_SUCCESS`.
- **Reboot.** `hill.reboot()` takes the repeater offline. It comes back after `rebootDelay` and sends a zero-hop advert 16 s later.
- **Events.** The repeater emits `login`, `request`, `anonRequest`, `cli` and `reboot`.
- **Sensors.** `world.sensor({ telemetry, series })` is a simple_sensor. It has an admin login (default password `password`), CayenneLPP telemetry, a min/max/avg series and an ACL. Its CLI is the repeater's CommonCLI over the sensor's own prefs, plus `setperm`, `get acl` and `io`. Region commands and reboot are not modelled. `sensor.onCli(key, reply)` (or the `cli` option) overrides a command exactly like `hill.onCli`, including `null` and `{ reply, delay }`.

## Companion board: buzzer, ADC multiplier, GPS

By default the radio's board has no buzzer, no adjustable battery ADC and no GPS, so on `fw-1.19` the companion CLI answers `get buzzer` with "Unknown command", `get adc.multiplier` with "Error: unsupported" and the `gps …` commands with "Error, gps provider not found". Board options turn them on:

```ts
const radio = world.radio({
  board: { buzzer: true, adcMultiplier: 1.7 }, // get/set buzzer; adc.multiplier with 1.7 as the board default
  gps: { enabled: true, fix: true, sats: 7, lat: 47.6, lon: -122.3 }, // a GPS, switched on at boot
});
radio.gps!.fix = false; // lost now: `gps` reports "7 sats 0s ago", and the age grows with the clock
radio.gps!.update({ ageSec: 600, active: false, fixStats: { lastTtffMs: 31_000, maxTtffMs: 95_000 } });
radio.cliPrefs.gpsPeriod; // what `gps period 5m` stored (also buzzerQuiet, adcMultiplier, gpsEnabled, gpsFirstFix)
```

The `gps …` replies (`gps`, `gps fix`, `gps once`, `gps on|off`, `gps period`, `gps firstfix`, `gps sync`, `gps fix_stats`, `gps diag`) use firmware's exact strings. `gps on` / `gps off` / `gps period` / `gps firstfix` change both the stored prefs and the GPS, and a reboot reapplies the prefs to it. `radio.gps` fields are live (`on`, `active`, `fix`, `ageSec`, `sats`, `lat`, `lon`, `hwEnabled`, `acquisitionSec`, `period`, `firstFixTimeout`, `once`, `fixStats`, `diagnostics`; `syncCount` / `onceCount` count `gps sync` and `gps once`). `radio.setGps(opts | false)` adds or removes a GPS mid-test. `radio.board` is mutable too. The GPS does not feed the node position, adverts or the clock. Scenario files take the same `board` and `gps` keys under `radio`.

## Scenarios, profiles and `serve`

```ts
import { createWorld, createWorldFromScenario, loadScenario, serve } from '@andyshinn/meshcore-mock-radio';

const prev = createWorld({ profile: 'fw-1.18' }); // DEVICE_INFO v1.18.0, 1.18 behaviour (no read-only logins, …)
const old = createWorld({ profile: 'fw-1.17' }); // DEVICE_INFO v1.17.1, 1.17 command set and send rules
const sw = createWorldFromScenario(await loadScenario('examples/scenarios/repeater-admin.yaml')); // build only
await sw.play({ settle: '2s' });
const handle = await serve({ scenario: 'examples/scenarios/busy-channel.yaml', tcp: 0, ws: 0 }); // what the CLI runs
```

To test a client against firmware that lacks a command, pass `withoutCommands(profile, types)`. The radio answers those commands `ERR UNSUPPORTED_CMD` and logs no warning, as firmware does. The other commands come from the profile itself, so `'fw-1.19'` and `'fw-1.18'` keep `RUN_CLI_COMMAND` and `'fw-1.17'` does not gain it. `FW_1_19_COMMANDS`, `FW_1_18_COMMANDS` and `FW_1_17_COMMANDS` are the full sets.

```ts
import { createWorld, withoutCommands } from '@andyshinn/meshcore-mock-radio';

const noStats = createWorld({ profile: withoutCommands('fw-1.19', ['GET_STATS']) }); // id 'fw-1.19-GET_STATS'
// firmware before v1.12.0 had no auto-add config: GET/SET_AUTOADD_CONFIG → ERR, manual add keeps adverts out
const pre112 = createWorld({ profile: withoutCommands('fw-1.19', ['GET_AUTOADD_CONFIG', 'SET_AUTOADD_CONFIG']) });
pre112.radio({ prefs: { manualAddContacts: 1 } });
```

Scenario files are validated against `@andyshinn/meshcore-mock-radio/scenario.schema.json`. Add `# yaml-language-server: $schema=…` to a file for editor completion. Every validation issue names its line and column.

A late CLI reply can be scripted too. Use the `cli: { node: hill, command: ver, reply: '> v1', delay: 45s }` step, a `{ reply, delay }` entry in a repeater's `cli:` map, `s.cli(hill, 'ver', { reply: '> v1', delay: '45s' })` in the builder, or `cli hill "ver" "> v1" delay 45s` on `serve`'s stdin.

To check text the way fw-1.19 does before sending it, use `isValidUtf8TextAndPadding(bytes)`. A fw-1.19 node drops an inbound DM or CLI text that fails it, without an ACK. Pass the text bytes, optionally followed by a NUL and padding.

```ts
import { isValidUtf8TextAndPadding } from '@andyshinn/meshcore-mock-radio';

isValidUtf8TextAndPadding(new TextEncoder().encode('hi\tthere')); // true
isValidUtf8TextAndPadding(new TextEncoder().encode('bell\u0007')); // false: control character
```

### Entry points

| Import | What |
|---|---|
| `@andyshinn/meshcore-mock-radio` | World, nodes, MockRadio, codecs, transports, scenarios, `serve`, profiles |
| `@andyshinn/meshcore-mock-radio/vitest` | `createMockRadioTest`, matchers, `createGlobalSetup` / `injectMockRadio` (peer: `vitest`) |
| `@andyshinn/meshcore-mock-radio/playwright` | `test` with a worker-scoped `mockRadio` server (peer: `@playwright/test`) |
| `@andyshinn/meshcore-mock-radio/scenario.schema.json` | The scenario JSON Schema (draft-07) |
| `npx meshcore-mock-radio serve <file>` | The mock radio over TCP / WebSocket for a real app |

## Development

```
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm pack:smoke   # pack, install the tarball into a temp project, import the ESM entry points, run the bin
pnpm firmware:fetch      # optional: the pinned MeshCore sources that `fw:` / `fw-1.19:` comments cite
pnpm firmware:fixtures   # re-derive tests/fixtures/firmware/*.json from a fetched tree
```

The firmware sources are not checked in. `pnpm firmware:fetch` downloads them into `docs/firmware/` at pinned
commits and verifies their checksums; tests use committed fixtures derived from them, so `pnpm test` needs neither
the sources nor the network. See [docs/firmware/PROVENANCE.md](docs/firmware/PROVENANCE.md).

### Releasing

Releases are published to npm by CI when a GitHub Release is published, using OIDC trusted publishing with
provenance. No npm token is involved. `main` always carries the next `-dev.0` version; the release tag sets the
published version.

1. **Update the changelog on `main`.** In [CHANGELOG.md](CHANGELOG.md), rename `## [Unreleased]` to
   `## [X.Y.Z] - YYYY-MM-DD`, add a fresh empty `## [Unreleased]` above it, and update the link references at the
   bottom. Commit, push, and wait for CI on `main` to go green.
2. **Publish a GitHub Release** for a new `vX.Y.Z` tag on `main`, either from the Releases page or with:

   ```bash
   gh release create vX.Y.Z --target main --title vX.Y.Z --generate-notes
   ```

   Use a plain `vX.Y.Z` tag. The workflow has no npm dist-tag handling for prereleases.
3. **CI does the rest** (the `release` run of [ci.yml](.github/workflows/ci.yml)):
   - `test` runs the full check suite on Node 22, 24 and 26.
   - `publish` sets `package.json` to the tag's version, builds via `prepublishOnly`, and runs
     `pnpm publish --provenance`.
   - `bump-dev-version` pushes `chore: bump to X.Y.(Z+1)-dev.0` to `main`.
4. **Verify** with `npm view @andyshinn/meshcore-mock-radio version`, then `git pull` to get the bump commit.

If `publish` fails for a transient reason, re-run the failed jobs. If the fix needs a code change, delete the Release
and its tag, land the fix on `main`, and release again.

**One-time setup:** npm trusted publishing can only be configured for a package that already exists. Once the first
version is on npm, add a trusted publisher under the package's settings on npmjs.com: GitHub Actions, owner
`andyshinn`, repository `meshcore-mock-radio`, workflow `ci.yml`, no environment.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for credits to MeshCore and other prior art.
