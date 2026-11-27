import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MAX_PACKET_PAYLOAD, PAYLOAD_TYPE, PAYLOAD_VER, ROUTE_TYPE } from '../../src/constants/packet.js';
import {
  calculatePacketHash,
  decodeHeader,
  decodePacket,
  decodePathLen,
  encodeHeader,
  encodePacket,
  encodePathLen,
  isRouteDirect,
  isRouteFlood,
  isValidPathLen,
  joinPath,
  type Packet,
  PacketFormatError,
  packetPathLen,
  packetRawLength,
  pathHashCount,
  pathHops,
  splitPath,
  tryDecodePacket,
} from '../../src/packet/index.js';
import { fromHex, toHex } from '../../src/util/bytes.js';

const seq = (n: number, start = 0) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);

describe('header', () => {
  // fw: Packet.h:8-12 — route bits 0-1, type bits 2-5, version bits 6-7
  it('packs route, type and version', () => {
    expect(encodeHeader(ROUTE_TYPE.FLOOD, PAYLOAD_TYPE.ADVERT)).toBe(0x11);
    expect(encodeHeader(ROUTE_TYPE.DIRECT, PAYLOAD_TYPE.TRACE)).toBe(0x26);
    expect(encodeHeader(ROUTE_TYPE.TRANSPORT_FLOOD, PAYLOAD_TYPE.GRP_TXT)).toBe(0x14);
    expect(encodeHeader(ROUTE_TYPE.TRANSPORT_DIRECT, PAYLOAD_TYPE.RAW_CUSTOM, PAYLOAD_VER.V4)).toBe(0xff);
    expect(decodeHeader(0x2e)).toEqual({
      routeType: ROUTE_TYPE.DIRECT,
      payloadType: PAYLOAD_TYPE.CONTROL,
      payloadVersion: 0,
    });
  });

  it('rejects out-of-range fields', () => {
    expect(() => encodeHeader(4, 0)).toThrow(PacketFormatError);
    expect(() => encodeHeader(0, 16)).toThrow(PacketFormatError);
    expect(() => encodeHeader(0, 0, 4)).toThrow(PacketFormatError);
  });

  it('classifies routes (fw: Packet.h:64-65)', () => {
    expect(isRouteFlood(ROUTE_TYPE.FLOOD) && isRouteFlood(ROUTE_TYPE.TRANSPORT_FLOOD)).toBe(true);
    expect(isRouteDirect(ROUTE_TYPE.DIRECT) && isRouteDirect(ROUTE_TYPE.TRANSPORT_DIRECT)).toBe(true);
    expect(isRouteFlood(ROUTE_TYPE.DIRECT) || isRouteDirect(ROUTE_TYPE.FLOOD)).toBe(false);
  });
});

describe('path_len', () => {
  // fw: Packet.h:79-83 — bits 7..6 = size-1, bits 5..0 = count
  it('encodes hash size and hop count', () => {
    expect(encodePathLen(1, 0)).toBe(0x00);
    expect(encodePathLen(1, 63)).toBe(0x3f);
    expect(encodePathLen(2, 3)).toBe(0x43);
    expect(encodePathLen(3, 21)).toBe(0x95);
    expect(decodePathLen(0x95)).toEqual({ hashSize: 3, hashCount: 21, byteLength: 63 });
    expect(() => encodePathLen(4, 1)).toThrow(PacketFormatError);
    expect(() => encodePathLen(1, 64)).toThrow(PacketFormatError);
  });

  // fw: Packet.cpp:13-18
  it('validates like Packet::isValidPathLen', () => {
    expect(isValidPathLen(0x3f)).toBe(true); // 63 × 1
    expect(isValidPathLen(0x40 | 32)).toBe(true); // 32 × 2 = 64
    expect(isValidPathLen(0x40 | 33)).toBe(false); // 66 > MAX_PATH_SIZE
    expect(isValidPathLen(0x80 | 21)).toBe(true); // 63
    expect(isValidPathLen(0x80 | 22)).toBe(false); // 66
    expect(isValidPathLen(0xc0)).toBe(false); // hash size 4 reserved (fw: Packet.cpp:16)
  });

  it('splits and joins hops', () => {
    const hops = splitPath(fromHex('aabbccddeeff'), 3);
    expect(hops.map(toHex)).toEqual(['aabbcc', 'ddeeff']);
    expect(toHex(joinPath(hops))).toBe('aabbccddeeff');
    expect(() => splitPath(fromHex('aabbcc'), 2)).toThrow(PacketFormatError);
    expect(() => joinPath([fromHex('aa'), fromHex('bbcc')])).toThrow(PacketFormatError);
  });
});

