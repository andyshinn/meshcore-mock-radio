import { ANON_REQ_TYPE, type AnonReqTypeName } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';
import { decodePathLen, isValidPathLen, type PathHashSize, pathLenFor } from '../path.js';
import { cStringBytes, decodeRaw, encodeRaw } from '../text.js';

/** Max password bytes a chat node sends. fw: helpers-BaseChatMesh.cpp:612, 616 */
export const MAX_LOGIN_PASSWORD_LEN = 15;

/**
 * ANON_REQ plaintext variants.
 *
 * LOGIN (fw: helpers-BaseChatMesh.cpp:603-621):
 *   timestamp u32 | [room server: sync_since u32] | password (<= 15 bytes, no NUL)
 * A repeater/sensor treats byte 4 == 0 or >= ' ' as a password (fw: simple_repeater-MyMesh.cpp:582);
 * a room server always reads sync_since then the password at byte 8 (fw: simple_room_server-MyMesh.cpp:329-345).
 *
 * REGIONS / OWNER / BASIC (fw: simple_repeater-MyMesh.cpp:584-589, 147-205):
 *   timestamp u32 | type u8 | reply_path_len u8 | reply_path
 */
export type AnonReqPlain =
  | { type: 'LOGIN'; timestamp: number; password: string; syncSince?: number }
  | {
      type: AnonReqTypeName;
      timestamp: number;
      replyPathHashSize: PathHashSize;
      replyPath: Uint8Array;
    }
  | { type: 'UNKNOWN'; timestamp: number; data: Uint8Array };

export function encodeAnonReqPlain(p: AnonReqPlain): Uint8Array {
  const w = new ByteWriter(24);
  w.u32(p.timestamp); // fw: helpers-BaseChatMesh.cpp:609, 643
  switch (p.type) {
    case 'LOGIN': {
      if (p.syncSince !== undefined) w.u32(p.syncSince); // fw: helpers-BaseChatMesh.cpp:611
      const pw = encodeRaw(p.password); // a `decodeRaw` escape is its raw byte
      check(pw.indexOf(0) < 0, 'password must not contain NUL');
      w.bytes(pw.subarray(0, MAX_LOGIN_PASSWORD_LEN)); // fw: helpers-BaseChatMesh.cpp:612-613, 616-617
      break;
    }
    case 'UNKNOWN':
      w.bytes(p.data);
      break;
    default:
      w.u8(ANON_REQ_TYPE[p.type]); // fw: simple_repeater-MyMesh.cpp:584
      w.u8(pathLenFor(p.replyPath, p.replyPathHashSize)); // fw: simple_repeater-MyMesh.cpp:150
      w.bytes(p.replyPath); // fw: simple_repeater-MyMesh.cpp:153
  }
  return w.finish();
}

export interface DecodeAnonReqOptions {
  /** Parse as a room server does: sync_since then password, never a typed request. */
  roomServer?: boolean;
}

/**
 * Decode decrypted ANON_REQ plaintext (password stops at the first NUL / padding). The password is `decodeRaw`ed:
 * firmware `strcmp`s raw bytes, so bytes that are not UTF-8 stay distinct (as U+DC80..U+DCFF escapes).
 */
export function decodeAnonReqPlain(data: Uint8Array, opts: DecodeAnonReqOptions = {}): AnonReqPlain {
  check(data.length >= 4, `ANON_REQ plaintext too short (${data.length})`);
  const r = new ByteReader(data);
  const timestamp = r.u32(); // fw: simple_repeater-MyMesh.cpp:576
  if (opts.roomServer) {
    check(data.length >= 8, 'room login plaintext too short');
    const syncSince = r.u32(); // fw: simple_room_server-MyMesh.cpp:330
    return { type: 'LOGIN', timestamp, syncSince, password: decodeRaw(cStringBytes(r.rest())) }; // fw: simple_room_server-MyMesh.cpp:345
  }
  const b4 = data[4] ?? 0; // data[len] = 0 makes a missing byte read as NUL (fw: simple_repeater-MyMesh.cpp:578)
  if (b4 === 0 || b4 >= 0x20) {
    return { type: 'LOGIN', timestamp, password: decodeRaw(cStringBytes(data.subarray(4))) }; // fw: simple_repeater-MyMesh.cpp:582-583
  }
  const name = (Object.keys(ANON_REQ_TYPE) as AnonReqTypeName[]).find((k) => ANON_REQ_TYPE[k] === b4);
  const pathLen = data[5];
  if (name && pathLen !== undefined && isValidPathLen(pathLen)) {
    // fw: simple_repeater-MyMesh.cpp:150-153
    const { hashSize, byteLength } = decodePathLen(pathLen);
    if (data.length >= 6 + byteLength) {
      return {
        type: name,
        timestamp,
        replyPathHashSize: hashSize as PathHashSize,
        replyPath: data.slice(6, 6 + byteLength),
      };
    }
  }
  return { type: 'UNKNOWN', timestamp, data: data.slice(4) }; // fw: simple_repeater-MyMesh.cpp:591
}
