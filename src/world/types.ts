/**
 * World contracts (docs/M2-CONTRACTS.md §1–§2): options, links, the on-air log, events, the port nodes
 * use to reach the world, and node-model option/event types.
 *
 * Type-only module: no runtime code.
 */
import type { Clock, ClockKind, CreateClockOptions, Duration, TimerHandle } from '../clock/index.js';
import type { Identity } from '../crypto/identity.js';
import type { ChannelInput, NodeId, RxInfo, TxMeta } from '../mesh/types.js';
import type { Packet } from '../packet/packet.js';
import type { PathHashSize } from '../packet/path.js';
import type { RadioProfile } from '../radio/types.js';
import type { Prng } from '../util/prng.js';
import type { LppReading, LppTypeName } from './lpp.js';
import type { BaseNode } from './node.js';
import type { SensorNode } from './nodes/sensor.js';
import type { CliOverride } from './repeater/cli/types.js';
import type { DelayedReply } from './repeater/deferred.js';
import type {
  AclSeed,
  NeighbourSeed,
  RegionSeed,
  RepeaterAnonRequestEvent,
  RepeaterCliEvent,
  RepeaterIdentityOptions,
  RepeaterLoginEvent,
  RepeaterPrefs,
  RepeaterRequestEvent,
} from './repeater/types.js';
import type { SensorSettings } from './sensorSettings.js';

export type { NodeId } from '../mesh/types.js';

/** Node model kinds. `sensor` arrives in M3, `room` in M4. */
export type NodeKind = 'radio' | 'companion' | 'repeater' | 'room' | 'sensor';

/** Anything that names a node: the node handle itself or its id. */
export type NodeRef = BaseNode | NodeId;

// ---------------------------------------------------------------------------------------------
// createWorld options (DESIGN §8)
// ---------------------------------------------------------------------------------------------

export interface WorldOptions {
  /** Seeds the world PRNG; every identity, ack byte, jitter and drop derives from it. Default 1. */
  seed?: number;
  /** `'virtual'` (default), `'real'`, `'vitest'`, or a ready Clock (shared, never disposed by the world). */
  clock?: ClockKind | Clock;
  /** Passed to `createClock` for the built-in kinds (startTime, vitest advance hook, ...). */
  clockOptions?: CreateClockOptions;
  /** Firmware profile name or object. Default `'fw-1.19'` (docs/IMPLEMENTATION.md). */
  profile?: string | RadioProfile;
  /** Warnings throw `StrictModeError` at the call site (DESIGN §8). Default false. */
  strict?: boolean;
  /** Per-hop on-air latency (one transmission → one delivery). Default 300 ms (DESIGN §4.4). */
  hopLatency?: Duration;
}

// ---------------------------------------------------------------------------------------------
// Links (DESIGN §4.4)
// ---------------------------------------------------------------------------------------------

/** Random variation applied per delivered copy, from the link's own PRNG stream. */
export interface LinkJitter {
  /** ± dB, uniform. */
  snr?: number;
  /** ± dBm, uniform. */
  rssi?: number;
  /** + ms, uniform in [0, ms], added to the latency. */
  ms?: number;
}

export interface LinkOptions {
  /** dB as heard at the receiver. */
  snr: number;
  /** dBm as heard at the receiver. */
  rssi: number;
  /** A bare number is ± SNR dB. */
  jitter?: number | LinkJitter;
  /** Probability 0..1 that a delivered copy is lost. Default 0. */
  drop?: number;
  /** Overrides the world `hopLatency` for this link. */
  latency?: Duration;
  /** Overrides for the b → a direction (links are symmetric by default). */
  reverse?: Partial<Omit<LinkOptions, 'reverse'>>;
}

/** One undirected link, as stored (read-only view). */
export interface Link {
  readonly a: NodeId;
  readonly b: NodeId;
  /** Effective a → b settings. */
  readonly ab: Readonly<Omit<LinkOptions, 'reverse'>>;
  /** Effective b → a settings. */
  readonly ba: Readonly<Omit<LinkOptions, 'reverse'>>;
}

// ---------------------------------------------------------------------------------------------
// On-air log and events
// ---------------------------------------------------------------------------------------------

