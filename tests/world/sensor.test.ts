/**
 * SensorNode end to end over the world (fw: simple_sensor-SensorMesh.cpp): login (ANON_REQ), requests (REQ →
 * RESPONSE), admin CLI text, path learning, node discovery. A minimal `Client` node builds the requests with the
 * src/mesh builders and records what comes back; response bodies are cross-checked with @andyshinn/meshcore-ts.
 */
import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import {
  ADV_TYPE,
  OUT_PATH_UNKNOWN,
  PATH_EXTRA_TYPE_NONE,
  PAYLOAD_TYPE,
  PERM_ACL,
  REQ_TYPE,
  TELEM_PERM,
  TXT_TYPE,
} from '../../src/constants/packet.js';
import { calcTransportCode, hashtagKey } from '../../src/crypto/hash.js';
import { createAnonDatagram, createControlData, createDatagram, createPathReturn } from '../../src/mesh/builders.js';
import type { InboundPacket, PathRecv, PeerMatch } from '../../src/mesh/types.js';
import type { Packet } from '../../src/packet/packet.js';
import { ByteWriter, toHex } from '../../src/util/bytes.js';
import { createWorld } from '../../src/world/createWorld.js';
import { decodeLpp, decodeMinMaxAvg, LPP } from '../../src/world/lpp.js';
import { BaseNode } from '../../src/world/node.js';
import { SENSOR_PERM, SensorNode } from '../../src/world/nodes/sensor.js';
import type { BaseNodeEvents, SensorOptions, WorldPort } from '../../src/world/types.js';
import type { World } from '../../src/world/world.js';
import { makeWorld } from './helpers.js';

interface Peer {
  publicKey: Uint8Array;
  secret: Uint8Array;
}

interface Got {
  via: 'path' | 'datagram' | 'control';
  /** RESPONSE / TXT_MSG for datagrams; the extra type for PATH returns. */
  type: number;
  data: Uint8Array;
  inbound: InboundPacket;
}

type Route = 'flood' | 'direct';

/** A bare client: knows the sensor, sends ANON_REQ / REQ / TXT_MSG / PATH / CONTROL, records replies. */
class Client extends BaseNode<BaseNodeEvents, Peer> {
  readonly got: Got[] = [];
  private readonly peers: Peer[] = [];

  constructor(world: WorldPort, name: string) {
    super(world, 'companion', { name }, { name: (_i, id) => id });
  }

  protected advertType(): number {
    return ADV_TYPE.CHAT;
  }

  know(n: BaseNode): this {
    this.peers.push({ publicKey: n.publicKey, secret: this.sharedSecretWith(n.publicKey) });
    return this;
  }

  private send(pkt: Packet | undefined, route: Route): void {
    if (!pkt) throw new Error('packet did not build');
    if (route === 'flood') this.mesh.sendFlood(pkt);
    else this.mesh.sendZeroHop(pkt);
  }

  login(to: BaseNode, password: string, ts: number, route: Route = 'flood'): void {
    const data = new ByteWriter().u32(ts).utf8(password).finish();
    this.send(createAnonDatagram(this.identity, to.publicKey, this.sharedSecretWith(to.publicKey), data), route);
  }

  req(to: BaseNode, ts: number, reqType: number, payload: Uint8Array = new Uint8Array(4), route: Route = 'direct'): void {
    const data = new ByteWriter().u32(ts).u8(reqType).bytes(payload).finish();
    this.send(
      createDatagram(PAYLOAD_TYPE.REQ, this.identity, to.publicKey, this.sharedSecretWith(to.publicKey), data),
      route,
    );
  }

  txt(to: BaseNode, ts: number, txtType: number, text: string, route: Route = 'direct'): void {
    const data = new ByteWriter()
      .u32(ts)
      .u8(txtType << 2)
      .utf8(text)
      .finish();
    this.send(
      createDatagram(PAYLOAD_TYPE.TXT_MSG, this.identity, to.publicKey, this.sharedSecretWith(to.publicKey), data),
      route,
    );
  }

