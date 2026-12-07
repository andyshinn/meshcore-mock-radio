/**
 * Companion codec — contacts, channels, text messages (V1 + V3), advert/contact pushes, path updates,
 * export/import/share contact, advert paths, message-queue frames and raw data.
 *
 * Authority: firmware companion-v1.18.0 (FIRMWARE_VER_CODE 14). Every layout below cites
 * `docs/firmware/companion_radio-MyMesh.cpp` unless another vendored file is named. The dispatcher
 * owns the leading code byte; codecs here start at byte 1 (see `src/codec/types.ts`).
 *
 * Unit conventions for typed frames:
 * - SNR is exposed in dB. On the wire it is `int8 = (int8_t)(snr * 4)` (C truncation toward zero).
 * - GPS lat/lon are exposed in degrees. On the wire they are `int32 = degrees * 1e6`
 *   (ContactInfo "6 dec places", fw: helpers-ContactInfo.h:17); the encoder rounds to the nearest 1e-6.
 * - Paths: `pathLen`/`outPathLen` is the raw `path_len` byte (bits 7-6 = hash size - 1, bits 5-0 = hop
 *   count, 0xFF = unknown/flood) and `path`/`outPath` holds the meaningful path bytes, i.e. the number
 *   `mesh::Packet::writePath` would copy (count × size, or 0 when that exceeds MAX_PATH_SIZE;
 *   fw: Packet.cpp:20-30).
 */
import { CMD, COMPANION_LIMITS, PUSH, RESP } from '../constants/companion.js';
import { MAX_PATH_SIZE, TXT_TYPE } from '../constants/packet.js';
import { isValidPathLen } from '../packet/path.js';
import { cStringBytes, lossyBytes, strncpyBytes } from '../packet/text.js';
import { ByteReader, type ByteWriter } from '../util/bytes.js';
import {
  cmdFrameLen,
  emptyFrame,
  maxFrameSize,
  pathByteLength,
  readZeroFilled,
  requireBytes,
  rssiToWire,
  snrFromWire,
  snrToWire,
  truncationGuard,
} from './common.js';
import { CodecError } from './errors.js';
import type { CodecContext, CommandCodec, FrameCodec } from './types.js';

const PUB_KEY_SIZE = COMPANION_LIMITS.PUB_KEY_SIZE; // 32, fw: MeshCore.h:8
const PREFIX_SIZE = COMPANION_LIMITS.PUB_KEY_PREFIX_SIZE; // 6, fw: companion_radio-MyMesh.cpp:451, :1139
const NAME_SIZE = COMPANION_LIMITS.CONTACT_NAME_SIZE; // 32, fw: companion_radio-MyMesh.cpp:181-182
const CHANNEL_NAME_SIZE = COMPANION_LIMITS.CHANNEL_NAME_SIZE; // 32, fw: companion_radio-MyMesh.cpp:1759-1760
const CHANNEL_SECRET_SIZE = COMPANION_LIMITS.CHANNEL_SECRET_SIZE; // 16, fw: companion_radio-MyMesh.cpp:1761-1762
/** Bytes of a signed message's sender prefix (`extra`, 4 bytes). fw: companion_radio-MyMesh.cpp:555 */
const SENDER_PREFIX_SIZE = 4;

// ---------------------------------------------------------------------------------------------
// Local helpers (shared ones live in ./common)
// ---------------------------------------------------------------------------------------------

/** Degrees → int32 × 1e6. */
function toE6(deg: number): number {
  return Math.round(deg * 1e6);
}

function fromE6(v: number): number {
  return v / 1e6;
}

/**
 * Reader over the rest of the body, zero-filled to at least `n` bytes. Mirrors the closest observable
 * behaviour of firmware branches with no length guard, which read stale `cmd_frame` bytes when short.
 */
function zeroFilled(r: ByteReader, n: number): ByteReader {
  const body = r.rest();
  if (body.length >= n) return new ByteReader(body);
  const buf = new Uint8Array(n);
  buf.set(body);
  return new ByteReader(buf);
}

/** Remaining bytes as UTF-8 without stopping at NUL (firmware copies an explicit length). */
function utf8All(r: ByteReader): string {
  return new TextDecoder().decode(r.rest());
}

/**
 * Decoded text plus the raw bytes when they do not survive a UTF-8 round trip (invalid sequences such as a
 * character cut at a byte limit, or a leading BOM that TextDecoder strips). Firmware memcpy's the frame bytes
 * onto the air unchanged, so handlers must send `textBytes` when present (same scheme as SEND_LOGIN passwordBytes).
 */
function rawText(raw: Uint8Array): { text: string; textBytes?: Uint8Array } {
  const text = new TextDecoder().decode(raw);
  const textBytes = lossyBytes(raw);
  return textBytes ? { text, textBytes } : { text };
}

/**
 * A `char name[size]` field read as firmware holds it: the bytes up to the first NUL, decoded into `name`, plus
 * `nameBytes` when they do not survive a UTF-8 round trip (firmware copies names as raw bytes and echoes them
 * verbatim; see `lossyBytes`).
 */
function rawName(raw: Uint8Array): { name: string; nameBytes?: Uint8Array } {
  const bytes = cStringBytes(raw);
  const name = new TextDecoder().decode(bytes);
  const nameBytes = lossyBytes(bytes);
  return nameBytes ? { name, nameBytes } : { name };
}

/** Write a `char[size]` name field: `nameBytes` (raw) or `utf8(name)`, cut bytewise to `size - 1`, NUL-padded. */
function writeName(w: ByteWriter, name: string, nameBytes: Uint8Array | undefined, size: number): void {
  if (nameBytes) w.fixed(nameBytes.subarray(0, size - 1), size);
  else w.cstr(name, size);
}

function commandCodec<T extends { type: string }>(c: CommandCodec<T>): CommandCodec<T> {
  return c;
}

// ---------------------------------------------------------------------------------------------
// Contact record (CONTACT, NEW_ADVERT) — 147-byte body
// ---------------------------------------------------------------------------------------------

/** Body length of a contact record frame: 32 + 3 + 64 + 32 + 4 × 4. fw: companion_radio-MyMesh.cpp:171-191 */
export const CONTACT_RECORD_SIZE = PUB_KEY_SIZE + 3 + MAX_PATH_SIZE + NAME_SIZE + 16;

/** One `ContactInfo` as written by `writeContactRespFrame`. fw: companion_radio-MyMesh.cpp:171-191 */
export interface ContactRecord {
  /** fw: contact.id.pub_key (32 bytes) */
  publicKey: Uint8Array;
  /** ADV_TYPE (`contact.type`; renamed to avoid clashing with the frame discriminator). */
  advType: number;
  /** CONTACT_FLAG bits. */
  flags: number;
  /** Raw `out_path_len` byte; 0xFF (OUT_PATH_UNKNOWN) = no known path. */
  outPathLen: number;
  /** Meaningful out-path bytes (`pathByteLength(outPathLen)`); the wire field is always 64 bytes, zero-padded. */
  outPath: Uint8Array;
  /** `char name[32]`; at most 31 UTF-8 bytes on the wire (strzcpy). */
  name: string;
  /**
   * The raw name bytes (up to the NUL). Firmware stores contact names as bytes and strzcpy's them into the record
   * (fw: companion_radio-MyMesh.cpp:181), valid UTF-8 or not. Decode sets it only when the bytes do not survive a
   * UTF-8 round trip through `name`; encode writes it instead of `name` (cut to 31 bytes).
   */
  nameBytes?: Uint8Array;
  /** Sender's advert timestamp, by THEIR clock (unix seconds). */
  lastAdvertTimestamp: number;
  /** Degrees; wire `gps_lat` int32 = lat × 1e6. */
  lat: number;
  /** Degrees; wire `gps_lon` int32 = lon × 1e6. */
  lon: number;
  /** Last modification, by the radio's clock (unix seconds). */
  lastmod: number;
}