/** One transmission (`world.onAir`). Every relay is its own entry. */
export interface OnAirEntry {
  /** 1-based, world-wide. */
  seq: number;
  /** `clock.now()` when it went on air. */
  at: number;
  from: NodeId;
  /** Exact bytes on air. */
  raw: Uint8Array;
  /** Decoded structure of `raw`. */
  packet: Packet;
  /** Hex of `calculatePacketHash` — identical for every relay of one packet (dedup key). */
  hash: string;
  /** PAYLOAD_TYPE key name, or `'UNKNOWN'`. */
  payloadType: string;
  /** ROUTE_TYPE key name. */
  routeType: string;
  /** Path hops (hex per hop) at transmit time. For TRACE: SNR bytes. */
  path: string[];
  /**
   * Path length at transmit time (`path.length`; for TRACE the number of SNR bytes collected). For a flood it grows
   * by one per relay; for a direct packet it SHRINKS by one per relay (each hop removes itself), so it is not a relay
   * count — see `relays`.
   */
  hops: number;
  /**
   * Relays this packet has traversed, this transmission included: 0 when `from` originated it, else one more than the
   * copy `from` accepted and relayed. Equals `hops` for floods (and TRACE); for direct packets it counts the hops consumed.
   * Simulation metadata (not on air): packets put on air by hand (`world.transmit`, raw sends) start at 0 whatever
   * path they carry.
   */
  relays: number;
}

/** One copy of a transmission that reached a node (`world.delivered`, the `'deliver'` event). */
export interface DeliveryEvent {
  /** The transmission this copy is of. */
  entry: OnAirEntry;
  /** The receiver. */
  to: NodeId;
  /** `clock.now()` at delivery. */
  at: number;
  /** dB as heard at the receiver (link SNR + jitter). */
  snr: number;
  /** dBm as heard at the receiver (link RSSI + jitter). */
  rssi: number;
}

export interface DropEvent extends DeliveryEvent {
  /** `'link-drop'` = PRNG loss; `'offline'` = receiver offline at delivery time; `'unlinked'` = link removed in flight. */
  reason: 'link-drop' | 'offline' | 'unlinked' | 'stopped';
}

export interface WarningEvent {
  at: number;
  /** Who warned: a node id, `'world'`, or `'transport:<id>'`. */
  source: string;
  message: string;
  details?: unknown;
}

export type WorldEvents = {
  /** A node was created and registered. */
  node: (node: BaseNode) => void;
  /** Something went on air. */
  transmit: (entry: OnAirEntry) => void;
  /** A copy reached a node (it is online and linked). Fired just before the node processes it. */
  deliver: (e: DeliveryEvent) => void;
  drop: (e: DropEvent) => void;
  warning: (w: WarningEvent) => void;
  stop: () => void;
  error: (err: unknown, event?: PropertyKey) => void;
};

// ---------------------------------------------------------------------------------------------
// Moving time (`world.advanceUntil`)
// ---------------------------------------------------------------------------------------------

/** Options of `world.advanceUntil`. */
export interface AdvanceUntilOptions {
  /** Give up after this much clock time. Default 5000 ms, like `ExpectOptions.timeout`. */
  timeout?: Duration;
  /** Clock time per step. Default 25 ms. The last step is cut short so the clock never passes `timeout`. */
  step?: Duration;
  /** Named in the timeout error; a function is called only when the wait times out. */
  what?: string | (() => string);
}

// ---------------------------------------------------------------------------------------------
// The world as nodes see it
// ---------------------------------------------------------------------------------------------

/**
 * Timers owned by the world: everything in the package schedules through this (never `clock.setTimeout`
 * directly) so `world.stop()` can cancel all of it without disposing a shared clock.
 */
export interface TimerScope {
  now(): number;
  setTimeout(fn: () => void, delay: Duration): TimerHandle;
  sleep(delay: Duration): Promise<void>;
  /** Cancel every pending timer created through this scope. */
  cancelAll(): void;
  readonly pending: number;
}

/**
 * What a node may use of the world. `World` implements it; node/radio tests may supply a fake.
 * Nodes must never use it to bypass on-air delivery (no reading other nodes' state to "cheat").
 */
