/**
 * Radio Tier-2 remote commands and receivers, unit level (makeTestContext): handlers/remote.ts
 * (fw: companion_radio-MyMesh.cpp:1118-1131, :1198-1240, :1557-1760, :1813-1838, :2015-2057;
 * helpers-BaseChatMesh.cpp:538-567, :603-715) and receive/remote.ts (fw: companion_radio-MyMesh.cpp:639-777,
 * :810-881; helpers-BaseChatMesh.cpp:311-338), plus the PATH-embedded RESPONSE case (receive/path.ts).
 */
import { describe, expect, it } from 'vitest';
import { decodeCommand, decodeFrame, type Frame } from '../../src/codec/index.js';
import { COMPANION_LIMITS, ERR_CODE, PUSH, TELEM_MODE } from '../../src/constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, REQ_TYPE, ROUTE_TYPE, TELEM_PERM } from '../../src/constants/packet.js';
import { channelHash, groupDecrypt, PUBLIC_CHANNEL } from '../../src/crypto/channel.js';
import { macThenDecrypt } from '../../src/crypto/cipher.js';
import { sharedSecret } from '../../src/crypto/ecdh.js';
import { createIdentity } from '../../src/crypto/identity.js';
import type { InboundPacket, PathRecv, ResolvedChannel } from '../../src/mesh/types.js';
import { encodePacket, type Packet } from '../../src/packet/packet.js';
import { decodeAnonReq, decodeDatagram, decodeGroup } from '../../src/packet/payloads/datagram.js';
import { decodePathPlain } from '../../src/packet/plain/path.js';
import { FW_1_17_PROFILE } from '../../src/profiles/index.js';
import { handlers as contactHandlers } from '../../src/radio/handlers/contacts.js';
import { handlers } from '../../src/radio/handlers/remote.js';
import { receivers } from '../../src/radio/receive/index.js';
import { telemetryPermissions } from '../../src/radio/receive/remote.js';
import { calcDirectTimeoutMillis, calcFloodTimeoutMillis, RETURN_PATH_RETRY_DELAY } from '../../src/radio/receive/shared.js';
import { RadioState } from '../../src/radio/state.js';
import type { ContactEntry } from '../../src/radio/types.js';
import { ByteWriter, toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { makeTestContext, type TestHarness } from './helpers/context.js';

const prng = createPrng(11);
const rpt = createIdentity(prng.fork('rpt'));
const other = createIdentity(prng.fork('other'));
const PUBLIC: ResolvedChannel = { name: 'Public', secret: PUBLIC_CHANNEL.secret, hash: channelHash(PUBLIC_CHANNEL.secret) };

const u32 = (b: Uint8Array, o = 0) =>
  ((b[o] as number) | ((b[o + 1] as number) << 8) | ((b[o + 2] as number) << 16) | ((b[o + 3] as number) << 24)) >>> 0;
const rptPrefix = u32(rpt.publicKey);

function withRpt(h: TestHarness, init: Partial<ContactEntry> = {}): ContactEntry {
  const c = RadioState.newContact(rpt.publicKey.slice(), { name: 'Hilltop', type: ADV_TYPE.REPEATER, ...init });
  h.state.contacts.push(c);
  return c;
}

/** Run a handler with a typed command. */
function run(h: TestHarness, cmd: Parameters<NonNullable<(typeof handlers)[keyof typeof handlers]>>[0]): void {
  // biome-ignore lint/suspicious/noExplicitAny: dispatch by the command's own type
  (handlers as any)[cmd.type](cmd, h.ctx);
}

function inbound(
  o: { routeType?: Packet['routeType']; payloadType?: number; path?: Uint8Array; snr?: number; payload?: Uint8Array } = {},
): InboundPacket {
  const packet: Packet = {
    routeType: o.routeType ?? ROUTE_TYPE.DIRECT,
    payloadType: o.payloadType ?? PAYLOAD_TYPE.RESPONSE,
    payloadVersion: 0,
    pathHashSize: 1,
    path: o.path ?? new Uint8Array(0),
    payload: o.payload ?? new Uint8Array(20),
  };
  let dnr = false;
  return {
    packet,
    raw: encodePacket(packet),
    rx: { snr: o.snr ?? 6.25, rssi: -80, from: 'x', at: 0 },
    markDoNotRetransmit: () => {
      dnr = true;
    },
    get doNotRetransmit() {
      return dnr;
    },
  };
}

/** Block-padded plaintext like `Utils::MACThenDecrypt` returns. */
function padded(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(b.length / 16) * 16);
  out.set(b);
  return out;
}

/** Decrypt a radio → rpt datagram (REQ / RESPONSE / TXT_MSG) as the repeater would. */
function openFromRadio(h: TestHarness, packet: Packet, peer = rpt): Uint8Array {
  const d = decodeDatagram(packet.payload);
  expect(d.destHash).toBe(peer.publicKey[0]);
  expect(d.srcHash).toBe(h.identity.publicKey[0]);
  const plain = macThenDecrypt(sharedSecret(peer, h.identity.publicKey), d.macAndData);
  if (!plain) throw new Error('MAC failed');
  return plain;
}

function openAnonFromRadio(h: TestHarness, packet: Packet, peer = rpt): Uint8Array {
  const d = decodeAnonReq(packet.payload);
  expect(d.destHash).toBe(peer.publicKey[0]);
  expect(d.senderPublicKey).toEqual(h.identity.publicKey);
  const plain = macThenDecrypt(sharedSecret(peer, h.identity.publicKey), d.macAndData);
  if (!plain) throw new Error('MAC failed');
  return plain;
}

