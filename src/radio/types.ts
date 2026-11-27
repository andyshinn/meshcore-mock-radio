/**
 * MockRadio contracts (docs/M2-CONTRACTS.md §3): profile, options, state records, the frame log,
 * command handlers and on-air receivers.
 *
 * Type-only module: no runtime code.
 */
import type { Duration } from '../clock/types.js';
import type { FloodScope, TelemetryModes } from '../codec/device.js';
import type { Command, CommandOf, CommandType, Frame, FrameType } from '../codec/index.js';
import type { CMD_ALIASES, CmdAlias, PushName } from '../constants/companion.js';
import type { AdvertRecv, ChannelInput, InboundPacket, PathRecv, TraceRecv } from '../mesh/types.js';
import type { ClientConnection } from '../transports/types.js';
import type { BaseNodeEvents, NodeOptions } from '../world/types.js';
import type { RadioContext, RadioCoreContext } from './context.js';

// ---------------------------------------------------------------------------------------------
// Profile (DESIGN §10; full profile system is M4)
// ---------------------------------------------------------------------------------------------

export interface RadioProfile {
  /** e.g. `'fw-1.18'`. */
  readonly id: string;
  /** FIRMWARE_VER_CODE (fw: companion_radio-MyMesh.h:7). Drives `CodecContext.fwVerCode`. */
  readonly fwVerCode: number;
  /** DEVICE_INFO version string, e.g. `'v1.18.0'` (fw: companion_radio-MyMesh.h:14). */
  readonly fwVersion: string;
  /** DEVICE_INFO build date (fw: companion_radio-MyMesh.h:10). */
  readonly buildDate: string;
  /** DEVICE_INFO manufacturer (`board.getManufacturerName()`); a neutral mock string by default. */
  readonly manufacturer: string;
  /** MAX_CONTACTS build flag (DEVICE_INFO reports /2). */
  readonly maxContacts: number;
  /** MAX_GROUP_CHANNELS build flag. */
  readonly maxGroupChannels: number;
  /** OFFLINE_QUEUE_SIZE (fw: companion_radio-MyMesh.h:61-63, default 16). */
  readonly offlineQueueSize: number;
  /** MAX_LORA_TX_POWER (SELF_INFO byte 3, SET_RADIO_TX_POWER upper bound). */
  readonly maxTxPowerDbm: number;
  /** Commands this firmware has; others → ERR UNSUPPORTED_CMD. Undefined = every command the codec knows. */
  readonly commands?: ReadonlySet<CommandType>;
  /**
   * `ENABLE_PRIVATE_KEY_EXPORT` build flag (fw: companion_radio-MyMesh.cpp:1529-1535): false → EXPORT_PRIVATE_KEY
   * replies DISABLED. Undefined = enabled (the shared companion build env sets it, upstream platformio.ini:34).
   */
  readonly privateKeyExport?: boolean;
  /** `ENABLE_PRIVATE_KEY_IMPORT` build flag (fw: companion_radio-MyMesh.cpp:1538-1554). Undefined = enabled. */
  readonly privateKeyImport?: boolean;
  /**
   * `ALLOWED_REPEAT_FREQ_RANGE` build flag as `[lower, upper]` kHz pairs (fw: companion_radio-MyMesh.cpp:1032-1048).
   * Undefined = the source defaults (`COMPANION_DEFAULTS.ALLOWED_REPEAT_FREQ_RANGES_KHZ`).
   */
  readonly repeatFreqRangesKhz?: readonly (readonly [number, number])[];
}

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

/** NodePrefs subset the mock models (fw: companion_radio-NodePrefs.h:15-50). Degrees/MHz/kHz like firmware floats. */
export interface RadioPrefs {
  /** char node_name[32]; default = hex of the first 4 pubkey bytes (fw: companion_radio-MyMesh.cpp:962-965). */
  nodeName: string;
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
  /** Default id `'radio'`. */
  id?: string;
  /** Initial channel table from index 0. Default `['Public']` (fw: companion_radio-MyMesh.cpp:1002). */
  channels?: ChannelInput[];
  prefs?: Partial<RadioPrefs>;
  limits?: Partial<RadioLimits>;
  battery?: Partial<BatteryInfo>;
  /**
   * Settings the board's SensorManager exposes through GET/SET_CUSTOM_VAR(S), name → value. Only these names
   * can be set (the base SensorManager has none, so SET_CUSTOM_VAR replies ILLEGAL_ARG —
   * fw: helpers-SensorManager.h:22-25, companion_radio-MyMesh.cpp:1867-1891). Default none.
   */
  customVars?: Record<string, string>;
}

// ---------------------------------------------------------------------------------------------
// State records (RadioState holds these; see state.ts)
// ---------------------------------------------------------------------------------------------

/** `ContactInfo` (fw: helpers-ContactInfo.h:8-37). */
export interface ContactEntry {
  publicKey: Uint8Array;
  /** ≤ 31 UTF-8 bytes. */
  name: string;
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
  /** 32-byte buffer as firmware stores it (16-byte PSK zero-padded). */
  secret: Uint8Array;
  hash: number;
}

/** fw: companion_radio-MyMesh.h:75-81 AdvertPath. */
export interface AdvertPathEntry {
  /** First 7 pubkey bytes. */
  pubkeyPrefix: Uint8Array;
  name: string;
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
}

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

/**
 * Recursive partial used for matching: Uint8Array fields compare byte-wise, plain objects recursively,
 * arrays element-wise with equal length, everything else with `Object.is`.
 */
export type DeepPartial<T> = T extends Uint8Array
  ? Uint8Array
  : T extends readonly (infer U)[]
    ? readonly DeepPartial<U>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;

/** A partial to match, or a predicate. */
export type Matcher<T> = DeepPartial<T> | ((value: T) => boolean);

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

/**
 * Radio-side implementations of the Mesh hooks, split by payload. MockRadio resolves the peer/channel
 * (`searchPeersByHash` over `state.contacts`, `searchChannelsByHash` over `state.channels`) and calls these.
 * Each `src/radio/receive/<payload>.ts` exports `export const receivers: RadioReceivers = { … }` with only the
 * members it owns; `src/radio/receive/index.ts` merges them (duplicate member = throw at load).
 */
export interface RadioReceivers {
  /** fw: helpers-BaseChatMesh.cpp:122-201 onAdvertRecv + companion_radio-MyMesh.cpp:358-393 onDiscoveredContact. */
  advert?: (ctx: RadioCoreContext, inbound: InboundPacket, advert: AdvertRecv) => void;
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
