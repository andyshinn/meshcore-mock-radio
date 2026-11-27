/**
 * Companion codecs for remote-node operations: login/logout, status/telemetry/binary/anon requests,
 * path discovery, trace, control data, channel data, raw packets, RX log — and all their
 * responses/pushes. Assignment: docs/CODEC-PLAN.md ("remote.ts").
 *
 * Every layout mirrors firmware companion-v1.18.0 (`docs/firmware/companion_radio-MyMesh.cpp`).
 *
 * Units:
 * - `snr` fields are dB. On the wire they are `int8` = SNR × 4 (`(int8_t)(snr * 4)`, truncated toward
 *   zero); decode divides by 4, so decoded values are exact multiples of 0.25. Encoders truncate and clamp
 *   to the int8 range.
 * - `rssi` fields are dBm, wire `int8` (`(int8_t)(rssi)`, truncated, clamped).
 * - `pathLen` fields are the raw `path_len` byte (bits 7–6 = hash size − 1, bits 5–0 = hop count;
 *   fw: Packet.h:79-81), with 0xFF meaning "none"/flood where noted.
 */
import { CMD, COMPANION_LIMITS, PUSH, RESP } from '../constants/companion.js';
import { MAX_PACKET_PAYLOAD, MAX_PATH_SIZE, OUT_PATH_UNKNOWN, PAYLOAD_VER, PH, ROUTE_TYPE } from '../constants/packet.js';
import { decodePathLen, isValidPathLen } from '../packet/path.js';
import { type ByteReader, type ByteWriter, bytesEqual } from '../util/bytes.js';
import {
  cmdFrameLen,
  maxFrameSize,
  pathByteLength,
  readZeroFilled,
  requireBytes,
  requireU8,
  rssiToWire,
  snrToWire,
  truncationGuard,
} from './common.js';
import { CodecError } from './errors.js';
import type { CodecContext, CommandCodec, FrameCodec } from './types.js';

const PUB_KEY_SIZE = COMPANION_LIMITS.PUB_KEY_SIZE; // fw: MeshCore.h:8
const PREFIX_SIZE = COMPANION_LIMITS.PUB_KEY_PREFIX_SIZE; // 6 — fw: companion_radio-MyMesh.cpp:702
/** `sizeof(out_frame)` = MAX_FRAME_SIZE + 1. fw: companion_radio-MyMesh.h:268 */
const outFrameSize = (ctx: CodecContext): number => maxFrameSize(ctx) + 1;

// ---------------------------------------------------------------------------
// Commands (client → radio)
// ---------------------------------------------------------------------------

/** CMD 26. fw: companion_radio-MyMesh.cpp:1577-1597 */
export interface SendLoginCommand {
  type: 'SEND_LOGIN';
  publicKey: Uint8Array;
  /** Rest of frame up to the first NUL (firmware NUL-terminates at `cmd_frame[len]`, L1581). */
  password: string;
  /**
   * The raw C-string bytes of the password (up to the first NUL). Firmware memcpy's them unchanged into the login
   * (fw: helpers-BaseChatMesh.cpp:611-617), valid UTF-8 or not. Decode sets it only when the bytes do not survive a
   * UTF-8 round trip through `password` (invalid sequences, a leading BOM); encode writes it instead of `password`.
   */
  passwordBytes?: Uint8Array;
}

/** CMD 27. fw: companion_radio-MyMesh.cpp:1630-1650 */
export interface SendStatusReqCommand {
  type: 'SEND_STATUS_REQ';
  publicKey: Uint8Array;
}

/** CMD 29. fw: companion_radio-MyMesh.cpp:1748-1751 */
export interface LogoutCommand {
  type: 'LOGOUT';
  publicKey: Uint8Array;
}

/** CMD 36. fw: companion_radio-MyMesh.cpp:1813-1838 */
export interface SendTracePathCommand {
  type: 'SEND_TRACE_PATH';
  tag: number;
  authCode: number;
  /** Bits 0–1 = path_sz: each hop hash is `1 << path_sz` bytes (L1816). */
  flags: number;
  /** Concatenated hop hashes (`cmd_frame[10..len)`). */
  path: Uint8Array;
}

/**
 * CMD 39. Two forms: `publicKey` present = remote request (frame len ≥ 36, L1680); absent = "self"
 * telemetry (frame len == 4, L1700), answered directly with TELEMETRY_RESPONSE. The 3 reserved bytes
 * after the code are ignored by firmware and encoded as zero.
 */
export interface SendTelemetryReqCommand {
  type: 'SEND_TELEMETRY_REQ';
  publicKey?: Uint8Array;
}

/** CMD 50. fw: companion_radio-MyMesh.cpp:1720-1740 */
export interface SendBinaryReqCommand {
  type: 'SEND_BINARY_REQ';
  publicKey: Uint8Array;
  /** Request bytes (byte 0 = REQ_TYPE); at least 1 byte. */
  data: Uint8Array;
}

/** CMD 52. Body: `reserved u8 (must be 0)`, `pk`. fw: companion_radio-MyMesh.cpp:1651-1679 */
export interface SendPathDiscoveryReqCommand {
  type: 'SEND_PATH_DISCOVERY_REQ';
  publicKey: Uint8Array;
}

