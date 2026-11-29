/**
 * Companion codec, feature "device": handshake, self/device info, time, prefs, radio, tuning, other
 * params, auto-add, custom vars, flood scope, path-hash mode, repeat freqs, stats, battery,
 * reboot/reset, pin, private key, signing, has-connection, local CLI, generic OK/ERR/DISABLED.
 *
 * Authority: firmware companion-v1.18.0, `MyMesh::handleCmdFrame` (fw: companion_radio-MyMesh.cpp:1055-2062).
 * Ownership and layouts: docs/CODEC-PLAN.md.
 *
 * Conventions used throughout this file:
 * - Command `decode` mirrors how firmware reads `cmd_frame`: a failed branch guard throws
 *   `CodecError.unsupported()` (the frame falls through to `ERR_CODE_UNSUPPORTED_CMD`,
 *   fw: companion_radio-MyMesh.cpp:2059-2060); branches without a guard zero-fill missing fixed fields
 *   (firmware would read stale buffer bytes). Stateless, profile-independent argument checks that
 *   firmware performs before any side effect throw `CodecError.illegalArg()` here; checks that depend on
 *   radio state or profile (clock, repeat ranges, MAX_LORA_TX_POWER, key validity, …) are radio behaviour.
 * - Optional trailing command fields are `undefined` when absent so that bytes round-trip exactly; the
 *   default firmware applies is documented on each field.
 * - Frame `encode` mirrors how firmware writes `out_frame`, including `float` prefs arithmetic
 *   (`Math.fround`) and C truncating casts, so values like `prefs.freq * 1000` come out exactly as on a
 *   device. Frame `decode` is the inverse and throws `CodecError` (no errCode) on short/malformed frames.
 * - Scaled wire integers are exposed in natural units (degrees, MHz, kHz, dB, seconds); each field
 *   documents its wire scaling.
 */

import {
  CMD,
  COMPANION_LIMITS,
  FACTORY_RESET_MAGIC,
  FLOOD_SCOPE_OP,
  isPushCode,
  REBOOT_MAGIC,
  RESP,
  STATS_TYPE,
} from '../constants/companion.js';
import { cStringBytes, lossyBytes } from '../packet/text.js';
import type { ByteReader, ByteWriter } from '../util/bytes.js';
import { emptyFrame, requireBytes, rssiToWire, snrFromWire, snrToWire, zeroFilledReader } from './common.js';
import { CodecError } from './errors.js';
import type { CodecContext, CommandCodec, FrameCodec } from './types.js';

const LIM = COMPANION_LIMITS;

// =============================================================================================
// Shared value types
// =============================================================================================

/**
 * Telemetry permission modes, each 2 bits (TELEM_MODE), packed on the wire as `env << 4 | loc << 2 | base`.
 * fw: companion_radio-MyMesh.cpp:1101-1102 (SELF_INFO), :1491-1493 (SET_OTHER_PARAMS)
 */
export interface TelemetryModes {
  base: number;
  loc: number;
  env: number;
}

/** Inclusive client-repeat frequency range, in kHz (firmware compares kHz). fw: companion_radio-MyMesh.cpp:1029-1045 */
export interface RepeatFreqRange {
  lowerKhz: number;
  upperKhz: number;
}

/** Default flood scope: region name (1..30 bytes) and 128-bit transport key. fw: companion_radio-NodePrefs.h:48-49 */
export interface FloodScope {
  name: string;
  /**
   * The raw name bytes (firmware strcpy's / memcpy's them, fw: companion_radio-MyMesh.cpp:1993, :2009). Decode sets
   * it only when the bytes do not survive a UTF-8 round trip through `name`; encode writes it instead of `name`.
   */
  nameBytes?: Uint8Array;
  key: Uint8Array;
}

// =============================================================================================
// Commands (client → radio)
// =============================================================================================

/** fw: companion_radio-MyMesh.cpp:1076-1080 — guard len >= 8; `cmd_frame[1..7]` reserved. */
export interface AppStartCommand {
  type: 'APP_START';
  /** Bytes 1..7, "reserved future" (meshcore-ts puts an app version in byte 1). Encode default: zeros. */
  reserved?: Uint8Array;
  /** Bytes 8.., NUL-terminated by firmware at `len` (fw: companion_radio-MyMesh.cpp:1080). */
  appName: string;
}
export interface GetDeviceTimeCommand {
  type: 'GET_DEVICE_TIME';
}
/** fw: companion_radio-MyMesh.cpp:1287-1289 — guard len >= 5. Going backwards → ILLEGAL_ARG (radio: needs clock). */
export interface SetDeviceTimeCommand {
  type: 'SET_DEVICE_TIME';
  epochSecs: number;
}
/** fw: companion_radio-MyMesh.cpp:1297-1305 — no guard. */
export interface SendSelfAdvertCommand {
  type: 'SEND_SELF_ADVERT';
  /** Optional byte 1: firmware floods only when it is exactly 1, else zero-hop. Absent → zero-hop. */
  flood?: boolean;
}
/** fw: companion_radio-MyMesh.cpp:1259-1263 — guard len >= 2. */
export interface SetAdvertNameCommand {
  type: 'SET_ADVERT_NAME';
  /**
   * Decoded as firmware stores it: at most `sizeof(node_name) - 1` = 31 bytes (fw: companion_radio-MyMesh.cpp:1261),
   * then read as a C string. A multi-byte UTF-8 character split at byte 31 decodes to U+FFFD.
   * Encode writes the full name (clients may send more; firmware truncates).
   */
  name: string;
  /**
   * The raw stored bytes (≤ 31, up to the NUL) — firmware memcpy's them into `node_name` unchanged
   * (fw: companion_radio-MyMesh.cpp:1262) and echoes them in SELF_INFO. Decode sets it only when the bytes do not
   * survive a UTF-8 round trip through `name` (e.g. that split character); encode writes it instead of `name`.
   */
  nameBytes?: Uint8Array;
}
/** fw: companion_radio-MyMesh.cpp:1424-1437 — no guard. Range/repeat checks → ILLEGAL_ARG are radio behaviour. */
export interface SetRadioParamsCommand {
  type: 'SET_RADIO_PARAMS';
  /** MHz. Wire: `freq` u32 in kHz (MHz × 1000); firmware range-checks the kHz integer (150000..2500000). */
  freqMhz: number;
  /** kHz. Wire: `bw` u32 in Hz (kHz × 1000); firmware range-checks the Hz integer (7000..500000). */
  bwKhz: number;
  sf: number;
  cr: number;
  /** Optional byte 11 (FIRMWARE_VER_CODE 9+): client repeat. Absent → firmware uses 0 (off). fw: companion_radio-MyMesh.cpp:1434-1437 */
  repeat?: boolean;
}
/** fw: companion_radio-MyMesh.cpp:1460-1462 — no guard. Range check (-9..MAX_LORA_TX_POWER) is radio behaviour. */
export interface SetRadioTxPowerCommand {
  type: 'SET_RADIO_TX_POWER';
  /** int8 dBm. */
  txPowerDbm: number;
}
/** fw: companion_radio-MyMesh.cpp:1266-1280 — guard len >= 9; out-of-range → ILLEGAL_ARG (thrown by decode). */
export interface SetAdvertLatLonCommand {
  type: 'SET_ADVERT_LATLON';
  /** Degrees. Wire: int32 degrees × 1e6; firmware stores `(double)lat / 1000000.0` (fw: companion_radio-MyMesh.cpp:1274). */
  lat: number;
  /** Degrees. Wire: int32 degrees × 1e6. */
  lon: number;
  /** Optional raw int32 (len >= 13), "for FUTURE support" — read and ignored by firmware. fw: companion_radio-MyMesh.cpp:1270-1272 */
  alt?: number;
}
/** fw: companion_radio-MyMesh.cpp:1512 — guard `memcmp(&cmd_frame[1], "reboot", 6) == 0`. No reply. */
export interface RebootCommand {
  type: 'REBOOT';
}
export interface GetBattAndStorageCommand {
  type: 'GET_BATT_AND_STORAGE';
}
/** fw: companion_radio-MyMesh.cpp:1470-1480 — no guard. */
export interface SetTuningParamsCommand {
  type: 'SET_TUNING_PARAMS';
  /** Wire: u32 `rx_delay_base × 1000`; firmware stores `(float)rx / 1000.0f`. */
  rxDelayBase: number;
  /** Wire: u32 `airtime_factor × 1000`; firmware stores `(float)af / 1000.0f`. */
  airtimeFactor: number;
}
/** fw: companion_radio-MyMesh.cpp:1056-1057 — guard len >= 2. */
export interface DeviceQueryCommand {
  type: 'DEVICE_QUERY';
  /** Protocol version the app understands (`app_target_ver`); >= 3 selects V3 message frames. */
  appTargetVer: number;
}
export interface ExportPrivateKeyCommand {
  type: 'EXPORT_PRIVATE_KEY';
}
/** fw: companion_radio-MyMesh.cpp:1537 — guard len >= 65. Key validation (ILLEGAL_ARG) is radio behaviour. */
export interface ImportPrivateKeyCommand {
  type: 'IMPORT_PRIVATE_KEY';
  /** 64-byte expanded Ed25519 private key. */
  privateKey: Uint8Array;
}
/** fw: companion_radio-MyMesh.cpp:1741 — guard len >= 1 + PUB_KEY_SIZE. */
export interface HasConnectionCommand {
  type: 'HAS_CONNECTION';
  publicKey: Uint8Array;
}
export interface SignStartCommand {
  type: 'SIGN_START';
}
/** fw: companion_radio-MyMesh.cpp:1793 — guard len > 1. */
export interface SignDataCommand {
  type: 'SIGN_DATA';
  data: Uint8Array;
}
export interface SignFinishCommand {
  type: 'SIGN_FINISH';
}
/** fw: companion_radio-MyMesh.cpp:1839-1849 — guard len >= 5; not 0 and not 6 digits → ILLEGAL_ARG (thrown by decode). */
export interface SetDevicePinCommand {
  type: 'SET_DEVICE_PIN';
  pin: number;
}
/** fw: companion_radio-MyMesh.cpp:1488-1503 — no guard; each trailing byte optional (v5+). Absent → pref unchanged. */
export interface SetOtherParamsCommand {
  type: 'SET_OTHER_PARAMS';
  manualAddContacts: number;
  /** Optional byte 2 (len >= 3). Firmware keeps 2 bits of each. */
  telemetryModes?: TelemetryModes;
  /** Optional byte 3 (len >= 4); requires `telemetryModes`. */
  advertLocPolicy?: number;
  /** Optional byte 4 (len >= 5); requires `advertLocPolicy`. */
  multiAcks?: number;
}
export interface GetCustomVarsCommand {
  type: 'GET_CUSTOM_VARS';
}
/** fw: companion_radio-MyMesh.cpp:1867-1891 — guard len >= 4; no ':' → ILLEGAL_ARG (thrown by decode). */
export interface SetCustomVarCommand {
  type: 'SET_CUSTOM_VAR';
  /** Text before the first ':'. */
  name: string;
  /** Text after the first ':' (may itself contain ':'). Unknown name → ILLEGAL_ARG is radio behaviour. */
  value: string;
}
export interface GetTuningParamsCommand {
  type: 'GET_TUNING_PARAMS';
}
/** fw: companion_radio-MyMesh.cpp:1965 — guard `memcmp(&cmd_frame[1], "reset", 5) == 0`. */
export interface FactoryResetCommand {
  type: 'FACTORY_RESET';
}
/** fw: companion_radio-MyMesh.cpp:1978-1988 — guard len >= 2 and byte 1 ∈ {0, 1 (ver 12+)}. */
export interface SetFloodScopeKeyCommand {
  type: 'SET_FLOOD_SCOPE_KEY';
  /** FLOOD_SCOPE_OP: 0 = set key / reset, 1 = force un-scoped floods. */
  op: number;
  /** op 0 only: 16-byte key when len >= 18; absent → reset to no override. fw: companion_radio-MyMesh.cpp:1979-1983 */
  key?: Uint8Array;
}
/** fw: companion_radio-MyMesh.cpp:1914-1915 — guard len >= 2; unknown sub-type → ILLEGAL_ARG (thrown by decode). */
export interface GetStatsCommand {
  type: 'GET_STATS';
  /** STATS_TYPE */
  statsType: number;
}
/** fw: companion_radio-MyMesh.cpp:2023-2028 — no guard. */
export interface SetAutoaddConfigCommand {
  type: 'SET_AUTOADD_CONFIG';
  /** AUTO_ADD bitmask. */
  config: number;
  /** Optional byte 2 (len >= 3); decode applies firmware's clamp `min(b, 64)` (fw: companion_radio-MyMesh.cpp:2026). Absent → unchanged. */
  maxHops?: number;
}
export interface GetAutoaddConfigCommand {
  type: 'GET_AUTOADD_CONFIG';
}
export interface GetAllowedRepeatFreqCommand {
  type: 'GET_ALLOWED_REPEAT_FREQ';
}
/** fw: companion_radio-MyMesh.cpp:1504-1506 — guard byte 1 == 0 and len >= 3; mode >= 3 → ILLEGAL_ARG (thrown by decode). */
export interface SetPathHashModeCommand {
  type: 'SET_PATH_HASH_MODE';
  /** PATH_HASH_MODE (hash size − 1). Byte 1 is a reserved 0. */
  mode: number;
}
/**
 * fw: companion_radio-MyMesh.cpp:1989-2005 — len >= 1+31+16 sets `name b[31]` + `key b[16]`, where the name is
 * the C string at byte 1 and must be 1..30 bytes (else ILLEGAL_ARG, thrown by decode); shorter frames clear it.
 */
