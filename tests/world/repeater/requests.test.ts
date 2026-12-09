/**
 * Repeater REQ handling (fw: simple_repeater-MyMesh.cpp:211-377 handleRequest, :672-701 REQ transport).
 */
import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { PAYLOAD_TYPE, PERM_ACL, REQ_TYPE, TELEM_PERM } from '../../../src/constants/packet.js';
import { createIdentity } from '../../../src/crypto/identity.js';
import { toHex } from '../../../src/util/bytes.js';
import { createPrng } from '../../../src/util/prng.js';
import { decodeLpp, LPP } from '../../../src/world/lpp.js';
import {
  decodeRepeaterStats,
  encodeRepeaterStats,
  REPEATER_STATS_SIZE,
  type RepeaterStats,
} from '../../../src/world/repeater/requests.js';
import type { AclRole, RepeaterRequestEvent } from '../../../src/world/repeater/types.js';
import { body, neighboursReq, readU32, setupRepeater, TestClient } from './helpers.js';

/** A logged-in client of the given role (grant, as `setperm` would; guests via the guest password). */
async function clientWithRole(role: AclRole, opts = {}) {
  const h = setupRepeater(opts);
  const c = new TestClient(h);
  if (role === 'guest') {
    c.login(''); // default guest password "" → guest (fw: :103-105)
    await h.advance(300);
    h.sent.length = 0;
  } else {
    h.rpt.grant(c.publicKey, role);
  }
  return { h, c };
}

