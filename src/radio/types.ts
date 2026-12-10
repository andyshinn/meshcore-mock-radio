/**
 * MockRadio contracts (docs/M2-CONTRACTS.md §3): profile, options, state records, the frame log,
 * command handlers and on-air receivers.
 *
 * Type-only module: no runtime code.
 */
import type { Duration } from '../clock/types.js';
import type { FloodScope, TelemetryModes } from '../codec/device.js';
import type { Command, CommandOf, CommandType, Frame, FrameType } from '../codec/index.js';
import type { CMD_ALIASES, CmdAlias, PushName, RespName } from '../constants/companion.js';
import type { AdvertRecv, ChannelInput, InboundPacket, PathRecv, TraceRecv } from '../mesh/types.js';
import type { ClientConnection, ReplyFault } from '../transports/types.js';
import type { SensorSettings } from '../world/sensorSettings.js';
import type { BaseNodeEvents, NodeOptions, NodeRef } from '../world/types.js';
import type { RadioContext, RadioCoreContext } from './context.js';
import type { MockGpsOptions } from './gps.js';

// ---------------------------------------------------------------------------------------------
// Profile (DESIGN §10) — moved to src/profiles/types.ts in M3; re-exported here for compatibility.
// ---------------------------------------------------------------------------------------------

export type { RadioProfile } from '../profiles/types.js';

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

/** NodePrefs subset the mock models (fw: companion_radio-NodePrefs.h:15-50). Degrees/MHz/kHz like firmware floats. */
export interface RadioPrefs {
  /** char node_name[32]; default = hex of the first 4 pubkey bytes (fw: companion_radio-MyMesh.cpp:962-965). */
  nodeName: string;
  /**
   * The raw `node_name` bytes when they are not valid UTF-8 (SET_ADVERT_NAME / CLI `set name` store the client's
   * bytes unchanged — fw: companion_radio-MyMesh.cpp:1262, :2112). Used for SELF_INFO, CLI `get name`, the self
   * advert and the channel-message sender prefix only while they still decode to `nodeName` (assigning a new
   * `nodeName` wins).
   */
  nodeNameBytes?: Uint8Array;
  nodeLat: number;
  nodeLon: number;
  freqMhz: number;
  bwKhz: number;
  sf: number;
  cr: number;
  txPowerDbm: number;
  airtimeFactor: number;
  rxDelayBase: number;
  txDelayFactor: number;
  directTxDelayFactor: number;
  multiAcks: number;
  manualAddContacts: number;
  telemetryModes: TelemetryModes;
  advertLocPolicy: number;
  blePin: number;
  /** AUTO_ADD bitmask (fw: companion_radio-NodePrefs.h:38). */
  autoaddConfig: number;
  /** 0 = no limit (fw: companion_radio-NodePrefs.h:44). */
  autoaddMaxHops: number;
  /** `prefs.isRepeatEn()` — client repeat (fw: companion_radio-MyMesh.cpp:487-489). Default false (:931). */
  clientRepeat: boolean;
  /** 0..2; floods use `pathHashMode + 1` byte hashes (fw: companion_radio-MyMesh.cpp:493). */
  pathHashMode: number;
  /** default_scope_name/key (fw: companion_radio-NodePrefs.h:48-49); undefined = none. */
  defaultScope?: FloodScope;
}

export interface RadioLimits {
  maxContacts: number;
  maxGroupChannels: number;
  offlineQueueSize: number;
}

export interface BatteryInfo {
  /** GET_BATT_AND_STORAGE / STATS core battery_mv. Default 4100. */
  mv: number;
  storageUsedKb: number;
  storageTotalKb: number;
}

