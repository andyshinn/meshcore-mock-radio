/**
 * SensorNode fw-1.19 switches (`SensorProfile`, src/profiles/types.ts), each against the fw-1.18 behaviour (and fw-1.17
 * where it differs): shared-password logins, the keep-admins ACL, telemetry permissions by role, subscriptions with GPS
 * movement deltas and the telemetry push loop, the TXT_MSG text guards, the CLI reply buffer and the `io` command.
 * Firmware: docs/firmware/v1.19.0/simple_sensor-SensorMesh.cpp (`fw-1.19: :<line>`) vs the v1.18.0 copy (`fw: :<line>`).
 */
import { describe, expect, it } from 'vitest';
import type { VirtualClock } from '../../src/clock/virtual.js';
import { PAYLOAD_TYPE, PERM_ACL, REQ_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import { calcTransportCode, hashtagKey } from '../../src/crypto/hash.js';
import type { Packet } from '../../src/packet/packet.js';
import { FW_1_17_PROFILE, FW_1_18_PROFILE, FW_1_19_PROFILE } from '../../src/profiles/index.js';
import type { RadioProfile } from '../../src/profiles/types.js';
import { ByteWriter, toHex } from '../../src/util/bytes.js';
import { decodeLpp, LPP, LppBuilder } from '../../src/world/lpp.js';
import { copyTelemWithoutGps, SENSOR_PERM, SensorNode } from '../../src/world/nodes/sensor.js';
import { calcGreatArcMeters } from '../../src/world/repeater/telemetry.js';
import { ERR_EVENT_DIAG1 } from '../../src/world/repeater/text.js';
import type { SensorOptions } from '../../src/world/types.js';
import { makeWorld } from './helpers.js';
import { Client, type Got } from './sensorClient.js';

const L = { snr: 6.25, rssi: -70 } as const;
const T0 = 1_750_000_000;
const ALERTS = SENSOR_PERM.RECV_ALERTS_HI | SENSOR_PERM.RECV_ALERTS_LO;
const u32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at, true);
const text = (g: Got | undefined) => new TextDecoder().decode(g?.data.subarray(5)).replace(/\0+$/, '');

function setup(profile: RadioProfile, opts: SensorOptions = {}, seed = 9) {
  const w = makeWorld({ seed, profile });
  const client = new Client(w, 'Alice');
  const sensor = new SensorNode(w, { name: 'Temp', ...opts });
  client.know(sensor);
  w.link(client, sensor, L);
  return { w, client, sensor };
}

/** Login reply bytes 4..8: LOGIN_OK, 0, isAdmin, permissions (fw-1.19: :490-493). */
function loginBytes(g: Got | undefined): number[] {
  return [...(g?.data.subarray(4, 8) ?? [])];
}