describe('GET_STATUS (RepeaterStats)', () => {
  it('encode/decode: 56 bytes in struct order (fw: simple_repeater-MyMesh.h:44-60); meshcore-ts oracle agrees', () => {
    const s: RepeaterStats = {
      battMilliVolts: 4020,
      currTxQueueLen: 1,
      noiseFloor: -117,
      lastRssi: -72,
      nPacketsRecv: 100,
      nPacketsSent: 50,
      totalAirTimeSecs: 12,
      totalUpTimeSecs: 3600,
      nSentFlood: 40,
      nSentDirect: 10,
      nRecvFlood: 80,
      nRecvDirect: 20,
      errEvents: 3,
      lastSnrX4: -26,
      nDirectDups: 4,
      nFloodDups: 9,
      totalRxAirTimeSecs: 30,
      nRecvErrors: 2,
    };
    const b = encodeRepeaterStats(s);
    expect(b.length).toBe(REPEATER_STATS_SIZE);
    // hand-derived offsets: u16 u16 i16 i16 | 8 × u32 | u16 i16 u16 u16 | u32 u32
    expect(toHex(b.subarray(0, 8))).toBe('b40f01008bffb8ff');
    expect(readU32(b, 20)).toBe(3600);
    expect(b[40]).toBe(3);
    expect(toHex(b.subarray(42, 44))).toBe('e6ff');
    expect(readU32(b, 52)).toBe(2);
    expect(decodeRepeaterStats(b)).toEqual(s);
    const frame = Buffer.concat([Buffer.from([0x87, 0, 1, 2, 3, 4, 5, 6]), Buffer.from(b)]);
    const fields = Object.fromEntries(Protocol.parseStatusResponse(frame)?.fields.map((f) => [f.name, f.value]) ?? []);
    expect(fields).toMatchObject({
      Battery: 4.02,
      'Noise floor': -117,
      'Last RSSI': -72,
      'RX packets': 100,
      'TX airtime': 12,
      'Flood rx': 80,
      'Error events': 3,
      'Last SNR': -6.5,
      'Flood dups': 9,
      'RX airtime': 30,
      'RX errors': 2,
    });
  });

  it('reply = tag (sender timestamp) + live counters; guests allowed; direct without out-path → flood', async () => {
    const { h, c } = await clientWithRole('guest', { battMv: 3950, noiseFloor: -110 });
    await h.advance(60_000);
    const tag = c.request([REQ_TYPE.GET_STATUS, 0, 0, 0, 0, 9, 9, 9, 9], { snr: 6.25, rssi: -81 });
    await h.advance(300);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.routeType).toBe('FLOOD');
    const r = c.reply();
    expect(r.kind).toBe('response');
    expect(readU32(r.data)).toBe(tag); // fw: :214
    const s = decodeRepeaterStats(body(r, REPEATER_STATS_SIZE));
    expect(s).toMatchObject({
      battMilliVolts: 3950,
      currTxQueueLen: 0,
      noiseFloor: -110,
      lastRssi: -81,
      lastSnrX4: 25,
      nPacketsRecv: 2, // the login + this request
      nPacketsSent: 1, // the login reply
      nRecvDirect: 2,
      nSentFlood: 1,
      totalUpTimeSecs: 60, // 300 ms login + 60 s
    });
    expect(s.totalRxAirTimeSecs).toBe(0);
  });

  it('seedStats / RepeaterOptions.stats (issue #58): counters add to live traffic; errFlags OR in; RAM-only', async () => {
    const seed = { rawRecv: 1000, rawSent: 500, sentFlood: 3, sentDirect: 4, recvFlood: 5, recvDirect: 6, recvErrors: 7 };
    const { h, c } = await clientWithRole('admin', { stats: { ...seed, floodDups: 8, errFlags: 0x100 } });
    h.rpt.seedStats({ directDups: 9, errFlags: 0x002 });
    c.request([REQ_TYPE.GET_STATUS]);
    await h.advance(300);
    expect(decodeRepeaterStats(body(c.reply(), REPEATER_STATS_SIZE))).toMatchObject({
      nPacketsRecv: 1001, // + this request
      nPacketsSent: 500,
      nSentFlood: 3,
      nSentDirect: 4,
      nRecvFlood: 5,
      nRecvDirect: 7, // + this request
      nRecvErrors: 7,
      nFloodDups: 8,
      nDirectDups: 9,
      errEvents: 0x102,
    });
    expect(h.rpt.cli('stats-packets')).toContain('"recv":1001,"sent":501'); // + the GET_STATUS reply
    expect(h.rpt.cli('stats-core')).toContain('"errors":258');

    expect(h.rpt.cli('clear stats')).toBe('(OK - stats reset)'); // fw: simple_repeater-MyMesh.cpp:1192-1196
    expect(h.rpt.meshStats).toMatchObject({ rawRecv: 0, directDups: 0, floodDups: 0 });
    expect(h.rpt.state.errFlags).toBe(0);

    h.rpt.seedStats({ directDups: 5, errFlags: 1 });
    h.rpt.reboot({ delay: 10 }); // counters live in RAM
    expect(h.rpt.meshStats).toMatchObject({ directDups: 0, rawRecv: 0 });
    expect(h.rpt.state.errFlags).toBe(0);
  });

  it('seedStats rejects unknown keys and out-of-range values without changing anything', () => {
    const h = setupRepeater();
    expect(() => h.rpt.seedStats({ rawRecv: 1, directDups: -1 })).toThrow(RangeError);
    expect(() => h.rpt.seedStats({ rawRecv: 1, floodDups: 1.5 })).toThrow(RangeError);
    expect(() => h.rpt.seedStats({ errFlags: 0x10000 })).toThrow(RangeError);
    expect(() => h.rpt.seedStats({ rawRecv: 1, lastSnr: 4 } as never)).toThrow(TypeError);
    expect(() => h.rpt.seedStats({ rawRecv: 0x1_0000_0000 })).toThrow(RangeError); // uint32_t counters
    expect(() => h.rpt.seedStats(Object.create({ rawRecv: -1 }))).toThrow(RangeError); // inherited keys are read too
    expect(h.rpt.meshStats).toMatchObject({ rawRecv: 0, directDups: 0, floodDups: 0 });
    // a bad construction-time seed throws before the node registers, so the id stays free
    expect(() => h.world.repeater({ id: 'hill', stats: { recvFlood: -2 } })).toThrow(RangeError);
    expect(h.world.repeater({ id: 'hill', stats: { recvFlood: 2 } }).meshStats.recvFlood).toBe(2);
  });

  it('flooded request → PATH return (RESPONSE extra); a known out-path → direct (fw: :683-698)', async () => {
    const { h, c } = await clientWithRole('admin');
    c.request([REQ_TYPE.GET_STATUS], { route: 'flood', path: [0x31, 0x32] });
    await h.advance(300);
    const r = c.reply();
    if (r.kind !== 'path') throw new Error('expected PATH');
    expect([...r.path.path]).toEqual([0x31, 0x32]);
    expect(r.path.extraType).toBe(PAYLOAD_TYPE.RESPONSE);
    expect(r.data.length).toBeGreaterThanOrEqual(4 + REPEATER_STATS_SIZE);

    const client = h.rpt.clients[0];
    if (!client) throw new Error('no client');
    client.outPathLen = 1;
    client.outPath = Uint8Array.of(0x31);
    h.sent.length = 0;
    c.request([REQ_TYPE.GET_STATUS]);
    await h.advance(300);
    expect(h.sent[0]?.routeType).toBe('DIRECT');
    expect(h.sent[0]?.path).toEqual(['31']);
  });

  it('replay / unknown type / KEEP_ALIVE: silent; an unanswered request does not advance last_timestamp', async () => {
    const { h, c } = await clientWithRole('admin');
    const events: RepeaterRequestEvent[] = [];
    h.rpt.on('request', (e) => events.push(e));
    const ts = c.request([REQ_TYPE.GET_STATUS]);
    c.request([REQ_TYPE.GET_STATUS, 1], {}, ts); // fw: :676 timestamp must be > last_timestamp
    c.request([REQ_TYPE.GET_STATUS, 2], {}, ts - 1);
    const t2 = c.request([REQ_TYPE.KEEP_ALIVE, 0, 0, 0, 0]); // fw: :376 no handler → return 0
    c.request([0x0e]);
    c.request([REQ_TYPE.GET_STATUS, 3], {}, t2); // KEEP_ALIVE did not consume t2 (fw: :678 before :680)
    await h.advance(300);
    const tags = c.opened().map((r) => readU32(r.data));
    expect(tags).toEqual([ts, t2]);
    expect(events.map((e) => [e.reqType, e.replied])).toEqual([
      [1, true],
      [1, false],
      [1, false],
      [2, false],
      [0x0e, false],
      [1, true],
    ]);
  });

  it('requestHandlers can be replaced; undefined = no reply, empty = tag only', async () => {
    const { h, c } = await clientWithRole('read-only');
    h.rpt.requestHandlers.set(0x42, () => new Uint8Array(0));
    h.rpt.requestHandlers.set(REQ_TYPE.GET_STATUS, () => undefined);
    const tag = c.request([0x42]);
    c.request([REQ_TYPE.GET_STATUS]);
    await h.advance(300);
    const r = c.opened();
    expect(r).toHaveLength(1);
    expect(readU32(r[0]?.data ?? new Uint8Array(0))).toBe(tag);
    expect([...(r[0]?.data.subarray(4) ?? [])]).toEqual(new Array(12).fill(0)); // padding only
  });
});