describe('encodePacket / decodePacket', () => {
  // fw: Packet.cpp:52-63 — header | path_len | path | payload
  it('golden: FLOOD TXT_MSG with 2 one-byte hops', () => {
    const p: Packet = {
      routeType: ROUTE_TYPE.FLOOD,
      payloadType: PAYLOAD_TYPE.TXT_MSG,
      payloadVersion: 0,
      pathHashSize: 1,
      path: fromHex('aabb'),
      payload: fromHex('0102030405'),
    };
    const wire = encodePacket(p);
    expect(toHex(wire)).toBe('0902aabb0102030405');
    expect(decodePacket(wire)).toEqual(p);
    expect(packetRawLength(p)).toBe(wire.length); // fw: Packet.cpp:37-39
  });

  // fw: Packet.cpp:55-58 — transport codes are 2 × uint16 LE right after the header
  it('golden: TRANSPORT_FLOOD carries two LE uint16 codes', () => {
    const p: Packet = {
      routeType: ROUTE_TYPE.TRANSPORT_FLOOD,
      payloadType: PAYLOAD_TYPE.GRP_TXT,
      payloadVersion: 0,
      transportCodes: [0x1234, 0xbeef],
      pathHashSize: 1,
      path: new Uint8Array(0),
      payload: fromHex('11223344'),
    };
    const wire = encodePacket(p);
    expect(toHex(wire)).toBe('143412efbe0011223344');
    expect(decodePacket(wire)).toEqual(p);
    expect(packetRawLength(p)).toBe(wire.length);
  });

  it('TRANSPORT_DIRECT round-trips; transport codes are required', () => {
    const p: Packet = {
      routeType: ROUTE_TYPE.TRANSPORT_DIRECT,
      payloadType: PAYLOAD_TYPE.ACK,
      payloadVersion: 0,
      transportCodes: [0, 0xffff],
      pathHashSize: 2,
      path: fromHex('a1a2b1b2'),
      payload: fromHex('deadbeef'),
    };
    expect(toHex(encodePacket(p))).toBe('0f0000ffff42a1a2b1b2deadbeef');
    expect(decodePacket(encodePacket(p))).toEqual(p);
    const { transportCodes: _, ...noCodes } = p;
    expect(() => encodePacket(noCodes)).toThrow(/transportCodes required/);
    expect(() => encodePacket({ ...p, transportCodes: [0x10000, 0] })).toThrow(PacketFormatError);
  });

  it('ignores transportCodes on non-transport routes', () => {
    const p: Packet = {
      routeType: ROUTE_TYPE.FLOOD,
      payloadType: PAYLOAD_TYPE.ACK,
      payloadVersion: 0,
      transportCodes: [1, 2],
      pathHashSize: 1,
      path: new Uint8Array(0),
      payload: fromHex('deadbeef'),
    };
    expect(toHex(encodePacket(p))).toBe('0d00deadbeef');
  });

  for (const size of [1, 2, 3] as const) {
    it(`path hash size ${size}: max hops round-trip, one more is rejected`, () => {
      const maxHops = Math.min(63, Math.floor(64 / size));
      const p: Packet = {
        routeType: ROUTE_TYPE.DIRECT,
        payloadType: PAYLOAD_TYPE.REQ,
        payloadVersion: 0,
        pathHashSize: size,
        path: seq(maxHops * size, 0x10),
        payload: seq(20),
      };
      const wire = encodePacket(p);
      expect(wire[1]).toBe(((size - 1) << 6) | maxHops);
      const back = decodePacket(wire);
      expect(back).toEqual(p);
      expect(pathHashCount(back)).toBe(maxHops);
      expect(pathHops(back)).toHaveLength(maxHops);
      expect(pathHops(back)[0]).toEqual(seq(size, 0x10));
      expect(packetPathLen(back)).toBe(wire[1]);
      expect(() => encodePacket({ ...p, path: seq((maxHops + 1) * size) })).toThrow(PacketFormatError);
      if (size > 1) expect(() => encodePacket({ ...p, path: seq(size + 1) })).toThrow(/multiple/);
    });
  }

  it('enforces MAX_PACKET_PAYLOAD on encode and decode (fw: Dispatcher.cpp:181, 372)', () => {
    const base: Packet = {
      routeType: ROUTE_TYPE.FLOOD,
      payloadType: PAYLOAD_TYPE.RAW_CUSTOM,
      payloadVersion: 0,
      pathHashSize: 1,
      path: new Uint8Array(0),
      payload: seq(MAX_PACKET_PAYLOAD),
    };
    expect(encodePacket(base)).toHaveLength(2 + MAX_PACKET_PAYLOAD);
    expect(() => encodePacket({ ...base, payload: seq(MAX_PACKET_PAYLOAD + 1) })).toThrow(/max 184/);
    const tooBig = new Uint8Array(2 + MAX_PACKET_PAYLOAD + 1);
    tooBig[0] = 0x3d;
    expect(() => decodePacket(tooBig)).toThrow(/payload too big/);
  });

  it('largest legal packet fits MAX_TRANS_UNIT', () => {
    const p: Packet = {
      routeType: ROUTE_TYPE.TRANSPORT_DIRECT,
      payloadType: PAYLOAD_TYPE.REQ,
      payloadVersion: 0,
      transportCodes: [1, 2],
      pathHashSize: 2,
      path: seq(64),
      payload: seq(MAX_PACKET_PAYLOAD),
    };
    expect(encodePacket(p)).toHaveLength(1 + 4 + 1 + 64 + 184);
  });

  it('rejects what Dispatcher::tryParsePacket rejects', () => {
    // fw: Dispatcher.cpp:153 — payload version above V1
    expect(() => decodePacket(fromHex('5100aa'))).toThrow(/version/);
    expect(decodePacket(fromHex('5100aa'), { allowFutureVersions: true }).payloadVersion).toBe(1);
    // fw: Dispatcher.cpp:167 — path mode 3
    expect(() => decodePacket(fromHex('11c1aaaaaaaa00'))).toThrow(/path mode 3/);
    // fw: Dispatcher.cpp:173 — path longer than the packet / MAX_PATH_SIZE
    expect(() => decodePacket(fromHex('1103aabb'))).toThrow(/path/);
    expect(() => decodePacket(fromHex(`11${'7f'}${'00'.repeat(70)}`))).toThrow(/path/);
    // truncated transport codes / missing path_len
    expect(() => decodePacket(fromHex('103412'))).toThrow(PacketFormatError);
    expect(() => decodePacket(fromHex('11'))).toThrow(/too short/);
    expect(() => decodePacket(new Uint8Array(256))).toThrow(/max 255/);
    expect(tryDecodePacket(fromHex('11'))).toBeUndefined();
    expect(tryDecodePacket(fromHex('0d00deadbeef'))?.payloadType).toBe(PAYLOAD_TYPE.ACK);
  });

  it('empty payload: accepted like Dispatcher, rejected like Packet::readFrom on request (fw: Packet.cpp:80)', () => {
    expect(decodePacket(fromHex('1100')).payload).toHaveLength(0);
    expect(() => decodePacket(fromHex('1100'), { requirePayload: true })).toThrow(/empty/);
  });

  it('decoded fields are copies, not views of the input', () => {
    const wire = fromHex('0902aabb0102030405');
    const p = decodePacket(wire);
    wire.fill(0);
    expect(toHex(p.path)).toBe('aabb');
    expect(toHex(p.payload)).toBe('0102030405');
  });
});