describe('sharedPasswordLogins (fw-1.19: simple_sensor-SensorMesh.cpp:446-482 vs fw: :377-397)', () => {
  it('fw-1.19: ro.password → READ_ONLY, guest.password → GUEST, both shared entries without alert bits', async () => {
    const { w, client, sensor } = setup(FW_1_19_PROFILE, { roPassword: 'reader', guestPassword: 'visitor' });
    const guest = new Client(w, 'Bob');
    guest.know(sensor);
    w.link(guest, sensor, L);
    client.login(sensor, 'reader', T0, 'direct');
    guest.login(sensor, 'visitor', T0, 'direct');
    await w.advance('2s');
    expect(loginBytes(client.got[0])).toEqual([0, 0, 0, PERM_ACL.READ_ONLY]); // fw-1.19: :450, :461
    expect(loginBytes(guest.got[0])).toEqual([0, 0, 0, PERM_ACL.GUEST]); // fw-1.19: :452
    expect(sensor.clients.map((c) => [c.permissions, c.sharedLogin])).toEqual([
      [PERM_ACL.READ_ONLY, true],
      [PERM_ACL.GUEST, true],
    ]);
  });

  it('fw-1.19: a blank ro / guest password is disabled (fw-1.19: :449, :451)', async () => {
    const { w, client, sensor } = setup(FW_1_19_PROFILE);
    const results: boolean[] = [];
    sensor.on('login', (e) => results.push(e.success));
    client.login(sensor, 'nope', T0);
    await w.advance('2s');
    expect(results).toEqual([false]);
    expect(sensor.clients).toEqual([]);
  });

  it('fw-1.18 / fw-1.17: only the admin password logs in', async () => {
    for (const profile of [FW_1_18_PROFILE, FW_1_17_PROFILE]) {
      const { w, client, sensor } = setup(profile, { roPassword: 'reader', guestPassword: 'visitor' });
      client.login(sensor, 'reader', T0);
      client.login(sensor, 'visitor', T0 + 1);
      await w.advance('2s');
      expect(client.got).toEqual([]);
      expect(sensor.clients).toEqual([]);
    }
  });

  it('fw-1.19: a shared password never changes a saved entry — an admin with the guest password stays admin', async () => {
    const w = makeWorld({ seed: 3, profile: FW_1_19_PROFILE });
    const client = new Client(w, 'Alice');
    const sensor = new SensorNode(w, { guestPassword: 'visitor', acl: [{ node: client, role: 'admin' }] });
    client.know(sensor);
    w.link(client, sensor, L);
    client.login(sensor, 'visitor', T0, 'direct');
    await w.advance('2s');
    expect(loginBytes(client.got[0])).toEqual([0, 0, 1, PERM_ACL.ADMIN]); // fw-1.19: :470, :476
    expect(sensor.clients[0]).toMatchObject({ permissions: PERM_ACL.ADMIN, sharedLogin: false, lastTimestamp: T0 });
  });

  it('admin login on an unsaved entry: fw-1.19 adds the alert defaults and clears shared_login; fw-1.18 only ADMIN', async () => {
    // fw-1.19: guest login, then the admin password: the shared entry becomes a saved admin with alerts (:471-474)
    {
      const { w, client, sensor } = setup(FW_1_19_PROFILE, { guestPassword: 'visitor' });
      client.login(sensor, 'visitor', T0, 'direct');
      client.login(sensor, 'password', T0 + 1, 'direct');
      await w.advance('2s');
      expect(client.got.map(loginBytes)).toEqual([
        [0, 0, 0, PERM_ACL.GUEST],
        [0, 0, 1, ALERTS | PERM_ACL.ADMIN],
      ]);
      expect(sensor.clients[0]?.sharedLogin).toBe(false);
    }
    // an entry with permissions 0 (unsaved) put by hand
    for (const [profile, perms] of [
      [FW_1_19_PROFILE, ALERTS | PERM_ACL.ADMIN],
      [FW_1_18_PROFILE, PERM_ACL.ADMIN], // fw: :385 existing entry returned unchanged, :394 |= ADMIN
    ] as const) {
      const { w, client, sensor } = setup(profile);
      sensor.acl.putClient(client.publicKey, 0);
      client.login(sensor, 'password', T0, 'direct');
      await w.advance('2s');
      expect(sensor.clients[0]?.permissions).toBe(perms);
    }
  });

  it('a saved read-only entry logging in as admin keeps its bits and gains ADMIN (both releases)', async () => {
    for (const profile of [FW_1_19_PROFILE, FW_1_18_PROFILE]) {
      const w = makeWorld({ seed: 4, profile });
      const client = new Client(w, 'Alice');
      const sensor = new SensorNode(w, { acl: [{ node: client, permissions: SENSOR_PERM.RECV_ALERTS_LO | 1 }] });
      client.know(sensor);
      w.link(client, sensor, L);
      client.login(sensor, 'password', T0, 'direct');
      await w.advance('2s');
      expect(sensor.clients[0]?.permissions).toBe(SENSOR_PERM.RECV_ALERTS_LO | PERM_ACL.ADMIN); // fw-1.19: :470-473
    }
  });

  it('fw-1.19: a re-login with another shared password changes an unsaved entry (guest → read-only)', async () => {
    const { w, client, sensor } = setup(FW_1_19_PROFILE, { roPassword: 'reader', guestPassword: 'visitor' });
    client.login(sensor, 'visitor', T0, 'direct');
    client.login(sensor, 'reader', T0 + 1, 'direct');
    await w.advance('2s');
    expect(client.got.map(loginBytes)).toEqual([
      [0, 0, 0, PERM_ACL.GUEST],
      [0, 0, 0, PERM_ACL.READ_ONLY],
    ]);
  });

  it('last_activity: fw-1.19 updates it on a blank-password login too (fw-1.19: :482); fw-1.18 does not', async () => {
    for (const [profile, updated] of [
      [FW_1_19_PROFILE, true],
      [FW_1_18_PROFILE, false],
    ] as const) {
      const w = makeWorld({ seed: 5, profile });
      const client = new Client(w, 'Alice');
      const sensor = new SensorNode(w, { acl: [{ node: client, role: 'read-only' }] });
      client.know(sensor);
      w.link(client, sensor, L);
      await w.advance('10s');
      let rtcAtLogin = 0;
      sensor.on('login', () => {
        rtcAtLogin = sensor.rtc.now();
      });
      client.login(sensor, '', T0, 'direct');
      await w.advance('2s');
      expect(client.got).toHaveLength(1);
      expect(sensor.clients[0]?.lastActivity).toBe(updated ? rtcAtLogin : 0);
    }
  });
});

