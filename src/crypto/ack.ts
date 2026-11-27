/**
 * ACK codes ("ack CRC") for text messages: SHA-256 over the plaintext message header + text
 * + a public key, truncated to 4 bytes. Packet wiring is done in the mesh layer.
 */
import { PUB_KEY_SIZE } from './constants.js';
import { sha256Truncated } from './hash.js';

const enc = new TextEncoder();

/**
 * Generic ack hash: SHA-256(msg || pubKey)[0..4].
 * fw: helpers-BaseChatMesh.cpp:245 (receiver, plain text: msg = data[0 .. 5+text_len], pubKey = sender),
 * :298 (signed plain: msg = data[0 .. 9+strlen], pubKey = receiver's own),
 * :462 (sender's expected ack: msg = temp[0 .. 5+text_len], pubKey = sender's own).
 */
export function ackHash(msg: Uint8Array, publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== PUB_KEY_SIZE) throw new RangeError(`public key must be ${PUB_KEY_SIZE} bytes`);
  return sha256Truncated(4, msg, publicKey);
}

/** `ackHash` read as the uint32 the firmware stores (memcpy on LE MCU). */
export function ackHashU32(msg: Uint8Array, publicKey: Uint8Array): number {
  const h = ackHash(msg, publicKey);
  return (h[0] | (h[1] << 8) | (h[2] << 16) | (h[3] << 24)) >>> 0;
}

/**
 * Ack code of a TXT_MSG: SHA-256(timestamp u32 LE || flags || text UTF-8 || sender pub)[0..4]
 * (no NUL terminator). `flags` is the full txt_type/attempt byte (data[4]); the sender's
 * `composeMsgPacket` stores `attempt & 3` there for plain text (fw: helpers-BaseChatMesh.cpp:457-462),
 * and the receiver hashes it as received (fw: helpers-BaseChatMesh.cpp:243-245).
 * `senderPublicKey` is the message author's key.
 */
export function textMessageAckHash(
  timestamp: number,
  flags: number,
  text: string | Uint8Array,
  senderPublicKey: Uint8Array,
): Uint8Array {
  const t = typeof text === 'string' ? enc.encode(text) : text;
  const msg = new Uint8Array(5 + t.length);
  new DataView(msg.buffer).setUint32(0, timestamp >>> 0, true);
  msg[4] = flags & 0xff;
  msg.set(t, 5);
  return ackHash(msg, senderPublicKey);
}