export interface RadioOptions extends NodeOptions {
  /** Default `'radio'` for the world's first radio; later radios default like other nodes (name slug, else `radio-<n>`). */
  id?: string;
  /** Initial channel table from index 0. Default `['Public']` (fw: companion_radio-MyMesh.cpp:1002). */
  channels?: ChannelInput[];
  prefs?: Partial<RadioPrefs>;
  limits?: Partial<RadioLimits>;
  battery?: Partial<BatteryInfo>;
  /**
   * Settings the board's SensorManager exposes through GET/SET_CUSTOM_VAR(S), name → value: shorthand for a
   * `sensors` hook where every name is readable and writable (`sensorSettingsFromRecord`). Only these names
   * can be set (the base SensorManager has none, so SET_CUSTOM_VAR replies ILLEGAL_ARG —
   * fw: helpers-SensorManager.h:22-25, companion_radio-MyMesh.cpp:1867-1891). Default none. Not with `sensors`.
   */
  customVars?: Record<string, string>;
  /**
   * The board's SensorManager (GET_CUSTOM_VARS lists `get()`, SET_CUSTOM_VAR calls `set()`), for settings that
   * are write-only or reported differently than written — e.g. `gpsSensorSettings()`. Replaces `customVars`;
   * mutable later as `radio.sensors`.
   */
  sensors?: SensorSettings;
  /**
   * Board build options the fw-1.19 companion CLI depends on (`radio.board`, mutable later). Default: a board with no
   * buzzer and no adjustable battery ADC.
   */
  board?: RadioBoardOptions;
  /**
   * A GPS on the board (`sensors.getLocationProvider()`), driven by the fw-1.19 companion CLI's `gps …` commands:
   * `true` for one with no fix, or its initial readings. Change it mid-test through `radio.gps` (or replace it with
   * `radio.setGps()`). Default none: `gps …` answers "Error, gps provider not found".
   */
  gps?: boolean | MockGpsOptions;
}

/** The companion board's build options (`RadioOptions.board`, `radio.board`). */
export interface RadioBoardOptions {
  /**
   * A PIN_BUZZER build: the companion CLI has `get buzzer` / `set buzzer on|off` (fw-1.19:
   * companion_radio-MyMesh.cpp:2121-2136), stored as the `buzzer_quiet` pref. Default false ("Unknown command").
   */
  buzzer?: boolean;
  /**
   * A board with an adjustable battery ADC multiplier, and its default multiplier (> 0): `set adc.multiplier <v>`
   * stores the value (0 = back to this default) and `get adc.multiplier` reports the multiplier in use
   * (fw-1.19: companion_radio-MyMesh.cpp:2231-2256). Default none: `board.setAdcMultiplier` refuses every value and
   * both commands answer "Error: unsupported" (fw-1.19: MeshCore.h:49-50).
   */
  adcMultiplier?: number;
}

// ---------------------------------------------------------------------------------------------
// State records (RadioState holds these; see state.ts)
// ---------------------------------------------------------------------------------------------

/** `ContactInfo` (fw: helpers-ContactInfo.h:8-37). */
export interface ContactEntry {
  publicKey: Uint8Array;
  /** ≤ 31 UTF-8 bytes. */
  name: string;
  /**
   * The raw `char name[32]` bytes when they are not valid UTF-8 (firmware copies advert / ADD_UPDATE_CONTACT names
   * as bytes — fw: helpers-BaseChatMesh.cpp:112, :191, companion_radio-MyMesh.cpp:204). Written to CONTACT /
   * NEW_ADVERT records instead of `utf8(name)` while they still decode to `name` (assigning a new `name` wins).
   */
  nameBytes?: Uint8Array;
  /** ADV_TYPE; ADV_TYPE.NONE marks a transient anon slot (M3). */
  type: number;
  /** CONTACT_FLAG bits (bit 0 favourite; 1..3 telemetry; 4 remote CLI). */
  flags: number;
  /** Encoded path_len byte; OUT_PATH_UNKNOWN (0xFF) = flood. */
  outPathLen: number;
  /** `pathByteLength(outPathLen)` bytes (empty when unknown). */
  outPath: Uint8Array;
  /** By THEIR clock. */
  lastAdvertTimestamp: number;
  /** By OUR RTC (unix seconds). */
  lastmod: number;
  /** int32 micro-degrees (fw stores ints). */
  gpsLatE6: number;
  gpsLonE6: number;
  syncSince: number;
  /** Lazily computed ECDH secret (fw: helpers-ContactInfo.h:21-27). */
  sharedSecret?: Uint8Array;
  /**
   * Last advert re-encoded with ROUTE_TYPE_FLOOD (fw: helpers-BaseChatMesh.cpp:140-147, putBlobByKey :188) —
   * used by SHARE_CONTACT / EXPORT_CONTACT.
   */
  advertPacket?: Uint8Array;
}