function respond(h: TestHarness, c: ContactEntry, data: Uint8Array, ib = inbound()): void {
  receivers.peerData?.RESPONSE?.(h.ctx, ib, c, h.ctx.sharedSecret(c), data);
}

/** A repeater login OK reply body (fw: simple_repeater-MyMesh.cpp:126-143). */
function loginOk(o: { ts?: number; keepAlive?: number; admin?: number; perms?: number; level?: number } = {}): Uint8Array {
  return new ByteWriter(13)
    .u32(o.ts ?? 1_767_225_700)
    .u8(0) // RESP_SERVER_LOGIN_OK
    .u8(o.keepAlive ?? 0)
    .u8(o.admin ?? 1)
    .u8(o.perms ?? 3)
    .bytes(Uint8Array.of(9, 8, 7, 6))
    .u8(o.level ?? 2)
    .finish();
}

// =============================================================================================
// Handlers
// =============================================================================================

describe('SEND_LOGIN (fw: companion_radio-MyMesh.cpp:1577-1597, helpers-BaseChatMesh.cpp:603-636)', () => {
  it('unknown key → ERR NOT_FOUND, nothing sent', () => {
    const h = makeTestContext();
    run(h, { type: 'SEND_LOGIN', publicKey: rpt.publicKey, password: 'x' });
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.NOT_FOUND }]);
    expect(h.transmits).toHaveLength(0);
  });

  it('flood ANON_REQ {nowUnique, password ≤ 15 bytes}; pending_login = key prefix; SENT tag = prefix', () => {
    const h = makeTestContext({ airtimeMs: 100 });
    withRpt(h);
    h.state.pending.req = 77;
    run(h, { type: 'SEND_LOGIN', publicKey: rpt.publicKey, password: 'hunter2-is-a-long-password' });
    expect(h.replies).toEqual([
      { type: 'SENT', isFlood: true, expectedAck: rptPrefix, estTimeoutMs: calcFloodTimeoutMillis(100) },
    ]);
    expect(h.state.pending).toEqual({ login: rptPrefix, status: 0, telemetry: 0, discovery: 0, req: 0 });
    const t = h.transmits[0];
    expect(t?.route).toEqual({ route: 'flood' });
    expect(t?.packet.payloadType).toBe(PAYLOAD_TYPE.ANON_REQ);
    const plain = openAnonFromRadio(h, t?.packet as Packet);
    expect(new TextDecoder().decode(plain.subarray(4, 4 + 15))).toBe('hunter2-is-a-lo'); // fw: bcm:615 max 15
    expect(plain[19]).toBe(0); // padding — nothing after the 15 bytes
    expect(u32(plain)).toBeGreaterThan(0);
  });

  it('room server: sync_since after the timestamp; direct along a known out-path', () => {
    const h = makeTestContext({ airtimeMs: 100 });
    withRpt(h, { type: ADV_TYPE.ROOM, syncSince: 0x01020304, outPathLen: 1, outPath: Uint8Array.of(0xaa) });
    run(h, { type: 'SEND_LOGIN', publicKey: rpt.publicKey, password: 'pw' });
    expect(h.replies[0]).toMatchObject({ isFlood: false, estTimeoutMs: calcDirectTimeoutMillis(100, 1) });
    expect(h.transmits[0]?.route).toEqual({ route: 'direct', outPath: Uint8Array.of(0xaa), outPathLen: 1 });
    const plain = openAnonFromRadio(h, h.transmits[0]?.packet as Packet);
    expect(u32(plain, 4)).toBe(0x01020304); // fw: bcm:610
    expect(new TextDecoder().decode(plain.subarray(8, 10))).toBe('pw');
  });

  it('non-UTF-8 password bytes are copied unchanged and cut at 15 bytes (fw: bcm:611-617 strlen + memcpy)', () => {
    const h = makeTestContext({ airtimeMs: 100 });
    withRpt(h);
    // the frame as a client writes it: [26][pub_key][password bytes …] — 0xFF / 0xC3 are not valid UTF-8 here
    const pw = Uint8Array.from([0x61, 0xff, 0x62, 0xc3, ...new Array(14).fill(0x7a)]);
    const frame = Uint8Array.from([26, ...rpt.publicKey, ...pw]);
    const cmd = decodeCommand(frame);
    expect(cmd.type).toBe('SEND_LOGIN');
    run(h, cmd as Parameters<typeof run>[1]);
    const plain = openAnonFromRadio(h, h.transmits[0]?.packet as Packet);
    expect(toHex(plain.subarray(4, 4 + 15))).toBe(toHex(pw.subarray(0, 15)));
    expect(plain[19]).toBe(0); // padding — nothing after the 15 bytes
  });
});