export interface WorldPort {
  readonly clock: Clock;
  readonly timers: TimerScope;
  readonly profile: RadioProfile;
  readonly strict: boolean;
  readonly stopped: boolean;
  /** Independent deterministic PRNG stream: `world.prng.fork(label)`. */
  forkPrng(label: string): Prng;
  /** Called once by the `BaseNode` constructor. Throws on a duplicate id. */
  register(node: BaseNode): void;
  /**
   * Put a packet on air from `from` NOW (route/path are inside the packet). Returns the log entry, or
   * undefined when nothing was sent (sender offline, world stopped). Never delivers synchronously.
   * `meta.relays` (default 0) becomes the entry's `relays`; node routers pass it for the packets they relay.
   */
  transmit(from: BaseNode, packet: Packet | Uint8Array, meta?: Partial<TxMeta>): OnAirEntry | undefined;
  /** Emit a `'warning'`; in strict mode also throw `StrictModeError`. */
  warn(source: string, message: string, details?: unknown): void;
  node(ref: NodeRef): BaseNode | undefined;
  readonly nodes: readonly BaseNode[];
}

// ---------------------------------------------------------------------------------------------
// Node options and events
// ---------------------------------------------------------------------------------------------

/** Node RTC relative to the world clock (DESIGN §4.2). */
export interface RtcOptions {
  /** Initial RTC = clock + offset (e.g. `'-90s'`). Default 0. */
  offset?: Duration;
  /** Fractional drift: RTC advances `(1 + skew)` × clock time (e.g. 0.001 = +1 ms/s). Default 0. */
  skew?: number;
  /** Absolute initial RTC (unix seconds); overrides `offset`. */
  epoch?: number;
}

/** Degrees. */
export interface GeoLocation {
  lat: number;
  lon: number;
}

export interface NodeOptions {
  /** Unique id; default derived from name (lower-cased, non-alnum → '-') or `${kind}-${n}`. */
  id?: NodeId;
  /** Advert name. Default per model. */
  name?: string;
  /** Explicit identity; default `createIdentity(world.forkPrng('identity:' + id))`. */
  identity?: Identity;
  rtc?: RtcOptions;
  location?: GeoLocation;
  /**
   * Path-hash size (bytes per hop, 1..3) this node uses for its OWN floods — firmware `path_hash_mode + 1`
   * (fw: companion_radio-MyMesh.cpp:493). Relays preserve the originator's size. Default 1. The radio
   * ignores this and follows its `SET_PATH_HASH_MODE` pref.
   */
  pathHashSize?: PathHashSize;
}

export interface AdvertOptions {
  /** Flood (default) or zero-hop. */
  flood?: boolean;
  /** Override the advert timestamp (unix seconds) or shift it relative to the node RTC (`'-90s'`). */
  timestamp?: number | Duration;
  /** Delay before transmitting, on the world timers. */
  delay?: Duration;
}

export type BaseNodeEvents = {
  online: () => void;
  offline: () => void;
  /** Every copy heard while online (before parsing/dedup). */
  rx: (raw: Uint8Array, rx: RxInfo) => void;
  /** Every packet this node put on air. */
  tx: (entry: OnAirEntry) => void;
  error: (err: unknown, event?: PropertyKey) => void;
};

/** How a received DM is surfaced by node models. */
export interface ReceivedText {
  from: NodeId | undefined;
  fromPublicKey: Uint8Array;
  txtType: number;
  /** Sender RTC (unix seconds) from the plaintext. */
  timestamp: number;
  text: string;
  attempt: number;
  /** Route type of the accepted copy: true = (transport) flood, false = direct. */
  flood: boolean;
  /**
   * The accepted copy's path length on arrival (hash count of the path it carried, as firmware reads it): for a
   * flood the number of relays it crossed; for a direct message the path LEFT, which is normally 0 because each
   * relay removes itself from the path. Use `relays` for "how many relays did this cross".
   */
  hops: number;
  /**
   * Relays the accepted copy actually traversed, whatever its route (simulation metadata, firmware cannot know it
   * for direct packets). Equals `hops` for floods; for a direct DM it is the length of the path it was sent along.
   * With several routes to the receiver it describes the copy that was accepted (the first heard; later copies
   * are dropped as duplicates).
   */
  relays: number;
  rx: RxInfo;
}

export interface ReceivedChannelText {
  channel: string;
  timestamp: number;
  /** Full plaintext text, `"sender: msg"` (fw: helpers-BaseChatMesh.cpp:518-537). */
  text: string;
  sender?: string;
  message: string;
  /** Route type of the accepted copy: true = (transport) flood, false = direct. */
  flood: boolean;
  /**
   * The accepted copy's path length on arrival, as firmware sees it: relays crossed for a flood; the path left
   * (normally 0) for a direct-routed post. Use `relays` for the number of relays crossed.
   */
  hops: number;
  /** Relays the accepted copy actually traversed, whatever its route (see `ReceivedText.relays`). */
  relays: number;
  rx: RxInfo;
}

