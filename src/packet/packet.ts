import { sha256 } from '@noble/hashes/sha2.js';
import {
  MAX_HASH_SIZE,
  MAX_PACKET_PAYLOAD,
  MAX_PATH_SIZE,
  MAX_TRANS_UNIT,
  PAYLOAD_TYPE,
  PAYLOAD_VER,
  type PayloadType,
  PH,
  ROUTE_TYPE,
  type RouteType,
} from '../constants/packet.js';
import { ByteWriter } from '../util/bytes.js';
import { check, PacketFormatError } from './errors.js';
import { decodePathLen, type PathHashSize, pathLenFor, splitPath } from './path.js';

/**
 * One on-air packet, structurally decoded (no crypto).
 * Wire format (fw: Packet.cpp:52-63, Dispatcher.cpp:149-188):
 *   header u8 | [transport_codes u16 LE ×2 if TRANSPORT_*] | path_len u8 | path | payload
 */
export interface Packet {
  routeType: RouteType;
  payloadType: PayloadType;
  /** Header bits 7..6. Firmware only accepts PAYLOAD_VER.V1 on receive. */
  payloadVersion: number;
  /** Present iff routeType is TRANSPORT_FLOOD or TRANSPORT_DIRECT. */
  transportCodes?: [number, number];
  /** Bytes per hop in `path` (path_len bits 7..6, +1). */
  pathHashSize: PathHashSize;
  /**
   * Raw concatenated hop hashes, `hops × pathHashSize` bytes. For TRACE packets this holds
   * one SNR byte (int8, dB×4) per hop already traversed (fw: Mesh.cpp:61), with pathHashSize 1.
   */
  path: Uint8Array;
  payload: Uint8Array;
}

/** True for the two route types that carry transport codes. fw: Packet.h:67 */
export function hasTransportCodes(routeType: number): boolean {
  return routeType === ROUTE_TYPE.TRANSPORT_FLOOD || routeType === ROUTE_TYPE.TRANSPORT_DIRECT;
}

/** fw: Packet.h:64 */
export function isRouteFlood(routeType: number): boolean {
  return routeType === ROUTE_TYPE.FLOOD || routeType === ROUTE_TYPE.TRANSPORT_FLOOD;
}

/** fw: Packet.h:65 */
export function isRouteDirect(routeType: number): boolean {
  return routeType === ROUTE_TYPE.DIRECT || routeType === ROUTE_TYPE.TRANSPORT_DIRECT;
}

/** Build the header byte. fw: Packet.h:8-12, 62-77 */
export function encodeHeader(routeType: number, payloadType: number, payloadVersion: number = PAYLOAD_VER.V1): number {
  check(Number.isInteger(routeType) && routeType >= 0 && routeType <= PH.ROUTE_MASK, `invalid route type ${routeType}`);
  check(
    Number.isInteger(payloadType) && payloadType >= 0 && payloadType <= PH.TYPE_MASK,
    `invalid payload type ${payloadType}`,
  );
  check(
    Number.isInteger(payloadVersion) && payloadVersion >= 0 && payloadVersion <= PH.VER_MASK,
    `invalid payload version ${payloadVersion}`,
  );
  return (
    (routeType & PH.ROUTE_MASK) |
    ((payloadType & PH.TYPE_MASK) << PH.TYPE_SHIFT) |
    ((payloadVersion & PH.VER_MASK) << PH.VER_SHIFT)
  );
}

export interface Header {
  routeType: RouteType;
  payloadType: PayloadType;
  payloadVersion: number;
}

/** Split the header byte. fw: Packet.h:62, 72, 77 */
export function decodeHeader(header: number): Header {
  return {
    routeType: (header & PH.ROUTE_MASK) as RouteType,
    payloadType: (header >> PH.TYPE_SHIFT) & PH.TYPE_MASK,
    payloadVersion: (header >> PH.VER_SHIFT) & PH.VER_MASK,
  };
}

/** The `path_len` byte this packet carries on air (hash-size bits + hop count). */
export function packetPathLen(packet: Packet): number {
  return pathLenFor(packet.path, packet.pathHashSize);
}

/** Number of hops in the packet path. fw: Packet.h:80 */
export function pathHashCount(packet: Packet): number {
  return Math.floor(packet.path.length / packet.pathHashSize);
}

/** The packet path split into per-hop hashes (each `pathHashSize` bytes). */
export function pathHops(packet: Packet): Uint8Array[] {
  return splitPath(packet.path, packet.pathHashSize);
}

/**
 * Encode to wire bytes. Mirrors Packet::writeTo (fw: Packet.cpp:52-63) plus the send-side
 * validation in Dispatcher::sendPacket (fw: Dispatcher.cpp:372) and checkSend (fw: Dispatcher.cpp:320).
 * `transportCodes` is required for TRANSPORT_* routes and ignored otherwise.
 */
