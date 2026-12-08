/**
 * Repeater remote-admin contracts (DESIGN §5, docs/M3-CONTRACTS.md §2): state, ACL records, prefs, neighbours,
 * regions, the per-node send context and the option/seed shapes.
 *
 * Type-only module: no runtime code. Architect-owned; additive changes only (list them in your report).
 */
import type { Clock, Duration } from '../../clock/types.js';
import type { Identity } from '../../crypto/identity.js';
import type { InboundPacket, MeshSender, MeshStats } from '../../mesh/types.js';
import type { Packet } from '../../packet/packet.js';
import type { PathHashSize } from '../../packet/path.js';
import type { LoginResponseShape, RepeaterProfile } from '../../profiles/types.js';
import type { Prng } from '../../util/prng.js';
import type { LppReading } from '../lpp.js';
import type { NodeRtc } from '../node.js';
import type { RepeaterNode } from '../nodes/repeater.js';
import type { ReplyEchoGuard } from '../replyEchoGuard.js';
import type { SensorSettings } from '../sensorSettings.js';
import type { NodeRef, TimerScope, WorldPort } from '../types.js';
import type { ClientAcl } from './acl.js';
import type { DeferredReplies } from './deferred.js';
import type { RegionMap } from './regions.js';
import type { RateLimiter } from './state.js';

// ---------------------------------------------------------------------------------------------
// ACL (fw: helpers-ClientACL.h)
// ---------------------------------------------------------------------------------------------

/** PERM_ACL role names (fw: helpers-ClientACL.h:7-11; values in `PERM_ACL`). */
export type AclRole = 'guest' | 'read-only' | 'read-write' | 'admin';

/**
 * `ClientInfo` (fw: helpers-ClientACL.h:13-41): one ACL / logged-in client. The ACL table holds guests too
 * (permissions 0); only entries with `permissions != 0` persist across a reboot (fw: helpers-ClientACL.cpp:58-75).
 */
export interface ClientInfo {
  /** Full 32-byte public key. */
  publicKey: Uint8Array;
  /** Low 2 bits = role (PERM_ACL); upper bits model-specific (sensor alert flags). */
  permissions: number;
  /** Encoded path_len byte; OUT_PATH_UNKNOWN (0xFF) = flood. */
  outPathLen: number;
  outPath: Uint8Array;
  /** 32-byte ECDH secret (fw: helpers-ClientACL.cpp:107, :140). */
  sharedSecret: Uint8Array;
  /** Last accepted login / CLI timestamp (and REQ timestamp before fw-1.19), by THEIR clock (transient; replay protection). */
  lastTimestamp: number;
  /** fw-1.19 `last_req_timestamp` (fw-1.19: helpers-ClientACL.h:22): last accepted REQ timestamp (transient). */
  lastReqTimestamp: number;
  /** Our RTC, unix seconds (transient; eviction order). */
  lastActivity: number;
  /**
   * fw-1.19 `shared_login` (fw-1.19: helpers-ClientACL.h:24): logged in with the guest or read-only password — never
   * saved, evicted first (transient). Always false before fw-1.19.
   */
  sharedLogin: boolean;
  /** Sensor-only subscription data (fw: helpers-ClientACL.h:30-37). */
  sensor?: SensorSubscription;
}

/** fw: helpers-ClientACL.h:30-37 `extra.sensor` (SUBSCRIBE / UNSUBSCRIBE, fw: simple_sensor-SensorMesh.cpp:213-251). */
export interface SensorSubscription {
  /** Epoch seconds; 0 = not subscribed. */
  expiryTimestamp: number;
  pushTag: number;
  scopeRegionId: number;
  /**
   * Sensor model only: the name of the region `scopeRegionId` stands for (the sensor models its regions by name — the
   * default region at subscription time — so a later `defaultRegion` change does not move the subscription).
   */
  scopeRegionName?: string;
  /**
   * `min_deltas[14]`: the LPP-encoded min deltas, a fixed 14-byte buffer. SUBSCRIBE overwrites only its
   * `min_deltas_len` bytes, so bytes past a shorter request keep earlier values (fw-1.19: simple_repeater-MyMesh.cpp:482).
   */
  minDeltas: Uint8Array;
  /** `min_deltas_len`: how many bytes of `minDeltas` are monitored; 0 = not subscribed (UNSUBSCRIBE). */
  minDeltasLen: number;
  /** LPP snapshot of the monitored values at the last push. */
  prevTelem: Uint8Array;
}