describe('aclKeepsAdmins (fw-1.19: helpers-ClientACL.cpp:118-119, simple_sensor-SensorMesh.cpp:462)', () => {
  const other = new Uint8Array(32).fill(0xab);

  it('fw-1.19: a full table of admins → putClient NULL → no login reply; fw-1.18 overwrites the last slot', async () => {
    for (const [profile, replies] of [
      [FW_1_19_PROFILE, 0],
      [FW_1_18_PROFILE, 1],
    ] as const) {
      const { w, client, sensor } = setup(profile, { maxClients: 1, acl: [{ publicKey: other, role: 'admin' }] });
      client.login(sensor, 'password', T0, 'direct');
      await w.advance('2s');
      expect(client.got).toHaveLength(replies);
      expect(toHex(sensor.clients[0]?.publicKey ?? new Uint8Array())).toBe(replies ? toHex(client.publicKey) : toHex(other));
    }
  });

  it('fw-1.19: a shared-password login never evicts a saved entry; the admin password still does', async () => {
    const { w, client, sensor } = setup(FW_1_19_PROFILE, {
      maxClients: 1,
      roPassword: 'reader',
      acl: [{ publicKey: other, role: 'read-only' }],
    });
    client.login(sensor, 'reader', T0, 'direct');
    await w.advance('2s');
    expect(client.got).toEqual([]); // fw-1.19: helpers-ClientACL.cpp:118 shared_login ? NULL
    client.login(sensor, 'password', T0 + 1, 'direct');
    await w.advance('2s');
    expect(client.got).toHaveLength(1); // the least-active non-admin is evicted
    expect(toHex(sensor.clients[0]?.publicKey ?? new Uint8Array())).toBe(toHex(client.publicKey));
  });
});

describe('telemetryPermsByRole (fw-1.19: simple_sensor-SensorMesh.cpp:216-221 vs fw: :149-154)', () => {
  const telemetry = [
    { channel: 2, type: 'TEMPERATURE' as const, value: 21.5 },
    { channel: 3, type: 'GPS' as const, value: { lat: 30, lon: -97, alt: 150 } },
  ];

  async function read(profile: RadioProfile, password: string, acl: SensorOptions['acl'] = []) {
    const w = makeWorld({ seed: 6, profile });
    const client = new Client(w, 'Alice');
    const sensor = new SensorNode(w, {
      telemetry,
      roPassword: 'reader',
      guestPassword: 'visitor',
      acl: acl.length ? [{ node: client, ...acl[0] }] : [],
    });
    client.know(sensor);
    w.link(client, sensor, L);
    client.login(sensor, password, T0, 'direct');
    await w.advance('2s');
    client.req(sensor, T0 + 1, REQ_TYPE.GET_TELEMETRY_DATA, Uint8Array.of(0, 0, 0, 0));
    await w.advance('2s');
    return decodeLpp(client.got.at(-1)?.data.subarray(4) ?? new Uint8Array()).map((e) => e.typeName);
  }

  it('fw-1.19: admin all, shared read-only no GPS, guest base only, saved read-only all', async () => {
    expect(await read(FW_1_19_PROFILE, 'password')).toEqual(['VOLTAGE', 'TEMPERATURE', 'GPS']);
    expect(await read(FW_1_19_PROFILE, 'reader')).toEqual(['VOLTAGE', 'TEMPERATURE']); // :218-219
    expect(await read(FW_1_19_PROFILE, 'visitor')).toEqual(['VOLTAGE']); // :216-217 perm_mask = 0
    expect(await read(FW_1_19_PROFILE, '', [{ role: 'read-only' }])).toEqual(['VOLTAGE', 'TEMPERATURE', 'GPS']);
    expect(await read(FW_1_19_PROFILE, '', [{ role: 'guest' }])).toEqual(['VOLTAGE']); // a saved guest-role entry
  });

  it('fw-1.18: every requester gets 0xFF & ~payload[0] — a guest-role entry sees everything', async () => {
    expect(await read(FW_1_18_PROFILE, '', [{ role: 'guest' }])).toEqual(['VOLTAGE', 'TEMPERATURE', 'GPS']);
  });
});

/** SUBSCRIBE payload: push_tag, timeout, reserved, min_deltas_len, min_deltas (fw-1.19: :280-298). */
function subscribe(tag: number, timeoutSecs: number, deltas: Uint8Array, len = deltas.length): Uint8Array {
  return new ByteWriter().u32(tag).u16(timeoutSecs).u8(0).u8(len).bytes(deltas).finish();
}

/** A GPS movement entry: channel, LPP_GPS, then the min distance as an LPP_DISTANCE (4 bytes, mm, big-endian). */
function gpsDelta(channel: number, metres: number): Uint8Array {
  const mm = metres * 1000;
  return Uint8Array.of(channel, LPP.GPS, (mm >>> 24) & 0xff, (mm >>> 16) & 0xff, (mm >>> 8) & 0xff, mm & 0xff);
}