export interface DmOptions {
  /** Sender timestamp: absolute unix seconds, or a Duration relative to the node RTC (`'-90s'`). */
  sentAt?: number | Duration;
  /** fw attempt counter (0..255 for PLAIN). Default 0. */
  attempt?: number;
  txtType?: number;
  /** `'auto'` (default): direct when an out-path is known, else flood (fw: helpers-BaseChatMesh.cpp:473-490). */
  route?: 'auto' | 'flood' | 'direct';
  delay?: Duration;
}

export interface SentText {
  expectedAck: number;
  timestamp: number;
  flood: boolean;
  entry: OnAirEntry | undefined;
}

export interface ChannelPostOptions {
  sentAt?: number | Duration;
  /** Sender name prefix; default the node name (fw: helpers-BaseChatMesh.cpp:518-537 "name: text"). */
  senderName?: string;
  delay?: Duration;
}

export type CompanionEvents = BaseNodeEvents & {
  message: (m: ReceivedText) => void;
  channelMessage: (m: ReceivedChannelText) => void;
  /** An ACK matching one of this node's sent DMs arrived. */
  ack: (e: { ackCrc: number; rtt: number }) => void;
  /** A PATH taught this node a new out-path to `peer`. */
  path: (e: { peer: NodeId | undefined; outPathLen: number; outPath: Uint8Array }) => void;
};

/** Return value of an auto-reply function: text to DM back, or undefined for none. */
export type AutoReply = 'echo' | ((m: ReceivedText) => string | undefined);

export interface CompanionOptions extends NodeOptions {
  /** Channels this node can read/post (default `['Public']`). */
  channels?: ChannelInput[];
  /** Send ACKs for received PLAIN DMs (default true). False exercises client retry/timeout paths. */
  ack?: boolean;
  /** Reply to each received PLAIN DM after `autoReplyDelay` (default 1s). */
  autoReply?: AutoReply;
  autoReplyDelay?: Duration;
  /**
   * Peer resolution for decrypting DMs: true (default) = every node in the world is a known peer (as if all
   * adverts were heard); false = only nodes passed to `knows()`.
   */
  knowsAll?: boolean;
  /**
   * Keep at most this many entries in each of `messages` and `channelMessages` (the oldest are dropped). Default
   * `Infinity` (keep everything). Mock-only: firmware companions keep no inbox. (`serve` bounds the inboxes by its
   * `retain` itself.)
   */
  inboxLimit?: number;
}

export type RepeaterEvents = BaseNodeEvents & {
  /** A flood or direct packet was relayed. */
  relay: (entry: OnAirEntry) => void;
  /** M3: a login attempt was decided (success or not). */
  login: (e: RepeaterLoginEvent) => void;
  /** M3: a REQ from a known client was handled. */
  request: (e: RepeaterRequestEvent) => void;
  /** M3: a typed ANON_REQ (regions / owner / basic) was handled. */
  anonRequest: (e: RepeaterAnonRequestEvent) => void;
  /**
   * M3: a CLI command ran. NOTE `rpt.on('cli', key, fn)` with THREE arguments installs a CLI override instead
   * (docs/M3-CONTRACTS.md §2.9); two arguments subscribe to this event.
   */
  cli: (e: RepeaterCliEvent) => void;
  /** M3: `reboot()` started (the node is offline now; `'online'` follows after the reboot delay). */
  reboot: () => void;
};

/**
 * GET_STATUS counter seeds for `RepeaterNode.seedStats` / `RepeaterOptions.stats`. Counters (non-negative integers)
 * are ADDED to the live router counters, so later traffic keeps counting on top; `errFlags` (uint16 `_err_flags`) is
 * OR-ed into `state.errFlags`. Seeded values go through the same GET_STATUS encoding as real ones: the u32 fields
 * wrap, and the u16 dup fields saturate at 0xFFFF on fw-1.19 (`statusDupsSaturate`) or wrap on fw-1.18 / fw-1.17.
 * The counters are RAM, so `clear stats` and `reboot()` zero seeded values too.
 */
