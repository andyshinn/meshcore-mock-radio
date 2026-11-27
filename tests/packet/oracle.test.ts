/**
 * Cross-checks against @michaelhart/meshcore-decoder (devDependency, test-only oracle).
 * 1. Packets we encode are decoded by the oracle with matching fields.
 * 2. Packets from the oracle's own test fixtures (real captures) decode with our codec.
 */
import {
  type AckPayload,
  type AdvertPayload,
  type AnonRequestPayload,
  type ControlDiscoverReqPayload,
  type ControlDiscoverRespPayload,
  type GroupTextPayload,
  MeshCorePacketDecoder,
  type PathPayload,
  type RequestPayload,
  type ResponsePayload,
  type TextMessagePayload,
  type TracePayload,
} from '@michaelhart/meshcore-decoder';
import { describe, expect, it } from 'vitest';
import { ADV_TYPE, PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import {
  decodeAdvert,
  decodeAdvertData,
  decodeControl,
  decodePacket,
  decodePayload,
  decodeTrace,
  e6ToDegrees,
  encodeAck,
  encodeAdvert,
  encodeAdvertData,
  encodeAnonReq,
  encodeControl,
  encodeDatagram,
  encodeGroup,
  encodePacket,
  encodePathPlain,
  encodeTrace,
  type Packet,
  type PathHashSize,
  pathHops,
  traceSnrs,
} from '../../src/packet/index.js';
import { fromHex, toHex } from '../../src/util/bytes.js';

const seq = (n: number, start = 0) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
const H = (b: Uint8Array) => toHex(b).toUpperCase();

function oracle(p: Packet) {
  const d = MeshCorePacketDecoder.decode(toHex(encodePacket(p)));
  expect(d.isValid, d.errors?.join('; ')).toBe(true);
  expect(d.routeType).toBe(p.routeType);
  expect(d.payloadType).toBe(p.payloadType);
  expect(d.payloadVersion).toBe(p.payloadVersion);
  expect(d.pathHashSize).toBe(p.pathHashSize);
  expect(d.pathLength).toBe(p.path.length / p.pathHashSize);
  expect(d.path ?? []).toEqual(pathHops(p).map(H));
  expect(d.transportCodes).toEqual(p.transportCodes);
  expect(d.payload.raw.toUpperCase()).toBe(H(p.payload));
  return d;
}

const base = (payloadType: number, payload: Uint8Array, over: Partial<Packet> = {}): Packet => ({
  routeType: ROUTE_TYPE.FLOOD,
  payloadType,
  payloadVersion: 0,
  pathHashSize: 1,
  path: new Uint8Array(0),
  payload,
  ...over,
});

describe('oracle decodes our packets', () => {
  it('ADVERT with location, features and name', () => {
    const appData = encodeAdvertData({
      type: ADV_TYPE.ROOM,
      location: { latE6: 37774929, lonE6: -122419416 },
      feat1: 0x0102,
      name: 'Room Ünïcode',
    });
    const payload = encodeAdvert({ publicKey: seq(32, 0x30), timestamp: 1758455660, signature: seq(64), appData });
    const d = oracle(base(PAYLOAD_TYPE.ADVERT, payload, { path: fromHex('a1b2'), pathHashSize: 1 }));
    const a = d.payload.decoded as AdvertPayload;
    expect(a.publicKey).toBe(H(seq(32, 0x30)));
    expect(a.timestamp).toBe(1758455660);
    expect(a.signature).toBe(H(seq(64)));
    expect(a.appData.flags).toBe(0xb3);
    expect(a.appData.deviceRole).toBe(ADV_TYPE.ROOM);
    expect(a.appData.hasLocation).toBe(true);
    expect(a.appData.location?.latitude).toBeCloseTo(37.774929, 6);
    expect(a.appData.location?.longitude).toBeCloseTo(-122.419416, 6);
    expect(a.appData.name).toBe('Room Ünïcode');
  });

  for (const size of [1, 2, 3] as PathHashSize[]) {
    it(`TXT_MSG direct with ${size}-byte path hashes`, () => {
      const payload = encodeDatagram({ destHash: 0xde, srcHash: 0x1f, macAndData: seq(18, 0x80) });
      const d = oracle(
        base(PAYLOAD_TYPE.TXT_MSG, payload, { routeType: ROUTE_TYPE.DIRECT, pathHashSize: size, path: seq(size * 3, 0x40) }),
      );
      const t = d.payload.decoded as TextMessagePayload;
      expect(t.destinationHash).toBe('DE');
      expect(t.sourceHash).toBe('1F');
      expect(t.cipherMac).toBe('8081');
      expect(t.ciphertext).toBe(H(seq(16, 0x82)));
    });
  }

  it('transport codes (TRANSPORT_FLOOD and TRANSPORT_DIRECT)', () => {
    const payload = encodeGroup({ channelHash: 0x11, macAndData: seq(18) });
    oracle(base(PAYLOAD_TYPE.GRP_TXT, payload, { routeType: ROUTE_TYPE.TRANSPORT_FLOOD, transportCodes: [0x1234, 0xbeef] }));
    oracle(
      base(PAYLOAD_TYPE.GRP_TXT, payload, {
        routeType: ROUTE_TYPE.TRANSPORT_DIRECT,
        transportCodes: [1, 2],
        path: fromHex('aa'),
      }),
    );
  });

  it('REQ / RESPONSE', () => {
    const payload = encodeDatagram({ destHash: 0x01, srcHash: 0x02, macAndData: seq(18) });
    const r = oracle(base(PAYLOAD_TYPE.REQ, payload)).payload.decoded as RequestPayload;
    expect([r.destinationHash, r.sourceHash, r.cipherMac]).toEqual(['01', '02', '0001']);
    const s = oracle(base(PAYLOAD_TYPE.RESPONSE, payload)).payload.decoded as ResponsePayload;
    expect([s.destinationHash, s.sourceHash, s.ciphertext]).toEqual(['01', '02', H(seq(16, 2))]);
  });

  it('GRP_TXT', () => {
    const g = oracle(base(PAYLOAD_TYPE.GRP_TXT, encodeGroup({ channelHash: 0x99, macAndData: seq(34) }))).payload
      .decoded as GroupTextPayload;
    expect(g.channelHash).toBe('99');
    expect(g.cipherMac).toBe('0001');
    expect(g.ciphertextLength).toBe(32);
  });

  it('ANON_REQ', () => {
    const payload = encodeAnonReq({ destHash: 0x7e, senderPublicKey: seq(32, 0xc0), macAndData: seq(18) });
    const a = oracle(base(PAYLOAD_TYPE.ANON_REQ, payload)).payload.decoded as AnonRequestPayload;
    expect(a.destinationHash).toBe('7E');
    expect(a.senderPublicKey).toBe(H(seq(32, 0xc0)));
    expect(a.cipherMac).toBe('0001');
  });

  it('ACK', () => {
    const a = oracle(base(PAYLOAD_TYPE.ACK, encodeAck({ crc: 0x70ba40bb }), { routeType: ROUTE_TYPE.DIRECT, path: seq(4) }))
      .payload.decoded as AckPayload;
    expect(a.checksum).toBe('BB40BA70');
  });

  it('TRACE (route hashes in payload, SNRs in path)', () => {
    const payload = encodeTrace({ tag: 0x01020304, authCode: 0x0d0c0b0a, flags: 1, pathHashes: fromHex('aabbccdd') });
    const pkt = base(PAYLOAD_TYPE.TRACE, payload, { routeType: ROUTE_TYPE.DIRECT, path: Uint8Array.of(0x30) });
    const t = oracle(pkt).payload.decoded as TracePayload;
    expect(t.traceTag).toBe('01020304'); // oracle prints the LE uint32 value as hex
    expect(t.authCode).toBe(0x0d0c0b0a);
    expect(t.flags).toBe(1);
    expect(t.pathHashSize).toBe(2);
    expect(t.pathHashes).toEqual(['AABB', 'CCDD']);
    expect(t.snrValues).toEqual(traceSnrs(pkt));
  });

  it('CONTROL discover req/resp', () => {
    const req = encodeControl({ type: 'NODE_DISCOVER_REQ', prefixOnly: true, typeFilter: 0x04, tag: 0xdeadbeef, since: 77 });
    const r = oracle(base(PAYLOAD_TYPE.CONTROL, req, { routeType: ROUTE_TYPE.DIRECT })).payload
      .decoded as ControlDiscoverReqPayload;
    expect([r.prefixOnly, r.typeFilter, r.tag, r.since]).toEqual([true, 0x04, 0xdeadbeef, 77]);
    const resp = encodeControl({
      type: 'NODE_DISCOVER_RESP',
      nodeType: ADV_TYPE.REPEATER,
      snr: -36,
      tag: 5,
      publicKey: seq(32),
    });
    const s = oracle(base(PAYLOAD_TYPE.CONTROL, resp, { routeType: ROUTE_TYPE.DIRECT })).payload
      .decoded as ControlDiscoverRespPayload;
    expect([s.nodeType, s.snr, s.tag, s.publicKey]).toEqual([ADV_TYPE.REPEATER, -9, 5, H(seq(32))]);
  });

  // The oracle parses a PATH payload as if it were unencrypted PATH plaintext (firmware encrypts it,
  // fw: Mesh.cpp:480); that makes it a convenient oracle for our PathPlain layout.
  it('PathPlain layout matches the oracle PATH parser', () => {
    const plain = encodePathPlain({ pathHashSize: 2, path: fromHex('aabbccdd'), extraType: 0xee, extra: fromHex('ff00') });
    const p = oracle(base(PAYLOAD_TYPE.PATH, plain)).payload.decoded as PathPayload;
    expect([p.pathLength, p.pathHashSize, p.pathHashes, p.extraType, p.extraData]).toEqual([
      2,
      2,
      ['AABB', 'CCDD'],
      0xee,
      'FF00',
    ]);
  });
});

describe('our codec decodes oracle fixtures (real captures)', () => {
  // node_modules/@michaelhart/meshcore-decoder/tests/advert.test.ts
  it('Cougar repeater advert', () => {
    const hex =
      '11007E7662676F7F0850A8A355BAAFBFC1EB7B4174C340442D7D7161C9474A2C94006CE7CF682E58408DD8FCC51906ECA98EBF94A037886BDADE7ECD09FD92B839491DF3809C9454F5286D1D3370AC31A34593D569E9A042A3B41FD331DFFB7E18599CE1E60992A076D50238C5B8F85757375354522F50756765744D65736820436F75676172';
    const wire = fromHex(hex);
    const p = decodePacket(wire);
    expect(p.routeType).toBe(ROUTE_TYPE.FLOOD);
    expect(p.payloadType).toBe(PAYLOAD_TYPE.ADVERT);
    expect(p.path).toHaveLength(0);
    const a = decodeAdvert(p.payload);
    expect(H(a.publicKey)).toBe('7E7662676F7F0850A8A355BAAFBFC1EB7B4174C340442D7D7161C9474A2C9400');
    expect(a.timestamp).toBe(1758455660);
    const ad = decodeAdvertData(a.appData);
    expect(ad).toMatchObject({ flags: 0x92, type: ADV_TYPE.REPEATER, valid: true, name: 'WW7STR/PugetMesh Cougar' });
    expect(e6ToDegrees(ad.location?.latE6 ?? 0)).toBeCloseTo(47.543968, 6);
    expect(e6ToDegrees(ad.location?.lonE6 ?? 0)).toBeCloseTo(-122.108616, 6);
    // Re-encoding reproduces the capture byte for byte (app_data included).
    expect(H(encodeAdvertData(ad))).toBe(H(a.appData));
    expect(H(encodePacket(p))).toBe(hex);
  });

  // tests/trace.test.ts
  it('trace captures', () => {
    const p = decodePacket(fromHex('260130A24D89BD0000000000FB'));
    expect(traceSnrs(p)).toEqual([12]);
    expect(decodeTrace(p.payload)).toEqual({ tag: 0xbd894da2, authCode: 0, flags: 0, pathHashes: fromHex('fb') });
    const p2 = decodePacket(fromHex('260130040302010A0B0C0D01AABBCCDD'));
    expect(decodeTrace(p2.payload)).toMatchObject({ tag: 0x01020304, authCode: 0x0d0c0b0a, flags: 1 });
  });

  // tests/control.test.ts
  it('discover response capture', () => {
    const p = decodePacket(fromHex('2E0092DC35333E5B4FBB374D26E77A3AF0A0E3D34A7174131BBEBF2341EE948B6F4B13CF800C928F'));
    expect(decodeControl(p.payload)).toEqual({
      type: 'NODE_DISCOVER_RESP',
      nodeType: ADV_TYPE.REPEATER,
      snr: -36,
      tag: 0x5b3e3335,
      publicKey: fromHex('4FBB374D26E77A3AF0A0E3D34A7174131BBEBF2341EE948B6F4B13CF800C928F'),
    });
  });

  // tests/ack-path.test.ts and tests/packet-structure.test.ts
  it('ack / path / datagram captures', () => {
    const ack = decodePacket(fromHex('0D04B891647EBB40BA70'));
    expect(ack.path).toEqual(fromHex('B891647E'));
    expect(decodePayload(ack.payloadType, ack.payload)).toEqual({ type: 'ACK', crc: 0x70ba40bb, extra: new Uint8Array(0) });
    const mb = decodePacket(fromHex('0E41AABB11223344'));
    expect([mb.pathHashSize, H(mb.path)]).toEqual([2, 'AABB']);
    const path = decodePacket(fromHex('2105F464C77E411279399EFE1942B8A3FFA10F54D9C602FF2C8CF4'));
    expect(pathHops(path).map(H)).toEqual(['F4', '64', 'C7', '7E', '41']);
    const resp = decodePacket(fromHex('0600DE1FDFCAD56E6C38B756FEE81C24199C6043AC5B'));
    expect(decodePayload(resp.payloadType, resp.payload)).toMatchObject({ type: 'RESPONSE', destHash: 0xde, srcHash: 0x1f });
    const grp = decodePacket(fromHex('150011C3C1354D619BAE9590E4D177DB7EEAF982F5BDCF78005D75157D9535FA90178F785D'));
    expect(decodePayload(grp.payloadType, grp.payload)).toMatchObject({ type: 'GRP_TXT', channelHash: 0x11 });
    for (const hex of [
      '0D04B891647EBB40BA70',
      '2105F464C77E411279399EFE1942B8A3FFA10F54D9C602FF2C8CF4',
      '0200D1DEB01B2F8B72DD363AA4EF07E0BDA2266A8979',
      '09046F17C47ED00A13E16AB5B94B1CC2D1A5059C6E5A6253C60D',
      '14FA1A0000034E927D596EA23622BCB4D5945E49348165AF7DABA3F5DCEED85F430E0856DB5B591E86AB3363BC00E1BA30776698F72FC57C7168E66A4875CDB710F3C175FC2B3FE75A036EF14FA59A709062D3A9FF7014F2E7A8512C',
    ]) {
      const pkt = decodePacket(fromHex(hex));
      expect(H(encodePacket(pkt))).toBe(hex);
      const o = MeshCorePacketDecoder.decode(hex);
      expect([pkt.routeType, pkt.payloadType, pkt.transportCodes]).toEqual([o.routeType, o.payloadType, o.transportCodes]);
    }
  });
});