export interface SetDefaultFloodScopeCommand {
  type: 'SET_DEFAULT_FLOOD_SCOPE';
  /** Absent → clear the default scope. */
  scope?: FloodScope;
}
export interface GetDefaultFloodScopeCommand {
  type: 'GET_DEFAULT_FLOOD_SCOPE';
}
/** fw: companion_radio-MyMesh.cpp:1118-1122 — guard len >= 3; v14+ only (fw-1.17 replies UNSUPPORTED_CMD). */
export interface RunCliCommandCommand {
  type: 'RUN_CLI_COMMAND';
  /** C string from byte 1 (firmware NUL-terminates at `len`). */
  command: string;
  /**
   * The raw C-string bytes of the command. Firmware parses the `char*` as bytes (`set name` stores them unchanged,
   * fw: companion_radio-MyMesh.cpp:1120-1125, :2112). Decode sets it only when the bytes do not survive a UTF-8
   * round trip through `command`; encode writes it instead of `command`.
   */
  commandBytes?: Uint8Array;
}

export type DeviceCommand =
  | AppStartCommand
  | GetDeviceTimeCommand
  | SetDeviceTimeCommand
  | SendSelfAdvertCommand
  | SetAdvertNameCommand
  | SetRadioParamsCommand
  | SetRadioTxPowerCommand
  | SetAdvertLatLonCommand
  | RebootCommand
  | GetBattAndStorageCommand
  | SetTuningParamsCommand
  | DeviceQueryCommand
  | ExportPrivateKeyCommand
  | ImportPrivateKeyCommand
  | HasConnectionCommand
  | SignStartCommand
  | SignDataCommand
  | SignFinishCommand
  | SetDevicePinCommand
  | SetOtherParamsCommand
  | GetCustomVarsCommand
  | SetCustomVarCommand
  | GetTuningParamsCommand
  | FactoryResetCommand
  | SetFloodScopeKeyCommand
  | GetStatsCommand
  | SetAutoaddConfigCommand
  | GetAutoaddConfigCommand
  | GetAllowedRepeatFreqCommand
  | SetPathHashModeCommand
  | SetDefaultFloodScopeCommand
  | GetDefaultFloodScopeCommand
  | RunCliCommandCommand;

// =============================================================================================
// Frames (radio → client)
// =============================================================================================

