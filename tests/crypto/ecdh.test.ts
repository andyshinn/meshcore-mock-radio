import { ed25519 } from '@noble/curves/ed25519.js';
import { describe, expect, it } from 'vitest';
import {
  createIdentity,
  ed25519KeyExchange,
  edwardsToMontgomeryU,
  FIRMWARE_TEST_CLIENT_PRV,
  FIRMWARE_TEST_CLIENT_PUB,
  sharedSecret,
} from '../../src/crypto/index.js';
import { toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';

const p = 2n ** 255n - 19n;
const mod = (a: bigint) => ((a % p) + p) % p;
const pow = (b: bigint, e: bigint) => {
  let r = 1n;
  let x = mod(b);
  let k = e;
  while (k > 0n) {
    if (k & 1n) r = mod(r * x);
    x = mod(x * x);
    k >>= 1n;
  }
  return r;
};
const le = (b: Uint8Array) => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);
const toLe = (n: bigint) => Uint8Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn));

/**
 * Independent, line-by-line BigInt port of orlp ed25519_key_exchange
 * (fw: lib-ed25519-key_exchange.c:4-79) used as a known-answer oracle.
 */
function orlpKeyExchange(pub: Uint8Array, prv: Uint8Array): Uint8Array {
  const e = prv.slice(0, 32);
  e[0] &= 248; // :25
  e[31] &= 63; // :26
  e[31] |= 64; // :27
  let x1 = mod(le(pub) & ((1n << 255n) - 1n)); // fe_frombytes :31
  let tmp1 = 1n; // :32
  let tmp0 = mod(x1 + tmp1); // :33
  tmp1 = mod(tmp1 - x1); // :34
  tmp1 = pow(tmp1, p - 2n); // fe_invert :35
  x1 = mod(tmp0 * tmp1); // :36
  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0;
  for (let pos = 254; pos >= 0; --pos) {
    const b = (e[pos >> 3] >> (pos & 7)) & 1;
    swap ^= b;
    if (swap) {
      [x2, x3] = [x3, x2];
      [z2, z3] = [z3, z2];
    }
    swap = b;
    tmp0 = mod(x3 - z3);
    tmp1 = mod(x2 - z2);
    x2 = mod(x2 + z2);
    z2 = mod(x3 + z3);
    z3 = mod(tmp0 * x2);
    z2 = mod(z2 * tmp1);
    tmp0 = mod(tmp1 * tmp1);
    tmp1 = mod(x2 * x2);
    x3 = mod(z3 + z2);
    z2 = mod(z3 - z2);
    x2 = mod(tmp1 * tmp0);
    tmp1 = mod(tmp1 - tmp0);
    z2 = mod(z2 * z2);
    z3 = mod(121666n * tmp1);
    x3 = mod(x3 * x3);
    tmp0 = mod(tmp0 + z3);
    z3 = mod(x1 * z2);
    z2 = mod(tmp1 * tmp0);
  }
  if (swap) {
    [x2, x3] = [x3, x2];
    [z2, z3] = [z3, z2];
  }
  z2 = pow(z2, p - 2n);
  return toLe(mod(x2 * z2));
}

describe('ecdh (fw: Identity.cpp:155-157, lib-ed25519-key_exchange.c)', () => {
  it('both sides derive the same secret', () => {
    const prng = createPrng(1234);
    for (let i = 0; i < 5; i++) {
      const a = createIdentity(prng);
      const b = createIdentity(prng);
      const ab = sharedSecret(a, b.publicKey);
      const ba = sharedSecret(b, a.publicKey);
      expect(ab.length).toBe(32);
      expect(toHex(ab)).toBe(toHex(ba));
      expect(ab.some((x) => x !== 0)).toBe(true);
    }
  });

  it('matches a step-by-step port of orlp ed25519_key_exchange', () => {
    const prng = createPrng(99);
    for (let i = 0; i < 4; i++) {
      const a = createIdentity(prng);
      const b = createIdentity(prng);
      expect(toHex(sharedSecret(a, b.publicKey))).toBe(toHex(orlpKeyExchange(b.publicKey, a.privateKey)));
    }
    expect(toHex(ed25519KeyExchange(FIRMWARE_TEST_CLIENT_PUB, createIdentity(prng).privateKey))).toHaveLength(64);
  });

  it('firmware test client keypair agrees both ways (fw: Identity.cpp:92-101)', () => {
    const me = createIdentity(createPrng(5));
    const ss1 = ed25519KeyExchange(FIRMWARE_TEST_CLIENT_PUB, me.privateKey);
    const ss2 = ed25519KeyExchange(me.publicKey, FIRMWARE_TEST_CLIENT_PRV);
    expect(toHex(ss1)).toBe(toHex(ss2));
    expect(toHex(ss1)).toBe(toHex(orlpKeyExchange(FIRMWARE_TEST_CLIENT_PUB, me.privateKey)));
  });

  it('Edwards→Montgomery conversion equals noble toMontgomery for valid points', () => {
    const id = createIdentity(createPrng(3));
    expect(toHex(edwardsToMontgomeryU(id.publicKey))).toBe(toHex(ed25519.utils.toMontgomery(id.publicKey)));
    expect(() => edwardsToMontgomeryU(new Uint8Array(31))).toThrow(RangeError);
  });

  it('degenerate peer keys yield an all-zero secret like the firmware ladder', () => {
    const me = createIdentity(createPrng(6));
    // y = 1 → 1 - y = 0 → fe_invert(0) = 0 → u = 0 (low order)
    const yOne = new Uint8Array(32);
    yOne[0] = 1;
    expect(toHex(ed25519KeyExchange(yOne, me.privateKey))).toBe('00'.repeat(32));
    expect(toHex(orlpKeyExchange(yOne, me.privateKey))).toBe('00'.repeat(32));
    // y = 0 → u = 1 (low order)
    expect(toHex(ed25519KeyExchange(new Uint8Array(32), me.privateKey))).toBe('00'.repeat(32));
    expect(toHex(orlpKeyExchange(new Uint8Array(32), me.privateKey))).toBe('00'.repeat(32));
    expect(() => ed25519KeyExchange(yOne, new Uint8Array(16))).toThrow(RangeError);
  });
});