  /** A zero-hop PATH (empty path) telling `to` to reply direct. */
  pathTo(to: BaseNode): void {
    const secret = this.sharedSecretWith(to.publicKey);
    const empty = new Uint8Array(0);
    this.send(
      createPathReturn(this.identity, to.publicKey, secret, empty, 0, PATH_EXTRA_TYPE_NONE, empty, this.prng),
      'direct',
    );
  }

  control(data: Uint8Array): void {
    this.send(createControlData(data), 'direct');
  }

  protected override searchPeersByHash(hash: number): readonly PeerMatch<Peer>[] {
    return this.peers
      .filter((p) => p.publicKey[0] === hash)
      .map((p) => ({ publicKey: p.publicKey, secret: p.secret, ref: p }));
  }

  protected override onPeerDataRecv(inbound: InboundPacket, type: number, _peer: PeerMatch<Peer>, data: Uint8Array): void {
    this.got.push({ via: 'datagram', type, data, inbound });
  }

  protected override onPeerPathRecv(inbound: InboundPacket, _peer: PeerMatch<Peer>, path: PathRecv): boolean {
    this.got.push({ via: 'path', type: path.extraType, data: path.extra, inbound });
    return false;
  }

  protected override onControlDataRecv(inbound: InboundPacket): void {
    this.got.push({ via: 'control', type: inbound.packet.payload[0] ?? 0, data: inbound.packet.payload, inbound });
  }
}

const L = { snr: 6.25, rssi: -70 } as const;
const T0 = 1_750_000_000;

function setup(opts: SensorOptions = {}, world: World = makeWorld({ seed: 9 })) {
  const w = world;
  const client = new Client(w, 'Alice');
  const sensor = new SensorNode(w, { name: 'Temp', ...opts });
  client.know(sensor);
  w.link(client, sensor, L);
  return { w, client, sensor };
}

const u32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at, true);

describe('SensorNode.telemetry (fw: simple_sensor-SensorMesh.cpp:151-159)', () => {
  it('voltage on channel 1, readings, MCU temperature', () => {
    const { sensor } = setup({ battMv: 3987, mcuTemperature: 31.5 });
    expect(sensor.kind).toBe('sensor');
    expect(toHex(sensor.telemetry())).toBe('0174018e' + '0167013b'); // 398 (float32 3.987*100 = 398.7), 315
    sensor.mcuTemperature = undefined;
    sensor.readings = [
      { channel: 2, type: 'TEMPERATURE', value: 21.5 },
      { channel: 2, type: 'RELATIVE_HUMIDITY', value: 40 },
      { channel: 3, type: 'GPS', value: { lat: 1, lon: 2, alt: 3 } },
    ];
    const all = decodeLpp(sensor.telemetry());
    expect(all.map((e) => [e.channel, e.typeName, e.value])).toEqual([
      [1, 'VOLTAGE', 3.98],
      [2, 'TEMPERATURE', 21.5],
      [2, 'RELATIVE_HUMIDITY', 40],
      [3, 'GPS', { lat: 1, lon: 2, alt: 3 }],
    ]);
    // EnvironmentSensorManager rules: environment readings need TELEM_PERM_ENVIRONMENT, GPS TELEM_PERM_LOCATION.
    expect(decodeLpp(sensor.telemetry(TELEM_PERM.BASE)).map((e) => e.typeName)).toEqual(['VOLTAGE']);
    expect(decodeLpp(sensor.telemetry(TELEM_PERM.LOCATION)).map((e) => e.typeName)).toEqual(['VOLTAGE', 'GPS']);
  });

  it('a function source sees the permission mask and the clock; a Uint8Array replaces the buffer', async () => {
    const world = makeWorld({ seed: 9 });
    const t0 = world.clock.now();
    // 20 °C + 1 °C per elapsed minute; a restricted mask reads 100 °C hotter
    const { w, sensor } = setup(
      {
        telemetry: (mask, ctx) => [
          { channel: 2, type: 'TEMPERATURE', value: 20 + (ctx.now - t0) / 60_000 + (mask === 0xff ? 0 : 100) },
        ],
      },
      world,
    );
    expect(decodeLpp(sensor.telemetry())[1]?.value).toBe(20);
    await w.advance('3m');
    expect(decodeLpp(sensor.telemetry())[1]?.value).toBe(23);
    expect(decodeLpp(sensor.telemetry(0x7f))[1]?.value).toBe(123);
    sensor.readings = () => Uint8Array.of(5, LPP.SWITCH, 1);
    expect(toHex(sensor.telemetry())).toBe('058e01');
  });

  it('fw-1.17 profile: no MCU temperature (profile mcuTemperatureTelemetry false)', () => {
    const { sensor } = setup({ mcuTemperature: 30 }, createWorld({ seed: 3, profile: 'fw-1.17' }));
    expect(decodeLpp(sensor.telemetry()).map((e) => e.typeName)).toEqual(['VOLTAGE']);
  });
});