describe('SEND_ANON_REQ (fw: companion_radio-MyMesh.cpp:1599-1628)', () => {
  it('unknown key: transient anon contact, zero-hop direct, tag = plaintext tag, pending_req', () => {
    const h = makeTestContext({ airtimeMs: 50 });
    run(h, { type: 'SEND_ANON_REQ', publicKey: rpt.publicKey, data: Uint8Array.of(3, 0) });
    expect(h.state.anonContacts[0]).toMatchObject({
      publicKey: rpt.publicKey,
      type: ADV_TYPE.NONE,
      outPathLen: 0,
      lastmod: h.rtc.now(),
    });
    expect(h.state.anonContacts[1]).toEqual(RadioState.emptyContactSlot());
    const t = h.transmits[0];
    expect(t?.route).toEqual({ route: 'direct', outPath: new Uint8Array(0), outPathLen: 0 });
    const plain = openAnonFromRadio(h, t?.packet as Packet);
    const tag = u32(plain);
    expect(plain.subarray(4, 6)).toEqual(Uint8Array.of(3, 0));
    expect(h.replies).toEqual([
      { type: 'SENT', isFlood: false, expectedAck: tag, estTimeoutMs: calcDirectTimeoutMillis(50, 0) },
    ]);
    expect(h.state.pending.req).toBe(tag);
    // A second request to the same key reuses the anon slot (lookupContactByPubKey scans the anon slots first).
    run(h, { type: 'SEND_ANON_REQ', publicKey: rpt.publicKey, data: Uint8Array.of(2) });
    expect(h.state.anonContacts[1]).toEqual(RadioState.emptyContactSlot());
  });

  it('known contact: flood when its out-path is unknown', () => {
    const h = makeTestContext();
    withRpt(h);
    run(h, { type: 'SEND_ANON_REQ', publicKey: rpt.publicKey, data: Uint8Array.of(1) });
    expect(h.state.anonContacts).toEqual(RadioState.emptyAnonSlots());
    expect(h.replies[0]).toMatchObject({ type: 'SENT', isFlood: true });
  });

  it('every reserved slot retyped by ADD_UPDATE_CONTACT → ERR TABLE_FULL; no slot is overwritten (fw: :1610, :1626-1627, helpers-BaseChatMesh.cpp:75-86)', () => {
    const h = makeTestContext();
    const keys = Array.from(
      { length: COMPANION_LIMITS.MAX_ANON_CONTACTS },
      (_, i) => createIdentity(prng.fork(`k${i}`)).publicKey,
    );
    for (const publicKey of keys) run(h, { type: 'SEND_ANON_REQ', publicKey, data: Uint8Array.of(1) });
    // saving each anon recipient as a contact updates its reserved slot in place (lookup finds it first, fw: :1330-1336)
    for (const publicKey of keys) {
      contactHandlers.ADD_UPDATE_CONTACT?.(
        {
          type: 'ADD_UPDATE_CONTACT',
          publicKey,
          advType: ADV_TYPE.REPEATER,
          flags: 0,
          outPathLen: OUT_PATH_UNKNOWN,
          outPath: new Uint8Array(0),
          name: 'R',
          lastAdvertTimestamp: 0,
        },
        h.ctx,
      );
    }
    expect(h.state.contacts).toEqual([]);
    expect(h.state.anonContacts.map((c) => c.publicKey)).toEqual(keys);
    h.replies.length = 0;
    h.transmits.length = 0;
    run(h, { type: 'SEND_ANON_REQ', publicKey: rpt.publicKey, data: Uint8Array.of(1) });
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.TABLE_FULL }]);
    expect(h.transmits).toEqual([]);
    expect(h.state.anonContacts.map((c) => c.publicKey)).toEqual(keys);
  });
});