export interface RepeaterStatsSeed {
  /** `n_packets_recv` (radio driver `getPacketsRecv`). */
  rawRecv?: number;
  /** `n_packets_sent` (radio driver `getPacketsSent`). */
  rawSent?: number;
  /** `n_sent_flood` / `n_sent_direct` / `n_recv_flood` / `n_recv_direct` (fw: Dispatcher.h:126-127). */
  sentFlood?: number;
  sentDirect?: number;
  recvFlood?: number;
  recvDirect?: number;
  /** `n_recv_errors`. */
  recvErrors?: number;
  /** `n_flood_dups` / `n_direct_dups` (SimpleMeshTables `_flood_dups` / `_direct_dups`). */
  floodDups?: number;
  directDups?: number;
  /** `err_events` bits, e.g. `ERR_EVENT_DIAG1` (0x100); 0..0xFFFF. */
  errFlags?: number;
}

/**
 * Repeater options (DESIGN §5.1, docs/M3-CONTRACTS.md §2.1). Precedence: the dedicated top-level options
 * (`password`, `guestPassword`, `roPassword`, `owner`, `disableForward`, `floodMax*`) override the same fields in `prefs`, which
 * override firmware defaults.
 */
export interface RepeaterOptions extends NodeOptions, RepeaterIdentityOptions {
  /** Admin password (fw default "password", fw: simple_repeater-MyMesh.cpp:32-34). */
  password?: string;
  /** Guest password (fw default "" — blank-password logins succeed as guest). */
  guestPassword?: string;
  /**
   * fw-1.19 read-only password (`set ro.password`, fw-1.19: helpers-CommonCLI.h:41): logins with it get the read-only
   * role and are never saved. Default "" (disabled). Ignored by the fw-1.18 / fw-1.17 profiles.
   */
  roPassword?: string;
  /** fw: simple_repeater-MyMesh.cpp:435 `disable_fwd`. Default false. */
  disableForward?: boolean;
  /** fw: simple_repeater-MyMesh.cpp:906-908 defaults 64 / 64 / 8 (helpers/RoutingPolicy.h isFloodHopLimitExceeded). */
  floodMax?: number;
  floodMaxUnscoped?: number;
  floodMaxAdvert?: number;
  /** M3: pre-seeded ACL entries (persisted, as if added with `setperm`). */
  acl?: readonly AclSeed[];
  /** M3: owner info (`set owner.info`); '|' or '\n' separate lines. */
  owner?: string;
  /** M3: configured regions (under the wildcard unless `parent` is given). */
  regions?: readonly RegionSeed[];
  defaultRegion?: string;
  homeRegion?: string;
  /** M3: NodePrefs overrides. */
  prefs?: Partial<RepeaterPrefs>;
  /** M3: pre-seeded neighbours table. */
  neighbours?: readonly NeighbourSeed[];
  /** M3: how long `reboot()` keeps the node offline. Default '5s'. */
  rebootDelay?: Duration;
  /** M3: battery reading (GET_STATUS, telemetry, `power`). Default 4100 mV. */
  battMv?: number;
  /** M3: MCU temperature for telemetry (°C); default none (firmware NaN). */
  mcuTemperature?: number;
  /** M3: GET_STATUS noise floor. Default -120 dBm. */
  noiseFloor?: number;
  /** GET_STATUS counters to start from (see `RepeaterStatsSeed`); same as calling `seedStats` after creation. */
  stats?: RepeaterStatsSeed;
  /** M3: extra LPP readings appended to telemetry (`sensors.querySensors`). */
  telemetry?: readonly LppReading[];
  /**
   * M3: SensorManager settings for `sensor get/set/list`, name → value: shorthand for a `sensors` hook where every
   * name is readable and writable (`sensorSettingsFromRecord`). Not with `sensors`.
   */
  sensorSettings?: Readonly<Record<string, string>>;
  /** The board's SensorManager for `sensor get/set/list` (e.g. `gpsSensorSettings()`); mutable as `node.sensors`. */
  sensors?: SensorSettings;
  /**
   * M3: CLI overrides installed at creation: key → reply text, null (no reply), `{ reply, delay }` (a late reply) or
   * a handler (see `RepeaterNode.onCli`).
   */
  cli?: Readonly<Record<string, string | null | DelayedReply<string> | CliOverride>>;
}

export type SensorEvents = BaseNodeEvents & {
  /** A login attempt was decided. */
  login: (e: RepeaterLoginEvent) => void;
  /** A REQ from a known client was handled. */
  request: (e: RepeaterRequestEvent) => void;
  /** M3 (sensor): an admin CLI line arrived (TXT_MSG CLI_DATA / CLI_COMMAND). */
  cli: (e: RepeaterCliEvent) => void;
};