describe('permission matrix', () => {
  const roles: AclRole[] = ['guest', 'read-only', 'read-write', 'admin'];
  // fw: :216 status (guests too), :240 telemetry (any), :262 access list (admin), :276 neighbours (any),
  // :372 owner info (any), :376 KEEP_ALIVE → no reply
  const cases: { name: string; req: number[]; allowed: AclRole[] }[] = [
    { name: 'GET_STATUS', req: [0x01, 0, 0, 0, 0], allowed: roles },
    { name: 'GET_TELEMETRY_DATA', req: [0x03, 0, 0, 0, 0], allowed: roles },
    { name: 'GET_ACCESS_LIST', req: [0x05, 0, 0, 0, 0], allowed: ['admin'] },
    { name: 'GET_NEIGHBOURS', req: neighboursReq(10, 0, 0, 4), allowed: roles },
    { name: 'GET_OWNER_INFO', req: [0x07, 0, 0, 0, 0], allowed: roles },
    { name: 'KEEP_ALIVE', req: [0x02, 0, 0, 0, 0], allowed: [] },
  ];
  for (const k of cases) {
    for (const role of roles) {
      const allowed = k.allowed.includes(role);
      it(`${k.name} as ${role} → ${allowed ? 'reply' : 'silence'}`, async () => {
        const { h, c } = await clientWithRole(role);
        c.request(k.req);
        await h.advance(1000);
        expect(c.opened()).toHaveLength(allowed ? 1 : 0);
      });
    }
  }
});