/** An ACL entry to pre-seed (`RepeaterOptions.acl`, scenario `acl:`). Give `node` or `publicKey`. */
export interface AclSeed {
  /** A world node (its full public key is used). */
  node?: NodeRef;
  /** 32 raw bytes or 64 hex chars. */
  publicKey?: Uint8Array | string;
  /** Default `'admin'`. Ignored when `permissions` is given. */
  role?: AclRole;
  /** Raw permissions byte (role bits + model flags). */
  permissions?: number;
}

// ---------------------------------------------------------------------------------------------
// Prefs (CommonCLI NodePrefs, fw: helpers-CommonCLI.h:24-75)
// ---------------------------------------------------------------------------------------------

/**
 * The repeater's NodePrefs (fw: helpers-CommonCLI.h:24-75) as plain data. One object shared by the CLI
 * (`get`/`set`, radio prefs commands), the request handlers and the relay logic, so a `set` is visible to a
 * later `get`, to GET_STATUS / login replies and to `allowPacketForward`. Field comments give the CLI key.
 * Units are firmware's stored units (e.g. `advertInterval` is minutes / 2).
 */
export interface RepeaterPrefs {
  /** `name` (≤ 31 bytes). Default: the node name. */
  nodeName: string;
  /** `lat` / `lon` (degrees). */
  nodeLat: number;
  nodeLon: number;
  /** `password` command (≤ 15). Default "password" (fw: simple_repeater-MyMesh.cpp:32-34, :898). */
  password: string;
  /** `guest.password` (≤ 15). Default "" — a blank password then logs in as guest (fw: helpers-CommonCLI.h:231, simple_repeater-MyMesh.cpp:103). */
  guestPassword: string;
  /**
   * `ro.password` (≤ 15; fw-1.19: helpers-CommonCLI.h:41, :271). Default "" = read-only logins disabled
   * (fw-1.19: simple_repeater-MyMesh.cpp:117). Unused before fw-1.19 (profile `readOnlyPassword`).
   */
  roPassword: string;
  /** `owner.info` (≤ 119 bytes, '\n'-separated; the CLI shows '|'). Default "". */
  ownerInfo: string;
  /** Radio: `radio` / `freq` (MHz), `bw` (kHz), `sf`, `cr`. Defaults 915 / 250 / 10 / 5 (fw: :899-902). */
  freq: number;
  bw: number;
  sf: number;
  cr: number;
  /** `tx` (dBm). Default 20 (fw: :903). */
  txPowerDbm: number;
  /** `af`. Default 1.0 (fw: :891). */
  airtimeFactor: number;
  /** `rxdelay`. Default 0 (fw: :892). */
  rxDelayBase: number;
  /** `txdelay`. Default 0.5 (fw: :893). */
  txDelayFactor: number;
  /** `direct.txdelay`. Default 0.3 (fw: :894). */
  directTxDelayFactor: number;
  /** `repeat` (on = !disableFwd). Default false. */
  disableFwd: boolean;
  /** `advert.interval` — stored minutes / 2. Default 1 (fw: :904). Timers are not modelled (decision 10). */
  advertInterval: number;
  /** `flood.advert.interval` (hours). Default 47 (fw: :905). */
  floodAdvertInterval: number;
  /** `flood.max`, `flood.max.unscoped`, `flood.max.advert`. Defaults 64 / 64 / 8 (fw: :906-908). */
  floodMax: number;
  floodMaxUnscoped: number;
  floodMaxAdvert: number;
  /** `int.thresh`. Default 0. */
  interferenceThreshold: number;
  /** `agc.reset.interval` — stored secs / 4. Default 0. */
  agcResetInterval: number;
  /** `multi.acks`. Default 0. */
  multiAcks: number;
  /** `allow.read.only`. Default false. */
  allowReadOnly: boolean;
  /** `path.hash.mode` (0..2): own floods use `pathHashMode + 1` byte hashes. Default 0. */
  pathHashMode: number;
  /** `loop.detect`: 0 off, 1 minimal, 2 moderate, 3 strict (fw: helpers-CommonCLI.h:19-22). Default per profile. */
  loopDetect: number;
  /** `cad`. Default false (fw: :910). */
  cadEnabled: boolean;
  /** `radio.rxgain`. Default true (fw: :933). */
  rxBoostedGain: boolean;
  /** `fem_rxgain` / `fem_txgain` custom keys. Defaults 1 / 0 (fw: :936-937). */
  radioFemRxgain: number;
  radioFemTxgain: number;
  /** `gps advert`: 0 none, 1 share, 2 prefs. Default 2 (fw: :925). */
  advertLocPolicy: number;
  gpsEnabled: boolean;
  gpsInterval: number;
  /** `powersaving`. Default false. */
  powersavingEnabled: boolean;
  /** `adc.multiplier`. Default 0 (board default). */
  adcMultiplier: number;
  /** Set by `region save` (fw: helpers-CommonCLI.cpp:921). */
  discoveryModTimestamp: number;
}