export function encodePacket(packet: Packet): Uint8Array {
  const header = encodeHeader(packet.routeType, packet.payloadType, packet.payloadVersion);
  const pathLen = packetPathLen(packet); // validates path (fw: Packet.cpp:13-18)
  check(packet.payload.length <= MAX_PACKET_PAYLOAD, `payload is ${packet.payload.length} bytes, max ${MAX_PACKET_PAYLOAD}`); // fw: Dispatcher.cpp:372
  const w = new ByteWriter(2 + 4 + packet.path.length + packet.payload.length);
  w.u8(header); // fw: Packet.cpp:54
  if (hasTransportCodes(packet.routeType)) {
    const tc = packet.transportCodes;
    check(tc !== undefined, 'transportCodes required for TRANSPORT_* route types');
    for (const c of tc) check(Number.isInteger(c) && c >= 0 && c <= 0xffff, `transport code ${c} is not a uint16`);
    w.u16(tc[0]).u16(tc[1]); // fw: Packet.cpp:56-57 (memcpy of uint16_t, LE)
  }
  w.u8(pathLen); // fw: Packet.cpp:59
  w.bytes(packet.path); // fw: Packet.cpp:60
  w.bytes(packet.payload); // fw: Packet.cpp:61
  check(w.length <= MAX_TRANS_UNIT, `packet is ${w.length} bytes, max ${MAX_TRANS_UNIT}`); // fw: Dispatcher.cpp:320
  return w.finish();
}

export interface DecodePacketOptions {
  /**
   * Accept payload versions above V1. Default false: the radio receive path drops them
   * (fw: Dispatcher.cpp:153).
   */
  allowFutureVersions?: boolean;
  /**
   * Require a non-empty payload, as Packet::readFrom does (fw: Packet.cpp:80). Default false:
   * the radio receive path (Dispatcher::tryParsePacket) accepts an empty payload.
   */
  requirePayload?: boolean;
}

/**
 * Decode wire bytes. Mirrors Dispatcher::tryParsePacket (fw: Dispatcher.cpp:149-188).
 * Throws PacketFormatError where firmware would drop the packet.
 */
export function decodePacket(bytes: Uint8Array, opts: DecodePacketOptions = {}): Packet {
  check(bytes.length >= 2, `packet too short (${bytes.length} bytes)`);
  check(bytes.length <= MAX_TRANS_UNIT, `packet is ${bytes.length} bytes, max ${MAX_TRANS_UNIT}`); // fw: Dispatcher.cpp:197
  let i = 0;
  const { routeType, payloadType, payloadVersion } = decodeHeader(bytes[i++] as number); // fw: Dispatcher.cpp:152
  if (!opts.allowFutureVersions) {
    check(payloadVersion <= PAYLOAD_VER.V1, `unsupported payload version ${payloadVersion}`); // fw: Dispatcher.cpp:153
  }
  let transportCodes: [number, number] | undefined;
  if (hasTransportCodes(routeType)) {
    check(bytes.length >= i + 5, 'packet too short for transport codes');
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    transportCodes = [v.getUint16(i, true), v.getUint16(i + 2, true)]; // fw: Dispatcher.cpp:159-160
    i += 4;
  }
  check(i < bytes.length, 'packet too short for path_len');
  const pathLen = bytes[i++] as number; // fw: Dispatcher.cpp:165
  const { hashSize, byteLength } = decodePathLen(pathLen);
  check(hashSize !== 4, 'unsupported path mode 3 (hash size 4 is reserved)'); // fw: Dispatcher.cpp:167
  check(byteLength <= MAX_PATH_SIZE && i + byteLength <= bytes.length, 'partial or corrupt path'); // fw: Dispatcher.cpp:173
  const path = bytes.slice(i, i + byteLength); // fw: Dispatcher.cpp:178
  i += byteLength;
  const payload = bytes.slice(i); // fw: Dispatcher.cpp:180
  check(payload.length <= MAX_PACKET_PAYLOAD, `payload too big (${payload.length})`); // fw: Dispatcher.cpp:181
  if (opts.requirePayload) check(payload.length > 0, 'empty payload'); // fw: Packet.cpp:80
  const packet: Packet = {
    routeType,
    payloadType,
    payloadVersion,
    pathHashSize: hashSize as PathHashSize,
    path,
    payload,
  };
  if (transportCodes) packet.transportCodes = transportCodes;
  return packet;
}

/** Like decodePacket but returns undefined instead of throwing PacketFormatError. */
export function tryDecodePacket(bytes: Uint8Array, opts?: DecodePacketOptions): Packet | undefined {
  try {
    return decodePacket(bytes, opts);
  } catch (e) {
    if (e instanceof PacketFormatError) return undefined;
    throw e;
  }
}

/** Wire length. fw: Packet.cpp:37-39 (getRawLength) */
export function packetRawLength(packet: Packet): number {
  return 2 + packet.path.length + packet.payload.length + (hasTransportCodes(packet.routeType) ? 4 : 0);
}

/**
 * Packet hash used for duplicate suppression (and in RX-log tooling):
 * SHA-256 over payload type byte, then — for TRACE only — `path_len` as a uint16 LE
 * (Packet::path_len is uint16_t, fw: Packet.h:47), then the payload; truncated to
 * MAX_HASH_SIZE (8) bytes. fw: Packet.cpp:41-50
 */
export function calculatePacketHash(packet: Packet): Uint8Array {
  const t = packet.payloadType & PH.TYPE_MASK;
  const w = new ByteWriter(3 + packet.payload.length);
  w.u8(t); // fw: Packet.cpp:44
  if (t === PAYLOAD_TYPE.TRACE) w.u16(packetPathLen(packet)); // fw: Packet.cpp:46
  w.bytes(packet.payload); // fw: Packet.cpp:48
  return sha256(w.finish()).slice(0, MAX_HASH_SIZE); // fw: Packet.cpp:49
}