/** CMD 55. fw: companion_radio-MyMesh.cpp:2015-2022 */
export interface SendControlDataCommand {
  type: 'SEND_CONTROL_DATA';
  /** CONTROL payload; byte 0 = CTL_TYPE and must have bit 0x80 set (zero-hop). */
  payload: Uint8Array;
}

/** CMD 57. fw: companion_radio-MyMesh.cpp:1599-1629 */
export interface SendAnonReqCommand {
  type: 'SEND_ANON_REQ';
  publicKey: Uint8Array;
  /** At least 1 byte (frame len > 33). */
  data: Uint8Array;
}

/**
 * CMD 62. fw: companion_radio-MyMesh.cpp:1198-1237.
 * Radio-stage checks NOT done by the codec (they come after the channel lookup, so NOT_FOUND wins):
 * `dataType == DATA_TYPE.RESERVED` → ILLEGAL_ARG (L1228-1229), payload > MAX_GROUP_DATA_LENGTH → ILLEGAL_ARG
 * (L1230-1232).
 */
export interface SendChannelDataCommand {
  type: 'SEND_CHANNEL_DATA';
  channelIdx: number;
  /** Raw path_len byte; 0xFF (OUT_PATH_UNKNOWN) = flood (L1207). */
  pathLen: number;
  /** Path bytes (`writePath` length of `pathLen`); empty when `pathLen` is 0xFF. */
  path: Uint8Array;
  dataType: number;
  payload: Uint8Array;
}

/** CMD 65. fw: companion_radio-MyMesh.cpp:2045-2058 */
export interface SendRawPacketCommand {
  type: 'SEND_RAW_PACKET';
  priority: number;
  /** Raw on-air packet (header, [transport codes], path_len, path, payload). */
  packet: Uint8Array;
}

export type RemoteCommand =
  | SendLoginCommand
  | SendStatusReqCommand
  | LogoutCommand
  | SendTracePathCommand
  | SendTelemetryReqCommand
  | SendBinaryReqCommand
  | SendPathDiscoveryReqCommand
  | SendControlDataCommand
  | SendAnonReqCommand
  | SendChannelDataCommand
  | SendRawPacketCommand;

// ---------------------------------------------------------------------------
// Responses / pushes (radio → client)
// ---------------------------------------------------------------------------

/** RESP 27. fw: companion_radio-MyMesh.cpp:601-627 */
export interface ChannelDataRecvFrame {
  type: 'CHANNEL_DATA_RECV';
  /** dB (wire: snr4). */
  snr: number;
  channelIdx: number;
  /** Packet path_len when received via flood, else 0xFF (L617). */
  pathLen: number;
  dataType: number;
  /** `data_len u8` + bytes; at most MAX_CHANNEL_DATA_LENGTH (167) or firmware drops it (L603). */
  data: Uint8Array;
}

/**
 * PUSH 0x85. Legacy form (repeater replied "OK"): 7-byte body, permissions 0 (L699-703). New form
 * (RESP_SERVER_LOGIN_OK): 13-byte body with the extra fields (L704-716). The encoder writes the new form
 * iff `serverTimestamp` is set; the decoder picks the form by body length.
 */
export interface LoginSuccessFrame {
  type: 'LOGIN_SUCCESS';
  permissions: number;
  pubKeyPrefix: Uint8Array;
  /** First 4 bytes of the server's response (its RTC timestamp; firmware calls it `tag`, L713). */
  serverTimestamp?: number;
  /** ACL permissions byte (response data[7], L715). */
  aclPermissions?: number;
  /** FIRMWARE_VER_LEVEL (response data[12], L716). */
  fwVerLevel?: number;
}

/** PUSH 0x86. Body: `reserved u8 (0)`, `pk6`. fw: companion_radio-MyMesh.cpp:717-721 */
export interface LoginFailFrame {
  type: 'LOGIN_FAIL';
  pubKeyPrefix: Uint8Array;
}

/** PUSH 0x87. Body: `reserved u8 (0)`, `pk6`, status struct bytes. fw: companion_radio-MyMesh.cpp:731-738 */
export interface StatusResponseFrame {
  type: 'STATUS_RESPONSE';
  pubKeyPrefix: Uint8Array;
  /** Remote stats struct (response data after the 4-byte tag), decoded elsewhere. */
  status: Uint8Array;
}

/** PUSH 0x88. Body: `snr4`, `rssi i8`, raw packet. fw: companion_radio-MyMesh.cpp:291-301 */
export interface LogRxDataFrame {
  type: 'LOG_RX_DATA';
  snr: number;
  rssi: number;
  /** The raw received packet bytes. */
  raw: Uint8Array;
}

/**
 * PUSH 0x89. fw: companion_radio-MyMesh.cpp:855-876. The wire `path_len` byte is `pathHashes.length`
 * (a byte count); there are `pathHashes.length >> (flags & 3)` per-hop SNRs.
 */
export interface TraceDataFrame {
  type: 'TRACE_DATA';
  flags: number;
  tag: number;
  authCode: number;
  pathHashes: Uint8Array;
  /** Per-hop SNR in dB (wire: snr4 each). */
  pathSnrs: number[];
  /** SNR of the final hop to this node, dB (L876). */
  finalSnr: number;
}

