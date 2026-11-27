import { CIPHER_BLOCK_SIZE, MAX_PACKET_PAYLOAD, PATH_EXTRA_TYPE_MASK } from '../../constants/packet.js';
import { ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';
import { decodePathLen, isValidPathLen, type PathHashSize, pathLenFor } from '../path.js';

/** Max path bytes + extra in a PATH plaintext. fw: Mesh.cpp:440 (MAX_COMBINED_PATH) */
export const MAX_COMBINED_PATH = MAX_PACKET_PAYLOAD - 2 - CIPHER_BLOCK_SIZE;

/**
 * PATH plaintext (returned path + optional piggy-backed ACK/RESPONSE).
 * fw: Mesh.cpp:448-486 (createPathReturn), Mesh.cpp:160-172 (receive)
 *   path_len u8 (hash-size bits + hop count) | path | extra_type u8 | extra
 * With no extra, firmware writes extra_type 0xFF and 4 random bytes (fw: Mesh.cpp:474-478);
 * callers pass those explicitly here.
 */
export interface PathPlain {
  pathHashSize: PathHashSize;
  /** Raw concatenated hop hashes. */
  path: Uint8Array;
  /** On encode: written verbatim. On decode: `byte & 0x0F` (fw: Mesh.cpp:170). */
  extraType: number;
  /** Decode only: the raw extra_type byte before masking. */
  extraTypeRaw?: number;
  /** Extra payload (e.g. ACK crc, RESPONSE plaintext). After decryption may include zero padding. */
  extra: Uint8Array;
}

export function encodePathPlain(p: PathPlain): Uint8Array {
  const pathLen = pathLenFor(p.path, p.pathHashSize);
  check(p.extraType >= 0 && p.extraType <= 0xff, 'extraType must be a byte');
  // fw: Mesh.cpp:452 — reject when path + extra + 5 > MAX_COMBINED_PATH.
  check(p.path.length + p.extra.length + 5 <= MAX_COMBINED_PATH, 'PATH plaintext too long');
  return new ByteWriter(2 + p.path.length + p.extra.length)
    .u8(pathLen) // fw: Mesh.cpp:469
    .bytes(p.path) // fw: Mesh.cpp:470
    .u8(p.extraType) // fw: Mesh.cpp:472, 476
    .bytes(p.extra) // fw: Mesh.cpp:473, 477
    .finish();
}

export function decodePathPlain(data: Uint8Array): PathPlain {
  check(data.length >= 1, 'PATH plaintext empty');
  const pathLen = data[0] as number; // fw: Mesh.cpp:162
  check(isValidPathLen(pathLen), `PATH plaintext has bad path_len 0x${pathLen.toString(16)}`); // fw: Mesh.cpp:163
  const { hashSize, byteLength } = decodePathLen(pathLen); // fw: Mesh.cpp:167-168
  let k = 1;
  check(data.length >= k + byteLength + 1, 'PATH plaintext truncated');
  const path = data.slice(k, k + byteLength); // fw: Mesh.cpp:169
  k += byteLength;
  const extraTypeRaw = data[k++] as number;
  return {
    pathHashSize: hashSize as PathHashSize,
    path,
    extraType: extraTypeRaw & PATH_EXTRA_TYPE_MASK, // fw: Mesh.cpp:170
    extraTypeRaw,
    extra: data.slice(k), // fw: Mesh.cpp:171-172
  };
}
