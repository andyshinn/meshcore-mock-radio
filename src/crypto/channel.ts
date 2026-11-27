/**
 * Group channels: PSKs, channel hash, hashtag channel keys, GRP_TXT/GRP_DATA payload crypto.
 *
 * Firmware stores a channel as `GroupChannel { hash[PATH_HASH_SIZE]; secret[PUB_KEY_SIZE] }`
 * (fw: Mesh.h:7-11). 128-bit PSKs occupy the first 16 bytes with the rest zero. Group payloads use
 * the same encrypt-then-MAC as peer payloads, keyed with that 32-byte secret buffer
 * (fw: Mesh.cpp:540-556, 226-250).
 */
import { Buffer } from 'node:buffer';
import { encryptThenMac, macThenDecrypt, normalizeSecret } from './cipher.js';
import { CIPHER_BLOCK_SIZE, CIPHER_KEY_SIZE, MAX_PACKET_PAYLOAD, PATH_HASH_SIZE, PUB_KEY_SIZE } from './constants.js';
import { hashtagKey, sha256Truncated } from './hash.js';

/** Base64 PSK of the built-in public channel. fw: companion_radio-MyMesh.cpp:114 (`PUBLIC_GROUP_PSK`). */
export const PUBLIC_GROUP_PSK = 'izOH6cXN6mrJ5e26oRXNcg==';

export interface ChannelSecret {
  name: string;
  /** 16-byte (128-bit) or 32-byte (256-bit) PSK. */
  secret: Uint8Array;
}

/**
 * Decode a base64 PSK as `BaseChatMesh::addChannel` does: only 16- or 32-byte results are accepted.
 * Returns null otherwise. fw: helpers-BaseChatMesh.cpp:911-925.
 */
export function decodeChannelPsk(pskBase64: string): Uint8Array | null {
  const bytes = new Uint8Array(Buffer.from(pskBase64, 'base64'));
  return bytes.length === 16 || bytes.length === 32 ? bytes : null;
}

/** The pre-configured public channel. fw: companion_radio-MyMesh.cpp:1002 (`addChannel("Public", PUBLIC_GROUP_PSK)`). */
export const PUBLIC_CHANNEL: Readonly<ChannelSecret> = Object.freeze({
  name: 'Public',
  secret: decodeChannelPsk(PUBLIC_GROUP_PSK) as Uint8Array,
});

/**
 * Number of secret bytes firmware hashes for the channel hash:
 * 16 for a 16-byte PSK, or for a 32-byte buffer whose upper 16 bytes are zero; otherwise 32.
 * fw: helpers-BaseChatMesh.cpp:933-945 (`setChannel`), :916-918 (`addChannel`).
 * Edge case: `addChannel` with a 32-byte base64 PSK whose upper half is zero hashes 32 bytes,
 * whereas `setChannel` would hash 16 — pass a 32-byte array to `channelHash` with
 * `{ hashLen: 32 }` to reproduce the former.
 */
function channelKeyLen(secret: Uint8Array): number {
  if (secret.length === CIPHER_KEY_SIZE) return CIPHER_KEY_SIZE;
  if (secret.length === PUB_KEY_SIZE) {
    for (let i = 16; i < 32; i++) if (secret[i] !== 0) return PUB_KEY_SIZE;
    return CIPHER_KEY_SIZE;
  }
  throw new RangeError(`channel secret must be 16 or 32 bytes, got ${secret.length}`);
}

/**
 * Channel hash byte: first PATH_HASH_SIZE (1) byte of SHA-256(secret[0..keyLen]).
 * fw: helpers-BaseChatMesh.cpp:918, 939-941; Mesh.h:9.
 */
export function channelHash(secret: Uint8Array, options: { hashLen?: 16 | 32 } = {}): number {
  const len = options.hashLen ?? channelKeyLen(secret);
  if (secret.length < len) throw new RangeError(`channel secret shorter than hashLen ${len}`);
  return sha256Truncated(PATH_HASH_SIZE, secret.subarray(0, len))[0];
}

/**
 * 16-byte secret of a public hashtag channel: SHA-256(name)[0..16], where `name` includes the
 * leading '#' (a missing '#' is added, like firmware's implicit hashtag regions —
 * fw: helpers-RegionMap.cpp:177-185). The companion firmware only receives the derived secret
 * via SET_CHANNEL (fw: companion_radio-MyMesh.cpp:1769-1777); the derivation is the apps' and matches
 * firmware's hashtag region keys (upstream src/helpers/TransportKeyStore.cpp:44-47).
 */
export function hashtagChannelSecret(name: string): Uint8Array {
  return hashtagKey(name.startsWith('#') ? name : `#${name}`);
}

/** MAC || ciphertext of a group payload body (fw: Mesh.cpp:553). Same as `encryptThenMac`. */
export function groupEncrypt(secret: Uint8Array, plaintext: Uint8Array): Uint8Array {
  return encryptThenMac(normalizeSecret(secret), plaintext);
}

/** Verify + decrypt a group MAC || ciphertext (fw: Mesh.cpp:242). Null on failure. */
export function groupDecrypt(secret: Uint8Array, macAndCiphertext: Uint8Array): Uint8Array | null {
  return macThenDecrypt(normalizeSecret(secret), macAndCiphertext);
}

/**
 * Full GRP_TXT/GRP_DATA payload: channel_hash(1) || MAC(2) || ciphertext.
 * Throws RangeError where `Mesh::createGroupDatagram` returns NULL (data too long).
 * fw: Mesh.cpp:540-556 (length check :542).
 */
export function encryptGroupPayload(secret: Uint8Array, data: Uint8Array): Uint8Array {
  if (data.length + 1 + CIPHER_BLOCK_SIZE - 1 > MAX_PACKET_PAYLOAD) {
    throw new RangeError(`group data too long: ${data.length} bytes`);
  }
  const body = groupEncrypt(secret, data);
  const out = new Uint8Array(PATH_HASH_SIZE + body.length);
  out[0] = channelHash(secret);
  out.set(body, PATH_HASH_SIZE);
  return out;
}

export interface GroupDecryptResult<C> {
  channel: C;
  /** Decrypted, block-sized (zero-padded) plaintext. */
  data: Uint8Array;
}

/**
 * Receive side of GRP_TXT/GRP_DATA (fw: Mesh.cpp:226-250): reject payloads with ≤ 3 bytes
 * (fw: Mesh.cpp:231), match candidate channels by hash byte (max 4, skipping unnamed slots —
 * fw: helpers-BaseChatMesh.cpp:393-406), and return the first whose MAC verifies.
 */
export function decryptGroupPayload<C extends { name?: string; secret: Uint8Array }>(
  channels: readonly C[],
  payload: Uint8Array,
): GroupDecryptResult<C> | null {
  if (PATH_HASH_SIZE + 2 >= payload.length) return null;
  const hash = payload[0];
  const macAndData = payload.subarray(PATH_HASH_SIZE);
  let tried = 0;
  for (const ch of channels) {
    if (tried >= 4) break;
    if (ch.name !== undefined && ch.name.length === 0) continue;
    if (channelHash(ch.secret) !== hash) continue;
    tried++;
    const data = groupDecrypt(ch.secret, macAndData);
    if (data && data.length > 0) return { channel: ch, data };
  }
  return null;
}
