import { MAX_PATH_HASH_COUNT, MAX_PATH_SIZE } from '../constants/packet.js';
import { check } from './errors.js';

/** Bytes per hop hash in a packet path. 4 (`path_len >> 6 == 3`) is reserved. */
export type PathHashSize = 1 | 2 | 3;

export interface PathLenInfo {
  hashSize: number;
  hashCount: number;
  byteLength: number;
}

/**
 * Split a `path_len` byte: bits 7..6 = hash size - 1, bits 5..0 = hop count.
 * fw: Packet.h:79-81 (getPathHashSize / getPathHashCount / getPathByteLen)
 */
export function decodePathLen(pathLen: number): PathLenInfo {
  const hashSize = ((pathLen & 0xff) >> 6) + 1; // fw: Packet.h:79
  const hashCount = pathLen & 63; // fw: Packet.h:80
  return { hashSize, hashCount, byteLength: hashSize * hashCount }; // fw: Packet.h:81
}

/**
 * Build a `path_len` byte. fw: Packet.h:83 (setPathHashSizeAndCount)
 * Throws on hash size outside 1..3 or hop count outside 0..63.
 */
export function encodePathLen(hashSize: number, hashCount: number): number {
  check(hashSize === 1 || hashSize === 2 || hashSize === 3, `path hash size must be 1, 2 or 3 (got ${hashSize})`);
  check(
    Number.isInteger(hashCount) && hashCount >= 0 && hashCount <= MAX_PATH_HASH_COUNT,
    `path hop count must be 0..${MAX_PATH_HASH_COUNT} (got ${hashCount})`,
  );
  return ((hashSize - 1) << 6) | (hashCount & 63);
}

/**
 * Mirror of `Packet::isValidPathLen`: hash size 4 is reserved, and the byte length
 * must fit MAX_PATH_SIZE. fw: Packet.cpp:13-18
 */
export function isValidPathLen(pathLen: number): boolean {
  const { hashSize, byteLength } = decodePathLen(pathLen);
  if (hashSize === 4) return false; // fw: Packet.cpp:16
  return byteLength <= MAX_PATH_SIZE; // fw: Packet.cpp:17
}

/** Split raw concatenated path bytes into per-hop hashes. */
export function splitPath(path: Uint8Array, hashSize: number): Uint8Array[] {
  check(hashSize >= 1, `invalid hash size ${hashSize}`);
  check(path.length % hashSize === 0, `path length ${path.length} is not a multiple of hash size ${hashSize}`);
  const hops: Uint8Array[] = [];
  for (let i = 0; i < path.length; i += hashSize) hops.push(path.slice(i, i + hashSize));
  return hops;
}

/** Concatenate per-hop hashes (all the same size) into raw path bytes. */
export function joinPath(hops: readonly Uint8Array[]): Uint8Array {
  const size = hops[0]?.length ?? 1;
  const out = new Uint8Array(hops.length * size);
  hops.forEach((h, i) => {
    check(h.length === size, `hop ${i} has ${h.length} bytes, expected ${size}`);
    out.set(h, i * size);
  });
  return out;
}

/** Validate raw path bytes for a hash size and return the matching `path_len` byte. */
export function pathLenFor(path: Uint8Array, hashSize: number): number {
  check(hashSize === 1 || hashSize === 2 || hashSize === 3, `path hash size must be 1, 2 or 3 (got ${hashSize})`);
  check(path.length % hashSize === 0, `path length ${path.length} is not a multiple of hash size ${hashSize}`);
  check(path.length <= MAX_PATH_SIZE, `path is ${path.length} bytes, max ${MAX_PATH_SIZE}`); // fw: Packet.cpp:17
  return encodePathLen(hashSize, path.length / hashSize);
}