describe('subscriptions: shared logins and GPS deltas (fw-1.19: simple_sensor-SensorMesh.cpp:293-294)', () => {
  it('fw-1.19: a shared read-only login may not subscribe with an LPP_GPS delta (error form); other deltas are fine', async () => {
    const { w, client, sensor } = setup(FW_1_19_PROFILE, { roPassword: 'reader', defaultRegion: 'metro' });
    client.login(sensor, 'reader', T0, 'direct');
    await w.advance('2s');
    client.req(sensor, T0 + 1, REQ_TYPE.SUBSCRIBE, subscribe(7, 600, gpsDelta(3, 100)));
    client.req(sensor, T0 + 2, REQ_TYPE.SUBSCRIBE, subscribe(8, 600, Uint8Array.of(2, LPP.TEMPERATURE, 0, 5)));
    await w.advance('2s');
    const [gps, temp] = client.got.slice(1).map((g) => g.data) as [Uint8Array, Uint8Array];
    expect(toHex(gps.subarray(4, 8))).toBe('00000000'); // fw-1.19: :305-306 expiry 0 = error
    expect(toHex(temp.subarray(4, 8))).toBe('58020000');
    expect(new TextDecoder().decode(temp.subarray(8, 13))).toBe('metro');
  });

  it('a GPS entry after a non-GPS one is found (entries step by 2 + getDataSize, fw-1.19: :114-119)', async () => {
    const { w, client, sensor } = setup(FW_1_19_PROFILE, { roPassword: 'reader', defaultRegion: 'metro' });
    client.login(sensor, 'reader', T0, 'direct');
    await w.advance('2s');
    const deltas = Uint8Array.of(2, LPP.TEMPERATURE, 0, 5, ...gpsDelta(3, 100));
    client.req(sensor, T0 + 1, REQ_TYPE.SUBSCRIBE, subscribe(7, 600, deltas));
    await w.advance('2s');
    expect(toHex(client.got[1]?.data.subarray(4, 8) ?? new Uint8Array())).toBe('00000000');
  });

  it('a saved read-only entry (or admin) may subscribe with a GPS delta', async () => {
    const w = makeWorld({ seed: 7, profile: FW_1_19_PROFILE });
    const client = new Client(w, 'Alice');
    const sensor = new SensorNode(w, { defaultRegion: 'metro', acl: [{ node: client, role: 'read-only' }] });
    client.know(sensor);
    w.link(client, sensor, L);
    client.req(sensor, T0, REQ_TYPE.SUBSCRIBE, subscribe(7, 600, gpsDelta(3, 100)));
    await w.advance('2s');
    expect(toHex(client.got[0]?.data.subarray(4, 8) ?? new Uint8Array())).toBe('58020000');
  });
});