/** Write a contact record body. fw: companion_radio-MyMesh.cpp:171-191 */
export function encodeContactRecord(c: ContactRecord, w: ByteWriter): void {
  w.bytes(requireBytes('publicKey', c.publicKey, PUB_KEY_SIZE)); // fw: companion_radio-MyMesh.cpp:174-175
  w.u8(c.advType); // fw: companion_radio-MyMesh.cpp:176
  w.u8(c.flags); // fw: companion_radio-MyMesh.cpp:177
  w.u8(c.outPathLen); // fw: companion_radio-MyMesh.cpp:178
  w.fixed(c.outPath, MAX_PATH_SIZE); // always 64 bytes. fw: companion_radio-MyMesh.cpp:179-180
  writeName(w, c.name, c.nameBytes, NAME_SIZE); // strzcpy: ≤31 raw bytes + NUL padding. fw: companion_radio-MyMesh.cpp:181-182
  w.u32(c.lastAdvertTimestamp); // fw: companion_radio-MyMesh.cpp:183-184
  w.i32(toE6(c.lat)); // fw: companion_radio-MyMesh.cpp:185-186
  w.i32(toE6(c.lon)); // fw: companion_radio-MyMesh.cpp:187-188
  w.u32(c.lastmod); // fw: companion_radio-MyMesh.cpp:189-190
}

/** Read a contact record body. fw: companion_radio-MyMesh.cpp:171-191 */
export function decodeContactRecord(r: ByteReader): ContactRecord {
  const publicKey = r.bytes(PUB_KEY_SIZE);
  const advType = r.u8();
  const flags = r.u8();
  const outPathLen = r.u8();
  const outPath = r.bytes(MAX_PATH_SIZE).slice(0, pathByteLength(outPathLen));
  const name = rawName(r.bytes(NAME_SIZE));
  const lastAdvertTimestamp = r.u32();
  const lat = fromE6(r.i32());
  const lon = fromE6(r.i32());
  const lastmod = r.u32();
  return { publicKey, advType, flags, outPathLen, outPath, ...name, lastAdvertTimestamp, lat, lon, lastmod };
}

// ---------------------------------------------------------------------------------------------
// Commands (client → radio)
// ---------------------------------------------------------------------------------------------

/** CMD_SEND_TXT_MSG (2). fw: companion_radio-MyMesh.cpp:1132-1146 */
export interface SendTxtMsgCommand {
  type: 'SEND_TXT_MSG';
  /** TXT_TYPE. PLAIN/CLI_DATA/CLI_COMMAND are sent; anything else gets ERR UNSUPPORTED_CMD once the
   *  recipient is found (radio behaviour, after the NOT_FOUND check; fw: companion_radio-MyMesh.cpp:1142, :1174-1176). */
  txtType: number;
  attempt: number;
  /** Sender timestamp (unix seconds). Firmware substitutes its own clock for CLI types (L1150). */
  timestamp: number;
  /** Recipient pubkey prefix (6 bytes). The encoder accepts a longer key and writes its first 6 bytes. */
  pubKeyPrefix: Uint8Array;
  /** Message text; firmware NUL-terminates at frame end, so decoding stops at the first NUL (L1146). */
  text: string;
  /**
   * The raw C-string bytes of the text (up to the first NUL). Firmware memcpy's them unchanged into the TXT_MSG
   * (fw: companion_radio-MyMesh.cpp:1143-1146, helpers-BaseChatMesh.cpp:452-459), valid UTF-8 or not, and checks
   * MAX_TEXT_LEN against their strlen. Decode sets it only when the bytes do not survive a UTF-8 round trip
   * through `text`; encode writes it instead of `text`.
   */
  textBytes?: Uint8Array;
}

/**
 * CMD_SEND_CHANNEL_TXT_MSG (3). fw-1.18 has no length guard (fw: companion_radio-MyMesh.cpp:1178-1197); fw-1.19 needs
 * `len >= 7` (fw-1.19: companion_radio-MyMesh.cpp:1167). The codec decodes both: a short frame is zero-filled and
 * flagged `shortFrame`, and the radio applies the profile's `channelTxtLengthGuard`.
 */
export interface SendChannelTxtMsgCommand {
  type: 'SEND_CHANNEL_TXT_MSG';
  /** Must be TXT_TYPE.PLAIN; anything else → ERR UNSUPPORTED_CMD (fw: companion_radio-MyMesh.cpp:1187-1188). */
  txtType: number;
  channelIdx: number;
  timestamp: number;
  /** Text, `len - 7` raw bytes passed with explicit length (fw: companion_radio-MyMesh.cpp:1192). */
  text: string;
  /**
   * The raw text bytes (explicit length, NULs included). Firmware memcpy's them into the GRP_TXT plaintext
   * (fw: helpers-BaseChatMesh.cpp:527-528). Decode sets it only when the bytes do not survive a UTF-8 round trip
   * through `text`; encode writes it instead of `text`.
   */
  textBytes?: Uint8Array;
  /**
   * Decode only: the frame was shorter than the 7 header bytes (code, txt_type, channel_idx, timestamp), so the missing
   * header bytes were zero-filled and `text` is empty. fw-1.19 answers such a frame ERR UNSUPPORTED_CMD
   * (fw-1.19: companion_radio-MyMesh.cpp:1167, :2052-2054). Ignored by encode.
   */
  shortFrame?: boolean;
}

/** CMD_GET_CONTACTS (4). fw: companion_radio-MyMesh.cpp:1238-1258 */
export interface GetContactsCommand {
  type: 'GET_CONTACTS';
  /** Optional lastmod filter, only read when the frame is ≥ 5 bytes; absent = 0 (fw: companion_radio-MyMesh.cpp:1242-1246). */
  since?: number;
}

/**
 * CMD_ADD_UPDATE_CONTACT (9). fw: companion_radio-MyMesh.cpp:1328, :194-216
 * `lat`/`lon` are present only when ≥ 8 bytes follow `last_advert` (L208) and `lastmod` only when 4 more
 * follow (L213). Without `lastmod` firmware stamps its RTC time (L1331); without gps an existing contact
 * keeps its old gps.
 */
export interface AddUpdateContactCommand {
  type: 'ADD_UPDATE_CONTACT';
  publicKey: Uint8Array;
  advType: number;
  flags: number;
  outPathLen: number;
  /** Meaningful out-path bytes; wire field is always 64 bytes (fw: companion_radio-MyMesh.cpp:202-203). */
  outPath: Uint8Array;
  /** 32-byte memcpy (fw: companion_radio-MyMesh.cpp:204); the encoder writes ≤31 bytes + NUL padding. */
  name: string;
  /**
   * The raw name bytes (up to the NUL). Firmware memcpy's them into `contact.name` (fw: companion_radio-MyMesh.cpp:204)
   * and echoes them in CONTACT records. Decode sets it only when the bytes do not survive a UTF-8 round trip through
   * `name`; encode writes it instead of `name`.
   */
  nameBytes?: Uint8Array;
  lastAdvertTimestamp: number;
  lat?: number;
  lon?: number;
  lastmod?: number;
}

/** CMD_SYNC_NEXT_MESSAGE (10). fw: companion_radio-MyMesh.cpp:1415-1423 */
export interface SyncNextMessageCommand {
  type: 'SYNC_NEXT_MESSAGE';
}

/** CMD_RESET_PATH (13). Guard len ≥ 33. fw: companion_radio-MyMesh.cpp:1317-1327 */
export interface ResetPathCommand {
  type: 'RESET_PATH';
  publicKey: Uint8Array;
}

/** CMD_REMOVE_CONTACT (15). No length guard. fw: companion_radio-MyMesh.cpp:1349-1358 */
export interface RemoveContactCommand {
  type: 'REMOVE_CONTACT';
  publicKey: Uint8Array;
}