describe('SensorNode login (fw: simple_sensor-SensorMesh.cpp:367-414, :538-565)', () => {
  it('admin password over flood → PATH return carrying the 13-byte RESPONSE; ACL entry with alert bits + admin', async () => {
    const { w, client, sensor } = setup();
    const events: unknown[] = [];
    let rtcAtLogin = 0;
    sensor.on('login', (e) => {
      events.push(e);
      rtcAtLogin = sensor.rtc.now();
    });
    client.login(sensor, 'password', T0, 'flood');
    await w.advance('2s');
    expect(client.got).toHaveLength(1);
    const g = client.got[0] as Got;
    expect([g.via, g.type]).toEqual(['path', PAYLOAD_TYPE.RESPONSE]);
    const reply = g.data.subarray(0, 13);
    expect(u32(reply, 0)).toBe(rtcAtLogin); // getCurrentTimeUnique (fw: :404)
    expect([...reply.subarray(4, 8)]).toEqual([0, 0, 1, 0xc3]); // LOGIN_OK, 0, isAdmin, perms
    expect(reply[12]).toBe(1); // FIRMWARE_VER_LEVEL (fw: :51)
    // flood login: PATH return flooded unscoped (no default region)
    const sent = w.onAir.filter((e) => e.from === sensor.id).map((e) => `${e.payloadType}:${e.routeType}`);
    expect(sent).toEqual(['PATH:FLOOD']);
    expect(sensor.clients).toHaveLength(1);
    expect(sensor.clients[0]?.permissions).toBe(SENSOR_PERM.RECV_ALERTS_HI | SENSOR_PERM.RECV_ALERTS_LO | PERM_ACL.ADMIN);
    expect(sensor.clients[0]?.lastTimestamp).toBe(T0);
    expect(sensor.clients[0]?.outPathLen).toBe(OUT_PATH_UNKNOWN);
    expect(events).toEqual([
      { publicKey: client.publicKey, password: 'password', isFlood: true, success: true, permissions: 0xc3 },
    ]);
    // meshcore-ts reads the same body as a successful admin login (tag stripped = bytes after the timestamp)
    const frame = Buffer.concat([
      Buffer.from([0x85, 0]),
      Buffer.from(client.publicKey.subarray(0, 6)),
      Buffer.from(reply.subarray(6)),
    ]);
    expect(Protocol.parseLoginSuccess(frame)).toBeTruthy();
  });

  it('direct login → RESPONSE datagram, still flooded (sendFloodReply, fw: :560-563)', async () => {
    const { w, client, sensor } = setup();
    client.login(sensor, 'password', T0, 'direct');
    await w.advance('2s');
    expect(client.got.map((g) => [g.via, g.type])).toEqual([['datagram', PAYLOAD_TYPE.RESPONSE]]);
    expect(w.onAir.filter((e) => e.from === sensor.id).map((e) => `${e.payloadType}:${e.routeType}`)).toEqual([
      'RESPONSE:FLOOD',
    ]);
  });

  it('wrong password, blank password from a stranger, replay → silence', async () => {
    const { w, client, sensor } = setup({ password: 'hunter2' });
    const results: boolean[] = [];
    sensor.on('login', (e) => results.push(e.success));
    client.login(sensor, 'password', T0);
    client.login(sensor, '', T0 + 1);
    await w.advance('2s');
    client.login(sensor, 'hunter2', T0 + 5);
    await w.advance('2s');
    client.login(sensor, 'hunter2', T0 + 4); // older timestamp = replay (fw: :386-389)
    await w.advance('2s');
    expect(results).toEqual([false, false, true, false]);
    expect(client.got).toHaveLength(1);
  });

  it('blank password: ACL member logs in with its stored permissions (no admin upgrade)', async () => {
    const w = makeWorld({ seed: 4 });
    const client = new Client(w, 'Bob');
    const sensor = new SensorNode(w, { acl: [{ node: client, role: 'read-only' }] });
    client.know(sensor);
    w.link(client, sensor, L);
    client.login(sensor, '', T0, 'direct');
    await w.advance('2s');
    const reply = client.got[0]?.data ?? new Uint8Array();
    expect([...reply.subarray(4, 8)]).toEqual([0, 0, 0, PERM_ACL.READ_ONLY]);
    expect(sensor.clients[0]?.lastTimestamp).toBe(0); // blank path does not touch the timestamps (fw: :369-376)
  });
});