/** PUSH 0x8B. Body: `reserved u8 (0)`, `pk6`, CayenneLPP. fw: companion_radio-MyMesh.cpp:742-749, :1712-1718 */
export interface TelemetryResponseFrame {
  type: 'TELEMETRY_RESPONSE';
  pubKeyPrefix: Uint8Array;
  lpp: Uint8Array;
}

/**
 * PUSH 0x8C. Body: `reserved u8 (0)`, `tag u32`, data. Matched (L753-760) and unmatched (L769-774) forms are
 * byte-identical (the unmatched form copies the whole response incl. its leading tag).
 */
export interface BinaryResponseFrame {
  type: 'BINARY_RESPONSE';
  tag: number;
  data: Uint8Array;
}

/** PUSH 0x8D. fw: companion_radio-MyMesh.cpp:790-800 */
export interface PathDiscoveryResponseFrame {
  type: 'PATH_DISCOVERY_RESPONSE';
  pubKeyPrefix: Uint8Array;
  outPathLen: number;
  outPath: Uint8Array;
  inPathLen: number;
  inPath: Uint8Array;
}

/** PUSH 0x8E. Body: `snr4`, `rssi i8`, `path_len u8`, payload. fw: companion_radio-MyMesh.cpp:810-827 */
export interface ControlDataFrame {
  type: 'CONTROL_DATA';
  snr: number;
  rssi: number;
  pathLen: number;
  payload: Uint8Array;
}

export type RemoteFrame =
  | ChannelDataRecvFrame
  | LoginSuccessFrame
  | LoginFailFrame
  | StatusResponseFrame
  | LogRxDataFrame
  | TraceDataFrame
  | TelemetryResponseFrame
  | BinaryResponseFrame
  | PathDiscoveryResponseFrame
  | ControlDataFrame;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Mirror of `Dispatcher::tryParsePacket` structural checks (fw: Dispatcher.cpp:149-188), used by
 * SEND_RAW_PACKET: payload version ≤ V1, path mode ≠ 3, path fits and is present, payload ≤ MAX_PACKET_PAYLOAD.
 * An empty payload is accepted (unlike `Packet::readFrom`).
 */
export function rawPacketParses(raw: Uint8Array): boolean {
  if (raw.length < 1) return false;
  let i = 0;
  const header = raw[i++] as number;
  if (((header >> PH.VER_SHIFT) & PH.VER_MASK) > PAYLOAD_VER.V1) return false; // fw: Dispatcher.cpp:153-156
  const route = header & PH.ROUTE_MASK;
  if (route === ROUTE_TYPE.TRANSPORT_FLOOD || route === ROUTE_TYPE.TRANSPORT_DIRECT) i += 4; // fw: Dispatcher.cpp:158-160
  // Firmware reads path_len even past `len` (stale buffer); whatever it reads, `i + path_byte_len > len` then
  // fails (or path mode 3 fails), so a missing path_len byte is always a parse failure.
  if (i >= raw.length) return false;
  const pathLen = raw[i++] as number; // fw: Dispatcher.cpp:165
  if (pathLen >> 6 === 3) return false; // fw: Dispatcher.cpp:166-170
  const pbl = decodePathLen(pathLen).byteLength; // getPathByteLen, unclamped. fw: Dispatcher.cpp:172
  if (pbl > MAX_PATH_SIZE || i + pbl > raw.length) return false; // fw: Dispatcher.cpp:173-176
  i += pbl;
  if (raw.length - i > MAX_PACKET_PAYLOAD) return false; // fw: Dispatcher.cpp:180-184
  return true;
}

// ---------------------------------------------------------------------------
// Command codecs
// ---------------------------------------------------------------------------

export const sendLoginCodec: CommandCodec<SendLoginCommand> = {
  code: CMD.SEND_LOGIN,
  type: 'SEND_LOGIN',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1577 — guard len >= 1 + PUB_KEY_SIZE
    if (cmdFrameLen(r) < 1 + PUB_KEY_SIZE) throw CodecError.unsupported('SEND_LOGIN: frame shorter than 33 bytes');
    const publicKey = r.bytes(PUB_KEY_SIZE); // fw: companion_radio-MyMesh.cpp:1578
    const rest = r.rest();
    const nul = rest.indexOf(0);
    const raw = nul >= 0 ? rest.subarray(0, nul) : rest; // fw: companion_radio-MyMesh.cpp:1580-1581 (C string up to NUL)
    const password = new TextDecoder().decode(raw);
    if (bytesEqual(new TextEncoder().encode(password), raw)) return { type: 'SEND_LOGIN', publicKey, password };
    return { type: 'SEND_LOGIN', publicKey, password, passwordBytes: raw.slice() };
  },
  encode(cmd, w) {
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
    if (cmd.passwordBytes) w.bytes(cmd.passwordBytes);
    else w.utf8(cmd.password);
  },
};