/** `ChannelDetails` slot (fw: helpers-ChannelDetails.h). Empty slot = `name === ''`. */
export interface ChannelEntry {
  index: number;
  name: string;
  /**
   * The raw `char name[32]` bytes when they are not valid UTF-8 (SET_CHANNEL strncpy's the client's bytes —
   * fw: companion_radio-MyMesh.cpp:1772). Echoed by CHANNEL_INFO while they still decode to `name`.
   */
  nameBytes?: Uint8Array;
  /** 32-byte buffer as firmware stores it (16-byte PSK zero-padded). */
  secret: Uint8Array;
  hash: number;
}

/** fw: companion_radio-MyMesh.h:75-81 AdvertPath. */
export interface AdvertPathEntry {
  /** First 7 pubkey bytes. */
  pubkeyPrefix: Uint8Array;
  name: string;
  /** Raw name bytes when they are not valid UTF-8 (`strcpy(p->name, contact.name)`, fw: companion_radio-MyMesh.cpp:384). */
  nameBytes?: Uint8Array;
  /** Our RTC, unix seconds. */
  recvTimestamp: number;
  pathLen: number;
  path: Uint8Array;
}

/** fw: companion_radio-MyMesh.h:278-283 AckTableEntry (circular, EXPECTED_ACK_TABLE_SIZE 8). */
export interface ExpectedAck {
  /** uint32; 0 = slot free. */
  ack: number;
  /** `clock.now()` when sent (for SEND_CONFIRMED round trip). */
  msgSent: number;
  contact: ContactEntry | undefined;
}

/** fw: companion_radio-MyMesh.h:244-247 — each 0 = none. Matching rules: fw :690-776. */
export interface PendingRequests {
  login: number;
  status: number;
  telemetry: number;
  discovery: number;
  req: number;
}

// ---------------------------------------------------------------------------------------------
// Frame log (DESIGN §8 `radio.frames`)
// ---------------------------------------------------------------------------------------------

export type FrameDirection = 'in' | 'out';
export type FrameLogKind = 'command' | 'response' | 'push';

export interface FrameLogEntry {
  /** 1-based per radio. */
  seq: number;
  /** `clock.now()`. */
  at: number;
  dir: FrameDirection;
  kind: FrameLogKind;
  /** Command/frame `type` name, or `'UNKNOWN'` when the bytes did not decode. */
  type: string;
  /** Decoded command (dir 'in') or frame (dir 'out'); undefined when undecodable. */
  frame: Command | Frame | undefined;
  bytes: Uint8Array;
  /** 'in': the sending connection id. 'out': ids it was written to (empty when no client was connected). */
  conns: string[];
  /** Decode error message for 'in' frames that failed to decode. */
  error?: string;
  /**
   * 'out' responses only: the `faults.replyTo` fault applied to this frame (delivered late, or dropped; a dropped
   * frame's connection is also in `dropped`). For a `duplicate`, the original entry has none and the injected copy,
   * logged right after it for the faulted connection only, carries it.
   */
  fault?: ReplyFault;
  /**
   * Connection ids (a subset of `conns`) whose copy never reached the other side. 'out': a transport fault dropped
   * it (`faults.dropNext`, a `faults.replyTo` drop), or a disconnect discarded it while it was still waiting for
   * delivery (`faults.delay`, a `faults.replyTo` delay). Set after the write, so a late discard adds its id to an
   * entry that is already logged. 'in': the transport's `faults.dropNextIn` dropped the frame; it is decoded and
   * logged here but was never dispatched.
   */
  dropped?: string[];
  /**
   * 'out' only: connections whose copy a `faults.cutNext` cut short, with the framed bytes the client did get. Each
   * connection is also in `dropped` (the client never got the frame whole). Set after the write, like a late discard.
   */
  cut?: { conn: string; bytes: number }[];
}