/** Log in as admin, then clear the received list. */
async function loggedIn(opts: SensorOptions = {}) {
  const s = setup(opts);
  s.client.login(s.sensor, opts.password ?? 'password', T0);
  await s.w.advance('2s');
  s.client.got.length = 0;
  return s;
}

describe('SensorNode requests (fw: simple_sensor-SensorMesh.cpp:143-253, :604-641)', () => {
  it('GET_TELEMETRY_DATA: tag + LPP; payload[0] is the inverse permission mask', async () => {
    const { w, client, sensor } = await loggedIn({
      battMv: 4100,
      mcuTemperature: 25,
      telemetry: [{ channel: 2, type: 'RELATIVE_HUMIDITY', value: 55.5 }],
    });
    const seen: unknown[] = [];
    sensor.on('request', (e) => seen.push([e.reqType, e.replied]));
    client.req(sensor, T0 + 10, REQ_TYPE.GET_TELEMETRY_DATA, Uint8Array.of(0, 0, 0, 0));
    client.req(sensor, T0 + 11, REQ_TYPE.GET_TELEMETRY_DATA, Uint8Array.of(TELEM_PERM.ENVIRONMENT, 0, 0, 0));
    await w.advance('2s');
    expect(client.got.map((g) => [g.via, g.type])).toEqual([
      ['datagram', PAYLOAD_TYPE.RESPONSE],
      ['datagram', PAYLOAD_TYPE.RESPONSE],
    ]);
    const [a, b] = client.got.map((g) => g.data) as [Uint8Array, Uint8Array];
    expect(u32(a, 0)).toBe(T0 + 10);
    expect(toHex(a.subarray(4, 4 + 11))).toBe('0174019a' + '02686f' + '016700fa');
    expect(Protocol.parseTelemetryLpp(Buffer.from(a.subarray(4))).map((f) => f.value)).toEqual([4.1, 55.5, 25]);
    expect(u32(b, 0)).toBe(T0 + 11);
    expect(decodeLpp(b.subarray(4)).map((e) => e.typeName)).toEqual(['VOLTAGE', 'TEMPERATURE']);
    expect(seen).toEqual([
      [REQ_TYPE.GET_TELEMETRY_DATA, true],
      [REQ_TYPE.GET_TELEMETRY_DATA, true],
    ]);
    expect(sensor.clients[0]?.lastTimestamp).toBe(T0 + 11);
  });

  it('flood request → PATH return carrying the RESPONSE', async () => {
    const { w, client, sensor } = await loggedIn();
    client.req(sensor, T0 + 10, REQ_TYPE.GET_TELEMETRY_DATA, new Uint8Array(4), 'flood');
    await w.advance('2s');
    expect(client.got.map((g) => [g.via, g.type])).toEqual([['path', PAYLOAD_TYPE.RESPONSE]]);
  });

  it('replays, GET_STATUS / KEEP_ALIVE / unknown types → no reply', async () => {
    const { w, client, sensor } = await loggedIn();
    const seen: unknown[] = [];
    sensor.on('request', (e) => seen.push([e.reqType, e.replied]));
    client.req(sensor, T0, REQ_TYPE.GET_TELEMETRY_DATA); // == login timestamp → replay
    client.req(sensor, T0 + 1, REQ_TYPE.GET_STATUS);
    client.req(sensor, T0 + 2, REQ_TYPE.KEEP_ALIVE);
    client.req(sensor, T0 + 3, REQ_TYPE.GET_NEIGHBOURS);
    await w.advance('2s');
    expect(client.got).toEqual([]);
    expect(seen).toEqual([
      [REQ_TYPE.GET_TELEMETRY_DATA, false],
      [REQ_TYPE.GET_STATUS, false],
      [REQ_TYPE.KEEP_ALIVE, false],
      [REQ_TYPE.GET_NEIGHBOURS, false],
    ]);
  });

  it('GET_AVG_MIN_MAX: tag, RTC, LPPData-encoded entries from the series source', async () => {
    const calls: number[][] = [];
    const { w, client, sensor } = await loggedIn({
      series: (start, end, ctx) => {
        calls.push([start, end, ctx.rtc]);
        return [
          { channel: 1, type: LPP.VOLTAGE, min: 3.5, max: 4.25, avg: 3.9 },
          { channel: 2, type: LPP.TEMPERATURE, min: -2.5, max: 20, avg: 9.5 },
        ];
      },
    });
    const req = new ByteWriter().u32(3600).u32(0).u8(0).u8(0).finish();
    client.req(sensor, T0 + 10, REQ_TYPE.GET_AVG_MIN_MAX, req);
    client.req(sensor, T0 + 11, REQ_TYPE.GET_AVG_MIN_MAX, new ByteWriter().u32(3600).u32(0).u8(1).u8(0).finish());
    await w.advance('2s');
    expect(calls.map((c) => c.slice(0, 2))).toEqual([[3600, 0]]);
    const rtc = calls[0]?.[2];
    const [a, b] = client.got.map((g) => g.data) as [Uint8Array, Uint8Array];
    expect(u32(a, 0)).toBe(T0 + 10);
    const body = a.subarray(4, 8 + 16);
    const parsed = Protocol.parseAvgMinMax(Buffer.from(body));
    expect(parsed?.nowUnix).toBe(rtc); // fw: :182-183
    expect(parsed?.series.map((s) => [s.channel, s.lppType, s.min, s.max, s.avg])).toEqual([
      [1, LPP.VOLTAGE, 3.5, 4.25, 3.9],
      [2, LPP.TEMPERATURE, -2.5, 20, 9.5],
    ]);
    expect(decodeMinMaxAvg(body.subarray(4))).toHaveLength(2);
    // reserved bytes non-zero → no entries, still tag + RTC (fw: :174-178)
    expect(decodeMinMaxAvg(b.subarray(8)).filter((e) => e.channel !== 0)).toEqual([]);
  });

  it('GET_AVG_MIN_MAX / GET_ACCESS_LIST permissions: guest gets nothing, read-only gets series only', async () => {
    const w = makeWorld({ seed: 11 });
    const guest = new Client(w, 'Guest');
    const ro = new Client(w, 'Reader');
    const sensor = new SensorNode(w, {
      acl: [
        { node: guest, role: 'guest' },
        { node: ro, role: 'read-only' },
      ],
      series: () => [{ channel: 1, type: LPP.VOLTAGE, min: 4, max: 4, avg: 4 }],
    });
    for (const c of [guest, ro]) {
      c.know(sensor);
      w.link(c, sensor, L);
    }
    const series = new Uint8Array(10);
    guest.req(sensor, T0, REQ_TYPE.GET_AVG_MIN_MAX, series);
    guest.req(sensor, T0 + 1, REQ_TYPE.GET_TELEMETRY_DATA); // allowed for all
    ro.req(sensor, T0, REQ_TYPE.GET_AVG_MIN_MAX, series);
    ro.req(sensor, T0 + 1, REQ_TYPE.GET_ACCESS_LIST);
    await w.advance('2s');
    expect(guest.got.map((g) => decodeLpp(g.data.subarray(4))[0]?.typeName)).toEqual(['VOLTAGE']);
    expect(ro.got).toHaveLength(1);
    expect(u32(ro.got[0]?.data ?? new Uint8Array(4), 0)).toBe(T0);
  });

  it('GET_ACCESS_LIST (admin): 6-byte key prefix + permissions per entry with permissions != 0', async () => {
    const other = new Uint8Array(32).fill(0xab);
    const { w, client, sensor } = await loggedIn({ acl: [{ publicKey: other, role: 'read-write' }] });
    sensor.acl.putClient(new Uint8Array(32).fill(0xcd), 0); // a guest entry: skipped (fw: :206)
    client.req(sensor, T0 + 10, REQ_TYPE.GET_ACCESS_LIST, Uint8Array.of(0, 0));
    client.req(sensor, T0 + 11, REQ_TYPE.GET_ACCESS_LIST, Uint8Array.of(1, 0)); // reserved → no reply
    await w.advance('2s');
    expect(client.got).toHaveLength(1);
    const body = (client.got[0] as Got).data.subarray(4);
    expect(toHex(body.subarray(0, 14))).toBe(`abababababab02${toHex(client.publicKey.subarray(0, 6))}c3`);
    expect(Protocol.parseAclList(Buffer.from(body)).map((e) => [e.role, e.permissions])).toEqual([
      ['readWrite', 2],
      ['admin', 0xc3],
    ]);
  });

  it('SUBSCRIBE without a region → expiry 0; with a default region → stored, reply names it, reply scoped', async () => {
    const sub = new ByteWriter()
      .u32(0xdeadbeef)
      .u16(600)
      .u8(0)
      .u8(4)
      .bytes(Uint8Array.of(2, LPP.TEMPERATURE, 0, 5))
      .finish();
    {
      const { w, client, sensor } = await loggedIn();
      client.req(sensor, T0 + 10, REQ_TYPE.SUBSCRIBE, sub);
      await w.advance('2s');
      const err = (client.got[0] as Got).data;
      expect(u32(err, 0)).toBe(T0 + 10);
      expect(toHex(err.subarray(4, 8))).toBe('00000000'); // fw: :237-238
      expect(sensor.clients[0]?.sensor?.pushTag).toBe(0xdeadbeef); // stored before the region check (fw: :214)
      expect(sensor.clients[0]?.sensor?.expiryTimestamp).toBe(0);
    }
    const { w, client, sensor } = await loggedIn({ defaultRegion: 'metro' });
    let rtcAtReq = 0;
    sensor.on('request', () => {
      rtcAtReq = sensor.rtc.now();
    });
    client.req(sensor, T0 + 10, REQ_TYPE.SUBSCRIBE, sub);
    await w.advance('2s');
    const reply = (client.got[0] as Got).data;
    expect(u32(reply, 0)).toBe(T0 + 10);
    expect(toHex(reply.subarray(4, 8))).toBe('58020000'); // 600 LE, reserved
    expect(new TextDecoder().decode(reply.subarray(8, 13))).toBe('metro');
    const s = sensor.clients[0]?.sensor;
    expect(s?.scopeRegionId).toBe(1);
    expect(s?.expiryTimestamp).toBe(rtcAtReq + 600); // fw: :228
    expect(toHex(s?.minDeltas ?? new Uint8Array())).toBe(`02${LPP.TEMPERATURE.toString(16)}0005`);
    // direct request with no known scope → default scope: TRANSPORT_FLOOD with the region's transport code
    const out = w.onAir.filter((e) => e.from === sensor.id).at(-1);
    expect(out?.routeType).toBe('TRANSPORT_FLOOD');
    const pkt = out?.packet as Packet;
    expect(pkt.transportCodes).toEqual([calcTransportCode(hashtagKey('#metro'), pkt.payloadType, pkt.payload), 0]);

    client.req(sensor, T0 + 11, REQ_TYPE.UNSUBSCRIBE);
    await w.advance('2s');
    const un = (client.got[1] as Got).data;
    expect(toHex(un.subarray(4, 12))).toBe('0000000000000000');
    expect(sensor.clients[0]?.sensor).toMatchObject({ expiryTimestamp: 0, pushTag: 0, scopeRegionId: 0 });
  });

  it('fw-1.17 profile: SUBSCRIBE is not handled', async () => {
    const { w, client, sensor } = setup({}, createWorld({ seed: 2, profile: 'fw-1.17' }));
    client.login(sensor, 'password', T0);
    await w.advance('2s');
    client.req(sensor, T0 + 1, REQ_TYPE.SUBSCRIBE, new Uint8Array(12));
    await w.advance('2s');
    expect(client.got).toHaveLength(1); // the login only
  });

  it('a PATH from the client sets the out-path; replies then go direct (fw: :745-768, :632-633)', async () => {
    const { w, client, sensor } = await loggedIn();
    client.pathTo(sensor);
    await w.advance('1s');
    expect(sensor.clients[0]?.outPathLen).toBe(0);
    client.req(sensor, T0 + 10, REQ_TYPE.GET_TELEMETRY_DATA);
    await w.advance('2s');
    expect(w.onAir.filter((e) => e.from === sensor.id).at(-1)?.routeType).toBe('DIRECT');
    expect(client.got.at(-1)?.type).toBe(PAYLOAD_TYPE.RESPONSE);
  });
});