/** fw: companion_radio-MyMesh.cpp:153-156 */
export interface OkFrame {
  type: 'OK';
}
/** fw: companion_radio-MyMesh.cpp:158-162 */
export interface ErrFrame {
  type: 'ERR';
  /** ERR_CODE */
  errCode: number;
}
/** fw: companion_radio-MyMesh.cpp:165-169 */
export interface DisabledFrame {
  type: 'DISABLED';
}
/** fw: companion_radio-MyMesh.cpp:1083-1116 (reply to APP_START). */
export interface SelfInfoFrame {
  type: 'SELF_INFO';
  /** ADV_TYPE; firmware always writes ADV_TYPE_CHAT. */
  advType: number;
  /** int8 `prefs.tx_power_dbm`. */
  txPowerDbm: number;
  /** u8 MAX_LORA_TX_POWER. */
  maxTxPowerDbm: number;
  publicKey: Uint8Array;
  /** Degrees. Wire: int32 `(int32_t)(node_lat * 1000000.0)` — truncating, as firmware does. */
  lat: number;
  /** Degrees. Wire: int32 `(int32_t)(node_lon * 1000000.0)`. */
  lon: number;
  /** "new v7+" (a reserved 0 before). */
  multiAcks: number;
  /** ADVERT_LOC */
  advertLocPolicy: number;
  /** "v5+" */
  telemetryModes: TelemetryModes;
  manualAddContacts: number;
  /** MHz (`float prefs.freq`). Wire: u32 `prefs.freq * 1000` (kHz), computed in float and truncated. */
  freqMhz: number;
  /** kHz (`float prefs.bw`). Wire: u32 `prefs.bw * 1000` (Hz), computed in float and truncated. */
  bwKhz: number;
  sf: number;
  cr: number;
  /** `strlen(prefs.node_name)` bytes, no terminator; encode truncates to 31 bytes (char[32]). */
  name: string;
  /**
   * The raw `node_name` bytes (memcpy, fw: companion_radio-MyMesh.cpp:1114-1116). Decode sets it only when the bytes
   * do not survive a UTF-8 round trip through `name`; encode writes it instead of `name` (cut to 31 bytes).
   */
  nameBytes?: Uint8Array;
}
/** fw: companion_radio-MyMesh.cpp:1283-1286 */
export interface CurrTimeFrame {
  type: 'CURR_TIME';
  epochSecs: number;
}
/** fw: companion_radio-MyMesh.cpp:1518-1527 */
export interface BattAndStorageFrame {
  type: 'BATT_AND_STORAGE';
  batteryMv: number;
  storageUsedKb: number;
  storageTotalKb: number;
}
/** fw: companion_radio-MyMesh.cpp:1058-1075 (reply to DEVICE_QUERY). */
export interface DeviceInfoFrame {
  type: 'DEVICE_INFO';
  /** FIRMWARE_VER_CODE */
  fwVerCode: number;
  /** Wire: u8 `MAX_CONTACTS / 2` (v3+); decode gives byte × 2, encode writes `floor(n / 2)`. */
  maxContacts: number;
  /** u8 MAX_GROUP_CHANNELS (v3+). */
  maxGroupChannels: number;
  /** u32 `prefs.ble_pin`. */
  blePin: number;
  /** 12-byte field, `memset(0)` + `strcpy` (may fill all 12 bytes, no NUL). */
  buildDate: string;
  /** 40-byte field, `strzcpy` (≤ 39 bytes, NUL-padded). */
  manufacturer: string;
  /** 20-byte field, `strzcpy` (≤ 19 bytes, NUL-padded). */
  fwVersion: string;
  /** v9+ (written when ctx.fwVerCode >= 9): `prefs.isRepeatEn()`. Absent in shorter frames. */
  clientRepeat?: boolean;
  /** v10+ (written when ctx.fwVerCode >= 10): PATH_HASH_MODE. Absent in shorter frames. */
  pathHashMode?: number;
}
/** fw: companion_radio-MyMesh.cpp:1529-1533 */
export interface PrivateKeyFrame {
  type: 'PRIVATE_KEY';
  privateKey: Uint8Array;
}
/** fw: companion_radio-MyMesh.cpp:1782-1786 — `reserved u8` (0) then `max_len u32`. */
export interface SignStartFrame {
  type: 'SIGN_START';
  /** MAX_SIGN_DATA_LEN (8192). */
  maxLen: number;
}
/** fw: companion_radio-MyMesh.cpp:1803-1809 */
export interface SignatureFrame {
  type: 'SIGNATURE';
  signature: Uint8Array;
}
/**
 * fw: companion_radio-MyMesh.cpp:1854-1866 — `name:value` pairs joined by ','. Firmware stops appending once
 * the text reaches 140 bytes (checked before each pair), so encode drops later pairs the same way.
 * Decode splits on ',' then on the first ':' (values containing ',' cannot round-trip — same as on a device).
 */
export interface CustomVarsFrame {
  type: 'CUSTOM_VARS';
  vars: { name: string; value: string }[];
}
/** fw: companion_radio-MyMesh.cpp:1481-1487 */
export interface TuningParamsFrame {
  type: 'TUNING_PARAMS';
  /** Wire: u32 `prefs.rx_delay_base * 1000` (float math, truncated). */
  rxDelayBase: number;
  /** Wire: u32 `prefs.airtime_factor * 1000` (float math, truncated). */
  airtimeFactor: number;
}
/** fw: companion_radio-MyMesh.cpp:1916-1927 */
export interface StatsCoreFrame {
  type: 'STATS';
  statsType: typeof STATS_TYPE.CORE;
  batteryMv: number;
  /** `millis / 1000` */
  uptimeSecs: number;
  errFlags: number;
  /** u8 outbound queue length. */
  queueLen: number;
}
/** fw: companion_radio-MyMesh.cpp:1928-1942 */
export interface StatsRadioFrame {
  type: 'STATS';
  statsType: typeof STATS_TYPE.RADIO;
  /** int16 dBm. */
  noiseFloor: number;
  /** int8 dBm (`(int8_t)getLastRSSI()`). */
  lastRssi: number;
  /** dB. Wire: int8 `(int8_t)(snr * 4)` — truncating, 0.25 dB steps. */
  lastSnr: number;
  txAirSecs: number;
  rxAirSecs: number;
}
/** fw: companion_radio-MyMesh.cpp:1943-1961 */
export interface StatsPacketsFrame {
  type: 'STATS';
  statsType: typeof STATS_TYPE.PACKETS;
  recv: number;
  sent: number;
  sentFlood: number;
  sentDirect: number;
  recvFlood: number;
  recvDirect: number;
  recvErrors: number;
}
export type StatsFrame = StatsCoreFrame | StatsRadioFrame | StatsPacketsFrame;
/** fw: companion_radio-MyMesh.cpp:2030-2035 */
export interface AutoaddConfigFrame {
  type: 'AUTOADD_CONFIG';
  config: number;
  maxHops: number;
}
/**
 * fw: companion_radio-MyMesh.cpp:2036-2044 — `{lower u32, upper u32}` kHz pairs while `i + 8 < sizeof(out_frame)`
 * (out_frame is MAX_FRAME_SIZE + 1, fw: companion_radio-MyMesh.h:268), so at most 21 ranges.
 */
export interface AllowedRepeatFreqFrame {
  type: 'ALLOWED_REPEAT_FREQ';
  ranges: RepeatFreqRange[];
}
/** fw: companion_radio-MyMesh.cpp:2006-2013 — 31-byte name + 16-byte key, or empty body when no default scope. */
export interface DefaultFloodScopeFrame {
  type: 'DEFAULT_FLOOD_SCOPE';
  /** Absent → no default scope (encode also writes the empty form for an empty name, as firmware does). */
  scope?: FloodScope;
}
/** fw: companion_radio-MyMesh.cpp:1124-1130 — v14+. `strlen(reply_buf)` bytes; reply_buf is char[166] (fw: companion_radio-MyMesh.h:259). */
export interface CliReplyFrame {
  type: 'CLI_REPLY';
  reply: string;
  /**
   * The raw `reply_buf` bytes (memcpy, fw: companion_radio-MyMesh.cpp:1129), e.g. `get name` of a node name that is
   * not valid UTF-8. Decode sets it only when the bytes do not survive a UTF-8 round trip through `reply`; encode
   * writes it instead of `reply` (cut to 165 bytes).
   */
  replyBytes?: Uint8Array;
}

export type DeviceFrame =
  | OkFrame
  | ErrFrame
  | DisabledFrame
  | SelfInfoFrame
  | CurrTimeFrame
  | BattAndStorageFrame
  | DeviceInfoFrame
  | PrivateKeyFrame
  | SignStartFrame
  | SignatureFrame
  | CustomVarsFrame
  | TuningParamsFrame
  | StatsFrame
  | AutoaddConfigFrame
  | AllowedRepeatFreqFrame
  | DefaultFloodScopeFrame
  | CliReplyFrame;

// =============================================================================================
// Helpers
// =============================================================================================

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Command guard: body (bytes after the code) must be at least `n` bytes, else UNSUPPORTED_CMD. */
function guardLen(r: ByteReader, n: number, type: string): void {
  if (r.remaining < n) {
    throw CodecError.unsupported(`${type}: need >= ${n + 1} byte frame, got ${r.remaining + 1}`);
  }
}

/** Frame decode: require `n` more bytes. */
function need(r: ByteReader, n: number, type: string): void {
  if (r.remaining < n) throw new CodecError(`${type}: frame too short (need ${n} more byte(s), have ${r.remaining})`);
}

/** UTF-8 decode up to the first NUL (C string semantics). */
function cString(b: Uint8Array): string {
  const nul = b.indexOf(0);
  return dec.decode(nul >= 0 ? b.subarray(0, nul) : b);
}

/** `{ [key]: bytes }` when the bytes do not survive a UTF-8 round trip (see `lossyBytes`), else `{}`. */
function lossyField<K extends string>(key: K, raw: Uint8Array): { [P in K]?: Uint8Array } {
  const b = lossyBytes(raw);
  return (b ? { [key]: b } : {}) as { [P in K]?: Uint8Array };
}

/** UTF-8 encode and cut to at most `max` bytes (byte-level, like a C buffer). */
function utf8Max(s: string, max: number): Uint8Array {
  const b = enc.encode(s);
  return b.length > max ? b.subarray(0, max) : b;
}

/** C `(uint32_t)(float_pref * 1000)`: float multiply, then truncate (saturating, as ARM VCVT does). */
function floatPrefTimes1000(v: number): number {
  const f = Math.fround(Math.fround(v) * 1000);
  if (!(f > 0)) return 0;
  return f >= 0xffffffff ? 0xffffffff : Math.trunc(f);
}