/** CMD_SHARE_CONTACT (16). No length guard. fw: companion_radio-MyMesh.cpp:1359-1370 */
export interface ShareContactCommand {
  type: 'SHARE_CONTACT';
  publicKey: Uint8Array;
}

/** CMD_EXPORT_CONTACT (17). fw: companion_radio-MyMesh.cpp:1379-1408 */
export interface ExportContactCommand {
  type: 'EXPORT_CONTACT';
  /** Contact to export; absent (frame < 33 bytes) = export self (fw: companion_radio-MyMesh.cpp:1380). */
  publicKey?: Uint8Array;
}

/** CMD_IMPORT_CONTACT (18). Guard len > 98. fw: companion_radio-MyMesh.cpp:1409-1414 */
export interface ImportContactCommand {
  type: 'IMPORT_CONTACT';
  /** Raw on-air ADVERT packet; a non-advert gets ERR ILLEGAL_ARG from the radio (fw: helpers-BaseChatMesh.cpp:588-600). */
  advertPacket: Uint8Array;
}

/** CMD_SEND_RAW_DATA (25), v1.18 layout. fw: companion_radio-MyMesh.cpp:1557-1576 */
export interface SendRawDataCommand {
  type: 'SEND_RAW_DATA';
  /**
   * `ctx.fwVerCode >= 14`: path-hash encoded `path_len`; must pass `isValidPathLen` (so 0xFF/flood is
   * rejected; fw: companion_radio-MyMesh.cpp:1559-1560). `ctx.fwVerCode < 14` (companion-v1.17.1): a plain
   * byte count 0-127 (`int8_t`, negative → UNSUPPORTED_CMD; upstream companion-v1.17.1 MyMesh.cpp:1514-1515).
   */
  pathLen: number;
  /** fw >= 14: `pathByteLength(pathLen)` bytes; fw < 14: `pathLen` bytes. */
  path: Uint8Array;
  /** At least 4 bytes (fw: companion_radio-MyMesh.cpp:1563-1564). */
  payload: Uint8Array;
}

/** CMD_GET_CONTACT_BY_KEY (30). No length guard. fw: companion_radio-MyMesh.cpp:1371-1378 */
export interface GetContactByKeyCommand {
  type: 'GET_CONTACT_BY_KEY';
  publicKey: Uint8Array;
}

/** CMD_GET_CHANNEL (31). Guard len ≥ 2. fw: companion_radio-MyMesh.cpp:1752-1766 */
export interface GetChannelCommand {
  type: 'GET_CHANNEL';
  channelIdx: number;
}

/** CMD_SET_CHANNEL (32). Guard len ≥ 50; len ≥ 66 (256-bit secret) → UNSUPPORTED_CMD. fw: companion_radio-MyMesh.cpp:1767-1780 */
export interface SetChannelCommand {
  type: 'SET_CHANNEL';
  channelIdx: number;
  /** Firmware keeps at most 31 bytes, up to the first NUL (StrHelper::strncpy, fw: companion_radio-MyMesh.cpp:1772). */
  name: string;
  /**
   * The raw name bytes as firmware keeps them (≤ 31, a plain byte cut). Decode sets it only when the bytes do not
   * survive a UTF-8 round trip through `name`; encode writes it instead of `name`.
   */
  nameBytes?: Uint8Array;
  /** 16-byte (128-bit) secret. The encoder also accepts 32 bytes so the rejected 256-bit form can be produced. */
  secret: Uint8Array;
}

/** CMD_GET_ADVERT_PATH (42). Guard len ≥ 34. fw: companion_radio-MyMesh.cpp:1893-1913 */
export interface GetAdvertPathCommand {
  type: 'GET_ADVERT_PATH';
  /** Full key; firmware matches only its first 7 bytes (AdvertPath.pubkey_prefix). The reserved byte 1 is
   *  ignored on decode and written as 0 (fw: companion_radio-MyMesh.cpp:1894). */
  publicKey: Uint8Array;
}

export type ContactsCommand =
  | SendTxtMsgCommand
  | SendChannelTxtMsgCommand
  | GetContactsCommand
  | AddUpdateContactCommand
  | SyncNextMessageCommand
  | ResetPathCommand
  | RemoveContactCommand
  | ShareContactCommand
  | ExportContactCommand
  | ImportContactCommand
  | SendRawDataCommand
  | GetContactByKeyCommand
  | GetChannelCommand
  | SetChannelCommand
  | GetAdvertPathCommand;