describe('SensorNode CLI text (fw: simple_sensor-SensorMesh.cpp:642-700, :416-521)', () => {
  it('admin CLI_DATA → TXT_MSG CLI_DATA reply after 1 s; "XX|" prefix reflected; not-implemented warning', async () => {
    const { w, client, sensor } = await loggedIn();
    const cli: unknown[] = [];
    sensor.on('cli', (e) => cli.push([e.command, e.reply, e.senderTimestamp]));
    client.txt(sensor, T0 + 10, TXT_TYPE.CLI_DATA, 'ver');
    await w.advance('1.2s'); // +300 hop, +1000 delay
    expect(client.got).toEqual([]);
    await w.advance('1s');
    client.txt(sensor, T0 + 11, TXT_TYPE.CLI_COMMAND, '01|get name');
    await w.advance('3s');
    const texts = client.got.map((g) => {
      expect(g.type).toBe(PAYLOAD_TYPE.TXT_MSG);
      expect(g.data[4]).toBe(TXT_TYPE.CLI_DATA << 2);
      return new TextDecoder().decode(g.data.subarray(5)).replace(/\0+$/, '');
    });
    expect(texts).toEqual(['mock: not implemented: ver', '01|mock: not implemented: get name']);
    expect(cli).toEqual([
      ['ver', 'mock: not implemented: ver', T0 + 10],
      ['get name', '01|mock: not implemented: get name', T0 + 11],
    ]);
    expect(w.warnings.filter((x) => x.source === sensor.id)).toHaveLength(2);
  });

  it('cliHandler answers; PLAIN text and non-admins get nothing', async () => {
    const { w, client, sensor } = await loggedIn();
    sensor.cliHandler = (cmd) => (cmd === 'clock' ? '12:00' : undefined);
    expect(sensor.cli('clock')).toBe('12:00');
    client.txt(sensor, T0 + 10, TXT_TYPE.CLI_DATA, 'clock');
    client.txt(sensor, T0 + 11, TXT_TYPE.PLAIN, 'hello'); // handleIncomingMsg → false: no ACK (fw: :703-710)
    await w.advance('3s');
    expect(client.got.map((g) => new TextDecoder().decode(g.data.subarray(5)).replace(/\0+$/, ''))).toEqual(['12:00']);
    expect(w.onAir.filter((e) => e.from === sensor.id && e.payloadType === 'ACK')).toEqual([]);
    const c = sensor.clients[0];
    if (c) c.permissions = PERM_ACL.READ_WRITE;
    client.txt(sensor, T0 + 12, TXT_TYPE.CLI_DATA, 'clock');
    await w.advance('3s');
    expect(client.got).toHaveLength(1);
  });

  it('replay guard: sender_timestamp must exceed last_timestamp — equal or older is dropped (fw: :647)', async () => {
    const { w, client, sensor } = await loggedIn();
    const runs: string[] = [];
    sensor.cliHandler = (cmd) => {
      runs.push(cmd);
      return 'ok';
    };
    client.txt(sensor, T0 + 10, TXT_TYPE.CLI_DATA, 'a');
    await w.advance('3s');
    expect(client.got).toHaveLength(1);
    // different text so the packet hash differs (not deduped by the router, fw: Mesh.cpp:141)
    client.txt(sensor, T0 + 10, TXT_TYPE.CLI_DATA, 'b'); // equal: no retry notion on the sensor
    client.txt(sensor, T0 + 9, TXT_TYPE.CLI_DATA, 'c');
    client.txt(sensor, T0, TXT_TYPE.CLI_DATA, 'd'); // the login timestamp itself
    await w.advance('3s');
    expect(client.got).toHaveLength(1);
    expect(runs).toEqual(['a']);
    expect(sensor.clients[0]?.lastTimestamp).toBe(T0 + 10);
  });
});

