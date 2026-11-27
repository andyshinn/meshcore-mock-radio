/**
 * Packet builders: ports of firmware `Mesh::create*` (fw: Mesh.cpp:404-635). Each returns a packet with
 * a FLOOD placeholder route and an empty 1-byte-hash path — like firmware, which leaves `ROUTE_TYPE_*`
 * to the later `send*` call (fw: Mesh.cpp:413, 459, 500) — or `undefined` where firmware returns NULL.
 */
import {
  CIPHER_BLOCK_SIZE,
  CIPHER_MAC_SIZE,
  MAX_ADVERT_DATA_SIZE,
  MAX_PACKET_PAYLOAD,
  PATH_EXTRA_TYPE_NONE,
  PATH_HASH_SIZE,
  PAYLOAD_TYPE,
  PAYLOAD_VER,
  PUB_KEY_SIZE,
  ROUTE_TYPE,
} from '../constants/packet.js';
import { signAdvert } from '../crypto/advert.js';
import { groupEncrypt } from '../crypto/channel.js';
import { encryptThenMac } from '../crypto/cipher.js';
import type { Identity } from '../crypto/identity.js';
import type { Packet } from '../packet/packet.js';
import { MAX_COMBINED_PATH } from '../packet/plain/path.js';
import { ByteWriter } from '../util/bytes.js';
import type { Prng } from '../util/prng.js';
import type { ResolvedChannel } from './types.js';

/** A packet as `obtainNewPacket` + `header = type << PH_TYPE_SHIFT` leaves it (fw: Dispatcher.cpp:356-365). */
export function newPacket(payloadType: number, payload: Uint8Array): Packet {
  return {
    routeType: ROUTE_TYPE.FLOOD, // placeholder; send* sets the real route (fw: Mesh.cpp:647-648, 694-695)
    payloadType,
    payloadVersion: PAYLOAD_VER.V1,
    pathHashSize: 1,
    path: new Uint8Array(0),
    payload,
  };
}

/**
 * ADVERT signed by `self` (fw: Mesh.cpp:404-438). `appData` ≤ MAX_ADVERT_DATA_SIZE else undefined
 * (fw: Mesh.cpp:405). `timestamp` = sender RTC unix seconds (fw: Mesh.cpp:418).
 */
export function createAdvert(self: Identity, appData: Uint8Array, timestamp: number): Packet | undefined {
  if (appData.length > MAX_ADVERT_DATA_SIZE) return undefined; // fw: Mesh.cpp:405
  const ts = timestamp >>> 0;
  const payload = new ByteWriter(PUB_KEY_SIZE + 4 + 64 + appData.length)
    .bytes(self.publicKey) // fw: Mesh.cpp:416
    .u32(ts) // fw: Mesh.cpp:418-419
    .bytes(signAdvert(self, ts, appData)) // fw: Mesh.cpp:421, 427-435
    .bytes(appData) // fw: Mesh.cpp:423
    .finish();
  return newPacket(PAYLOAD_TYPE.ADVERT, payload);
}

/**
 * TXT_MSG / REQ / RESPONSE datagram (fw: Mesh.cpp:488-510): dest hash = recipient pub[0], src hash =
 * self pub[0], then encryptThenMAC(secret, data). Undefined for other types or when too long (fw: :489-494).
 */
export function createDatagram(
  payloadType: number,
  self: Identity,
  recipientPublicKey: Uint8Array,
  secret: Uint8Array,
  data: Uint8Array,
): Packet | undefined {
  if (payloadType !== PAYLOAD_TYPE.TXT_MSG && payloadType !== PAYLOAD_TYPE.REQ && payloadType !== PAYLOAD_TYPE.RESPONSE) {
    return undefined; // fw: Mesh.cpp:491-493
  }
  if (data.length + CIPHER_MAC_SIZE + CIPHER_BLOCK_SIZE - 1 > MAX_PACKET_PAYLOAD) return undefined; // fw: Mesh.cpp:490
  const body = encryptThenMac(secret, data);
  const payload = new ByteWriter(2 * PATH_HASH_SIZE + body.length)
    .bytes(recipientPublicKey.subarray(0, PATH_HASH_SIZE)) // fw: Mesh.cpp:503 (dest hash)
    .bytes(self.publicKey.subarray(0, PATH_HASH_SIZE)) // fw: Mesh.cpp:504 (src hash)
    .bytes(body) // fw: Mesh.cpp:505
    .finish();
  return newPacket(payloadType, payload);
}

/** ANON_REQ (fw: Mesh.cpp:512-538): dest hash, sender pub key (32), encryptThenMAC. */
export function createAnonDatagram(
  self: Identity,
  recipientPublicKey: Uint8Array,
  secret: Uint8Array,
  data: Uint8Array,
): Packet | undefined {
  if (data.length + 1 + PUB_KEY_SIZE + CIPHER_BLOCK_SIZE - 1 > MAX_PACKET_PAYLOAD) return undefined; // fw: Mesh.cpp:514
  const body = encryptThenMac(secret, data);
  const payload = new ByteWriter(PATH_HASH_SIZE + PUB_KEY_SIZE + body.length)
    .bytes(recipientPublicKey.subarray(0, PATH_HASH_SIZE)) // fw: Mesh.cpp:528
    .bytes(self.publicKey) // fw: Mesh.cpp:529
    .bytes(body) // fw: Mesh.cpp:533
    .finish();
  return newPacket(PAYLOAD_TYPE.ANON_REQ, payload);
}

