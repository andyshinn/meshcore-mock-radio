/**
 * M3 end to end: a REAL @andyshinn/meshcore-ts `MeshCoreSession` administers `world.repeater` / `world.sensor`
 * through the MockRadio, over the in-process transport, TCP and WebSocket, on one shared fake timeline (Vitest fake
 * timers + the world's `'vitest'` clock — the session's own request timeouts run on the same clock).
 *
 * Topology: radio (Base) —9.5 dB— Hilltop (repeater) —4 dB— Alice (companion); optional Ridge (repeater) behind
 * Hilltop at -2.75 dB, optional Temp (sensor) next to the radio. Every flow uses the session's own high-level
 * method and is checked on what meshcore-ts surfaced, the radio frame log and the on-air log.
 *
 * Firmware: simple_repeater-MyMesh.cpp (rpt), simple_sensor-SensorMesh.cpp (snr), companion_radio-MyMesh.cpp (cmp).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Frame } from '../../src/codec/index.js';
import { encodeCommand } from '../../src/codec/index.js';
import { toHex } from '../../src/util/bytes.js';
import { decodeLpp } from '../../src/world/lpp.js';
import { decodeRepeaterStats } from '../../src/world/repeater/requests.js';
import {
  connectE2e,
  E2E_TIMEOUT_MS,
  type E2e,
  type E2eOptions,
  outcome,
  TRANSPORT_KINDS,
  type TransportKind,
} from './helpers.js';

type FrameOf<K extends Frame['type']> = Extract<Frame, { type: K }>;

let current: E2e | undefined;
afterEach(async () => {
  await current?.stop();
  current = undefined;
});

async function setup(kind: TransportKind, opts: E2eOptions = {}): Promise<E2e> {
  current = await connectE2e(kind, { ...opts, rpt: { password: 'hunter2', ...opts.rpt } });
  return current;
}

/**
 * Log in and let the radio's reciprocal PATH land: a flooded PATH return makes the radio answer with a direct PATH
 * after 500 ms (fw: Mesh.cpp onPeerPathRecv → `sendDirect(rpath, …, 500)`), which gives the repeater its out-path
 * to the radio. Without the pause a request sent at once is answered by flood.
 */
async function login(e: E2e, password: string, node: { publicKey: Uint8Array } = e.rpt) {
  const res = await outcome(e, e.session.repeaterLogin(e.key(node), password));
  await e.advance(1500);
  return res;
}

function out<K extends Frame['type']>(e: E2e, type: K, since = 0): FrameOf<K>[] {
  return e.radio.frames.filter((f) => f.dir === 'out' && f.type === type && f.at >= since).map((f) => f.frame as FrameOf<K>);
}

/** On-air `[from, payloadType, routeType]` since `t0`. */
function air(e: E2e, t0: number): string[][] {
  return e.world.onAir.filter((o) => o.at >= t0).map((o) => [o.from, o.payloadType, o.routeType]);
}

const ADMIN = 3; // PERM_ACL_ADMIN (fw: helpers-ClientACL.h)
const READ_WRITE = 2;
const GUEST = 0;
/** meshcore-ts defaults (Models.ADMIN_REPLY_TIMEOUT_MS, CLI_REPLY_TIMEOUT_MS). */
const ADMIN_REPLY_TIMEOUT_MS = 20_000;

