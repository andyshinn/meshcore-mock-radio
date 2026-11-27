import { MAX_PACKET_PAYLOAD } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';

/**
 * ACK payload. fw: Mesh.cpp:560-572 (createAck), Mesh.cpp:117-128 (receive)
 *   ack_crc u32 LE | [extra bytes]
 * Since v1.18 chat nodes send a 6-byte ACK for TXT_MSG: the 4-byte crc, an extended attempt
 * byte and one random byte (fw: helpers-BaseChatMesh.cpp:244-248, 256). Only the first 4 bytes
 * are matched; the rest only makes the packet hash unique.
 */
export interface AckPayload {
  crc: number;
  /** Bytes after the crc (empty for a classic 4-byte ACK). */
  extra: Uint8Array;
}

export function encodeAck(a: { crc: number; extra?: Uint8Array }): Uint8Array {
  check(Number.isInteger(a.crc) && a.crc >= 0 && a.crc <= 0xffffffff, `ack crc must be a uint32 (got ${a.crc})`);
  const extra = a.extra ?? new Uint8Array(0);
  check(4 + extra.length <= MAX_PACKET_PAYLOAD, 'ACK payload too long');
  return new ByteWriter(4 + extra.length).u32(a.crc).bytes(extra).finish(); // fw: Mesh.cpp:568
}

export function decodeAck(payload: Uint8Array): AckPayload {
  check(payload.length >= 4, `ACK too short (${payload.length})`); // fw: Mesh.cpp:121
  const r = new ByteReader(payload);
  return { crc: r.u32(), extra: r.rest() }; // fw: Mesh.cpp:120
}
