import { MAX_PACKET_PAYLOAD, MAX_PATH_SIZE, TRACE_FLAG_PATH_SZ_MASK } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';
import { type Packet, packetPathLen } from '../packet.js';
import { splitPath } from '../path.js';

/**
 * TRACE payload. fw: Mesh.cpp:605-619 (createTrace), Mesh.cpp:693-704 (sendDirect appends the
 * route to the payload), Mesh.cpp:42-68 (receive/forward)
 *   tag u32 LE | auth_code u32 LE | flags u8 | route hashes (each `1 << (flags & 3)` bytes)
 * The SNRs collected so far live in the packet *path* (one int8 dB×4 byte per hop, fw: Mesh.cpp:61).
 */
export interface TracePayload {
  tag: number;
  authCode: number;
  flags: number;
  /** Raw concatenated route hashes the trace should visit. */
  pathHashes: Uint8Array;
}

export const TRACE_HEADER_SIZE = 9; // fw: Mesh.cpp:616

/** Bytes per route hash: `1 << (flags & 3)` (1, 2, 4 or 8). fw: Mesh.cpp:50, 58 */
export function traceHashSize(flags: number): number {
  return 1 << (flags & TRACE_FLAG_PATH_SZ_MASK);
}

export function encodeTrace(t: TracePayload): Uint8Array {
  check(Number.isInteger(t.flags) && t.flags >= 0 && t.flags <= 0xff, `trace flags must be a byte (got ${t.flags})`);
  const size = traceHashSize(t.flags);
  check(t.pathHashes.length % size === 0, `trace route length ${t.pathHashes.length} not a multiple of ${size}`); // fw: companion_radio-MyMesh.cpp:1817
  // fw: companion_radio-MyMesh.cpp:1817 — at most MAX_PATH_SIZE hops; forwarding stops at path_len
  // == MAX_PATH_SIZE anyway (fw: Mesh.cpp:43).
  check(
    t.pathHashes.length / size <= MAX_PATH_SIZE,
    `trace route has ${t.pathHashes.length / size} hops, max ${MAX_PATH_SIZE}`,
  );
  const w = new ByteWriter(TRACE_HEADER_SIZE + t.pathHashes.length);
  w.u32(t.tag); // fw: Mesh.cpp:613
  w.u32(t.authCode); // fw: Mesh.cpp:614
  w.u8(t.flags); // fw: Mesh.cpp:615
  w.bytes(t.pathHashes); // fw: Mesh.cpp:700
  const out = w.finish();
  check(out.length <= MAX_PACKET_PAYLOAD, `TRACE payload is ${out.length} bytes, max ${MAX_PACKET_PAYLOAD}`);
  return out;
}

export function decodeTrace(payload: Uint8Array): TracePayload {
  check(payload.length >= TRACE_HEADER_SIZE, `TRACE too short (${payload.length})`);
  const r = new ByteReader(payload);
  const tag = r.u32(); // fw: Mesh.cpp:46
  const authCode = r.u32(); // fw: Mesh.cpp:48
  const flags = r.u8(); // fw: Mesh.cpp:49
  return { tag, authCode, flags, pathHashes: r.rest() }; // fw: Mesh.cpp:52
}

/** Route hashes split per hop (a trailing partial entry is dropped). */
export function traceHops(t: TracePayload): Uint8Array[] {
  const size = traceHashSize(t.flags);
  const whole = t.pathHashes.length - (t.pathHashes.length % size);
  return splitPath(t.pathHashes.subarray(0, whole), size);
}

/** SNRs (dB) collected so far, from the packet path: int8 / 4. fw: Mesh.cpp:61, Packet.h:92 */
export function traceSnrs(packet: Packet): number[] {
  return Array.from(packet.path, (b) => ((b << 24) >> 24) / 4);
}

/**
 * The route hash the next forwarder must match, or undefined when the trace has reached the
 * end of its route (and is delivered to the current node). fw: Mesh.cpp:55-58
 */
export function traceNextHopHash(packet: Packet, t: TracePayload = decodeTrace(packet.payload)): Uint8Array | undefined {
  const pathSz = t.flags & TRACE_FLAG_PATH_SZ_MASK;
  const offset = packetPathLen(packet) << pathSz; // fw: Mesh.cpp:55
  if (offset >= t.pathHashes.length) return undefined; // fw: Mesh.cpp:56
  return t.pathHashes.slice(offset, offset + (1 << pathSz)); // fw: Mesh.cpp:58
}