describe('telemetry pushes to subscribers (fw: simple_sensor-SensorMesh.cpp:1031-1073; fw-1.19: :1126-1174)', () => {
  /** Admin logged in, subscribed with `deltas`; returns the pushes (RESPONSE datagrams after the subscribe reply). */
  async function subscribed(profile: RadioProfile, deltas: Uint8Array, opts: SensorOptions = {}, password = 'password') {
    const s = setup(profile, { defaultRegion: 'metro', ...opts });
    s.client.login(s.sensor, password, T0, 'direct');
    await s.w.advance('2s');
    s.client.req(s.sensor, T0 + 1, REQ_TYPE.SUBSCRIBE, subscribe(0xc0ffee, 3600, deltas));
    await s.w.advance('2s');
    expect(u32(s.client.got[1]?.data ?? new Uint8Array(8), 4)).not.toBe(0); // accepted
    const pushes = () => s.client.got.slice(2);
    return { ...s, pushes };
  }

  it('a monitored value moving more than its min delta is pushed: tag, unique RTC, LPP; scoped flood', async () => {
    let temp = 20;
    const { w, sensor, pushes } = await subscribed(FW_1_19_PROFILE, Uint8Array.of(2, LPP.TEMPERATURE, 0, 5), {
      telemetry: () => [{ channel: 2, type: 'TEMPERATURE', value: temp }],
    });
    await w.advance('61s'); // first read: 20 vs the zeroed snapshot → change
    expect(pushes()).toHaveLength(1);
    const p = pushes()[0] as Got;
    expect(p.type).toBe(PAYLOAD_TYPE.RESPONSE);
    expect(u32(p.data, 0)).toBe(0xc0ffee); // fw-1.19: :1149
    expect(decodeLpp(p.data.subarray(8)).map((e) => [e.typeName, e.value])).toEqual([
      ['VOLTAGE', 4.1],
      ['TEMPERATURE', 20],
    ]);
    const out = w.onAir.filter((e) => e.from === sensor.id).at(-1);
    expect(out?.routeType).toBe('TRANSPORT_FLOOD'); // fw-1.19: :1164 sendFloodScoped(region key)
    const pkt = out?.packet as Packet;
    expect(pkt.transportCodes).toEqual([calcTransportCode(hashtagKey('#metro'), pkt.payloadType, pkt.payload), 0]);
    temp = 20.4; // |Δ| 0.4 ≤ 0.5
    await w.advance('60s');
    expect(pushes()).toHaveLength(1);
    temp = 20.6;
    await w.advance('60s');
    expect(pushes()).toHaveLength(2);
  });

  it('fw-1.19: pushes to a shared read-only login carry no LPP_GPS records (copyTelemWithoutGPS, :1152-1153)', async () => {
    let temp = 20;
    const { w, pushes } = await subscribed(
      FW_1_19_PROFILE,
      Uint8Array.of(2, LPP.TEMPERATURE, 0, 5),
      {
        roPassword: 'reader',
        telemetry: () => [
          { channel: 2, type: 'TEMPERATURE', value: temp },
          { channel: 3, type: 'GPS', value: { lat: 30, lon: -97, alt: 150 } },
        ],
      },
      'reader',
    );
    await w.advance('61s');
    expect(decodeLpp(pushes()[0]?.data.subarray(8) ?? new Uint8Array()).map((e) => e.typeName)).toEqual([
      'VOLTAGE',
      'TEMPERATURE',
    ]);
    temp = 25;
    await w.advance('60s');
    expect(pushes()).toHaveLength(2);
  });

  it('an expired subscription is not pushed (fw-1.19: :1144)', async () => {
    let temp = 20;
    const s = setup(FW_1_19_PROFILE, {
      defaultRegion: 'metro',
      telemetry: () => [{ channel: 2, type: 'TEMPERATURE', value: temp }],
    });
    s.client.login(s.sensor, 'password', T0, 'direct');
    await s.w.advance('2s');
    s.client.req(s.sensor, T0 + 1, REQ_TYPE.SUBSCRIBE, subscribe(1, 90, Uint8Array.of(2, LPP.TEMPERATURE, 0, 5)));
    await s.w.advance('62s');
    expect(s.client.got).toHaveLength(3); // login, subscribe reply, first push
    temp = 30;
    await s.w.advance('120s');
    expect(s.client.got).toHaveLength(3);
  });

  it('reads run on the node RTC: a fast RTC (skew 0.5) reads after 40 s of world time, inside a 72 s subscription (fw-1.19: :1126-1127, :1144)', async () => {
    const s = setup(FW_1_19_PROFILE, { defaultRegion: 'metro', rtc: { skew: 0.5 } });
    s.client.login(s.sensor, 'password', T0, 'direct');
    s.client.req(s.sensor, T0 + 1, REQ_TYPE.SUBSCRIBE, subscribe(1, 72, Uint8Array.of(1, LPP.VOLTAGE, 0, 10)));
    await s.w.advance('2s');
    expect(s.client.got).toHaveLength(2); // login, subscribe reply
    await s.w.advance('37s'); // world 39 s → RTC +58.5 s
    expect(s.client.got).toHaveLength(2);
    await s.w.advance('2s');
    expect(s.client.got).toHaveLength(3); // the voltage push
  });

  it('a frozen RTC (skew -1) leaves no read timer (runAll terminates); setting the RTC re-evaluates the read', async () => {
    const s = setup(FW_1_19_PROFILE, { defaultRegion: 'metro', rtc: { skew: -1 } });
    s.client.login(s.sensor, 'password', T0, 'direct');
    s.client.req(s.sensor, T0 + 1, REQ_TYPE.SUBSCRIBE, subscribe(1, 600, Uint8Array.of(1, LPP.VOLTAGE, 0, 10)));
    await s.w.advance('2s');
    await (s.w.clock as VirtualClock).runAll({ maxTimers: 12 });
    expect(s.client.got).toHaveLength(2);
    s.sensor.rtc.set(s.sensor.rtc.now() + 60);
    await (s.w.clock as VirtualClock).runAll({ maxTimers: 12 });
    expect(s.client.got).toHaveLength(3);
  });

  it('a push resolves the transport key of the region it was subscribed under, not the current default (fw-1.19: :1142-1147, :285-298)', async () => {
    const { w, sensor, pushes } = await subscribed(FW_1_19_PROFILE, Uint8Array.of(1, LPP.VOLTAGE, 0, 10));
    sensor.defaultRegion = 'hill'; // `region default hill`: the subscription still names region "metro"
    await w.advance('61s');
    expect(pushes()).toHaveLength(1);
    const pkt = w.onAir.filter((e) => e.from === sensor.id).at(-1)?.packet as Packet;
    expect(pkt.transportCodes).toEqual([calcTransportCode(hashtagKey('#metro'), pkt.payloadType, pkt.payload), 0]);
  });

  it('a $private region has no transport key without the key store: no push at all, not even direct (fw-1.19: :1147, helpers-RegionMap.cpp:175-176)', async () => {
    const { w, client, sensor, pushes } = await subscribed(FW_1_19_PROFILE, Uint8Array.of(1, LPP.VOLTAGE, 0, 10), {
      defaultRegion: '$private',
    });
    const entry = sensor.clients[0];
    if (!entry) throw new Error('no client');
    entry.outPath = new Uint8Array(0);
    entry.outPathLen = 0; // a known (zero-hop) path: firmware would send direct, but only after getting a key
    expect(new TextDecoder().decode(client.got[1]?.data.subarray(8, 16))).toBe('$private'); // accepted (:296-303)
    await w.advance('130s');
    expect(pushes()).toEqual([]);
  });

  /** GPS reading helper: `lat` moves north from 30°. */
  const gpsAt = (lat: number) => [{ channel: 3, type: 'GPS' as const, value: { lat, lon: -97, alt: 150 } }];

  it('gpsMovementDeltas fw-1.19: an LPP_GPS entry is a great-arc distance threshold (fw-1.19: :152-167, :188-194)', async () => {
    let lat = 30;
    const { w, sensor, pushes } = await subscribed(FW_1_19_PROFILE, gpsDelta(3, 100), {
      telemetry: () => gpsAt(lat),
    });
    await w.advance('61s'); // 0,0 → 30,-97: moved
    expect(pushes()).toHaveLength(1);
    // the snapshot holds the raw 9 GPS bytes (fw-1.19: :191)
    const raw = new LppBuilder().addAll(gpsAt(30)).toBytes().subarray(2);
    expect(toHex(sensor.clients[0]?.sensor?.prevTelem.subarray(2, 11) ?? new Uint8Array())).toBe(toHex(raw));
    lat = 30.0004; // ≈ 44 m
    await w.advance('60s');
    expect(pushes()).toHaveLength(1);
    lat = 30.002; // ≈ 222 m from the snapshot
    await w.advance('60s');
    expect(pushes()).toHaveLength(2);
  });

  it('re-subscribing with a shorter entry overwrites only its bytes of the fixed min_deltas[14]: [3, GPS, 0] keeps the 100 m threshold (fw-1.19: :296-298, helpers-ClientACL.h:35-36)', async () => {
    let lat = 0;
    const { w, client, sensor, pushes } = await subscribed(FW_1_19_PROFILE, gpsDelta(3, 100), {
      telemetry: () => [{ channel: 3, type: 'GPS', value: { lat, lon: 0, alt: 0 } }],
    });
    // before the first read: three accepted bytes; min_deltas[2] is the 100 m entry's 0x00 already, [3..5] stay 01 86 a0
    client.req(sensor, T0 + 2, REQ_TYPE.SUBSCRIBE, subscribe(0xc0ffee, 3600, Uint8Array.of(3, LPP.GPS, 0)));
    await w.advance('2s');
    expect(u32(client.got.at(-1)?.data ?? new Uint8Array(8), 4)).not.toBe(0); // accepted
    expect(toHex(sensor.clients[0]?.sensor?.minDeltas.subarray(0, 6) ?? new Uint8Array())).toBe(
      '038800 0186a0'.replace(' ', ''),
    );
    lat = 0.0004; // ≈ 44 m from the zeroed snapshot: under the 100 m threshold
    await w.advance('60s');
    expect(pushes().slice(1)).toEqual([]);
  });

  it('gpsMovementDeltas fw-1.18: GPS is a plain value — the snapshot is putFloat of it, not the raw fix (fw: :115-119, :131-135)', async () => {
    const { w, sensor, pushes } = await subscribed(FW_1_18_PROFILE, gpsDelta(3, 100), { telemetry: () => gpsAt(30) });
    await w.advance('61s');
    expect(pushes()).toHaveLength(1);
    // LPPData with 32-bit integers (fw: helpers-sensors-LPPDataHelpers.h:125-163; shift counts ≥ 32 taken mod 32):
    // getFloat(04 93 e0 f1 32 f0 00 3a 98) keeps the last 4 bytes 0xf0003a98; `bit = 1ul << 71` = 0x80 is set, so
    // value = 0x100 - 0xf0003a98 = 0x0fffc668, sign -1 → (float)268420712 / 10000 = -26842.0703125. The 9-byte delta
    // reads 0 (its last 4 bytes are the zeroed buffer), so it changed. putFloat: v = (uint32_t)(26842.0703125f × 10000)
    // = 268420704; mask = (1 << 72) - 1 = 0xff; v = 0xff - (v & 0xff) + 1 = 0xa0, written big-endian into 9 bytes.
    expect(toHex(sensor.clients[0]?.sensor?.prevTelem.subarray(2, 11) ?? new Uint8Array())).toBe('0000000000000000a0');
  });

  it('fw-1.18: a 9-byte GPS value whose last 4 bytes are zero reads 0 — a fixed lat 1, lon 0, alt 0 is never pushed (fw: :115-119)', async () => {
    const { w, pushes } = await subscribed(FW_1_18_PROFILE, Uint8Array.of(3, LPP.GPS, 0, 0, 0, 0, 0, 0, 0, 0, 0), {
      telemetry: () => [{ channel: 3, type: 'GPS', value: { lat: 1, lon: 0, alt: 0 } }],
    });
    await w.advance('190s');
    expect(pushes()).toEqual([]);
  });

  it('calcGreatArcMeters (fw-1.19: helpers-GPSLocHelper.h:11-24)', () => {
    expect(calcGreatArcMeters(30, -97, 30, -97)).toBe(0);
    expect(calcGreatArcMeters(30.002, -97, 30, -97)).toBeCloseTo(222.4, 0); // 0.002° of a 6371 km sphere
    expect(calcGreatArcMeters(0, 0, 0, 1)).toBeCloseTo(111194.9, 0);
  });

  it('copyTelemWithoutGPS drops LPP_GPS records and stops at a truncated one (fw-1.19: :99-112)', () => {
    const lpp = new LppBuilder()
      .addVoltage(1, 4.1)
      .addAll([{ channel: 3, type: 'GPS', value: { lat: 1, lon: 2, alt: 3 } }])
      .addTemperature(2, 20)
      .toBytes();
    expect(decodeLpp(copyTelemWithoutGps(lpp)).map((e) => e.typeName)).toEqual(['VOLTAGE', 'TEMPERATURE']);
    expect(toHex(copyTelemWithoutGps(lpp.subarray(0, lpp.length - 1)))).toBe(toHex(lpp.subarray(0, 4)));
  });

  it('fw-1.17: no subscriptions, no pushes', async () => {
    const { w, client, sensor } = setup(FW_1_17_PROFILE, { defaultRegion: 'metro' });
    client.login(sensor, 'password', T0, 'direct');
    await w.advance('2s');
    client.req(sensor, T0 + 1, REQ_TYPE.SUBSCRIBE, subscribe(1, 600, Uint8Array.of(2, LPP.TEMPERATURE, 0, 5)));
    await w.advance('130s');
    expect(client.got).toHaveLength(1);
    expect(w.timers.pending).toBe(0);
  });
});

