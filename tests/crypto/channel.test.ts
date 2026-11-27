import { describe, expect, it } from 'vitest';
import {
  channelHash,
  decodeChannelPsk,
  decryptGroupPayload,
  encryptGroupPayload,
  groupDecrypt,
  groupEncrypt,
  hashtagChannelSecret,
  MAX_GROUP_DATA_LENGTH,
  PUBLIC_CHANNEL,
  PUBLIC_GROUP_PSK,
} from '../../src/crypto/index.js';
import { toHex } from '../../src/util/bytes.js';

const enc = new TextEncoder();

describe('channels', () => {
  it('public channel: name "Public", PSK izOH6cXN6mrJ5e26oRXNcg== (fw: companion_radio-MyMesh.cpp:114,1002)', () => {
    expect(PUBLIC_GROUP_PSK).toBe('izOH6cXN6mrJ5e26oRXNcg==');
    expect(PUBLIC_CHANNEL.name).toBe('Public');
    expect(toHex(PUBLIC_CHANNEL.secret)).toBe('8b3387e9c5cdea6ac9e5edbaa115cd72');
  });

  it('public channel hash is 0x11 = sha256(16-byte PSK)[0] (fw: helpers-BaseChatMesh.cpp:918)', () => {
    expect(channelHash(PUBLIC_CHANNEL.secret)).toBe(0x11);
    // setChannel: 32-byte buffer with zero upper half hashes only 16 bytes (fw: helpers-BaseChatMesh.cpp:938-939)
    const buf = new Uint8Array(32);
    buf.set(PUBLIC_CHANNEL.secret);
    expect(channelHash(buf)).toBe(0x11);
    // addChannel with a 32-byte PSK hashes all 32 bytes (fw: helpers-BaseChatMesh.cpp:918)
    expect(channelHash(buf, { hashLen: 32 })).toBe(0x17);
    expect(() => channelHash(new Uint8Array(20))).toThrow(RangeError);
    expect(() => channelHash(new Uint8Array(16), { hashLen: 32 })).toThrow(RangeError);
  });

  it('256-bit secrets hash all 32 bytes (fw: helpers-BaseChatMesh.cpp:940-941)', () => {
    const s = new Uint8Array(32).fill(1);
    expect(channelHash(s)).not.toBe(channelHash(s.subarray(0, 16)));
  });

  it('decodeChannelPsk accepts only 16/32-byte keys (fw: helpers-BaseChatMesh.cpp:916-917)', () => {
    expect(decodeChannelPsk(PUBLIC_GROUP_PSK)?.length).toBe(16);
    expect(decodeChannelPsk(Buffer.alloc(32, 3).toString('base64'))?.length).toBe(32);
    expect(decodeChannelPsk('AAAA')).toBeNull();
  });

  it('hashtag channel secret = sha256("#name")[0..16]', () => {
    expect(toHex(hashtagChannelSecret('#test'))).toBe('9cd8fcf22a47333b591d96a2b848b73f');
    expect(toHex(hashtagChannelSecret('test'))).toBe('9cd8fcf22a47333b591d96a2b848b73f');
  });

  it('group payload = hash || MAC || ciphertext, round trips (fw: Mesh.cpp:540-556, 226-250)', () => {
    const data = enc.encode('\x01\x02\x03\x04\x00alice: hi');
    const payload = encryptGroupPayload(PUBLIC_CHANNEL.secret, data);
    expect(payload[0]).toBe(0x11);
    expect(payload.length).toBe(1 + 2 + 16);
    const res = decryptGroupPayload([{ name: 'Public', secret: PUBLIC_CHANNEL.secret }], payload);
    expect(res?.channel.name).toBe('Public');
    expect(toHex(res?.data.subarray(0, data.length) as Uint8Array)).toBe(toHex(data));
    expect(toHex(groupDecrypt(PUBLIC_CHANNEL.secret, groupEncrypt(PUBLIC_CHANNEL.secret, data)) as Uint8Array)).toBe(
      toHex(res?.data as Uint8Array),
    );
  });

  it('decryptGroupPayload skips non-matching, unnamed and wrong-key channels', () => {
    const payload = encryptGroupPayload(PUBLIC_CHANNEL.secret, enc.encode('xyzw\x00bob: yo'));
    expect(decryptGroupPayload([{ secret: hashtagChannelSecret('#test') }], payload)).toBeNull();
    expect(decryptGroupPayload([{ name: '', secret: PUBLIC_CHANNEL.secret }], payload)).toBeNull();
    expect(decryptGroupPayload([{ secret: PUBLIC_CHANNEL.secret }], payload)?.channel.secret).toBe(PUBLIC_CHANNEL.secret);
    // a colliding hash byte with a different key fails the MAC
    let other: Uint8Array | undefined;
    for (let i = 0; i < 5000 && !other; i++) {
      const s = hashtagChannelSecret(`#c${i}`);
      if (channelHash(s) === 0x11) other = s;
    }
    expect(other).toBeDefined();
    const both = [
      { name: 'Fake', secret: other as Uint8Array },
      { name: 'Public', secret: PUBLIC_CHANNEL.secret },
    ];
    expect(decryptGroupPayload(both, payload)?.channel.name).toBe('Public');
    // at most 4 hash matches are tried (fw: Mesh.cpp:236-237)
    const many = [1, 2, 3, 4].map(() => ({ name: 'Fake', secret: other as Uint8Array }));
    expect(decryptGroupPayload([...many, { name: 'Public', secret: PUBLIC_CHANNEL.secret }], payload)).toBeNull();
    // too short (fw: Mesh.cpp:231)
    expect(decryptGroupPayload([PUBLIC_CHANNEL], payload.subarray(0, 3))).toBeNull();
  });

  it('rejects group data too long for a packet (fw: Mesh.cpp:542)', () => {
    // data_len + 1 + CIPHER_BLOCK_SIZE-1 > MAX_PACKET_PAYLOAD → NULL, i.e. data_len > 168
    expect(encryptGroupPayload(PUBLIC_CHANNEL.secret, new Uint8Array(168)).length).toBe(1 + 2 + 176);
    expect(() => encryptGroupPayload(PUBLIC_CHANNEL.secret, new Uint8Array(169))).toThrow(RangeError);
    expect(MAX_GROUP_DATA_LENGTH).toBe(165);
  });
});
