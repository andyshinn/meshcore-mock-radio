# M3 contracts

Status: binding for the M3 implementers, 2026-11-27; integrated (all owners landed, cites corrected by the profiles owner folded in). Companion to [DESIGN.md](DESIGN.md) (what and why; §5, §8–§12a
are the M3 scope), [IMPLEMENTATION.md](IMPLEMENTATION.md) (conventions: firmware v1.18.0 authority, `// fw: file:line`
cites, NodeNext `.js` imports, no global timers / `Date.now` / `Math.random` outside src/clock/{real,vitest}.ts,
`Uint8Array` not `Buffer`, no runtime oracle imports, ESM-only Vite build) and [M2-CONTRACTS.md](M2-CONTRACTS.md)
(World / BaseNode / Mesh / MockRadio / RadioContext / receivers / transports — all still binding).

The TypeScript files named here **are** the contract; this document explains them and the firmware behaviour behind
them. Where they disagree, fix the code to match this document and say so in your report. M3 scope = DESIGN §15 M3
(RepeaterNode §5, SensorNode, Tier-2 commands, scenario builder + YAML/JSON + schema, CLI `serve`, WebSocket,
`/vitest`) **plus** the `/playwright` fixture and the `fw-1.18` (default) / `fw-1.17` firmware profiles.

Legend: **T** type-only contract (architect-owned, additive changes only, list them in your report), **S** skeleton
(signatures + JSDoc, bodies throw `M3 not implemented: …` via a local `todo()`), **I** implemented by the architect
(owner may refine, not change semantics), **P** placeholder export to fill in.

| File | Kind | Owner |
|---|---|---|
| `src/profiles/types.ts` | T | profiles |
| `src/profiles/index.ts`, `fw-1.18.ts` | I | profiles |
| `src/profiles/fw-1.17.ts` | I (provisional data — verify) | profiles |
| `src/radio/profile.ts` | I (re-export) | profiles |
| `src/radio/state.ts` `clearPendingReqs`, `allocateAnonContact` | I | radio-remote (additive) |
| `src/radio/handlers/remote.ts`, `src/radio/receive/remote.ts` | P (wired) | radio-remote |
| `src/radio/cli.ts` | S | radio-remote |
| `src/world/repeater/types.ts`, `src/world/repeater/cli/types.ts` | T | repeater-core / repeater-cli |
| `src/world/repeater/{state,acl,routing}.ts` | I | repeater-core |
| `src/world/repeater/regions.ts` | S (fields + ctor I) | repeater-core |
| `src/world/repeater/{login,requests,anon,neighbours,text,control,index}.ts` | S | repeater-core |
| `src/world/nodes/repeater.ts` | S (glue I) | repeater-core |
| `src/world/repeater/cli/{index,radioPrefs}.ts` | S | repeater-cli |
| `src/world/nodes/sensor.ts` | S (ctor I) | sensor |
| `src/world/lpp.ts` | S (`LPP` table, types I) | sensor |
| `src/scenario/types.ts` | T | scenario |
| `src/scenario/{builder,loader,runner,index}.ts` | S | scenario |
| `src/scenario/schema.ts` | P (loose schema) | scenario |
| `scripts/gen-schema.ts`, `schema/scenario.schema.json` | I / generated | scenario |
| `src/transports/types.ts` (WS types) | T | serve (additive) |
| `src/transports/ws.ts` | S | serve |
| `src/serve/{index,commands}.ts` | S | serve |
| `src/integrations/vitest.ts`, `playwright.ts` | S | integrations |
| `tests/contracts/m3-contracts.test.ts` | I | architect → integrator |

---

## 1. Public API delta (DESIGN §8)

```ts
const world = createWorld({ seed: 42, profile: 'fw-1.17' });          // 'fw-1.18' default
const radio = world.radio({ name: 'Base' });
const rpt = world.repeater({
  name: 'Hilltop', password: 'hunter2', guestPassword: 'guest',
  acl: [{ node: alice, role: 'admin' }], owner: 'Ops|ops@example.com',
  regions: ['us-west', { name: 'sea', parent: 'us-west' }], defaultRegion: 'us-west',
  prefs: { floodMax: 32 }, neighbours: [{ node: ridge, snr: 7.5, heardAgo: '2m' }],
  fwLevel: 2, rebootDelay: '5s', battMv: 4020, cli: { 'get bootloader.ver': '> 0.9.1' },
});
const temp = world.sensor({ name: 'Temp', telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 21.5 }] });

rpt.on('cli', 'neighbors', () => '-none-');       // override (3 args) — DESIGN §8 form
rpt.onCli('ver', 'v9.9.9 (Build: today)');        // same, fixed reply; null = no reply
rpt.on('cli', (e) => log(e.command, e.reply));    // event (2 args)
rpt.on('login', (e) => …); rpt.cli('clock');      // local console command → reply
rpt.reboot();                                      // offline 5 s, then online + zero-hop advert after 16 s
rpt.state.prefs.guestPassword = '';                // live state, shared by CLI / requests / relay

await world.play((s) => s.dm({ from: alice, text: 'psst' }).wait('2s').reboot(rpt).wait('6s'), { settle: '2s' });
const sw = createWorldFromScenario(await loadScenario('scenarios/busy.yaml'));   // build only
await sw.play();
const handle = await serve({ scenario: 'scenarios/busy.yaml', tcp: 0, ws: 0 });   // CLI `serve`
await radio.listen({ ws: { port: 0, framing: 'serial' } });
```

Root exports: `src/world/index.ts` now re-exports the repeater modules, `SensorNode`, LPP; the radio barrel re-exports
src/profiles (via `src/radio/profile.ts`). The integrator adds `src/scenario/index.ts` and `src/serve/index.ts` to
`src/index.ts` (§8).

---

## 2. Repeater remote admin (DESIGN §5) — repeater-core + repeater-cli

Firmware authority: `simple_repeater-MyMesh.cpp` (abbreviated `rpt:` below), `helpers-CommonCLI.cpp` (`cli:`),
`helpers-ClientACL.*`, `helpers-RegionMap.*`; not in the fetched set (cite as `upstream <path>:<line> @ repeater-v1.18.0`):
`src/helpers/RoutingPolicy.h`, `src/helpers/CommonRadioPrefs.cpp`, `src/helpers/TxtDataHelpers.cpp` (StrHelper),
`examples/simple_repeater/RateLimiter.h`.

### 2.1 Options and precedence (`RepeaterOptions`, src/world/types.ts)

`RepeaterOptions extends NodeOptions, RepeaterIdentityOptions` — M2 fields (`password`, `guestPassword`,
`disableForward`, `floodMax*`) plus `acl`, `owner`, `regions`, `defaultRegion`, `homeRegion`, `prefs`, `neighbours`,
`rebootDelay` (default `'5s'`), `battMv` (4100), `mcuTemperature` (none = NaN), `noiseFloor` (-120), `stats`
(GET_STATUS counter seeds, as `seedStats`), `telemetry` (extra LPP readings), `sensorSettings` (or a `sensors` hook),
`cli` (overrides), and identity overrides `fwVersion`, `buildDate`, `fwLevel`, `loginResponse`, `maxClients`,
`maxNeighbours`, `manufacturer` (default: `repeaterProfile(world.profile)`).

Precedence (implemented in the `RepeaterNode` constructor): firmware defaults (`defaultRepeaterPrefs`) < `prefs` <
dedicated top-level options. `location` seeds `nodeLat/Lon`. `owner` translates `|` → `\n` (cli:577-584).
`password` / `guestPassword` are stored as `fwStrncpy(value, 16)` — the first 15 bytes, like `StrHelper::strncpy`
into `char password[16]` (rpt:898; cli.h:31,39) — so a longer raw ANON_REQ password no longer matches (rpt:101-111).
ACL seeds (`grant`) are persisted entries; `cli` seeds call `onCli`. Neighbour and region seeds call the protected
`seedNeighbours` / `seedRegions` (repeater-core implements; `heardAgo` is relative to the repeater RTC).

### 2.2 State (`RepeaterState`, src/world/repeater/types.ts + state.ts)

```ts
interface RepeaterState {
  readonly profile: ResolvedRepeaterProfile;   // fwVersion, buildDate, fwLevel, role, maxClients, maxNeighbours,
                                               // loopDetectDefault, cliCommandTxtType, loginResponse, manufacturer
  prefs: RepeaterPrefs;                        // NodePrefs, keyed by CLI name in comments (cli.h:24-75)
  readonly acl: ClientAcl;
  neighbours: NeighbourInfo[];                 // fixed MAX_NEIGHBOURS, empty = heardAt 0
  readonly regions: RegionMap;
  battMv: number; mcuTemperature: number | undefined; noiseFloor: number;
  errFlags: number; bootedAt: number; txAirMs: number; rxAirMs: number;
  readonly anonLimiter: RateLimiter;           // (4, 180) rpt:869
  readonly discoverLimiter: RateLimiter;       // (4, 120) rpt:868
  pendingDiscover: { tag: number; until: number };
  telemetry: LppReading[];
  sensors: SensorSettings;                     // SensorManager settings (src/world/sensorSettings.ts)
  regionLoad: { stack; pending } | undefined;
  defaultScopeKey: Uint8Array | undefined;     // cached `default_scope` (rpt.h:97); undefined = null scope
}
function createRepeaterState(init: RepeaterStateInit): RepeaterState;            // I
function defaultRepeaterPrefs(nodeName: string, profile: RepeaterProfile): RepeaterPrefs;   // I, rpt:891-937
function rebootRepeaterState(state: RepeaterState, nowMs: number): void;          // I (calls establishDefaultScope)
function onDefaultRegionChanged(state: RepeaterState, r: RegionEntry | undefined): void;  // rpt:1158-1164
function establishDefaultScope(state: RepeaterState): void;                        // rpt:942, :954-972 (begin)
class RateLimiter { constructor(maximum, secs); allow(nowSecs): boolean; reset(): void }   // I
```