/** M3 (sensor): what a reading / series callback may look at. */
export interface SensorReadContext {
  /** World clock, ms. */
  now: number;
  /** The sensor's RTC, unix seconds. */
  rtc: number;
}

/**
 * M3 (sensor): telemetry readings after the voltage — a fixed list (GPS readings need TELEM_PERM_LOCATION, the rest
 * TELEM_PERM_ENVIRONMENT, like upstream EnvironmentSensorManager::querySensors), or a function of the permission
 * mask and the clock returning readings (used as-is) or a complete LPP buffer (replaces voltage + readings +
 * temperature).
 */
export type SensorTelemetrySource =
  | readonly LppReading[]
  | ((permMask: number, ctx: SensorReadContext) => readonly LppReading[] | Uint8Array);

/** M3 (sensor): `querySeriesData(start_secs_ago, end_secs_ago, dest, 8)` (fw: simple_sensor-SensorMesh.cpp:175). */
export type SensorSeriesSource = (startSecsAgo: number, endSecsAgo: number, ctx: SensorReadContext) => readonly MinMaxAvg[];

/** One GET_AVG_MIN_MAX series entry (fw: simple_sensor-SensorMesh.cpp:165-197). */
export interface MinMaxAvg {
  channel: number;
  /** LPP type id or name (`decodeMinMaxAvg` returns ids). */
  type: number | LppTypeName;
  min: number;
  max: number;
  avg: number;
}

/** SensorNode options (DESIGN §4.6, docs/M3-CONTRACTS.md §3). */
export interface SensorOptions extends NodeOptions {
  /** Admin password (fw default "password", fw: simple_sensor-SensorMesh.cpp:33-35). */
  password?: string;
  /**
   * fw-1.19 guest password (`set guest.password`): logins with it get the guest role (base telemetry only) and are never
   * saved. Default "" (disabled). Ignored by the fw-1.18 / fw-1.17 profiles (admin password only,
   * fw: simple_sensor-SensorMesh.cpp:378).
   */
  guestPassword?: string;
  /**
   * fw-1.19 read-only password (`set ro.password`): logins with it get the read-only role, no location telemetry, and are
   * never saved. Default "" (disabled). Ignored by the fw-1.18 / fw-1.17 profiles.
   */
  roPassword?: string;
  /** Initial board GPIO register for the `io` CLI command. Default 0. */
  gpio?: number;
  /** Pre-seeded ACL entries. */
  acl?: readonly AclSeed[];
  /** Battery reading (telemetry channel 1 voltage). Default 4100 mV. */
  battMv?: number;
  /** MCU temperature (°C) appended to telemetry; default none. */
  mcuTemperature?: number;
  /**
   * Readings after the voltage (`sensors.querySensors(perm_mask, telemetry)`): a fixed list, or a function of the
   * permission mask (and the clock) returning readings, or a complete LPP buffer (replaces voltage + readings +
   * temperature). See `SensorTelemetrySource`.
   */
  telemetry?: SensorTelemetrySource;
  /** GET_AVG_MIN_MAX data source (`querySeriesData`); default none (empty series). */
  series?: SensorSeriesSource;
  /**
   * M3 (sensor): default flood-scope region name (`region default <name>`; a leading '#' is part of the name). SUBSCRIBE
   * needs a region (fw: simple_sensor-SensorMesh.cpp:220-226) and flood replies to requests of unknown scope use its
   * transport key (fw: :920-939). Default none (firmware default: no regions).
   */
  defaultRegion?: string;
  fwVersion?: string;
  buildDate?: string;
  fwLevel?: number;
  maxClients?: number;
  manufacturer?: string;
  /**
   * CLI overrides installed at creation: key → reply text, null (no reply), `{ reply, delay }` (a late reply) or a
   * handler (see `SensorNode.onCli`, the same as `RepeaterNode.onCli`).
   */
  cli?: Readonly<Record<string, string | null | DelayedReply<string> | CliOverride<SensorNode>>>;
}

// ---------------------------------------------------------------------------------------------
// Scenario (M3: defined in src/scenario/types.ts; re-exported so `world.play` keeps its M2 import path)
// ---------------------------------------------------------------------------------------------

export type {
  PlayOptions,
  ScenarioBuilder,
  ScenarioInput,
  ScenarioResult,
  ScenarioScript,
} from '../scenario/types.js';