describe('SEND_STATUS_REQ / SEND_TELEMETRY_REQ / SEND_BINARY_REQ / SEND_PATH_DISCOVERY_REQ', () => {
  it('status: 13-byte REQ {tag, GET_STATUS, 0×4, rand4}; pending_status = key prefix (legacy), SENT tag = REQ tag', () => {
    const h = makeTestContext();
    withRpt(h);
    run(h, { type: 'SEND_STATUS_REQ', publicKey: rpt.publicKey });
    const plain = openFromRadio(h, h.transmits[0]?.packet as Packet);
    expect(plain[4]).toBe(REQ_TYPE.GET_STATUS);
    expect(plain.subarray(5, 9)).toEqual(new Uint8Array(4));
    expect(h.replies[0]).toMatchObject({ type: 'SENT', isFlood: true, expectedAck: u32(plain) });
    expect(h.state.pending).toMatchObject({ status: rptPrefix, req: 0, login: 0 });
  });

  it('unknown keys → ERR NOT_FOUND', () => {
    const h = makeTestContext();
    run(h, { type: 'SEND_STATUS_REQ', publicKey: other.publicKey });
    run(h, { type: 'SEND_TELEMETRY_REQ', publicKey: other.publicKey });
    run(h, { type: 'SEND_BINARY_REQ', publicKey: other.publicKey, data: Uint8Array.of(1) });
    run(h, { type: 'SEND_PATH_DISCOVERY_REQ', publicKey: other.publicKey });
    expect(h.replies).toEqual(Array(4).fill({ type: 'ERR', errCode: ERR_CODE.NOT_FOUND }));
  });

  it('telemetry (remote): GET_TELEMETRY_DATA REQ with a zero mask byte; pending_telemetry = tag', () => {
    const h = makeTestContext();
    withRpt(h);
    run(h, { type: 'SEND_TELEMETRY_REQ', publicKey: rpt.publicKey });
    const plain = openFromRadio(h, h.transmits[0]?.packet as Packet);
    expect(plain[4]).toBe(REQ_TYPE.GET_TELEMETRY_DATA);
    expect(plain[5]).toBe(0);
    expect(h.state.pending.telemetry).toBe(u32(plain));
  });

  it('telemetry (self, frame length 4): TELEMETRY_RESPONSE now with the radio voltage on channel 1 (fw: :1700-1719)', () => {
    const h = makeTestContext();
    h.state.battery.mv = 4100;
    run(h, { type: 'SEND_TELEMETRY_REQ' });
    // LPP: ch 1, LPP_VOLTAGE (116), u16 BE (uint16_t)(4.1f * 100) = 410 (fw: helpers-sensors-LPPDataHelpers.h:255-261)
    expect(h.replies).toEqual([
      { type: 'TELEMETRY_RESPONSE', pubKeyPrefix: h.identity.publicKey.slice(0, 6), lpp: Uint8Array.of(1, 116, 0x01, 0x9a) },
    ]);
    expect(h.transmits).toHaveLength(0);
  });

  it('binary: tag ‖ data; > MAX_PACKET_PAYLOAD - 16 bytes → ERR TABLE_FULL with pendings untouched', () => {
    const h = makeTestContext();
    withRpt(h);
    h.state.pending.status = 5;
    run(h, { type: 'SEND_BINARY_REQ', publicKey: rpt.publicKey, data: new Uint8Array(169).fill(1) });
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.TABLE_FULL }]);
    expect(h.state.pending.status).toBe(5);
    run(h, { type: 'SEND_BINARY_REQ', publicKey: rpt.publicKey, data: Uint8Array.of(6, 0, 1, 0, 0, 0, 0) });
    const plain = openFromRadio(h, h.transmits[0]?.packet as Packet);
    expect(plain.subarray(4, 11)).toEqual(Uint8Array.of(6, 0, 1, 0, 0, 0, 0));
    expect(h.state.pending).toMatchObject({ req: u32(plain), status: 0 });
    expect(h.replies[1]).toMatchObject({ type: 'SENT', expectedAck: u32(plain) });
  });

  it('path discovery: forced flood even with a known out-path; REQ {tag, 3, ~BASE, 0×3, rand4}; out-path kept', () => {
    const h = makeTestContext({ airtimeMs: 100 });
    const c = withRpt(h, { outPathLen: 1, outPath: Uint8Array.of(0x42) });
    run(h, { type: 'SEND_PATH_DISCOVERY_REQ', publicKey: rpt.publicKey });
    expect(h.transmits[0]?.route).toEqual({ route: 'flood' });
    const plain = openFromRadio(h, h.transmits[0]?.packet as Packet);
    expect(Array.from(plain.subarray(4, 9))).toEqual([REQ_TYPE.GET_TELEMETRY_DATA, 0xfe, 0, 0, 0]);
    expect(h.replies[0]).toEqual({
      type: 'SENT',
      isFlood: true,
      expectedAck: u32(plain),
      estTimeoutMs: calcFloodTimeoutMillis(100),
    });
    expect(h.state.pending.discovery).toBe(u32(plain));
    expect(c).toMatchObject({ outPathLen: 1, outPath: Uint8Array.of(0x42) }); // fw: :1665 restored
  });
});

