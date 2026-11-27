import { CTL_DISCOVER_PREFIX_ONLY, CTL_TYPE, CTL_TYPE_MASK, MAX_PACKET_PAYLOAD } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';

/**
 * CONTROL payloads. Byte 0's upper nibble is the sub-type (fw: simple_repeater-MyMesh.cpp:790);
 * when bit 7 is set the packet is zero-hop only (fw: Mesh.cpp:70-76).
 */
export interface ControlRaw {
  type: 'RAW';
  /** Payload byte 0 (sub-type in the high nibble, sub-type specific bits in the low nibble). */
  flags: number;
  data: Uint8Array;
}

/**
 * NODE_DISCOVER_REQ. fw: simple_repeater-MyMesh.cpp:846-857 (send), simple_repeater-MyMesh.cpp:791-805 (receive)
 *   0x80 | prefix_only(bit 0) | type_filter u8 | tag u32 LE | [since u32 LE]
 */
export interface ControlDiscoverReq {
  type: 'NODE_DISCOVER_REQ';
  /** Ask responders for an 8-byte pubkey prefix instead of the full key. */
  prefixOnly: boolean;
  /** Bitmask of `1 << ADV_TYPE.*` the requester wants replies from. */
  typeFilter: number;
  tag: number;
  /** Optional: only nodes whose discovery settings changed since this time reply. */
  since?: number;
}

/**
 * NODE_DISCOVER_RESP. fw: simple_repeater-MyMesh.cpp:807-813
 *   0x90 | node_type(low nibble) | snr i8 (dB×4) | tag u32 LE | pub_key (8 or 32 bytes)
 */
export interface ControlDiscoverResp {
  type: 'NODE_DISCOVER_RESP';
  /** ADV_TYPE of the responder. */
  nodeType: number;
  /** Inbound SNR of the request at the responder, raw int8 (dB × 4). */
  snr: number;
  tag: number;
  /** Full 32-byte key, or 8-byte prefix when the request had prefixOnly. */
  publicKey: Uint8Array;
}

export type ControlPayload = ControlDiscoverReq | ControlDiscoverResp | ControlRaw;

export function encodeControl(c: ControlPayload): Uint8Array {
  const w = new ByteWriter(16);
  switch (c.type) {
    case 'NODE_DISCOVER_REQ':
      check(c.typeFilter >= 0 && c.typeFilter <= 0xff, 'typeFilter must be a byte');
      w.u8(CTL_TYPE.NODE_DISCOVER_REQ | (c.prefixOnly ? CTL_DISCOVER_PREFIX_ONLY : 0)); // fw: simple_repeater-MyMesh.cpp:848
      w.u8(c.typeFilter); // fw: simple_repeater-MyMesh.cpp:849
      w.u32(c.tag); // fw: simple_repeater-MyMesh.cpp:850
      if (c.since !== undefined) w.u32(c.since); // fw: simple_repeater-MyMesh.cpp:854 (optional, fw: simple_repeater-MyMesh.cpp:799)
      break;
    case 'NODE_DISCOVER_RESP':
      check(c.nodeType >= 0 && c.nodeType <= 0x0f, 'nodeType must fit 4 bits');
      check(c.snr >= -128 && c.snr <= 127, 'snr must be an int8 (dB × 4)');
      w.u8(CTL_TYPE.NODE_DISCOVER_RESP | c.nodeType); // fw: simple_repeater-MyMesh.cpp:809
      w.i8(c.snr); // fw: simple_repeater-MyMesh.cpp:810
      w.u32(c.tag); // fw: simple_repeater-MyMesh.cpp:811
      w.bytes(c.publicKey); // fw: simple_repeater-MyMesh.cpp:812-813
      break;
    case 'RAW':
      check(c.flags >= 0 && c.flags <= 0xff, 'flags must be a byte');
      w.u8(c.flags).bytes(c.data);
      break;
  }
  const out = w.finish();
  check(out.length <= MAX_PACKET_PAYLOAD, `CONTROL payload is ${out.length} bytes, max ${MAX_PACKET_PAYLOAD}`); // fw: Mesh.cpp:622
  return out;
}

/**
 * Decode a CONTROL payload. Recognised sub-types with enough bytes (>= 6, fw:
 * simple_repeater-MyMesh.cpp:791, 818) become typed; anything else is returned RAW.
 */
export function decodeControl(payload: Uint8Array): ControlPayload {
  check(payload.length >= 1, 'CONTROL payload empty');
  const flags = payload[0] as number;
  const sub = flags & CTL_TYPE_MASK; // fw: simple_repeater-MyMesh.cpp:790
  if (sub === CTL_TYPE.NODE_DISCOVER_REQ && payload.length >= 6) {
    const r = new ByteReader(payload);
    r.u8();
    const typeFilter = r.u8(); // fw: simple_repeater-MyMesh.cpp:796
    const tag = r.u32(); // fw: simple_repeater-MyMesh.cpp:798
    const req: ControlDiscoverReq = {
      type: 'NODE_DISCOVER_REQ',
      prefixOnly: (flags & CTL_DISCOVER_PREFIX_ONLY) !== 0,
      typeFilter,
      tag,
    };
    if (r.remaining >= 4) req.since = r.u32(); // fw: simple_repeater-MyMesh.cpp:800-802
    return req;
  }
  if (sub === CTL_TYPE.NODE_DISCOVER_RESP && payload.length >= 6) {
    const r = new ByteReader(payload);
    r.u8();
    const snr = r.i8(); // fw: simple_repeater-MyMesh.cpp:810
    const tag = r.u32(); // fw: simple_repeater-MyMesh.cpp:833
    return { type: 'NODE_DISCOVER_RESP', nodeType: flags & 0x0f, snr, tag, publicKey: r.rest() }; // fw: simple_repeater-MyMesh.cpp:819, 838
  }
  return { type: 'RAW', flags, data: payload.slice(1) };
}