/** Logged in as admin over a direct login. */
async function admin(profile: RadioProfile, opts: SensorOptions = {}) {
  const s = setup(profile, opts);
  s.client.login(s.sensor, 'password', T0, 'direct');
  await s.w.advance('2s');
  s.client.got.length = 0;
  return s;
}

describe('TXT_MSG guards (fw-1.19: simple_sensor-SensorMesh.cpp:736-740 vs fw: :647)', () => {
  const invalid = Uint8Array.of(0x6f, 0x6b, 0xc3, 0x28); // "ok" + a broken 2-byte sequence

  it('textPayloadValidation fw-1.19: invalid UTF-8 → dropped, ERR_EVENT_DIAG1; fw-1.18 runs it', async () => {
    for (const [profile, valid] of [
      [FW_1_19_PROFILE, false],
      [FW_1_18_PROFILE, true],
    ] as const) {
      const { w, client, sensor } = await admin(profile);
      const runs: string[] = [];
      sensor.cliHandler = (cmd) => {
        runs.push(cmd);
        return 'ran';
      };
      client.txtRaw(sensor, T0 + 1, TXT_TYPE.CLI_DATA, invalid);
      await w.advance('3s');
      expect(runs).toHaveLength(valid ? 1 : 0);
      expect(client.got).toHaveLength(valid ? 1 : 0);
      expect(sensor.errFlags).toBe(valid ? 0 : ERR_EVENT_DIAG1);
      expect(sensor.clients[0]?.lastTimestamp).toBe(valid ? T0 + 1 : T0); // dropped before the replay update
    }
  });

  it('fw-1.19: validation runs before the type check — an invalid PLAIN text also sets DIAG1', async () => {
    const { w, client, sensor } = await admin(FW_1_19_PROFILE);
    client.txtRaw(sensor, T0 + 1, TXT_TYPE.PLAIN, invalid);
    await w.advance('3s');
    expect(sensor.errFlags).toBe(ERR_EVENT_DIAG1);
  });

  it('replyEchoGuard fw-1.19: our own CLI reply sent back is dropped; fw-1.18 runs it', async () => {
    for (const [profile, echoRuns] of [
      [FW_1_19_PROFILE, 0],
      [FW_1_18_PROFILE, 1],
    ] as const) {
      const { w, client, sensor } = await admin(profile);
      const runs: string[] = [];
      sensor.cliHandler = (cmd) => {
        runs.push(cmd);
        return 'pong';
      };
      client.txt(sensor, T0 + 1, TXT_TYPE.CLI_DATA, 'ping');
      await w.advance('3s');
      const reply = client.got[0] as Got;
      // the same plaintext (timestamp, CLI_DATA flags, text) coming back as a command
      client.txt(sensor, u32(reply.data, 0), TXT_TYPE.CLI_DATA, text(reply));
      await w.advance('3s');
      expect(runs).toEqual(['ping', ...(echoRuns ? ['pong'] : [])]);
    }
  });
});

