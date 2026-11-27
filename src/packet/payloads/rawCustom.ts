import { MAX_PACKET_PAYLOAD } from '../../constants/packet.js';
import { check } from '../errors.js';

/**
 * RAW_CUSTOM: application-defined bytes, carried verbatim. Firmware only delivers it DIRECT
 * and never floods it. fw: Mesh.cpp:589-603 (createRawData), Mesh.cpp:292-299 (receive)
 */
export interface RawCustomPayload {
  data: Uint8Array;
}

export function encodeRawCustom(p: RawCustomPayload): Uint8Array {
  check(p.data.length <= MAX_PACKET_PAYLOAD, `RAW_CUSTOM is ${p.data.length} bytes, max ${MAX_PACKET_PAYLOAD}`); // fw: Mesh.cpp:590
  return p.data.slice();
}

export function decodeRawCustom(payload: Uint8Array): RawCustomPayload {
  return { data: payload.slice() };
}
