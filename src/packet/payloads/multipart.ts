import { MAX_PACKET_PAYLOAD, PAYLOAD_TYPE } from '../../constants/packet.js';
import { ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';
import type { Packet } from '../packet.js';

/**
 * MULTIPART payload. fw: Mesh.cpp:574-587 (createMultiAck), Mesh.cpp:300-324 (receive)
 *   (remaining << 4 | inner_type) u8 | inner payload
 * Firmware only uses it for multi-ACKs (inner type ACK).
 */
export interface MultipartPayload {
  /** Packets of this sequence still to come (upper nibble). */
  remaining: number;
  /** Inner PAYLOAD_TYPE (lower nibble). */
  innerType: number;
  data: Uint8Array;
}

export function encodeMultipart(m: MultipartPayload): Uint8Array {
  check(m.remaining >= 0 && m.remaining <= 0x0f, 'multipart remaining must fit 4 bits');
  check(m.innerType >= 0 && m.innerType <= 0x0f, 'multipart innerType must fit 4 bits');
  check(1 + m.data.length > 2, 'MULTIPART payload must be > 2 bytes'); // fw: Mesh.cpp:301
  check(1 + m.data.length <= MAX_PACKET_PAYLOAD, 'MULTIPART payload too long');
  return new ByteWriter(1 + m.data.length)
    .u8((m.remaining << 4) | m.innerType) // fw: Mesh.cpp:582
    .bytes(m.data) // fw: Mesh.cpp:583
    .finish();
}

export function decodeMultipart(payload: Uint8Array): MultipartPayload {
  check(payload.length > 2, `MULTIPART payload too short (${payload.length})`); // fw: Mesh.cpp:301
  const b = payload[0] as number;
  return { remaining: b >> 4, innerType: b & 0x0f, data: payload.slice(1) }; // fw: Mesh.cpp:302-303
}

/**
 * The plain ACK packet a multi-ACK stands for: same header and path, payload minus byte 0.
 * Firmware builds this to check `wasSeen` and read the crc (fw: Mesh.cpp:305-317). Returns
 * undefined unless inner type is ACK with at least 4 bytes (fw: Mesh.cpp:305).
 */
export function multipartAckInner(packet: Packet): Packet | undefined {
  if (packet.payloadType !== PAYLOAD_TYPE.MULTIPART || packet.payload.length < 5) return undefined;
  const m = decodeMultipart(packet.payload);
  if (m.innerType !== PAYLOAD_TYPE.ACK) return undefined;
  // fw: Mesh.cpp:307 copies the header unchanged, so the payload type stays MULTIPART.
  return { ...packet, payload: m.data };
}
