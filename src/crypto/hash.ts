/**
 * Generic hashing helpers used across the protocol: truncated SHA-256, the
 * pub-key prefix "hash", hashtag keys and transport codes.
 *
 * The packet hash (fw: Packet.cpp:41-50) lives in src/packet/packet.ts (`calculatePacketHash`) as the
 * single implementation; it hashes TRACE `path_len` as a uint16 LE (fw: Packet.h:47).
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { PATH_HASH_SIZE } from './constants.js';

const enc = new TextEncoder();

/**
 * SHA-256 over the concatenation of `frags`, truncated to `len` bytes.
 * fw: Utils.cpp:24-51 (`Utils::sha256(hash, hash_len, frag1, len1[, frag2, len2])`).
 */
export function sha256Truncated(len: number, ...frags: Uint8Array[]): Uint8Array {
  if (len < 0 || len > 32) throw new RangeError(`sha256Truncated: len ${len} out of range 0..32`);
  const h = sha256.create();
  for (const f of frags) h.update(f);
  return h.digest().slice(0, len);
}

/**
 * The "hash" of an identity is simply a prefix of its public key.
 * fw: Identity.h:19-26 (`copyHashTo`) — default length PATH_HASH_SIZE (1);
 * path-hash mode allows 1/2/3-byte prefixes in paths (fw: Mesh.cpp:637-649).
 */
export function pubKeyHash(publicKey: Uint8Array, len: number = PATH_HASH_SIZE): Uint8Array {
  if (len < 1 || len > publicKey.length) throw new RangeError(`pubKeyHash: len ${len} out of range`);
  return publicKey.slice(0, len);
}

/**
 * True when `hash` (first `len` bytes) is a prefix of `publicKey`.
 * fw: Identity.h:27-32 (`isHashMatch`).
 */
export function isHashMatch(publicKey: Uint8Array, hash: Uint8Array, len: number = PATH_HASH_SIZE): boolean {
  if (hash.length < len || publicKey.length < len) return false;
  for (let i = 0; i < len; i++) if (hash[i] !== publicKey[i]) return false;
  return true;
}

/**
 * Key for a publicly-known hashtag name: first 16 bytes of SHA-256 over the UTF-8
 * name text exactly as given (including any leading '#').
 * fw: upstream src/helpers/TransportKeyStore.cpp:44-47 @ companion-v1.18.0 (`getAutoKeyFor`,
 * region keys); hashtag channels use the same derivation in the MeshCore apps.
 */
export function hashtagKey(name: string): Uint8Array {
  return sha256Truncated(16, enc.encode(name));
}

/**
 * Transport code for a (transport-)flood packet under a 16-byte region key:
 * HMAC-SHA256(key, payload_type || payload), first 2 bytes read as uint16 LE,
 * with the reserved codes 0x0000 → 0x0001 and 0xFFFF → 0xFFFE.
 * fw: upstream src/helpers/TransportKeyStore.cpp:4-18 @ companion-v1.18.0 (`TransportKey::calcTransportCode`).
 */
export function calcTransportCode(key: Uint8Array, payloadType: number, payload: Uint8Array): number {
  const h = hmac.create(sha256, key);
  h.update(new Uint8Array([payloadType & 0xff]));
  h.update(payload);
  const mac = h.digest();
  let code = mac[0] | (mac[1] << 8); // memcpy into uint16_t on a LE MCU
  if (code === 0) code = 1;
  else if (code === 0xffff) code = 0xfffe;
  return code;
}