`prefs` is THE prefs map: CLI `get`/`set`, radio-prefs commands, login (passwords), GET_STATUS/telemetry, the relay
(`disableFwd`, `floodMax*`, `loopDetect`) and adverts (`nodeName` → keep `node.name` in sync after `set name`) all read
and write it. The M2 node fields `disableForward`, `floodMax`, `floodMaxUnscoped`, `floodMaxAdvert` are now getters /
setters over `state.prefs` (implemented). Advert timers (`advertInterval`, `floodAdvertInterval`) are stored but not
run (DESIGN §17 Q3: adverts only when told). Reboot (`rebootRepeaterState`): ACL reloads persisted entries (guests and
transient fields dropped), neighbours / limiters / pending discover / region-load / error flags / air time reset,
`bootedAt = now`; prefs, regions persist; the default scope is re-derived from the default region
(`establishDefaultScope`).

Default flood scope (`defaultScopeKey`) is cached like firmware's `TransportKey default_scope`: zeroed then derived
from `getDefaultRegion()` at construction (first boot) and on reboot (rpt:942, :954-972); afterwards only
`onDefaultRegionChanged` changes it — called by `seedRegions` (when `defaultRegion` is set) and CLI `region default
<name>` / `region default <null>` (cli:959-960, :970-971). `undefined` region clears it; a region with no key (a
`$private` region) leaves the old key (RegionMap.cpp:173-188). `region remove` (cli:994-1004) and the `region load`
commit (rpt:1201) do **not** touch it, so floods stay scoped with the removed default region until `reboot()`.
`sendFloodReply` (rpt:419-427) and flood adverts (rpt:1035-1037) read the cached key.

### 2.3 ACL (`ClientAcl`, src/world/repeater/acl.ts — implemented)

```ts
interface ClientInfo { publicKey; permissions; outPathLen; outPath; sharedSecret; lastTimestamp; lastActivity; sensor? }
class ClientAcl {
  readonly clients: ClientInfo[];                       // firmware order
  constructor(maxClients: number, secretFor: (pub: Uint8Array) => Uint8Array);
  getClient(pub, keyLen = 32): ClientInfo | undefined;  // ClientACL.cpp:90-95, prefix match
  putClient(pub, initPerms): ClientInfo;                // :97-119, evicts least-active NON-admin when full
  applyPermissions(pub, keyLen, perms): boolean;        // :121-143, `setperm` backend
  persisted(): ClientInfo[]; reload(): void; recomputeSecrets(): void;
}
aclRoleBits(role: AclRole): number; isAdmin(c): boolean;
```
`RepeaterNode.clients` (M2 field) is now a getter over `state.acl.clients`; `RepeaterClient` = `ClientInfo`.
`RepeaterNode.grant(keyOrNode, role | permissions)` puts a persisted entry (implemented).

### 2.4 Login and anonymous requests (login.ts, anon.ts)

`onAnonDataRecv` → `onAnonData(ctx, inbound, secret, senderPub, data)` (rpt:571-621):

| data[4] | Route required | Handler | Reply |
|---|---|---|---|
| 0 or ≥ `' '` | any | `handleLoginReq` (rpt:90-145) | 13 bytes: `nowUnique`, `RESP_SERVER_LOGIN_OK`, 0, isAdmin, permissions, 4 random, `fwLevel` |
| `ANON_REQ_TYPE.REGIONS` (1) | **direct** | `handleAnonRegionsReq` (rpt:147-163) | tag, RTC, `regions.exportNamesTo(…, REGION_DENY_FLOOD)` |
| `ANON_REQ_TYPE.OWNER` (2) | **direct** | `handleAnonOwnerReq` (rpt:165-182) | tag, RTC, `"<name>\n<owner>"` |
| `ANON_REQ_TYPE.BASIC` (3) | **direct** | `handleAnonClockReq` (rpt:184-209) | tag, RTC, features (`0x80` when forwarding disabled) |
| other / flooded typed | — | — | **no reply** |

Login decision (in order): `node.loginHook` (if set, decides; may answer late, see §2.9); blank password → ACL lookup; admin password → ADMIN;
guest password → GUEST (default guest password is `""` so a blank password from an unknown key logs in as **guest** —
firmware quirk, rpt:100-107); else **no reply** (firmware never sends a failure — clients time out; LOGIN_FAIL is
only produced by the companion for an unrecognised response shape). Replay (`senderTimestamp <= lastTimestamp`) → no
reply. Flood login resets the client out-path. `loginResponse: 'legacy-ok'` (option/profile) sends an `"OK"` body
instead — a test-only shape for the companion's legacy parse branch (companion_radio-MyMesh.cpp:699-703); no tagged
repeater sent it (the `"OK"` memcpy is under `#if 0` in every repeater-v* tag). Typed anon requests are rate-limited by `anonLimiter` (4 / 180 s, RTC seconds).
Reply route: `chooseReplyRoute(isFlood, suppliedPath, clientHasOutPath)` (routing.ts, implemented): `path-return` =
`createPathReturn(…, PAYLOAD_TYPE.RESPONSE, reply)` + `sendFloodReply(…, 300 ms)`; `direct-supplied` /
`direct-out-path` = RESPONSE datagram `sendDirect(…, 300 ms)`; `flood` = RESPONSE `sendFloodReply`.
`sendFloodReply` (rpt:413-432) = `chooseReplyScope(requestScopeKnown, requestWasUnscopedFlood, defaultScopeKnown)`:
request region key / unscoped / default region key — from `recv_pkt_region` as saved when the request was received
(rpt:556-568, before any handler runs), so a remote `region …` command does not change its own reply's scope. Emits `'login'` / `'anonRequest'`.

### 2.5 Requests and the CLI transport (requests.ts, text.ts)

`onPeerDataRecv` REQ → `onRequest` (rpt:672-701): `timestamp > client.lastTimestamp` (replay → drop); handler
`node.requestHandlers.get(data[4])` with `payload = data.subarray(4)`; undefined → no reply; else update
`lastTimestamp` / `lastActivity`, reply `u32 timestamp(tag) + handlerReply` via `sendServerReply` (flood request →
PATH return; direct → datagram along the out-path or `sendFloodReply`; delay 300 ms). A handler may answer late
(`{ reply, delay }` / promise, §2.9).

| REQ_TYPE | Handler | Rule | Reply after the tag |
|---|---|---|---|
| GET_STATUS 0x01 | `handleStatusReq` | any client (guests too) | `encodeRepeaterStats(collectRepeaterStats(ctx))`, 56 B (rpt.h:37-51) |
| KEEP_ALIVE 0x02 | — (absent) | firmware returns 0 | **no reply** (rpt:376) |
| GET_TELEMETRY_DATA 0x03 | `handleTelemetryReq` | `perm_mask = ~payload[1]`; guest → 0 | LPP: voltage ch1, `state.telemetry`, MCU temp |
| GET_ACCESS_LIST 0x05 | `handleAccessListReq` | **admin**; payload[1..2] == 0 | per entry with perms ≠ 0: 6-byte prefix + perms |
| GET_NEIGHBOURS 0x06 | `handleNeighboursReq` | version 0 | `encodeNeighboursReply` (§2.7) |
| GET_OWNER_INFO 0x07 | `handleOwnerInfoReq` | any | `"<fwVersion>\n<name>\n<owner>"` |

`RepeaterStats` / `encodeRepeaterStats` / `decodeRepeaterStats` / `REPEATER_STATS_SIZE = 56` live in requests.ts;
counters come from `ctx.stats` (router `MeshStats`), air time from `state.txAirMs/rxAirMs` (repeater-core keeps them
up to date in `logRx`/`logTx` like MockRadio), uptime from `bootedAt`, tx queue length 0.

`onPeerDataRecv` TXT_MSG → `onTextMessage` (rpt:702-764), admins only, `len > 5`: txt type PLAIN | CLI_DATA |
(CLI_COMMAND when `state.profile.cliCommandTxtType`); `senderTimestamp >= lastTimestamp` (`==` = retry → empty
reply → nothing sent); PLAIN → 4-byte ACK after `REPEATER_TXT_ACK_DELAY_MS` (200); reply text =
`runCli(node, text, { senderTimestamp, client })`; non-empty → TXT_MSG plaintext `nowUnique (+1 if == sender's)`,
`CLI_DATA << 2`, text — direct along the out-path or `sendFloodReply`, after `CLI_REPLY_DELAY_MS` (600).
`onPeerPathRecv` (rpt:766-787): store the out-path, `lastActivity`; return false (no reciprocal path).
`searchPeersByHash` (rpt:623-631): every ACL client with `key[0] == hash` (no cap).

