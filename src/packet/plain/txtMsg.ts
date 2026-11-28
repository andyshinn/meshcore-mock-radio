import { MAX_TEXT_LEN, TXT_TYPE } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';
import { cStrLen, utf8 } from '../text.js';

/**
 * TXT_MSG plaintext (encrypted inside a DatagramPayload).
 * fw: helpers-BaseChatMesh.cpp:451-470 (composeMsgPacket), helpers-BaseChatMesh.cpp:492-501 (sendCommandData),
 *     helpers-BaseChatMesh.cpp:231-310 (receive)
 *   timestamp u32 LE | flags u8 = (txt_type << 2) | (attempt & 3) | [SIGNED_PLAIN: sender pubkey prefix[4]]
 *   | text (no NUL) | [PLAIN with attempt > 3: NUL, attempt u8]
 * Only composeMsgPacket (PLAIN) adds the extended-attempt tail; sendCommandData
 * (fw: helpers-BaseChatMesh.cpp:492-501) and the room server's SIGNED_PLAIN push
 * (fw: simple_room_server-MyMesh.cpp:77-85) never do, so for those types attempt must be 0..3.
 */
export interface TxtMsgPlain {
  timestamp: number;
  /** TXT_TYPE.* (flags >> 2). */
  txtType: number;
  /**
   * Send attempt. 0..3 live in the flags' low bits; for PLAIN, larger values (up to 255) are also
   * appended after a NUL at the end of the text (fw: helpers-BaseChatMesh.cpp:465-468). Other
   * types carry only `attempt & 3` (fw: helpers-BaseChatMesh.cpp:498), so encode rejects > 3.
   */
  attempt: number;
  /** SIGNED_PLAIN only: first 4 bytes of the original author's pub key (fw: helpers-BaseChatMesh.cpp:295). */
  senderPubKeyPrefix?: Uint8Array;
  text: string;
  /**
   * Encode only: raw text bytes written instead of `utf8(text)` — firmware memcpy's the client's bytes, valid
   * UTF-8 or not (fw: helpers-BaseChatMesh.cpp:459). Same NUL / MAX_TEXT_LEN rules apply.
   */
  textBytes?: Uint8Array;
}

export const SIGNED_PREFIX_SIZE = 4; // fw: helpers-BaseChatMesh.cpp:295 (&data[5] .. &data[9])

export function encodeTxtMsgPlain(m: TxtMsgPlain): Uint8Array {
  check(Number.isInteger(m.txtType) && m.txtType >= 0 && m.txtType <= 0x3f, `invalid txtType ${m.txtType}`);
  check(Number.isInteger(m.attempt) && m.attempt >= 0 && m.attempt <= 0xff, `invalid attempt ${m.attempt}`);
  const extended = m.attempt > 3;
  // fw: helpers-BaseChatMesh.cpp:465-468 — only composeMsgPacket (PLAIN) can carry attempt > 3;
  // sendCommandData (:498) and room SIGNED_PLAIN (simple_room_server-MyMesh.cpp:77) keep attempt & 3 only.
  check(!extended || m.txtType === TXT_TYPE.PLAIN, `attempt ${m.attempt} > 3 only possible for PLAIN`);
  const text = m.textBytes ?? utf8(m.text);
  check(text.indexOf(0) < 0, 'text must not contain NUL');
  check(text.length <= MAX_TEXT_LEN, `text is ${text.length} bytes, max ${MAX_TEXT_LEN}`); // fw: helpers-BaseChatMesh.cpp:453, 494
  check(
    !extended || text.length <= MAX_TEXT_LEN - 2,
    `text is ${text.length} bytes, max ${MAX_TEXT_LEN - 2} with an extended attempt`,
  ); // fw: helpers-BaseChatMesh.cpp:454
  const w = new ByteWriter(16 + text.length);
  w.u32(m.timestamp); // fw: helpers-BaseChatMesh.cpp:457
  w.u8((m.attempt & 3) | (m.txtType << 2)); // fw: helpers-BaseChatMesh.cpp:458, 498
  if (m.txtType === TXT_TYPE.SIGNED_PLAIN) {
    check(m.senderPubKeyPrefix?.length === SIGNED_PREFIX_SIZE, 'SIGNED_PLAIN needs a 4-byte senderPubKeyPrefix');
    w.bytes(m.senderPubKeyPrefix);
  }
  w.bytes(text); // fw: helpers-BaseChatMesh.cpp:459
  if (extended) {
    w.u8(0); // fw: helpers-BaseChatMesh.cpp:466
    w.u8(m.attempt); // fw: helpers-BaseChatMesh.cpp:467
  }
  return w.finish();
}

/**
 * Decode decrypted TXT_MSG plaintext (may carry AES zero padding). Text stops at the first NUL,
 * as firmware treats it as a C string (fw: helpers-BaseChatMesh.cpp:236-237).
 */
export function decodeTxtMsgPlain(data: Uint8Array): TxtMsgPlain {
  check(data.length >= 5, `TXT_MSG plaintext too short (${data.length})`); // fw: helpers-BaseChatMesh.cpp:231
  const r = new ByteReader(data);
  const timestamp = r.u32(); // fw: helpers-BaseChatMesh.cpp:233
  const flags = r.u8();
  const txtType = flags >> 2; // fw: helpers-BaseChatMesh.cpp:234
  let attempt = flags & 3;
  const out: TxtMsgPlain = { timestamp, txtType, attempt, text: '' };
  let textStart = 5;
  if (txtType === TXT_TYPE.SIGNED_PLAIN) {
    check(data.length >= 5 + SIGNED_PREFIX_SIZE, 'SIGNED_PLAIN plaintext too short');
    out.senderPubKeyPrefix = data.slice(5, 9); // fw: helpers-BaseChatMesh.cpp:295
    textStart = 9;
  }
  const textLen = cStrLen(data, textStart);
  out.text = new TextDecoder().decode(data.subarray(textStart, textStart + textLen));
  // fw: helpers-BaseChatMesh.cpp:247 — extended attempt byte sits right after the text's NUL.
  const ext = data[textStart + textLen + 1];
  if (txtType === TXT_TYPE.PLAIN && ext !== undefined && ext > 3) attempt = ext;
  out.attempt = attempt;
  return out;
}

/**
 * The plaintext prefix an ACK hash covers: timestamp, flags[, prefix] and the text (without NUL
 * or extended attempt). The ACK crc is sha256(this ‖ pub_key)[0..4] — for PLAIN the sender's
 * key (fw: helpers-BaseChatMesh.cpp:245, 462), for SIGNED_PLAIN the receiver's (fw: helpers-BaseChatMesh.cpp:298).
 */
export function txtMsgAckInput(data: Uint8Array): Uint8Array {
  check(data.length >= 5, 'TXT_MSG plaintext too short');
  const start = data[4] !== undefined && data[4] >> 2 === TXT_TYPE.SIGNED_PLAIN ? 9 : 5;
  return data.slice(0, start + cStrLen(data, start));
}