describe.each(TRANSPORT_KINDS)('repeater admin via meshcore-ts over %s', { timeout: E2E_TIMEOUT_MS }, (kind) => {
  describe('login', () => {
    it('admin password: flooded ANON_REQ, PATH return, LOGIN_SUCCESS with the 13-byte reply fields (rpt:90-145)', async () => {
      const e = await setup(kind);
      const t0 = e.world.clock.now();
      const res = await login(e, 'hunter2');
      expect(res.err).toBeUndefined();
      expect(res.ok).toMatchObject({
        isAdmin: true,
        permissions: 1, // data[6] is_admin (cmp:701-712)
        aclPermissions: ADMIN, // data[7]
        firmwareVerLevel: 2, // FIRMWARE_VER_LEVEL (rpt:44, :142)
        pubKeyPrefixHex: toHex(e.rpt.publicKey.slice(0, 6)),
        effective: 'flood',
      });
      // radio floods (no out-path), Hilltop answers 300 ms later with a flooded PATH carrying the RESPONSE; the
      // radio returns a reciprocal PATH direct 500 ms after that (fw: Mesh.cpp onPeerPathRecv)
      expect(air(e, t0)).toEqual([
        ['radio', 'ANON_REQ', 'FLOOD'],
        ['hilltop', 'PATH', 'FLOOD'],
        ['radio', 'PATH', 'DIRECT'],
      ]);
      expect(out(e, 'PATH_UPDATED', t0)).toHaveLength(1);
      expect(e.rpt.clients.map((c) => [toHex(c.publicKey), c.permissions])).toEqual([[toHex(e.radio.publicKey), ADMIN]]);
      expect(e.world.warnings).toEqual([]);
    });

    it('guest password → guest; a blank password from an ACL member keeps its stored role (rpt:96-120)', async () => {
      const e = await setup(kind, { rpt: { guestPassword: 'guest' } });
      const guest = await login(e, 'guest');
      expect(guest.ok).toMatchObject({ isAdmin: false, permissions: 0, aclPermissions: GUEST });

      e.rpt.grant(e.radio.publicKey, 'read-write');
      const t0 = e.world.clock.now();
      const blank = await login(e, '');
      expect(blank.ok).toMatchObject({ isAdmin: false, aclPermissions: READ_WRITE });
      // the guest login's PATH exchange taught both sides a direct path: this one goes direct and comes back as a
      // RESPONSE datagram along the stored out-path (rpt:128-133)
      expect(air(e, t0)).toEqual([
        ['radio', 'ANON_REQ', 'DIRECT'],
        ['hilltop', 'RESPONSE', 'DIRECT'],
      ]);
      expect(e.world.warnings).toEqual([]);
    });

    it('blank password from an unknown key logs in as guest: the default guest password is "" (rpt:100-107)', async () => {
      const e = await setup(kind);
      const res = await login(e, '');
      expect(res.ok).toMatchObject({ isAdmin: false, aclPermissions: GUEST });
    });

    it('wrong password → silence (no LOGIN_FAIL from firmware): the client times out after its own 20 s', async () => {
      const e = await setup(kind, { rpt: { guestPassword: 'guest' } });
      const logins: boolean[] = [];
      e.rpt.on('login', (ev) => logins.push(ev.success));
      const t0 = e.world.clock.now();
      const res = await login(e, 'nope');
      expect(res.err?.message).toMatch(/timed out after 20000ms/);
      expect(res.ms).toBe(ADMIN_REPLY_TIMEOUT_MS);
      expect(logins).toEqual([false]);
      expect(air(e, t0)).toEqual([['radio', 'ANON_REQ', 'FLOOD']]);
      expect(out(e, 'LOGIN_SUCCESS', t0)).toEqual([]);
      expect(out(e, 'LOGIN_FAIL', t0)).toEqual([]);
      expect(e.world.warnings).toEqual([]);
    });
  });

  it('status: GET_STATUS → STATUS_RESPONSE; meshcore-ts fields match the 56-byte RepeaterStats (rpt:211-243)', async () => {
    const e = await setup(kind, { rpt: { battMv: 4020, noiseFloor: -105 } });
    await login(e, '');
    const snaps: { payloadHex: string; fields: { name: string; value: number | string }[] }[] = [];
    e.session.events.on('repeaterStatus', (s) => snaps.push(s));
    const t0 = e.world.clock.now();
    expect((await outcome(e, e.session.sendStatusReq(e.key(e.rpt)))).ok).toEqual({ ok: true });
    await e.until(() => snaps.length > 0, 5000);
    const [snap] = snaps;
    const field = (n: string) => snap?.fields.find((f) => f.name === n)?.value;
    expect(field('Battery')).toBe(4.02);
    expect(field('Noise floor')).toBe(-105);
    expect(field('Last SNR')).toBe(9.5);
    expect(field('Last RSSI')).toBe(-72);

    const pushed = out(e, 'STATUS_RESPONSE', t0)[0];
    const stats = decodeRepeaterStats(Uint8Array.from(Buffer.from(snap?.payloadHex ?? '', 'hex')));
    expect(stats).toMatchObject({ battMilliVolts: 4020, noiseFloor: -105, lastRssi: -72, lastSnrX4: 38, currTxQueueLen: 0 });
    expect(stats.nRecvFlood + stats.nRecvDirect).toBe(stats.nPacketsRecv);
    expect(pushed).toBeDefined();
    expect(air(e, t0)).toEqual([
      ['radio', 'REQ', 'DIRECT'],
      ['hilltop', 'RESPONSE', 'DIRECT'],
    ]);
    expect(e.world.warnings).toEqual([]);
  });

  it('telemetry: admin gets every reading, guest only voltage + MCU temperature; LPP decodes the same both sides', async () => {
    const e = await setup(kind, {
      rpt: {
        battMv: 4020,
        mcuTemperature: 31.5,
        telemetry: [
          { channel: 2, type: 'TEMPERATURE', value: 21.5 },
          { channel: 3, type: 'RELATIVE_HUMIDITY', value: 55 },
        ],
      },
    });
    const snaps: { payloadHex: string; fields: { channel: number; name: string; value: number | string }[] }[] = [];
    e.session.events.on('repeaterTelemetry', (s) => snaps.push(s));
    const ask = async () => {
      await outcome(e, e.session.sendTelemetryReq(e.key(e.rpt)));
      const n = snaps.length;
      await e.until(() => snaps.length > n, 5000);
      return snaps.at(-1);
    };

    await login(e, '');
    // guest: perm_mask forced to 0 (rpt:248-251): voltage + MCU temperature only
    const g = await ask();
    expect(g?.fields.map((f) => [f.channel, f.name, f.value])).toEqual([
      [1, 'Voltage', 4.02],
      [1, 'Temperature', 31.5],
    ]);

    await login(e, 'hunter2');
    const a = await ask();
    expect(a?.fields.map((f) => [f.channel, f.name, f.value])).toEqual([
      [1, 'Voltage', 4.02],
      [2, 'Temperature', 21.5],
      [3, 'Humidity', 55],
      [1, 'Temperature', 31.5],
    ]);
    const ours = decodeLpp(Uint8Array.from(Buffer.from(a?.payloadHex ?? '', 'hex')));
    expect(ours.map((x) => [x.channel, x.typeName, x.value])).toEqual([
      [1, 'VOLTAGE', 4.02],
      [2, 'TEMPERATURE', 21.5],
      [3, 'RELATIVE_HUMIDITY', 55],
      [1, 'TEMPERATURE', 31.5],
    ]);
    expect(e.world.warnings).toEqual([]);
  });

  it('neighbours: seeded table paged by count / offset / order / prefix length (rpt:276-371)', async () => {
    const keys = [1, 2, 3, 4, 5].map((i) => toHex(new Uint8Array(32).fill(i * 0x11)));
    const e = await setup(kind, {
      rpt: { neighbours: keys.map((k, i) => ({ publicKey: k, snr: i * 2.5 - 3, heardAgo: `${(i + 1) * 60}s` })) },
    });
    await login(e, '');
    const page = await outcome(
      e,
      e.session.repeaterRequestNeighbours(e.key(e.rpt), { count: 2, offset: 1, orderBy: 0, prefixLen: 4 }),
    );
    expect(page.ok?.total).toBe(5);
    // newest first, skip 1: heard 120 s and 180 s before boot + the time since
    expect(page.ok?.neighbours.map((n) => [n.pubKeyPrefixHex, n.snrDb])).toEqual([
      ['22222222', -0.5],
      ['33333333', 2],
    ]);
    const [n2, n3] = page.ok?.neighbours ?? [];
    expect((n3?.heardSecsAgo ?? 0) - (n2?.heardSecsAgo ?? 0)).toBe(60);

    const strongest = await outcome(
      e,
      e.session.repeaterRequestNeighbours(e.key(e.rpt), { count: 10, orderBy: 2, prefixLen: 6 }),
    );
    expect(strongest.ok?.neighbours.map((n) => [n.pubKeyPrefixHex, n.snrDb])).toEqual([
      ['555555555555', 7],
      ['444444444444', 4.5],
      ['333333333333', 2],
      ['222222222222', -0.5],
      ['111111111111', -3],
    ]);
  });

  it('neighbours: a zero-hop advert heard by Hilltop becomes a neighbour (rpt:650-661)', async () => {
    const e = await setup(kind, { ridge: {} });
    e.ridge?.advert({ flood: false });
    await e.advance(1000);
    await login(e, '');
    const page = await outcome(e, e.session.repeaterRequestNeighbours(e.key(e.rpt)));
    expect(page.ok?.neighbours.map((n) => [n.pubKeyPrefixHex, n.snrDb])).toEqual([
      [toHex(e.ridge?.publicKey.slice(0, 6) ?? new Uint8Array()), -2.75], // meshcore-ts asks for 6-byte prefixes
    ]);
  });

  it('ACL: admin gets the list (6-byte prefix + permissions); a guest gets silence → timeout (rpt:252-275)', async () => {
    const e = await setup(kind, { rpt: { guestPassword: 'guest' } });
    e.rpt.grant(e.alice.publicKey, 'read-write');
    await login(e, 'guest');
    const denied = await outcome(e, e.session.repeaterRequestAcl(e.key(e.rpt)));
    expect(denied.err?.message).toMatch(/timed out/);

    await login(e, 'hunter2');
    const acl = await outcome(e, e.session.repeaterRequestAcl(e.key(e.rpt)));
    expect(acl.ok?.map((a) => [a.pubKeyPrefixHex, a.role]).sort()).toEqual(
      [
        [toHex(e.alice.publicKey.slice(0, 6)), 'readWrite'],
        [toHex(e.radio.publicKey.slice(0, 6)), 'admin'],
      ].sort(),
    );
  });

  it('owner: anon OWNER (no login) and the login-gated GET_OWNER_INFO; `set owner.info` changes both (rpt:165-182, :376-386)', async () => {
    const e = await setup(kind, { rpt: { owner: 'Ops|ops@example.com' } });
    const anon = await outcome(e, e.session.repeaterRequestOwnerInfo(e.key(e.rpt)));
    expect(anon.ok).toEqual({ firmwareVersion: '', nodeName: 'Hilltop', ownerInfo: 'Ops\nops@example.com' });

    await login(e, 'hunter2');
    expect((await outcome(e, e.session.repeaterSendCli(e.key(e.rpt), 'set owner.info Net|net@example.com'))).ok).toBe('OK');
    const req = await outcome(e, e.session.sendBinaryRequest(e.key(e.rpt), Buffer.from([0x07])));
    // "<fw version>\n<name>\n<owner>", AES zero padding after it
    expect(req.ok?.toString('utf8').replace(/\0+$/, '')).toBe('v1.18.0\nHilltop\nNet\nnet@example.com');
  });

  it('anon REGIONS / BASIC answer only a direct request; a flooded one gets no reply (rpt:147-209, :585-600)', async () => {
    const e = await setup(kind, { rpt: { regions: ['us-west', { name: 'sea', parent: 'us-west' }] } });
    const kinds: [string, boolean][] = [];
    e.rpt.on('anonRequest', (ev) => kinds.push([ev.kind, ev.replied]));

    // flooded typed anon request: a second (raw) client sends SEND_ANON_REQ while the contact has no out-path
    const raw = e.radio.connectInProcess();
    const t0 = e.world.clock.now();
    await raw.send(encodeCommand({ type: 'SEND_ANON_REQ', publicKey: e.rpt.publicKey, data: Uint8Array.of(1, 0, 0, 0, 0) }));
    await e.advance(3000);
    expect(air(e, t0)).toEqual([['radio', 'ANON_REQ', 'FLOOD']]);
    expect(kinds).toEqual([['regions', false]]); // heard and decrypted, not answered
    raw.close();

    // meshcore-ts sends typed anon requests direct (temporary zero-hop path) with a reply path
    const regions = await outcome(e, e.session.repeaterRequestRegions(e.key(e.rpt)));
    expect(regions.ok).toBe('*,us-west,sea');
    const clock = await outcome(e, e.session.repeaterRequestClock(e.key(e.rpt)));
    expect(e.rpt.rtc.now() - (clock.ok ?? 0)).toBeLessThanOrEqual(1); // RTC when the reply was built
    expect(kinds).toEqual([
      ['regions', false],
      ['regions', true],
      ['basic', true],
    ]);
    expect(e.world.warnings).toEqual([]);
  });

  it('keep-alive: REQ_TYPE_KEEP_ALIVE has no handler in firmware → no reply, the client times out (rpt:376)', async () => {
    const e = await setup(kind);
    await login(e, '');
    const reqs: [number, boolean][] = [];
    e.rpt.on('request', (ev) => reqs.push([ev.reqType, ev.replied]));
    const t0 = e.world.clock.now();
    const res = await outcome(e, e.session.sendBinaryRequest(e.key(e.rpt), Buffer.from([0x02]), { timeoutMs: 5000 }));
    expect(res.err?.message).toMatch(/timed out after 5000ms/);
    expect(reqs).toEqual([[0x02, false]]);
    expect(air(e, t0)).toEqual([['radio', 'REQ', 'DIRECT']]);
    expect(e.radio.state.hasConnectionTo(e.rpt.publicKey)).toBe(false); // the login reply's keep-alive interval is 0: no connection
  });

  describe('CLI', () => {
    it('round trip: CLI_DATA DM → reply DM → MSG_WAITING → GET_NEXT_MSG → CONTACT_MSG_RECV_V3 txt type CLI_DATA (rpt:702-764)', async () => {
      const e = await setup(kind);
      await login(e, 'hunter2');
      const t0 = e.world.clock.now();
      const res = await outcome(e, e.session.repeaterSendCli(e.key(e.rpt), 'ver'));
      expect(res.ok).toBe('v1.18.0 (Build: 15 Oct 2026)');
      await e.advance(500); // the session's follow-up SYNC_NEXT_MESSAGE → NO_MORE_MESSAGES
      // 300 ms each way on air + 600 ms CLI_REPLY_DELAY, then meshcore-ts pulls after its 250 ms back-off
      expect(air(e, t0)).toEqual([
        ['radio', 'TXT_MSG', 'DIRECT'],
        ['hilltop', 'TXT_MSG', 'DIRECT'],
      ]);
      const seq = e.radio.frames.filter((f) => f.at >= t0).map((f) => `${f.dir}:${f.type}`);
      const i = seq.indexOf('out:MSG_WAITING');
      expect(i).toBeGreaterThan(-1);
      expect(seq.slice(i)).toEqual(
        expect.arrayContaining(['in:SYNC_NEXT_MESSAGE', 'out:CONTACT_MSG_RECV_V3', 'out:NO_MORE_MESSAGES']),
      );
      expect(out(e, 'CONTACT_MSG_RECV_V3', t0)).toEqual([
        expect.objectContaining({
          txtType: 1, // TXT_TYPE_CLI_DATA
          text: 'v1.18.0 (Build: 15 Oct 2026)',
          pathLen: 0xff, // direct packet (fw: companion_radio-MyMesh.cpp:453)
          pubKeyPrefix: e.rpt.publicKey.slice(0, 6),
        }),
      ]);
      // the session matched it as a CLI reply, not a chat message
      expect(e.session.state.getMessagesForKey(e.key(e.rpt))).toEqual([]);
      expect(e.world.warnings).toEqual([]);
    });

    it('only admins: a read-write client gets no CLI reply (rpt:704)', async () => {
      const e = await setup(kind);
      e.rpt.grant(e.radio.publicKey, 'read-write');
      await login(e, '');
      const res = await outcome(e, e.session.repeaterSendCli(e.key(e.rpt), 'ver', { timeoutMs: 5000 }));
      expect(res.err?.message).toMatch(/timed out/);
    });

    it('overrides: fixed reply, function with runDefault(), null = no reply; get/set share state with the relay', async () => {
      const e = await setup(kind);
      e.rpt.onCli('ver', 'v9.9.9 (Build: today)');
      e.rpt.on('cli', 'get name', (_args, ctx) => `${ctx.runDefault() ?? ''} (mocked)`);
      e.rpt.onCli('neighbors', null);
      await login(e, 'hunter2');
      const k = e.key(e.rpt);
      expect((await outcome(e, e.session.repeaterSendCli(k, 'ver'))).ok).toBe('v9.9.9 (Build: today)');
      expect((await outcome(e, e.session.repeaterSendCli(k, 'get name'))).ok).toBe('> Hilltop (mocked)');
      expect((await outcome(e, e.session.repeaterSendCli(k, 'neighbors', { timeoutMs: 5000 }))).err?.message).toMatch(
        /timed out/,
      );
      expect((await outcome(e, e.session.repeaterSendCli(k, 'set repeat off'))).ok).toBe('OK - repeat is now OFF');
      expect(e.rpt.disableForward).toBe(true);
      expect((await outcome(e, e.session.repeaterSendCli(k, 'bogus'))).ok).toBe('Unknown command');
    });
  });

  it('reboot: no CLI reply, silent while offline, zero-hop advert 16 s after boot, then answers again (rpt main.cpp:119)', async () => {
    const e = await setup(kind);
    await login(e, 'hunter2');
    const statuses: unknown[] = [];
    e.session.events.on('repeaterStatus', (s) => statuses.push(s));
    const t0 = e.world.clock.now();
    expect((await outcome(e, e.session.repeaterSendCli(e.key(e.rpt), 'reboot', { expectReply: false }))).ok).toBe('');
    await e.advance(1000); // the command is delivered after 300 ms; the repeater is now offline for 5 s
    expect(e.rpt.isOnline).toBe(false);
    await outcome(e, e.session.sendStatusReq(e.key(e.rpt)));
    await e.advance(3000);
    expect(statuses).toEqual([]);

    await e.until(() => out(e, 'ADVERT', t0).length > 0, 30_000);
    const advert = e.world.onAir.find((o) => o.at >= t0 && o.from === 'hilltop' && o.payloadType === 'ADVERT');
    expect(advert?.routeType).toBe('DIRECT'); // zero-hop
    expect((advert?.at ?? 0) - t0).toBeGreaterThanOrEqual(5300 + 16_000);
    expect(out(e, 'ADVERT', t0)).toEqual([expect.objectContaining({ publicKey: e.rpt.publicKey })]);

    // the admin entry was persisted (ACL lazy write), so status works after the reboot without a new login
    await outcome(e, e.session.sendStatusReq(e.key(e.rpt)));
    await e.until(() => statuses.length > 0, 5000);
    const uptime = (statuses[0] as { fields: { name: string; value: number | string }[] }).fields.find(
      (f) => f.name === 'Uptime',
    )?.value;
    expect(uptime).toMatch(/^1\ds$/);
    expect(e.world.warnings).toEqual([]);
  });

  it('path discovery to Ridge (behind Hilltop) after a guest login: one hop each way (cmp:1651-1678)', async () => {
    const e = await setup(kind, { ridge: {} });
    const ridgeKey = e.key(e.ridge as NonNullable<E2e['ridge']>);
    // a repeater only decrypts REQs from ACL clients, so log in first (firmware: same)
    expect((await outcome(e, e.session.repeaterLogin(ridgeKey, ''))).ok).toMatchObject({ effective: 'flood' });
    const res = await outcome(e, e.session.sendPathDiscoveryReq(ridgeKey));
    const hop = toHex(e.rpt.publicKey.slice(0, 1));
    expect(res.ok).toMatchObject({ outHops: 1, outPathHex: hop, inHops: 1, inPathHex: hop });
    expect(e.world.warnings).toEqual([]);
  });

  it('trace Hilltop → Ridge → Hilltop: per-hop SNR, final SNR, tag and auth code (cmp:855-881)', async () => {
    const e = await setup(kind, { ridge: {} });
    const h = toHex(e.rpt.publicKey.slice(0, 1));
    const r = toHex(e.ridge?.publicKey.slice(0, 1) ?? new Uint8Array());
    const t0 = e.world.clock.now();
    const res = await outcome(e, e.session.repeaterTracePath({ tag: 0x1234, authCode: 7, pathHex: h + r + h }));
    expect(res.ok).toEqual({
      tagHex: '34120000',
      authHex: '07000000',
      flags: 0,
      pathHashSize: 1,
      hops: [
        { hashHex: h, snrDb: 9.5 }, // Hilltop heard the radio
        { hashHex: r, snrDb: -2.75 }, // Ridge heard Hilltop
        { hashHex: h, snrDb: -2.75 }, // Hilltop heard Ridge
      ],
      finalSnrDb: 9.5, // the radio heard Hilltop
    });
    expect(air(e, t0)).toEqual([
      ['radio', 'TRACE', 'DIRECT'],
      ['hilltop', 'TRACE', 'DIRECT'],
      ['ridge', 'TRACE', 'DIRECT'],
      ['hilltop', 'TRACE', 'DIRECT'],
    ]);
  });

  it('repeater offline: login, CLI and binary requests all time out on the client; nothing comes back', async () => {
    const e = await setup(kind);
    await login(e, 'hunter2');
    e.rpt.offline();
    const t0 = e.world.clock.now();
    const again = await login(e, 'hunter2');
    expect(again.err?.message).toMatch(/timed out after 20000ms/);
    const cli = await outcome(e, e.session.repeaterSendCli(e.key(e.rpt), 'ver', { timeoutMs: 8000 }));
    expect(cli.err?.message).toMatch(/timed out after 8000ms/);
    const acl = await outcome(e, e.session.repeaterRequestAcl(e.key(e.rpt)));
    expect(acl.err?.message).toMatch(/timed out/);
    expect(air(e, t0).every(([from]) => from === 'radio')).toBe(true);
    expect(e.world.warnings).toEqual([]);
  });
});

