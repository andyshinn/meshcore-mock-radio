/**
 * AES-128-ECB + truncated HMAC-SHA256, exactly as firmware `Utils::encryptThenMAC` /
 * `Utils::MACThenDecrypt` (fw: Utils.cpp:53-175).
 *
 * - AES key: first CIPHER_KEY_SIZE (16) bytes of the secret (fw: Utils.cpp:75,111).
 * - ECB, no IV; a trailing partial block is zero-padded (fw: Utils.cpp:116-122). No PKCS#7.
 * - HMAC-SHA256 keyed with PUB_KEY_SIZE (32) bytes of the secret (fw: Utils.cpp:139,166).
 *   Channel secrets are stored in a 32-byte buffer zero-filled past the PSK
 *   (fw: Mesh.h:7-11, helpers-BaseChatMesh.cpp:915), so 16-byte secrets are zero-padded to 32.
 * - MAC is computed over the ciphertext and truncated to CIPHER_MAC_SIZE (2); output is MAC || ciphertext
 *   (fw: Utils.cpp:127-145).
 */
import { createCipheriv, createDecipheriv } from 'node:crypto';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes } from '../util/bytes.js';
import { CIPHER_BLOCK_SIZE, CIPHER_KEY_SIZE, CIPHER_MAC_SIZE, PUB_KEY_SIZE } from './constants.js';

/**
 * Normalise a 16..32-byte secret to the 32-byte buffer firmware reads from
 * (zero-padded past the given bytes).
 */
export function normalizeSecret(secret: Uint8Array): Uint8Array {
  if (secret.length < CIPHER_KEY_SIZE || secret.length > PUB_KEY_SIZE) {
    throw new RangeError(`secret must be ${CIPHER_KEY_SIZE}..${PUB_KEY_SIZE} bytes, got ${secret.length}`);
  }
  if (secret.length === PUB_KEY_SIZE) return secret;
  const out = new Uint8Array(PUB_KEY_SIZE);
  out.set(secret);
  return out;
}

/** Zero-pad `data` up to a multiple of the AES block size (fw: Utils.cpp:116-122). */
function zeroPadToBlock(data: Uint8Array): Uint8Array {
  const rem = data.length % CIPHER_BLOCK_SIZE;
  if (rem === 0) return data;
  const out = new Uint8Array(data.length + (CIPHER_BLOCK_SIZE - rem));
  out.set(data);
  return out;
}

/**
 * AES-128-ECB encrypt with zero padding of the final partial block.
 * Output length is always a multiple of 16 (0 for empty input).
 * fw: Utils.cpp:85-125 (`Utils::encrypt`).
 */
export function aes128Encrypt(secret: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const key = secret.subarray(0, CIPHER_KEY_SIZE);
  if (key.length !== CIPHER_KEY_SIZE) throw new RangeError(`AES-128 key needs ${CIPHER_KEY_SIZE} bytes`);
  const padded = zeroPadToBlock(plaintext);
  if (padded.length === 0) return new Uint8Array(0);
  const c = createCipheriv('aes-128-ecb', key, null);
  c.setAutoPadding(false);
  return concatBytes(c.update(padded), c.final());
}

/**
 * AES-128-ECB decrypt of whole blocks. Firmware decrypts block-by-block and never
 * strips padding (fw: Utils.cpp:53-83), so the result keeps any trailing zero bytes.
 * Throws if `ciphertext` is not block-aligned.
 */
export function aes128Decrypt(secret: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const key = secret.subarray(0, CIPHER_KEY_SIZE);
  if (key.length !== CIPHER_KEY_SIZE) throw new RangeError(`AES-128 key needs ${CIPHER_KEY_SIZE} bytes`);
  if (ciphertext.length % CIPHER_BLOCK_SIZE !== 0) {
    throw new RangeError(`aes128Decrypt: ciphertext length ${ciphertext.length} is not a multiple of 16`);
  }
  if (ciphertext.length === 0) return new Uint8Array(0);
  const d = createDecipheriv('aes-128-ecb', key, null);
  d.setAutoPadding(false);
  return concatBytes(d.update(ciphertext), d.final());
}

/**
 * The 2-byte MAC: HMAC-SHA256 keyed with the 32-byte (zero-padded) secret over `ciphertext`,
 * truncated to CIPHER_MAC_SIZE. fw: Utils.cpp:138-141, 165-168.
 */
export function cipherMac(secret: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  return hmac(sha256, normalizeSecret(secret), ciphertext).slice(0, CIPHER_MAC_SIZE);
}

/**
 * MAC || AES-128-ECB(plaintext). Output length = 2 + ceil(len/16)*16.
 * fw: Utils.cpp:127-145 (`Utils::encryptThenMAC`).
 */
export function encryptThenMac(secret: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const ct = aes128Encrypt(normalizeSecret(secret), plaintext);
  const out = new Uint8Array(CIPHER_MAC_SIZE + ct.length);
  out.set(cipherMac(secret, ct), 0);
  out.set(ct, CIPHER_MAC_SIZE);
  return out;
}

export interface MacThenDecryptOptions {
  /**
   * Firmware v1.18 rejects ciphertext that is not block-aligned (fw: Utils.cpp:150-151).
   * Firmware v1.17.x lacked that check and decrypted whole blocks past the end of the buffer;
   * with `rejectUnaligned: false` the trailing partial block is zero-padded instead (an
   * approximation — v1.17 read whatever followed in RAM). Default `true`.
   */
  rejectUnaligned?: boolean;
}

/**
 * Verify the 2-byte MAC then decrypt. Returns the (zero-padded, block-sized) plaintext,
 * or `null` where firmware returns 0: input ≤ CIPHER_MAC_SIZE bytes, non-block-aligned
 * ciphertext (v1.18), or MAC mismatch.
 * fw: Utils.cpp:147-175 (`Utils::MACThenDecrypt`).
 */
export function macThenDecrypt(
  secret: Uint8Array,
  data: Uint8Array,
  options: MacThenDecryptOptions = {},
): Uint8Array | null {
  if (data.length <= CIPHER_MAC_SIZE) return null; // fw: Utils.cpp:148
  const rejectUnaligned = options.rejectUnaligned ?? true;
  const ct = data.subarray(CIPHER_MAC_SIZE);
  if (ct.length % CIPHER_BLOCK_SIZE !== 0 && rejectUnaligned) return null; // fw: Utils.cpp:151
  const mac = cipherMac(secret, ct);
  if (mac[0] !== data[0] || mac[1] !== data[1]) return null; // fw: Utils.cpp:171-174
  return aes128Decrypt(normalizeSecret(secret), zeroPadToBlock(ct));
}
