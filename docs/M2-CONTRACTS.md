# M1–M2 contracts

Status: binding for the M2 implementers, 2026-11-27. Companion to [DESIGN.md](DESIGN.md) (what and why),
[IMPLEMENTATION.md](IMPLEMENTATION.md) (conventions: firmware v1.18.0 authority, `// fw: file:line` cites,
NodeNext `.js` imports, no global timers/`Date.now`/`Math.random`, `Uint8Array` not `Buffer`) and
[CODEC-PLAN.md](CODEC-PLAN.md) (every companion frame, its layout and firmware line — use it for the
per-command line numbers this document does not repeat).

The TypeScript files named here **are** the contract; this document explains them and the behaviour behind
them. Where they disagree, fix the code to match this document and say so in your report.

Legend for files: **T** = type-only contract (architect-owned, additive changes only), **S** = skeleton
(signatures + JSDoc, bodies `throw`), **I** = implemented by the architect (owner may refine, not change
semantics), **P** = placeholder export to fill in.

| File | Kind | Owner after hand-off |
|---|---|---|
| `src/mesh/types.ts` | T | mesh |
| `src/mesh/index.ts` | S (+ `Mesh` ctor, `SeenTable` ctor I) | mesh |
| `src/world/types.ts` | T | world |
| `src/world/world.ts` | S (+ `StrictModeError` I) | world |
| `src/world/node.ts` | I (`NodeRtc`, `BaseNode` glue) + S (`advert`) | world |
| `src/world/nodes/companion.ts` | S | world |
| `src/world/nodes/repeater.ts` | S (M3 extension points typed) | world |
| `src/world/createWorld.ts` | S | integrator |
| `src/radio/types.ts`, `src/radio/context.ts` | T | radio-core (messaging may add) |
| `src/radio/state.ts`, `src/radio/profile.ts` | I | radio-core |
| `src/radio/radio.ts` | S | radio-core |
| `src/radio/handlers/{device,contacts,channels,messaging}.ts` | P | see §5 |
| `src/radio/receive/index.ts` | P | radio-messaging |
| `src/transports/types.ts` | T | transports |
| `src/transports/inProcess.ts`, `src/transports/tcp.ts` | S | transports |
| `tests/radio/helpers/context.ts` | I (shared fixture) | architect; others may add |
| `tests/contracts/m2-contracts.test.ts` | I | architect |

---

## 1. Public API (DESIGN §8)

```ts
import { createWorld } from '@andyshinn/meshcore-mock-radio';

const world = createWorld({ seed: 42, clock: 'virtual', profile: 'fw-1.18', strict: true, hopLatency: '300ms' });

const radio = world.radio({ name: 'Base', channels: ['Public', { name: '#test', secret: '…hex or base64…' }] });
const alice = world.companion({ name: 'Alice', rtc: { offset: '-90s' } });
const rpt   = world.repeater({ name: 'Hilltop', password: 'hunter2' });

world.link(radio, rpt, { snr: 9.5, rssi: -72 });
world.link(rpt, alice, { snr: 4.0, rssi: -101, jitter: 0.5, drop: 0 });
radio.knows(alice, rpt);

const transport = radio.connectInProcess();          // structurally meshcore-ts Ports.Transport
const tcp = await radio.listen({ tcp: 0 });          // tcp.tcp!.port; { ws } rejects until M3

alice.channelPost('Public', 'hi');                   // M2 node API; world.play(...) is the M3 sugar
alice.dm(radio, 'psst', { sentAt: '-90s' });
rpt.advert();
await world.clock.advance('5s');

await radio.expectCommand('SEND_TXT_MSG', { text: 'hello' });
const p = await radio.waitForPush('SEND_CONFIRMED');
radio.frames;                                        // FrameLogEntry[]
world.onAir;                                         // OnAirEntry[]
world.delivered;                                     // DeliveryEvent[]: every copy that reached a node
world.on('warning', (w) => …);
rpt.offline();
await world.stop();
```

### 1.1 `createWorld(opts?: WorldOptions): World` — `src/world/createWorld.ts`

| Option | Type | Default | Notes |
|---|---|---|---|
| `seed` | `number` | `1` | Root PRNG (`createPrng`). |
| `clock` | `'virtual' \| 'real' \| 'vitest' \| Clock` | `'virtual'` | `createClock(kind, clockOptions)`; a passed `Clock` is shared and never disposed by the world. |
| `clockOptions` | `CreateClockOptions` | — | startTime, vitest `advance` / `setSystemTime` hooks. `'vitest'` with `startTime` but no `setSystemTime` throws (the `/vitest` fixture applies `startTime` itself). `'real'` ignores `startTime`. |
| `profile` | `string \| RadioProfile` | `'fw-1.18'` | `resolveProfile` (`src/radio/profile.ts`). |
| `strict` | `boolean` | `false` | `world.warn` throws `StrictModeError` after emitting. |
| `hopLatency` | `Duration` | `300` ms | Per transmission → delivery. |

### 1.2 `World` — `src/world/world.ts`

```ts
class World extends EventEmitter<WorldEvents> implements WorldPort {
  readonly clock: Clock; readonly timers: TimerScope; readonly prng: Prng; readonly seed: number;
  readonly profile: RadioProfile; readonly strict: boolean; readonly hopLatencyMs: number;
  readonly onAir: OnAirEntry[]; readonly delivered: DeliveryEvent[]; readonly warnings: WarningEvent[];
  get stopped(): boolean; get nodes(): readonly BaseNode[];
  radio(opts?: RadioOptions): MockRadio;
  companion(opts?: CompanionOptions): CompanionNode;
  repeater(opts?: RepeaterOptions): RepeaterNode;
  node(ref: NodeRef): BaseNode | undefined;
  link(a: NodeRef, b: NodeRef, opts: LinkOptions): Link;   // create or replace; symmetric unless opts.reverse
  unlink(a: NodeRef, b: NodeRef): boolean;
  links(): readonly Link[]; neighbours(node: NodeRef): readonly BaseNode[];
  transmit(from: BaseNode, packet: Packet | Uint8Array, meta?: Partial<TxMeta>): OnAirEntry | undefined;
  warn(source: string, message: string, details?: unknown): void;
  forkPrng(label: string): Prng; register(node: BaseNode): void;
  play(script: ScenarioScript): Promise<void>;             // M3 stub: rejects 'world.play: scenarios land in M3'
  advance(by: Duration): Promise<void>;                     // = clock.advance
  advanceUntil(condition: () => boolean, opts?: AdvanceUntilOptions): Promise<void>;   // step until it holds
  advanceUntil<T>(promise: PromiseLike<T>, opts?: AdvanceUntilOptions): Promise<T>;    // step until it settles
  stop(): Promise<void>;
}
type WorldEvents = { node; transmit; deliver; drop; warning; stop; error };   // see src/world/types.ts
```