// ---------------------------------------------------------------------------------------------
// Neighbours (fw: simple_repeater-MyMesh.h:52-57, MyMesh.cpp:61-87)
// ---------------------------------------------------------------------------------------------

/** One `NeighbourInfo` slot. An empty slot has `heardAt === 0`. */
export interface NeighbourInfo {
  /** Full 32-byte key (firmware keeps the whole Identity; replies send a prefix). */
  publicKey: Uint8Array;
  /** The neighbour's advert timestamp (THEIR clock). */
  advertTimestamp: number;
  /** Our RTC (unix seconds) when heard; 0 = empty slot. */
  heardAt: number;
  /** `(int8)(snr * 4)` exactly as firmware stores it (fw: simple_repeater-MyMesh.cpp:86). */
  snrX4: number;
}

/** Pre-seeded neighbour (`RepeaterOptions.neighbours`, scenario `neighbours:`). Give `node` or `publicKey`. */
export interface NeighbourSeed {
  node?: NodeRef;
  /** 32 raw bytes or 64 hex chars. */
  publicKey?: Uint8Array | string;
  /** dB; stored as `(int8)(snr * 4)`. Default 0. */
  snr?: number;
  /** How long ago it was heard (relative to the repeater RTC at creation). Default 0. */
  heardAgo?: Duration;
  /** Default: the heard time. */
  advertTimestamp?: number;
}

// ---------------------------------------------------------------------------------------------
// Regions (fw: helpers-RegionMap.h)
// ---------------------------------------------------------------------------------------------

/** `RegionEntry` (fw: helpers-RegionMap.h:12-18). id 0 = the wildcard `*`. */
export interface RegionEntry {
  id: number;
  parent: number;
  /** REGION_DENY_FLOOD = 0x01 (fw: helpers-RegionMap.h:9). */
  flags: number;
  /** ≤ 30 chars; a leading '#' is skipped when exported (fw: helpers-RegionMap.cpp:338). */
  name: string;
}

/** A region to pre-seed. A bare string = `{ name, allowFlood: true }` under the wildcard. */
export type RegionSeed = string | { name: string; parent?: string; allowFlood?: boolean };

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

/** The node's firmware identity strings and limits after applying option overrides to the profile section. */
export interface ResolvedRepeaterProfile extends RepeaterProfile {}

