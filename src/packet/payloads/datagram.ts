import { CIPHER_MAC_SIZE, MAX_PACKET_PAYLOAD, PATH_HASH_SIZE, PUB_KEY_SIZE } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';

function checkHash(h: number, what: string): void {
  check(Number.isInteger(h) && h >= 0 && h <= 0xff, `${what} must be a byte (got ${h})`);
}

/** At least the MAC and one cipher byte must follow the prefix. fw: Mesh.cpp:139, 203, 231 */
function checkMacAndData(b: Uint8Array): void {
  check(b.length > CIPHER_MAC_SIZE, `mac+ciphertext too short (${b.length} bytes)`);
}

function finish(w: ByteWriter, what: string): Uint8Array {
  const out = w.finish();
  check(out.length <= MAX_PACKET_PAYLOAD, `${what} payload is ${out.length} bytes, max ${MAX_PACKET_PAYLOAD}`);
  return out;
}

/** Split Utils::encryptThenMAC output into its 2-byte MAC and the AES ciphertext. */
export function splitMac(macAndData: Uint8Array): { mac: Uint8Array; ciphertext: Uint8Array } {
  checkMacAndData(macAndData);
  return { mac: macAndData.slice(0, CIPHER_MAC_SIZE), ciphertext: macAndData.slice(CIPHER_MAC_SIZE) };
}

// ---------------------------------------------------------------------------
// REQ / RESPONSE / TXT_MSG / PATH
// ---------------------------------------------------------------------------

/**
 * Peer datagram used by REQ, RESPONSE, TXT_MSG and PATH.
 * fw: Mesh.cpp:488-510 (createDatagram), Mesh.cpp:461-480 (createPathReturn), Mesh.cpp:130-139 (receive)
 *   dest_hash u8 | src_hash u8 | mac[2] + ciphertext
 * The hashes are always PATH_HASH_SIZE (1) byte, independent of the packet path hash size.
 */
export interface DatagramPayload {
  destHash: number;
  srcHash: number;
  /** MAC (CIPHER_MAC_SIZE bytes) followed by AES-ECB ciphertext, as produced by encryptThenMAC. */
  macAndData: Uint8Array;
}

export function encodeDatagram(d: DatagramPayload): Uint8Array {
  checkHash(d.destHash, 'destHash');
  checkHash(d.srcHash, 'srcHash');
  checkMacAndData(d.macAndData);
  const w = new ByteWriter(2 + d.macAndData.length);
  w.u8(d.destHash); // fw: Mesh.cpp:503
  w.u8(d.srcHash); // fw: Mesh.cpp:504
  w.bytes(d.macAndData); // fw: Mesh.cpp:505
  return finish(w, 'datagram');
}

export function decodeDatagram(payload: Uint8Array): DatagramPayload {
  check(payload.length > 2 * PATH_HASH_SIZE + CIPHER_MAC_SIZE, `datagram too short (${payload.length})`); // fw: Mesh.cpp:139
  const r = new ByteReader(payload);
  const destHash = r.u8(); // fw: Mesh.cpp:135
  const srcHash = r.u8(); // fw: Mesh.cpp:136
  return { destHash, srcHash, macAndData: r.rest() }; // fw: Mesh.cpp:138
}

// ---------------------------------------------------------------------------
// ANON_REQ
// ---------------------------------------------------------------------------

/**
 * Anonymous request. fw: Mesh.cpp:512-538 (createAnonDatagram), Mesh.cpp:197-224 (receive)
 *   dest_hash u8 | sender_pub_key[32] | mac[2] + ciphertext
 */
export interface AnonReqPayload {
  destHash: number;
  senderPublicKey: Uint8Array;
  macAndData: Uint8Array;
}

export function encodeAnonReq(d: AnonReqPayload): Uint8Array {
  checkHash(d.destHash, 'destHash');
  check(d.senderPublicKey.length === PUB_KEY_SIZE, `senderPublicKey must be ${PUB_KEY_SIZE} bytes`);
  checkMacAndData(d.macAndData);
  const w = new ByteWriter(1 + PUB_KEY_SIZE + d.macAndData.length);
  w.u8(d.destHash); // fw: Mesh.cpp:528
  w.bytes(d.senderPublicKey); // fw: Mesh.cpp:529
  w.bytes(d.macAndData); // fw: Mesh.cpp:533
  return finish(w, 'ANON_REQ');
}

export function decodeAnonReq(payload: Uint8Array): AnonReqPayload {
  check(payload.length > 1 + PUB_KEY_SIZE + CIPHER_MAC_SIZE, `ANON_REQ too short (${payload.length})`); // fw: Mesh.cpp:203
  const r = new ByteReader(payload);
  const destHash = r.u8(); // fw: Mesh.cpp:199
  const senderPublicKey = r.bytes(PUB_KEY_SIZE); // fw: Mesh.cpp:200
  return { destHash, senderPublicKey, macAndData: r.rest() }; // fw: Mesh.cpp:202
}

// ---------------------------------------------------------------------------
// GRP_TXT / GRP_DATA
// ---------------------------------------------------------------------------

/**
 * Group (channel) datagram used by GRP_TXT and GRP_DATA.
 * fw: Mesh.cpp:540-558 (createGroupDatagram), Mesh.cpp:225-231 (receive)
 *   channel_hash u8 | mac[2] + ciphertext
 */
export interface GroupPayload {
  channelHash: number;
  macAndData: Uint8Array;
}

export function encodeGroup(d: GroupPayload): Uint8Array {
  checkHash(d.channelHash, 'channelHash');
  checkMacAndData(d.macAndData);
  const w = new ByteWriter(1 + d.macAndData.length);
  w.u8(d.channelHash); // fw: Mesh.cpp:552
  w.bytes(d.macAndData); // fw: Mesh.cpp:553
  return finish(w, 'group');
}

export function decodeGroup(payload: Uint8Array): GroupPayload {
  check(payload.length > PATH_HASH_SIZE + CIPHER_MAC_SIZE, `group datagram too short (${payload.length})`); // fw: Mesh.cpp:231
  return { channelHash: payload[0] as number, macAndData: payload.slice(1) }; // fw: Mesh.cpp:228-230
}