### 2.6 Relay, regions, loop detection (nodes/repeater.ts, regions.ts)

`allowPacketForward` (rpt:434-458) in M3: `disableFwd`; flood hop limits (unchanged); flood with no region →
false, where the region is `regions.findMatch(packet, REGION_DENY_FLOOD)` for TRANSPORT_FLOOD and the wildcard for
FLOOD unless the wildcard denies flood (rpt:556-568); a TRANSPORT_FLOOD with `transport_codes[0] == 0` matches the
wildcard on fw-1.18 (RegionMap.cpp:191) and nothing on fw-1.17 (`RepeaterProfile.transportCodeZeroWildcard`, §6.2 #16); `prefs.loopDetect` ≠ 0 → `isLooped` with the max-counter tables
(rpt:396-411). Every region uses the auto hashtag transport key (`hashtagKey('#name')` / `hashtagKey(name)` when it
starts with `#`, RegionMap.cpp:173-187); `$private` regions are not modelled (no key store) and never match.
`RegionMap` keeps `wildcard`, `regions`, `nextId`, `homeId`, `defaultId` (implemented fields); methods are
repeater-core's (`putRegion`, `findMatch(packet, mask, codeZeroWildcard = true)`, `findByName`, `findByNamePrefix`, `findById`, home/default get/set,
`removeRegion`, `transportKeyFor`, `exportNamesTo`, `exportTo`). Default flood scope = the cached
`state.defaultScopeKey` (§2.2), initially `defaultRegion`'s key.

### 2.7 Neighbours and discovery (neighbours.ts, control.ts)

`onAdvertRecv` (rpt:650-661): zero-hop, not a Share (`transport_codes == {0,0}`), app data type REPEATER →
`putNeighbour(state, pub, advertTimestamp, rx.snr, rtc.now())` (rpt:63-88: same key else oldest `heardAt`;
`snrX4 = (int8)(snr*4)`). `encodeNeighboursReply` (rpt:276-371): request `{version payload[1], count [2],
offset u16 [3..4], orderBy [5] (0 newest, 1 oldest, 2 strongest, 3 weakest), prefixLen [6] (clamp 32)}`; reply `u16
total`, `u16 returned`, entries `prefix + u32 secs-ago + i8 snrX4` within a 130-byte buffer. `formatNeighborsReply`
(rpt:1092-1134): newest first, `"%08X-hex:%secs:%snrX4"` joined by `\n` while < 134 chars, or `"-none-"`.
`removeNeighbours(prefix)` (rpt:1136-1145). Discovery (rpt:789-862): NODE_DISCOVER_REQ → zero-hop RESP (forwarding
on, limiter, not hidden = advert intervals not both 0, filter bit, `discoveryModTimestamp >= since`); RESP matching
`pendingDiscover` → `putNeighbour`; `sendNodeDiscoverReq` for CLI `discover.neighbors`.

### 2.8 CLI (src/world/repeater/cli/**) — repeater-cli

```ts
interface CliCommand {
  readonly name: string;                                  // canonical, unique ('neighbors', 'clock sync', 'get', …)
  match(command: string, ctx: CliContext): boolean;       // firmware memcmp/strcmp semantics
  run(command: string, ctx: CliContext): string | undefined;   // undefined / '' = no reply
  readonly flags?: CliFlags;  // noReply, rebootRequired, destructive, serialOnly, notImplemented
  readonly fw?: string;
}
interface CliContext { node; state; repeater: RepeaterContext; senderTimestamp; client; clock; rtc;
  warn(m, d?); reboot(opts?: { clockReset?: boolean }); notImplemented(command): string }
type CliOverride = (args: string, ctx: CliOverrideContext) => ReplyResult<string>;  // ctx.command, ctx.runDefault()
type ReplyResult<T> = T | { reply: T | null | undefined; delay?: Duration } | null | undefined | PromiseLike<…>;
function runCli(node: RepeaterNode, text: string, inv: CliInvocation): string | undefined;   // console: no delay
function runCliResult(node, text, inv): CliResult | Promise<CliResult>;   // { command, reply, delayMs }
const CLI_COMMANDS: readonly CliCommand[];  function notImplementedCommands(): readonly string[];
function handleRadioPrefsCommand(command: string, prefs: RadioPrefsTarget, senderTimestamp: number): string | undefined;
```

`runCli` order: region-load mode (rpt:1199-1230) → strip leading spaces → `XX|` prefix reflected (rpt:1233-1240) →
**overrides** (`node.cliHandlers`, longest key K with `cmd === K || cmd.startsWith(K + ' ')`, `args` = rest trimmed)
→ `setperm` / `get acl` (serial only) / `discover.neighbors` (rpt:1242-1283) → `handleRadioPrefsCommand` (upstream
CommonRadioPrefs.cpp:30-232) → the CommonCLI chain (cli:183-484) in firmware order, keeping its prefix quirks →
`"Unknown command"` (cli:482). `get`/`set` sub-keys: cli:486-700 / :701-887 (`"??: <key>"`, `"unknown config: …"`).
Reply strings are copied from firmware verbatim (`"OK - clock set: %02d:%02d - %d/%d/%d UTC"`,
`"ERR: clock cannot go backwards"`, `"(ERR: clock cannot go backwards)"` for `time`, `"Error: interval range is
3-168 hours"`, …). Serial-only commands (`get acl`, `erase`, `get prv.key`, `log`, `stats-*`, `set freq`) only match
when `senderTimestamp === 0` (`rpt.cli()` / scenario console); remotely they fall through like firmware.

Required implemented commands (CoreSense panels): `clock`, `clock sync`, `time`, `ver`, `board`, `power`, `neighbors`,
`neighbor.remove`, `advert`, `advert.zerohop`, `reboot` (noReply), `clkreboot`, `password`, `clear stats`,
`setperm`, `discover.neighbors`, `tempradio`, all `get`/`set` keys of cli:486-887 that do not need hardware (`name`,
`lat`, `lon`, `repeat`, `guest.password`, `allow.read.only`, `advert.interval`, `flood.advert.interval`,
`flood.max*`, `owner.info`, `loop.detect`, `public.key`, `role`, `bridge.type` → `> none`, `prv.key`, `freq`,
`adc.multiplier` → `Error: unsupported`, `pwrmgt.*`, `bootloader.ver`), the radio-prefs commands, `sensor get/set/
list`, `region` (+ `put`, `remove`, `allowf`, `denyf`, `get`, `home`, `default`, `list`, `save`), `powersaving*`,
`log start/stop/erase`, `stats-*` (serial; StatsFormatHelper JSON). Everything else real (`start ota`, `erase`,
`poweroff`, `shutdown`, `gps*`, `region load`, `region def`) may be `notImplemented` → `"mock: not implemented:
<cmd>"` + warning. `set prv.key` + `reboot` must change the identity (`node.setIdentity` via repeater-core).

### 2.9 Override API (decision)

`RepeaterNode extends EventEmitter`, so `on` is overloaded (implemented):

```ts
rpt.on('cli', (e: RepeaterCliEvent) => …)                 // 2 args: subscribe to the 'cli' event
rpt.on('cli', 'neighbors', fn | 'fixed reply' | null)     // 3 args: install an override (DESIGN §8)
rpt.onCli(key, fn | string | null | { reply, delay }): Unsubscribe   // explicit form; same map
rpt.cliHandlers: Map<string, CliOverride>                  // the store (M2 field, value type widened)
```
An override returning `undefined` (or `null` reply) sends **no reply** (timeout testing). `ctx.runDefault()` wraps
the built-in. `requestHandlers` (pre-populated from `DEFAULT_REQUEST_HANDLERS`) and `loginHook` are the equivalent
hooks for binary requests and logins.

