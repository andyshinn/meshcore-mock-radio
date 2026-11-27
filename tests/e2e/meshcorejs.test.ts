/**
 * Interop with a second, independent client (DESIGN §12 Integration): @liamcottle/meshcore.js's own
 * `TCPConnection` against `radio.listen({ tcp: 0 })` — no adapter. Handshake (DEVICE_QUERY on connect,
 * APP_START → SELF_INFO, GET_CONTACTS), one inbound DM (MSG_WAITING → SYNC_NEXT_MESSAGE) and one outbound DM
 * confirmed by SEND_CONFIRMED; repeater admin (M3): login → LOGIN_SUCCESS and GET_STATUS → STATUS_RESPONSE parsed by
 * meshcore.js's own RepeaterStats reader.
 *
 * meshcore.js uses real timers and `Date.now()`; the world runs on a VirtualClock that the test advances in
 * small steps, pumping real loopback socket I/O in between.
 */
import {
  Constants,
  type MeshCoreJsContactMessage,
  type MeshCoreJsLoginSuccess,
  type MeshCoreJsRepeaterStats,
  type MeshCoreJsSent,
  TCPConnection,
} from '@liamcottle/meshcore.js';
import { afterEach, describe, expect, it } from 'vitest';
import { toHex } from '../../src/util/bytes.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { World } from '../../src/world/world.js';
import { RADIO_RPT, RPT_ALICE, realTick } from './helpers.js';

const STEP_MS = 10;

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function until(world: World, cond: () => boolean, maxMs = 30_000): Promise<void> {
  for (let t = 0; t <= maxMs; t += STEP_MS) {
    await realTick();
    if (cond()) return;
    await world.advance(STEP_MS);
  }
  throw new Error(`until: condition not met within ${maxMs} ms of world time`);
}

async function setup() {
  const world = createWorld({ seed: 42 });
  const radio = world.radio({ name: 'Base' });
  const rpt = world.repeater({ name: 'Hilltop', password: 'hunter2', battMv: 4020, noiseFloor: -107 });
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, rpt, RADIO_RPT);
  world.link(rpt, alice, RPT_ALICE);
  radio.knows(alice, rpt);
  const handle = await radio.listen({ tcp: { port: 0, host: '127.0.0.1' } });
  const port = handle.tcp?.port;
  if (port === undefined) throw new Error('no tcp port');

  const conn = new TCPConnection('127.0.0.1', port);
  let connected = false;
  conn.on('connected', () => {
    connected = true;
  });
  cleanup = async () => {
    conn.close();
    await world.stop();
  };
  await conn.connect();
  await until(world, () => connected); // onConnected awaits DEVICE_QUERY → DEVICE_INFO first
  return { world, radio, rpt, alice, conn };
}