describe('cliReplyMaxBytes (fw-1.19: :764-765 temp[169] vs fw: :670 temp[166])', () => {
  async function reply(profile: RadioProfile, len: number) {
    const { w, client, sensor } = await admin(profile);
    sensor.cliHandler = () => 'x'.repeat(len);
    client.txt(sensor, T0 + 1, TXT_TYPE.CLI_DATA, 'big');
    await w.advance('3s');
    return {
      len: client.got[0] ? text(client.got[0]).length : undefined,
      warnings: w.warnings.filter((x) => x.source === sensor.id).map((x) => x.message),
    };
  }

  it('fw-1.19: 162 bytes fit; 163 fills the buffer but not a datagram (Mesh.cpp:490); longer is cut with a warning', async () => {
    expect(await reply(FW_1_19_PROFILE, 162)).toEqual({ len: 162, warnings: [] });
    expect(await reply(FW_1_19_PROFILE, 163)).toEqual({ len: undefined, warnings: [] });
    expect(await reply(FW_1_19_PROFILE, 200)).toEqual({
      len: undefined,
      warnings: ['CLI reply longer than 163 bytes truncated'],
    });
  });

  it('fw-1.18: 160 bytes; longer is cut to 160 with a warning', async () => {
    expect(await reply(FW_1_18_PROFILE, 160)).toEqual({ len: 160, warnings: [] });
    expect(await reply(FW_1_18_PROFILE, 161)).toEqual({ len: 160, warnings: ['CLI reply longer than 160 bytes truncated'] });
  });
});

