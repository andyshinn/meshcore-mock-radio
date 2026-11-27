import { describe, expect, it } from 'vitest';
import { advertSignedMessage, createIdentity, signAdvert, verifyAdvert, verifySignature } from '../../src/crypto/index.js';
import { toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';

describe('advert signing (fw: Mesh.cpp:404-437, 252-288)', () => {
  const id = createIdentity(createPrng(11));
  const app = Uint8Array.from([0x81, 0x41, 0x6c, 0x69, 0x63, 0x65]);

  it('signed message = pub(32) || timestamp u32 LE || app_data', () => {
    const msg = advertSignedMessage(id.publicKey, 0x01020304, app);
    expect(msg.length).toBe(32 + 4 + app.length);
    expect(toHex(msg.subarray(0, 32))).toBe(toHex(id.publicKey));
    expect(toHex(msg.subarray(32, 36))).toBe('04030201');
    expect(toHex(msg.subarray(36))).toBe(toHex(app));
    expect(() => advertSignedMessage(new Uint8Array(31), 0, app)).toThrow(RangeError);
  });

  it('sign/verify; tamper of timestamp/app/sig fails', () => {
    const sig = signAdvert(id, 1700000000, app);
    expect(verifySignature(id.publicKey, advertSignedMessage(id.publicKey, 1700000000, app), sig)).toBe(true);
    expect(verifyAdvert(id.publicKey, 1700000000, sig, app)).toBe(true);
    expect(verifyAdvert(id.publicKey, 1700000001, sig, app)).toBe(false);
    expect(verifyAdvert(id.publicKey, 1700000000, sig, app.subarray(1))).toBe(false);
    expect(verifyAdvert(new Uint8Array(31), 1700000000, sig, app)).toBe(false);
    const other = createIdentity(createPrng(12));
    expect(verifyAdvert(other.publicKey, 1700000000, sig, app)).toBe(false);
  });

  it('createAdvert rejects > 32 bytes of app data; receive truncates to 32 (fw: Mesh.cpp:405, 269)', () => {
    expect(() => signAdvert(id, 1, new Uint8Array(33))).toThrow(RangeError);
    const app32 = new Uint8Array(32).fill(9);
    const sig = signAdvert(id, 1, app32);
    const longer = new Uint8Array(40).fill(9);
    longer.fill(1, 32);
    expect(verifyAdvert(id.publicKey, 1, sig, longer)).toBe(true);
  });
});