**Late replies (issue #2, deferred.ts).** Firmware has no such knob; the mock adds one so a client can be tested
against a reply that lands after its request timed out and a newer one is pending. A CLI override may answer
`{ reply, delay }` or a promise of a reply; a request handler `{ reply: bytes, delay }` or a promise
(`RepeaterRequestHandler` returns `ReplyResult<Uint8Array>`; the built-in handlers are `RepeaterRequestHandlerSync`
so `{ reply: handleStatusReq(req, node), delay: '45s' }` type-checks); `loginHook` `{ permissions, delay }` or a
promise. `delay` is a non-negative Duration **on top of** the firmware delay (CLI_REPLY_DELAY 600 ms,
SERVER_RESPONSE_DELAY 300 ms). Rules:
- the decision takes effect when it is made (at once, or when the promise settles): the command runs, ACL /
  `lastTimestamp` (never moved backwards by a late-settling handler) / `lastActivity` update, and the `cli` /
  `request` / `login` event fires with `delayMs`; only the transmission waits;
- the reply packet is built when due: fresh RTC timestamp, the client's out-path as it is then;
- waiting runs on `world.timers` (the world clock: virtual, real and Vitest fake timers alike), tracked per node in
  `DeferredReplies` (`ctx.deferred`, `rpt.pendingReplies`);
- `reboot()` drops pending late replies (RAM, like the queue `mesh.reset()` clears); `world.stop()` cancels them with
  every world timer; a promise settling after either is ignored; a node offline when its reply is due does not
  transmit (the world rule for every scheduled send);
- a rejected promise → warning + no reply (`loginHook`: a failed login); a malformed answer → `TypeError`;
- the console (`rpt.cli()`) ignores `delay` and throws for an async override; `rpt.cliAsync()` awaits it.
The companion's matching of late responses is firmware's (cmp:690-776): CLI replies are contact messages (no
matching, the client must match them); telemetry / binary / anon responses are matched by tag, so a late one is an
unmatched BINARY_RESPONSE; status and login responses are matched by key prefix only (cmp:694, :724-727), so a late
one IS delivered as the newer request's STATUS_RESPONSE / LOGIN_SUCCESS (tests/radio/late-replies.test.ts).

### 2.10 Reboot, events, context

`RepeaterNode.reboot({ delay?, clockReset? })` (repeater-core): emit `'reboot'`, `offline()` now (queued replies are
dropped by the world), `rebootRepeaterState` + `mesh.reset()` + `rtc.resetUnique()` (fw: MeshCore.h:99-101), `online()` after `delay ?? rebootDelayMs`, then
`advert({ flood: false, delay: 16 s })` (simple_repeater-main.cpp:119). `rpt.cli(text, { senderTimestamp = 0 })`
runs a line locally. `node.context: RepeaterContext` (§types) is built once: `sendFloodReply`, `sendDirect`,
`sendZeroHop`, `sharedSecret`, `warn`, `prng`, `rtc`, `stats`. Events: `relay`, `login`, `request`, `anonRequest`,
`cli`, `reboot` (+ base). Repeater-core also overrides `getExtraAckTransmitCount` → `prefs.multiAcks` and sets the own
flood path-hash size from `prefs.pathHashMode + 1` (fw: rpt:1037).

---

## 3. SensorNode and CayenneLPP — sensor

`world.sensor(opts: SensorOptions): SensorNode` (implemented factory). Firmware: `simple_sensor-SensorMesh.cpp`
(`snr:`). Constructor (implemented): profile section (`sensorProfile(world.profile)` + overrides), `password`
(default "password"), `battMv` (4100), `mcuTemperature`, `acl: ClientAcl` with seeds. To implement (cited in the
class doc): `searchPeersByHash` (snr:567-575), `onAnonDataRecv` login only (snr:538-565, `handleLoginReq` :367-414 —
no guest password; blank → ACL; `putClient(pub, PERM_RECV_ALERTS_HI | LO)` then `|= ADMIN`; `fwLevel` 1; flood →
PATH return, direct → RESPONSE via `sendFloodReply`), REQ (snr:604-641 → `handleRequest` :143-253: req type =
`data[4]`, payload from `data[5]`): GET_TELEMETRY_DATA (anyone, `perm_mask = ~payload[0]`), GET_AVG_MIN_MAX
(≥ read-only, `series` option, reply `tag, now, {ch, type, min, max, avg}*`), GET_ACCESS_LIST (admin), SUBSCRIBE /
UNSUBSCRIBE (≥ read-only; store in `ClientInfo.sensor`; no alert pushes in M3), `onPeerPathRecv` (:745-768),
`telemetry(permMask)` (voltage on `TELEM_CHANNEL_SELF`, readings / `telemetry` option, MCU temp). Admin CLI on a
sensor runs the repeater's `executeCli` (overrides via `onCli`, the deprecated `cliHandler`, then `setperm`, serial
`get acl`, `io` and the shared CommonCLI table over the sensor's NodePrefs in `SensorNode.state`; issue #23); the
`region …` commands and `reboot` / `clkreboot` reply `mock: not implemented: <cmd>` (+ warning). `SensorNode.advert(opts)` overrides the base: a flood
advert with `defaultRegion` set is a TRANSPORT_FLOOD with codes `[calcTransportCode(regionKey(defaultRegion), …), 0]`
(`sendFloodScoped(default_scope, …)`, snr:941-952, :909-918); no default region → plain FLOOD; `flood: false` →
zero-hop. Flood replies use `sendFloodReply` / `chooseReplyScope` (snr:920-939). Both are unscoped when
`SensorProfile.scopedFloodReplies === false` (fw-1.17, §6.2 #17). The sensor's default scope is read live from
`defaultRegion` (it has no `region` CLI, so that property is its `default_scope`). `SENSOR_PERM = { RECV_ALERTS_LO: 0x40, RECV_ALERTS_HI:
0x80 }` (snr.h:33-34).

fw-1.19 (default profile; `SensorProfile` switches, fw-1.18 / fw-1.17 keep the text above): `guestPassword` /
`roPassword` shared logins, the keep-admins ACL, GET_TELEMETRY_DATA filtered by role, GPS movement deltas, the
UTF-8 / reply-echo text guards, the 163-byte CLI reply buffer and a strict `io` command. Subscriptions are now pushed
(60 s read loop, all profiles with SUBSCRIBE); alerts are still not modelled.

`src/world/lpp.ts`:
```ts
const LPP = { DIGITAL_INPUT: 0, …, VOLTAGE: 116, …, GPS: 136, SWITCH: 142, POLYLINE: 240 } as const;  // I
const TELEM_CHANNEL_SELF = 1;
type LppValue = number | readonly [number, number, number] | LppGps;
interface LppReading { channel: number; type: LppTypeName | number; value: LppValue }
interface LppEntry { channel; type; typeName; value; raw }
function lppDataSize(type), lppMultiplier(type), lppIsSigned(type);          // LPPDataHelpers.h:68-123
class LppBuilder { constructor(maxSize = MAX_PACKET_PAYLOAD - 4); add(ch, type, v): this; addAll(rs): this;
  addVoltage; addTemperature; addRelativeHumidity; addBarometricPressure; addGps; get size; reset(); toBytes() }
function decodeLpp(bytes: Uint8Array): LppEntry[];                            // LPPReader semantics
```
Encoding: big-endian, `trunc(Math.fround(value) * multiplier)` in float32 (emulate the C++), two's complement for
signed types, GPS = 3×3 bytes (lat/lon ×10000, alt ×100). An add that would overflow is ignored.
**Order of work**: land `add`/`addVoltage`/`addTemperature`/`toBytes`/`decodeLpp` first — repeater-core (telemetry)
and radio-remote (self telemetry) depend on them.

---

## 4. Scenarios — scenario

### 4.1 Step model (src/scenario/types.ts)

One key per step object. Node references are ids (`'radio'` = the radio id). Semantics (runner):

| Step | File form | Effect |
|---|---|---|
| `channelPost` | `{ from, channel, text, sentAt?, senderName? }` | `CompanionNode.channelPost(channel, text, …)` (non-companion → error) |
| `dm` | `{ from, to?, text, sentAt?, attempt?, route? }` | `CompanionNode.dm(to ?? defaultTarget, text, …)` |
| `advert` | `{ from, flood?, timestamp? }` | `node.advert({ flood, timestamp })` (any node) |
| `wait` | `Duration` | `drive: 'advance'` → `clock.advance(d)`; `'sleep'` → `timers.sleep(d)` |
| `offline` | `id \| { node, for? }` | `node.offline()`; with `for`, `online()` on the world timers (not awaited) |
| `online` | `id` | `node.online()` |
| `link` | `[a, b, spec?]` | `world.link(a, b, { snr: 10, rssi: -70, …spec })` |
| `unlink` | `[a, b]` | `world.unlink(a, b)` |
| `reboot` | `id \| { node, delay? }` | `RepeaterNode.reboot({ delay })` (other kinds → error) |
| `cli` | `{ node, command, reply: string \| null, delay? }` | `RepeaterNode.onCli(command, delay ? { reply, delay } : reply)` |
| `log` | `string` | no world effect; reported via `onStep` (serve prints it) |
| `do` (builder only) | `fn(world)` | awaited |

`TimeSpec` = M2 timestamp convention (≥ 1e9 absolute unix seconds, else a Duration relative to the node RTC). Steps
run strictly in order; non-`wait` steps take zero time; a step that throws rejects `run.done`.

### 4.2 Builder (builder.ts)

`createScenarioBuilder(): ScenarioBuilder` — methods `channelPost`, `dm`, `advert`, `wait`, `offline`, `online`,
`link`, `unlink`, `reboot`, `cli` (string/null/`{ reply, delay }` → `cli` step; function → `FnStep` calling `onCli`),
`log`, `do`, and
`steps`. Arguments accept `NodeRef`; ids are stored. `buildScenario(script)` = run the script on a fresh builder.
`ScenarioScript = (s) => unknown` (return ignored).

### 4.3 Files, schema, validation (loader.ts, schema.ts, scripts/gen-schema.ts)

`ScenarioFile` = `{ $schema?, name?, description?, seed?, profile?, clock?: 'virtual'|'real', hopLatency?, strict?,
radio?: ScenarioRadio, nodes?: ScenarioNode[], links?: ScenarioLink[], steps?: ScenarioStep[] }`;
`ScenarioNode` = companion | repeater | sensor (`type` discriminator, JSON-able subsets of the node options; repeater
`cli: Record<key, string|null|{ reply, delay? }>`); `ScenarioLink = [a, b] | [a, b, LinkSpec]` (snr/rssi optional, 10 / -70).

- `parseScenario(text, { filename? }): ScenarioFile` — `yaml` parses YAML and JSON; syntax error → one issue with
  line:col; then `validateScenario`; throws `ScenarioValidationError` (`issues`, `source`).
- `loadScenario(path | URL): Promise<ScenarioFile>` — reads the file then `parseScenario`. (Decision 11: separate
  path / text functions instead of one guessing `loadScenario(path|text)`.)
- `validateScenario(value): ValidationIssue[]` — built-in, no dependency: types, required, enums, one key per step,
  no unknown keys (`additionalProperties: false` everywhere), unique ids, referenced ids exist, `cli`/`reboot` targets
  are repeaters, `channelPost`/`dm` senders are companions. `ValidationIssue = { path (JSON pointer), message,
  stepIndex? }`.
- `SCENARIO_SCHEMA` (schema.ts) is the single source: a draft-07 `const` object with `properties` = every
  `ScenarioFile` key, `definitions.step.oneOf[*]` (one object per step kind, `required: ['<kind>']`,
  `additionalProperties: false`), `definitions.node.oneOf[*]` (per `type`). `pnpm schema` (scripts/gen-schema.ts,
  implemented) writes `schema/scenario.schema.json`; `pnpm build` regenerates it; `tsx scripts/gen-schema.ts
  --check` and tests/contracts fail when stale. Scenario tests must add: a type-level test (`expectTypeOf`) that the
  schema's top-level property names, step kinds and per-node property names equal the TS types; an ajv (devDep, tests
  only) cross-check that every `examples/scenarios/*.yaml` validates and that ajv and `validateScenario` agree on a
  set of invalid documents.

### 4.4 Running: `world.play`, `runScenario`, `createWorldFromScenario`

```ts
runScenario(world: World, input: ScenarioInput, opts?: RunOptions): ScenarioRun;     // the engine
playScenario(world, input, opts?: PlayOptions): Promise<ScenarioResult>;             // = runScenario(…).done
World.play(script: ScenarioInput, opts?: PlayOptions): Promise<ScenarioResult>;      // body: playScenario(this, …)
createWorldFromScenario(file, opts?: CreateFromScenarioOptions): ScenarioWorld;      // world + radio + nodes + links
ScenarioWorld.play(opts?) / .run(opts?)   // runScenario(world, file.steps, { defaultTarget: radio.id, ...opts })
compileScenario(input: ScenarioInput): RunnableStep[];
```
`ScenarioInput` = builder script | builder | `ScenarioFile` (its steps) | step list. `RunOptions`: `drive`
(default `'advance'` for virtual / vitest clocks, `'sleep'` for real), `settle` (pass time after the last step,
default 0), `loop`, `signal`, `defaultTarget` (default: first radio), `onStep`. `PlayOptions` = without `loop`.
A `loop` must pass time every iteration, decided from the steps (never from clock readings): `settle > 0` or a `wait`
step > 0, else `runScenario` throws a `RangeError` synchronously (`loopPassesTime`); builder `do` steps count as
possibly passing time and are checked after each iteration.
`createWorldFromScenario` builds `createWorld({ seed, clock, profile, strict, hopLatency })` (options override the
file; file `clock` default `'virtual'`), the radio (id default `'radio'`, channels, prefs, location, rtc,
customVars), nodes in order (companion `autoReply: { text }` → function), links in order, `knows` (`'all'` = every
node), start-offline nodes, repeater CLI overrides. It does not run steps. The scenario owner replaces the
`World.play` body (rejecting stub today) and updates tests/world/medium.test.ts's stub assertion.

---

## 5. Radio Tier-2 remote commands — radio-remote

Firmware: companion_radio-MyMesh.cpp (`cmp:`), helpers-BaseChatMesh.cpp (`bcm:`). Already wired: `handlers/remote.ts`
is merged into `HANDLERS` (dispatcher.ts) and `receive/remote.ts` into `receivers` (receive/index.ts; `peerData.
RESPONSE` is also reached from PATH extras via `setContactResponseReceiver`).

### 5.1 Handlers (`handlers/remote.ts`)

| Command | Firmware | Behaviour |
|---|---|---|
| SEND_LOGIN | cmp:1577-1597, bcm:603-636 | contact by full key (anon slots included) else ERR NOT_FOUND; plaintext `nowUnique u32` + password ≤ 15 **bytes**, copied raw (`SendLoginCommand.passwordBytes` — set by decode,
cut at the first NUL, only when the bytes do not survive a UTF-8 round trip; encode prefers it; bcm:611-617,
cmp:1581) (room: + `sync_since`); `createAnonDatagram`; flood (scope auto) when out-path unknown else direct; `clearPendingReqs()`; `pending.login = u32LE(pub[0..4])`; SENT {flood, tag = pending.login, est_timeout} |
| SEND_ANON_REQ | cmp:1599-1628, bcm:638-661 | unknown key → `state.allocateAnonContact(pub, rtc)` (outPathLen 0 = zero-hop direct); tag = `nowUnique`; `pending.req = tag` |
| SEND_STATUS_REQ | cmp:1630-1649, bcm:690-715 | 13-byte REQ (tag, GET_STATUS, 4 × 0, 4 random); `pending.status = u32LE(pub[0..4])` (legacy prefix matching); SENT tag = the REQ tag |
| SEND_PATH_DISCOVERY_REQ | cmp:1651-1678 | REQ `[0x03, ~TELEM_PERM.BASE, 0,0,0, rand4]` forced flood; `pending.discovery = tag` (PATH_DISCOVERY_RESPONSE already handled in receive/path.ts) |
| SEND_TELEMETRY_REQ | cmp:1680-1719 | remote: REQ GET_TELEMETRY_DATA, `pending.telemetry = tag`; self (no key): TELEMETRY_RESPONSE push now with the radio's LPP (voltage `state.battery.mv`, no MCU temp) |
| SEND_BINARY_REQ | cmp:1720-1740, bcm:663-688 | data > MAX_PACKET_PAYLOAD-16 → ERR TABLE_FULL; `pending.req = tag` |
| LOGOUT | cmp:1748-1752 | `state.stopConnection(pub)`; OK |
| SEND_TRACE_PATH | cmp:1813-1838 | path-size checks → ERR ILLEGAL_ARG; `createTrace`; `sendDirect`; SENT {0, tag, direct timeout} |
| SEND_RAW_DATA, SEND_CONTROL_DATA, SEND_CHANNEL_DATA, SEND_RAW_PACKET | cmp:1557-1576, :2015-2044, :1198-1240, :2045-2057 | as firmware |
| RUN_CLI_COMMAND | cmp:1118-1131 | `runCompanionCli` (src/radio/cli.ts); not handled → reply + "Unknown command"; CLI_REPLY frame |

`ctx.err(ERR_CODE.TABLE_FULL)` when a builder returns undefined (MSG_SEND_FAILED). Firmware never sends KEEP_ALIVE
(`checkConnections()` is commented out, cmp:2411): no keep-alive traffic.

### 5.2 State additions (src/radio/state.ts, implemented)

`clearPendingReqs()` (cmp.h:192-194) and `allocateAnonContact(publicKey, rtcSecs): ContactEntry | undefined` (bcm:75-86,
882-890: overwrite the reserved slot of type NONE with the oldest `lastmod`, the free all-zero slots first; none of
type NONE → undefined, and SEND_ANON_REQ answers ERR TABLE_FULL, cmp:1626-1627). `pending`, `connections`
(`startConnection` / `stopConnection` / `hasConnectionTo`) exist from M2. radio-remote may add helpers (additive).

### 5.3 Receivers (`receive/remote.ts`)

- `peerData.RESPONSE` = `onContactResponse` (cmp:690-777) in firmware order: pending login by 4-byte key prefix
  (legacy "OK" → LOGIN_SUCCESS short form; `RESP_SERVER_LOGIN_OK` → keep-alive `data[5]*16` s → `startConnection`,
  LOGIN_SUCCESS {permissions = data[6] (is-admin), prefix, serverTimestamp = tag, aclPermissions = data[7], fwVerLevel
  = data[12]}; other → LOGIN_FAIL); status by prefix (len > 4) → STATUS_RESPONSE; `tag == pending.telemetry` →
  TELEMETRY_RESPONSE; `tag == pending.req` → BINARY_RESPONSE; else (`companionFeatures(profile).
  unhandledResponsePush`) BINARY_RESPONSE with the whole data. Then bcm:333-337: flood + known out-path →
  `handleReturnPathRetry` (receive/shared.ts).
- `peerData.REQ` = bcm:311-330 + `onContactRequest` (cmp:639-688): telemetry permissions from `prefs.telemetryModes`
  and contact flags, `perm_mask = ~data[1]`; reply by PATH return (flood) or datagram after 300 ms.
- `trace` → TRACE_DATA (cmp:855-881) when connected (no pending-tag check). `control` → CONTROL_DATA, `rawData` →
  RAW_DATA (cmp:810-853), connected only.
- `src/radio/receive/txtMsg.ts` CLI branches (owned by radio-remote in M3): CLI_COMMAND with REMOTE_CLI flag →
  `runCompanionCli` + CLI_DATA reply datagram (bcm:262-289); `cliCommandTxtType` false (fw-1.17) → type 3 ignored;
  `cliDataPathReturn` (fw-1.17) → reciprocal PATH return on a flooded CLI_DATA.

---

## 6. Firmware profiles — profiles

### 6.1 Types and data

```ts
interface RadioProfile { /* M2 fields */ pathHashModes?; features?: Partial<CompanionFeatures>;
  repeater?: RepeaterProfile; sensor?: SensorProfile }
interface CompanionFeatures { cliCommandTxtType; cliDataPathReturn; unhandledResponsePush; maxSearchResults;
  channelSearchSkipsEmpty }
companionFeatures(p), repeaterProfile(p), sensorProfile(p), pathHashModes(p), resolveProfile(name | p)
withoutCommands(name | p, types) // copy without `types` (base: p.commands ?? FW_1_18_COMMANDS; id 'fw-1.18-GET_STATS')
RADIO_PROFILES = { 'fw-1.18': FW_1_18_PROFILE, 'fw-1.17': FW_1_17_PROFILE }; DEFAULT_RADIO_PROFILE = FW_1_18_PROFILE
```
`RadioProfile` moved to src/profiles/types.ts (src/radio/types.ts re-exports it; src/radio/profile.ts re-exports
src/profiles/index.ts — same bindings).

### 6.2 Confirmed differences (`git diff companion-v1.17.1 companion-v1.18.0` + `repeater-v1.17.1..repeater-v1.18.0`)

| # | Difference (1.17.1 → 1.18.0) | Where | Modelled by |
|---|---|---|---|
| 1 | FIRMWARE_VER_CODE 13 → 14, "v1.17.1" → "v1.18.0", build date "14 Aug 2026" → "15 Oct 2026" | MyMesh.h:8-16 | profile data (done) |
| 2 | CMD_RUN_CLI_COMMAND (66) + RESP_CODE_CLI_REPLY (29) added | MyMesh.cpp:68, :104, :1118-1131 | `commands` (done) |
| 3 | SEND_TXT_MSG accepts TXT_TYPE_CLI_COMMAND; `sendCommandData` takes the txt type | MyMesh.cpp:1132-1177; bcm.h `sendCommandData` | `cliCommandTxtType` — profiles gates `handlers/messaging.ts` |
| 4 | Inbound CLI_COMMAND → `onCLICommandRecv` (remote CLI, REMOTE_CLI flag); 1.17 ignores type 3 | bcm:262-289 | radio-remote (txtMsg.ts) |
| 5 | Inbound flooded CLI_DATA sent a reciprocal PATH (no extra) in 1.17; removed in 1.18 | upstream 1.17.1 bcm:256-263 | `cliDataPathReturn` — radio-remote |
| 6 | Unhandled RESPONSE pushed as BINARY_RESPONSE (1.18); dropped (1.17) | MyMesh.cpp:761-775 | `unhandledResponsePush` — radio-remote |
| 7 | MAX_SEARCH_RESULTS 8 → 24 | bcm.h:12 | `maxSearchResults` — profiles gates `radio.ts searchPeersByHash` |
| 8 | `searchChannelsByHash` skips unnamed slots (1.18) | bcm:396-401 | `channelSearchSkipsEmpty` — profiles gates `radio.ts searchChannelsByHash` |
| 9 | SEND_RAW_DATA `path_len` is path-hash encoded (1.18) | MyMesh.cpp:1557-1576 | codec `fwVerCode` (done in M2) |
| 10 | tx / direct-tx delay factors configurable (were 0.5 / 0.2 constants) | MyMesh.cpp:276-285 | n/a (mock retransmit delay 0) |
| 11 | `routeDirectRecvAcks` multi-ack delay order; direct relay delay computed earlier | Mesh.cpp:87-110, :380-393 | n/a (delays 0) |
| 12 | `getInterferenceThreshold` / `getCADEnabled` from prefs | MyMesh.cpp:264-270 | n/a (no RF) |
| 13 | Repeater: CLI_COMMAND accepted as CLI text type (1.18) | rpt:707 (same line in both tags) | `RepeaterProfile.cliCommandTxtType` — repeater-core |
| 14 | Repeater: MAX_CLIENTS 20 → 32; loop_detect default off → MINIMAL; hidden node not discoverable | ClientACL.h; rpt:911; rpt:793 | profile data (done) + repeater-core (`discoverWhenHidden` read in control.ts) |
| 15 | Repeater radio CLI moved to CommonRadioPrefs (strings mostly equal; FEM commands differ) | upstream CommonCLI.cpp diff | not modelled for 1.17 (gap) |
| 16 | `RegionMap::findMatch` returns the wildcard for `transport_codes[0] == 0` (1.18); 1.17 matches no region (code 0 is reserved by `calcTransportCode`), so a code-0 TRANSPORT_FLOOD is not forwarded (rpt:440-443) | RegionMap.cpp:191; upstream 1.17.1 TransportKeyStore.cpp:12-16 | `RepeaterProfile.transportCodeZeroWildcard` — `RepeaterNode.regionOf` → `RegionMap.findMatch(…, codeZeroWildcard)` |
| 17 | Sensor flood replies scoped via `sendFloodReply` / `chooseReplyScope` and the flood self advert via `sendFloodScoped(default_scope)` (1.18); 1.17 uses plain unscoped `sendFlood` and never reads `default_scope` | sensor:555-563, :625-636, :658, :688, :920-939, :945; upstream 1.17.1 SensorMesh.cpp:475, :478, :544, :551, :574, :604, :827 | `SensorProfile.scopedFloodReplies` — `SensorNode.sendFloodReply` + `SensorNode.advert` |
| 18 | CommonCLI `power` command added (1.18); 1.17 answers "Unknown command". (`gps diag` is new too, GPS builds only.) | CommonCLI.cpp:287-299; upstream 1.17.1 CommonCLI.cpp:272-276, :444 | `RepeaterProfile.powerCommand` — repeater CLI table |

Path-hash modes are 0..2 in both (MyMesh.cpp:1504-1510; 1.17.1:1459-1466). FIRMWARE_VER_LEVEL repeater 2 / sensor 1
in both. Login response shape is `RESP_SERVER_LOGIN_OK` in both (`'legacy-ok'` exists for older clients' tests).

---

## 7. Transports, serve, integrations

### 7.1 WebSocket (src/transports/ws.ts) — serve

```ts
type WsFraming = 'frame' | 'serial';
interface WsListenOptions { port: number; host?: string; path?: string; framing?: WsFraming; faults?: FaultSettings;
  maxBufferedBytes?: number }
interface WsServerHandle { kind: 'ws'; host; port; url; framing; faults; connections: WsConnectionInfo[]; errors; close() }
function listenWs(link: RadioLink, opts: WsListenOptions): Promise<WsServerHandle>;
function connectWsClient(url: string, opts?: { framing?; timeoutMs? }): Promise<Transport>;   // test helper
ListenOptions.ws?: number | WsListenOptions;  ListenHandle.ws?: WsServerHandle;
```
Same contract as TCP (M2 §4.4): `ClientConnection` kind `'ws'`, per-connection sequential `handleFrame`, pushes to
all, rejection closes the connection and is kept in `errors`. `'frame'`: one binary message per frame (text messages,
empty and > 176-byte frames dropped with `link.warn`). `'serial'`: messages feed `RadioSerialDeframer`; radio frames
are `encodeRadioSerialFrame`d (`splitWrites` splits them over messages; `cutNext` sends only the first N bytes, then
drops the socket like `disconnect()`, reason `'fault: cut'`). `refuse` → HTTP 503 on upgrade.
`close()` is bounded: sockets whose peer stopped reading (`writableNeedDrain`) are destroyed at once (no 1001 frame for
them) and ws's close timeout is 1 s instead of 30 s. Both TCP and WS drop a connection whose unread radio→client
backlog exceeds `maxBufferedBytes` (default `DEFAULT_MAX_BUFFERED_BYTES`, 1 MiB; close reason `write buffer overflow
…`) — deviation: firmware's Wi-Fi interface drops frames from a 4-deep queue instead; we never drop frames silently.
`radio.listen({ ws })` (serve edits only `MockRadio.listen`) and tests/radio/radio.test.ts's stub assertion.

### 7.2 `serve` (src/serve/index.ts) — serve

```ts
serve(opts: ServeOptions): Promise<ServeHandle>;
interface ServeOptions { scenario: string | ScenarioFile; tcp?; ws?; clock?: 'real' | 'virtual' (default 'real');
  loop?; startDelay?; seed?; profile?; strict?; out?: (line) => void; log?: ServeLogOptions; stdin?: ReadableStream;
  closeOnStdinEnd?: boolean (default: stdin.isTTY); retain?: number (default 10000) }
interface ServeHandle { world; radio; nodes; ports: { tcp?, ws? }; urls; run: ScenarioRun; closed; errors: unknown[];
  exec(line): Promise<string>; close() }
parseServeArgs(argv): ServeCliArgs;
```
`serve` ignores the file's `clock` (DESIGN §9: real by default). Virtual: `wait` steps / commands advance instantly,
otherwise time stands still. Logs: frames (`FrameLog` formatting), warnings, step markers, optional on-air lines.
`loop` needs the real clock (a virtual loop would spin at 100% CPU) and a `wait` step > 0 (`ScenarioValidationError`
at `/steps` before listening). On the real clock, errors thrown by world timer callbacks (e.g. a `StrictModeError`
from a delivery or a repeater reply) are caught, logged as `error: …` and kept in `handle.errors` — nothing awaits a
real timer, so they would otherwise crash the process. Memory is bounded: `frameLog`, `world.onAir`,
`world.delivered`, `world.warnings`, `handle.errors` and every companion's `messages` / `channelMessages` (also for nodes added later)
keep the newest `retain` entries (each trimmed in batches, at most `retain` + slack). Stdin: lines run in order. On a
TTY, Ctrl-D closes serve, and `quit` / Ctrl-D typed while a `wait` runs close at once (the wait reports `cut short`);
the end of a piped / redirected / already-ended stdin only stops command input (the notice is printed after the queued
lines ran); a stdin read error is logged and stops input. The CLI does not read a terminal stdin when it is a
background job (`serve … &`; checked with `ps -o pgid=,tpgid=`), since job control would stop it on SIGTTIN (ignoring
SIGTTIN instead makes the read spin at 100% CPU); a closed stdout (EPIPE) stops the log, not serve. Human-readable step
numbers are 1-based everywhere (`step 2/5 dm`, `scenario step 2 (dm): …`, `formatIssue` "(step 2, line …)");
`ScenarioStepError.index`, `ValidationIssue.stepIndex` and JSON pointers stay 0-based.
CLI (`src/cli.ts`, serve owner): `meshcore-mock-radio serve <scenario> [--tcp <port>] [--ws <port>] [--host <h>]
[--clock real|virtual] [--loop] [--ws-framing frame|serial] [--seed <n>] [--profile <p>] [--quiet] [--on-air]
[--no-stdin]`; at least one of `--tcp`/`--ws` (exit 2 otherwise; `--loop` with `--clock virtual` too); prints
`listening tcp://… ws://…`; SIGINT / SIGTERM / `quit` → close, exit 0 (the first signal uninstalls the handlers, so
a second one exits at once); validation errors print every issue (`formatIssue`: path, step, line:column) and exit 1. `main` may become async (`Promise<number>`); update
tests/cli/**.

### 7.3 stdin grammar (src/serve/commands.ts)

`dm <from> "<text>" [to <node>]`, `post <from> <channel> "<text>"`, `advert <node> [zerohop]`, `offline <node> [for
<duration>]`, `online <node>`, `reboot <node>`, `link <a> <b> [snr <dB>] [rssi <dBm>]`, `unlink <a> <b>`, `cli <node>
"<key>" "<reply>"|none [delay <duration>]`, `wait <duration>`, `nodes`, `frames [n]`, `status`, `help`, `quit`|`exit`. Tokens split on
whitespace; `"…"` groups (`\"` escapes); `#` starts a comment. `parseServeCommand(line)` → `ServeCommand | { error }
| undefined`; commands map onto the same runner primitives as steps.

### 7.4 `/vitest` (src/integrations/vitest.ts) — integrations

```ts
export { expect };                         // vitest's
interface MockRadioTestOptions { world?: WorldOptions; radio?: RadioOptions; transcript?: boolean | TranscriptOptions;
  failOnWarnings?: boolean /* default world.strict */ }
interface TranscriptOptions { limit?: number /* lines per section, 200 */; collapse?: boolean /* true */;
  since?: 'mark' | 'start' /* 'mark' */; omit?: FrameOmit | FrameOmit[]   // FrameOmit = type name | (entry) => boolean
  at?: number /* header time; world.clock.now() */ }
formatTranscript(world, opts?): string;  formatFrameLogLines(log, opts?): string[];
interface MockRadioFixtures { mockRadioOptions; world: World; radio: MockRadio; transport: InProcessTransport }
createMockRadioTest(defaults?): TestAPI<MockRadioFixtures>;   const test = createMockRadioTest();
interface LogMatcherOptions { since?: 'start' /* default */ | 'mark' | FrameLogMark }
interface MeshcoreMatchers<R> { toHaveReceivedCommand(type, match?, opts?: LogMatcherOptions);
  toHavePushed(type, match?, opts?: LogMatcherOptions); toHaveResponded(type, match?, opts?: LogMatcherOptions);
  toHaveSentOnAir(payloadType, match?); toHaveHeard(payloadType, match?) }   // augment vitest `Matchers` (Vitest 5 type params)
const meshcoreMatchers; installMatchers(): void;
createGlobalSetup(scenarioPath, opts?): (project: GlobalSetupProject) => Promise<() => Promise<void>>;
injectMockRadio(): ProvidedMockRadio;      // ProvidedContext.meshcoreMockRadio { host, tcpPort?, wsPort?, wsUrl? }
```
Fixtures: `world` = `createWorld({ seed: 1, clock: 'virtual', ...opts.world })`; with `clock: 'vitest'` the fixture
passes `clockOptions.advance = (ms) => vi.advanceTimersByTimeAsync(ms)` and starts fake time at
`clockOptions.startTime ?? DEFAULT_VIRTUAL_START_TIME` (the `now` of its `vi.useFakeTimers`, unless `fakeTimers.now`
is given; `vi.setSystemTime(startTime)` when fake timers were already on; throws for `startTime` with
`fakeTimers: false` and fake timers off); registers `onTestFailed` → attach the
transcript (`formatTranscript`: each radio's frame log + `world.onAir` lines + warnings) when `transcript !== false`,
appended to the first
failing error's message and stack (`context.annotate` is not available once a test has failed), falling
back to stderr when no error can carry it;
when `failOnWarnings ?? world.strict`, registers `onTestFinished` → fail the test with every `world.warnings` entry
(`formatWarning`) unless it already failed (an `onTestFinished` hook rather than a teardown throw: Vitest 5 reports a
fixture-teardown error twice; it runs after the fixtures' teardown and before `onTestFailed`, so the transcript is
appended, with the header's `at` below);
teardown `await world.stop()`. `onTestFailed` runs after teardown (Vitest: `afterEach`, fixture cleanup, `onFinished`,
`onFailed`), so the fixture takes the header's `at` before `world.stop()`: `world.clock.now()`, or, when the clock is
`'vitest'` and fake timers were on at setup but are off by then (the test's `afterEach` restored them), the newest
time the world logged. Transcript frame sections: frames up to the radio's latest `frameLog.mark()` are
hidden unless `since: 'start'` (marks then print as `== mark … ==` dividers), `omit` drops frames by type name /
predicate, three or more consecutive repeats of a 1–4 frame unit (same dir, kind, type, connection) collapse into one
`#a–#b … T1 → T2 ×n (summary)` line, and `limit` keeps the newest lines (a run is one line); each step that hides
frames adds a `… ` note. `radio` = `world.radio(opts.radio ?? { name: 'Base' })`; `transport` =
`radio.connectInProcess()` (closed in teardown). Matchers are synchronous over the logs and print the decoded
entries of that type on failure; `since: 'mark'` (the radio's latest `frameLog.mark()`, `TypeError` when there is
none) or a `FrameLogMark` (`TypeError` when the radio's `frameLog.marks` does not hold it) restricts
`toHaveReceivedCommand` / `toHavePushed` / `toHaveResponded` to frames with `seq > mark.seq`, and the failure message
names the window and counts the matching frames before it; a `match` object whose `since` is `'start'`, `'mark'` or a
mark, with no `opts`, is a `TypeError` (options passed as the second argument);
`toHaveSentOnAir` receivers: `World` or any node (filters `from`); `toHaveHeard` checks `world.delivered` with the same
receivers (filters `to`), a partial matches the copy's `OnAirEntry` and a predicate gets the `DeliveryEvent`. Neither
on-air matcher takes `since` (`world.onAir` / `world.delivered` have no marks). Global setup:
`serve({ scenario, clock: 'real', tcp: 0, ...opts })`, `project.provide('meshcoreMockRadio', …)`.

### 7.5 `/playwright` (src/integrations/playwright.ts) — integrations

`mockRadioFixtures` (worker options `mockRadioScenario` (required), `mockRadioServe`; worker fixture `mockRadio:
ServeHandle`) and `test = base.extend<{}, …>(mockRadioFixtures)`; one `serve` per worker with ephemeral ports, closed
at worker teardown. Missing scenario → a clear error.

`tests/meta/source-rules.test.ts` now allows exactly `vitest` in src/integrations/vitest.ts and `@playwright/test` in
src/integrations/playwright.ts (both optional peers, external in the Vite build). `ajv` and `@playwright/test` are
devDependencies (installed).

---

## 8. Ownership and working rules

### 8.1 Who owns what (create / edit only these)

| Implementer | Files | Tests |
|---|---|---|
| repeater-core | `src/world/nodes/repeater.ts`; `src/world/repeater/{index,state,acl,routing,regions,login,requests,anon,neighbours,text,control}.ts`; `src/world/repeater/types.ts` (additive) | `tests/world/repeater/**` (not `cli*`) |
| repeater-cli | `src/world/repeater/cli/**` (`types.ts` additive; add command files freely) | `tests/world/repeater/cli*.test.ts` |
| sensor | `src/world/nodes/sensor.ts`, `src/world/lpp.ts` | `tests/world/sensor*.test.ts`, `tests/world/lpp*.test.ts` |
| radio-remote | `src/radio/handlers/remote.ts`, `src/radio/receive/remote.ts`, `src/radio/cli.ts`; additive: `src/radio/state.ts` (methods), `src/radio/receive/shared.ts` (helpers), `src/radio/context.ts`, `src/radio/types.ts`; `src/radio/receive/txtMsg.ts` — the CLI_DATA / CLI_COMMAND branches only | `tests/radio/remote*.test.ts`, `tests/radio/cli*.test.ts` |
| profiles | `src/profiles/**`, `src/radio/profile.ts`; gated edits only: `src/radio/handlers/messaging.ts` (SEND_TXT_MSG txt-type check), `src/radio/radio.ts` (`searchPeersByHash` / `searchChannelsByHash` bodies), `src/radio/handlers/device.ts` (SET_PATH_HASH_MODE range via `pathHashModes`) | `tests/profiles/**` |
| scenario | `src/scenario/**`, `scripts/gen-schema.ts`, `schema/**`, `examples/scenarios/**`; `src/world/world.ts` — the `play` body + its import only; `tests/world/medium.test.ts` — the play-stub assertion only | `tests/scenario/**` |
| serve | `src/serve/**`, `src/transports/ws.ts`, `src/transports/index.ts` (ws exports), `src/transports/types.ts` (additive), `src/cli.ts`; `src/radio/radio.ts` — `listen` only; `tests/radio/radio.test.ts` — the ws-stub assertion only | `tests/serve/**`, `tests/transports/ws*.test.ts`, `tests/cli/**` |
| integrations | `src/integrations/**` | `tests/integrations/**` |
| integrator (later) | `src/index.ts`, `tests/e2e/**`, `tests/meta/**`, `tests/contracts/**`, `README.md`, `CHANGELOG.md`, `docs/IMPLEMENTATION.md`, `package.json`, `vite.config.ts` | |

Shared files: `src/world/types.ts` — repeater-core may add to `RepeaterOptions` / `RepeaterEvents`, sensor to
`SensorOptions` / `SensorEvents` / `MinMaxAvg`; nothing else. `src/world/world.ts` — nobody but scenario (`play`);
`sensor()` is done. `src/world/index.ts` — repeater-core / sensor may add export lines for their own modules.
`src/radio/radio.ts` — profiles (two search bodies) and serve (`listen`) only. `src/world/node.ts`,
`src/world/nodes/companion.ts`, `src/mesh/**`, `src/codec/**`, `src/packet/**`, `src/crypto/**`, `src/clock/**`,
`src/testing/**` — no M3 edits (report a needed change instead). No `pnpm add/remove`.

### 8.2 Order and parallel work

- repeater-core first lands `context`, `cli()`, `reboot()`, `searchPeersByHash` and the hook wiring, so repeater-cli
  can test through `rpt.cli(...)`; until then repeater-cli unit-tests `CLI_COMMANDS` entries with a hand-built
  `CliContext` (`node` from `createWorld().repeater()`; `state` = `node.state`).
- sensor lands the LPP encoder first (repeater-core telemetry, radio-remote self telemetry).
- radio-remote unit-tests handlers / receivers with `makeTestContext()` (tests/radio/helpers/context.ts; add options,
  don't change existing ones) and builds responses with src/mesh builders; end-to-end with repeater-core later.
- scenario: builder / loader / validator are independent; runner steps for repeaters need repeater-core `reboot`.
- serve: ws first (fake `RadioLink` like tests/transports/helpers.ts), then `serve` on scenario's loader.
- integrations: matchers/fixtures are independent; global setup / playwright need serve.

### 8.3 Done criteria

`pnpm exec tsc --noEmit` clean, `pnpm exec biome check --write <your files>`, your tests green and `pnpm test` still
green (determinism snapshot unchanged unless your change is meant to alter it — then say why), every firmware
behaviour cited `// fw: file:line` (fetched set, docs/firmware/PROVENANCE.md) or `upstream <path>:<line> @ <tag>`, deviations in code comments and
your report, additive type changes listed.

---

## 9. Gaps (explicitly out of M3)

RoomServerNode; sensor alerts (telemetry pushes to subscribers were added later: sensors on fw-1.18 and fw-1.19,
repeaters on fw-1.19 — `SensorProfile.subscribeRequests`, `RepeaterProfile.subscribeRequests`); sensor `region …` and `reboot` / `clkreboot` CLI commands (`mock: not implemented`; the rest of CommonCLI is shared
with the repeater since issue #23);
advert timers on repeaters (stored prefs only); `$private` regions / transport key store; `region load` / `region def`
may be not-implemented; GPS / bridge / OTA / power-management hardware commands; companion keep-alive traffic (firmware
has it disabled); the `DEFAULT_FLOOD_SCOPE_NAME` build flag that auto-creates a default region at boot (rpt:961-970);
repeater CLI differences of repeater-v1.17.1 (CommonRadioPrefs refactor, FEM commands) — the fw-1.17
repeater uses 1.18 CLI text. (Vitest 4 matcher typings are not a gap: the parameterless
`interface Matchers extends MeshcoreMatchers {}` augmentation type-checks and runs against Vitest 4.1 and 5.)

---

## 10. Decisions recorded here

1. `rpt.on('cli', key, fn)` is an overload of `EventEmitter.on` (3 args = override, 2 args = the `'cli'` event);
   `rpt.onCli(key, fn | string | null)` is the explicit form; both write `cliHandlers`. Override keys are
   whole-word command prefixes, longest match wins, consulted before the built-in table.
2. One `RepeaterState.prefs` object (NodePrefs) is shared by CLI, requests, login, relay and adverts; the M2
   repeater fields became accessors over it.
3. Repeater logic lives in per-concern modules taking a `RepeaterContext` (like the radio's handler/receiver split);
   the node only wires hooks. The CLI owner produces reply strings only; transport (ACK, replay, reply datagram) is
   repeater-core's.
4. `ClientAcl`, `RateLimiter`, `chooseReplyRoute/Scope`, state construction and profile data were implemented by the
   architect because several owners depend on them.
5. Wrong passwords produce silence (firmware), not LOGIN_FAIL; KEEP_ALIVE gets no reply (firmware has no handler).
6. Profiles stay plain data; behaviour that changed between releases is a named switch (`CompanionFeatures`,
   `RepeaterProfile`) read by the code that differs. `RadioProfile` moved to src/profiles; old import paths re-export.
7. The scenario step model is single-key objects with node ids (YAML-friendly, DESIGN §9 form); the builder stores the
   same steps (handles → ids) plus builder-only `FnStep`s. `world.play` = `playScenario` = `runScenario(...).done`.
8. `wait` advances the clock on virtual / vitest clocks and sleeps on the real clock (`RunOptions.drive`); `settle`
   lets in-flight packets land after the last step.
9. The JSON Schema is a TS `const` (draft-07) — the single source; a generator writes the shipped JSON, `pnpm build`
   regenerates it, a test catches staleness; ajv is a devDependency for cross-checks only; the loader's validator is
   hand-written (no new runtime dependency).
10. Repeater advert timers are not run (DESIGN §17 Q3); reboot = offline for `rebootDelay` (default 5 s), then online
    and a zero-hop advert 16 s later (simple_repeater-main.cpp:119).
11. `loadScenario(path)` and `parseScenario(text)` are separate functions (no guessing whether a string is a path).
12. `serve` defaults to the real clock and ignores the file's `clock`; the stdin grammar and `ServeHandle.exec` share
    one parser.
13. The vitest adapter targets Vitest 5 typings (installed); typings and runtime were verified on 4.1 as well. Integrations import their
    optional peer at top level; tests/meta/source-rules allows exactly those two imports.
14. Default `guestPassword` is `""` like firmware, so a blank-password login from an unknown key succeeds as guest.
15. Final-review fix pass (recorded at green-up): `MockRadio.stop()` is memoised like `world.stop()` (concurrent
    calls share one teardown promise, so `world.stop()` resolves only after it); `CompanionOptions.inboxLimit` /
    mutable `CompanionNode.inboxLimit` (default unbounded) keep the newest DMs and channel posts, and serve trims
    companion inboxes to `retain` (§7.2); TCP / WS take `maxBufferedBytes` (`DEFAULT_MAX_BUFFERED_BYTES`, exported,
    §7.1); the repeater saves `recv_pkt_region` per received packet (§2.4); the companion telemetry permission logic is
    the internal pure `telemetryPermissions(modes, contactFlags, inverseMask)` in receive/remote.ts (cmp:642-664, not
    exported from the package). Build: `VERSION` is package.json's version (`__PKG_VERSION__`, inlined by
    vite.config.ts / vitest.config.ts; tsx falls back to reading package.json), the library is one `dist/index.js`
    that the other entries import (the only shared chunk is `chunks/server.js`), and no declaration maps are shipped
    (`declarationMap: false`; they pointed at the unpublished src/).