/**
 * Everything a simple_repeater keeps (DESIGN §5.1), as plain data. Built by `createRepeaterState`
 * (src/world/repeater/state.ts). `resetVolatile` semantics: see `rebootRepeaterState`.
 */
export interface RepeaterState {
  readonly profile: ResolvedRepeaterProfile;
  /** NodePrefs (persisted). */
  prefs: RepeaterPrefs;
  /** ACL / client table (persisted entries survive reboot; transient fields reset). */
  readonly acl: ClientAcl;
  /** Fixed-size MAX_NEIGHBOURS table (RAM: cleared on reboot; fw: simple_repeater-MyMesh.cpp:887-889). */
  neighbours: NeighbourInfo[];
  /** Region map + default/home region (persisted). */
  readonly regions: RegionMap;
  /** `board.getBattMilliVolts()`. Default 4100. */
  battMv: number;
  /** `board.getMCUTemperature()`; undefined = NaN (not reported). */
  mcuTemperature: number | undefined;
  /** GET_STATUS `noise_floor` (dBm). Default -120. */
  noiseFloor: number;
  /** `_err_flags`. */
  errFlags: number;
  /** World-clock ms of the last boot (uptime = now - bootedAt). */
  bootedAt: number;
  /** Dispatcher `total_air_time` / `rx_air_time` (ms), estimated from packet lengths. */
  txAirMs: number;
  rxAirMs: number;
  /** `anon_limiter(4, 180)` and `discover_limiter(4, 120)` (fw: simple_repeater-MyMesh.cpp:868-869). */
  readonly anonLimiter: RateLimiter;
  readonly discoverLimiter: RateLimiter;
  /** `pending_discover_tag` / `pending_discover_until` (world ms) for `discover.neighbors` (fw: simple_repeater-MyMesh.cpp:818-862). */
  pendingDiscover: { tag: number; until: number };
  /** Extra telemetry readings appended after the battery voltage (`sensors.querySensors`). */
  telemetry: LppReading[];
  /** `sensor get/set/list` settings (SensorManager; fw: helpers-CommonCLI.cpp:300-343); `node.sensors`. */
  sensors: SensorSettings;
  /** CLI `region load` in progress (fw: simple_repeater-MyMesh.cpp:1147-1152, :1199-1230). */
  regionLoad: { stack: (RegionEntry | undefined)[]; pending: RegionEntry[] } | undefined;
  /**
   * The cached `default_scope` key (fw: simple_repeater-MyMesh.h:97) own flood replies and flood adverts are scoped
   * with; undefined = null scope (un-scoped). Firmware sets it only at boot (`begin`, fw: simple_repeater-MyMesh.cpp:942,
   * :954-972) and in `onDefaultRegionChanged` (fw: :1158-1164, called only by `region default`), so it keeps the old
   * key after `region remove` of the default region or a `region load` commit until the next reboot. Maintained via
   * `establishDefaultScope` / `onDefaultRegionChanged` (src/world/repeater/state.ts).
   */
  defaultScopeKey: Uint8Array | undefined;
  /** fw-1.19 `_reply_echo` (fw-1.19: simple_repeater-MyMesh.h:88): the last 16 CLI replies sent (RAM). */
  readonly replyEcho: ReplyEchoGuard;
  /**
   * fw-1.19 `last_read_time` (fw-1.19: simple_repeater-MyMesh.h:98, MyMesh.cpp:1458-1499): RTC seconds of the last
   * telemetry read of the subscription loop. Set at boot (the first `loop()` reads at once).
   */
  lastReadTime: number;
}

// ---------------------------------------------------------------------------------------------
// Context handed to the repeater modules
// ---------------------------------------------------------------------------------------------

/**
 * What the repeater modules (login, requests, anon, text, neighbours, control, CLI) use of their node. Built by
 * `RepeaterNode` (repeater-core) and exposed as `node.context`. Tests may build a fake.
 */