export const sendStatusReqCodec: CommandCodec<SendStatusReqCommand> = {
  code: CMD.SEND_STATUS_REQ,
  type: 'SEND_STATUS_REQ',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1630 — guard len >= 1 + PUB_KEY_SIZE; trailing bytes ignored
    if (cmdFrameLen(r) < 1 + PUB_KEY_SIZE) throw CodecError.unsupported('SEND_STATUS_REQ: frame shorter than 33 bytes');
    return { type: 'SEND_STATUS_REQ', publicKey: r.bytes(PUB_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1631
  },
  encode(cmd, w) {
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
  },
};

export const logoutCodec: CommandCodec<LogoutCommand> = {
  code: CMD.LOGOUT,
  type: 'LOGOUT',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1748 — guard len >= 1 + PUB_KEY_SIZE
    if (cmdFrameLen(r) < 1 + PUB_KEY_SIZE) throw CodecError.unsupported('LOGOUT: frame shorter than 33 bytes');
    return { type: 'LOGOUT', publicKey: r.bytes(PUB_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1749
  },
  encode(cmd, w) {
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
  },
};

export const sendTracePathCodec: CommandCodec<SendTracePathCommand> = {
  code: CMD.SEND_TRACE_PATH,
  type: 'SEND_TRACE_PATH',
  decode(r) {
    const len = cmdFrameLen(r);
    // fw: companion_radio-MyMesh.cpp:1813 — guard len > 10 && len - 10 < MAX_PACKET_PAYLOAD - 5
    if (!(len > 10 && len - 10 < MAX_PACKET_PAYLOAD - 5)) {
      throw CodecError.unsupported(`SEND_TRACE_PATH: frame length ${len} outside 11..${MAX_PACKET_PAYLOAD + 4}`);
    }
    const tag = r.u32(); // fw: companion_radio-MyMesh.cpp:1821
    const authCode = r.u32(); // fw: companion_radio-MyMesh.cpp:1822
    const flags = r.u8(); // fw: companion_radio-MyMesh.cpp:1815
    const path = r.rest(); // fw: companion_radio-MyMesh.cpp:1814 (path_len = len - 10), :1825
    const pathSz = flags & 0x03; // fw: companion_radio-MyMesh.cpp:1816
    // fw: companion_radio-MyMesh.cpp:1817-1818
    if (path.length >> pathSz > MAX_PATH_SIZE || path.length % (1 << pathSz) !== 0) {
      throw CodecError.illegalArg(`SEND_TRACE_PATH: ${path.length} path bytes invalid for hash size ${1 << pathSz}`);
    }
    return { type: 'SEND_TRACE_PATH', tag, authCode, flags, path };
  },
  encode(cmd, w) {
    requireU8(cmd.flags, 'flags');
    w.u32(cmd.tag).u32(cmd.authCode).u8(cmd.flags).bytes(cmd.path);
  },
};

export const sendTelemetryReqCodec: CommandCodec<SendTelemetryReqCommand> = {
  code: CMD.SEND_TELEMETRY_REQ,
  type: 'SEND_TELEMETRY_REQ',
  decode(r) {
    const len = cmdFrameLen(r);
    if (len >= 4 + PUB_KEY_SIZE) {
      // fw: companion_radio-MyMesh.cpp:1680-1681 — cmd_frame[1..3] reserved/ignored, pub_key at [4]
      r.bytes(3);
      return { type: 'SEND_TELEMETRY_REQ', publicKey: r.bytes(PUB_KEY_SIZE) };
    }
    if (len === 4) return { type: 'SEND_TELEMETRY_REQ' }; // fw: companion_radio-MyMesh.cpp:1700 — self request
    // any other length falls through to UNSUPPORTED_CMD. fw: companion_radio-MyMesh.cpp:2059-2060
    throw CodecError.unsupported(`SEND_TELEMETRY_REQ: frame length ${len} is neither 4 nor >= 36`);
  },
  encode(cmd, w) {
    w.u8(0).u8(0).u8(0); // reserved
    if (cmd.publicKey !== undefined) w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
  },
};

export const sendBinaryReqCodec: CommandCodec<SendBinaryReqCommand> = {
  code: CMD.SEND_BINARY_REQ,
  type: 'SEND_BINARY_REQ',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1720 — guard len >= 2 + PUB_KEY_SIZE
    if (cmdFrameLen(r) < 2 + PUB_KEY_SIZE) throw CodecError.unsupported('SEND_BINARY_REQ: frame shorter than 34 bytes');
    const publicKey = r.bytes(PUB_KEY_SIZE); // fw: companion_radio-MyMesh.cpp:1721
    return { type: 'SEND_BINARY_REQ', publicKey, data: r.rest() }; // fw: companion_radio-MyMesh.cpp:1724-1726
  },
  encode(cmd, w) {
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
    w.bytes(cmd.data);
  },
};

export const sendPathDiscoveryReqCodec: CommandCodec<SendPathDiscoveryReqCommand> = {
  code: CMD.SEND_PATH_DISCOVERY_REQ,
  type: 'SEND_PATH_DISCOVERY_REQ',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1651 — guard cmd_frame[1] == 0 && len >= 2 + PUB_KEY_SIZE
    if (cmdFrameLen(r) < 2 + PUB_KEY_SIZE) {
      throw CodecError.unsupported('SEND_PATH_DISCOVERY_REQ: frame shorter than 34 bytes');
    }
    const reserved = r.u8();
    if (reserved !== 0) throw CodecError.unsupported(`SEND_PATH_DISCOVERY_REQ: reserved byte is ${reserved}, not 0`);
    return { type: 'SEND_PATH_DISCOVERY_REQ', publicKey: r.bytes(PUB_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1652
  },
  encode(cmd, w) {
    w.u8(0);
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
  },
};

export const sendControlDataCodec: CommandCodec<SendControlDataCommand> = {
  code: CMD.SEND_CONTROL_DATA,
  type: 'SEND_CONTROL_DATA',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:2015 — guard len >= 2 && (cmd_frame[1] & 0x80) != 0
    if (cmdFrameLen(r) < 2) throw CodecError.unsupported('SEND_CONTROL_DATA: empty payload');
    const payload = r.rest(); // fw: companion_radio-MyMesh.cpp:2016 (&cmd_frame[1], len - 1)
    if (((payload[0] as number) & 0x80) === 0) {
      throw CodecError.unsupported('SEND_CONTROL_DATA: payload byte 0 lacks the 0x80 zero-hop bit');
    }
    return { type: 'SEND_CONTROL_DATA', payload };
  },
  encode(cmd, w) {
    w.bytes(cmd.payload);
  },
};

export const sendAnonReqCodec: CommandCodec<SendAnonReqCommand> = {
  code: CMD.SEND_ANON_REQ,
  type: 'SEND_ANON_REQ',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1599 — guard len > 1 + PUB_KEY_SIZE
    if (cmdFrameLen(r) <= 1 + PUB_KEY_SIZE) throw CodecError.unsupported('SEND_ANON_REQ: frame shorter than 34 bytes');
    const publicKey = r.bytes(PUB_KEY_SIZE); // fw: companion_radio-MyMesh.cpp:1600
    return { type: 'SEND_ANON_REQ', publicKey, data: r.rest() }; // fw: companion_radio-MyMesh.cpp:1612, :1615
  },
  encode(cmd, w) {
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
    w.bytes(cmd.data);
  },
};