describe('LOGOUT / SEND_TRACE_PATH / SEND_RAW_DATA / SEND_CONTROL_DATA / SEND_CHANNEL_DATA / SEND_RAW_PACKET', () => {
  it('LOGOUT frees the connection slot and always answers OK (fw: :1748-1752)', () => {
    const h = makeTestContext();
    h.state.startConnection(rpt.publicKey, 64, 0, 0);
    run(h, { type: 'LOGOUT', publicKey: rpt.publicKey });
    run(h, { type: 'LOGOUT', publicKey: rpt.publicKey });
    expect(h.replies).toEqual([{ type: 'OK' }, { type: 'OK' }]);
    expect(h.state.hasConnectionTo(rpt.publicKey)).toBe(false);
  });

  it('SEND_TRACE_PATH: direct TRACE, SENT {0, tag, direct timeout for path_len >> path_sz hops} (fw: :1813-1838)', () => {
    const h = makeTestContext();
    const seen: number[] = [];
    h.ctx.airtimeMs = (n) => {
      seen.push(n);
      return 40;
    };
    const path = Uint8Array.of(0xa1, 0xa2, 0xb1, 0xb2); // flags 1 → 2-byte hashes, 2 hops
    run(h, { type: 'SEND_TRACE_PATH', tag: 0xdeadbeef, authCode: 7, flags: 1, path });
    expect(h.transmits[0]?.route).toEqual({ route: 'direct', outPath: path, outPathLen: 4 });
    expect(h.transmits[0]?.packet.payloadType).toBe(PAYLOAD_TYPE.TRACE);
    expect(seen).toEqual([9 + 4 + 2]); // payload (header + appended path) + path_len 0 + 2 (fw: :1828)
    expect(h.replies).toEqual([
      { type: 'SENT', isFlood: false, expectedAck: 0xdeadbeef, estTimeoutMs: calcDirectTimeoutMillis(40, 2) },
    ]);
  });

  it('SEND_RAW_DATA: RAW_CUSTOM direct along the given path; SEND_CONTROL_DATA: zero-hop CONTROL', () => {
    const h = makeTestContext();
    run(h, { type: 'SEND_RAW_DATA', pathLen: 1, path: Uint8Array.of(0x33), payload: Uint8Array.of(1, 2, 3, 4) });
    run(h, { type: 'SEND_CONTROL_DATA', payload: Uint8Array.of(0x81, 9) });
    expect(h.replies).toEqual([{ type: 'OK' }, { type: 'OK' }]);
    expect(h.transmits[0]).toMatchObject({
      route: { route: 'direct', outPath: Uint8Array.of(0x33), outPathLen: 1 },
      packet: { payloadType: PAYLOAD_TYPE.RAW_CUSTOM, payload: Uint8Array.of(1, 2, 3, 4) },
    });
    expect(h.transmits[1]).toMatchObject({
      route: { route: 'zero-hop' },
      packet: { payloadType: PAYLOAD_TYPE.CONTROL, payload: Uint8Array.of(0x81, 9) },
    });
  });

  it('SEND_CHANNEL_DATA: NOT_FOUND before RESERVED type before size; GRP_DATA {type LE, len, data} (fw: :1198-1237)', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    const base = { type: 'SEND_CHANNEL_DATA', pathLen: OUT_PATH_UNKNOWN, path: new Uint8Array(0) } as const;
    run(h, { ...base, channelIdx: 200, dataType: 0, payload: new Uint8Array(1) });
    run(h, { ...base, channelIdx: 0, dataType: 0, payload: new Uint8Array(1) });
    run(h, {
      ...base,
      channelIdx: 0,
      dataType: 0x1234,
      payload: new Uint8Array(COMPANION_LIMITS.MAX_GROUP_DATA_LENGTH + 1),
    });
    run(h, { ...base, channelIdx: 0, dataType: 0x1234, payload: Uint8Array.of(5, 6) });
    run(h, { ...base, channelIdx: 0, dataType: 0xffff, pathLen: 1, path: Uint8Array.of(0x10), payload: Uint8Array.of(7) });
    expect(h.replies).toEqual([
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
      { type: 'ERR', errCode: ERR_CODE.ILLEGAL_ARG },
      { type: 'ERR', errCode: ERR_CODE.ILLEGAL_ARG },
      { type: 'OK' },
      { type: 'OK' },
    ]);
    expect(h.transmits[0]?.route).toEqual({ route: 'flood' });
    expect(h.transmits[1]?.route).toEqual({ route: 'direct', outPath: Uint8Array.of(0x10), outPathLen: 1 });
    const g = decodeGroup(h.transmits[0]?.packet.payload as Uint8Array);
    expect(g.channelHash).toBe(PUBLIC.hash);
    const plain = groupDecrypt(PUBLIC.secret, g.macAndData);
    expect(plain?.subarray(0, 5)).toEqual(Uint8Array.of(0x34, 0x12, 2, 5, 6));
  });

  it('SEND_RAW_PACKET answers OK (packet goes on air as given through the world)', () => {
    const h = makeTestContext();
    run(h, { type: 'SEND_RAW_PACKET', priority: 0, packet: Uint8Array.of(0x05, 0x00, 1, 2) });
    expect(h.replies).toEqual([{ type: 'OK' }]);
  });
});

describe('RUN_CLI_COMMAND (fw: companion_radio-MyMesh.cpp:1118-1131, :2079-2211)', () => {
  it('ver / board / get name / unknown with a reflected prefix / reboot (no reply)', () => {
    const h = makeTestContext();
    for (const command of ['ver', 'board', 'get name', 'AB|bogus', 'nope', 'reboot']) {
      run(h, { type: 'RUN_CLI_COMMAND', command });
    }
    expect(h.replies).toEqual([
      { type: 'CLI_REPLY', reply: `${h.ctx.profile.fwVersion} (Build: ${h.ctx.profile.buildDate})` },
      { type: 'CLI_REPLY', reply: h.ctx.profile.manufacturer },
      { type: 'CLI_REPLY', reply: `> ${h.state.prefs.nodeName}` },
      { type: 'CLI_REPLY', reply: 'AB|Unknown command' },
      { type: 'CLI_REPLY', reply: 'Unknown command' },
    ]);
    expect(h.rebooted).toBe(1);
  });
});

// =============================================================================================
// RESPONSE receiver
// =============================================================================================