export interface RepeaterContext {
  readonly node: RepeaterNode;
  readonly state: RepeaterState;
  readonly identity: Identity;
  readonly rtc: NodeRtc;
  /** The node's PRNG stream (`world.forkPrng('node:<id>')`): random blobs, tags. */
  readonly prng: Prng;
  readonly clock: Clock;
  readonly timers: TimerScope;
  /** For warnings and timers only. */
  readonly world: WorldPort;
  readonly mesh: MeshSender;
  /** Router counters (GET_STATUS, `stats-packets`). */
  readonly stats: Readonly<MeshStats>;
  /** Cached ECDH secret with a peer. */
  sharedSecret(publicKey: Uint8Array): Uint8Array;
  /**
   * `sendFloodReply` (fw: simple_repeater-MyMesh.cpp:413-432 + upstream RoutingPolicy.h chooseReplyScope): flood
   * scoped with the request's region key when known, unscoped when the request was an unscoped flood, else the
   * default region's scope when set, else unscoped. `request` = the inbound packet being answered.
   */
  sendFloodReply(packet: Packet, delayMs: number, pathHashSize: PathHashSize, request: InboundPacket): void;
  /**
   * `sendFloodScoped(scope, …)` (fw: simple_repeater-MyMesh.cpp:999-1008): TRANSPORT_FLOOD with codes {code(key), 0},
   * or a plain flood when `key` is undefined. Used by the fw-1.19 telemetry push.
   */
  sendFloodScoped(key: Uint8Array | undefined, packet: Packet, delayMs: number, pathHashSize: PathHashSize): void;
  sendDirect(packet: Packet, outPath: Uint8Array, outPathLen: number, delayMs?: number): void;
  sendZeroHop(packet: Packet, delayMs?: number): void;
  /** World warning with this node as source (throws in strict mode). */
  warn(message: string, details?: unknown): void;
  /** Late replies (`{ reply, delay }` / promise hooks) on the world timers; a reboot cancels them. */
  readonly deferred: DeferredReplies;
}

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

export interface RepeaterLoginEvent {
  publicKey: Uint8Array;
  /** The password as received ('' = blank). */
  password: string;
  success: boolean;
  /** Granted permissions byte when successful. */
  permissions?: number;
  isFlood: boolean;
  /** Extra delay of the reply in ms (a `loginHook` `{ delay }`); absent when sent at once. */
  delayMs?: number;
}

export interface RepeaterRequestEvent {
  client: ClientInfo;
  /** REQ_TYPE byte. */
  reqType: number;
  /** False when no reply was sent (unknown type, not permitted, replay). */
  replied: boolean;
  /** Extra delay of the reply in ms (a handler's `{ reply, delay }`); absent when sent at once. */
  delayMs?: number;
}

export interface RepeaterAnonRequestEvent {
  publicKey: Uint8Array;
  kind: 'regions' | 'owner' | 'basic' | 'unknown';
  replied: boolean;
}

export interface RepeaterCliEvent {
  command: string;
  /** Undefined = no reply sent. */
  reply: string | undefined;
  /** 0 = local console (`rpt.cli(...)`). */
  senderTimestamp: number;
  client?: ClientInfo;
  /** Extra delay of the reply in ms (an override's `{ reply, delay }`); absent when sent at once. */
  delayMs?: number;
}

// ---------------------------------------------------------------------------------------------
// Option fragments (RepeaterOptions lives in src/world/types.ts)
// ---------------------------------------------------------------------------------------------

/** Per-node overrides of the profile's repeater section. */
export interface RepeaterIdentityOptions {
  fwVersion?: string;
  buildDate?: string;
  /** FIRMWARE_VER_LEVEL reported at login. */
  fwLevel?: number;
  loginResponse?: LoginResponseShape;
  maxClients?: number;
  maxNeighbours?: number;
  manufacturer?: string;
}
