/**
 * Oracles for every on-air message the mesh layer builds:
 *  - @michaelhart/meshcore-decoder: structural decode of every type, GRP_TXT decryption through its key
 *    store (channel secrets), advert signature verification (orlp/ed25519 WASM = firmware's library).
 *    It does not decrypt peer datagrams (TXT_MSG / REQ / RESPONSE / ANON_REQ) even with node keys in the
 *    key store, and it parses PATH as if it were plaintext; for those we check structure, and decrypt with
 *    an independent node:crypto + noble x25519 implementation below (not src/crypto).
 *  - @andyshinn/meshcore-ts: Protocol.decodeOnAirPacket (structure; same PATH limitation),
 *    Protocol.decryptGrpTxt and Protocol.verifyAdvert / parseAdvert.
 */
import { createDecipheriv, createHmac } from 'node:crypto';
import { Protocol } from '@andyshinn/meshcore-ts';
import {
  type AckPayload,
  type AdvertPayload,
  type AnonRequestPayload,
  type ControlDiscoverReqPayload,
  type GroupTextPayload,
  MeshCorePacketDecoder,
  type RequestPayload,
  type ResponsePayload,
  type TextMessagePayload,
  type TracePayload,
} from '@michaelhart/meshcore-decoder';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { describe, expect, it } from 'vitest';
import { ADV_TYPE, PAYLOAD_TYPE, REQ_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import type { Identity } from '../../src/crypto/identity.js';
import {
  composeAnonLogin,
  composeAnonRequest,
  composeGroupText,
  composeRequest,
  composeResponse,
  composeTextMessage,
  createAck,
  createControlData,
  createMultiAck,
  createPathReturn,
  createSelfAdvert,
  createTrace,
  resolveChannel,
} from '../../src/mesh/index.js';
import { calculatePacketHash, encodePacket, type Packet } from '../../src/packet/packet.js';
import { fromHex, toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { identities, TestNet } from './helpers.js';

const [A, B, R] = identities(3, 99);
const TS = 1_767_225_600;
const H = (b: Uint8Array) => toHex(b).toUpperCase();
const hex = (p: Packet) => toHex(encodePacket(p));

/** Independent ECDH: orlp scalar (first half of the expanded key) × Montgomery(peer) via noble x25519. */
function oracleSecret(self: Identity, peerPub: Uint8Array): Uint8Array {
  return x25519.getSharedSecret(self.privateKey.slice(0, 32), ed25519.utils.toMontgomery(peerPub));
}

/** Independent MAC-then-decrypt: HMAC-SHA256(secret32)[0..2], AES-128-ECB(secret[0..16]) (fw: Utils.cpp:127-175). */
function oracleDecrypt(secret: Uint8Array, macAndData: Uint8Array): Uint8Array | null {
  const mac = macAndData.subarray(0, 2);
  const ct = macAndData.subarray(2);
  const want = createHmac('sha256', secret).update(ct).digest().subarray(0, 2);
  if (want[0] !== mac[0] || want[1] !== mac[1]) return null;
  const d = createDecipheriv('aes-128-ecb', secret.subarray(0, 16), null);
  d.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([d.update(ct), d.final()]));
}

const keyStore = () =>
  MeshCorePacketDecoder.createKeyStore({
    channelSecrets: [toHex(resolveChannel('Public').secret), toHex(resolveChannel('#mock').secret)],
    nodeKeys: { [toHex(A.publicKey)]: toHex(A.privateKey), [toHex(B.publicKey)]: toHex(B.privateKey) },
  });

function decode(p: Packet) {
  const d = MeshCorePacketDecoder.decode(hex(p), { keyStore: keyStore() });
  expect(d.isValid).toBe(true);
  expect(d.payloadType).toBe(p.payloadType);
  expect(d.routeType).toBe(p.routeType);
  expect(d.payload.raw.toUpperCase()).toBe(H(p.payload));
  const ts = Protocol.decodeOnAirPacket(encodePacket(p));
  expect(ts.header?.payloadType).toBe(p.payloadType);
  expect(ts.header?.routeType).toBe(p.routeType);
  return { d, ts };
}

describe('ADVERT', () => {
  it('both oracles verify the signature and parse the app data', async () => {
    const p = createSelfAdvert(A, {
      advType: ADV_TYPE.REPEATER,
      name: 'Hilltop',
      location: { lat: 47.6, lon: -122.3 },
      timestamp: TS,
    });
    if (!p) throw new Error('build failed');
    const v = await MeshCorePacketDecoder.decodeWithVerification(hex(p));
    const a = v.payload.decoded as AdvertPayload;
    expect(a.signatureValid).toBe(true);
    expect(a.publicKey).toBe(H(A.publicKey));
    expect(a.timestamp).toBe(TS);
    expect(a.appData).toMatchObject({ deviceRole: ADV_TYPE.REPEATER, name: 'Hilltop', hasLocation: true });
    expect(a.appData.location?.latitude).toBeCloseTo(47.6, 5);

    const { ts } = decode(p);
    expect(ts.payload.kind).toBe('advert');
    if (ts.payload.kind !== 'advert') return;
    expect(Protocol.verifyAdvert(ts.payload.advert)).toBe(true);
    const parsed = Protocol.parseAdvert(Buffer.from(p.payload));
    expect(parsed && Protocol.verifyAdvert(parsed)).toBe(true);
    expect(parsed?.appData.name).toBe('Hilltop');
    expect(parsed?.timestampUnix).toBe(TS);
  });
});

describe('GRP_TXT', () => {
  for (const ch of ['Public', '#mock']) {
    it(`decoder key store and meshcore-ts decryptGrpTxt decrypt a ${ch} post`, () => {
      const p = composeGroupText({ channel: ch, timestamp: TS, senderName: 'Alice', text: 'hello mesh ✓' });
      if (!p) throw new Error('build failed');
      const { d, ts } = decode(p);
      const g = d.payload.decoded as GroupTextPayload;
      expect(g.channelHash).toBe(H(Uint8Array.of(resolveChannel(ch).hash)));
      expect(g.decrypted).toEqual({ timestamp: TS, flags: 0, sender: 'Alice', message: 'hello mesh ✓' });
      expect(ts.payload.kind).toBe('grpTxt');
      const plain = Protocol.decryptGrpTxt(toHex(resolveChannel(ch).secret), Buffer.from(p.payload.subarray(1)));
      expect(plain).toEqual({ timestampUnix: TS, flags: 0, body: 'Alice: hello mesh ✓' });
    });
  }

  it('a relayed copy decodes with the relay path and the same message hash', async () => {
    const net = new TestNet(100);
    const a = net.add('a', A);
    net.add('r', R, { forward: true });
    const b = net.add('b', B);
    net.link('a', 'r').link('r', 'b');
    const p = composeGroupText({ channel: 'Public', timestamp: TS, senderName: 'Alice', text: 'relayed' });
    if (!p) throw new Error('build failed');
    a.mesh.sendFlood(p, { pathHashSize: 2 });
    await net.run(1000);
    const raw = b.heard[0]?.raw;
    if (!raw) throw new Error('nothing heard');
    const d = MeshCorePacketDecoder.decode(toHex(raw), { keyStore: keyStore() });
    expect(d.path).toEqual([H(R.publicKey.subarray(0, 2))]);
    expect(d.pathHashSize).toBe(2);
    expect((d.payload.decoded as GroupTextPayload).decrypted?.message).toBe('relayed');
    expect(d.messageHash).toBe(MeshCorePacketDecoder.decode(hex(a.sent[0] as Packet)).messageHash);
    const ts = Protocol.decodeOnAirPacket(raw);
    expect(ts.header).toMatchObject({ hashSize: 2, hashCount: 1, pathHex: toHex(R.publicKey.subarray(0, 2)) });
  });
});

describe('peer datagrams (structure + independent decrypt)', () => {
  const ab = oracleSecret(A, B.publicKey);

  it('ECDH secrets agree with the independent noble x25519 computation', () => {
    expect(toHex(oracleSecret(B, A.publicKey))).toBe(toHex(ab));
  });

  it('TXT_MSG', () => {
    const c = composeTextMessage({
      self: A,
      recipientPublicKey: B.publicKey,
      secret: ab,
      timestamp: TS,
      attempt: 1,
      text: 'psst',
    });
    if (!c) throw new Error('build failed');
    const { d, ts } = decode(c.packet);
    const t = d.payload.decoded as TextMessagePayload;
    expect([t.destinationHash, t.sourceHash]).toEqual([H(B.publicKey.subarray(0, 1)), H(A.publicKey.subarray(0, 1))]);
    expect(t.cipherMac + t.ciphertext).toBe(H(c.packet.payload.subarray(2)));
    if (t.decrypted) expect(t.decrypted).toMatchObject({ timestamp: TS, attempt: 1, message: 'psst' });
    expect(ts.payload).toMatchObject({ kind: 'txtMsg', destHash: toHex(B.publicKey.subarray(0, 1)), cipherLen: 16 });
    const plain = oracleDecrypt(oracleSecret(B, A.publicKey), c.packet.payload.subarray(2));
    if (!plain) throw new Error('MAC mismatch');
    expect(new DataView(plain.buffer).getUint32(0, true)).toBe(TS);
    expect(plain[4]).toBe((TXT_TYPE.PLAIN << 2) | 1);
    expect(new TextDecoder().decode(plain.subarray(5, 9))).toBe('psst');
    expect(plain[9]).toBe(0);
  });

  it('REQ and RESPONSE', () => {
    const req = composeRequest({
      self: A,
      recipientPublicKey: B.publicKey,
      tag: 0x11223344,
      reqType: REQ_TYPE.GET_STATUS,
      prng: createPrng(1),
    });
    const resp = composeResponse({
      self: B,
      recipientPublicKey: A.publicKey,
      tag: 0x11223344,
      data: Uint8Array.of(9, 8, 7),
    });
    if (!req || !resp) throw new Error('build failed');
    const r = decode(req).d.payload.decoded as RequestPayload;
    expect(r.cipherMac + r.ciphertext).toBe(H(req.payload.subarray(2)));
    expect(decode(req).ts.payload.kind).toBe('req');
    const s = decode(resp).d.payload.decoded as ResponsePayload;
    expect([s.destinationHash, s.sourceHash]).toEqual([H(A.publicKey.subarray(0, 1)), H(B.publicKey.subarray(0, 1))]);
    expect(decode(resp).ts.payload.kind).toBe('response');
    const rp = oracleDecrypt(ab, req.payload.subarray(2));
    expect(rp && toHex(rp.subarray(0, 5))).toBe('4433221101');
    const sp = oracleDecrypt(ab, resp.payload.subarray(2));
    expect(sp && toHex(sp.subarray(0, 7))).toBe('44332211090807');
  });

  it('ANON_REQ login and typed request', () => {
    const login = composeAnonLogin({ self: A, recipientPublicKey: B.publicKey, timestamp: TS, password: 'hunter2' });
    const basic = composeAnonRequest({ self: A, recipientPublicKey: B.publicKey, tag: 7, type: 'BASIC' });
    if (!login || !basic) throw new Error('build failed');
    for (const p of [login, basic]) {
      const { d, ts } = decode(p);
      const a = d.payload.decoded as AnonRequestPayload;
      expect(a.senderPublicKey).toBe(H(A.publicKey));
      expect(a.destinationHash).toBe(H(B.publicKey.subarray(0, 1)));
      expect(ts.payload).toMatchObject({ kind: 'anonReq', senderPubKeyHex: toHex(A.publicKey) });
    }
    // receiver side: secret from the embedded sender key (fw: Mesh.cpp:208-215)
    const lp = oracleDecrypt(oracleSecret(B, login.payload.subarray(1, 33)), login.payload.subarray(33));
    expect(lp && new TextDecoder().decode(lp.subarray(4, 11))).toBe('hunter2');
    const bp = oracleDecrypt(ab, basic.payload.subarray(33));
    expect(bp && toHex(bp.subarray(0, 6))).toBe('070000000300');
  });

  it('PATH: recognised as PATH by both; decrypts independently to path + extra', () => {
    const p = createPathReturn(
      B,
      A.publicKey,
      ab,
      fromHex('aabb'),
      0x02,
      PAYLOAD_TYPE.ACK,
      fromHex('0102030405'),
      createPrng(1),
    );
    if (!p) throw new Error('build failed');
    // Both oracles read the PATH payload as plaintext (their limitation: fw: Mesh.cpp:130-139 encrypts it),
    // so only the header-level type is meaningful here.
    const { d, ts } = decode(p);
    expect(d.payloadType).toBe(PAYLOAD_TYPE.PATH);
    expect(ts.payloadTypeName).toBe('PATH');
    const plain = oracleDecrypt(ab, p.payload.subarray(2));
    expect(plain && toHex(plain.subarray(0, 9))).toBe('02aabb030102030405');
  });
});

describe('ACK / TRACE / CONTROL', () => {
  it('ACK checksum and multi-ACK', () => {
    const ack = createAck(fromHex('a1b2c3d4ee01'));
    const { d, ts } = decode(ack);
    expect((d.payload.decoded as AckPayload).checksum).toBe('A1B2C3D4');
    expect(ts.payload).toMatchObject({ kind: 'ack', checksumHex: 'a1b2c3d4' });
    const multi = createMultiAck(fromHex('a1b2c3d4'), 1);
    expect(MeshCorePacketDecoder.decode(hex(multi)).payloadType).toBe(PAYLOAD_TYPE.MULTIPART);
  });

  it('TRACE after one forward carries the hop SNR', async () => {
    const net = new TestNet(100);
    const a = net.add('a', A);
    const r = net.add('r', R, { forward: true });
    net.link('a', 'r', 6.25);
    a.mesh.sendDirect(createTrace(0xcafe, 0x55, 0), R.publicKey.subarray(0, 1), 1);
    await net.run(500);
    const fwd = r.sent[0];
    if (!fwd) throw new Error('not forwarded');
    const { d, ts } = decode(fwd);
    const t = d.payload.decoded as TracePayload;
    expect(t).toMatchObject({ authCode: 0x55, flags: 0, pathHashes: [H(R.publicKey.subarray(0, 1))] });
    expect(Number.parseInt(t.traceTag, 16)).toBe(0xcafe);
    expect(ts.payload).toMatchObject({ kind: 'trace', tag: 0xcafe, snr: [6.25] });
    expect(fwd.routeType).toBe(ROUTE_TYPE.DIRECT);
  });

  it('CONTROL discover request (zero hop)', () => {
    const c = createControlData(fromHex('8104efbeadde'));
    if (!c) throw new Error('build failed');
    const p = { ...c, routeType: ROUTE_TYPE.DIRECT };
    const { d, ts } = decode(p);
    expect(d.payload.decoded as ControlDiscoverReqPayload).toMatchObject({
      prefixOnly: true,
      typeFilter: 4,
      tag: 0xdeadbeef,
    });
    expect(ts.payload).toMatchObject({ kind: 'controlDiscoverReq', prefixOnly: true, typeFilter: 4, tag: 0xdeadbeef });
  });

  it('dedup hash ignores the path like firmware (fw: Packet.cpp:41-50)', () => {
    const ack = createAck(fromHex('01020304'));
    expect(toHex(calculatePacketHash(ack))).toBe(toHex(calculatePacketHash({ ...ack, path: fromHex('aabb') })));
  });
});