export const sendChannelDataCodec: CommandCodec<SendChannelDataCommand> = {
  code: CMD.SEND_CHANNEL_DATA,
  type: 'SEND_CHANNEL_DATA',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:1199-1201 — len < 4 replies ILLEGAL_ARG explicitly
    if (cmdFrameLen(r) < 4) throw CodecError.illegalArg('SEND_CHANNEL_DATA: frame shorter than 4 bytes');
    const channelIdx = r.u8(); // fw: companion_radio-MyMesh.cpp:1204
    const pathLen = r.u8(); // fw: companion_radio-MyMesh.cpp:1205
    // fw: companion_radio-MyMesh.cpp:1207-1212 — invalid path_len (other than 0xFF) → ILLEGAL_ARG
    if (!isValidPathLen(pathLen) && pathLen !== OUT_PATH_UNKNOWN) {
      throw CodecError.illegalArg(`SEND_CHANNEL_DATA: invalid path_len 0x${pathLen.toString(16)}`);
    }
    // fw: companion_radio-MyMesh.cpp:1215-1217 — path copied by writePath; past-the-end bytes are stale (zero here)
    const path = pathLen === OUT_PATH_UNKNOWN ? new Uint8Array(0) : readZeroFilled(r, pathByteLength(pathLen));
    const dt = readZeroFilled(r, 2); // fw: companion_radio-MyMesh.cpp:1220-1221 (no length check)
    const dataType = (dt[0] as number) | ((dt[1] as number) << 8);
    const payload = r.rest(); // fw: companion_radio-MyMesh.cpp:1222-1223
    return { type: 'SEND_CHANNEL_DATA', channelIdx, pathLen, path, dataType, payload };
  },
  encode(cmd, w) {
    requireU8(cmd.channelIdx, 'channelIdx');
    requireU8(cmd.pathLen, 'pathLen');
    const expected = cmd.pathLen === OUT_PATH_UNKNOWN ? 0 : pathByteLength(cmd.pathLen);
    if (cmd.path.length !== expected) {
      throw new CodecError(`SEND_CHANNEL_DATA: path is ${cmd.path.length} bytes, path_len implies ${expected}`);
    }
    w.u8(cmd.channelIdx).u8(cmd.pathLen).bytes(cmd.path).u16(cmd.dataType).bytes(cmd.payload);
  },
};

export const sendRawPacketCodec: CommandCodec<SendRawPacketCommand> = {
  code: CMD.SEND_RAW_PACKET,
  type: 'SEND_RAW_PACKET',
  decode(r) {
    // fw: companion_radio-MyMesh.cpp:2045 — guard len >= 4
    if (cmdFrameLen(r) < 4) throw CodecError.unsupported('SEND_RAW_PACKET: frame shorter than 4 bytes');
    const priority = r.u8(); // fw: companion_radio-MyMesh.cpp:2048
    const packet = r.rest(); // fw: companion_radio-MyMesh.cpp:2049 (&cmd_frame[2], len - 2)
    // fw: companion_radio-MyMesh.cpp:2049-2054 — tryParsePacket failure → ILLEGAL_ARG.
    // (Firmware obtains a pool packet first, so an empty pool replies TABLE_FULL before this check.)
    if (!rawPacketParses(packet)) throw CodecError.illegalArg('SEND_RAW_PACKET: packet does not parse');
    return { type: 'SEND_RAW_PACKET', priority, packet };
  },
  encode(cmd, w) {
    requireU8(cmd.priority, 'priority');
    w.u8(cmd.priority).bytes(cmd.packet);
  },
};