/** C `(int32_t)(double * 1000000.0)`: truncate toward zero, saturating. */
function degToE6Trunc(deg: number): number {
  const v = Math.trunc(deg * 1_000_000);
  return Math.max(-0x80000000, Math.min(0x7fffffff, v));
}

/** Client-side scaling (as meshcore-ts does): round to the nearest integer. */
function roundU32(v: number): number {
  return Math.round(v) >>> 0;
}

function telemetryByte(t: TelemetryModes): number {
  return ((t.env & 3) << 4) | ((t.loc & 3) << 2) | (t.base & 3);
}

function telemetryFromByte(b: number): TelemetryModes {
  return { base: b & 3, loc: (b >> 2) & 3, env: (b >> 4) & 3 };
}

function fwAtLeast(ctx: CodecContext, ver: number): boolean {
  return ctx.fwVerCode >= ver;
}

/** Command types whose only field is `type`. */
type EmptyCommandType = {
  [K in DeviceCommand['type']]: [Exclude<keyof Extract<DeviceCommand, { type: K }>, 'type'>] extends [never] ? K : never;
}[DeviceCommand['type']];

/** Command with an empty body; firmware ignores any trailing bytes. */
function emptyCommand<K extends EmptyCommandType>(type: K): CommandCodec<{ type: K }> {
  return {
    code: CMD[type],
    type,
    decode: () => ({ type }),
    encode: () => {},
  };
}

function frameCodec<T extends DeviceFrame>(
  code: number,
  type: T['type'],
  decode: (r: ByteReader, ctx: CodecContext) => T,
  encode: (f: T, w: ByteWriter, ctx: CodecContext) => void,
): FrameCodec<T> {
  return { code, type, kind: isPushCode(code) ? 'push' : 'response', decode, encode };
}

// =============================================================================================
// Command codecs
// =============================================================================================

export const appStartCodec: CommandCodec<AppStartCommand> = {
  code: CMD.APP_START,
  type: 'APP_START',
  decode(r) {
    guardLen(r, 7, 'APP_START'); // fw: companion_radio-MyMesh.cpp:1076-1077 (len >= 8)
    const reserved = r.bytes(7); // fw: companion_radio-MyMesh.cpp:1078 cmd_frame[1..7] reserved
    return { type: 'APP_START', reserved, appName: cString(r.rest()) }; // fw: companion_radio-MyMesh.cpp:1079-1080
  },
  encode(c, w) {
    w.fixed(c.reserved ?? new Uint8Array(7), 7);
    w.utf8(c.appName);
  },
};

export const getDeviceTimeCodec = emptyCommand('GET_DEVICE_TIME'); // fw: companion_radio-MyMesh.cpp:1281

export const setDeviceTimeCodec: CommandCodec<SetDeviceTimeCommand> = {
  code: CMD.SET_DEVICE_TIME,
  type: 'SET_DEVICE_TIME',
  decode(r) {
    guardLen(r, 4, 'SET_DEVICE_TIME'); // fw: companion_radio-MyMesh.cpp:1287
    return { type: 'SET_DEVICE_TIME', epochSecs: r.u32() }; // fw: companion_radio-MyMesh.cpp:1289
  },
  encode(c, w) {
    w.u32(c.epochSecs);
  },
};

export const sendSelfAdvertCodec: CommandCodec<SendSelfAdvertCommand> = {
  code: CMD.SEND_SELF_ADVERT,
  type: 'SEND_SELF_ADVERT',
  decode(r) {
    if (r.remaining < 1) return { type: 'SEND_SELF_ADVERT' };
    return { type: 'SEND_SELF_ADVERT', flood: r.u8() === 1 }; // fw: companion_radio-MyMesh.cpp:1305
  },
  encode(c, w) {
    if (c.flood !== undefined) w.u8(c.flood ? 1 : 0);
  },
};

export const setAdvertNameCodec: CommandCodec<SetAdvertNameCommand> = {
  code: CMD.SET_ADVERT_NAME,
  type: 'SET_ADVERT_NAME',
  decode(r) {
    guardLen(r, 1, 'SET_ADVERT_NAME'); // fw: companion_radio-MyMesh.cpp:1259
    const raw = r.rest();
    // fw: companion_radio-MyMesh.cpp:1260-1263 — nlen capped at sizeof(node_name) - 1, memcpy'd raw, NUL-terminated
    const stored = cStringBytes(raw.subarray(0, LIM.NODE_NAME_SIZE - 1));
    return { type: 'SET_ADVERT_NAME', name: dec.decode(stored), ...lossyField('nameBytes', stored) };
  },
  encode(c, w) {
    if (c.nameBytes) w.bytes(c.nameBytes);
    else w.utf8(c.name);
  },
};

export const setRadioParamsCodec: CommandCodec<SetRadioParamsCommand> = {
  code: CMD.SET_RADIO_PARAMS,
  type: 'SET_RADIO_PARAMS',
  decode(r) {
    const hasRepeat = r.remaining > 10; // fw: companion_radio-MyMesh.cpp:1435 (len > i, i = 11)
    const p = zeroFilledReader(r, 10); // no guard: fw: companion_radio-MyMesh.cpp:1424
    const freqKhz = p.u32(); // fw: companion_radio-MyMesh.cpp:1427
    const bwHz = p.u32(); // fw: companion_radio-MyMesh.cpp:1430
    const sf = p.u8(); // fw: companion_radio-MyMesh.cpp:1432
    const cr = p.u8(); // fw: companion_radio-MyMesh.cpp:1433
    const cmd: SetRadioParamsCommand = { type: 'SET_RADIO_PARAMS', freqMhz: freqKhz / 1000, bwKhz: bwHz / 1000, sf, cr };
    if (hasRepeat) cmd.repeat = r.u8() !== 0; // fw: companion_radio-MyMesh.cpp:1436, :1447 (repeat != 0)
    return cmd;
  },
  encode(c, w) {
    w.u32(roundU32(c.freqMhz * 1000));
    w.u32(roundU32(c.bwKhz * 1000));
    w.u8(c.sf);
    w.u8(c.cr);
    if (c.repeat !== undefined) w.u8(c.repeat ? 1 : 0);
  },
};

export const setRadioTxPowerCodec: CommandCodec<SetRadioTxPowerCommand> = {
  code: CMD.SET_RADIO_TX_POWER,
  type: 'SET_RADIO_TX_POWER',
  decode(r) {
    return { type: 'SET_RADIO_TX_POWER', txPowerDbm: zeroFilledReader(r, 1).i8() }; // fw: companion_radio-MyMesh.cpp:1461 (no guard)
  },
  encode(c, w) {
    w.i8(c.txPowerDbm);
  },
};

export const setAdvertLatLonCodec: CommandCodec<SetAdvertLatLonCommand> = {
  code: CMD.SET_ADVERT_LATLON,
  type: 'SET_ADVERT_LATLON',
  decode(r) {
    guardLen(r, 8, 'SET_ADVERT_LATLON'); // fw: companion_radio-MyMesh.cpp:1266
    const latE6 = r.i32(); // fw: companion_radio-MyMesh.cpp:1268
    const lonE6 = r.i32(); // fw: companion_radio-MyMesh.cpp:1269
    const cmd: SetAdvertLatLonCommand = { type: 'SET_ADVERT_LATLON', lat: latE6 / 1_000_000, lon: lonE6 / 1_000_000 };
    if (r.remaining >= 4) cmd.alt = r.i32(); // fw: companion_radio-MyMesh.cpp:1270-1272
    // fw: companion_radio-MyMesh.cpp:1273, :1279 — invalid geo coordinate
    if (!(latE6 <= LIM.LAT_MAX_E6 && latE6 >= -LIM.LAT_MAX_E6 && lonE6 <= LIM.LON_MAX_E6 && lonE6 >= -LIM.LON_MAX_E6)) {
      throw CodecError.illegalArg(`SET_ADVERT_LATLON: coordinate out of range (${latE6}, ${lonE6})`);
    }
    return cmd;
  },
  encode(c, w) {
    w.i32(Math.round(c.lat * 1_000_000));
    w.i32(Math.round(c.lon * 1_000_000));
    if (c.alt !== undefined) w.i32(c.alt);
  },
};

function magicCodec<K extends 'REBOOT' | 'FACTORY_RESET'>(type: K, magic: string): CommandCodec<{ type: K }> {
  const m = enc.encode(magic);
  return {
    code: CMD[type],
    type,
    decode(r) {
      // memcmp against the magic with no length check; a short frame cannot match (we have no stale bytes).
      const got = r.bytes(Math.min(m.length, r.remaining));
      if (got.length !== m.length || got.some((b, i) => b !== m[i])) {
        throw CodecError.unsupported(`${type}: missing "${magic}" magic`);
      }
      return { type };
    },
    encode(_c, w) {
      w.bytes(m);
    },
  };
}

export const rebootCodec = magicCodec('REBOOT', REBOOT_MAGIC); // fw: companion_radio-MyMesh.cpp:1512
export const getBattAndStorageCodec = emptyCommand('GET_BATT_AND_STORAGE'); // fw: companion_radio-MyMesh.cpp:1517