describe('GET_TELEMETRY_DATA (CayenneLPP)', () => {
  const telemetry = [
    { channel: 2, type: 'TEMPERATURE' as const, value: 21.5 },
    { channel: 3, type: 'GPS' as const, value: { lat: 47.6, lon: -122.3, alt: 12 } },
  ];

  it('admin, mask byte 0 → voltage, permitted readings, MCU temperature (fw: :241-259)', async () => {
    const { h, c } = await clientWithRole('admin', { battMv: 4020, mcuTemperature: 31.25, telemetry });
    c.request([REQ_TYPE.GET_TELEMETRY_DATA, 0x00, 0, 0, 0]);
    await h.advance(300);
    const lpp = body(c.reply());
    const entries = decodeLpp(lpp);
    expect(entries.map((e) => [e.channel, e.type])).toEqual([
      [1, LPP.VOLTAGE],
      [2, LPP.TEMPERATURE],
      [3, LPP.GPS],
      [1, LPP.TEMPERATURE],
    ]);
    // golden: channel 1, VOLTAGE (116), 4.02 V × 100 = 402 = 0x0192 big-endian (fw: helpers-sensors-LPPDataHelpers.h)
    expect(toHex(lpp.subarray(0, 4))).toBe('01740192');
    expect(entries[3]?.value).toBe(31.2);
  });

  it('inverse mask: ~payload[1] filters ENVIRONMENT / LOCATION; guests get base telemetry only', async () => {
    const { h, c } = await clientWithRole('read-only', { telemetry });
    c.request([REQ_TYPE.GET_TELEMETRY_DATA, (~TELEM_PERM.LOCATION & 0xff) as number, 0, 0, 0]); // location only
    c.request([REQ_TYPE.GET_TELEMETRY_DATA, 0xff, 0, 0, 0]); // nothing extra
    await h.advance(300);
    const [a, b] = c.opened().map((r) => decodeLpp(body(r)).map((e) => e.type));
    expect(a).toEqual([LPP.VOLTAGE, LPP.GPS]);
    expect(b).toEqual([LPP.VOLTAGE]);

    const g = await clientWithRole('guest', { telemetry, mcuTemperature: 20 });
    g.c.request([REQ_TYPE.GET_TELEMETRY_DATA, 0x00, 0, 0, 0]);
    await g.h.advance(300);
    expect(decodeLpp(body(g.c.reply())).map((e) => e.type)).toEqual([LPP.VOLTAGE, LPP.TEMPERATURE]); // fw: :247-249
  });
});

describe('GET_ACCESS_LIST', () => {
  it('admin: 6-byte prefix + permissions per non-guest entry, in table order (fw: :262-275); oracle parses it', async () => {
    const { h, c } = await clientWithRole('admin');
    const other = createIdentity(createPrng(55));
    h.rpt.grant(other.publicKey, PERM_ACL.READ_ONLY | 0x40);
    const g = new TestClient(h, 99);
    g.login(''); // a guest entry (permissions 0) is skipped
    await h.advance(300);
    h.sent.length = 0;
    c.request([REQ_TYPE.GET_ACCESS_LIST, 0, 0, 0, 0]);
    c.request([REQ_TYPE.GET_ACCESS_LIST, 1, 0, 0, 0]); // fw: :263-265 reserved bytes must be 0
    await h.advance(300);
    const r = c.opened();
    expect(r).toHaveLength(1);
    const list = body(r[0] as never, 14);
    expect(toHex(list)).toBe(`${toHex(c.publicKey.subarray(0, 6))}03${toHex(other.publicKey.subarray(0, 6))}41`);
    expect(Protocol.parseAclList(Buffer.from(body(r[0] as never)))).toMatchObject([
      { pubKeyPrefixHex: toHex(c.publicKey.subarray(0, 6)), role: 'admin' },
      { pubKeyPrefixHex: toHex(other.publicKey.subarray(0, 6)), role: 'readOnly', permissions: 0x41 },
    ]);
  });

  it('size limits: the loop caps at 25 entries (fw: :267) but createDatagram refuses > 167 bytes (fw: Mesh.cpp:490)', async () => {
    // 1 + 22 entries = 4 + 161 bytes → sent; 1 + 23 entries = 4 + 168 bytes → createDatagram NULL → silence
    for (const [extra, expected] of [
      [22, 23],
      [23, 0],
    ] as const) {
      const { h, c } = await clientWithRole('admin');
      for (let i = 0; i < extra; i++) h.rpt.grant(createIdentity(createPrng(1000 + i)).publicKey, 'read-only');
      c.request([REQ_TYPE.GET_ACCESS_LIST, 0, 0]);
      await h.advance(300);
      const r = c.opened();
      expect(r.length > 0 ? Protocol.parseAclList(Buffer.from(body(r[0] as never))).length : 0).toBe(expected);
    }
  });
});

