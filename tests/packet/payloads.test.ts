import { describe, expect, it } from 'vitest';
import { ADV_TYPE, CTL_TYPE, MAX_ADVERT_DATA_SIZE, PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import {
  advertPayloadSignedMessage,
  type DecodedPayload,
  decodeAck,
  decodeAdvert,
  decodeAnonReq,
  decodeControl,
  decodeDatagram,
  decodeGroup,
  decodeMultipart,
  decodePayload,
  decodeRawCustom,
  decodeTrace,
  encodeAck,
  encodeAdvert,
  encodeAnonReq,
  encodeControl,
  encodeDatagram,
  encodeGroup,
  encodeMultipart,
  encodePayload,
  encodeRawCustom,
  encodeTrace,
  multipartAckInner,
  type Packet,
  PacketFormatError,
  splitMac,
  traceHashSize,
  traceHops,
  traceNextHopHash,
  traceSnrs,
} from '../../src/packet/index.js';
import { fromHex, toHex } from '../../src/util/bytes.js';

const seq = (n: number, start = 0) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
const PUB = seq(32, 0xa0);
const SIG = seq(64, 0x40);

describe('ADVERT', () => {
  // fw: Mesh.cpp:416-423 — pub_key[32] | timestamp u32 LE | signature[64] | app_data
  it('golden layout and round-trip', () => {
    const a = { publicKey: PUB, timestamp: 0x68ce7cf6, signature: SIG, appData: fromHex('81414c49') };
    const b = encodeAdvert(a);
    expect(b).toHaveLength(100 + 4);
    expect(toHex(b.subarray(0, 32))).toBe(toHex(PUB));
    expect(toHex(b.subarray(32, 36))).toBe('f67cce68');
    expect(toHex(b.subarray(36, 100))).toBe(toHex(SIG));
    expect(toHex(b.subarray(100))).toBe('81414c49');
    expect(decodeAdvert(b)).toEqual(a);
  });

  // fw: Mesh.cpp:267-269 clamps app_data_len only locally; :287 re-floods the original payload and
  // Packet.cpp:48 hashes all of it, so an oversized advert must survive decode -> encode unchanged.
  it('keeps oversized app_data; clamps only for signing (fw: Mesh.cpp:269, 287)', () => {
    const big = { publicKey: PUB, timestamp: 1, signature: SIG, appData: seq(MAX_ADVERT_DATA_SIZE + 1) };
    const wire = encodeAdvert(big);
    expect(wire).toHaveLength(100 + 33);
    expect(decodeAdvert(wire).appData).toEqual(seq(33));
    expect(encodeAdvert(decodeAdvert(wire))).toEqual(wire);
    expect(advertPayloadSignedMessage(big)).toHaveLength(32 + 4 + MAX_ADVERT_DATA_SIZE);
    expect(() => encodeAdvert({ ...big, appData: seq(85) })).toThrow(PacketFormatError); // 185 > MAX_PACKET_PAYLOAD
    expect(() => decodeAdvert(seq(99))).toThrow(/too short/);
    expect(() => encodeAdvert({ ...big, appData: seq(1), publicKey: seq(31) })).toThrow(PacketFormatError);
    expect(() => encodeAdvert({ ...big, appData: seq(1), signature: seq(63) })).toThrow(PacketFormatError);
  });

  // fw: Mesh.cpp:428-432 — signed message = pub_key ‖ timestamp ‖ app_data
  it('advertPayloadSignedMessage', () => {
    const m = advertPayloadSignedMessage({ publicKey: PUB, timestamp: 0x01020304, appData: fromHex('81') });
    expect(toHex(m)).toBe(`${toHex(PUB)}0403020181`);
  });
});

describe('datagrams', () => {
  // fw: Mesh.cpp:502-505 — dest_hash | src_hash | mac+cipher (1-byte hashes, PATH_HASH_SIZE)
  it('REQ/RESPONSE/TXT_MSG/PATH datagram golden + round-trip', () => {
    const d = { destHash: 0xde, srcHash: 0x1f, macAndData: fromHex('dfcad56e6c38b756fee81c24199c6043ac5b') };
    const b = encodeDatagram(d);
    expect(toHex(b)).toBe('de1fdfcad56e6c38b756fee81c24199c6043ac5b');
    expect(decodeDatagram(b)).toEqual(d);
    expect(splitMac(d.macAndData)).toEqual({ mac: fromHex('dfca'), ciphertext: d.macAndData.slice(2) });
  });

  it('rejects incomplete datagrams (fw: Mesh.cpp:139)', () => {
    expect(() => decodeDatagram(fromHex('de1fdfca'))).toThrow(/too short/);
    expect(decodeDatagram(fromHex('de1fdfca00')).macAndData).toHaveLength(3);
    expect(() => encodeDatagram({ destHash: 256, srcHash: 0, macAndData: seq(18) })).toThrow(PacketFormatError);
    expect(() => encodeDatagram({ destHash: 0, srcHash: 0, macAndData: seq(2) })).toThrow(PacketFormatError);
    expect(() => encodeDatagram({ destHash: 0, srcHash: 0, macAndData: seq(183) })).toThrow(/max 184/);
  });

  // fw: Mesh.cpp:528-533 — dest_hash | sender pub_key[32] | mac+cipher
  it('ANON_REQ golden + round-trip', () => {
    const d = { destHash: 0x7e, senderPublicKey: PUB, macAndData: seq(18) };
    const b = encodeAnonReq(d);
    expect(b[0]).toBe(0x7e);
    expect(b.subarray(1, 33)).toEqual(PUB);
    expect(b.subarray(33)).toEqual(seq(18));
    expect(decodeAnonReq(b)).toEqual(d);
    expect(() => decodeAnonReq(seq(35))).toThrow(/too short/); // fw: Mesh.cpp:203
    expect(() => encodeAnonReq({ ...d, senderPublicKey: seq(31) })).toThrow(PacketFormatError);
  });

  // fw: Mesh.cpp:552-553 — channel_hash | mac+cipher
  it('GRP_TXT/GRP_DATA golden + round-trip', () => {
    const d = { channelHash: 0x11, macAndData: seq(18) };
    const b = encodeGroup(d);
    expect(toHex(b.subarray(0, 3))).toBe('110001');
    expect(decodeGroup(b)).toEqual(d);
    expect(() => decodeGroup(fromHex('11aabb'))).toThrow(/too short/); // fw: Mesh.cpp:231
  });
});

describe('ACK', () => {
  // fw: Mesh.cpp:120 — crc is the first 4 bytes, LE
  it('4-byte and 6-byte (v1.18 TXT_MSG) ACKs', () => {
    expect(toHex(encodeAck({ crc: 0x70ba40bb }))).toBe('bb40ba70');
    expect(decodeAck(fromHex('bb40ba70'))).toEqual({ crc: 0x70ba40bb, extra: new Uint8Array(0) });
    const six = encodeAck({ crc: 1, extra: fromHex('05ff') }); // fw: helpers-BaseChatMesh.cpp:247-248
    expect(toHex(six)).toBe('0100000005ff');
    expect(decodeAck(six)).toEqual({ crc: 1, extra: fromHex('05ff') });
    expect(() => decodeAck(fromHex('bb40ba'))).toThrow(/too short/);
    expect(() => encodeAck({ crc: -1 })).toThrow(PacketFormatError);
  });
});

describe('TRACE', () => {
  // fw: Mesh.cpp:613-616 + 700 — tag | auth | flags | route hashes
  it('golden layout with 1-byte and 2-byte route hashes', () => {
    const t = { tag: 0xbd894da2, authCode: 0, flags: 0, pathHashes: fromHex('fb') };
    expect(toHex(encodeTrace(t))).toBe('a24d89bd0000000000fb');
    expect(decodeTrace(fromHex('a24d89bd0000000000fb'))).toEqual(t);
    const t2 = { tag: 0x04030201, authCode: 0x0d0c0b0a, flags: 1, pathHashes: fromHex('aabbccdd') };
    expect(toHex(encodeTrace(t2))).toBe('010203040a0b0c0d01aabbccdd');
    expect(traceHashSize(1)).toBe(2);
    expect(traceHashSize(3)).toBe(8); // fw: Mesh.cpp:58 (1 << path_sz)
    expect(traceHops(t2).map(toHex)).toEqual(['aabb', 'ccdd']);
    expect(() => encodeTrace({ ...t2, pathHashes: fromHex('aabbcc') })).toThrow(/multiple/);
    // fw: companion_radio-MyMesh.cpp:1817 — at most MAX_PATH_SIZE (64) hops
    expect(encodeTrace({ ...t, pathHashes: seq(64) })).toHaveLength(9 + 64);
    expect(() => encodeTrace({ ...t, pathHashes: seq(65) })).toThrow(/hops/);
    expect(() => encodeTrace({ ...t, pathHashes: seq(100) })).toThrow(/hops/);
    expect(() => decodeTrace(seq(8))).toThrow(/too short/);
  });

  // fw: Mesh.cpp:55-61 — offset = path_len << path_sz, SNRs appended to packet path
  it('next hop and SNRs follow Mesh::onRecvPacket', () => {
    const payload = encodeTrace({ tag: 1, authCode: 2, flags: 1, pathHashes: fromHex('aabbccdd') });
    const pkt: Packet = {
      routeType: ROUTE_TYPE.DIRECT,
      payloadType: PAYLOAD_TYPE.TRACE,
      payloadVersion: 0,
      pathHashSize: 1,
      path: new Uint8Array(0),
      payload,
    };
    expect(toHex(traceNextHopHash(pkt) as Uint8Array)).toBe('aabb');
    const afterOne = { ...pkt, path: Uint8Array.of(0x30) };
    expect(toHex(traceNextHopHash(afterOne) as Uint8Array)).toBe('ccdd');
    expect(traceNextHopHash({ ...pkt, path: Uint8Array.of(0x30, 0xdc) })).toBeUndefined();
    expect(traceSnrs({ ...pkt, path: Uint8Array.of(0x30, 0xdc) })).toEqual([12, -9]);
  });
});

describe('CONTROL', () => {
  // fw: simple_repeater-MyMesh.cpp:848-856 — 0x80 | filter | tag u32 | since u32
  it('NODE_DISCOVER_REQ golden + round-trip', () => {
    const req = {
      type: 'NODE_DISCOVER_REQ' as const,
      prefixOnly: false,
      typeFilter: 1 << ADV_TYPE.REPEATER,
      tag: 0x04030201,
      since: 0,
    };
    const b = encodeControl(req);
    expect(toHex(b)).toBe('80040102030400000000');
    expect(decodeControl(b)).toEqual(req);
    const short = { type: 'NODE_DISCOVER_REQ' as const, prefixOnly: true, typeFilter: 0x1e, tag: 7 };
    expect(toHex(encodeControl(short))).toBe('811e07000000');
    expect(decodeControl(encodeControl(short))).toEqual(short);
  });

  // fw: simple_repeater-MyMesh.cpp:809-813 — 0x90|type | snr | tag | pubkey
  it('NODE_DISCOVER_RESP golden + round-trip', () => {
    const resp = {
      type: 'NODE_DISCOVER_RESP' as const,
      nodeType: ADV_TYPE.REPEATER,
      snr: -36,
      tag: 0x5b3e3335,
      publicKey: PUB,
    };
    const b = encodeControl(resp);
    expect(toHex(b.subarray(0, 6))).toBe('92dc35333e5b');
    expect(b).toHaveLength(6 + 32);
    expect(decodeControl(b)).toEqual(resp);
    const prefix = { ...resp, publicKey: PUB.slice(0, 8) };
    expect(decodeControl(encodeControl(prefix))).toEqual(prefix);
    expect(() => encodeControl({ ...resp, snr: 200 })).toThrow(PacketFormatError);
  });

  it('unknown or short sub-types decode as RAW', () => {
    expect(decodeControl(fromHex('a0aabb'))).toEqual({ type: 'RAW', flags: 0xa0, data: fromHex('aabb') });
    expect(decodeControl(fromHex('80aabb'))).toEqual({ type: 'RAW', flags: 0x80, data: fromHex('aabb') });
    expect(encodeControl({ type: 'RAW', flags: CTL_TYPE.NODE_DISCOVER_REQ, data: fromHex('01') })).toEqual(fromHex('8001'));
    expect(() => decodeControl(new Uint8Array(0))).toThrow(PacketFormatError);
  });
});

describe('MULTIPART / RAW_CUSTOM', () => {
  // fw: Mesh.cpp:582-584 — (remaining << 4 | ACK) | ack
  it('multi-ACK golden + inner ACK view', () => {
    const b = encodeMultipart({ remaining: 1, innerType: PAYLOAD_TYPE.ACK, data: fromHex('bb40ba70') });
    expect(toHex(b)).toBe('13bb40ba70');
    expect(decodeMultipart(b)).toEqual({ remaining: 1, innerType: 3, data: fromHex('bb40ba70') });
    const pkt: Packet = {
      routeType: ROUTE_TYPE.DIRECT,
      payloadType: PAYLOAD_TYPE.MULTIPART,
      payloadVersion: 0,
      pathHashSize: 1,
      path: fromHex('aa'),
      payload: b,
    };
    expect(multipartAckInner(pkt)?.payload).toEqual(fromHex('bb40ba70'));
    expect(multipartAckInner({ ...pkt, payload: fromHex('13bb40') })).toBeUndefined();
    expect(multipartAckInner({ ...pkt, payload: fromHex('12bb40ba70') })).toBeUndefined();
    expect(() => encodeMultipart({ remaining: 16, innerType: 3, data: seq(4) })).toThrow(PacketFormatError);
    // fw: Mesh.cpp:301 — MULTIPART with payload_len <= 2 is ignored
    expect(() => decodeMultipart(new Uint8Array(0))).toThrow(PacketFormatError);
    expect(() => decodeMultipart(fromHex('13bb'))).toThrow(PacketFormatError);
    expect(decodeMultipart(fromHex('13bb40')).data).toEqual(fromHex('bb40'));
    expect(() => encodeMultipart({ remaining: 1, innerType: 3, data: seq(1) })).toThrow(PacketFormatError);
  });

  it('RAW_CUSTOM is verbatim', () => {
    expect(decodeRawCustom(encodeRawCustom({ data: seq(184) }))).toEqual({ data: seq(184) });
    expect(() => encodeRawCustom({ data: seq(185) })).toThrow(PacketFormatError);
  });
});

describe('decodePayload / encodePayload', () => {
  const samples: DecodedPayload[] = [
    { type: 'REQ', destHash: 1, srcHash: 2, macAndData: seq(18) },
    { type: 'RESPONSE', destHash: 1, srcHash: 2, macAndData: seq(18) },
    { type: 'TXT_MSG', destHash: 1, srcHash: 2, macAndData: seq(34) },
    { type: 'PATH', destHash: 1, srcHash: 2, macAndData: seq(18) },
    { type: 'ACK', crc: 0xdeadbeef, extra: new Uint8Array(0) },
    { type: 'ADVERT', publicKey: PUB, timestamp: 5, signature: SIG, appData: fromHex('01') },
    { type: 'GRP_TXT', channelHash: 0x11, macAndData: seq(18) },
    { type: 'GRP_DATA', channelHash: 0x22, macAndData: seq(18) },
    { type: 'ANON_REQ', destHash: 9, senderPublicKey: PUB, macAndData: seq(18) },
    { type: 'TRACE', tag: 1, authCode: 2, flags: 0, pathHashes: fromHex('aabb') },
    { type: 'MULTIPART', remaining: 0, innerType: 3, data: seq(4) },
    { type: 'CONTROL', control: { type: 'NODE_DISCOVER_REQ', prefixOnly: false, typeFilter: 4, tag: 9, since: 1 } },
    { type: 'RAW_CUSTOM', data: seq(10) },
    { type: 'UNKNOWN', payloadType: 0x0c, data: seq(3) },
  ];
  for (const s of samples) {
    it(`${s.type} round-trips`, () => {
      const { payloadType, payload } = encodePayload(s);
      if (s.type !== 'UNKNOWN') expect(payloadType).toBe(PAYLOAD_TYPE[s.type]);
      expect(decodePayload(payloadType, payload)).toEqual(s);
    });
  }
});