// ---------------------------------------------------------------------------
// Frame codecs
// ---------------------------------------------------------------------------

export const channelDataRecvCodec: FrameCodec<ChannelDataRecvFrame> = truncationGuard({
  code: RESP.CHANNEL_DATA_RECV,
  type: 'CHANNEL_DATA_RECV',
  kind: 'response',
  decode(r) {
    const snr = r.i8() / 4; // fw: companion_radio-MyMesh.cpp:611
    r.u8(); // reserved1 — fw: companion_radio-MyMesh.cpp:612
    r.u8(); // reserved2 — fw: companion_radio-MyMesh.cpp:613
    const channelIdx = r.u8(); // fw: companion_radio-MyMesh.cpp:616
    const pathLen = r.u8(); // fw: companion_radio-MyMesh.cpp:617
    const dataType = r.u16(); // fw: companion_radio-MyMesh.cpp:618-619 (LE)
    const dataLen = r.u8(); // fw: companion_radio-MyMesh.cpp:620
    const data = r.bytes(dataLen); // fw: companion_radio-MyMesh.cpp:622-626
    return { type: 'CHANNEL_DATA_RECV', snr, channelIdx, pathLen, dataType, data };
  },
  encode(f, w, ctx) {
    // fw: companion_radio-MyMesh.cpp:603-607 — MAX_CHANNEL_DATA_LENGTH = MAX_FRAME_SIZE - 9 (L106); larger is dropped
    const maxData = maxFrameSize(ctx) - 9;
    if (f.data.length > maxData) {
      throw new CodecError(`CHANNEL_DATA_RECV: ${f.data.length} data bytes > ${maxData}; firmware drops the frame`);
    }
    requireU8(f.channelIdx, 'channelIdx');
    requireU8(f.pathLen, 'pathLen');
    w.i8(snrToWire(f.snr)).u8(0).u8(0).u8(f.channelIdx).u8(f.pathLen);
    w.u8(f.dataType & 0xff).u8((f.dataType >> 8) & 0xff); // fw: companion_radio-MyMesh.cpp:618-619
    w.u8(f.data.length).bytes(f.data);
  },
});

export const loginSuccessCodec: FrameCodec<LoginSuccessFrame> = truncationGuard({
  code: PUSH.LOGIN_SUCCESS,
  type: 'LOGIN_SUCCESS',
  kind: 'push',
  decode(r) {
    const extended = r.remaining >= 1 + PREFIX_SIZE + 4 + 2;
    const permissions = r.u8(); // fw: companion_radio-MyMesh.cpp:701 (legacy 0) / :710
    const pubKeyPrefix = r.bytes(PREFIX_SIZE); // fw: companion_radio-MyMesh.cpp:702 / :711
    if (!extended) return { type: 'LOGIN_SUCCESS', permissions, pubKeyPrefix };
    const serverTimestamp = r.u32(); // fw: companion_radio-MyMesh.cpp:713
    const aclPermissions = r.u8(); // fw: companion_radio-MyMesh.cpp:715
    const fwVerLevel = r.u8(); // fw: companion_radio-MyMesh.cpp:716
    return { type: 'LOGIN_SUCCESS', permissions, pubKeyPrefix, serverTimestamp, aclPermissions, fwVerLevel };
  },
  encode(f, w) {
    requireU8(f.permissions, 'permissions');
    w.u8(f.permissions);
    w.bytes(requireBytes('pubKeyPrefix', f.pubKeyPrefix, PREFIX_SIZE));
    if (f.serverTimestamp === undefined) {
      if (f.aclPermissions !== undefined || f.fwVerLevel !== undefined) {
        throw new CodecError('LOGIN_SUCCESS: aclPermissions/fwVerLevel require serverTimestamp (new form)');
      }
      return; // legacy form, fw: companion_radio-MyMesh.cpp:699-703
    }
    requireU8(f.aclPermissions ?? 0, 'aclPermissions');
    requireU8(f.fwVerLevel ?? 0, 'fwVerLevel');
    w.u32(f.serverTimestamp)
      .u8(f.aclPermissions ?? 0)
      .u8(f.fwVerLevel ?? 0); // fw: companion_radio-MyMesh.cpp:713-716
  },
});

export const loginFailCodec: FrameCodec<LoginFailFrame> = truncationGuard({
  code: PUSH.LOGIN_FAIL,
  type: 'LOGIN_FAIL',
  kind: 'push',
  decode(r) {
    r.u8(); // reserved — fw: companion_radio-MyMesh.cpp:719
    return { type: 'LOGIN_FAIL', pubKeyPrefix: r.bytes(PREFIX_SIZE) }; // fw: companion_radio-MyMesh.cpp:720-721
  },
  encode(f, w) {
    w.u8(0);
    w.bytes(requireBytes('pubKeyPrefix', f.pubKeyPrefix, PREFIX_SIZE));
  },
});