/** A decoded {@link FrameLogEntry} whose `frame` is known to be `F` (what the typed `FrameLog.ofType` returns). */
export type LoggedFrame<F extends Command | Frame> = Omit<FrameLogEntry, 'frame'> & { frame: F };

// ---------------------------------------------------------------------------------------------
// Expectations (DESIGN §8; implemented in src/testing/)
// ---------------------------------------------------------------------------------------------

/** Canonical command name or a meshcore-ts alias (`SEND_CHAN_TXT_MSG`, `GET_NEXT_MSG`, …). */
export type CommandName = CommandType | CmdAlias;
/** The command variant a (possibly aliased) name refers to. */
export type CommandOfName<N extends CommandName> = N extends CmdAlias
  ? CommandOf<(typeof CMD_ALIASES)[N]>
  : N extends CommandType
    ? CommandOf<N>
    : never;

/** Push names that have a codec. */
export type PushType = Extract<FrameType, PushName>;
/** Response names that have a codec. */
export type ResponseType = Extract<FrameType, RespName>;

/**
 * Recursive partial used for matching: Uint8Array fields compare byte-wise, plain objects recursively,
 * arrays element-wise with equal length, everything else with `Object.is`. Any field or element may instead be a
 * predicate on its value (`{ command: (c) => c.endsWith('|get name') }`) or an asymmetric matcher
 * (`expect.stringMatching(…)`, anything with `asymmetricMatch`).
 *
 * A union of object types (e.g. the STATS variants) maps to one object over all of its keys, each field typed as the
 * union of that field across the variants, with `undefined` where a variant lacks it: a field predicate runs on every
 * entry of the type, so `{ lastSnr: (s) => … }` gets `number | undefined`.
 */
export type DeepPartial<T> =
  | Exclude<T, object>
  | (Extract<T, Uint8Array> extends never ? never : Uint8Array)
  | (T extends readonly (infer U)[] ? readonly Matcher<U>[] : never)
  | PartialObject<Exclude<Extract<T, object>, Uint8Array | readonly unknown[]>>;

type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type FieldOfUnion<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? T[K] : undefined) : never;
type PartialObject<O> = [O] extends [never] ? never : { [K in KeysOfUnion<O>]?: Matcher<FieldOfUnion<O, K>> };

/**
 * A Vitest / Jest asymmetric matcher (`expect.stringMatching(…)`, `expect.any(…)`, `expect.objectContaining(…)`) or
 * anything else with an `asymmetricMatch` method; `matchesPartial` lets it decide.
 */
export interface AsymmetricMatcherLike {
  asymmetricMatch(other: unknown): boolean;
  toString?(): string;
  toAsymmetricMatcher?(): string;
}

/** A partial to match, a predicate, or an asymmetric matcher. */
export type Matcher<T> = DeepPartial<T> | ((value: T) => boolean) | AsymmetricMatcherLike;

export interface ExpectOptions {
  /** On the world clock. Default 5000 ms. Virtual clock: only elapses when someone advances it. */
  timeout?: Duration;
  /**
   * `'unclaimed'` (default): match the earliest entry not yet claimed by an earlier expectation of the same
   * family (commands / frames), including history; `'now'`: only entries logged after the call.
   */
  since?: 'unclaimed' | 'now';
}