/** Command whose body is just a 32-byte pubkey and has no length guard: missing bytes are zero-filled. */
function pubKeyCommand<T extends 'REMOVE_CONTACT' | 'SHARE_CONTACT' | 'GET_CONTACT_BY_KEY'>(
  code: number,
  type: T,
): CommandCodec<{ type: T; publicKey: Uint8Array }> {
  return {
    code,
    type,
    decode(r) {
      return { type, publicKey: readZeroFilled(r, PUB_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1350, :1360, :1372
    },
    encode(cmd, w) {
      w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
    },
  };
}

export const sendTxtMsgCodec = commandCodec<SendTxtMsgCommand>({
  code: CMD.SEND_TXT_MSG,
  type: 'SEND_TXT_MSG',
  decode(r) {
    if (cmdFrameLen(r) < 14) throw CodecError.unsupported('SEND_TXT_MSG: frame < 14 bytes'); // fw: companion_radio-MyMesh.cpp:1132
    const txtType = r.u8(); // fw: companion_radio-MyMesh.cpp:1134
    const attempt = r.u8(); // fw: companion_radio-MyMesh.cpp:1135
    const timestamp = r.u32(); // fw: companion_radio-MyMesh.cpp:1136-1138
    const pubKeyPrefix = r.bytes(PREFIX_SIZE); // fw: companion_radio-MyMesh.cpp:1139-1140
    const rest = r.rest();
    const nul = rest.indexOf(0);
    // text[tlen] = 0, then used as a C string (raw bytes). fw: companion_radio-MyMesh.cpp:1143-1146
    const body = rawText(nul >= 0 ? rest.subarray(0, nul) : rest);
    return { type: 'SEND_TXT_MSG', txtType, attempt, timestamp, pubKeyPrefix, ...body };
  },
  encode(cmd, w) {
    if (!(cmd.pubKeyPrefix instanceof Uint8Array) || cmd.pubKeyPrefix.length < PREFIX_SIZE) {
      throw new CodecError(`pubKeyPrefix must be at least ${PREFIX_SIZE} bytes`);
    }
    w.u8(cmd.txtType).u8(cmd.attempt).u32(cmd.timestamp);
    w.bytes(cmd.pubKeyPrefix.subarray(0, PREFIX_SIZE));
    if (cmd.textBytes) w.bytes(cmd.textBytes);
    else w.utf8(cmd.text);
  },
});

export const sendChannelTxtMsgCodec = commandCodec<SendChannelTxtMsgCommand>({
  code: CMD.SEND_CHANNEL_TXT_MSG,
  type: 'SEND_CHANNEL_TXT_MSG',
  decode(r) {
    // No length guard in fw-1.18 (fw: companion_radio-MyMesh.cpp:1178): zero-fill the 6 fixed header bytes and flag
    // the short frame for the fw-1.19 `len >= 7` guard (fw-1.19: companion_radio-MyMesh.cpp:1167).
    const shortFrame = r.remaining < 6;
    const z = zeroFilled(r, 6);
    const txtType = z.u8(); // fw: companion_radio-MyMesh.cpp:1180
    const channelIdx = z.u8(); // fw: companion_radio-MyMesh.cpp:1181
    const timestamp = z.u32(); // fw: companion_radio-MyMesh.cpp:1182-1184
    if (txtType !== TXT_TYPE.PLAIN) {
      throw CodecError.unsupported(`SEND_CHANNEL_TXT_MSG: txt_type ${txtType} is not PLAIN`); // fw: companion_radio-MyMesh.cpp:1187-1188
    }
    const body = rawText(z.rest()); // explicit length len - i, raw bytes. fw: companion_radio-MyMesh.cpp:1185, :1192
    return { type: 'SEND_CHANNEL_TXT_MSG', txtType, channelIdx, timestamp, ...body, ...(shortFrame ? { shortFrame } : {}) };
  },
  encode(cmd, w) {
    w.u8(cmd.txtType).u8(cmd.channelIdx).u32(cmd.timestamp);
    if (cmd.textBytes) w.bytes(cmd.textBytes);
    else w.utf8(cmd.text);
  },
});

export const getContactsCodec = commandCodec<GetContactsCommand>({
  code: CMD.GET_CONTACTS,
  type: 'GET_CONTACTS',
  decode(r) {
    if (cmdFrameLen(r) >= 5) return { type: 'GET_CONTACTS', since: r.u32() }; // fw: companion_radio-MyMesh.cpp:1242-1243
    return { type: 'GET_CONTACTS' }; // fw: companion_radio-MyMesh.cpp:1244-1245
  },
  encode(cmd, w) {
    if (cmd.since !== undefined) w.u32(cmd.since);
  },
});

/** Fixed part of ADD_UPDATE_CONTACT: everything up to and including last_advert (135 bytes). */
const ADD_UPDATE_FIXED = PUB_KEY_SIZE + 3 + MAX_PATH_SIZE + NAME_SIZE + 4;

export const addUpdateContactCodec = commandCodec<AddUpdateContactCommand>({
  code: CMD.ADD_UPDATE_CONTACT,
  type: 'ADD_UPDATE_CONTACT',
  decode(r) {
    const len = cmdFrameLen(r);
    if (len < 1 + 32 + 2 + 1) throw CodecError.unsupported('ADD_UPDATE_CONTACT: frame < 36 bytes'); // fw: companion_radio-MyMesh.cpp:1328
    // The guard is weaker than the 136-byte record: firmware reads stale bytes past `len`; zero-fill instead.
    const z = zeroFilled(r, ADD_UPDATE_FIXED);
    const publicKey = z.bytes(PUB_KEY_SIZE); // fw: companion_radio-MyMesh.cpp:197-198
    const advType = z.u8(); // fw: companion_radio-MyMesh.cpp:199
    const flags = z.u8(); // fw: companion_radio-MyMesh.cpp:200
    const outPathLen = z.u8(); // fw: companion_radio-MyMesh.cpp:201
    const outPath = z.bytes(MAX_PATH_SIZE).slice(0, pathByteLength(outPathLen)); // fw: companion_radio-MyMesh.cpp:202-203
    const name = rawName(z.bytes(NAME_SIZE)); // memcpy 32, raw bytes. fw: companion_radio-MyMesh.cpp:204-205
    const lastAdvertTimestamp = z.u32(); // fw: companion_radio-MyMesh.cpp:206-207
    const cmd: AddUpdateContactCommand = {
      type: 'ADD_UPDATE_CONTACT',
      publicKey,
      advType,
      flags,
      outPathLen,
      outPath,
      ...name,
      lastAdvertTimestamp,
    };
    let i = 1 + ADD_UPDATE_FIXED;
    if (len >= i + 8) {
      // fw: companion_radio-MyMesh.cpp:208-212
      cmd.lat = fromE6(z.i32());
      cmd.lon = fromE6(z.i32());
      i += 8;
      if (len >= i + 4) cmd.lastmod = z.u32(); // fw: companion_radio-MyMesh.cpp:213-215
    }
    return cmd;
  },
  encode(cmd, w) {
    const hasGps = cmd.lat !== undefined || cmd.lon !== undefined;
    if (hasGps && (cmd.lat === undefined || cmd.lon === undefined)) {
      throw new CodecError('ADD_UPDATE_CONTACT: lat and lon must be given together');
    }
    if (cmd.lastmod !== undefined && !hasGps) {
      // fw: companion_radio-MyMesh.cpp:208-215 — lastmod is only read after the gps pair.
      throw new CodecError('ADD_UPDATE_CONTACT: lastmod requires lat/lon (firmware reads it after the gps fields)');
    }
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
    w.u8(cmd.advType).u8(cmd.flags).u8(cmd.outPathLen);
    w.fixed(cmd.outPath, MAX_PATH_SIZE);
    writeName(w, cmd.name, cmd.nameBytes, NAME_SIZE);
    w.u32(cmd.lastAdvertTimestamp);
    if (hasGps) w.i32(toE6(cmd.lat as number)).i32(toE6(cmd.lon as number));
    if (cmd.lastmod !== undefined) w.u32(cmd.lastmod);
  },
});

export const syncNextMessageCodec = commandCodec<SyncNextMessageCommand>({
  code: CMD.SYNC_NEXT_MESSAGE,
  type: 'SYNC_NEXT_MESSAGE',
  decode() {
    return { type: 'SYNC_NEXT_MESSAGE' }; // no body; trailing bytes ignored. fw: companion_radio-MyMesh.cpp:1415
  },
  encode() {},
});

export const resetPathCodec = commandCodec<ResetPathCommand>({
  code: CMD.RESET_PATH,
  type: 'RESET_PATH',
  decode(r) {
    if (cmdFrameLen(r) < 1 + 32) throw CodecError.unsupported('RESET_PATH: frame < 33 bytes'); // fw: companion_radio-MyMesh.cpp:1317
    return { type: 'RESET_PATH', publicKey: r.bytes(PUB_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1318
  },
  encode(cmd, w) {
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
  },
});

export const removeContactCodec = pubKeyCommand(CMD.REMOVE_CONTACT, 'REMOVE_CONTACT');
export const shareContactCodec = pubKeyCommand(CMD.SHARE_CONTACT, 'SHARE_CONTACT');
export const getContactByKeyCodec = pubKeyCommand(CMD.GET_CONTACT_BY_KEY, 'GET_CONTACT_BY_KEY');

export const exportContactCodec = commandCodec<ExportContactCommand>({
  code: CMD.EXPORT_CONTACT,
  type: 'EXPORT_CONTACT',
  decode(r) {
    if (cmdFrameLen(r) < 1 + PUB_KEY_SIZE) return { type: 'EXPORT_CONTACT' }; // export SELF. fw: companion_radio-MyMesh.cpp:1380-1381
    return { type: 'EXPORT_CONTACT', publicKey: r.bytes(PUB_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1399
  },
  encode(cmd, w) {
    if (cmd.publicKey !== undefined) w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
  },
});

export const importContactCodec = commandCodec<ImportContactCommand>({
  code: CMD.IMPORT_CONTACT,
  type: 'IMPORT_CONTACT',
  decode(r) {
    if (!(cmdFrameLen(r) > 2 + 32 + 64)) throw CodecError.unsupported('IMPORT_CONTACT: frame ≤ 98 bytes'); // fw: companion_radio-MyMesh.cpp:1409
    return { type: 'IMPORT_CONTACT', advertPacket: r.rest() }; // &cmd_frame[1], len - 1. fw: companion_radio-MyMesh.cpp:1410
  },
  encode(cmd, w) {
    w.bytes(cmd.advertPacket);
  },
});

/**
 * First FIRMWARE_VER_CODE whose SEND_RAW_DATA `path_len` is path-hash encoded (v1.18.0 = 14,
 * fw: companion_radio-MyMesh.h:7). companion-v1.17.1 (FIRMWARE_VER_CODE 13, upstream
 * examples/companion_radio/MyMesh.h:8) reads it as a plain `int8_t` byte count.
 */
const SEND_RAW_DATA_HASHED_PATH_FW = 14;

export const sendRawDataCodec = commandCodec<SendRawDataCommand>({
  code: CMD.SEND_RAW_DATA,
  type: 'SEND_RAW_DATA',
  decode(r, ctx) {
    const len = cmdFrameLen(r);
    if (len < 6) throw CodecError.unsupported('SEND_RAW_DATA: frame < 6 bytes'); // fw: companion_radio-MyMesh.cpp:1557
    if (ctx.fwVerCode < SEND_RAW_DATA_HASHED_PATH_FW) {
      // fw <= 13 (upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1512-1527):
      // `int8_t path_len = cmd_frame[i++]; if (path_len >= 0 && i + path_len + 4 <= len) { path = &cmd_frame[i];
      // i += path_len; ... } else UNSUPPORTED_CMD` — no ILLEGAL_ARG branch, path_len is a byte count.
      const pathLen = r.i8(); // upstream companion-v1.17.1 MyMesh.cpp:1514
      if (pathLen < 0 || 2 + pathLen + 4 > len) {
        throw CodecError.unsupported(`SEND_RAW_DATA: path_len ${pathLen} invalid for a ${len}-byte frame (fw < 14)`); // upstream companion-v1.17.1 MyMesh.cpp:1515, :1525-1526
      }
      const path = r.bytes(pathLen); // upstream companion-v1.17.1 MyMesh.cpp:1516-1517
      return { type: 'SEND_RAW_DATA', pathLen, path, payload: r.rest() }; // upstream companion-v1.17.1 MyMesh.cpp:1518
    }
    const pathLen = r.u8(); // fw: companion_radio-MyMesh.cpp:1559
    if (!isValidPathLen(pathLen)) {
      throw CodecError.unsupported(`SEND_RAW_DATA: invalid path_len 0x${pathLen.toString(16)}`); // fw: companion_radio-MyMesh.cpp:1560, :1574-1575
    }
    const pathBytes = pathByteLength(pathLen); // fw: companion_radio-MyMesh.cpp:1562
    if (2 + pathBytes + 4 > len) {
      throw CodecError.illegalArg('SEND_RAW_DATA: payload < 4 bytes'); // fw: companion_radio-MyMesh.cpp:1563-1564
    }
    const path = r.bytes(pathBytes);
    const payload = r.rest(); // fw: companion_radio-MyMesh.cpp:1566
    return { type: 'SEND_RAW_DATA', pathLen, path, payload };
  },
  encode(cmd, w, ctx) {
    w.u8(cmd.pathLen);
    // fw >= 14: writePath length (fw: companion_radio-MyMesh.cpp:1562); fw < 14: path_len bytes
    // (upstream companion-v1.17.1 MyMesh.cpp:1516-1517).
    w.fixed(cmd.path, ctx.fwVerCode < SEND_RAW_DATA_HASHED_PATH_FW ? cmd.pathLen : pathByteLength(cmd.pathLen));
    w.bytes(cmd.payload);
  },
});

export const getChannelCodec = commandCodec<GetChannelCommand>({
  code: CMD.GET_CHANNEL,
  type: 'GET_CHANNEL',
  decode(r) {
    if (cmdFrameLen(r) < 2) throw CodecError.unsupported('GET_CHANNEL: frame < 2 bytes'); // fw: companion_radio-MyMesh.cpp:1752
    return { type: 'GET_CHANNEL', channelIdx: r.u8() }; // fw: companion_radio-MyMesh.cpp:1753
  },
  encode(cmd, w) {
    w.u8(cmd.channelIdx);
  },
});

export const setChannelCodec = commandCodec<SetChannelCommand>({
  code: CMD.SET_CHANNEL,
  type: 'SET_CHANNEL',
  decode(r) {
    const len = cmdFrameLen(r);
    if (len >= 2 + 32 + 32) throw CodecError.unsupported('SET_CHANNEL: 256-bit secrets not supported'); // fw: companion_radio-MyMesh.cpp:1767-1768
    if (len < 2 + 32 + 16) throw CodecError.unsupported('SET_CHANNEL: frame < 50 bytes'); // fw: companion_radio-MyMesh.cpp:1769
    const channelIdx = r.u8(); // fw: companion_radio-MyMesh.cpp:1770
    // StrHelper::strncpy(name, src, 32): copies up to 31 bytes, stopping at NUL. fw: companion_radio-MyMesh.cpp:1772
    // (upstream src/helpers/TxtDataHelpers.cpp:3-9 @ companion-v1.18.0)
    // — a plain byte cut kept raw (a multi-byte character split at byte 31 stays split, like firmware).
    const name = rawName(strncpyBytes(r.bytes(CHANNEL_NAME_SIZE), CHANNEL_NAME_SIZE));
    const secret = r.bytes(CHANNEL_SECRET_SIZE); // fw: companion_radio-MyMesh.cpp:1774
    return { type: 'SET_CHANNEL', channelIdx, ...name, secret };
  },
  encode(cmd, w) {
    const n = cmd.secret instanceof Uint8Array ? cmd.secret.length : -1;
    if (n !== CHANNEL_SECRET_SIZE && n !== 2 * CHANNEL_SECRET_SIZE) {
      throw new CodecError(`SET_CHANNEL: secret must be 16 (or 32) bytes, got ${n}`);
    }
    w.u8(cmd.channelIdx);
    writeName(w, cmd.name, cmd.nameBytes, CHANNEL_NAME_SIZE);
    w.bytes(cmd.secret);
  },
});

export const getAdvertPathCodec = commandCodec<GetAdvertPathCommand>({
  code: CMD.GET_ADVERT_PATH,
  type: 'GET_ADVERT_PATH',
  decode(r) {
    if (cmdFrameLen(r) < PUB_KEY_SIZE + 2) throw CodecError.unsupported('GET_ADVERT_PATH: frame < 34 bytes'); // fw: companion_radio-MyMesh.cpp:1893
    r.u8(); // reserved, "FUTURE use". fw: companion_radio-MyMesh.cpp:1894
    return { type: 'GET_ADVERT_PATH', publicKey: r.bytes(PUB_KEY_SIZE) }; // fw: companion_radio-MyMesh.cpp:1895
  },
  encode(cmd, w) {
    w.u8(0);
    w.bytes(requireBytes('publicKey', cmd.publicKey, PUB_KEY_SIZE));
  },
});

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous codec table, typed per entry above
export const contactsCommandCodecs: CommandCodec<any>[] = [
  sendTxtMsgCodec,
  sendChannelTxtMsgCodec,
  getContactsCodec,
  addUpdateContactCodec,
  syncNextMessageCodec,
  resetPathCodec,
  removeContactCodec,
  shareContactCodec,
  exportContactCodec,
  importContactCodec,
  sendRawDataCodec,
  getContactByKeyCodec,
  getChannelCodec,
  setChannelCodec,
  getAdvertPathCodec,
];

// ---------------------------------------------------------------------------------------------
// Responses (radio → client, < 0x80)
// ---------------------------------------------------------------------------------------------

/** RESP_CODE_CONTACTS_START (2). fw: companion_radio-MyMesh.cpp:1248-1252 */
export interface ContactsStartFrame {
  type: 'CONTACTS_START';
  /** Total contacts, NOT the `since`-filtered count (fw: companion_radio-MyMesh.cpp:1250). */
  totalCount: number;
}

/** RESP_CODE_CONTACT (3). fw: companion_radio-MyMesh.cpp:171-191, :1375, :2398 */
export interface ContactFrame extends ContactRecord {
  type: 'CONTACT';
}

/** RESP_CODE_END_OF_CONTACTS (4). fw: companion_radio-MyMesh.cpp:2404-2407 */
export interface EndOfContactsFrame {
  type: 'END_OF_CONTACTS';
  /** Largest lastmod among the contacts sent (0 if none), for the client's next `since`. */
  mostRecentLastmod: number;
}

/** RESP_CODE_SENT (6). fw: companion_radio-MyMesh.cpp:1167-1171 */
export interface SentFrame {
  type: 'SENT';
  /** Byte 1 = 1 when sent flood (`MSG_SEND_SENT_FLOOD`), else 0 (fw: companion_radio-MyMesh.cpp:1168). Decodes any non-zero as true. */
  isFlood: boolean;
  /** Expected ACK CRC (u32 LE; 0 = none expected). For SEND_LOGIN etc. this carries the request tag. */
  expectedAck: number;
  /** Estimated timeout in ms. */
  estTimeoutMs: number;
}

interface MsgRecvFields {
  /** Sender pubkey prefix (6 bytes). fw: companion_radio-MyMesh.cpp:451-452 */
  pubKeyPrefix: Uint8Array;
  /** Raw packet `path_len` when received flood, 0xFF when direct (fw: companion_radio-MyMesh.cpp:453). */
  pathLen: number;
  /** TXT_TYPE (fw: companion_radio-MyMesh.cpp:454). */
  txtType: number;
  /** Sender timestamp (fw: companion_radio-MyMesh.cpp:455-456). */
  senderTimestamp: number;
  /** 4-byte signer prefix; present iff `txtType` is SIGNED_PLAIN (fw: companion_radio-MyMesh.cpp:457-460, :555). */
  senderPrefix?: Uint8Array;
  /** Text; truncated in bytes so the whole frame fits MAX_FRAME_SIZE (fw: companion_radio-MyMesh.cpp:461-464). */
  text: string;
  /**
   * Encode only: the raw text bytes to write instead of UTF-8-encoding `text` (firmware memcpy's whatever bytes
   * the sender put on air, valid UTF-8 or not — fw: companion_radio-MyMesh.cpp:461-466). Never set by decode.
   */
  textBytes?: Uint8Array;
}

/** RESP_CODE_CONTACT_MSG_RECV (7), used when app_target_ver < 3. fw: companion_radio-MyMesh.cpp:449-466 */
export interface ContactMsgRecvFrame extends MsgRecvFields {
  type: 'CONTACT_MSG_RECV';
}

/** RESP_CODE_CONTACT_MSG_RECV_V3 (16), app_target_ver ≥ 3. fw: companion_radio-MyMesh.cpp:443-466 */
export interface ContactMsgRecvV3Frame extends MsgRecvFields {
  type: 'CONTACT_MSG_RECV_V3';
  /** dB; wire int8 = snr × 4 (fw: companion_radio-MyMesh.cpp:445). Reserved bytes 2-3 are written 0. */
  snr: number;
}

interface ChannelMsgFields {
  channelIdx: number;
  /** Raw packet `path_len` when flood, 0xFF when direct (fw: companion_radio-MyMesh.cpp:572). */
  pathLen: number;
  /** Always TXT_TYPE.PLAIN from firmware (fw: companion_radio-MyMesh.cpp:574). */
  txtType: number;
  timestamp: number;
  /** "<sender>: <msg>", truncated to fit MAX_FRAME_SIZE (fw: companion_radio-MyMesh.cpp:577-580). */
  text: string;
  /** Encode only: raw text bytes written verbatim instead of `text` (fw: companion_radio-MyMesh.cpp:577-582). Never set by decode. */
  textBytes?: Uint8Array;
}

/** RESP_CODE_CHANNEL_MSG_RECV (8), app_target_ver < 3. fw: companion_radio-MyMesh.cpp:567-582 */
export interface ChannelMsgRecvFrame extends ChannelMsgFields {
  type: 'CHANNEL_MSG_RECV';
}

/** RESP_CODE_CHANNEL_MSG_RECV_V3 (17), app_target_ver ≥ 3. fw: companion_radio-MyMesh.cpp:561-582 */
export interface ChannelMsgRecvV3Frame extends ChannelMsgFields {
  type: 'CHANNEL_MSG_RECV_V3';
  /** dB; wire int8 = snr × 4 (fw: companion_radio-MyMesh.cpp:563). */
  snr: number;
}

/** RESP_CODE_NO_MORE_MESSAGES (10). fw: companion_radio-MyMesh.cpp:1421-1422 */
export interface NoMoreMessagesFrame {
  type: 'NO_MORE_MESSAGES';
}

/** RESP_CODE_EXPORT_CONTACT (11). fw: companion_radio-MyMesh.cpp:1389-1394, :1402-1404 */
export interface ExportContactFrame {
  type: 'EXPORT_CONTACT';
  /** Raw on-air ADVERT packet (`Packet::writeTo`); a self export has ROUTE_TYPE_FLOOD forced (L1389). */
  advertPacket: Uint8Array;
}

/** RESP_CODE_CHANNEL_INFO (18). fw: companion_radio-MyMesh.cpp:1757-1763 */
export interface ChannelInfoFrame {
  type: 'CHANNEL_INFO';
  channelIdx: number;
  /** strcpy into a 32-byte slot; bytes after the NUL are unspecified in firmware and encoded as 0 here. */
  name: string;
  /**
   * The raw name bytes (strcpy of `channel.name`, fw: companion_radio-MyMesh.cpp:1759). Decode sets it only when the
   * bytes do not survive a UTF-8 round trip through `name`; encode writes it instead of `name`.
   */
  nameBytes?: Uint8Array;
  /** 16-byte secret (only 128-bit supported, L1762). */
  secret: Uint8Array;
}

/** RESP_CODE_ADVERT_PATH (22). fw: companion_radio-MyMesh.cpp:1906-1910 */
export interface AdvertPathFrame {
  type: 'ADVERT_PATH';
  /** When the advert was heard, by the radio's clock (unix seconds). */
  recvTimestamp: number;
  pathLen: number;
  /** `pathByteLength(pathLen)` bytes (writePath). */
  path: Uint8Array;
}

// ---------------------------------------------------------------------------------------------
// Pushes (radio → client, ≥ 0x80)
// ---------------------------------------------------------------------------------------------

/** PUSH_CODE_ADVERT (0x80): advert from an existing contact. fw: companion_radio-MyMesh.cpp:363-365 */
export interface AdvertFrame {
  type: 'ADVERT';
  publicKey: Uint8Array;
}

/** PUSH_CODE_PATH_UPDATED (0x81). fw: companion_radio-MyMesh.cpp:410-412 */
export interface PathUpdatedFrame {
  type: 'PATH_UPDATED';
  publicKey: Uint8Array;
}

/** PUSH_CODE_SEND_CONFIRMED (0x82). fw: companion_radio-MyMesh.cpp:426-430 */
export interface SendConfirmedFrame {
  type: 'SEND_CONFIRMED';
  /** The ACK CRC as received (4 raw bytes memcpy'd; read here as u32 LE, matching SENT.expectedAck). */
  ackCode: number;
  roundTripMs: number;
}

/** PUSH_CODE_MSG_WAITING (0x83). fw: companion_radio-MyMesh.cpp:471-472, :587-588 */
export interface MsgWaitingFrame {
  type: 'MSG_WAITING';
}

/** PUSH_CODE_RAW_DATA (0x84). fw: companion_radio-MyMesh.cpp:838-843 */
export interface RawDataFrame {
  type: 'RAW_DATA';
  /** dB; wire int8 = (int8_t)(lastSNR × 4). */
  snr: number;
  /** dBm; wire int8 = (int8_t)lastRSSI (truncated toward zero). */
  rssi: number;
  /**
   * Raw packet payload. Byte 3 (reserved, 0xFF) is written by the encoder and skipped on decode.
   * At most `maxFrameSize + 1 - 4` (173) bytes: firmware drops longer packets and the encoder throws
   * (fw: companion_radio-MyMesh.cpp:832-835).
   */
  payload: Uint8Array;
}

/** PUSH_CODE_NEW_ADVERT (0x8A): advert from a node not (yet) in contacts. fw: companion_radio-MyMesh.cpp:361 */
export interface NewAdvertFrame extends ContactRecord {
  type: 'NEW_ADVERT';
}

/** PUSH_CODE_CONTACT_DELETED (0x8F): oldest non-favourite contact overwritten. fw: companion_radio-MyMesh.cpp:345-347 */
export interface ContactDeletedFrame {
  type: 'CONTACT_DELETED';
  publicKey: Uint8Array;
}

/** PUSH_CODE_CONTACTS_FULL (0x90). fw: companion_radio-MyMesh.cpp:353-354 */
export interface ContactsFullFrame {
  type: 'CONTACTS_FULL';
}

export type ContactsFrame =
  | ContactsStartFrame
  | ContactFrame
  | EndOfContactsFrame
  | SentFrame
  | ContactMsgRecvFrame
  | ContactMsgRecvV3Frame
  | ChannelMsgRecvFrame
  | ChannelMsgRecvV3Frame
  | NoMoreMessagesFrame
  | ExportContactFrame
  | ChannelInfoFrame
  | AdvertPathFrame
  | AdvertFrame
  | PathUpdatedFrame
  | SendConfirmedFrame
  | MsgWaitingFrame
  | RawDataFrame
  | NewAdvertFrame
  | ContactDeletedFrame
  | ContactsFullFrame;

/**
 * Write `text` truncated (in bytes, like firmware's memcpy of `tlen`) so the frame — code byte plus the
 * `bodySoFar` bytes already written — does not exceed `ctx.maxFrameSize`. fw: companion_radio-MyMesh.cpp:461-466
 */
function writeTruncatedText(w: ByteWriter, text: string | Uint8Array, bodySoFar: number, ctx: CodecContext): void {
  const enc = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  const i = 1 + bodySoFar;
  const tlen = i + enc.length > maxFrameSize(ctx) ? Math.max(0, maxFrameSize(ctx) - i) : enc.length;
  w.bytes(enc.subarray(0, tlen));
}

function pubKeyPush<T extends 'ADVERT' | 'PATH_UPDATED' | 'CONTACT_DELETED'>(
  code: number,
  type: T,
): FrameCodec<{ type: T; publicKey: Uint8Array }> {
  return truncationGuard({
    code,
    type,
    kind: 'push',
    decode: (r) => ({ type, publicKey: r.bytes(PUB_KEY_SIZE) }),
    encode(f, w) {
      w.bytes(requireBytes('publicKey', f.publicKey, PUB_KEY_SIZE)); // memcpy(&out_frame[1], pub_key, 32)
    },
  });
}

function contactRecordFrame<T extends 'CONTACT' | 'NEW_ADVERT'>(
  code: number,
  type: T,
  kind: 'response' | 'push',
): FrameCodec<ContactRecord & { type: T }> {
  return truncationGuard<ContactRecord & { type: T }>({
    code,
    type,
    kind,
    decode: (r) => ({ type, ...decodeContactRecord(r) }),
    encode: (f, w) => encodeContactRecord(f, w),
  });
}

function decodeMsgFields(r: ByteReader): MsgRecvFields {
  const pubKeyPrefix = r.bytes(PREFIX_SIZE);
  const pathLen = r.u8();
  const txtType = r.u8();
  const senderTimestamp = r.u32();
  const out: MsgRecvFields = { pubKeyPrefix, pathLen, txtType, senderTimestamp, text: '' };
  if (txtType === TXT_TYPE.SIGNED_PLAIN) out.senderPrefix = r.bytes(SENDER_PREFIX_SIZE);
  out.text = utf8All(r);
  return out;
}

function encodeMsgFields(f: MsgRecvFields, w: ByteWriter, headerSoFar: number, ctx: CodecContext): void {
  const prefix = requireBytes('pubKeyPrefix', f.pubKeyPrefix, PREFIX_SIZE);
  w.bytes(prefix); // fw: companion_radio-MyMesh.cpp:451-452
  w.u8(f.pathLen); // fw: companion_radio-MyMesh.cpp:453
  w.u8(f.txtType); // fw: companion_radio-MyMesh.cpp:454
  w.u32(f.senderTimestamp); // fw: companion_radio-MyMesh.cpp:455-456
  let n = headerSoFar + PREFIX_SIZE + 6;
  if (f.txtType === TXT_TYPE.SIGNED_PLAIN) {
    w.fixed(f.senderPrefix ?? new Uint8Array(0), SENDER_PREFIX_SIZE); // fw: companion_radio-MyMesh.cpp:457-460
    n += SENDER_PREFIX_SIZE;
  }
  writeTruncatedText(w, f.textBytes ?? f.text, n, ctx); // fw: companion_radio-MyMesh.cpp:461-466
}

function decodeChannelFields(r: ByteReader): ChannelMsgFields {
  const channelIdx = r.u8();
  const pathLen = r.u8();
  const txtType = r.u8();
  const timestamp = r.u32();
  return { channelIdx, pathLen, txtType, timestamp, text: utf8All(r) };
}

function encodeChannelFields(f: ChannelMsgFields, w: ByteWriter, headerSoFar: number, ctx: CodecContext): void {
  w.u8(f.channelIdx); // fw: companion_radio-MyMesh.cpp:571
  w.u8(f.pathLen); // fw: companion_radio-MyMesh.cpp:572
  w.u8(f.txtType); // fw: companion_radio-MyMesh.cpp:574
  w.u32(f.timestamp); // fw: companion_radio-MyMesh.cpp:575-576
  writeTruncatedText(w, f.textBytes ?? f.text, headerSoFar + 7, ctx); // fw: companion_radio-MyMesh.cpp:577-582
}

export const contactsStartCodec = truncationGuard<ContactsStartFrame>({
  code: RESP.CONTACTS_START,
  type: 'CONTACTS_START',
  kind: 'response',
  decode: (r) => ({ type: 'CONTACTS_START', totalCount: r.u32() }),
  encode(f, w) {
    w.u32(f.totalCount); // fw: companion_radio-MyMesh.cpp:1250-1251
  },
});

export const contactCodec = contactRecordFrame(RESP.CONTACT, 'CONTACT', 'response');

export const endOfContactsCodec = truncationGuard<EndOfContactsFrame>({
  code: RESP.END_OF_CONTACTS,
  type: 'END_OF_CONTACTS',
  kind: 'response',
  decode: (r) => ({ type: 'END_OF_CONTACTS', mostRecentLastmod: r.u32() }),
  encode(f, w) {
    w.u32(f.mostRecentLastmod); // fw: companion_radio-MyMesh.cpp:2405-2406
  },
});

export const sentCodec = truncationGuard<SentFrame>({
  code: RESP.SENT,
  type: 'SENT',
  kind: 'response',
  decode: (r) => ({ type: 'SENT', isFlood: r.u8() !== 0, expectedAck: r.u32(), estTimeoutMs: r.u32() }),
  encode(f, w) {
    w.u8(f.isFlood ? 1 : 0); // fw: companion_radio-MyMesh.cpp:1168
    w.u32(f.expectedAck); // fw: companion_radio-MyMesh.cpp:1169
    w.u32(f.estTimeoutMs); // fw: companion_radio-MyMesh.cpp:1170
  },
});

export const contactMsgRecvCodec = truncationGuard<ContactMsgRecvFrame>({
  code: RESP.CONTACT_MSG_RECV,
  type: 'CONTACT_MSG_RECV',
  kind: 'response',
  decode: (r) => ({ type: 'CONTACT_MSG_RECV', ...decodeMsgFields(r) }),
  encode: (f, w, ctx) => encodeMsgFields(f, w, 0, ctx), // fw: companion_radio-MyMesh.cpp:449
});

export const contactMsgRecvV3Codec = truncationGuard<ContactMsgRecvV3Frame>({
  code: RESP.CONTACT_MSG_RECV_V3,
  type: 'CONTACT_MSG_RECV_V3',
  kind: 'response',
  decode(r) {
    const snr = snrFromWire(r.i8());
    r.u8(); // reserved1
    r.u8(); // reserved2
    return { type: 'CONTACT_MSG_RECV_V3', snr, ...decodeMsgFields(r) };
  },
  encode(f, w, ctx) {
    w.i8(snrToWire(f.snr)); // fw: companion_radio-MyMesh.cpp:445
    w.u8(0).u8(0); // reserved1, reserved2. fw: companion_radio-MyMesh.cpp:446-447
    encodeMsgFields(f, w, 3, ctx);
  },
});

export const channelMsgRecvCodec = truncationGuard<ChannelMsgRecvFrame>({
  code: RESP.CHANNEL_MSG_RECV,
  type: 'CHANNEL_MSG_RECV',
  kind: 'response',
  decode: (r) => ({ type: 'CHANNEL_MSG_RECV', ...decodeChannelFields(r) }),
  encode: (f, w, ctx) => encodeChannelFields(f, w, 0, ctx), // fw: companion_radio-MyMesh.cpp:567
});

export const channelMsgRecvV3Codec = truncationGuard<ChannelMsgRecvV3Frame>({
  code: RESP.CHANNEL_MSG_RECV_V3,
  type: 'CHANNEL_MSG_RECV_V3',
  kind: 'response',
  decode(r) {
    const snr = snrFromWire(r.i8());
    r.u8(); // reserved1
    r.u8(); // reserved2
    return { type: 'CHANNEL_MSG_RECV_V3', snr, ...decodeChannelFields(r) };
  },
  encode(f, w, ctx) {
    w.i8(snrToWire(f.snr)); // fw: companion_radio-MyMesh.cpp:563
    w.u8(0).u8(0); // fw: companion_radio-MyMesh.cpp:564-565
    encodeChannelFields(f, w, 3, ctx);
  },
});

export const noMoreMessagesCodec = emptyFrame<NoMoreMessagesFrame>(RESP.NO_MORE_MESSAGES, 'NO_MORE_MESSAGES');

export const exportContactFrameCodec = truncationGuard<ExportContactFrame>({
  code: RESP.EXPORT_CONTACT,
  type: 'EXPORT_CONTACT',
  kind: 'response',
  decode: (r) => ({ type: 'EXPORT_CONTACT', advertPacket: r.rest() }),
  encode(f, w) {
    w.bytes(f.advertPacket); // pkt->writeTo(&out_frame[1]). fw: companion_radio-MyMesh.cpp:1392, :1402
  },
});

export const channelInfoCodec = truncationGuard<ChannelInfoFrame>({
  code: RESP.CHANNEL_INFO,
  type: 'CHANNEL_INFO',
  kind: 'response',
  decode: (r) => ({
    type: 'CHANNEL_INFO',
    channelIdx: r.u8(),
    ...rawName(r.bytes(CHANNEL_NAME_SIZE)),
    secret: r.bytes(CHANNEL_SECRET_SIZE),
  }),
  encode(f, w) {
    w.u8(f.channelIdx); // fw: companion_radio-MyMesh.cpp:1758
    writeName(w, f.name, f.nameBytes, CHANNEL_NAME_SIZE); // strcpy (raw bytes) + i += 32. fw: companion_radio-MyMesh.cpp:1759-1760
    w.bytes(requireBytes('secret', f.secret, CHANNEL_SECRET_SIZE)); // fw: companion_radio-MyMesh.cpp:1761-1762
  },
});

export const advertPathCodec = truncationGuard<AdvertPathFrame>({
  code: RESP.ADVERT_PATH,
  type: 'ADVERT_PATH',
  kind: 'response',
  decode(r) {
    const recvTimestamp = r.u32();
    const pathLen = r.u8();
    return { type: 'ADVERT_PATH', recvTimestamp, pathLen, path: r.bytes(pathByteLength(pathLen)) };
  },
  encode(f, w) {
    w.u32(f.recvTimestamp); // fw: companion_radio-MyMesh.cpp:1907
    w.u8(f.pathLen); // fw: companion_radio-MyMesh.cpp:1908
    w.fixed(f.path, pathByteLength(f.pathLen)); // writePath. fw: companion_radio-MyMesh.cpp:1909
  },
});

export const advertCodec = pubKeyPush(PUSH.ADVERT, 'ADVERT'); // fw: companion_radio-MyMesh.cpp:363-365
export const pathUpdatedCodec = pubKeyPush(PUSH.PATH_UPDATED, 'PATH_UPDATED'); // fw: companion_radio-MyMesh.cpp:410-412

export const sendConfirmedCodec = truncationGuard<SendConfirmedFrame>({
  code: PUSH.SEND_CONFIRMED,
  type: 'SEND_CONFIRMED',
  kind: 'push',
  decode: (r) => ({ type: 'SEND_CONFIRMED', ackCode: r.u32(), roundTripMs: r.u32() }),
  encode(f, w) {
    w.u32(f.ackCode); // fw: companion_radio-MyMesh.cpp:427
    w.u32(f.roundTripMs); // fw: companion_radio-MyMesh.cpp:428-429
  },
});

export const msgWaitingCodec = emptyFrame<MsgWaitingFrame>(PUSH.MSG_WAITING, 'MSG_WAITING');

export const rawDataCodec = truncationGuard<RawDataFrame>({
  code: PUSH.RAW_DATA,
  type: 'RAW_DATA',
  kind: 'push',
  decode(r) {
    const snr = snrFromWire(r.i8());
    const rssi = r.i8();
    r.u8(); // reserved 0xFF
    return { type: 'RAW_DATA', snr, rssi, payload: r.rest() };
  },
  encode(f, w, ctx) {
    // fw: companion_radio-MyMesh.cpp:832-835 — payload_len + 4 > sizeof(out_frame) (MAX_FRAME_SIZE + 1,
    // fw: companion_radio-MyMesh.h:268) is dropped, never written.
    if (f.payload.length + 4 > maxFrameSize(ctx) + 1) {
      throw new CodecError(`RAW_DATA: ${f.payload.length}-byte payload too long; firmware drops the frame`);
    }
    w.i8(snrToWire(f.snr)); // fw: companion_radio-MyMesh.cpp:839
    w.i8(rssiToWire(f.rssi)); // fw: companion_radio-MyMesh.cpp:840
    w.u8(0xff); // reserved (possibly path_len in future). fw: companion_radio-MyMesh.cpp:841
    w.bytes(f.payload); // fw: companion_radio-MyMesh.cpp:842-843
  },
});

export const newAdvertCodec = contactRecordFrame(PUSH.NEW_ADVERT, 'NEW_ADVERT', 'push');
export const contactDeletedCodec = pubKeyPush(PUSH.CONTACT_DELETED, 'CONTACT_DELETED'); // fw: companion_radio-MyMesh.cpp:345-347
export const contactsFullCodec = emptyFrame<ContactsFullFrame>(PUSH.CONTACTS_FULL, 'CONTACTS_FULL');

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous codec table, typed per entry above
export const contactsFrameCodecs: FrameCodec<any>[] = [
  contactsStartCodec,
  contactCodec,
  endOfContactsCodec,
  sentCodec,
  contactMsgRecvCodec,
  channelMsgRecvCodec,
  noMoreMessagesCodec,
  exportContactFrameCodec,
  contactMsgRecvV3Codec,
  channelMsgRecvV3Codec,
  channelInfoCodec,
  advertPathCodec,
  advertCodec,
  pathUpdatedCodec,
  sendConfirmedCodec,
  msgWaitingCodec,
  rawDataCodec,
  newAdvertCodec,
  contactDeletedCodec,
  contactsFullCodec,
];