describe('SensorNode node discovery (fw: simple_sensor-SensorMesh.cpp:715-743)', () => {
  it('answers a sensor-filtered NODE_DISCOVER_REQ zero-hop with SNR, tag and key', async () => {
    const { w, client, sensor } = setup();
    client.control(
      new ByteWriter()
        .u8(0x80)
        .u8(1 << ADV_TYPE.SENSOR)
        .u32(0x01020304)
        .finish(),
    );
    client.control(
      new ByteWriter()
        .u8(0x81)
        .u8(1 << ADV_TYPE.SENSOR)
        .u32(7)
        .finish(),
    ); // prefix only
    client.control(
      new ByteWriter()
        .u8(0x80)
        .u8(1 << ADV_TYPE.REPEATER)
        .u32(9)
        .finish(),
    ); // not for sensors
    await w.advance('2s');
    expect(client.got.map((g) => toHex(g.data))).toEqual([
      `9419${'04030201'}${toHex(sensor.publicKey)}`,
      `9419${'07000000'}${toHex(sensor.publicKey.subarray(0, 8))}`,
    ]);
    expect(w.onAir.filter((e) => e.from === sensor.id).map((e) => e.routeType)).toEqual(['DIRECT', 'DIRECT']);
  });
});

describe('SensorNode self advert scope (fw: simple_sensor-SensorMesh.cpp:941-952)', () => {
  it('a flood advert is scoped with the default region (sendFloodScoped(default_scope, …), fw: :945, :909-918)', () => {
    const { sensor } = setup({ defaultRegion: 'metro' });
    const e = sensor.advert();
    expect(e?.routeType).toBe('TRANSPORT_FLOOD');
    const pkt = e?.packet as Packet;
    expect(pkt.payloadType).toBe(PAYLOAD_TYPE.ADVERT);
    expect(pkt.transportCodes).toEqual([calcTransportCode(hashtagKey('#metro'), pkt.payloadType, pkt.payload), 0]);
    expect(sensor.advert({ flood: false })?.routeType).toBe('DIRECT'); // fw: :947 sendZeroHop
  });

  it('no default region: un-scoped flood (null default_scope, fw: :910)', () => {
    const { sensor } = setup();
    expect(sensor.advert()?.routeType).toBe('FLOOD');
  });
});
