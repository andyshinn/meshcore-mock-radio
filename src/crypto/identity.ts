/**
 * Ed25519 identities in firmware (orlp ed25519) format.
 *
 * Firmware keeps a 64-byte "expanded" private key: SHA-512(seed) with the first half
 * clamped as an Ed25519 scalar and the second half used as the signing nonce prefix
 * (fw: lib-ed25519-keypair.c:6-16, Identity.cpp:61-65). EXPORT/IMPORT_PRIVATE_KEY move
 * exactly these 64 bytes (fw: companion_radio-MyMesh.cpp:1528-1545), so signing here is done
 * directly from the expanded key (orlp sign.c), which also supports imported keys with no seed.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import type { Prng } from '../util/prng.js';
import { PRV_KEY_SIZE, PUB_KEY_SIZE, SEED_SIZE, SIGNATURE_SIZE } from './constants.js';
import { ed25519KeyExchange } from './ecdh.js';

export interface Identity {
  /** 32-byte Ed25519 public key. */
  publicKey: Uint8Array;
  /** 64-byte orlp expanded private key, exactly as firmware stores/exports it. */
  privateKey: Uint8Array;
  /** 32-byte seed, when the identity was generated here (absent for imported keys). */
  seed?: Uint8Array;
  /** 64-byte Ed25519 signature over `msg` (fw: Identity.cpp:151-153). */
  sign(msg: Uint8Array): Uint8Array;
}

const Point = ed25519.Point;
const L = Point.Fn.ORDER;

function leToBigint(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
  return n;
}

function bigintToLe32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = n;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function mulBase(scalar: bigint): Uint8Array {
  const s = scalar % L;
  return (s === 0n ? Point.ZERO : Point.BASE.multiply(s)).toBytes();
}

/**
 * Expand a 32-byte seed into the 64-byte orlp private key:
 * SHA-512(seed), then `[0] &= 248; [31] &= 63; [31] |= 64`. fw: lib-ed25519-keypair.c:9-12.
 */
export function expandSeed(seed: Uint8Array): Uint8Array {
  if (seed.length !== SEED_SIZE) throw new RangeError(`seed must be ${SEED_SIZE} bytes, got ${seed.length}`);
  const prv = sha512(seed);
  prv[0] &= 248;
  prv[31] &= 63;
  prv[31] |= 64;
  return prv;
}

/**
 * The scalar orlp `ge_scalarmult_base` effectively multiplies by. It splits `a` into 64 signed
 * radix-16 digits e[i] in [-8, 8] and looks each up in a table of 1..8 multiples, assuming
 * `a[31] <= 127` (upstream lib/ed25519/ge.c:377-418 @ companion-v1.18.0). When bit 255 is set the
 * top digit e[63] ends up in 9..16, `select()` matches none of its cmov cases (ge.c:356-375) and
 * that digit contributes the identity, so the result is (a - e[63]·16^63)·B instead of a·B.
 * Clamped (seed-derived) keys always have bit 255 clear and are unaffected.
 */
function orlpBaseScalar(a: Uint8Array): bigint {
  const n = leToBigint(a);
  if ((a[31] & 0x80) === 0) return n;
  // fw (upstream ge.c:394-408): e[2i] = a[i] & 15, e[2i+1] = a[i] >> 4, then carry-normalise e[0..62].
  let carry = 0;
  for (let i = 0; i < 63; i++) {
    const nib = i & 1 ? a[i >> 1] >> 4 : a[i >> 1] & 15;
    const e = nib + carry;
    carry = (e + 8) >> 4;
  }
  const e63 = (a[31] >> 4) + carry; // fw: upstream ge.c:410 `e[63] += carry;`
  return e63 > 8 ? n - BigInt(e63) * (1n << 252n) : n;
}

/**
 * Public key from an expanded private key: A = a·B with a = first 32 bytes (LE), computed
 * bit-for-bit like orlp `ge_scalarmult_base`, including its result for keys with bit 255 set
 * (see `orlpBaseScalar`). fw: lib-ed25519-keypair.c:18-23 (`ed25519_derive_pub`).
 */
