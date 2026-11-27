import { MAX_GROUP_DATA_LENGTH, MAX_TEXT_LEN } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';
import { cString, utf8 } from '../text.js';

/**
 * GRP_TXT plaintext. fw: helpers-BaseChatMesh.cpp:518-536 (sendGroupMessage), helpers-BaseChatMesh.cpp:411-430 (receive)
 *   timestamp u32 LE | flags u8 (txt_type << 2; firmware only accepts type PLAIN) | "<sender>: <message>"
 */
export interface GrpTxtPlain {
  timestamp: number;
  /** Raw flags byte. Firmware drops messages whose `flags >> 2` is not 0 (fw: helpers-BaseChatMesh.cpp:418). */
  flags: number;
  /** Full text as carried on air, e.g. "alice: hi". */
  text: string;
  /** Part before the first ": ", when present. */
  sender?: string;
  /** Part after the first ": " (or the whole text). */
  message: string;
}

export type GrpTxtPlainInput = { timestamp: number; flags?: number } & (
  | { sender: string; message: string }
  | { text: string }
);

/**
 * Encode GRP_TXT plaintext. With `sender`/`message`, mirrors sendGroupMessage including its
 * truncation of the message so that prefix + message <= MAX_TEXT_LEN bytes (fw: helpers-BaseChatMesh.cpp:527).
 */
export function encodeGrpTxtPlain(p: GrpTxtPlainInput): Uint8Array {
  const flags = p.flags ?? 0; // fw: helpers-BaseChatMesh.cpp:521 (TXT_TYPE_PLAIN)
  let body: Uint8Array;
  if ('text' in p) {
    body = utf8(p.text);
  } else {
    const prefix = utf8(`${p.sender}: `); // fw: helpers-BaseChatMesh.cpp:523
    let msg = utf8(p.message);
    if (msg.length + prefix.length > MAX_TEXT_LEN) msg = msg.subarray(0, Math.max(0, MAX_TEXT_LEN - prefix.length)); // fw: helpers-BaseChatMesh.cpp:527
    body = new Uint8Array(prefix.length + msg.length);
    body.set(prefix);
    body.set(msg, prefix.length);
  }
  check(body.indexOf(0) < 0, 'group text must not contain NUL');
  // fw: helpers-BaseChatMesh.cpp:531 — length excludes the NUL terminator.
  return new ByteWriter(5 + body.length).u32(p.timestamp).u8(flags).bytes(body).finish();
}

/** Split "<sender>: <message>" at the first ": ". */
export function splitGroupText(text: string): { sender?: string; message: string } {
  const i = text.indexOf(': ');
  return i >= 0 ? { sender: text.slice(0, i), message: text.slice(i + 2) } : { message: text };
}

/** Decode decrypted GRP_TXT plaintext; text stops at the first NUL (fw: helpers-BaseChatMesh.cpp:426-427). */
export function decodeGrpTxtPlain(data: Uint8Array): GrpTxtPlain {
  check(data.length >= 5, `GRP_TXT plaintext too short (${data.length})`); // fw: helpers-BaseChatMesh.cpp:412
  const r = new ByteReader(data);
  const timestamp = r.u32(); // fw: helpers-BaseChatMesh.cpp:424
  const flags = r.u8(); // fw: helpers-BaseChatMesh.cpp:417
  const text = cString(r.rest()); // fw: helpers-BaseChatMesh.cpp:430
  return { timestamp, flags, text, ...splitGroupText(text) };
}

/**
 * GRP_DATA plaintext. fw: helpers-BaseChatMesh.cpp:539-556 (sendGroupData), helpers-BaseChatMesh.cpp:431-448 (receive)
 *   data_type u16 LE | data_len u8 | data
 */
export interface GrpDataPlain {
  dataType: number;
  data: Uint8Array;
}

export function encodeGrpDataPlain(p: GrpDataPlain): Uint8Array {
  check(p.dataType >= 0 && p.dataType <= 0xffff, 'dataType must be a uint16');
  check(p.data.length <= MAX_GROUP_DATA_LENGTH, `group data max ${MAX_GROUP_DATA_LENGTH} bytes`); // fw: helpers-BaseChatMesh.cpp:544
  return new ByteWriter(3 + p.data.length)
    .u16(p.dataType) // fw: helpers-BaseChatMesh.cpp:550-551
    .u8(p.data.length) // fw: helpers-BaseChatMesh.cpp:552
    .bytes(p.data) // fw: helpers-BaseChatMesh.cpp:553
    .finish();
}

/** Decode decrypted GRP_DATA plaintext; `data_len` trims the AES padding. */
export function decodeGrpDataPlain(data: Uint8Array): GrpDataPlain {
  check(data.length >= 3, `GRP_DATA plaintext too short (${data.length})`); // fw: helpers-BaseChatMesh.cpp:432
  const dataType = (data[0] as number) | ((data[1] as number) << 8); // fw: helpers-BaseChatMesh.cpp:437
  const len = data[2] as number; // fw: helpers-BaseChatMesh.cpp:438
  check(len <= data.length - 3, `GRP_DATA data_len ${len} exceeds ${data.length - 3} available`); // fw: helpers-BaseChatMesh.cpp:441
  return { dataType, data: data.slice(3, 3 + len) };
}