export const setTuningParamsCodec: CommandCodec<SetTuningParamsCommand> = {
  code: CMD.SET_TUNING_PARAMS,
  type: 'SET_TUNING_PARAMS',
  decode(r) {
    const p = zeroFilledReader(r, 8); // no guard: fw: companion_radio-MyMesh.cpp:1470
    const rx = p.u32(); // fw: companion_radio-MyMesh.cpp:1473
    const af = p.u32(); // fw: companion_radio-MyMesh.cpp:1475
    return { type: 'SET_TUNING_PARAMS', rxDelayBase: rx / 1000, airtimeFactor: af / 1000 }; // fw: companion_radio-MyMesh.cpp:1477-1478
  },
  encode(c, w) {
    w.u32(roundU32(c.rxDelayBase * 1000));
    w.u32(roundU32(c.airtimeFactor * 1000));
  },
};

export const deviceQueryCodec: CommandCodec<DeviceQueryCommand> = {
  code: CMD.DEVICE_QUERY,
  type: 'DEVICE_QUERY',
  decode(r) {
    guardLen(r, 1, 'DEVICE_QUERY'); // fw: companion_radio-MyMesh.cpp:1056
    return { type: 'DEVICE_QUERY', appTargetVer: r.u8() }; // fw: companion_radio-MyMesh.cpp:1057
  },
  encode(c, w) {
    w.u8(c.appTargetVer);
  },
};

export const exportPrivateKeyCodec = emptyCommand('EXPORT_PRIVATE_KEY'); // fw: companion_radio-MyMesh.cpp:1528