export function derivePublicKey(privateKey: Uint8Array): Uint8Array {
  if (privateKey.length !== PRV_KEY_SIZE) throw new RangeError(`private key must be ${PRV_KEY_SIZE} bytes`);
  const s = orlpBaseScalar(privateKey.subarray(0, 32)) % L;
  return mulBase(s < 0n ? s + L : s);
}

/**
 * orlp `ed25519_sign` from the 64-byte expanded key (fw: lib-ed25519-sign.c:7-31):
 *   r = SHA-512(prv[32..64] || M) mod L;  R = r·B
 *   k = SHA-512(R || A || M) mod L;       S = (k·a + r) mod L
 * For seed-derived keys this equals RFC 8032 Ed25519 signing with that seed.
 */
export function signWithExpandedKey(message: Uint8Array, publicKey: Uint8Array, privateKey: Uint8Array): Uint8Array {
  if (privateKey.length !== PRV_KEY_SIZE) throw new RangeError(`private key must be ${PRV_KEY_SIZE} bytes`);
  if (publicKey.length !== PUB_KEY_SIZE) throw new RangeError(`public key must be ${PUB_KEY_SIZE} bytes`);
  const rh = sha512.create().update(privateKey.subarray(32, 64)).update(message).digest();
  const r = leToBigint(rh) % L;
  const R = mulBase(r);
  const kh = sha512.create().update(R).update(publicKey).update(message).digest();
  const k = leToBigint(kh) % L;
  const a = leToBigint(privateKey.subarray(0, 32));
  const S = (k * a + r) % L;
  const sig = new Uint8Array(SIGNATURE_SIZE);
  sig.set(R, 0);
  sig.set(bigintToLe32(S), 32);
  return sig;
}

/**
 * Ed25519 signature verification. Firmware uses rweather `Ed25519::verify`
 * (fw: Identity.cpp:22-40); we use noble's strict RFC 8032 mode (`zip215: false`), which
 * agrees on every honestly produced signature. Malformed inputs return false.
 */
export function verifySignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== PUB_KEY_SIZE || signature.length !== SIGNATURE_SIZE) return false;
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

function makeIdentity(publicKey: Uint8Array, privateKey: Uint8Array, seed?: Uint8Array): Identity {
  const id: Identity = {
    publicKey,
    privateKey,
    sign: (msg: Uint8Array) => signWithExpandedKey(msg, publicKey, privateKey),
  };
  if (seed) id.seed = seed;
  return id;
}

/**
 * Deterministic identity from a 32-byte seed (fw: lib-ed25519-keypair.c:6-16 `ed25519_create_keypair`).
 */
export function createIdentityFromSeed(seed: Uint8Array): Identity {
  const s = seed.slice();
  const prv = expandSeed(s);
  return makeIdentity(derivePublicKey(prv), prv, s);
}

export interface CreateIdentityOptions {
  /**
   * Re-roll while the public key starts with 0x00 or 0xFF (reserved id hashes), at most 10 times,
   * as the companion firmware does on first boot (fw: companion_radio-MyMesh.cpp:948-955).
   * Default `true`.
   */
  avoidReservedHashes?: boolean;
}

/**
 * New identity from a PRNG: draws a 32-byte seed (fw: Identity.cpp:61-65 `LocalIdentity(RNG*)`).
 */
export function createIdentity(prng: Prng, options: CreateIdentityOptions = {}): Identity {
  let id = createIdentityFromSeed(prng.bytes(SEED_SIZE));
  if (options.avoidReservedHashes ?? true) {
    let count = 0;
    while (count < 10 && (id.publicKey[0] === 0x00 || id.publicKey[0] === 0xff)) {
      id = createIdentityFromSeed(prng.bytes(SEED_SIZE));
      count++;
    }
  }
  return id;
}

/**
 * Identity from firmware private-key bytes, mirroring `LocalIdentity::readFrom(src, len)`
 * (fw: Identity.cpp:140-149): 96 bytes = prv(64) || pub(32); 64 bytes = prv, pub re-derived.
 * Imported identities have no `seed`; signing uses the expanded key directly.
 */