`AdvanceUntilOptions = { timeout?: Duration /* 5000 ms */, step?: Duration /* 25 ms */, what?: string | (() => string) }`.
`advanceUntil` checks before the first step (after one microtask, so an already-settled promise counts) and after each
`clock.advance(step)`; the last step is cut short so the clock never passes `timeout`. A promise's handlers are
attached at once. Timeout → `ExpectationError` naming `what`. Errors from the condition or from `clock.advance`
reject it unchanged.

`LinkOptions = { snr, rssi, jitter?: number | { snr?, rssi?, ms? }, drop?: 0..1, latency?: Duration, reverse?: Partial<…> }`.
A bare `jitter` number is ± SNR dB.

### 1.3 Node handles — `BaseNode` (`src/world/node.ts`)

Every node (radio included) has: `id`, `kind`, `name` (mutable), `identity`, `publicKey`, `location`,
`rtc: NodeRtc`, `isOnline`, `offline(): this`, `online(): this`, `advert(opts?: AdvertOptions): OnAirEntry | undefined`,
`meshStats`, events `online | offline | rx | tx | error` (+ per-model events).

`NodeRtc` (implemented): `now()` unix s, `nowMs()`, `nowUnique()` (fw: MeshCore.h:119-125), `set(secs)`,
`resetUnique()` (reboot: `last_unique` is RAM, fw: MeshCore.h:99-101), `offsetMs`, `skew`, `resolve(t)`. Options `{ offset?: Duration, skew?: number, epoch?: number }`.
**Timestamp convention** for `sentAt` / `timestamp` options: a number ≥ 1 000 000 000 is absolute unix seconds;
any smaller number or a string is a `Duration` relative to the node RTC (`'-90s'`).

Node ids: `opts.id`, else slug of `opts.name`, else `${kind}-${n}`. Radio default id `'radio'` for the world's first
radio; a later radio uses the rule above. Ids are unique across all node kinds, so a default that is already taken
(e.g. a second radio named `'Radio'`, or a companion already named `'Peer'`) throws `duplicate node id`; pass `id`.
Identities:
`opts.identity ?? createIdentity(world.forkPrng('identity:' + id))` — the same id gives the same key regardless
of creation order.

### 1.4 `MockRadio` — `src/radio/radio.ts`

```ts
class MockRadio extends BaseNode<RadioEvents, ContactEntry, ChannelEntry> implements RadioLink {
  readonly state: RadioState;
  readonly frames: readonly FrameLogEntry[];
  knows(...nodes: NodeRef[]): this;
  forgets(...nodes: NodeRef[]): this;                         // post-0.1: as if another client sent REMOVE_CONTACT, no frames
  hears(node: NodeRef, opts?: HearsOptions): this;            // post-0.1: the node's advert via the on-air receive path
  connectInProcess(opts?: InProcessOptions): InProcessTransport;
  listen(opts: ListenOptions): Promise<ListenHandle>;         // { tcp?: number | TcpListenOptions; ws?: … (M3) }
  get connections(): readonly ClientConnection[]; isConnected(): boolean;
  expectCommand<N extends CommandName>(type: N, match?: Matcher<CommandOfName<N>>, opts?: ExpectOptions): Promise<CommandOfName<N>>;
  waitForPush<K extends PushType>(type: K, match?: Matcher<FrameOf<K>>, opts?: ExpectOptions): Promise<FrameOf<K>>;
  waitForFrame<K extends FrameType>(type: K, match?: Matcher<FrameOf<K>>, opts?: ExpectOptions): Promise<FrameOf<K>>;
  stop(): Promise<void>;
  // RadioLink: clock, allocConnectionId, attach, detach, handleFrame
}
type RadioEvents = BaseNodeEvents & { frame; connect; disconnect; warning };
```

`CommandName` accepts canonical names and the meshcore-ts aliases in `CMD_ALIASES` (`SEND_CHAN_TXT_MSG`,
`GET_NEXT_MSG`, …); the resolved value is the canonical typed command.

`FrameLogEntry = { seq, at, dir: 'in'|'out', kind: 'command'|'response'|'push', type, frame, bytes, conns, error?,
dropped? }`. An undecodable inbound frame is logged with `type: 'UNKNOWN'`, `frame: undefined` and `error`.
`dropped` lists the connections (a subset of `conns`) whose copy a transport fault lost: an 'out' frame dropped by
`dropNext` or discarded by a disconnect while delayed (added to the logged entry when the discard happens), or an
'in' frame dropped by `dropNextIn`, which is logged decoded but never dispatched. The formatted line ends in
`(dropped by fault: <ids>)`; a `faults.replyTo` delay adds `delayed by fault: <duration>` to the same parentheses.
`toHavePushed` skips a push dropped on every connection; `toHaveReceivedCommand` and `expectCommand` skip dropped
commands.
`radio.frameLog.ofType(type, dir?)` returns the decoded entries of one type. A frame name (`FrameType`) or command
name (`CommandName`, aliases resolved) gives `LoggedFrame<FrameOf<K>>[]` / `LoggedFrame<CommandOfName<N>>[]`, where
`LoggedFrame<F> = Omit<FrameLogEntry, 'frame'> & { frame: F }`; any other string gives `FrameLogEntry[]`. Pre-encoded
outbound bytes that fail to decode are logged under their code's name with `frame: undefined`, and `ofType` skips them.

### 1.5 Remote node models (M2 surface)