describe.each(TRANSPORT_KINDS)('sensor via meshcore-ts over %s', { timeout: E2E_TIMEOUT_MS }, (kind) => {
  it('login (fw level 1, ALERTS_HI|LO|ADMIN), telemetry LPP, avg/min/max series and ACL (snr:143-253, :367-414)', async () => {
    const e = await setup(kind, {
      sensor: {
        battMv: 3900,
        telemetry: [
          { channel: 2, type: 'TEMPERATURE', value: 21.5 },
          { channel: 3, type: 'BAROMETRIC_PRESSURE', value: 1013.2 },
        ],
        series: () => [{ channel: 2, type: 'TEMPERATURE', min: 18.5, max: 24, avg: 21.25 }],
      },
    });
    const sensor = e.sensor as NonNullable<E2e['sensor']>;
    const k = e.key(sensor);
    const wrong = await outcome(e, e.session.repeaterLogin(k, 'nope'));
    expect(wrong.err?.message).toMatch(/timed out/); // silence (snr:404-413)
    const ok = await outcome(e, e.session.repeaterLogin(k, 'password'));
    expect(ok.ok).toMatchObject({ isAdmin: true, aclPermissions: 0xc3, firmwareVerLevel: 1 });

    const snaps: { fields: { channel: number; name: string; value: number | string }[] }[] = [];
    e.session.events.on('repeaterTelemetry', (s) => snaps.push(s));
    await outcome(e, e.session.sendTelemetryReq(k));
    await e.until(() => snaps.length > 0, 5000);
    expect(snaps[0]?.fields.map((f) => [f.channel, f.name, f.value])).toEqual([
      [1, 'Voltage', 3.9],
      [2, 'Temperature', 21.5],
      [3, 'Barometer', 1013.2],
    ]);

    const series = await outcome(e, e.session.repeaterRequestAvgMinMax(k, { startSecsAgo: 3600, endSecsAgo: 0 }));
    // LPPData: temperature 2 bytes ×10, truncated (21.25 → 21.2) (helpers-sensors-LPPDataHelpers.h:68-163)
    expect(series.ok?.series).toEqual([
      expect.objectContaining({ channel: 2, lppType: 0x67, min: 18.5, max: 24, avg: 21.2 }),
    ]);
    expect(sensor.rtc.now() - (series.ok?.nowUnix ?? 0)).toBeLessThanOrEqual(1);

    const acl = await outcome(e, e.session.repeaterRequestAcl(k));
    expect(acl.ok).toEqual([
      expect.objectContaining({ pubKeyPrefixHex: toHex(e.radio.publicKey.slice(0, 6)), permissions: 0xc3 }),
    ]);
    expect(e.world.warnings).toEqual([]);
  });
});

describe('fw-1.17 profile', { timeout: E2E_TIMEOUT_MS }, () => {
  it('meshcore-ts sees v1.17.1; repeater login and CLI_DATA admin still work (1.17 repeater uses the 1.18 CLI text)', async () => {
    const e = await setup('in-process', { profile: 'fw-1.17' });
    expect(e.session.state.getDeviceInfo()).toMatchObject({ firmwareVerCode: 13, firmwareVersion: 'v1.17.1' });
    const res = await login(e, 'hunter2');
    expect(res.ok).toMatchObject({ isAdmin: true, firmwareVerLevel: 2 });
    expect((await outcome(e, e.session.repeaterSendCli(e.key(e.rpt), 'get name'))).ok).toBe('> Hilltop');
  });
});