describe('GET_NEIGHBOURS paging / order / prefix', () => {
  // heardAgo and SNR chosen so every order differs
  async function withNeighbours() {
    const keys = [11, 12, 13, 14, 15].map((s) => createIdentity(createPrng(s)).publicKey);
    const spec = [
      { snr: 5, ago: 30 },
      { snr: -3.25, ago: 10 },
      { snr: 12, ago: 50 },
      { snr: 0.5, ago: 20 },
      { snr: -10, ago: 40 },
    ];
    const r = await clientWithRole('read-only', {
      neighbours: spec.map((s, i) => ({ publicKey: keys[i] as Uint8Array, snr: s.snr, heardAgo: `${s.ago}s` })),
    });
    return { ...r, keys, spec };
  }

  const orders: [number, number[]][] = [
    [0, [1, 3, 0, 4, 2]], // newest → oldest (fw: :312-317)
    [1, [2, 4, 0, 3, 1]], // oldest → newest (fw: :318-323)
    [2, [2, 0, 3, 1, 4]], // strongest → weakest (fw: :324-329)
    [3, [4, 1, 3, 0, 2]], // weakest → strongest (fw: :330-335)
    [9, [0, 1, 2, 3, 4]], // no sort: table order
  ];
  for (const [orderBy, expected] of orders) {
    it(`order_by ${orderBy}`, async () => {
      const { h, c, keys } = await withNeighbours();
      c.request(neighboursReq(255, 0, orderBy, 4));
      await h.advance(300);
      const page = Protocol.parseNeighbours(Buffer.from(body(c.reply())), 4);
      expect(page?.total).toBe(5);
      expect(page?.neighbours.map((n) => n.pubKeyPrefixHex)).toEqual(
        expected.map((i) => toHex((keys[i] as Uint8Array).subarray(0, 4))),
      );
    });
  }

  const pages: [count: number, offset: number, expectReturned: number][] = [
    [2, 0, 2],
    [2, 2, 2],
    [2, 4, 1],
    [2, 5, 0],
    [0, 0, 0],
    [10, 300, 0],
  ];
  for (const [count, offset, n] of pages) {
    it(`count ${count} offset ${offset} → ${n} entries (total still 5)`, async () => {
      const { h, c } = await withNeighbours();
      c.request(neighboursReq(count, offset, 0, 6));
      await h.advance(300);
      const b = body(c.reply());
      expect([b[0], b[1], b[2], b[3]]).toEqual([5, 0, n, 0]);
      expect(Protocol.parseNeighbours(Buffer.from(b), 6)?.neighbours).toHaveLength(n);
    });
  }

  it('golden entry: prefix, u32 secs ago, int8 snr×4 (fw: :355-358)', async () => {
    const { h, c, keys } = await withNeighbours();
    await h.advance(5000);
    c.request(neighboursReq(1, 0, 0, 3));
    await h.advance(300);
    const b = body(c.reply(), 4 + 8);
    // newest = keys[1]: heard 10 s before creation + 5.3 s → 15 s; snr -3.25 → (int8)(-13)
    expect(toHex(b)).toBe(`05000100${toHex((keys[1] as Uint8Array).subarray(0, 3))}0f000000f3`);
  });

  it('prefix length clamps to 32; the 130-byte results buffer limits entries (fw: :294-297, :342-350)', async () => {
    const { h, c, keys } = await withNeighbours();
    c.request(neighboursReq(10, 0, 1, 200));
    await h.advance(300);
    const b = body(c.reply());
    expect([b[0], b[2]]).toEqual([5, 3]); // 3 × 37 = 111 ≤ 130 < 148
    const page = Protocol.parseNeighbours(Buffer.from(b), 32);
    expect(page?.neighbours[0]?.pubKeyPrefixHex).toBe(toHex(keys[2] as Uint8Array));
  });

  it('only request version 0 is answered; an empty table answers total 0', async () => {
    const { h, c } = await withNeighbours();
    c.request(neighboursReq(10, 0, 0, 4, 1));
    await h.advance(300);
    expect(c.opened()).toEqual([]);

    const e = await clientWithRole('admin');
    e.c.request(neighboursReq(10, 0, 0, 4));
    await e.h.advance(300);
    expect([...body(e.c.reply(), 4)]).toEqual([0, 0, 0, 0]);
  });
});

describe('GET_OWNER_INFO', () => {
  it('"<fw version>\\n<name>\\n<owner>" (fw: :372-375); oracle parses it', async () => {
    const { h, c } = await clientWithRole('guest', { owner: 'Ops|ops@example.com' });
    c.request([REQ_TYPE.GET_OWNER_INFO]);
    await h.advance(300);
    const b = body(c.reply());
    expect(new TextDecoder().decode(b).replace(/\0+$/, '')).toBe('v1.18.0\nHilltop\nOps\nops@example.com');
    expect(Protocol.parseOwnerInfo(Buffer.from(b))).toEqual({
      firmwareVersion: 'v1.18.0',
      nodeName: 'Hilltop',
      ownerInfo: 'Ops\nops@example.com',
    });
  });

  it('a node configured with fwLevel < 2 (older build) does not answer', async () => {
    const { h, c } = await clientWithRole('admin', { fwLevel: 1 });
    c.request([REQ_TYPE.GET_OWNER_INFO]);
    await h.advance(300);
    expect(c.opened()).toEqual([]);
  });
});