```ts
class CompanionNode extends BaseNode<CompanionEvents, CompanionPeer, ResolvedChannel> {
  readonly channels: ResolvedChannel[];
  knows(...nodes: NodeRef[]): this;
  peer(node: NodeRef | Uint8Array): CompanionPeer | undefined;
  dm(to: NodeRef, text: string, opts?: DmOptions): SentText;
  channelPost(channel: ChannelInput, text: string, opts?: ChannelPostOptions): OnAirEntry | undefined;
}   // events: message, channelMessage, ack, path
class RepeaterNode extends BaseNode<RepeaterEvents, RepeaterClient> {
  requestHandlers: Map<number, RepeaterRequestHandler>; cliHandlers: Map<string, RepeaterCliHandler>;
  loginHook?: RepeaterLoginHook; clients: RepeaterClient[];        // M3 extension points, inert in M2
}   // events: relay
```

### 1.6 Deviations from DESIGN §8

- Remote-node actions are methods in M2 (`alice.dm`, `alice.channelPost`, `node.advert`); `world.play` is a
  typed stub whose builder (`ScenarioBuilder`) already has the §8 shape.
- `rpt.on('cli', name, fn)` (§8) becomes `rpt.cliHandlers.set(name, fn)` in M3 (the event emitter's `on` cannot be
  overloaded with a third argument cleanly). M3 may add an `onCli(name, fn)` helper.