// ---------------------------------------------------------------------------------------------
// Command handlers (src/radio/handlers/<group>.ts)
// ---------------------------------------------------------------------------------------------

/**
 * One command's behaviour. Write replies with `ctx.reply`/`ctx.ok`/`ctx.err`; pushes with `ctx.push`.
 * Throwing `CodecError` with an errCode makes the dispatcher reply ERR(errCode).
 */
export type Handler<K extends CommandType> = (cmd: CommandOf<K>, ctx: RadioContext) => void | Promise<void>;

/** Each handler group file exports `export const handlers: HandlerMap = { APP_START: (cmd, ctx) => …, … }`. */
export type HandlerMap = { readonly [K in CommandType]?: Handler<K> };

// ---------------------------------------------------------------------------------------------
// On-air receivers (src/radio/receive/<payload>.ts)
// ---------------------------------------------------------------------------------------------

/** Payload types delivered through `onPeerDataRecv` (fw: helpers-BaseChatMesh.cpp:222-338). */
export type PeerDataType = 'TXT_MSG' | 'REQ' | 'RESPONSE';
export type GroupDataType = 'GRP_TXT' | 'GRP_DATA';

/** Per-advert overrides of the advert receiver (`MockRadio.hears()`). */
export interface AdvertRecvOptions {
  /**
   * Replaces `shouldAutoAddContactType` (fw: companion_radio-MyMesh.cpp:308-332) for a node that is not yet a
   * contact: true = store it (auto-add), false = report it only (manual add). Undefined = the radio's prefs.
   * The auto-add hop limit and a full table still apply; an existing contact is updated either way.
   */
  autoAdd?: boolean;
}

/**
 * What `processAdvert` did with a verified advert (fw: helpers-BaseChatMesh.cpp:122-201):
 * - `'invalid'` — app_data invalid or without a name: ignored (fw: :123-127);
 * - `'replay'` — not newer than the stored contact's `last_advert_timestamp`: ignored (fw: :133-136);
 * - `'not-stored'` — auto-add off for its type or over the hop limit: NEW_ADVERT (fw: :158-172);
 * - `'contacts-full'` — no slot (and no overwrite): NEW_ADVERT + CONTACTS_FULL (fw: :174-182);
 * - `'added'` — stored in a free or overwritten slot: [CONTACT_DELETED +] ADVERT (fw: :174, :184-200);
 * - `'updated'` — an existing contact refreshed: ADVERT (fw: :189-200).
 */
export type AdvertOutcome = 'invalid' | 'replay' | 'not-stored' | 'contacts-full' | 'added' | 'updated';

/** `MockRadio.hears(node, opts)`. */
export interface HearsOptions {
  /**
   * How the radio treats the node when it is not yet a contact. `'auto-add'`: as with auto-add on for its type —
   * stored, PUSH_ADVERT (0x80). `'new-advert'`: as in manual-add mode — PUSH_NEW_ADVERT (0x8A), not stored.
   * Default: the radio's `manualAddContacts` / `autoaddConfig` prefs. The `autoaddMaxHops` limit and a full
   * contacts table apply in every mode. `'new-advert'` throws for a node that is already a contact (firmware
   * always updates a stored contact and pushes PUSH_ADVERT).
   */
  as?: 'auto-add' | 'new-advert';
  /** Advert timestamp: absolute unix seconds, or a Duration relative to the node's RTC (`'5s'`). Default: node RTC now. */
  timestamp?: number | Duration;
  /**
   * Relays the flood passed through, in order from the advertiser (default none: heard direct). Each adds the
   * relay's public-key prefix to the path, at the advertiser's flood path-hash size — what the radio caches for
   * GET_ADVERT_PATH and counts against `autoaddMaxHops`.
   */
  via?: NodeRef[];
  /** RX SNR in dB (LOG_RX_DATA). Default 10. */
  snr?: number;
  /** RX RSSI in dBm (LOG_RX_DATA). Default -70. */
  rssi?: number;
}

