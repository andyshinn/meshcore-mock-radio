/**
 * World contracts (docs/M2-CONTRACTS.md §1–§2): options, links, the on-air log, events, the port nodes
 * use to reach the world, and node-model option/event types.
 *
 * Type-only module: no runtime code.
 */
import type { Clock, ClockKind, CreateClockOptions, Duration, TimerHandle } from '../clock/index.js';
import type { Identity } from '../crypto/identity.js';
import type { ChannelInput, NodeId, RxInfo } from '../mesh/types.js';
import type { Packet } from '../packet/packet.js';
import type { PathHashSize } from '../packet/path.js';
import type { RadioProfile } from '../radio/types.js';
import type { Prng } from '../util/prng.js';
import type { BaseNode } from './node.js';

export type { NodeId } from '../mesh/types.js';

/** Node model kinds. `room` / `sensor` arrive in M3/M4. */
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
  /** Firmware profile name or object. Default `'fw-1.18'` (docs/IMPLEMENTATION.md). */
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
  /** Hop count at transmit time (`path.length`; for TRACE the number of SNR bytes collected). */
  hops: number;
}

export interface DeliveryEvent {
  entry: OnAirEntry;
  to: NodeId;
  at: number;
  snr: number;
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
   */
  transmit(from: BaseNode, packet: Packet | Uint8Array): OnAirEntry | undefined;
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
  /** Route the copy arrived by, and its hop count. */
  flood: boolean;
  hops: number;
  rx: RxInfo;
}

export interface ReceivedChannelText {
  channel: string;
  timestamp: number;
  /** Full plaintext text, `"sender: msg"` (fw: helpers-BaseChatMesh.cpp:518-537). */
  text: string;
  sender?: string;
  message: string;
  flood: boolean;
  hops: number;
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
}

export type RepeaterEvents = BaseNodeEvents & {
  /** A flood or direct packet was relayed. */
  relay: (entry: OnAirEntry) => void;
};

export interface RepeaterOptions extends NodeOptions {
  /** Admin password (M3; fw default "password"). Stored now so M3 needs no option change. */
  password?: string;
  guestPassword?: string;
  /** fw: simple_repeater-MyMesh.cpp:435 `disable_fwd`. Default false. */
  disableForward?: boolean;
  /** fw: simple_repeater-MyMesh.cpp:906-908 defaults 64 / 64 / 8 (helpers/RoutingPolicy.h isFloodHopLimitExceeded). */
  floodMax?: number;
  floodMaxUnscoped?: number;
  floodMaxAdvert?: number;
}

// ---------------------------------------------------------------------------------------------
// Scenario (M3 stub)
// ---------------------------------------------------------------------------------------------

/** M3: the typed scenario builder (DESIGN §8–§9). Declared now so `world.play` has its final signature. */
export interface ScenarioBuilder {
  channelPost(step: { from: NodeRef; channel: string; text: string; sentAt?: Duration | number }): this;
  dm(step: { from: NodeRef; to?: NodeRef; text: string; sentAt?: Duration | number }): this;
  advert(step: { from: NodeRef; flood?: boolean }): this;
  wait(d: Duration): this;
}

export type ScenarioScript = (s: ScenarioBuilder) => ScenarioBuilder | undefined;