describe('strictIoCommand: the io CLI command (fw-1.19: :583-606 vs fw: :499-517)', () => {
  it('fw-1.19: read, write, reset / set / toggle bits; bad hex → "Err - bad params"', () => {
    const { sensor } = setup(FW_1_19_PROFILE);
    expect(sensor.cli('io')).toBe('0'); // sprintf("%x", getGpio())
    expect(sensor.cli('io 1f')).toBe('1f');
    expect(sensor.cli('io s100')).toBe('11f');
    expect(sensor.cli('io r1')).toBe('11e');
    expect(sensor.cli('io t3')).toBe('11d');
    expect(sensor.cli('io 0xA0')).toBe('a0');
    expect(sensor.cli('01|io')).toBe('01|a0'); // prefix reflected (fw-1.19: :537-541)
    expect(sensor.cli('io zz')).toBe('Err - bad params'); // fw-1.19: :600-603
    expect(sensor.cli('io s')).toBe('Err - bad params');
    expect(sensor.cli('io ')).toBe('Err - bad params');
    expect(sensor.gpio).toBe(0xa0);
    expect(sensor.cli('iox')).toBe('Unknown command'); // falls through to CommonCLI (fw: helpers-CommonCLI.cpp:482)
  });

  it('fw-1.18 / fw-1.17: anything starting with "io" matches; an unparsable write stores 0 (uninitialised val)', () => {
    for (const profile of [FW_1_18_PROFILE, FW_1_17_PROFILE]) {
      const { w, sensor } = setup(profile, { gpio: 0x5 });
      expect(sensor.cli('iox')).toBe('5'); // fw: :499 memcmp(command, "io ", 2)
      expect(sensor.cli('io zz')).toBe('0');
      expect(w.warnings.filter((x) => x.source === sensor.id)).toHaveLength(1);
    }
  });

  it('cliHandler (handleCustomCommand) runs first', () => {
    const { sensor } = setup(FW_1_19_PROFILE);
    sensor.cliHandler = (cmd) => (cmd === 'io' ? 'custom' : undefined);
    expect(sensor.cli('io')).toBe('custom');
    expect(sensor.cli('io 1')).toBe('1');
  });
});

describe('default profile', () => {
  it('is fw-1.19 for the sensor (shared logins on)', () => {
    const w = makeWorld({ profile: FW_1_19_PROFILE });
    const sensor = new SensorNode(w, {});
    expect(sensor.acl.sharedLogins).toBe(true);
    expect(sensor.acl.keepAdmins).toBe(true);
  });
});

describe('sensor password CLI via CommonCLI (fw: simple_sensor-SensorMesh.cpp:519; fw-1.19: :608)', () => {
  it('fw-1.19: set ro.password then an on-air login with it is READ_ONLY (fw-1.19: helpers-CommonCLI.cpp:502-511)', async () => {
    const { w, client, sensor } = setup(FW_1_19_PROFILE);
    expect(sensor.cli('set ro.password reader')).toBe('OK');
    expect(sensor.roPassword).toBe('reader');
    expect(sensor.cli('get ro.password')).toBe('> reader');
    client.login(sensor, 'reader', T0, 'direct');
    await w.advance('2s');
    expect(loginBytes(client.got[0])).toEqual([0, 0, 0, PERM_ACL.READ_ONLY]);
    expect(sensor.cli('set ro.password')).toBe('OK'); // no value clears it
    expect(sensor.roPassword).toBe('');
  });

  it('fw-1.19: the passwords must differ (helpers-CommonCLI.cpp:272-273, :495-497, :505-506)', () => {
    const { sensor } = setup(FW_1_19_PROFILE, { guestPassword: 'visitor' });
    expect(sensor.cli('password visitor')).toBe('Error, must differ from guest and ro passwords');
    expect(sensor.cli('set ro.password password')).toBe('Error, must differ from admin and guest passwords');
    expect(sensor.cli('set guest.password password')).toBe('Error, must differ from admin and ro passwords');
    expect(sensor.cli('password secret')).toBe('password now: secret');
    expect(sensor.password).toBe('secret');
    expect(sensor.cli('set guest.password other')).toBe('OK');
    expect(sensor.cli('get guest.password')).toBe('> other');
  });

  it('a password is cut to char[16] at the byte (StrHelper::strncpy)', () => {
    const { sensor } = setup(FW_1_19_PROFILE);
    expect(sensor.cli(`password ${'x'.repeat(20)}`)).toBe(`password now: ${'x'.repeat(15)}`);
  });

  it('fw-1.18: password / guest.password with no checks, no ro.password key (fw: helpers-CommonCLI.cpp:267-272, :513-516, :709-710)', () => {
    const { sensor } = setup(FW_1_18_PROFILE);
    expect(sensor.cli('set guest.password password')).toBe('OK');
    expect(sensor.guestPassword).toBe('password');
    expect(sensor.cli('get guest.password')).toBe('> password');
    expect(sensor.cli('password password')).toBe('password now: password');
    expect(sensor.cli('set ro.password reader')).toBe('unknown config: ro.password reader'); // fw: :695-698
    expect(sensor.roPassword).toBe('');
  });
});