export const statusResponseCodec: FrameCodec<StatusResponseFrame> = truncationGuard({
  code: PUSH.STATUS_RESPONSE,
  type: 'STATUS_RESPONSE',
  kind: 'push',
  decode(r) {
    r.u8(); // reserved — fw: companion_radio-MyMesh.cpp:733
    const pubKeyPrefix = r.bytes(PREFIX_SIZE); // fw: companion_radio-MyMesh.cpp:734-735
    return { type: 'STATUS_RESPONSE', pubKeyPrefix, status: r.rest() }; // fw: companion_radio-MyMesh.cpp:736-737
  },
  encode(f, w) {
    w.u8(0);
    w.bytes(requireBytes('pubKeyPrefix', f.pubKeyPrefix, PREFIX_SIZE));
    w.bytes(f.status);
  },
});

export const logRxDataCodec: FrameCodec<LogRxDataFrame> = truncationGuard({
  code: PUSH.LOG_RX_DATA,
  type: 'LOG_RX_DATA',
  kind: 'push',
  decode(r) {
    const snr = r.i8() / 4; // fw: companion_radio-MyMesh.cpp:295
    const rssi = r.i8(); // fw: companion_radio-MyMesh.cpp:296
    return { type: 'LOG_RX_DATA', snr, rssi, raw: r.rest() }; // fw: companion_radio-MyMesh.cpp:297-298
  },
  encode(f, w, ctx) {
    // fw: companion_radio-MyMesh.cpp:292 — only sent when len + 3 <= MAX_FRAME_SIZE
    if (f.raw.length + 3 > maxFrameSize(ctx)) {
      throw new CodecError(`LOG_RX_DATA: ${f.raw.length}-byte packet exceeds frame size; firmware drops the frame`);
    }
    w.i8(snrToWire(f.snr)).i8(rssiToWire(f.rssi)).bytes(f.raw);
  },
});

export const traceDataCodec: FrameCodec<TraceDataFrame> = truncationGuard({
  code: PUSH.TRACE_DATA,
  type: 'TRACE_DATA',
  kind: 'push',
  decode(r) {
    r.u8(); // reserved — fw: companion_radio-MyMesh.cpp:864
    const pathLen = r.u8(); // fw: companion_radio-MyMesh.cpp:865
    const flags = r.u8(); // fw: companion_radio-MyMesh.cpp:866
    const tag = r.u32(); // fw: companion_radio-MyMesh.cpp:867-868
    const authCode = r.u32(); // fw: companion_radio-MyMesh.cpp:869-870
    const pathHashes = r.bytes(pathLen); // fw: companion_radio-MyMesh.cpp:871-872
    const n = pathLen >> (flags & 0x03); // fw: companion_radio-MyMesh.cpp:856, :874-875
    const pathSnrs: number[] = [];
    for (let k = 0; k < n; k++) pathSnrs.push(r.i8() / 4);
    const finalSnr = r.i8() / 4; // fw: companion_radio-MyMesh.cpp:876
    return { type: 'TRACE_DATA', flags, tag, authCode, pathHashes, pathSnrs, finalSnr };
  },
  encode(f, w, ctx) {
    requireU8(f.flags, 'flags');
    const pathLen = f.pathHashes.length;
    if (pathLen > 0xff) throw new CodecError(`TRACE_DATA: ${pathLen} path hash bytes exceed a u8 path_len`);
    const n = pathLen >> (f.flags & 0x03);
    if (f.pathSnrs.length !== n) {
      throw new CodecError(`TRACE_DATA: ${f.pathSnrs.length} path SNRs, expected ${n} (path_len >> path_sz)`);
    }
    // fw: companion_radio-MyMesh.cpp:858-861 — dropped when it would overflow out_frame
    if (12 + pathLen + n + 1 > outFrameSize(ctx)) {
      throw new CodecError(`TRACE_DATA: path_len ${pathLen} too long; firmware drops the frame`);
    }
    w.u8(0).u8(pathLen).u8(f.flags).u32(f.tag).u32(f.authCode).bytes(f.pathHashes);
    for (const s of f.pathSnrs) w.i8(snrToWire(s));
    w.i8(snrToWire(f.finalSnr));
  },
});

export const telemetryResponseCodec: FrameCodec<TelemetryResponseFrame> = truncationGuard({
  code: PUSH.TELEMETRY_RESPONSE,
  type: 'TELEMETRY_RESPONSE',
  kind: 'push',
  decode(r) {
    r.u8(); // reserved — fw: companion_radio-MyMesh.cpp:744
    const pubKeyPrefix = r.bytes(PREFIX_SIZE); // fw: companion_radio-MyMesh.cpp:745-746
    return { type: 'TELEMETRY_RESPONSE', pubKeyPrefix, lpp: r.rest() }; // fw: companion_radio-MyMesh.cpp:747-748
  },
  encode(f, w) {
    w.u8(0);
    w.bytes(requireBytes('pubKeyPrefix', f.pubKeyPrefix, PREFIX_SIZE));
    w.bytes(f.lpp);
  },
});