describe('meshcore.js TCPConnection', () => {
  it('handshake: DEVICE_QUERY(3) on connect, APP_START → SELF_INFO, GET_CONTACTS lists the seeded contacts', async () => {
    const { world, radio, conn } = await setup();
    await expect(
      radio.expectCommand('DEVICE_QUERY', { appTargetVer: Constants.SupportedCompanionProtocolVersion }),
    ).resolves.toBeDefined();
    await expect(radio.waitForFrame('DEVICE_INFO', { fwVerCode: 14 })).resolves.toBeDefined();

    const self = await conn.getSelfInfo();
    expect(self.name).toBe('Base');
    expect(toHex(self.publicKey)).toBe(toHex(radio.publicKey));
    await expect(radio.expectCommand('APP_START', { appName: 'test' })).resolves.toBeDefined();

    const contacts = await conn.getContacts();
    expect(contacts.map((c) => [c.advName, c.outPathLen]).sort()).toEqual([
      ['Alice', -1], // meshcore.js reads out_path_len as int8: OUT_PATH_UNKNOWN 0xFF → -1
      ['Hilltop', -1],
    ]);
    expect(world.warnings).toEqual([]);
  });

  it('inbound DM: MSG_WAITING push → SYNC_NEXT_MESSAGE → CONTACT_MSG_RECV_V3 parsed by meshcore.js', async () => {
    const { world, radio, alice, conn } = await setup();
    let waiting = 0;
    conn.on(Constants.PushCodes.MsgWaiting as number, () => waiting++);
    const sent = alice.dm(radio, 'psst');
    await until(world, () => waiting > 0);

    const first = await conn.syncNextMessage();
    const msg = first?.contactMessage as MeshCoreJsContactMessage;
    expect(msg).toMatchObject({ pathLen: 1, txtType: 0, text: 'psst', senderTimestamp: sent.timestamp, snr: 9.5 });
    expect(toHex(msg.pubKeyPrefix)).toBe(toHex(alice.publicKey.slice(0, 6)));
    await expect(conn.syncNextMessage()).resolves.toBeNull(); // NO_MORE_MESSAGES
    expect(world.warnings).toEqual([]);
  });

  it('outbound DM: SENT with the expected ACK, then SEND_CONFIRMED once Alice ACKs', async () => {
    const { world, radio, alice, conn } = await setup();
    const confirmed: { ackCode: number; roundTrip: number }[] = [];
    conn.on<{ ackCode: number; roundTrip: number }>(Constants.PushCodes.SendConfirmed as number, (c) => confirmed.push(c));

    const sent: MeshCoreJsSent = await conn.sendTextMessage(alice.publicKey, 'hello');
    expect(sent.result).toBe(1); // flood: no out-path yet (fw: companion_radio-MyMesh.cpp:1168)
    await until(world, () => confirmed.length > 0);

    expect(alice.messages.map((m) => m.text)).toEqual(['hello']);
    // t+0 DM, +300 relay, +600 Alice, +800 PATH+ACK (TXT_ACK_DELAY 200), +1100 relay, +1400 radio
    expect(confirmed).toEqual([{ ackCode: sent.expectedAckCrc, roundTrip: 1400 }]);
    await expect(radio.waitForPush('SEND_CONFIRMED', { ackCode: sent.expectedAckCrc })).resolves.toBeDefined();
    expect(world.warnings).toEqual([]);
  });

  it('repeater login (LOGIN_SUCCESS by key prefix) and status (STATUS_RESPONSE → RepeaterStats)', async () => {
    const { world, radio, rpt, conn } = await setup();
    // meshcore.js times out on real timers (estimated timeout + 1 s), so settle each promise while stepping the world
    const settle = async <T>(p: Promise<T>): Promise<T> => {
      let done: { v?: T; e?: unknown } | undefined;
      p.then(
        (v) => {
          done = { v };
        },
        (e: unknown) => {
          done = { e };
        },
      );
      await until(world, () => done !== undefined);
      if (done && 'e' in done) throw new Error(`meshcore.js rejected: ${String(done.e)}`);
      return done?.v as T;
    };

    const ok: MeshCoreJsLoginSuccess = await settle(conn.login(rpt.publicKey, 'hunter2'));
    expect(toHex(ok.pubKeyPrefix)).toBe(toHex(rpt.publicKey.slice(0, 6)));
    await expect(radio.waitForPush('LOGIN_SUCCESS', { permissions: 1, aclPermissions: 3 })).resolves.toBeDefined();
    expect(rpt.clients.map((c) => toHex(c.publicKey))).toEqual([toHex(radio.publicKey)]);

    const stats: MeshCoreJsRepeaterStats = await settle(conn.getStatus(rpt.publicKey));
    expect(stats).toMatchObject({
      batt_milli_volts: 4020,
      curr_tx_queue_len: 0,
      noise_floor: -107,
      last_rssi: -72,
      last_snr: 38, // SNR × 4 (9.5 dB)
      err_events: 0,
    });
    expect(stats.n_recv_flood + stats.n_recv_direct).toBe(stats.n_packets_recv);
    expect(stats.total_rx_air_time_secs).not.toBeNull(); // 56-byte layout with the two trailing fields
    expect(world.warnings).toEqual([]);
  });
});