/**
 * Radio-side implementations of the Mesh hooks, split by payload. MockRadio resolves the peer/channel
 * (`searchPeersByHash` over `state.contacts`, `searchChannelsByHash` over `state.channels`) and calls these.
 * Each `src/radio/receive/<payload>.ts` exports `export const receivers: RadioReceivers = { … }` with only the
 * members it owns; `src/radio/receive/index.ts` merges them (duplicate member = throw at load).
 */
export interface RadioReceivers {
  /**
   * fw: helpers-BaseChatMesh.cpp:122-201 onAdvertRecv + companion_radio-MyMesh.cpp:358-393 onDiscoveredContact.
   * `opts` is set only for an advert injected by `MockRadio.hears()`; the returned outcome (optional for overrides)
   * lets `hears()` report an advert that was ignored.
   */
  advert?: (
    ctx: RadioCoreContext,
    inbound: InboundPacket,
    advert: AdvertRecv,
    opts?: AdvertRecvOptions,
    // biome-ignore lint/suspicious/noConfusingVoidType: overrides written before the outcome existed return void
  ) => AdvertOutcome | void;
  /** Keyed by payload type name. `data` is padded plaintext; `secret` the contact's ECDH secret. */
  peerData?: {
    readonly [T in PeerDataType]?: (
      ctx: RadioCoreContext,
      inbound: InboundPacket,
      from: ContactEntry,
      secret: Uint8Array,
      data: Uint8Array,
    ) => void;
  };
  /** fw: helpers-BaseChatMesh.cpp:341-370 + companion_radio-MyMesh.cpp:779-808. Return value = send reciprocal path. */
  peerPath?: (
    ctx: RadioCoreContext,
    inbound: InboundPacket,
    from: ContactEntry,
    secret: Uint8Array,
    path: PathRecv,
  ) => boolean;
  /** fw: helpers-BaseChatMesh.cpp:410-449. */
  groupData?: {
    readonly [T in GroupDataType]?: (
      ctx: RadioCoreContext,
      inbound: InboundPacket,
      channel: ChannelEntry,
      data: Uint8Array,
    ) => void;
  };
  /** fw: helpers-BaseChatMesh.cpp:372-383 onAckRecv → companion_radio-MyMesh.cpp:417-437 processAck. */
  ack?: (ctx: RadioCoreContext, inbound: InboundPacket, ackCrc: number) => void;
  /** M3. */
  anonData?: (
    ctx: RadioCoreContext,
    inbound: InboundPacket,
    secret: Uint8Array,
    senderPublicKey: Uint8Array,
    data: Uint8Array,
  ) => void;
  /** M3. fw: companion_radio-MyMesh.cpp:846-876. */
  trace?: (ctx: RadioCoreContext, inbound: InboundPacket, trace: TraceRecv) => void;
  /** fw: companion_radio-MyMesh.cpp:810-830. */
  control?: (ctx: RadioCoreContext, inbound: InboundPacket) => void;
  /** fw: companion_radio-MyMesh.cpp:832-844. */
  rawData?: (ctx: RadioCoreContext, inbound: InboundPacket) => void;
}

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

export type RadioEvents = BaseNodeEvents & {
  /** Every logged frame, both directions. */
  frame: (entry: FrameLogEntry) => void;
  connect: (conn: ClientConnection) => void;
  disconnect: (conn: ClientConnection, reason?: string) => void;
  /** Mirror of world warnings whose source is this radio. */
  warning: (message: string, details?: unknown) => void;
  /** REBOOT / FACTORY_RESET: clients were dropped and RAM state reset (emitted after the reset). */
  reboot: (reason: 'reboot' | 'factory-reset') => void;
};