export const importPrivateKeyCodec: CommandCodec<ImportPrivateKeyCommand> = {
  code: CMD.IMPORT_PRIVATE_KEY,
  type: 'IMPORT_PRIVATE_KEY',
  decode(r) {
    guardLen(r, LIM.PRV_KEY_SIZE, 'IMPORT_PRIVATE_KEY'); // fw: companion_radio-MyMesh.cpp:1537 (len >= 65)
    return { type: 'IMPORT_PRIVATE_KEY', privateKey: r.bytes(LIM.PRV_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1543
  },
  encode(c, w) {
    w.bytes(requireBytes('IMPORT_PRIVATE_KEY.privateKey', c.privateKey, LIM.PRV_KEY_SIZE));
  },
};

export const hasConnectionCodec: CommandCodec<HasConnectionCommand> = {
  code: CMD.HAS_CONNECTION,
  type: 'HAS_CONNECTION',
  decode(r) {
    guardLen(r, LIM.PUB_KEY_SIZE, 'HAS_CONNECTION'); // fw: companion_radio-MyMesh.cpp:1741
    return { type: 'HAS_CONNECTION', publicKey: r.bytes(LIM.PUB_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1742
  },
  encode(c, w) {
    w.bytes(requireBytes('HAS_CONNECTION.publicKey', c.publicKey, LIM.PUB_KEY_SIZE));
  },
};

export const signStartCodec = emptyCommand('SIGN_START'); // fw: companion_radio-MyMesh.cpp:1781

export const signDataCodec: CommandCodec<SignDataCommand> = {
  code: CMD.SIGN_DATA,
  type: 'SIGN_DATA',
  decode(r) {
    guardLen(r, 1, 'SIGN_DATA'); // fw: companion_radio-MyMesh.cpp:1793 (len > 1)
    return { type: 'SIGN_DATA', data: r.rest() }; // fw: companion_radio-MyMesh.cpp:1797
  },
  encode(c, w) {
    w.bytes(c.data);
  },
};

export const signFinishCodec = emptyCommand('SIGN_FINISH'); // fw: companion_radio-MyMesh.cpp:1801

export const setDevicePinCodec: CommandCodec<SetDevicePinCommand> = {
  code: CMD.SET_DEVICE_PIN,
  type: 'SET_DEVICE_PIN',
  decode(r) {
    guardLen(r, 4, 'SET_DEVICE_PIN'); // fw: companion_radio-MyMesh.cpp:1839
    const pin = r.u32(); // fw: companion_radio-MyMesh.cpp:1843
    // fw: companion_radio-MyMesh.cpp:1846, :1851 — zero or a valid 6 digit pin
    if (!(pin === 0 || (pin >= LIM.DEVICE_PIN_MIN && pin <= LIM.DEVICE_PIN_MAX))) {
      throw CodecError.illegalArg(`SET_DEVICE_PIN: invalid pin ${pin}`);
    }
    return { type: 'SET_DEVICE_PIN', pin };
  },
  encode(c, w) {
    w.u32(c.pin);
  },
};

export const setOtherParamsCodec: CommandCodec<SetOtherParamsCommand> = {
  code: CMD.SET_OTHER_PARAMS,
  type: 'SET_OTHER_PARAMS',
  decode(r) {
    // no guard: fw: companion_radio-MyMesh.cpp:1488-1489
    const cmd: SetOtherParamsCommand = { type: 'SET_OTHER_PARAMS', manualAddContacts: zeroFilledReader(r, 1).u8() };
    if (r.remaining >= 1) {
      cmd.telemetryModes = telemetryFromByte(r.u8()); // fw: companion_radio-MyMesh.cpp:1490-1493 (len >= 3)
      if (r.remaining >= 1) {
        cmd.advertLocPolicy = r.u8(); // fw: companion_radio-MyMesh.cpp:1495-1496 (len >= 4)
        if (r.remaining >= 1) cmd.multiAcks = r.u8(); // fw: companion_radio-MyMesh.cpp:1497-1498 (len >= 5)
      }
    }
    return cmd;
  },
  encode(c, w) {
    w.u8(c.manualAddContacts);
    if (c.telemetryModes === undefined) {
      if (c.advertLocPolicy !== undefined || c.multiAcks !== undefined) {
        throw new CodecError('SET_OTHER_PARAMS: advertLocPolicy/multiAcks require telemetryModes');
      }
      return;
    }
    w.u8(telemetryByte(c.telemetryModes));
    if (c.advertLocPolicy === undefined) {
      if (c.multiAcks !== undefined) throw new CodecError('SET_OTHER_PARAMS: multiAcks requires advertLocPolicy');
      return;
    }
    w.u8(c.advertLocPolicy);
    if (c.multiAcks !== undefined) w.u8(c.multiAcks);
  },
};

export const getCustomVarsCodec = emptyCommand('GET_CUSTOM_VARS'); // fw: companion_radio-MyMesh.cpp:1853

export const setCustomVarCodec: CommandCodec<SetCustomVarCommand> = {
  code: CMD.SET_CUSTOM_VAR,
  type: 'SET_CUSTOM_VAR',
  decode(r) {
    guardLen(r, 3, 'SET_CUSTOM_VAR'); // fw: companion_radio-MyMesh.cpp:1867 (len >= 4)
    const text = cString(r.rest()); // fw: companion_radio-MyMesh.cpp:1868-1869
    const colon = text.indexOf(':'); // fw: companion_radio-MyMesh.cpp:1870
    if (colon < 0) throw CodecError.illegalArg('SET_CUSTOM_VAR: missing ":" separator'); // fw: companion_radio-MyMesh.cpp:1891
    return { type: 'SET_CUSTOM_VAR', name: text.slice(0, colon), value: text.slice(colon + 1) };
  },
  encode(c, w) {
    w.utf8(`${c.name}:${c.value}`);
  },
};

export const getTuningParamsCodec = emptyCommand('GET_TUNING_PARAMS'); // fw: companion_radio-MyMesh.cpp:1481
export const factoryResetCodec = magicCodec('FACTORY_RESET', FACTORY_RESET_MAGIC); // fw: companion_radio-MyMesh.cpp:1965

export const setFloodScopeKeyCodec: CommandCodec<SetFloodScopeKeyCommand> = {
  code: CMD.SET_FLOOD_SCOPE_KEY,
  type: 'SET_FLOOD_SCOPE_KEY',
  decode(r, ctx) {
    guardLen(r, 1, 'SET_FLOOD_SCOPE_KEY'); // fw: companion_radio-MyMesh.cpp:1978, :1986 (len >= 2)
    const op = r.u8();
    if (op === FLOOD_SCOPE_OP.SET_KEY) {
      const cmd: SetFloodScopeKeyCommand = { type: 'SET_FLOOD_SCOPE_KEY', op };
      if (r.remaining >= LIM.FLOOD_SCOPE_KEY_SIZE) cmd.key = r.bytes(LIM.FLOOD_SCOPE_KEY_SIZE); // fw: companion_radio-MyMesh.cpp:1979-1980
      return cmd;
    }
    if (op === FLOOD_SCOPE_OP.UNSCOPED && fwAtLeast(ctx, 12)) {
      return { type: 'SET_FLOOD_SCOPE_KEY', op }; // fw: companion_radio-MyMesh.cpp:1986 ("ver 12+")
    }
    throw CodecError.unsupported(`SET_FLOOD_SCOPE_KEY: unsupported op ${op}`);
  },
  encode(c, w) {
    w.u8(c.op);
    if (c.key !== undefined) w.bytes(requireBytes('SET_FLOOD_SCOPE_KEY.key', c.key, LIM.FLOOD_SCOPE_KEY_SIZE));
  },
};

const STATS_TYPES: readonly number[] = Object.values(STATS_TYPE);

export const getStatsCodec: CommandCodec<GetStatsCommand> = {
  code: CMD.GET_STATS,
  type: 'GET_STATS',
  decode(r) {
    guardLen(r, 1, 'GET_STATS'); // fw: companion_radio-MyMesh.cpp:1914
    const statsType = r.u8(); // fw: companion_radio-MyMesh.cpp:1915
    if (!STATS_TYPES.includes(statsType)) {
      throw CodecError.illegalArg(`GET_STATS: invalid stats sub-type ${statsType}`); // fw: companion_radio-MyMesh.cpp:1962-1963
    }
    return { type: 'GET_STATS', statsType };
  },
  encode(c, w) {
    w.u8(c.statsType);
  },
};

export const setAutoaddConfigCodec: CommandCodec<SetAutoaddConfigCommand> = {
  code: CMD.SET_AUTOADD_CONFIG,
  type: 'SET_AUTOADD_CONFIG',
  decode(r) {
    // no guard: fw: companion_radio-MyMesh.cpp:2023-2024
    const cmd: SetAutoaddConfigCommand = { type: 'SET_AUTOADD_CONFIG', config: zeroFilledReader(r, 1).u8() };
    if (r.remaining >= 1) cmd.maxHops = Math.min(r.u8(), LIM.AUTOADD_MAX_HOPS); // fw: companion_radio-MyMesh.cpp:2025-2026
    return cmd;
  },
  encode(c, w) {
    w.u8(c.config);
    if (c.maxHops !== undefined) w.u8(c.maxHops);
  },
};

export const getAutoaddConfigCodec = emptyCommand('GET_AUTOADD_CONFIG'); // fw: companion_radio-MyMesh.cpp:2030
export const getAllowedRepeatFreqCodec = emptyCommand('GET_ALLOWED_REPEAT_FREQ'); // fw: companion_radio-MyMesh.cpp:2036

export const setPathHashModeCodec: CommandCodec<SetPathHashModeCommand> = {
  code: CMD.SET_PATH_HASH_MODE,
  type: 'SET_PATH_HASH_MODE',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1504 — cmd_frame[1] == 0 && len >= 3
    guardLen(r, 2, 'SET_PATH_HASH_MODE');
    const reserved = r.u8();
    if (reserved !== 0) throw CodecError.unsupported(`SET_PATH_HASH_MODE: byte 1 must be 0, got ${reserved}`);
    const mode = r.u8();
    if (mode > LIM.PATH_HASH_MODE_MAX) throw CodecError.illegalArg(`SET_PATH_HASH_MODE: mode ${mode} >= 3`); // fw: companion_radio-MyMesh.cpp:1505-1506
    return { type: 'SET_PATH_HASH_MODE', mode };
  },
  encode(c, w) {
    w.u8(0);
    w.u8(c.mode);
  },
};

const DEFAULT_SCOPE_BODY = LIM.DEFAULT_SCOPE_NAME_SIZE + LIM.FLOOD_SCOPE_KEY_SIZE; // 47: fw: companion_radio-MyMesh.cpp:1990

export const setDefaultFloodScopeCodec: CommandCodec<SetDefaultFloodScopeCommand> = {
  code: CMD.SET_DEFAULT_FLOOD_SCOPE,
  type: 'SET_DEFAULT_FLOOD_SCOPE',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1989 (len >= 1, always true)
    if (r.remaining < DEFAULT_SCOPE_BODY) {
      r.rest();
      return { type: 'SET_DEFAULT_FLOOD_SCOPE' }; // fw: companion_radio-MyMesh.cpp:2000-2004 — clear
    }
    const body = r.rest();
    // fw: companion_radio-MyMesh.cpp:1991 — strlen() from byte 1, not bounded by the 31-byte field
    const nul = body.indexOf(0);
    const n = nul < 0 ? body.length : nul;
    if (!(n > 0 && n < LIM.DEFAULT_SCOPE_NAME_SIZE)) {
      throw CodecError.illegalArg(`SET_DEFAULT_FLOOD_SCOPE: name length ${n} not in 1..30`); // fw: companion_radio-MyMesh.cpp:1998
    }
    const raw = body.subarray(0, n); // strcpy: raw bytes. fw: companion_radio-MyMesh.cpp:1993
    const key = body.slice(LIM.DEFAULT_SCOPE_NAME_SIZE, DEFAULT_SCOPE_BODY); // fw: companion_radio-MyMesh.cpp:1994
    return { type: 'SET_DEFAULT_FLOOD_SCOPE', scope: { name: dec.decode(raw), ...lossyField('nameBytes', raw), key } };
  },
  encode(c, w) {
    if (c.scope === undefined) return;
    if (c.scope.nameBytes)
      w.fixed(c.scope.nameBytes.subarray(0, LIM.DEFAULT_SCOPE_NAME_SIZE - 1), LIM.DEFAULT_SCOPE_NAME_SIZE);
    else w.cstr(c.scope.name, LIM.DEFAULT_SCOPE_NAME_SIZE);
    w.bytes(requireBytes('SET_DEFAULT_FLOOD_SCOPE.scope.key', c.scope.key, LIM.FLOOD_SCOPE_KEY_SIZE));
  },
};

export const getDefaultFloodScopeCodec = emptyCommand('GET_DEFAULT_FLOOD_SCOPE'); // fw: companion_radio-MyMesh.cpp:2006

export const runCliCommandCodec: CommandCodec<RunCliCommandCommand> = {
  code: CMD.RUN_CLI_COMMAND,
  type: 'RUN_CLI_COMMAND',
  decode(r, ctx) {
    // Not present before v14 (companion-v1.17.1): falls through to UNSUPPORTED_CMD.
    if (!fwAtLeast(ctx, 14)) throw CodecError.unsupported('RUN_CLI_COMMAND: requires FIRMWARE_VER_CODE >= 14');
    guardLen(r, 2, 'RUN_CLI_COMMAND'); // fw: companion_radio-MyMesh.cpp:1118 (len >= 3)
    const raw = cStringBytes(r.rest()); // fw: companion_radio-MyMesh.cpp:1120-1122 (text[tlen] = 0, a raw char*)
    return { type: 'RUN_CLI_COMMAND', command: dec.decode(raw), ...lossyField('commandBytes', raw) };
  },
  encode(c, w) {
    if (c.commandBytes) w.bytes(c.commandBytes);
    else w.utf8(c.command);
  },
};

// =============================================================================================
// Frame codecs
// =============================================================================================

export const okCodec = emptyFrame<OkFrame>(RESP.OK, 'OK'); // fw: companion_radio-MyMesh.cpp:153-156
export const disabledCodec = emptyFrame<DisabledFrame>(RESP.DISABLED, 'DISABLED'); // fw: companion_radio-MyMesh.cpp:165-169

export const errCodec = frameCodec<ErrFrame>(
  RESP.ERR,
  'ERR',
  (r) => {
    need(r, 1, 'ERR');
    return { type: 'ERR', errCode: r.u8() };
  },
  (f, w) => {
    w.u8(f.errCode); // fw: companion_radio-MyMesh.cpp:161
  },
);

const SELF_INFO_FIXED = 57; // body bytes before the name: fw: companion_radio-MyMesh.cpp:1085-1112

export const selfInfoCodec = frameCodec<SelfInfoFrame>(
  RESP.SELF_INFO,
  'SELF_INFO',
  (r) => {
    need(r, SELF_INFO_FIXED, 'SELF_INFO');
    const advType = r.u8();
    const txPowerDbm = r.i8();
    const maxTxPowerDbm = r.u8();
    const publicKey = r.bytes(LIM.PUB_KEY_SIZE);
    const lat = r.i32() / 1_000_000;
    const lon = r.i32() / 1_000_000;
    const multiAcks = r.u8();
    const advertLocPolicy = r.u8();
    const telemetryModes = telemetryFromByte(r.u8());
    const manualAddContacts = r.u8();
    const freqMhz = r.u32() / 1000;
    const bwKhz = r.u32() / 1000;
    const sf = r.u8();
    const cr = r.u8();
    const rawName = r.rest();
    const name = dec.decode(rawName);
    return {
      type: 'SELF_INFO',
      advType,
      txPowerDbm,
      maxTxPowerDbm,
      publicKey,
      lat,
      lon,
      multiAcks,
      advertLocPolicy,
      telemetryModes,
      manualAddContacts,
      freqMhz,
      bwKhz,
      sf,
      cr,
      name,
      ...lossyField('nameBytes', rawName),
    };
  },
  (f, w) => {
    w.u8(f.advType); // fw: companion_radio-MyMesh.cpp:1086
    w.i8(f.txPowerDbm); // fw: companion_radio-MyMesh.cpp:1087
    w.u8(f.maxTxPowerDbm); // fw: companion_radio-MyMesh.cpp:1088
    w.bytes(requireBytes('SELF_INFO.publicKey', f.publicKey, LIM.PUB_KEY_SIZE)); // fw: companion_radio-MyMesh.cpp:1089-1090
    w.i32(degToE6Trunc(f.lat)); // fw: companion_radio-MyMesh.cpp:1093, :1095
    w.i32(degToE6Trunc(f.lon)); // fw: companion_radio-MyMesh.cpp:1094, :1097
    w.u8(f.multiAcks); // fw: companion_radio-MyMesh.cpp:1099
    w.u8(f.advertLocPolicy); // fw: companion_radio-MyMesh.cpp:1100
    w.u8(telemetryByte(f.telemetryModes)); // fw: companion_radio-MyMesh.cpp:1101-1102
    w.u8(f.manualAddContacts); // fw: companion_radio-MyMesh.cpp:1103
    w.u32(floatPrefTimes1000(f.freqMhz)); // fw: companion_radio-MyMesh.cpp:1105-1106
    w.u32(floatPrefTimes1000(f.bwKhz)); // fw: companion_radio-MyMesh.cpp:1108-1109
    w.u8(f.sf); // fw: companion_radio-MyMesh.cpp:1111
    w.u8(f.cr); // fw: companion_radio-MyMesh.cpp:1112
    // fw: companion_radio-MyMesh.cpp:1114-1116 (memcpy of the raw node_name bytes), NodePrefs.h:17
    w.bytes(f.nameBytes ? f.nameBytes.subarray(0, LIM.NODE_NAME_SIZE - 1) : utf8Max(f.name, LIM.NODE_NAME_SIZE - 1));
  },
);

export const currTimeCodec = frameCodec<CurrTimeFrame>(
  RESP.CURR_TIME,
  'CURR_TIME',
  (r) => {
    need(r, 4, 'CURR_TIME');
    return { type: 'CURR_TIME', epochSecs: r.u32() };
  },
  (f, w) => {
    w.u32(f.epochSecs); // fw: companion_radio-MyMesh.cpp:1284-1285
  },
);

export const battAndStorageCodec = frameCodec<BattAndStorageFrame>(
  RESP.BATT_AND_STORAGE,
  'BATT_AND_STORAGE',
  (r) => {
    need(r, 10, 'BATT_AND_STORAGE');
    return { type: 'BATT_AND_STORAGE', batteryMv: r.u16(), storageUsedKb: r.u32(), storageTotalKb: r.u32() };
  },
  (f, w) => {
    w.u16(f.batteryMv); // fw: companion_radio-MyMesh.cpp:1524
    w.u32(f.storageUsedKb); // fw: companion_radio-MyMesh.cpp:1525
    w.u32(f.storageTotalKb); // fw: companion_radio-MyMesh.cpp:1526
  },
);

const DEVICE_INFO_FIXED = 3 + 4 + LIM.BUILD_DATE_SIZE + LIM.MANUFACTURER_NAME_SIZE + LIM.FIRMWARE_VERSION_SIZE; // 79

export const deviceInfoCodec = frameCodec<DeviceInfoFrame>(
  RESP.DEVICE_INFO,
  'DEVICE_INFO',
  (r) => {
    need(r, DEVICE_INFO_FIXED, 'DEVICE_INFO');
    const f: DeviceInfoFrame = {
      type: 'DEVICE_INFO',
      fwVerCode: r.u8(),
      maxContacts: r.u8() * 2,
      maxGroupChannels: r.u8(),
      blePin: r.u32(),
      buildDate: r.cstr(LIM.BUILD_DATE_SIZE),
      manufacturer: r.cstr(LIM.MANUFACTURER_NAME_SIZE),
      fwVersion: r.cstr(LIM.FIRMWARE_VERSION_SIZE),
    };
    if (r.remaining >= 1) f.clientRepeat = r.u8() !== 0;
    if (r.remaining >= 1) f.pathHashMode = r.u8();
    return f;
  },
  (f, w, ctx) => {
    w.u8(f.fwVerCode); // fw: companion_radio-MyMesh.cpp:1061
    w.u8(Math.floor(f.maxContacts / 2)); // fw: companion_radio-MyMesh.cpp:1062 (v3+)
    w.u8(f.maxGroupChannels); // fw: companion_radio-MyMesh.cpp:1063 (v3+)
    w.u32(f.blePin); // fw: companion_radio-MyMesh.cpp:1064-1065
    // fw: companion_radio-MyMesh.cpp:1066-1068 — memset(0, 12) + strcpy: up to 12 bytes, no NUL required
    w.fixed(enc.encode(f.buildDate), LIM.BUILD_DATE_SIZE);
    w.cstr(f.manufacturer, LIM.MANUFACTURER_NAME_SIZE); // fw: companion_radio-MyMesh.cpp:1069-1070 (strzcpy)
    w.cstr(f.fwVersion, LIM.FIRMWARE_VERSION_SIZE); // fw: companion_radio-MyMesh.cpp:1071-1072 (strzcpy)
    if (fwAtLeast(ctx, 9)) w.u8(f.clientRepeat ? 1 : 0); // fw: companion_radio-MyMesh.cpp:1073 (v9+)
    if (fwAtLeast(ctx, 10)) w.u8(f.pathHashMode ?? 0); // fw: companion_radio-MyMesh.cpp:1074 (v10+)
  },
);

export const privateKeyCodec = frameCodec<PrivateKeyFrame>(
  RESP.PRIVATE_KEY,
  'PRIVATE_KEY',
  (r) => {
    need(r, LIM.PRV_KEY_SIZE, 'PRIVATE_KEY');
    return { type: 'PRIVATE_KEY', privateKey: r.bytes(LIM.PRV_KEY_SIZE) };
  },
  (f, w) => {
    w.bytes(requireBytes('PRIVATE_KEY.privateKey', f.privateKey, LIM.PRV_KEY_SIZE)); // fw: companion_radio-MyMesh.cpp:1532
  },
);

export const signStartFrameCodec = frameCodec<SignStartFrame>(
  RESP.SIGN_START,
  'SIGN_START',
  (r) => {
    need(r, 5, 'SIGN_START');
    r.u8(); // reserved
    return { type: 'SIGN_START', maxLen: r.u32() };
  },
  (f, w) => {
    w.u8(0); // fw: companion_radio-MyMesh.cpp:1783 reserved
    w.u32(f.maxLen); // fw: companion_radio-MyMesh.cpp:1784-1785
  },
);

export const signatureCodec = frameCodec<SignatureFrame>(
  RESP.SIGNATURE,
  'SIGNATURE',
  (r) => {
    need(r, LIM.SIGNATURE_SIZE, 'SIGNATURE');
    return { type: 'SIGNATURE', signature: r.bytes(LIM.SIGNATURE_SIZE) };
  },
  (f, w) => {
    w.bytes(requireBytes('SIGNATURE.signature', f.signature, LIM.SIGNATURE_SIZE)); // fw: companion_radio-MyMesh.cpp:1803, :1809
  },
);

export const customVarsCodec = frameCodec<CustomVarsFrame>(
  RESP.CUSTOM_VARS,
  'CUSTOM_VARS',
  (r) => {
    const text = dec.decode(r.rest());
    if (text === '') return { type: 'CUSTOM_VARS', vars: [] };
    const vars = text.split(',').map((pair) => {
      const colon = pair.indexOf(':');
      return colon < 0 ? { name: pair, value: '' } : { name: pair.slice(0, colon), value: pair.slice(colon + 1) };
    });
    return { type: 'CUSTOM_VARS', vars };
  },
  (f, w) => {
    const start = w.length;
    // fw: companion_radio-MyMesh.cpp:1856 — keep appending while dp - &out_frame[1] < 140
    for (let i = 0; i < f.vars.length && w.length - start < LIM.CUSTOM_VARS_SOFT_LIMIT; i++) {
      const v = f.vars[i] as { name: string; value: string };
      if (i > 0) w.u8(0x2c); // fw: companion_radio-MyMesh.cpp:1857-1859 ','
      w.utf8(v.name); // fw: companion_radio-MyMesh.cpp:1860
      w.u8(0x3a); // fw: companion_radio-MyMesh.cpp:1862 ':'
      w.utf8(v.value); // fw: companion_radio-MyMesh.cpp:1863
    }
  },
);

export const tuningParamsCodec = frameCodec<TuningParamsFrame>(
  RESP.TUNING_PARAMS,
  'TUNING_PARAMS',
  (r) => {
    need(r, 8, 'TUNING_PARAMS');
    return { type: 'TUNING_PARAMS', rxDelayBase: r.u32() / 1000, airtimeFactor: r.u32() / 1000 };
  },
  (f, w) => {
    w.u32(floatPrefTimes1000(f.rxDelayBase)); // fw: companion_radio-MyMesh.cpp:1482, :1485
    w.u32(floatPrefTimes1000(f.airtimeFactor)); // fw: companion_radio-MyMesh.cpp:1482, :1486
  },
);

export const statsCodec = frameCodec<StatsFrame>(
  RESP.STATS,
  'STATS',
  (r) => {
    need(r, 1, 'STATS');
    const statsType = r.u8();
    switch (statsType) {
      case STATS_TYPE.CORE:
        need(r, 9, 'STATS/CORE');
        return { type: 'STATS', statsType, batteryMv: r.u16(), uptimeSecs: r.u32(), errFlags: r.u16(), queueLen: r.u8() };
      case STATS_TYPE.RADIO:
        need(r, 12, 'STATS/RADIO');
        return {
          type: 'STATS',
          statsType,
          noiseFloor: r.i16(),
          lastRssi: r.i8(),
          lastSnr: snrFromWire(r.i8()),
          txAirSecs: r.u32(),
          rxAirSecs: r.u32(),
        };
      case STATS_TYPE.PACKETS:
        need(r, 28, 'STATS/PACKETS');
        return {
          type: 'STATS',
          statsType,
          recv: r.u32(),
          sent: r.u32(),
          sentFlood: r.u32(),
          sentDirect: r.u32(),
          recvFlood: r.u32(),
          recvDirect: r.u32(),
          recvErrors: r.u32(),
        };
      default:
        throw new CodecError(`STATS: unknown stats sub-type ${statsType}`);
    }
  },
  (f, w) => {
    w.u8(f.statsType);
    switch (f.statsType) {
      case STATS_TYPE.CORE: // fw: companion_radio-MyMesh.cpp:1916-1927
        w.u16(f.batteryMv).u32(f.uptimeSecs).u16(f.errFlags).u8(f.queueLen);
        return;
      case STATS_TYPE.RADIO: // fw: companion_radio-MyMesh.cpp:1928-1942
        w.i16(Math.trunc(f.noiseFloor)); // (int16_t)
        w.i8(rssiToWire(f.lastRssi)); // (int8_t)
        w.i8(snrToWire(f.lastSnr)); // fw: companion_radio-MyMesh.cpp:1934 (int8_t)(snr * 4)
        w.u32(f.txAirSecs).u32(f.rxAirSecs);
        return;
      case STATS_TYPE.PACKETS: // fw: companion_radio-MyMesh.cpp:1943-1961
        w.u32(f.recv).u32(f.sent).u32(f.sentFlood).u32(f.sentDirect).u32(f.recvFlood).u32(f.recvDirect).u32(f.recvErrors);
        return;
      default:
        throw new CodecError(`STATS: unknown stats sub-type ${(f as { statsType: number }).statsType}`);
    }
  },
);

export const autoaddConfigCodec = frameCodec<AutoaddConfigFrame>(
  RESP.AUTOADD_CONFIG,
  'AUTOADD_CONFIG',
  (r) => {
    need(r, 2, 'AUTOADD_CONFIG');
    return { type: 'AUTOADD_CONFIG', config: r.u8(), maxHops: r.u8() };
  },
  (f, w) => {
    w.u8(f.config); // fw: companion_radio-MyMesh.cpp:2033
    w.u8(f.maxHops); // fw: companion_radio-MyMesh.cpp:2034
  },
);

export const allowedRepeatFreqCodec = frameCodec<AllowedRepeatFreqFrame>(
  RESP.ALLOWED_REPEAT_FREQ,
  'ALLOWED_REPEAT_FREQ',
  (r) => {
    if (r.remaining % 8 !== 0) throw new CodecError(`ALLOWED_REPEAT_FREQ: body ${r.remaining} not a multiple of 8`);
    const ranges: RepeatFreqRange[] = [];
    while (r.remaining >= 8) ranges.push({ lowerKhz: r.u32(), upperKhz: r.u32() });
    return { type: 'ALLOWED_REPEAT_FREQ', ranges };
  },
  (f, w, ctx) => {
    // fw: companion_radio-MyMesh.cpp:2039 — i counts from the code byte; out_frame is MAX_FRAME_SIZE + 1
    const outFrameSize = (ctx.maxFrameSize ?? LIM.MAX_FRAME_SIZE) + 1;
    let i = 1;
    for (const range of f.ranges) {
      if (!(i + 8 < outFrameSize)) break;
      w.u32(range.lowerKhz).u32(range.upperKhz); // fw: companion_radio-MyMesh.cpp:2041-2042
      i += 8;
    }
  },
);

export const defaultFloodScopeCodec = frameCodec<DefaultFloodScopeFrame>(
  RESP.DEFAULT_FLOOD_SCOPE,
  'DEFAULT_FLOOD_SCOPE',
  (r) => {
    if (r.remaining === 0) return { type: 'DEFAULT_FLOOD_SCOPE' };
    need(r, DEFAULT_SCOPE_BODY, 'DEFAULT_FLOOD_SCOPE');
    const raw = cStringBytes(r.bytes(LIM.DEFAULT_SCOPE_NAME_SIZE));
    const scope: FloodScope = {
      name: dec.decode(raw),
      ...lossyField('nameBytes', raw),
      key: r.bytes(LIM.FLOOD_SCOPE_KEY_SIZE),
    };
    return { type: 'DEFAULT_FLOOD_SCOPE', scope };
  },
  (f, w) => {
    // fw: companion_radio-MyMesh.cpp:2008-2012 — only when strlen(default_scope_name) > 0 (a byte test)
    const raw = f.scope && (f.scope.nameBytes ?? enc.encode(f.scope.name));
    if (f.scope === undefined || !raw || cStringBytes(raw).length === 0) return;
    // char[31]: ≤ 30 raw bytes + NUL (bytes after NUL encoded as 0)
    w.fixed(cStringBytes(raw).subarray(0, LIM.DEFAULT_SCOPE_NAME_SIZE - 1), LIM.DEFAULT_SCOPE_NAME_SIZE);
    w.bytes(requireBytes('DEFAULT_FLOOD_SCOPE.scope.key', f.scope.key, LIM.FLOOD_SCOPE_KEY_SIZE));
  },
);

/** reply_buf is char[166]: strlen ≤ 165. fw: companion_radio-MyMesh.h:259 */
const CLI_REPLY_MAX = 165;

export const cliReplyCodec = frameCodec<CliReplyFrame>(
  RESP.CLI_REPLY,
  'CLI_REPLY',
  (r) => {
    const raw = r.rest();
    return { type: 'CLI_REPLY', reply: dec.decode(raw), ...lossyField('replyBytes', raw) };
  },
  (f, w, ctx) => {
    if (!fwAtLeast(ctx, 14)) throw new CodecError('CLI_REPLY: requires FIRMWARE_VER_CODE >= 14');
    // fw: companion_radio-MyMesh.cpp:1128-1130 — memcpy of the raw reply_buf bytes
    w.bytes(f.replyBytes ? f.replyBytes.subarray(0, CLI_REPLY_MAX) : utf8Max(f.reply, CLI_REPLY_MAX));
  },
);

// =============================================================================================
// Tables
// =============================================================================================

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous codec table (contract: CommandCodec<any>[])
export const deviceCommandCodecs: CommandCodec<any>[] = [
  appStartCodec,
  getDeviceTimeCodec,
  setDeviceTimeCodec,
  sendSelfAdvertCodec,
  setAdvertNameCodec,
  setRadioParamsCodec,
  setRadioTxPowerCodec,
  setAdvertLatLonCodec,
  rebootCodec,
  getBattAndStorageCodec,
  setTuningParamsCodec,
  deviceQueryCodec,
  exportPrivateKeyCodec,
  importPrivateKeyCodec,
  hasConnectionCodec,
  signStartCodec,
  signDataCodec,
  signFinishCodec,
  setDevicePinCodec,
  setOtherParamsCodec,
  getCustomVarsCodec,
  setCustomVarCodec,
  getTuningParamsCodec,
  factoryResetCodec,
  setFloodScopeKeyCodec,
  getStatsCodec,
  setAutoaddConfigCodec,
  getAutoaddConfigCodec,
  getAllowedRepeatFreqCodec,
  setPathHashModeCodec,
  setDefaultFloodScopeCodec,
  getDefaultFloodScopeCodec,
  runCliCommandCodec,
];

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous codec table (contract: FrameCodec<any>[])
export const deviceFrameCodecs: FrameCodec<any>[] = [
  okCodec,
  errCodec,
  disabledCodec,
  selfInfoCodec,
  currTimeCodec,
  battAndStorageCodec,
  deviceInfoCodec,
  privateKeyCodec,
  signStartFrameCodec,
  signatureCodec,
  customVarsCodec,
  tuningParamsCodec,
  statsCodec,
  autoaddConfigCodec,
  allowedRepeatFreqCodec,
  defaultFloodScopeCodec,
  cliReplyCodec,
];
