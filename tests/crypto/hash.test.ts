import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ackHash,
  ackHashU32,
  calcTransportCode,
  createIdentity,
  hashtagKey,
  isHashMatch,
  pubKeyHash,
  sha256Truncated,
  textMessageAckHash,
} from '../../src/crypto/index.js';
import { toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';

const sha = (...parts: Uint8Array[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};

describe('hash helpers', () => {
  it('sha256Truncated over fragments (fw: Utils.cpp:24-51)', () => {
    const a = Uint8Array.from([1, 2, 3]);
    const b = Uint8Array.from([4, 5]);
    expect(toHex(sha256Truncated(4, a, b))).toBe(toHex(sha(a, b).subarray(0, 4)));
    expect(sha256Truncated(32, a).length).toBe(32);
    expect(() => sha256Truncated(33, a)).toThrow(RangeError);
  });

  it('pub key hash is a prefix (fw: Identity.h:19-32)', () => {
    const id = createIdentity(createPrng(1));
    expect(toHex(pubKeyHash(id.publicKey))).toBe(toHex(id.publicKey.subarray(0, 1)));
    expect(toHex(pubKeyHash(id.publicKey, 3))).toBe(toHex(id.publicKey.subarray(0, 3)));
    expect(() => pubKeyHash(id.publicKey, 0)).toThrow(RangeError);
    expect(isHashMatch(id.publicKey, id.publicKey.subarray(0, 2), 2)).toBe(true);
    expect(isHashMatch(id.publicKey, id.publicKey.subarray(0, 1))).toBe(true);
    expect(isHashMatch(id.publicKey, Uint8Array.from([id.publicKey[0] ^ 1]))).toBe(false);
    expect(isHashMatch(id.publicKey, id.publicKey.subarray(0, 1), 2)).toBe(false);
  });

  it('hashtag key and transport code (upstream TransportKeyStore.cpp:4-18, 44-47)', () => {
    expect(toHex(hashtagKey('#test'))).toBe(toHex(sha(new TextEncoder().encode('#test')).subarray(0, 16)));
    const key = hashtagKey('#austin');
    const payload = Uint8Array.from([1, 2, 3]);
    const mac = createHmac('sha256', key)
      .update(Uint8Array.from([5]))
      .update(payload)
      .digest();
    const expected = mac.readUInt16LE(0);
    expect(calcTransportCode(key, 5, payload)).toBe(expected === 0 ? 1 : expected === 0xffff ? 0xfffe : expected);
    // reserved-code remapping: search for payloads that produce 0x0000 / 0xFFFF would take ~65k tries; check range only
    for (let i = 0; i < 200; i++) {
      const c = calcTransportCode(key, 5, Uint8Array.from([i]));
      expect(c).toBeGreaterThan(0);
      expect(c).toBeLessThan(0xffff);
    }
  });

  it('ack hash: sha256(ts || flags || text || pub)[0..4] (fw: helpers-BaseChatMesh.cpp:245, 462)', () => {
    const sender = createIdentity(createPrng(2));
    const ts = 1700000000;
    const text = 'hello';
    const msg = new Uint8Array(5 + text.length);
    new DataView(msg.buffer).setUint32(0, ts, true);
    msg[4] = 0;
    msg.set(new TextEncoder().encode(text), 5);
    const expected = sha(msg, sender.publicKey).subarray(0, 4);
    expect(toHex(textMessageAckHash(ts, 0, text, sender.publicKey))).toBe(toHex(expected));
    expect(toHex(textMessageAckHash(ts, 0, new TextEncoder().encode(text), sender.publicKey))).toBe(toHex(expected));
    expect(toHex(ackHash(msg, sender.publicKey))).toBe(toHex(expected));
    expect(ackHashU32(msg, sender.publicKey)).toBe(Buffer.from(expected).readUInt32LE(0));
    expect(() => ackHash(msg, new Uint8Array(31))).toThrow(RangeError);
  });
});
