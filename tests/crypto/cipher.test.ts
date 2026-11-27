import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  aes128Decrypt,
  aes128Encrypt,
  CIPHER_MAC_SIZE,
  cipherMac,
  createIdentity,
  encryptThenMac,
  macThenDecrypt,
  normalizeSecret,
  sharedSecret,
} from '../../src/crypto/index.js';
import { fromHex, toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';

const enc = new TextEncoder();

describe('cipher (fw: Utils.cpp:53-175)', () => {
  it('AES-128-ECB uses the first 16 bytes of the secret (FIPS-197 C.1 vector)', () => {
    const secret = new Uint8Array(32);
    secret.set(fromHex('000102030405060708090a0b0c0d0e0f'));
    secret.fill(0xaa, 16); // bytes past 16 must not affect the AES key (fw: Utils.cpp:111)
    const ct = aes128Encrypt(secret, fromHex('00112233445566778899aabbccddeeff'));
    expect(toHex(ct)).toBe('69c4e0d86a7b0430d8cdb78070b4c55a');
    expect(toHex(aes128Decrypt(secret, ct))).toBe('00112233445566778899aabbccddeeff');
  });

  it('zero-pads the final partial block; ECB blocks are independent (fw: Utils.cpp:112-122)', () => {
    const key = fromHex('000102030405060708090a0b0c0d0e0f');
    const a = aes128Encrypt(key, fromHex('0011'));
    const b = aes128Encrypt(key, fromHex(`0011${'00'.repeat(14)}`));
    expect(a.length).toBe(16);
    expect(toHex(a)).toBe(toHex(b));
    expect(aes128Encrypt(key, new Uint8Array(0)).length).toBe(0);
    expect(aes128Decrypt(key, new Uint8Array(0)).length).toBe(0);
    const two = aes128Encrypt(key, new Uint8Array(32));
    expect(toHex(two.subarray(0, 16))).toBe(toHex(two.subarray(16)));
    expect(() => aes128Decrypt(key, new Uint8Array(15))).toThrow(RangeError);
    expect(() => aes128Encrypt(new Uint8Array(8), new Uint8Array(1))).toThrow(RangeError);
    expect(() => aes128Decrypt(new Uint8Array(8), new Uint8Array(16))).toThrow(RangeError);
  });

  it('MAC = HMAC-SHA256(32-byte secret, ciphertext)[0..2] (fw: Utils.cpp:138-141)', () => {
    const secret = createPrng(1).bytes(32);
    const ct = createPrng(2).bytes(48);
    const ref = createHmac('sha256', secret).update(ct).digest().subarray(0, 2);
    expect(toHex(cipherMac(secret, ct))).toBe(toHex(ref));
    // 16-byte secret is keyed as 32 bytes zero-padded (GroupChannel::secret, fw: Mesh.h:10)
    const s16 = secret.subarray(0, 16);
    const padded = new Uint8Array(32);
    padded.set(s16);
    const ref16 = createHmac('sha256', padded).update(ct).digest().subarray(0, 2);
    expect(toHex(cipherMac(s16, ct))).toBe(toHex(ref16));
    expect(() => normalizeSecret(new Uint8Array(15))).toThrow(RangeError);
    expect(() => normalizeSecret(new Uint8Array(33))).toThrow(RangeError);
  });

  it('encryptThenMac → MAC || ciphertext with length 2 + ceil(n/16)*16', () => {
    const secret = createPrng(3).bytes(32);
    for (const n of [0, 1, 15, 16, 17, 31, 32, 100]) {
      const out = encryptThenMac(secret, new Uint8Array(n).fill(7));
      expect(out.length).toBe(CIPHER_MAC_SIZE + Math.ceil(n / 16) * 16);
      expect(toHex(out.subarray(0, 2))).toBe(toHex(cipherMac(secret, out.subarray(2))));
      expect(toHex(out.subarray(2))).toBe(toHex(aes128Encrypt(secret, new Uint8Array(n).fill(7))));
    }
  });

  it('round trip with an ECDH secret; plaintext comes back zero-padded to the block', () => {
    const prng = createPrng(77);
    const a = createIdentity(prng);
    const b = createIdentity(prng);
    const msg = enc.encode('hello, bob! this is 30 bytes.');
    const wire = encryptThenMac(sharedSecret(a, b.publicKey), msg);
    const plain = macThenDecrypt(sharedSecret(b, a.publicKey), wire);
    expect(plain).not.toBeNull();
    expect((plain as Uint8Array).length).toBe(32);
    expect(toHex((plain as Uint8Array).subarray(0, msg.length))).toBe(toHex(msg));
    expect(toHex((plain as Uint8Array).subarray(msg.length))).toBe('00'.repeat(32 - msg.length));
  });

  it('tamper / wrong key / bad length → null (fw: Utils.cpp:148-174)', () => {
    const secret = createPrng(4).bytes(32);
    const wire = encryptThenMac(secret, enc.encode('abc'));
    for (let i = 0; i < wire.length; i++) {
      const t = wire.slice();
      t[i] ^= 0x01;
      expect(macThenDecrypt(secret, t)).toBeNull();
    }
    expect(macThenDecrypt(createPrng(5).bytes(32), wire)).toBeNull();
    expect(macThenDecrypt(secret, wire.subarray(0, 2))).toBeNull(); // src_len <= CIPHER_MAC_SIZE
    expect(macThenDecrypt(secret, new Uint8Array(0))).toBeNull();
    expect(macThenDecrypt(secret, wire.subarray(0, wire.length - 1))).toBeNull(); // unaligned (v1.18)
  });

  it('unaligned ciphertext with a valid MAC: rejected by default, zero-padded with rejectUnaligned:false (v1.17)', () => {
    const secret = createPrng(6).bytes(32);
    const ct = aes128Encrypt(secret, enc.encode('0123456789abcdefXYZ')).subarray(0, 20);
    const wire = new Uint8Array(2 + ct.length);
    wire.set(cipherMac(secret, ct), 0);
    wire.set(ct, 2);
    expect(macThenDecrypt(secret, wire)).toBeNull();
    const loose = macThenDecrypt(secret, wire, { rejectUnaligned: false });
    expect(loose?.length).toBe(32);
    expect(new TextDecoder().decode(loose?.subarray(0, 16))).toBe('0123456789abcdef');
  });
});