- Default profile is `fw-1.18` (IMPLEMENTATION.md supersedes DESIGN's 1.17).

---

## 2. World ⇄ node contract

### 2.1 The world is a medium, not a router

`world.transmit(from, packet | bytes)` puts one transmission on air. The route type and path are **inside the
packet** (DESIGN's `{route}` hint is not needed). The world delivers a copy to every linked, online neighbour;
each node's own `Mesh` (src/mesh, a port of firmware `Dispatcher` + `Mesh`) decides whether to process,
dedup, or relay. Repeaters relay because their `allowPacketForward` says yes, exactly like firmware.

Transmit algorithm (see the `World` class doc):

1. Sender offline or world stopped → `undefined`, nothing logged, no warning (so scheduled ACKs of a node that
   went offline are silently lost, like a powered-off device).
2. Normalise: encode a `Packet` (`encodePacket`) / decode bytes. Append `OnAirEntry { seq, at, from, raw, packet,
   hash: hex(calculatePacketHash), payloadType, routeType, path, hops, relays }` to `world.onAir`; emit `'transmit'`.
   `relays = meta.relays ?? 0`: node routers pass the accepted inbound copy's `rx.relays + 1` for every packet they
   relay and 0 for packets they originate (simulation metadata, never on air; see `TxMeta`).
3. For each link of the sender in link-creation order, using that link's own PRNG stream
   `forkPrng('link:<a>|<b>')` (a, b in the order given to `link()`), draw in this fixed order: drop roll
   (`float() < drop`), SNR jitter, RSSI jitter, latency jitter. Latency = `link.latency ?? hopLatency` + jitter.ms
   share. Schedule delivery with `world.timers.setTimeout` — **always asynchronous, even at 0 ms**.
4. At delivery: dropped → `'drop'` `link-drop`; link removed meanwhile → `'drop'` `unlinked`; receiver offline →
   `'drop'` `offline`; else emit `'deliver'` and call `node.receiveRaw(raw, { snr, rssi, from: sender.id, at, relays })`.
   Exceptions propagate to the clock (VirtualClock rethrows them from `advance`).
5. A node never hears its own transmission.

### 2.2 Timers, PRNG, strictness

- **Timers.** Everything (mesh send delays, node replies, transport `delay` faults, expectations' timeouts)
  schedules through `world.timers: TimerScope` (`setTimeout`, `sleep`, `cancelAll`, `pending`), never
  `clock.setTimeout` directly, so `world.stop()` cancels all package timers without disposing a shared clock.
- **PRNG streams.** `world.forkPrng(label)`: `identity:<id>` (keys), `node:<id>` (per-node randomness: path-return
  blobs, ACK 6th byte, tags), `link:<a>|<b>` (jitter/drop). Same seed + same script ⇒ byte-identical `onAir`
  and `radio.frames` (determinism test belongs to the integrator).
- **Warnings.** `world.warn(source, message, details?)` appends to `world.warnings`, emits `'warning'`, and in
  strict mode then throws `StrictModeError`. MockRadio re-emits its own as the radio `'warning'` event. Warn for:
  unimplemented-but-real commands, undecodable inbound frames without errCode, frames > MAX_FRAME_SIZE dropped,
  handler exceptions, transmissions that fail to build. Never warn for behaviour firmware also exhibits silently
  (unknown command codes, MAC failures, dedup drops).
- `world.stop()`: idempotent; marks stopped, `await radio.stop()` for every radio (closes connections +
  listeners), `timers.cancelAll()`, disposes the clock only if createWorld created it, emits `'stop'`.

### 2.3 What a node receives: `BaseNode.receiveRaw(raw, rx)` → `Mesh.receive`

`RxInfo = { snr: dB float, rssi: dBm, from: NodeId, at: epoch ms, relays?: number }` (`relays`: relays this copy
crossed, from its `OnAirEntry`; absent on hand-fed copies). Hooks get an
`InboundPacket = { packet: Packet, raw, rx, markDoNotRetransmit(), doNotRetransmit }`.

**RX log rule (verified):** firmware calls `logRxRaw(snr, rssi, raw, len)` in `Dispatcher::checkRecv`
(fw: Dispatcher.cpp:199) **before** `tryParsePacket` (fw: :205) and long before any `wasSeen` check in
`Mesh::onRecvPacket` (fw: Mesh.cpp:58, 94, 102, 123, 141, 205, 233, 265, 293). Companion `logRxRaw` pushes
`LOG_RX_DATA` when a client is connected and `len + 3 <= MAX_FRAME_SIZE` (fw: companion_radio-MyMesh.cpp:291-302).
Therefore **every copy that reaches the radio** — duplicates, relays of its own floods, packets for other nodes,
unparsable bytes — produces exactly one `LOG_RX_DATA` push (when connected). `Mesh.receive` calls
`hooks.logRxRaw` first, unconditionally. The radio never logs its own transmissions (DESIGN §17 Q2).

### 2.4 Routing (per node, in `Mesh`; see §3.1)

- **Flood relay** (fw: Mesh.cpp:344-357 `routeRecvPacket`): after a packet type's handler ran (first copy only —
  dedup by `calculatePacketHash`, which excludes the path), if route is flood, not marked do-not-retransmit,
  `(hops + 1) * hashSize <= 64` and `allowPacketForward(packet)`: clone, append `self.publicKey[0..hashSize]`, set
  hop count + 1, transmit after `getRetransmitDelay` (mock default 0).
- **Path hash size** is chosen by the originator's `sendFlood(pathHashSize)` (radio: `prefs.pathHashMode + 1`,
  fw: companion_radio-MyMesh.cpp:493) and preserved by every relay (it is in the packet's `path_len` bits).
- **Dedup**: one `SeenTable` per node (`SimpleMeshTables`, 160 hashes circular). `send*` marks own packets seen
  (fw: Mesh.cpp:651, 680, 713, 723, 736), so a node ignores relays of its own packets (but still RX-logs them, §2.3).
- **Direct** (fw: Mesh.cpp:72-110): a direct packet with hops > 0 is only handled by the node whose hash equals
  `path[0..hashSize]` and whose `allowPacketForward` is true; it removes itself (`removeSelfFromPath`) and relays
  (ACKs via `routeDirectRecvAcks`). Everyone else drops it. A direct packet with 0 hops is for the hearer →
  normal payload handling. A broken path (next hop offline/unlinked) silently fails — the desired timeout case.
- **Offline nodes** neither receive (`receiveRaw` returns early) nor transmit (§2.1 step 1).
- **Allow-forward per model**: radio `prefs.clientRepeat` (fw: companion_radio-MyMesh.cpp:487-489); companion
  `false` (fw: Mesh.cpp:14); repeater per §2.6.

Example (`radio — rpt — alice`, hopLatency 300 ms, alice DMs the radio, which knows alice):
t+0 alice floods TXT_MSG → t+300 rpt hears, relays (path [rpt]) → t+600 radio hears: LOG_RX_DATA, decrypt,
queue, MSG_WAITING; alice hears the relay (dedup). Radio replies PATH+ACK flooded after TXT_ACK_DELAY 200 ms
(fw: helpers-BaseChatMesh.cpp:251-255) → t+800 on air → t+1100 rpt relays → t+1400 alice: stores out-path, ACK
matches, `'ack'` event; radio hears rpt's relay of its own PATH: one more LOG_RX_DATA ("heard" relay), dedup drop.

### 2.5 CompanionNode behaviour (world implementer)

Mirrors `BaseChatMesh` (cites in `src/world/nodes/companion.ts`): peers = every world node by default
(`knowsAll`), out-paths learned from PATH, PLAIN DMs ACKed (path-return+ACK on flood arrival, `sendAckTo` on
direct), optional `autoReply` (`'echo'` or function) after `autoReplyDelay` (1 s), `ack: false` to suppress ACKs,
own DMs remember `expectedAck` and emit `'ack'` with round trip, channel posts are `"<name>: <text>"` GRP_TXT
floods. DMs route `'auto'`: direct when an out-path is known, else flood (fw: helpers-BaseChatMesh.cpp:473-490).

### 2.6 RepeaterNode behaviour (world implementer)

M2 relay only: `allowPacketForward` = not `disableForward` and, for floods, not
`isFloodHopLimitExceeded(packet, floodMax 64, floodMaxUnscoped 64, floodMaxAdvert 8)` (fw:
simple_repeater-MyMesh.cpp:434-458, 906-908; upstream RoutingPolicy.h:15-22). Deviations: region matching and
loop detection are not modelled (every unscoped flood matches the wildcard; `loop_detect` off). M3 extension
points (typed now, inert): `requestHandlers`, `cliHandlers`, `loginHook`, `clients`, `onAdvertRecv` neighbour
table, `searchPeersByHash` over the ACL. With the default empty region map, a TRANSPORT_FLOOD whose
code[0] ≠ 0 is not relayed; configured regions arrive in M3.

---

## 3. Mesh layer and radio internals

### 3.1 `Mesh<P, C>` router — `src/mesh/index.ts` (mesh implementer)

Constructor `{ self, hooks: MeshHooks<P,C>, scheduler, transmit(raw, packet), seenCapacity? }` (implemented:
stores options, zeroed `stats`, `SeenTable`). Methods: `receive(raw, rx)`, `sendFlood(packet, { delayMs?,
pathHashSize?, transportCodes? })`, `sendDirect(packet, outPath, outPathLen, { delayMs? })`,
`sendZeroHop(packet, { delayMs?, transportCodes? })`, `setIdentity`, `resetStats`.

`receive` pipeline, in firmware order:

1. `stats.rawRecv++`; `hooks.logRxRaw(raw, rx)`; `stats.lastSnr/lastRssi = rx` (fw: Dispatcher.cpp:197-199).
2. `tryDecodePacket(raw)`; failure → `stats.recvErrors++`, stop (fw: :205-213, Dispatcher.cpp:149-188).
3. Build `InboundPacket`; `hooks.logRx`; flood → `recvFlood++`, direct → `recvDirect++` (fw: :238-257).
   No `calcRxDelay` queue (deviation; companion default `rx_delay_base` 0 means immediate anyway, fw:
   companion_radio-MyMesh.cpp:273-276).
4. `onRecvPacket` port, case by case (fw: Mesh.cpp:41-332): direct TRACE; zero-hop CONTROL; direct with hops
   (early ACK + next-hop relay); `filterRecvFloodPacket`; ACK; PATH/REQ/RESPONSE/TXT_MSG (dest hash ==
   `self.publicKey[0]`, try each `searchPeersByHash(srcHash)` secret with `macThenDecrypt`, PATH → parse
   `PathRecv` with `isValidPathLen`, `onPeerPathRecv` → if true and flood, `createPathReturn(… pkt.path,
   pkt.pathLen, 0, empty)` sent direct along the received path after 500 ms (fw: Mesh.cpp:173-177); others →
   `onPeerDataRecv`; found → `markDoNotRetransmit`); ANON_REQ; GRP_TXT/GRP_DATA (`searchChannelsByHash(hash, 4)`,
   first MAC success wins); ADVERT (own key → ignore, verify with app_data clamped to 32, `onAdvertRecv`); direct
   RAW_CUSTOM; MULTIPART ACK. Dedup (`wasSeen`/`markSeen`) exactly where firmware does it.
5. `routeRecvPacket` / direct relay as §2.4. Relays and own sends both go through `transmit` with
   `stats.rawSent++` and `sentFlood`/`sentDirect++`, then `hooks.logTx`.

Packets are treated as immutable: clone before changing route/path. Send delays use `scheduler.setTimeout`;
delay 0 transmits synchronously.

### 3.2 Builders, chat helpers, channels — `src/mesh/index.ts`

`createAdvert`, `createDatagram`, `createAnonDatagram`, `createGroupDatagram`, `createPathReturn` (needs `prng`
for the 0xFF + 4 random bytes tail, fw: Mesh.cpp:470-476), `createAck`, `createMultiAck`, `createTrace`,
`createControlData`, `createRawData` — firmware `Mesh::create*` (fw: Mesh.cpp:404-635), returning a FLOOD
placeholder route and `undefined` where firmware returns NULL. Chat helpers: `createSelfAdvert`,
`composeTextMessage` (→ `{ packet, expectedAck }`), `plainTextAck` (6 bytes incl. extended attempt + random byte,
fw: helpers-BaseChatMesh.cpp:243-249), `signedTextAck`, `resolveChannel(ChannelInput)`.

### 3.3 Mock timing deviations (all nodes)

- `getRetransmitDelay`/`getDirectRetransmitDelay` default 0 (firmware: random 0..5 × airtime × factor,
  fw: companion_radio-MyMesh.cpp:278-285). The world's per-hop latency stands in for airtime + backoff.
- Firmware fixed delays ARE applied as send `delayMs`: TXT_ACK_DELAY 200, SERVER_RESPONSE_DELAY 300,
  CLI_REPLY_DELAY 600 (fw: helpers-BaseChatMesh.cpp:4-12), reciprocal path 500 (fw: Mesh.cpp:177), return-path
  retry 3000 (fw: helpers-BaseChatMesh.cpp:389), multi-ack spacing 300 (fw: :52).
- No airtime budget, CAD, duty cycle, collisions or half-duplex (DESIGN non-goals).

### 3.4 `RadioState` — `src/radio/state.ts` (implemented; radio-core may add)

Fields: `profile`, `limits {maxContacts, maxGroupChannels, offlineQueueSize}`, `prefs: RadioPrefs` (NodePrefs
subset, defaults from `defaultRadioPrefs(pub)`: name = uppercase hex of pub[0..4], 915 MHz/250 kHz/SF10/CR5,
20 dBm, airtime 1.0, tx delay 0.5, direct 0.2, client repeat off), `battery`, `contacts: ContactEntry[]` (real
contacts only, firmware `contacts[8..]`; `anonContacts` holds the 8 reserved slots `contacts[0..8)`, all-zero type
NONE records from boot, which `contactTable` / `lookupContact` / `searchPeersByHash` scan first), `channels: ChannelEntry[]` (fixed size, empty name = free, 32-byte
secret), `offlineQueue: Uint8Array[]`, `expectedAcks` (8, circular) + `nextAckIdx`, `advertPaths` (16),
`pending {login,status,telemetry,discovery,req}`, `appTargetVer` (0 at boot), `sendScope`, `sendUnscoped`,
`sensors` (the SensorManager settings hook), `signData`, `errFlags`. The radio **identity** lives on the node (`ctx.identity`), the **RTC** on the
node (`ctx.rtc`), packet **stats** in the router (`ctx.mesh.stats`).

Helpers with firmware semantics: `findContact(key, prefixLen)`, `removeContact`, `contactsFull`,
`RadioState.newContact(pub, init)`, `setChannel`, `findChannelIdx`, `addToOfflineQueue` (full → evict oldest
channel message else drop the new frame), `popOfflineQueue`, `addExpectedAck`, `takeExpectedAck` (no in-use check,
like firmware), `putAdvertPath`, `findAdvertPath`, `isChannelMsgFrame`.

### 3.5 Contexts — `src/radio/context.ts`

`RadioCoreContext` (receivers): `state, clock, timers, rtc, prng, profile, codec (live CodecContext), mesh
(MeshSender), world (WorldPort), identity, setIdentity, isConnected, push, queueOffline, transmit, transmitTo,
sharedSecret, airtimeMs, warn, reboot`. `RadioContext` (handlers) adds `conn, command, reply, ok, err, disabled`.

- `reply(frame)` → only the requesting connection; `push(frame)` → every connection (no-op but logged when none).
  Both accept a typed `Frame` (encoded with the live `codec`) or pre-encoded bytes; frames > 176 bytes are dropped
  with a warning (fw: helpers-ArduinoSerialInterface.cpp:25-28).
- `queueOffline(frame)` encodes **at queue time** (V1 vs V3 is picked by the caller from `state.appTargetVer` at that
  moment, like firmware's byte copy), applies the overflow rule, then pushes `MSG_WAITING` if connected
  (fw: companion_radio-MyMesh.cpp:466-472, 584-588). The radio never pushes message frames unprompted.
- `transmit(packet, route)` with `TransmitRoute`: `flood` (scope `'auto' | 'default' | 'none'`, see the type doc —
  mirrors `sendFloodScoped`, fw: companion_radio-MyMesh.cpp:491-525, 1303-1307), `direct`, `zero-hop`.
  `transmitTo(contact, packet)` = direct along a known out-path else flood.
- `airtimeMs(len)`: radio-core implements the LoRa time-on-air formula (Semtech AN1200.13 / RadioLib
  `getTimeOnAir`) for `prefs` sf/bw/cr, preamble 16 symbols, explicit header, CRC on, LDRO when symbol time > 16 ms;
  used for SENT `est_timeout` (fw: companion_radio-MyMesh.cpp:888-896, helpers-BaseChatMesh.cpp:477).

### 3.6 Command dispatch and handler registry (radio-core: `src/radio/dispatcher.ts`, `radio.ts`)

```ts
type Handler<K extends CommandType> = (cmd: CommandOf<K>, ctx: RadioContext) => void | Promise<void>;
type HandlerMap = { readonly [K in CommandType]?: Handler<K> };
// src/radio/handlers/<group>.ts:  export const handlers: HandlerMap = { APP_START: (cmd, ctx) => { … } };
```

The dispatcher imports the four group files, merges them (a command in two maps throws at module load), and
for each frame (strictly sequential across connections):

1. Log `in`; `decodeCommand(bytes, ctx.codec)`. `CodecError` with `errCode` → `ctx.err(errCode)` (malformed →
   UNSUPPORTED_CMD per CODEC-PLAN "Malformed command input"); without errCode → no reply + warning.
2. `profile.commands` given and not containing the type → `ERR UNSUPPORTED_CMD` (no warning — firmware behaviour).
3. No handler → `ERR UNSUPPORTED_CMD` **and** warning `mock: not implemented: <TYPE>` (fw: companion_radio-MyMesh.cpp:2059-2060).
4. Run the handler. Thrown `CodecError` with errCode → ERR(errCode); `StrictModeError` → rethrow; other → warning
   `handler <TYPE> threw: <message>` and no reply.
5. `handleFrame` resolves after the handler settled.

### 3.7 On-air receivers (radio-messaging: `src/radio/receive/**`)

MockRadio overrides the BaseNode hooks and forwards to `receivers` (`RadioReceivers`, merged in
`src/radio/receive/index.ts`):

| Hook (radio.ts, radio-core) | Receiver member (messaging) | Firmware |
|---|---|---|
| `logRxRaw` → LOG_RX_DATA push | — (radio-core) | companion_radio-MyMesh.cpp:291-302 |
| `searchPeersByHash` (anon slots, then contacts; ≤ 24) | — | helpers-BaseChatMesh.cpp:203-220 |
| `searchChannelsByHash` (named slots; ≤ max) | — | helpers-BaseChatMesh.cpp:393-406 |
| `onAdvertRecv` | `advert` | helpers-BaseChatMesh.cpp:122-201; companion_radio-MyMesh.cpp:304-393 |
| `onPeerDataRecv` TXT_MSG / REQ / RESPONSE | `peerData.TXT_MSG` / `.REQ` / `.RESPONSE` | helpers-BaseChatMesh.cpp:222-338; companion_radio-MyMesh.cpp:527-555, 640-688, 690-777 |
| `onPeerPathRecv` | `peerPath` | helpers-BaseChatMesh.cpp:341-370; companion_radio-MyMesh.cpp:779-808, 409-415 |
| `onGroupDataRecv` | `groupData.GRP_TXT` / `.GRP_DATA` | helpers-BaseChatMesh.cpp:410-449; companion_radio-MyMesh.cpp:557-638 |
| `onAckRecv` | `ack` | helpers-BaseChatMesh.cpp:372-383; companion_radio-MyMesh.cpp:417-437 |
| `onAnonDataRecv` / `onTraceRecv` / `onControlDataRecv` / `onRawDataRecv` | `anonData` / `trace` / `control` / `rawData` (M3) | companion_radio-MyMesh.cpp:810-876 |
| `allowPacketForward` = `prefs.clientRepeat`; `getExtraAckTransmitCount` = `prefs.multiAcks` | — | companion_radio-MyMesh.cpp:287-289, 487-489 |

Receivers get `(ctx: RadioCoreContext, inbound, …)` and the resolved `ContactEntry` / `ChannelEntry`. A missing
receiver = firmware base no-op. Key behaviours (messaging): advert `is_new`/auto-add/max-hops/CONTACTS_FULL/
overwrite-oldest + CONTACT_DELETED, NEW_ADVERT (full record) vs ADVERT (pubkey) — note `is_new` is `false` for an
existing contact *and* for a freshly auto-added one (fw: helpers-BaseChatMesh.cpp:156, 200), `true` only for
"not added" discoveries (fw: :161, 170, 178); advert-path table update; raw advert copy kept as `advertPacket` with ROUTE_TYPE_FLOOD;
DM queueing with V3/V1 per `appTargetVer`, `path_len` = packet path_len for flood else 0xFF, text truncated to the
frame; ACK replies; PATH → out-path + PATH_UPDATED + ACK extra; ACK → SEND_CONFIRMED (`ack`, round trip ms).

### 3.8 Command ownership (M2)

Line numbers: CODEC-PLAN.md command table.

| Group file | Owner | Commands |
|---|---|---|
| `handlers/device.ts` | radio-core | APP_START, DEVICE_QUERY, GET_DEVICE_TIME, SET_DEVICE_TIME, GET_BATT_AND_STORAGE, GET_STATS, HAS_CONNECTION, SEND_SELF_ADVERT, SET_ADVERT_NAME, SET_ADVERT_LATLON, SET_RADIO_PARAMS, SET_RADIO_TX_POWER, SET_OTHER_PARAMS, GET_TUNING_PARAMS, SET_TUNING_PARAMS, GET_AUTOADD_CONFIG, SET_AUTOADD_CONFIG, GET_CUSTOM_VARS, SET_CUSTOM_VAR, SET_FLOOD_SCOPE_KEY, GET_DEFAULT_FLOOD_SCOPE, SET_DEFAULT_FLOOD_SCOPE, SET_PATH_HASH_MODE, GET_ALLOWED_REPEAT_FREQ, REBOOT, FACTORY_RESET, SIGN_START, SIGN_DATA, SIGN_FINISH, EXPORT_PRIVATE_KEY, IMPORT_PRIVATE_KEY, SET_DEVICE_PIN |
| `handlers/contacts.ts` | radio-messaging | GET_CONTACTS, GET_CONTACT_BY_KEY, ADD_UPDATE_CONTACT, REMOVE_CONTACT, RESET_PATH, SHARE_CONTACT, EXPORT_CONTACT, IMPORT_CONTACT, GET_ADVERT_PATH |
| `handlers/channels.ts` | radio-messaging | GET_CHANNEL, SET_CHANNEL |
| `handlers/messaging.ts` | radio-messaging | SEND_TXT_MSG, SEND_CHANNEL_TXT_MSG, SYNC_NEXT_MESSAGE |
| (M3 `handlers/remote.ts`) | — | SEND_LOGIN, LOGOUT, SEND_STATUS_REQ, SEND_TELEMETRY_REQ, SEND_BINARY_REQ, SEND_ANON_REQ, SEND_PATH_DISCOVERY_REQ, SEND_TRACE_PATH, SEND_RAW_DATA, SEND_CONTROL_DATA, SEND_CHANNEL_DATA, SEND_RAW_PACKET, RUN_CLI_COMMAND |

Until M3, the commands in the last row hit dispatch rule 3 (ERR UNSUPPORTED_CMD + "not implemented" warning).

### 3.9 Expectations and frame log (radio-core: `src/testing/**`)

`src/testing/frameLog.ts` (append-only log, `'frame'` event, `mark(label?)` "since" markers read by failure
transcripts and the `/vitest` matchers' `since` option, `since(mark?)` for the entries after a mark;
`src/testing/frameRuns.ts` collapses repeated runs in transcripts) and `src/testing/expect.ts` (`matchesPartial(value,
matcher)` per `DeepPartial` rules — Uint8Array byte-wise, plain objects recursive, arrays element-wise with equal
length, else `Object.is`; a predicate function or an asymmetric matcher — anything with `asymmetricMatch`, e.g.
`expect.stringMatching(…)` — allowed at the top level and for any field or element). Claim bookkeeping per radio and family (`commands`;
`frames` shared by `waitForPush`/`waitForFrame`): `since: 'unclaimed'` (default) matches the earliest unclaimed
matching entry, history included, and claims it; `since: 'now'` only considers entries after the call. Timeout
default 5000 ms on `world.timers`; the rejection message lists the entries of that type seen so far (decoded).
These helpers must not import vitest.

---

## 4. Transports

### 4.1 Client interface — `src/transports/types.ts`

`Transport` is structurally meshcore-ts `Ports.Transport`: `send(bytes): Promise<void>`, `onData(cb)` (one
complete frame per call; re-registering replaces), `onStateChange(cb)` (single, replaced), `getState()`;
`TransportState = 'idle' | 'scanning' | 'connecting' | 'connected' | 'error'`. A meshcore-ts `MeshCoreSession`
started on a `'connected'` transport drives its handshake by itself (it checks `getState()` in `start()`).

### 4.2 Radio side

`ClientConnection { id, kind, open, write(frame, fault?, onDropped?), takeReplyFault?(command), close(reason?) }`;
`RadioLink { clock, allocConnectionId(kind), attach(conn), detach(conn, reason?), handleFrame(bytes, conn),
handleDroppedFrame?(bytes, conn) }` — implemented by MockRadio. Every transport (in-process, TCP, M3 WebSocket)
creates a `ClientConnection` per client, calls `attach`, feeds every complete command frame to `handleFrame`
(sequentially per connection; the radio serialises across connections), and turns `write(frame)` into delivery.
Replies go to the requesting connection, pushes to all (DESIGN §11).
`handleFrame` copies the frame into a plain `Uint8Array` before queueing it, whatever subclass the caller passed
(a Node `Buffer`), so decoded commands, `radio.frames` and radio state never hold a `Buffer`.
Connection ids are `${kind}-${n}` per radio (deterministic frame logs).

### 4.3 In-process (`InProcessTransport`, `connectInProcess`)

Starts `'connected'` and attached. `send` → `handleFrame`; resolves after the radio handled the frame and the
frames it wrote (without `delay`) were delivered to `onData`. Delivery: FIFO via `queueMicrotask`, a copy per
frame, never synchronous inside `write`; with `delay` via `link.clock`/timers. `close()` / `faults.disconnect()`:
state `'idle'`, `detach` once. `send` when not connected rejects. `send` takes a plain `Uint8Array` copy of the
frame when called (a `Buffer`'s `slice()` would be a view), so later changes to the client's array are not seen. `reconnect()` (from `'idle'` / `'error'`; throws
when connected): a new `connection` (next `in-process-N`), attached, state `'connected'` notified through
`onStateChange`; same `faults` object and callbacks; `faults.refuse` → `'error'`.

### 4.4 TCP (`listenTcp`, framing)

Radio → client `0x3E len16LE frame`; client → radio `0x3C len16LE frame`, parsed by `RadioSerialDeframer`, a
byte-exact port of `ArduinoSerialInterface::checkRecvFrame` (fw: helpers-ArduinoSerialInterface.cpp:39-73:
resync on '<', zero length ignored, over-long frames truncated to 176). Multiple clients. Per-socket sequential
`handleFrame`; a rejection closes that connection and is kept in `handle.errors`. `encodeRadioSerialFrame` returns
undefined for frames > 176 (fw: :25-28). Oracle: meshcore-ts `Transports.Tcp` + `SerialDeframer` in tests.

### 4.5 Faults

`FaultSettings { dropNext?, dropNextIn?, delay?, splitWrites?, cutNext?, refuse? }` at creation; live `Faults` object
(mutable numbers + `disconnect()`, `reset()`) on each in-process transport, each TCP connection, and each TCP
listener (`refuse`, defaults for new connections, `disconnect()` = all). In-process ignores `splitWrites` and
`cutNext`.
Drops are reported to the radio so its frame log can mark them: a frame `dropNext` drops (synchronously) or a
disconnect discards before delivery (later) calls the `onDropped` callback passed to `write`; a frame `dropNextIn`
drops goes to `link.handleDroppedFrame` instead of `handleFrame`, in the same per-connection sequence.

`cutNext = N` (TCP and WS `'serial'`, one-shot): the next radio→client frame written gets only its first N framed
bytes (`'>'` + len16 + frame), then the socket is ended and the connection detached with reason `'fault: cut'`.
It fires after `dropNext`, a `replyTo` drop (neither uses it up) and any `delay` / `replyTo` delay, behind any frame
still being split-written, and the cut bytes are themselves split by `splitWrites`. The cut frame calls
`onDropped(N)` (its frame log entry lists the connection in `dropped` and `{ conn, bytes: N }` in `cut`); frames
queued behind it are never written and call `onDropped()`. N ≥ the framed length writes the whole frame, which is
then not dropped.

`faults.replyTo(command, { delay } | { drop: true } | { duplicate: true }, where?)` (issue #25) faults the response
frames of one command:
when the radio starts handling a decoded command it calls the optional `ClientConnection.takeReplyFault(command)`,
which removes and returns the first armed fault whose command (aliases resolved) and `where` (`Matcher`, as
`expectCommand`) match — the connection's own first, then its listener's. Until that command is handled, every
response frame (not push) the radio writes to that connection goes out as `write(frame, fault, onDropped)`, and its
frame log entry carries `fault`; a dropped reply's connection is also in `dropped`, like any fault drop. The
transport drops it (without consuming `dropNext`) or adds the `delay` to the connection's own, through the same
ordered delivery queue. One-shot; `reset()` disarms; `replyTo` returns a disarm function. A throwing `where` is a
radio warning, the reply is not faulted, and that fault is disarmed (it warns once).

`fault.frames` (issue #75, optional, a non-empty list of `RESP` names, validated when armed) limits it to response
frames whose type is listed: the radio still takes the fault when the command starts, but passes it to `write` (and
logs `fault`) only for those frames; the others go out as usual. A reply with none of them is not faulted, and the
fault is still used up.

`{ duplicate: true }` (issue #75) is applied by the radio, not the transport: a covered response frame is written and
logged as usual (no `fault`), then written again, plainly (`write(frame, undefined, onDropped)`), to the faulted
connection only, with a second frame log entry for that connection that carries `fault` and is formatted
`(duplicated by fault)`. Each copy is a separate frame on the link, so `dropNext`, `delay`, `splitWrites` and `cutNext`
see two frames. Transports never receive a `duplicate` fault in `write`.

### 4.6 WebSocket (M3)

`radio.listen({ ws })` rejects with `Error('WebSocket transport lands in M3')`. M3 adds `src/transports/ws.ts`
reusing `ClientConnection`/`RadioLink` (one binary message per frame, optional serial framing).

---

## 5. Ownership and working rules

### 5.1 Who owns what

| Implementer | Files (create/edit only these) | Tests |
|---|---|---|
| mesh | `src/mesh/**` | `tests/mesh/**` |
| world | `src/world/**` except `createWorld.ts` (incl. new `src/world/index.ts` barrel) | `tests/world/**` |
| radio-core | `src/radio/radio.ts`, `state.ts`, `profile.ts`, new `dispatcher.ts`, `airtime.ts`, `index.ts` barrel, `handlers/device.ts`; `src/testing/**` | `tests/radio/device*.test.ts`, `tests/radio/radio*.test.ts`, `tests/testing/**` |
| radio-messaging | `src/radio/handlers/{contacts,channels,messaging}.ts`, `src/radio/receive/**` | `tests/radio/{contacts,channels,messaging,adverts,rxlog}*.test.ts` |
| transports | `src/transports/**` (incl. `index.ts` barrel) | `tests/transports/**` |
| integrator (later) | `src/world/createWorld.ts`, `src/index.ts`, `tests/e2e/**` | determinism snapshot, meshcore-ts session e2e |

Type files (`src/*/types.ts`, `src/radio/context.ts`): additive changes only, and list them in your report.
Shared fixture `tests/radio/helpers/context.ts` (`makeTestContext`): add options, don't change existing ones.

### 5.2 Dependency order and how to work in parallel

- mesh: independent (packet + crypto exist).
- world: `BaseNode`/`NodeRtc` glue is done; test the medium with a tiny `BaseNode` subclass that overrides
  `receiveRaw`/records. Full flows need mesh.
- radio-core and radio-messaging: unit-test handlers/receivers **now** with `makeTestContext()` (real
  `RadioState`, recorded replies/pushes/transmits, fake timers/world). Build inbound packets for receiver tests from
  src/packet + src/crypto directly until the mesh builders land. MockRadio end-to-end tests need world + mesh.
- transports: test against a fake `RadioLink` (echo/recorder); oracle-test TCP with meshcore-ts `Transports.Tcp`.
- integrator: after all of the above — `createWorld`, root exports (`src/world/index.ts`, `src/radio/index.ts`,
  `src/transports/index.ts`, `src/mesh/index.ts`), meshcore-ts session handshake + flows over in-process and TCP.

### 5.3 Done criteria (each implementer)

`pnpm exec tsc --noEmit` clean, `pnpm exec biome check --write <your files>`, your tests green, every firmware
behaviour cited `// fw: file:line`, deviations noted in code comments and in your report.

---

## 6. Decisions recorded here

1. Routing is per node (Mesh port), the World is a medium — fidelity for relays, dedup and direct paths for free.
2. RX log precedes parsing and dedup for every copy (verified, §2.3).
3. Mock retransmit backoff is 0; world hop latency models time on air; firmware fixed reply delays are kept.
4. Pushes go to all connections; replies to the requester; commands are processed one at a time globally.
5. Remote companions know every world node's key by default (`knowsAll`), so scenario DMs need no setup.
6. `world.warn` throws in strict mode at the call site; unimplemented-but-real commands warn, unknown codes don't.
7. Timestamps: numbers ≥ 1e9 are absolute unix seconds, otherwise Durations relative to the node RTC.
8. Profile `fw-1.18`: MAX_CONTACTS 350, MAX_GROUP_CHANNELS 40 (typical builds), OFFLINE_QUEUE_SIZE 16 (source default),
   manufacturer `'Mock Radio'`.
9. Post-review additions (M2 fix pass): text frames carry raw `textBytes` alongside decoded `text`; `Mesh.reset()`;
   `world.transmit` returns the transmitted packet; `Expectations.close(reason)` / `closed` and a push-only
   `Expectations.waitForPush`; the in-process transport ignores empty frames and drops frames over 176 bytes
   (BLE behaviour), while TCP keeps serial truncation. Final-review fix: `SEND_TXT_MSG` / `SEND_CHANNEL_TXT_MSG` carry an
   optional raw `textBytes` (set by decode when the bytes do not survive a UTF-8 round trip, like
   `SendLoginCommand.passwordBytes`); the handlers send those bytes unchanged and check MAX_TEXT_LEN on them, as firmware
   memcpy's the frame bytes (MyMesh.cpp:1143-1146, :1185-1192; bcm:452-459, :527-528). `ComposeTextInput.textBytes`
   / `TxtMsgPlain.textBytes` (encode) carry them into the plaintext.
10. Raw name bytes (0.1.2): firmware copies every name as `char` bytes (memcpy / `StrHelper::strncpy`, a plain byte
   cut) and echoes it verbatim, so names carry optional raw bytes beside the decoded string, set only when the bytes
   do not survive a UTF-8 round trip: `nameBytes` on `ContactRecord` (CONTACT / NEW_ADVERT), `AddUpdateContactCommand`,
   `SetChannelCommand`, `ChannelInfoFrame`, `SetAdvertNameCommand`, `SelfInfoFrame`, `FloodScope`, `AdvertData`;
   `commandBytes` on `RunCliCommandCommand`; `replyBytes` on `CliReplyFrame` / `CompanionCliResult`. State keeps them
   as `ContactEntry` / `ChannelEntry` / `AdvertPathEntry.nameBytes` and `RadioPrefs.nodeNameBytes`, used only while
   they still decode to the string field (a plain string assignment wins). Codec encode writes the bytes instead of
   the string, like `textBytes`.