export function createIdentityFromPrivateKey(bytes: Uint8Array): Identity {
  if (bytes.length === PRV_KEY_SIZE + PUB_KEY_SIZE) {
    return makeIdentity(bytes.slice(PRV_KEY_SIZE), bytes.slice(0, PRV_KEY_SIZE));
  }
  if (bytes.length === PRV_KEY_SIZE) {
    const prv = bytes.slice();
    return makeIdentity(derivePublicKey(prv), prv);
  }
  throw new RangeError(`private key import needs ${PRV_KEY_SIZE} or ${PRV_KEY_SIZE + PUB_KEY_SIZE} bytes`);
}

/**
 * Firmware private-key export, mirroring `LocalIdentity::writeTo(dest, max_len)` (fw: Identity.cpp:128-138):
 * < 64 → empty; < 96 → prv(64); otherwise prv(64) || pub(32). EXPORT_PRIVATE_KEY uses max_len 64
 * (fw: companion_radio-MyMesh.cpp:1532).
 */
export function exportPrivateKey(identity: Identity, maxLen: number = PRV_KEY_SIZE): Uint8Array {
  if (maxLen < PRV_KEY_SIZE) return new Uint8Array(0);
  if (maxLen < PRV_KEY_SIZE + PUB_KEY_SIZE) return identity.privateKey.slice();
  const out = new Uint8Array(PRV_KEY_SIZE + PUB_KEY_SIZE);
  out.set(identity.privateKey, 0);
  out.set(identity.publicKey, PRV_KEY_SIZE);
  return out;
}

/** Known-good test client keypair used by firmware key validation. fw: Identity.cpp:75-90. */
export const FIRMWARE_TEST_CLIENT_PRV = Uint8Array.from([
  0x70, 0x65, 0xe1, 0x8f, 0xd9, 0xfa, 0xbb, 0x70, 0xc1, 0xed, 0x90, 0xdc, 0xa1, 0x99, 0x07, 0xde, 0x69, 0x8c, 0x88, 0xb7,
  0x09, 0xea, 0x14, 0x6e, 0xaf, 0xd9, 0x3d, 0x9b, 0x83, 0x0c, 0x7b, 0x60, 0xc4, 0x68, 0x11, 0x93, 0xc7, 0x9b, 0xbc, 0x39,
  0x94, 0x5b, 0xa8, 0x06, 0x41, 0x04, 0xbb, 0x61, 0x8f, 0x8f, 0xd7, 0xa8, 0x4a, 0x0a, 0xf6, 0xf5, 0x70, 0x33, 0xd6, 0xe8,
  0xdd, 0xcd, 0x64, 0x71,
]);
/** fw: Identity.cpp:85-90. */
export const FIRMWARE_TEST_CLIENT_PUB = Uint8Array.from([
  0x1e, 0xc7, 0x71, 0x75, 0xb0, 0x91, 0x8e, 0xd2, 0x06, 0xf9, 0xae, 0x04, 0xec, 0x13, 0x6d, 0x6d, 0x5d, 0x43, 0x15, 0xbb,
  0x26, 0x30, 0x54, 0x27, 0xf6, 0x45, 0xb4, 0x92, 0xe9, 0x35, 0x0c, 0x10,
]);

/**
 * Port of `LocalIdentity::validatePrivateKey` (fw: Identity.cpp:67-109), used by IMPORT_PRIVATE_KEY
 * (fw: companion_radio-MyMesh.cpp:1539): derived pub must not start with 0x00/0xFF, an ECDH round trip
 * with the firmware test client keypair must agree, and the shared secret must not be all zeros.
 */
export function validatePrivateKey(privateKey: Uint8Array): boolean {
  if (privateKey.length !== PRV_KEY_SIZE) return false;
  const pub = derivePublicKey(privateKey);
  if (pub[0] === 0x00 || pub[0] === 0xff) return false;
  const ss1 = ed25519KeyExchange(FIRMWARE_TEST_CLIENT_PUB, privateKey);
  const ss2 = ed25519KeyExchange(pub, FIRMWARE_TEST_CLIENT_PRV);
  for (let i = 0; i < 32; i++) if (ss1[i] !== ss2[i]) return false;
  return ss1.some((b) => b !== 0);
}