describe('onContactResponse (fw: companion_radio-MyMesh.cpp:690-777)', () => {
  it('login OK: LOGIN_SUCCESS {is_admin, prefix, server ts, ACL perms, FW level}; keep-alive → connection', () => {
    const h = makeTestContext();
    const c = withRpt(h);
    h.state.pending.login = rptPrefix;
    respond(h, c, padded(loginOk({ ts: 0x11223344, keepAlive: 4, admin: 1, perms: 3, level: 2 })));
    expect(h.pushes).toEqual([
      {
        type: 'LOGIN_SUCCESS',
        permissions: 1,
        pubKeyPrefix: rpt.publicKey.slice(0, 6),
        serverTimestamp: 0x11223344,
        aclPermissions: 3,
        fwVerLevel: 2,
      },
    ]);
    expect(h.state.pending.login).toBe(0);
    expect(h.state.hasConnectionTo(rpt.publicKey)).toBe(true);
    const conn = h.state.connections.find((x) => x.keepAliveMs > 0);
    expect(conn).toMatchObject({ keepAliveMs: 64_000, nextPing: h.clock.now() + 64_000, lastActivity: h.rtc.now() });
  });

  it('keep-alive 0 → no connection; legacy "OK" → short LOGIN_SUCCESS; other → LOGIN_FAIL', () => {
    const h = makeTestContext();
    const c = withRpt(h);
    h.state.pending.login = rptPrefix;
    respond(h, c, padded(loginOk({ keepAlive: 0 })));
    expect(h.state.hasConnectionTo(rpt.publicKey)).toBe(false);
    h.state.pending.login = rptPrefix;
    respond(h, c, padded(new ByteWriter(6).u32(1).bytes(new TextEncoder().encode('OK')).finish()));
    h.state.pending.login = rptPrefix;
    respond(h, c, padded(new ByteWriter(5).u32(1).u8(9).finish()));
    expect(h.pushes.slice(1)).toEqual([
      { type: 'LOGIN_SUCCESS', permissions: 0, pubKeyPrefix: rpt.publicKey.slice(0, 6) },
      { type: 'LOGIN_FAIL', pubKeyPrefix: rpt.publicKey.slice(0, 6) },
    ]);
  });

  it('a login reply from another key does not match pending_login (prefix compare)', () => {
    const h = makeTestContext();
    const c = withRpt(h);
    h.state.pending.login = u32(other.publicKey);
    const data = padded(loginOk());
    respond(h, c, data);
    expect(h.state.pending.login).toBe(u32(other.publicKey));
    // fw-1.18: falls through to the "unknown response" BINARY_RESPONSE with the whole data (fw: :762-775)
    expect(h.pushes).toEqual([{ type: 'BINARY_RESPONSE', tag: u32(data), data: data.slice(4) }]);
  });

  it('status by key prefix (legacy); telemetry / binary by tag; data after the tag copied as is', () => {
    const h = makeTestContext();
    const c = withRpt(h);
    h.state.pending.status = rptPrefix;
    const status = padded(new ByteWriter(8).u32(99).u32(0xcafe).finish());
    respond(h, c, status);
    h.state.pending.telemetry = 1234;
    respond(
      h,
      c,
      padded(
        new ByteWriter(8)
          .u32(1234)
          .bytes(Uint8Array.of(1, 116, 1, 0x9a))
          .finish(),
      ),
    );
    h.state.pending.req = 555;
    respond(h, c, padded(new ByteWriter(6).u32(555).u16(0xbeef).finish()));
    expect(h.pushes).toEqual([
      { type: 'STATUS_RESPONSE', pubKeyPrefix: rpt.publicKey.slice(0, 6), status: status.slice(4) },
      {
        type: 'TELEMETRY_RESPONSE',
        pubKeyPrefix: rpt.publicKey.slice(0, 6),
        lpp: padded(
          new ByteWriter(8)
            .u32(1234)
            .bytes(Uint8Array.of(1, 116, 1, 0x9a))
            .finish(),
        ).slice(4),
      },
      { type: 'BINARY_RESPONSE', tag: 555, data: padded(new ByteWriter(6).u32(555).u16(0xbeef).finish()).slice(4) },
    ]);
    expect(h.state.pending).toEqual({ login: 0, status: 0, telemetry: 0, discovery: 0, req: 0 });
  });

  it('unmatched responses: whole data pushed on fw-1.18, dropped on fw-1.17 (unhandledResponsePush)', () => {
    const h = makeTestContext();
    const c = withRpt(h);
    h.state.pending.req = 1;
    respond(h, c, padded(Uint8Array.of(9, 9, 9, 9, 9)));
    const h17 = makeTestContext({ profile: FW_1_17_PROFILE });
    const c17 = withRpt(h17);
    h17.state.pending.req = 1;
    respond(h17, c17, padded(Uint8Array.of(9, 9, 9, 9, 9)));
    expect(h17.pushes).toEqual([]);
    expect(h.pushes).toEqual([
      { type: 'BINARY_RESPONSE', tag: 0x09090909, data: padded(Uint8Array.of(9, 9, 9, 9, 9)).slice(4) },
    ]);
    expect(h.state.pending.req).toBe(1);
  });

  it('flooded RESPONSE from a contact with a known out-path → reciprocal path retry after 3 s (bcm:333-336)', () => {
    const h = makeTestContext();
    const c = withRpt(h, { outPathLen: 1, outPath: Uint8Array.of(0x77) });
    h.state.pending.req = 8;
    respond(
      h,
      c,
      padded(new ByteWriter(5).u32(8).u8(1).finish()),
      inbound({ routeType: ROUTE_TYPE.FLOOD, path: Uint8Array.of(0x77) }),
    );
    expect(h.transmits).toHaveLength(1);
    expect(h.transmits[0]?.route).toEqual({
      route: 'direct',
      outPath: Uint8Array.of(0x77),
      outPathLen: 1,
      delayMs: RETURN_PATH_RETRY_DELAY,
    });
    expect(h.transmits[0]?.packet.payloadType).toBe(PAYLOAD_TYPE.PATH);
    // direct response, or unknown out-path → no retry
    const h2 = makeTestContext();
    const c2 = withRpt(h2);
    respond(h2, c2, padded(Uint8Array.of(1, 2, 3, 4, 5)), inbound({ routeType: ROUTE_TYPE.FLOOD }));
    expect(h2.transmits).toHaveLength(0);
  });

  it('PATH with an embedded login RESPONSE: out-path stored, PATH_UPDATED, then LOGIN_SUCCESS; no retry (bcm:353-368)', () => {
    const h = makeTestContext();
    const c = withRpt(h);
    h.state.pending.login = rptPrefix;
    const extra = loginOk({ keepAlive: 2 });
    const path: PathRecv = { pathLen: 1, path: Uint8Array.of(0x5e), extraType: PAYLOAD_TYPE.RESPONSE, extra };
    const ib = inbound({ routeType: ROUTE_TYPE.FLOOD, payloadType: PAYLOAD_TYPE.PATH, path: Uint8Array.of(0x5e) });
    const reciprocal = receivers.peerPath?.(h.ctx, ib, c, h.ctx.sharedSecret(c), path);
    expect(reciprocal).toBe(true);
    expect(c).toMatchObject({ outPathLen: 1, outPath: Uint8Array.of(0x5e) });
    expect(h.pushes.map((p) => p.type)).toEqual(['PATH_UPDATED', 'LOGIN_SUCCESS']);
    expect(h.pushes[1]).toMatchObject({ serverTimestamp: u32(extra), fwVerLevel: 2 });
    expect(h.transmits).toHaveLength(0);
  });
});

