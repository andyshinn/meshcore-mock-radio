import { ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import {
  createIdentity,
  createIdentityFromPrivateKey,
  createIdentityFromSeed,
  derivePublicKey,
  expandSeed,
  exportPrivateKey,
  FIRMWARE_TEST_CLIENT_PRV,
  FIRMWARE_TEST_CLIENT_PUB,
  signWithExpandedKey,
  validatePrivateKey,
  verifySignature,
} from '../../src/crypto/index.js';
import { fromHex, toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';

const enc = new TextEncoder();

// RFC 8032 §7.1 TEST 1 / TEST 2 (standard Ed25519 == orlp sign for seed-derived keys).
const RFC1 = {
  seed: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  pub: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  msg: '',
  sig: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
};
const RFC2 = {
  seed: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
  pub: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
  msg: '72',
  sig: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
};

describe('identity', () => {
  it('expands a seed like orlp ed25519_create_keypair (fw: lib-ed25519-keypair.c:9-12)', () => {
    const seed = fromHex(RFC1.seed);
    const prv = expandSeed(seed);
    const h = sha512(seed);
    expect(prv.length).toBe(64);
    expect(prv[0]).toBe(h[0] & 248);
    expect(prv[31]).toBe((h[31] & 63) | 64);
    expect(toHex(prv.subarray(1, 31))).toBe(toHex(h.subarray(1, 31)));
    expect(toHex(prv.subarray(32))).toBe(toHex(h.subarray(32))); // nonce prefix untouched
    expect(() => expandSeed(new Uint8Array(31))).toThrow(RangeError);
  });

  it('derives the RFC 8032 public key and signatures from a seed', () => {
    for (const v of [RFC1, RFC2]) {
      const id = createIdentityFromSeed(fromHex(v.seed));
      expect(toHex(id.publicKey)).toBe(v.pub);
      expect(toHex(id.seed as Uint8Array)).toBe(v.seed);
      expect(toHex(id.sign(fromHex(v.msg)))).toBe(v.sig);
    }
  });

  it('is deterministic per seed and matches noble standard signing', () => {
    const a = createIdentity(createPrng(42));
    const b = createIdentity(createPrng(42));
    expect(toHex(a.privateKey)).toBe(toHex(b.privateKey));
    expect(toHex(a.publicKey)).toBe(toHex(b.publicKey));
    const msg = enc.encode('hello mesh');
    expect(toHex(a.sign(msg))).toBe(toHex(ed25519.sign(msg, a.seed as Uint8Array)));
    expect(toHex(ed25519.getPublicKey(a.seed as Uint8Array))).toBe(toHex(a.publicKey));
    expect(toHex(createIdentity(createPrng(43)).publicKey)).not.toBe(toHex(a.publicKey));
  });

  it('avoids reserved 0x00/0xFF pub key prefixes by default (fw: companion_radio-MyMesh.cpp:948-955)', () => {
    let seen = 0;
    for (let s = 0; s < 400; s++) {
      const raw = createIdentity(createPrng(s), { avoidReservedHashes: false });
      if (raw.publicKey[0] === 0x00 || raw.publicKey[0] === 0xff) {
        seen++;
        const fixed = createIdentity(createPrng(s));
        expect(fixed.publicKey[0]).not.toBe(0x00);
        expect(fixed.publicKey[0]).not.toBe(0xff);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  it('sign/verify round trip; tamper fails', () => {
    const id = createIdentity(createPrng(7));
    const msg = enc.encode('payload');
    const sig = id.sign(msg);
    expect(sig.length).toBe(64);
    expect(verifySignature(id.publicKey, msg, sig)).toBe(true);
    const bad = sig.slice();
    bad[5] ^= 1;
    expect(verifySignature(id.publicKey, msg, bad)).toBe(false);
    expect(verifySignature(id.publicKey, enc.encode('payloaD'), sig)).toBe(false);
    expect(verifySignature(id.publicKey, msg, sig.subarray(0, 63))).toBe(false);
    expect(verifySignature(new Uint8Array(32).fill(0xff), msg, sig)).toBe(false);
  });

  it('firmware test client keypair: derived pub matches (fw: Identity.cpp:75-90)', () => {
    expect(toHex(derivePublicKey(FIRMWARE_TEST_CLIENT_PRV))).toBe(toHex(FIRMWARE_TEST_CLIENT_PUB));
    expect(() => derivePublicKey(new Uint8Array(32))).toThrow(RangeError);
  });

  it('derive_pub matches orlp ge_scalarmult_base when bit 255 is set (upstream lib/ed25519/ge.c:356-418)', () => {
    // Vectors produced by compiling upstream lib/ed25519/{ge,fe,keypair,sha512,sc}.c @ companion-v1.18.0
    // and calling ed25519_derive_pub (fw: lib-ed25519-keypair.c:18-23) on FIRMWARE_TEST_CLIENT_PRV
    // with byte 31 replaced. orlp assumes a[31] <= 127 (ge.c:382-383); a top digit e[63] of 9..16
    // matches no select() case (ge.c:356-375) and is silently dropped, so 0x8f/0xff and 0xe0/0xf0 collide.
    const vectors: Array<[number, string]> = [
      [0x60, '1ec77175b0918ed206f9ae04ec136d6d5d4315bb26305427f645b492e9350c10'],
      [0x80, 'c92ada437a067bceb3f1f3dd0fb46f4f89f894909d7849a31b1b75e8c0c30095'],
      [0x8f, 'a903f5dccf2328372a981be6ff91402198e0357050093f645f877a465ca7c68a'],
      [0xe0, '6b5dcd6269cb96f077a4b4126060cbb45d822baaff469323d060c3ce76fb1d6e'],
      [0xff, 'a903f5dccf2328372a981be6ff91402198e0357050093f645f877a465ca7c68a'],
      [0xf0, '6b5dcd6269cb96f077a4b4126060cbb45d822baaff469323d060c3ce76fb1d6e'],
    ];
    for (const [top, pub] of vectors) {
      const prv = FIRMWARE_TEST_CLIENT_PRV.slice();
      prv[31] = top;
      expect(toHex(derivePublicKey(prv)), `a[31]=0x${top.toString(16)}`).toBe(pub);
      expect(toHex(createIdentityFromPrivateKey(prv).publicKey)).toBe(pub); // readFrom(64), fw: Identity.cpp:140-149
    }
    expect(toHex(derivePublicKey(new Uint8Array(64).fill(0xff)))).toBe(`58${'66'.repeat(30)}e6`);
  });

  it('signs with an imported expanded key that has no seed (IMPORT_PRIVATE_KEY)', () => {
    const id = createIdentityFromPrivateKey(FIRMWARE_TEST_CLIENT_PRV);
    expect(id.seed).toBeUndefined();
    expect(toHex(id.publicKey)).toBe(toHex(FIRMWARE_TEST_CLIENT_PUB));
    const msg = enc.encode('imported');
    const sig = id.sign(msg);
    expect(verifySignature(id.publicKey, msg, sig)).toBe(true);
    expect(ed25519.verify(sig, msg, id.publicKey)).toBe(true);
    expect(() => signWithExpandedKey(msg, id.publicKey, new Uint8Array(32))).toThrow(RangeError);
    expect(() => signWithExpandedKey(msg, new Uint8Array(31), id.privateKey)).toThrow(RangeError);
  });

  it('export/import mirror LocalIdentity::writeTo/readFrom (fw: Identity.cpp:128-149)', () => {
    const id = createIdentity(createPrng(9));
    expect(exportPrivateKey(id).length).toBe(64);
    expect(toHex(exportPrivateKey(id))).toBe(toHex(id.privateKey));
    expect(exportPrivateKey(id, 63).length).toBe(0);
    const full = exportPrivateKey(id, 96);
    expect(toHex(full)).toBe(toHex(id.privateKey) + toHex(id.publicKey));
    const back = createIdentityFromPrivateKey(full);
    expect(toHex(back.publicKey)).toBe(toHex(id.publicKey));
    expect(toHex(back.sign(enc.encode('x')))).toBe(toHex(id.sign(enc.encode('x'))));
    expect(() => createIdentityFromPrivateKey(new Uint8Array(32))).toThrow(RangeError);
  });

  it('validatePrivateKey ports firmware checks (fw: Identity.cpp:67-109)', () => {
    expect(validatePrivateKey(createIdentity(createPrng(1)).privateKey)).toBe(true);
    expect(validatePrivateKey(FIRMWARE_TEST_CLIENT_PRV)).toBe(true);
    expect(validatePrivateKey(new Uint8Array(10))).toBe(false);
    // find a key whose pub starts with 0x00 or 0xFF → rejected
    for (let s = 0; s < 1000; s++) {
      const raw = createIdentity(createPrng(s), { avoidReservedHashes: false });
      if (raw.publicKey[0] === 0x00 || raw.publicKey[0] === 0xff) {
        expect(validatePrivateKey(raw.privateKey)).toBe(false);
        return;
      }
    }
    throw new Error('no reserved-prefix key found');
  });

  it('all-zero scalar key is rejected (identity point / zero secret)', () => {
    // a = 0 → pub = identity point encoding 0x01 00..00; ECDH secret is all zeros
    const prv = new Uint8Array(64);
    expect(toHex(derivePublicKey(prv))).toBe(`01${'00'.repeat(31)}`);
    expect(validatePrivateKey(prv)).toBe(false);
  });
});
