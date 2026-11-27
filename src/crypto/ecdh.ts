/**
 * ECDH shared secret, exactly as firmware `LocalIdentity::calcSharedSecret` →
 * orlp `ed25519_key_exchange` (fw: Identity.cpp:155-157, lib-ed25519-key_exchange.c:4-79).
 *
 * - Scalar: the first 32 bytes of the 64-byte expanded private key, clamped
 *   (`&= 248`, `&= 63`, `|= 64`) — fw: lib-ed25519-key_exchange.c:21-27. This is the same
 *   effective clamp as RFC 7748 (bit 255 cleared, bit 254 set).
 * - Peer key: Ed25519 public key → Montgomery u = (1 + y) / (1 - y) mod p, using only the
 *   y coordinate (top bit ignored by `fe_frombytes`, no on-curve check) — fw: lib-ed25519-key_exchange.c:29-36.
 * - X25519 Montgomery ladder over bits 254..0 → 32-byte u-coordinate — fw: lib-ed25519-key_exchange.c:43-78.
 * The full 32-byte result is the shared secret (fw: Identity.h:70-81).
 */
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { PUB_KEY_SIZE } from './constants.js';
import type { Identity } from './identity.js';

const Fp = ed25519.Point.Fp;
const P = Fp.ORDER;
const MASK_255 = (1n << 255n) - 1n;

function leToBigint(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
  return n;
}

/**
 * Convert an Ed25519 public key to an X25519 u-coordinate the way orlp does:
 * u = (1 + y) * invert(1 - y), where invert(0) = 0 (fe_invert is z^(p-2)).
 * fw: lib-ed25519-key_exchange.c:29-36.
 */
export function edwardsToMontgomeryU(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== PUB_KEY_SIZE) throw new RangeError(`public key must be ${PUB_KEY_SIZE} bytes`);
  const y = Fp.create(leToBigint(publicKey) & MASK_255);
  const denom = Fp.sub(Fp.ONE, y);
  const inv = denom === 0n ? 0n : Fp.inv(denom);
  const u = Fp.mul(Fp.add(Fp.ONE, y), inv);
  return Fp.toBytes(u % P);
}

/**
 * orlp `ed25519_key_exchange(shared_secret, public_key, private_key)`.
 * `privateKey` may be the 64-byte expanded key (only the first 32 bytes are used).
 * Degenerate (low-order) peer keys yield 32 zero bytes, as the firmware ladder would.
 */
export function ed25519KeyExchange(peerPublicKey: Uint8Array, privateKey: Uint8Array): Uint8Array {
  if (privateKey.length < 32) throw new RangeError('private key must be at least 32 bytes');
  const e = privateKey.slice(0, 32);
  // fw: lib-ed25519-key_exchange.c:25-27
  e[0] &= 248;
  e[31] &= 63;
  e[31] |= 64;
  const u = edwardsToMontgomeryU(peerPublicKey);
  try {
    return x25519.scalarMult(e, u);
  } catch {
    // noble rejects low-order u (result would be the identity). orlp computes it anyway:
    // z2 = 0 → fe_invert(0) = 0 → x2 * 0 = all-zero secret.
    return new Uint8Array(32);
  }
}

/**
 * Shared secret between a local identity and a peer's Ed25519 public key (32 bytes).
 * fw: Identity.cpp:155-157. Symmetric: sharedSecret(a, b.pub) == sharedSecret(b, a.pub).
 */
export function sharedSecret(identity: Pick<Identity, 'privateKey'>, peerPublicKey: Uint8Array): Uint8Array {
  return ed25519KeyExchange(peerPublicKey, identity.privateKey);
}