// =============================================================================================
// REQ receiver (onContactRequest)
// =============================================================================================

describe('onContactRequest (fw: companion_radio-MyMesh.cpp:639-688, helpers-BaseChatMesh.cpp:311-330)', () => {
  const req = (tag: number, mask = 0) =>
    padded(new ByteWriter(13).u32(tag).u8(REQ_TYPE.GET_TELEMETRY_DATA).u8(mask).finish());

  it('telemetry ALLOW_ALL, flood request → PATH return with RESPONSE {tag, LPP} after 300 ms', () => {
    const h = makeTestContext({ prefs: { telemetryModes: { base: TELEM_MODE.ALLOW_ALL, loc: 0, env: 0 } } });
    const c = withRpt(h);
    receivers.peerData?.REQ?.(
      h.ctx,
      inbound({ routeType: ROUTE_TYPE.FLOOD, payloadType: PAYLOAD_TYPE.REQ, path: Uint8Array.of(0x21, 0x22) }),
      c,
      h.ctx.sharedSecret(c),
      req(0xabcdef01),
    );
    expect(h.transmits).toHaveLength(1);
    expect(h.transmits[0]?.route).toEqual({ route: 'flood', delayMs: 300 });
    const pkt = h.transmits[0]?.packet as Packet;
    expect(pkt.payloadType).toBe(PAYLOAD_TYPE.PATH);
    const p = decodePathPlain(openFromRadio(h, pkt));
    expect(p.path).toEqual(Uint8Array.of(0x21, 0x22));
    expect(p.extraType).toBe(PAYLOAD_TYPE.RESPONSE);
    expect(p.extra.subarray(0, 8)).toEqual(Uint8Array.of(0x01, 0xef, 0xcd, 0xab, 1, 116, 0x01, 0x9a));
  });

  it('direct request: RESPONSE datagram direct along the out-path (or flood when unknown), 300 ms', () => {
    const h = makeTestContext({ prefs: { telemetryModes: { base: TELEM_MODE.ALLOW_ALL, loc: 0, env: 0 } } });
    const c = withRpt(h, { outPathLen: 1, outPath: Uint8Array.of(0x9) });
    receivers.peerData?.REQ?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.REQ }), c, h.ctx.sharedSecret(c), req(5));
    expect(h.transmits[0]?.route).toEqual({ route: 'direct', outPath: Uint8Array.of(9), outPathLen: 1, delayMs: 300 });
    const plain = openFromRadio(h, h.transmits[0]?.packet as Packet);
    expect(plain.subarray(0, 8)).toEqual(Uint8Array.of(5, 0, 0, 0, 1, 116, 0x01, 0x9a));
  });

  it('no reply: DENY (default), ALLOW_FLAGS without the contact flag, BASE masked out, other request types', () => {
    const cases: [Partial<ContactEntry>, number, number, number][] = [
      [{}, TELEM_MODE.DENY, 0, REQ_TYPE.GET_TELEMETRY_DATA],
      [{ flags: 0 }, TELEM_MODE.ALLOW_FLAGS, 0, REQ_TYPE.GET_TELEMETRY_DATA],
      [{}, TELEM_MODE.ALLOW_ALL, 0x01, REQ_TYPE.GET_TELEMETRY_DATA],
      [{}, TELEM_MODE.ALLOW_ALL, 0, REQ_TYPE.GET_STATUS],
    ];
    for (const [init, base, mask, type] of cases) {
      const h = makeTestContext({ prefs: { telemetryModes: { base, loc: 0, env: 0 } } });
      const c = withRpt(h, init);
      const data = padded(new ByteWriter(6).u32(1).u8(type).u8(mask).finish());
      receivers.peerData?.REQ?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.REQ }), c, h.ctx.sharedSecret(c), data);
      expect(h.transmits).toHaveLength(0);
    }
    // ALLOW_FLAGS with the contact's TELEM_BASE flag (flags >> 1 & BASE) answers.
    const h = makeTestContext({ prefs: { telemetryModes: { base: TELEM_MODE.ALLOW_FLAGS, loc: 0, env: 0 } } });
    const c = withRpt(h, { flags: 0x02 });
    receivers.peerData?.REQ?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.REQ }), c, h.ctx.sharedSecret(c), req(1));
    expect(h.transmits).toHaveLength(1);
  });

  it('permissions for every base/loc/env mode × contact flags, then the inverse mask (fw: companion_radio-MyMesh.cpp:642-664)', () => {
    const { DENY, ALLOW_FLAGS, ALLOW_ALL } = TELEM_MODE;
    const { BASE, LOCATION, ENVIRONMENT } = TELEM_PERM;
    const ALL = BASE | LOCATION | ENVIRONMENT;
    // contact flags: bit 0 = favourite (ignored, cp = flags >> 1), bits 1..3 = BASE/LOCATION/ENVIRONMENT
    const favOnly = 0x01;
    const locFlag = LOCATION << 1;
    const envFlag = ENVIRONMENT << 1;
    const allFlags = (ALL << 1) | 0x01;
    const cases: [{ base: number; loc: number; env: number }, number, number, number][] = [
      [{ base: DENY, loc: DENY, env: DENY }, allFlags, 0, 0],
      [{ base: ALLOW_ALL, loc: ALLOW_ALL, env: ALLOW_ALL }, 0, 0, ALL],
      [{ base: ALLOW_ALL, loc: ALLOW_FLAGS, env: DENY }, locFlag, 0, BASE | LOCATION],
      [{ base: ALLOW_ALL, loc: ALLOW_FLAGS, env: DENY }, favOnly, 0, BASE], // favourite bit is not LOCATION
      [{ base: ALLOW_ALL, loc: DENY, env: ALLOW_FLAGS }, envFlag, 0, BASE | ENVIRONMENT],
      [{ base: ALLOW_ALL, loc: DENY, env: ALLOW_FLAGS }, locFlag, 0, BASE],
      [{ base: DENY, loc: ALLOW_ALL, env: ALLOW_ALL }, 0, 0, LOCATION | ENVIRONMENT], // no BASE → no reply
      [{ base: ALLOW_FLAGS, loc: ALLOW_FLAGS, env: ALLOW_FLAGS }, allFlags, 0, ALL],
      [{ base: ALLOW_FLAGS, loc: ALLOW_FLAGS, env: ALLOW_FLAGS }, allFlags, LOCATION, BASE | ENVIRONMENT], // mask
      [{ base: ALLOW_ALL, loc: ALLOW_ALL, env: ALLOW_ALL }, 0, 0xff, 0],
    ];
    for (const [modes, flags, mask, want] of cases) {
      expect(telemetryPermissions(modes, flags, mask), JSON.stringify({ modes, flags, mask })).toBe(want);
    }
    // loc/env without BASE never answer; with BASE they still answer (the mock board has no sensors to add).
    for (const [base, transmits] of [
      [DENY, 0],
      [ALLOW_ALL, 1],
    ] as const) {
      const h = makeTestContext({ prefs: { telemetryModes: { base, loc: ALLOW_ALL, env: ALLOW_FLAGS } } });
      const c = withRpt(h, { flags: envFlag });
      receivers.peerData?.REQ?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.REQ }), c, h.ctx.sharedSecret(c), req(1));
      expect(h.transmits).toHaveLength(transmits);
    }
  });
});

