/**
 * Interop oracles: @michaelhart/meshcore-decoder (devDependency, tests only) decrypts / verifies
 * what this package produces. Its Ed25519 helpers are orlp/ed25519 compiled to WASM — the same
 * library the firmware uses (fw: lib-ed25519-*.c).
 */
import { ChannelCrypto, Ed25519SignatureVerifier, MeshCorePacketDecoder, Utils } from '@michaelhart/meshcore-decoder';
import { describe, expect, it } from 'vitest';
import {
  channelHash,
  createIdentity,
  encryptGroupPayload,
  FIRMWARE_TEST_CLIENT_PRV,
  hashtagChannelSecret,
  PUBLIC_CHANNEL,
  signAdvert,
} from '../../src/crypto/index.js';
import { toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';

const enc = new TextEncoder();

function grpTxtPlain(timestamp: number, text: string): Uint8Array {
  // timestamp u32 LE || txt_type/attempt (0) || "name: msg" (fw: helpers-BaseChatMesh.cpp:518-528 `sendGroupMessage`)
  const t = enc.encode(text);
  const out = new Uint8Array(5 + t.length);
  new DataView(out.buffer).setUint32(0, timestamp, true);
  out.set(t, 5);
  return out;
}

describe('oracle: meshcore-decoder', () => {
  it('channel hash matches decoder', () => {
    expect(ChannelCrypto.calculateChannelHash(toHex(PUBLIC_CHANNEL.secret)).toLowerCase()).toBe('11');
    const h = hashtagChannelSecret('#test');
    expect(Number.parseInt(ChannelCrypto.calculateChannelHash(toHex(h)), 16)).toBe(channelHash(h));
  });

  it('decoder decrypts a GRP_TXT we encrypt with the public channel key', () => {
    const payload = encryptGroupPayload(PUBLIC_CHANNEL.secret, grpTxtPlain(1700000000, 'alice: hello world'));
    const res = ChannelCrypto.decryptGroupTextMessage(
      toHex(payload.subarray(3)),
      toHex(payload.subarray(1, 3)),
      toHex(PUBLIC_CHANNEL.secret),
    );
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ timestamp: 1700000000, flags: 0, sender: 'alice', message: 'hello world' });
  });

  it('decoder decodes a full flood GRP_TXT packet with a key store', () => {
    const secret = hashtagChannelSecret('#test');
    const payload = encryptGroupPayload(secret, grpTxtPlain(1712345678, 'bob: on #test'));
    // header: ROUTE_TYPE_FLOOD (1) | PAYLOAD_TYPE_GRP_TXT (5) << 2 (fw: Packet.h:9,15,24); path_len 0
    const packet = new Uint8Array(2 + payload.length);
    packet[0] = (0x05 << 2) | 0x01;
    packet[1] = 0;
    packet.set(payload, 2);
    const keyStore = MeshCorePacketDecoder.createKeyStore({ channelSecrets: [toHex(secret)] });
    const decoded = MeshCorePacketDecoder.decode(toHex(packet), { keyStore });
    expect(decoded.isValid).toBe(true);
    const text = JSON.stringify(decoded.payload);
    expect(text).toContain('on #test');
    expect(text).toContain('bob');
  });

  it('orlp WASM derives the same public key and signature from our expanded private key', async () => {
    const id = createIdentity(createPrng(2024));
    expect((await Utils.derivePublicKey(toHex(id.privateKey))).toLowerCase()).toBe(toHex(id.publicKey));
    const msg = enc.encode('sign me');
    const sig = await Utils.sign(toHex(msg), toHex(id.privateKey), toHex(id.publicKey));
    expect(sig.toLowerCase()).toBe(toHex(id.sign(msg)));
    expect(await Utils.verify(toHex(id.sign(msg)), toHex(msg), toHex(id.publicKey))).toBe(true);
  });

  it('orlp WASM signature equals ours for the firmware test client expanded key (no seed)', async () => {
    const { createIdentityFromPrivateKey } = await import('../../src/crypto/index.js');
    const id = createIdentityFromPrivateKey(FIRMWARE_TEST_CLIENT_PRV);
    const msg = enc.encode('imported key');
    const sig = await Utils.sign(toHex(msg), toHex(id.privateKey), toHex(id.publicKey));
    expect(sig.toLowerCase()).toBe(toHex(id.sign(msg)));
  });

  it('decoder verifies our advert signature', async () => {
    const id = createIdentity(createPrng(31337));
    const app = Uint8Array.from([0x81, ...enc.encode('Alice')]);
    const sig = signAdvert(id, 1700000123, app);
    expect(
      await Ed25519SignatureVerifier.verifyAdvertisementSignature(toHex(id.publicKey), toHex(sig), 1700000123, toHex(app)),
    ).toBe(true);
    expect(
      await Ed25519SignatureVerifier.verifyAdvertisementSignature(toHex(id.publicKey), toHex(sig), 1700000124, toHex(app)),
    ).toBe(false);
  });
});