describe('calculatePacketHash', () => {
  const sha = (...parts: Uint8Array[]) => {
    const h = createHash('sha256');
    for (const p of parts) h.update(p);
    return new Uint8Array(h.digest()).slice(0, 8);
  };

  // fw: Packet.cpp:41-50 — sha256(type ‖ payload)[0..8], path ignored
  it('hashes payload type + payload for non-TRACE packets', () => {
    const p: Packet = {
      routeType: ROUTE_TYPE.FLOOD,
      payloadType: PAYLOAD_TYPE.TXT_MSG,
      payloadVersion: 0,
      pathHashSize: 1,
      path: fromHex('aabb'),
      payload: fromHex('0102030405'),
    };
    const h = calculatePacketHash(p);
    expect(h).toHaveLength(8); // MAX_HASH_SIZE, fw: MeshCore.h:7
    expect(toHex(h)).toBe(toHex(sha(Uint8Array.of(PAYLOAD_TYPE.TXT_MSG), p.payload)));
    // Route type and path do not affect it (a re-flooded packet hashes the same).
    expect(calculatePacketHash({ ...p, routeType: ROUTE_TYPE.DIRECT, path: fromHex('ccddee') })).toEqual(h);
  });

  // fw: Packet.cpp:45-46 — TRACE also hashes path_len, which is uint16_t (fw: Packet.h:47) → 2 LE bytes
  it('includes path_len as uint16 LE for TRACE', () => {
    const p: Packet = {
      routeType: ROUTE_TYPE.DIRECT,
      payloadType: PAYLOAD_TYPE.TRACE,
      payloadVersion: 0,
      pathHashSize: 1,
      path: fromHex('3010'),
      payload: fromHex('0403020100000000 00 aabbcc'),
    };
    expect(toHex(calculatePacketHash(p))).toBe(toHex(sha(Uint8Array.of(0x09), Uint8Array.of(2, 0), p.payload)));
    expect(calculatePacketHash({ ...p, path: fromHex('30') })).not.toEqual(calculatePacketHash(p));
  });
});