// =============================================================================================
// TRACE / CONTROL / RAW
// =============================================================================================

describe('TRACE_DATA / CONTROL_DATA / RAW_DATA (fw: companion_radio-MyMesh.cpp:810-881)', () => {
  it('trace: path hashes, per-hop SNRs (path_len >> path_sz), final SNR; only while connected', () => {
    const h = makeTestContext();
    const trace = {
      tag: 42,
      authCode: 9,
      flags: 0,
      pathHashes: Uint8Array.of(0xa1, 0xb2),
      pathSnrs: Uint8Array.of(40, 0xf4), // 10 dB, -3 dB
    };
    receivers.trace?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.TRACE, snr: 2.5 }), trace);
    expect(h.pushes).toEqual([
      {
        type: 'TRACE_DATA',
        flags: 0,
        tag: 42,
        authCode: 9,
        pathHashes: trace.pathHashes,
        pathSnrs: [10, -3],
        finalSnr: 2.5,
      },
    ]);
    h.setConnected(false);
    receivers.trace?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.TRACE }), trace);
    expect(h.pushes).toHaveLength(1);
  });

  it('control: snr, rssi, path_len, payload; raw: snr, rssi, payload', () => {
    const h = makeTestContext();
    receivers.control?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.CONTROL, payload: Uint8Array.of(0x90, 1), snr: -4 }));
    receivers.rawData?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.RAW_CUSTOM, payload: Uint8Array.of(7, 7), snr: 3 }));
    expect(h.pushes).toEqual([
      { type: 'CONTROL_DATA', snr: -4, rssi: -80, pathLen: 0, payload: Uint8Array.of(0x90, 1) },
      { type: 'RAW_DATA', snr: 3, rssi: -80, payload: Uint8Array.of(7, 7) },
    ]);
  });
});

// Pushed raw BINARY_RESPONSE for a < 4-byte unmatched response: code, reserved, data (fw: :769-774).
describe('raw unmatched BINARY_RESPONSE bytes', () => {
  it('is code 0x8C, 0, then the data bytes', () => {
    const h = makeTestContext();
    const frames: Uint8Array[] = [];
    h.ctx.push = (f) => {
      if (f instanceof Uint8Array) frames.push(f);
    };
    const c = withRpt(h);
    respond(h, c, Uint8Array.of(0xaa, 0xbb));
    expect(frames).toEqual([Uint8Array.of(PUSH.BINARY_RESPONSE, 0, 0xaa, 0xbb)]);
    expect(decodeFrame(Uint8Array.of(PUSH.BINARY_RESPONSE, 0, 1, 0, 0, 0, 2), h.ctx.codec) as Frame).toEqual({
      type: 'BINARY_RESPONSE',
      tag: 1,
      data: Uint8Array.of(2),
    });
  });
});