/** GRP_TXT / GRP_DATA (fw: Mesh.cpp:540-558). The secret is zero-padded to 32 bytes like `GroupChannel::secret`. */
export function createGroupDatagram(
  payloadType: number,
  channel: Pick<ResolvedChannel, 'hash' | 'secret'>,
  data: Uint8Array,
): Packet | undefined {
  if (payloadType !== PAYLOAD_TYPE.GRP_TXT && payloadType !== PAYLOAD_TYPE.GRP_DATA) return undefined; // fw: Mesh.cpp:541
  if (data.length + 1 + CIPHER_BLOCK_SIZE - 1 > MAX_PACKET_PAYLOAD) return undefined; // fw: Mesh.cpp:542
  const body = groupEncrypt(channel.secret, data);
  const payload = new ByteWriter(PATH_HASH_SIZE + body.length)
    .u8(channel.hash & 0xff) // fw: Mesh.cpp:552
    .bytes(body) // fw: Mesh.cpp:553
    .finish();
  return newPacket(payloadType, payload);
}

/**
 * PATH return (fw: Mesh.cpp:442-486). Plaintext: path_len, path bytes, then `extraType` + `extra`, or —
 * when `extra` is empty — 0xFF + 4 random bytes from `prng` (fw: :470-476). Undefined when too long (fw: :452).
 * `destPublicKey` supplies the dest hash (first byte).
 */
export function createPathReturn(
  self: Identity,
  destPublicKey: Uint8Array,
  secret: Uint8Array,
  path: Uint8Array,
  pathLen: number,
  extraType: number,
  extra: Uint8Array,
  prng: Prng,
): Packet | undefined {
  const hashSize = ((pathLen & 0xff) >> 6) + 1; // fw: Mesh.cpp:449
  const hashCount = pathLen & 63; // fw: Mesh.cpp:450
  const pathBytes = hashCount * hashSize;
  if (pathBytes + extra.length + 5 > MAX_COMBINED_PATH) return undefined; // fw: Mesh.cpp:452
  if (path.length < pathBytes) return undefined; // mock guard: firmware would read past the caller's buffer
  const w = new ByteWriter(1 + pathBytes + 1 + Math.max(4, extra.length));
  w.u8(pathLen & 0xff); // fw: Mesh.cpp:469
  w.bytes(path.subarray(0, pathBytes)); // fw: Mesh.cpp:470
  if (extra.length > 0) {
    w.u8(extraType & 0xff); // fw: Mesh.cpp:472
    w.bytes(extra); // fw: Mesh.cpp:473
  } else {
    w.u8(PATH_EXTRA_TYPE_NONE); // fw: Mesh.cpp:476 (dummy payload type)
    w.bytes(prng.bytes(4)); // fw: Mesh.cpp:477 (random blob, makes the packet hash unique)
  }
  const body = encryptThenMac(secret, w.finish()); // fw: Mesh.cpp:480
  const payload = new ByteWriter(2 * PATH_HASH_SIZE + body.length)
    .bytes(destPublicKey.subarray(0, PATH_HASH_SIZE)) // fw: Mesh.cpp:462
    .bytes(self.publicKey.subarray(0, PATH_HASH_SIZE)) // fw: Mesh.cpp:463
    .bytes(body)
    .finish();
  return newPacket(PAYLOAD_TYPE.PATH, payload);
}

/** ACK with `ack` as the whole payload (4 bytes classic; 6 for PLAIN text ACKs) (fw: Mesh.cpp:560-572). */
export function createAck(ack: Uint8Array): Packet {
  return newPacket(PAYLOAD_TYPE.ACK, ack.slice()); // fw: Mesh.cpp:568-569
}

/** MULTIPART-wrapped ACK: `(remaining << 4) | PAYLOAD_TYPE_ACK`, then the ack (fw: Mesh.cpp:574-587). */
export function createMultiAck(ack: Uint8Array, remaining: number): Packet {
  const payload = new Uint8Array(1 + ack.length);
  payload[0] = ((remaining << 4) | PAYLOAD_TYPE.ACK) & 0xff; // fw: Mesh.cpp:582
  payload.set(ack, 1); // fw: Mesh.cpp:583
  return newPacket(PAYLOAD_TYPE.MULTIPART, payload);
}

/** TRACE header only; `sendDirect` appends the path hashes (fw: Mesh.cpp:605-619, 699-705). */
export function createTrace(tag: number, authCode: number, flags: number): Packet {
  const payload = new ByteWriter(9)
    .u32(tag >>> 0) // fw: Mesh.cpp:613
    .u32(authCode >>> 0) // fw: Mesh.cpp:614
    .u8(flags & 0xff) // fw: Mesh.cpp:615
    .finish();
  return newPacket(PAYLOAD_TYPE.TRACE, payload);
}

/** CONTROL (fw: Mesh.cpp:621-635). */
export function createControlData(data: Uint8Array): Packet | undefined {
  if (data.length > MAX_PACKET_PAYLOAD) return undefined; // fw: Mesh.cpp:622
  return newPacket(PAYLOAD_TYPE.CONTROL, data.slice()); // fw: Mesh.cpp:631-632
}

/** RAW_CUSTOM (fw: Mesh.cpp:589-603). */
export function createRawData(data: Uint8Array): Packet | undefined {
  if (data.length > MAX_PACKET_PAYLOAD) return undefined; // fw: Mesh.cpp:590
  return newPacket(PAYLOAD_TYPE.RAW_CUSTOM, data.slice()); // fw: Mesh.cpp:599-600
}