export const binaryResponseCodec: FrameCodec<BinaryResponseFrame> = truncationGuard({
  code: PUSH.BINARY_RESPONSE,
  type: 'BINARY_RESPONSE',
  kind: 'push',
  decode(r) {
    r.u8(); // reserved — fw: companion_radio-MyMesh.cpp:755
    const tag = r.u32(); // fw: companion_radio-MyMesh.cpp:756-757
    return { type: 'BINARY_RESPONSE', tag, data: r.rest() }; // fw: companion_radio-MyMesh.cpp:758-759
  },
  encode(f, w) {
    w.u8(0).u32(f.tag).bytes(f.data);
  },
});

function readPath(r: ByteReader, field: string): { len: number; path: Uint8Array } {
  const len = r.u8();
  if (!isValidPathLen(len)) throw new CodecError(`PATH_DISCOVERY_RESPONSE: invalid ${field} 0x${len.toString(16)}`);
  return { len, path: r.bytes(pathByteLength(len)) };
}

function writePath(w: ByteWriter, len: number, path: Uint8Array, field: string): void {
  requireU8(len, field);
  // fw: companion_radio-MyMesh.cpp:787-788 — invalid path sizes: firmware sends nothing
  if (!isValidPathLen(len)) throw new CodecError(`PATH_DISCOVERY_RESPONSE: invalid ${field} 0x${len.toString(16)}`);
  if (path.length !== pathByteLength(len)) {
    throw new CodecError(`PATH_DISCOVERY_RESPONSE: ${field} implies ${pathByteLength(len)} bytes, got ${path.length}`);
  }
  w.u8(len).bytes(path); // fw: Packet.cpp:20-30 (writePath)
}

export const pathDiscoveryResponseCodec: FrameCodec<PathDiscoveryResponseFrame> = truncationGuard({
  code: PUSH.PATH_DISCOVERY_RESPONSE,
  type: 'PATH_DISCOVERY_RESPONSE',
  kind: 'push',
  decode(r) {
    r.u8(); // reserved — fw: companion_radio-MyMesh.cpp:792
    const pubKeyPrefix = r.bytes(PREFIX_SIZE); // fw: companion_radio-MyMesh.cpp:793-794
    const out = readPath(r, 'outPathLen'); // fw: companion_radio-MyMesh.cpp:795-796
    const inp = readPath(r, 'inPathLen'); // fw: companion_radio-MyMesh.cpp:797-798
    return {
      type: 'PATH_DISCOVERY_RESPONSE',
      pubKeyPrefix,
      outPathLen: out.len,
      outPath: out.path,
      inPathLen: inp.len,
      inPath: inp.path,
    };
  },
  encode(f, w) {
    w.u8(0);
    w.bytes(requireBytes('pubKeyPrefix', f.pubKeyPrefix, PREFIX_SIZE));
    writePath(w, f.outPathLen, f.outPath, 'outPathLen');
    writePath(w, f.inPathLen, f.inPath, 'inPathLen');
  },
});

export const controlDataCodec: FrameCodec<ControlDataFrame> = truncationGuard({
  code: PUSH.CONTROL_DATA,
  type: 'CONTROL_DATA',
  kind: 'push',
  decode(r) {
    const snr = r.i8() / 4; // fw: companion_radio-MyMesh.cpp:817
    const rssi = r.i8(); // fw: companion_radio-MyMesh.cpp:818
    const pathLen = r.u8(); // fw: companion_radio-MyMesh.cpp:819
    return { type: 'CONTROL_DATA', snr, rssi, pathLen, payload: r.rest() }; // fw: companion_radio-MyMesh.cpp:820-821
  },
  encode(f, w, ctx) {
    // fw: companion_radio-MyMesh.cpp:811-814 — payload_len + 4 > sizeof(out_frame) is dropped
    if (f.payload.length + 4 > outFrameSize(ctx)) {
      throw new CodecError(`CONTROL_DATA: ${f.payload.length}-byte payload too long; firmware drops the frame`);
    }
    requireU8(f.pathLen, 'pathLen');
    w.i8(snrToWire(f.snr)).i8(rssiToWire(f.rssi)).u8(f.pathLen).bytes(f.payload);
  },
});

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous codec table, discriminated by `code`/`type`
export const remoteCommandCodecs: CommandCodec<any>[] = [
  sendLoginCodec,
  sendStatusReqCodec,
  logoutCodec,
  sendTracePathCodec,
  sendTelemetryReqCodec,
  sendBinaryReqCodec,
  sendPathDiscoveryReqCodec,
  sendControlDataCodec,
  sendAnonReqCodec,
  sendChannelDataCodec,
  sendRawPacketCodec,
];

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous codec table, discriminated by `code`/`type`
export const remoteFrameCodecs: FrameCodec<any>[] = [
  channelDataRecvCodec,
  loginSuccessCodec,
  loginFailCodec,
  statusResponseCodec,
  logRxDataCodec,
  traceDataCodec,
  telemetryResponseCodec,
  binaryResponseCodec,
  pathDiscoveryResponseCodec,
  controlDataCodec,
];
