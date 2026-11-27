/**
 * `Mesh` router: receive pipeline, dedup, flood and direct relays, send* semantics — each checked against
 * the firmware behaviour it ports (fw: Dispatcher.cpp:191-262, Mesh.cpp:41-402, 637-741).
 */
import { describe, expect, it } from 'vitest';
import { ADV_TYPE, PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { sharedSecret } from '../../src/crypto/ecdh.js';
import {
  composeAnonLogin,
  composeGroupText,
  composeTextMessage,
  createAck,
  createAdvert,
  createControlData,
  createMultiAck,
  createPathReturn,
  createRawData,
  createSelfAdvert,
  createTrace,
  Mesh,
  plainTextAck,
  resolveChannel,
  SeenTable,
  snrToTraceByte,
} from '../../src/mesh/index.js';
import type { InboundPacket, PathRecv, PeerMatch } from '../../src/mesh/types.js';
import { calculatePacketHash, encodePacket, type Packet } from '../../src/packet/packet.js';
import { encodeAdvertData } from '../../src/packet/payloads/advertData.js';
import { concatBytes, toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { callsOf, decoded, identities, TestNet } from './helpers.js';

const [A, R, B, C, R2] = identities(5);
const TS = 1_767_225_600;
const h = (id: { publicKey: Uint8Array }, n = 1) => id.publicKey.subarray(0, n);

/** a — r — b line (r forwards). */
function line(opts: { rForward?: boolean } = {}) {
  const net = new TestNet(100);
  const a = net.add('a', A);
  const r = net.add('r', R, { forward: opts.rForward ?? true });
  const b = net.add('b', B);
  net.link('a', 'r', 8).link('r', 'b', -3.5);
  return { net, a, r, b };
}

function dm(from = A, to = B, text = 'hello') {
  const c = composeTextMessage({
    self: from,
    recipientPublicKey: to.publicKey,
    secret: sharedSecret(from, to.publicKey),
    timestamp: TS,
    attempt: 0,
    text,
  });
  if (!c) throw new Error('compose failed');
  return c;
}

describe('receive pipeline (fw: Dispatcher.cpp:191-257)', () => {
  it('logs every raw copy before parsing; unparsable copies count as recv errors', () => {
    const net = new TestNet();
    const a = net.add('a', A);
    const seen: string[] = [];
    a.mesh.receive(Uint8Array.of(0xff), { snr: 1, rssi: -50, from: 'x', at: 0 }); // too short
    a.mesh.receive(Uint8Array.of(0xc5, 0x00, 0x01), { snr: 2, rssi: -60, from: 'x', at: 0 }); // version 3
    expect(a.heard).toHaveLength(2);
    expect(a.mesh.stats).toMatchObject({
      rawRecv: 2,
      recvErrors: 2,
      recvFlood: 0,
      recvDirect: 0,
      lastSnr: 2,
      lastRssi: -60,
    });
    const m = new Mesh({
      self: A,
      scheduler: net.clock,
      transmit: () => {},
      hooks: { logRxRaw: () => seen.push('raw'), logRx: () => seen.push('rx') },
    });
    m.receive(encodePacket(createAck(Uint8Array.of(1, 2, 3, 4))), { snr: 0, rssi: 0, from: 'x', at: 0 });
    expect(seen).toEqual(['raw', 'rx']);
    expect(m.stats.recvFlood).toBe(1);
  });
});

describe('flood relay (fw: Mesh.cpp:344-357)', () => {
  it('a repeater appends its hash; the originator hears the relay but dedups it', async () => {
    const { net, a, r, b } = line();
    const post = composeGroupText({ channel: 'Public', timestamp: TS, senderName: 'A', text: 'hi' });
    if (!post) throw new Error('compose failed');
    const ch = resolveChannel('Public');
    const bHooks = net.add('b2', C, {
      hooks: () => ({ searchChannelsByHash: (hash) => (hash === ch.hash ? [{ hash, secret: ch.secret, ref: ch }] : []) }),
    });
    net.link('r', 'b2');
    a.mesh.sendFlood(post);
    await net.run(1000);
    expect(r.sent).toHaveLength(1);
    expect(toHex(r.sent[0]?.path ?? new Uint8Array())).toBe(toHex(h(R)));
    // a hears r's relay: RX-logged, then dropped as a dup (fw: Mesh.cpp:651, 233)
    expect(a.heard).toHaveLength(1);
    expect(a.mesh.stats.floodDups).toBe(1);
    expect(callsOf(a, 'groupData')).toHaveLength(0);
    // b has no channel → no hook; b2 decrypts
    expect(callsOf(b, 'groupData')).toHaveLength(0);
    const g = callsOf(bHooks, 'groupData');
    expect(g).toHaveLength(1);
    expect(g[0]?.inbound?.packet.path).toEqual(h(R));
    expect(r.mesh.stats).toMatchObject({ recvFlood: 1, sentFlood: 1, rawSent: 1 });
  });

  it('keeps the originator path hash size (2-byte hashes)', async () => {
    const { net, a, r, b } = line();
    a.mesh.sendFlood(createAck(Uint8Array.of(9, 9, 9, 9)), { pathHashSize: 2 });
    await net.run(1000);
    const got = decoded(b.heard)[0];
    expect(got?.pathHashSize).toBe(2);
    expect(got?.path).toEqual(h(R, 2));
    expect(r.sent[0]?.pathHashSize).toBe(2);
  });

  it('does not relay without allowPacketForward (fw: Mesh.cpp:14)', async () => {
    const { net, a, r, b } = line({ rForward: false });
    a.mesh.sendFlood(createAck(Uint8Array.of(1, 1, 1, 1)));
    await net.run(1000);
    expect(r.sent).toHaveLength(0);
    expect(b.heard).toHaveLength(0);
  });

  it('honours filterRecvFloodPacket and getRetransmitDelay', async () => {
    const net = new TestNet(100);
    const a = net.add('a', A);
    const r = net.add('r', R, { forward: true, hooks: () => ({ getRetransmitDelay: () => 250 }) });
    const f = net.add('f', R2, { forward: true, hooks: () => ({ filterRecvFloodPacket: () => true }) });
    net.link('a', 'r').link('a', 'f');
    a.mesh.sendFlood(createAck(Uint8Array.of(2, 2, 2, 2)));
    await net.run(340);
    expect(r.sent).toHaveLength(0);
    await net.run(20);
    expect(r.sent).toHaveLength(1);
    expect(f.sent).toHaveLength(0);
    expect(callsOf(f, 'ack')).toHaveLength(0);
  });
});

describe('peer datagrams (fw: Mesh.cpp:130-196)', () => {
  it('delivers a DM to the addressee, which marks it do-not-retransmit; others relay', async () => {
    const net = new TestNet(100);
    const a = net.add('a', A);
    const r = net.add('r', R, { forward: true });
    const b = net.add('b', B, { forward: true });
    const c = net.add('c', C, { forward: true });
    net.link('a', 'r').link('r', 'b').link('r', 'c');
    const { packet } = dm();
    a.mesh.sendFlood(packet);
    await net.run(1000);
    const pd = callsOf(b, 'peerData');
    expect(pd).toHaveLength(1);
    expect(pd[0]?.args[0]).toBe(PAYLOAD_TYPE.TXT_MSG);
    expect((pd[0]?.args[1] as PeerMatch | undefined)?.publicKey).toEqual(A.publicKey);
    expect(pd[0]?.inbound?.doNotRetransmit).toBe(true);
    expect(r.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(0); // addressee does not relay
    expect(c.sent).toHaveLength(1); // c relays (not for it)
    expect(callsOf(c, 'peerData')).toHaveLength(0);
  });

  it('tries every src-hash candidate; unknown sender → no delivery but still relayed', async () => {
    const net = new TestNet(100);
    const a = net.add('a', A);
    const b = net.add('b', B, { forward: true, peers: [C] });
    net.link('a', 'b');
    a.mesh.sendFlood(dm().packet);
    await net.run(500);
    expect(callsOf(b, 'peerData')).toHaveLength(0);
    expect(b.sent).toHaveLength(1);
  });

  it('flood PATH → onPeerPathRecv, then a reciprocal path DIRECT after 500 ms (fw: Mesh.cpp:160-178)', async () => {
    const { net, a, r, b } = line();
    // b → a: path return flooded (b learned the in-path [r] from a's flood)
    const ab = sharedSecret(B, A.publicKey);
    const ret = createPathReturn(
      B,
      A.publicKey,
      ab,
      h(R),
      0x01,
      PAYLOAD_TYPE.ACK,
      Uint8Array.of(1, 2, 3, 4, 0, 5),
      createPrng(1),
    );
    if (!ret) throw new Error('build failed');
    b.mesh.sendFlood(ret);
    await net.run(250); // b→r→a: a has it at t=200
    const pp = callsOf(a, 'peerPath');
    expect(pp).toHaveLength(1);
    const path = pp[0]?.args[1] as PathRecv;
    expect(path).toMatchObject({ pathLen: 1, path: h(R), extraType: PAYLOAD_TYPE.ACK });
    expect(pp[0]?.inbound?.packet.path).toEqual(h(R)); // in-path as heard
    expect(a.sent).toHaveLength(0);
    await net.run(500);
    expect(a.sent).toHaveLength(1);
    const recip = a.sent[0] as Packet;
    expect(recip.payloadType).toBe(PAYLOAD_TYPE.PATH);
    expect(recip.routeType).toBe(ROUTE_TYPE.DIRECT);
    expect(recip.path).toEqual(h(R));
    await net.run(1000);
    // r relayed it directly (removing itself), b got it with an empty path; direct → no further reciprocal
    expect(r.sent.at(-1)?.path.length).toBe(0);
    const bp = callsOf(b, 'peerPath');
    expect(bp).toHaveLength(1);
    expect((bp[0]?.args[1] as PathRecv | undefined)?.path).toEqual(h(R)); // a's in-path from b: [r]
    expect((bp[0]?.args[1] as PathRecv | undefined)?.extraType).toBe(0x0f); // 0xFF dummy, masked
    expect(b.sent.filter((p) => p.payloadType === PAYLOAD_TYPE.PATH)).toHaveLength(1); // only the original
  });
});

describe('direct relay (fw: Mesh.cpp:78-110)', () => {
  it('next hop removes itself; non-next-hops drop it', async () => {
    const net = new TestNet(100);
    const a = net.add('a', A);
    const r = net.add('r', R, { forward: true });
    const x = net.add('x', R2, { forward: true });
    const b = net.add('b', B);
    net.link('a', 'r').link('a', 'x').link('r', 'b');
    a.mesh.sendDirect(dm().packet, h(R), 0x01);
    await net.run(1000);
    expect(x.sent).toHaveLength(0);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]?.path.length).toBe(0);
    expect(callsOf(b, 'peerData')).toHaveLength(1);
    expect(callsOf(b, 'peerData')[0]?.inbound?.packet.routeType).toBe(ROUTE_TYPE.DIRECT);
    expect(r.mesh.stats).toMatchObject({ recvDirect: 1, sentDirect: 1 });
  });

  it('ACK: early onAckRecv at every hearer, relayed with extra multi-ACKs 300 ms apart (fw: Mesh.cpp:79-99, 379-402)', async () => {
    const net = new TestNet(100);
    const a = net.add('a', A);
    const r = net.add('r', R, { forward: true, hooks: () => ({ getExtraAckTransmitCount: () => 1 }) });
    const b = net.add('b', B);
    net.link('a', 'r').link('r', 'b');
    const ack = Uint8Array.of(0x10, 0x20, 0x30, 0x40);
    a.mesh.sendDirect(createAck(ack), h(R), 0x01);
    await net.run(100);
    expect(callsOf(r, 'ack')[0]?.args[0]).toBe(0x40302010); // early ACK (path not finished)
    await net.run(1000);
    expect(r.sent.map((p) => p.payloadType)).toEqual([PAYLOAD_TYPE.MULTIPART, PAYLOAD_TYPE.ACK]);
    expect(r.sent.map((p) => p.path.length)).toEqual([0, 0]);
    const acks = callsOf(b, 'ack');
    expect(acks.map((c) => c.args[0])).toEqual([0x40302010, 0x40302010]); // multipart inner ACK + plain ACK (distinct packet hashes)
  });

  it('multipart ACK is unwrapped and forwarded as ACKs (fw: Mesh.cpp:359-377)', async () => {
    const net = new TestNet(100);
    const a = net.add('a', A);
    const r = net.add('r', R, { forward: true });
    const b = net.add('b', B);
    net.link('a', 'r').link('r', 'b');
    a.mesh.sendDirect(createMultiAck(Uint8Array.of(1, 2, 3, 4), 1), h(R), 0x01);
    await net.run(2000);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]?.payloadType).toBe(PAYLOAD_TYPE.ACK);
    expect(callsOf(b, 'ack').map((c) => c.args[0])).toEqual([0x04030201]);
  });

  it('zero-hop MULTIPART ACK reaches onAckRecv once (fw: Mesh.cpp:300-317)', () => {
    const net = new TestNet();
    const b = net.add('b', B);
    const raw = encodePacket({ ...createMultiAck(Uint8Array.of(5, 6, 7, 8), 0), routeType: ROUTE_TYPE.DIRECT });
    b.mesh.receive(raw, { snr: 0, rssi: 0, from: 'x', at: 0 });
    b.mesh.receive(raw, { snr: 0, rssi: 0, from: 'x', at: 0 });
    expect(callsOf(b, 'ack').map((c) => c.args[0])).toEqual([0x08070605]);
    expect(callsOf(b, 'ack')[0]?.inbound?.packet.payload).toEqual(Uint8Array.of(5, 6, 7, 8));
  });
});

describe('ANON_REQ (fw: Mesh.cpp:197-224)', () => {
  it('derives the secret from the embedded sender key and delivers to the addressee', async () => {
    const { net, a, b } = line();
    const p = composeAnonLogin({ self: A, recipientPublicKey: B.publicKey, timestamp: TS, password: 'hunter2' });
    if (!p) throw new Error('compose failed');
    a.mesh.sendFlood(p);
    await net.run(1000);
    const c = callsOf(b, 'anonData');
    expect(c).toHaveLength(1);
    expect(c[0]?.args[0]).toEqual(sharedSecret(B, A.publicKey));
    expect(c[0]?.args[1]).toEqual(A.publicKey);
    expect(c[0]?.inbound?.doNotRetransmit).toBe(true);
  });
});

describe('ADVERT (fw: Mesh.cpp:252-291)', () => {
  it('verified adverts reach onAdvertRecv and are relayed; own adverts are ignored', async () => {
    const { net, a, r, b } = line();
    const adv = createSelfAdvert(A, { advType: ADV_TYPE.CHAT, name: 'A', timestamp: TS });
    if (!adv) throw new Error('build failed');
    a.mesh.sendFlood(adv);
    await net.run(1000);
    expect(callsOf(r, 'advert')).toHaveLength(1);
    expect(callsOf(b, 'advert')[0]?.args[0]).toMatchObject({ timestamp: TS, publicKey: A.publicKey });
    expect(callsOf(a, 'advert')).toHaveLength(0); // own advert heard back
    expect(a.mesh.stats.floodDups).toBe(0); // ignored before the seen check
  });

  it('forged adverts are dropped and not relayed; long app data is clamped to 32 bytes', async () => {
    const { net, a, r } = line();
    const adv = createAdvert(A, encodeAdvertData({ type: ADV_TYPE.CHAT, name: 'x' }), TS);
    if (!adv) throw new Error('build failed');
    const forged = { ...adv, payload: adv.payload.slice() };
    forged.payload[50] ^= 0x01;
    a.mesh.sendFlood(forged);
    await net.run(500);
    expect(callsOf(r, 'advert')).toHaveLength(0);
    expect(r.sent).toHaveLength(0);
    // 32 signed bytes + 4 trailing bytes: verified over the first 32 (fw: Mesh.cpp:269)
    const app = new Uint8Array(32).fill(0x41);
    app[0] = ADV_TYPE.CHAT;
    const signed = createAdvert(A, app, TS + 1);
    if (!signed) throw new Error('build failed');
    a.mesh.sendFlood({ ...signed, payload: concatBytes(signed.payload, Uint8Array.of(1, 2, 3, 4)) });
    await net.run(500);
    const got = callsOf(r, 'advert');
    expect(got).toHaveLength(1);
    expect((got[0]?.args[0] as { appData: Uint8Array } | undefined)?.appData).toEqual(app);
    expect(r.sent[0]?.payload.length).toBe(signed.payload.length + 4); // relayed unchanged
  });
});

describe('TRACE (fw: Mesh.cpp:42-68)', () => {
  it('each listed hop appends its SNR; the end of the route reaches onTraceRecv', async () => {
    const { net, a, r } = line();
    a.mesh.sendDirect(createTrace(0xabc, 7, 0), h(R), 1);
    await net.run(1000);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]?.path).toEqual(Uint8Array.of(snrToTraceByte(8)));
    const t = callsOf(a, 'trace');
    expect(t).toHaveLength(1);
    expect(t[0]?.args[0]).toMatchObject({
      tag: 0xabc,
      authCode: 7,
      flags: 0,
      pathHashes: h(R),
      pathSnrs: Uint8Array.of(32),
    });
    expect(snrToTraceByte(-3.5)).toBe(0xf2);
    expect(snrToTraceByte(-100)).toBe(0x80);
  });

  it('flood TRACE is not supported by sendFlood (fw: Mesh.cpp:638-641)', () => {
    const { a } = line();
    a.mesh.sendFlood(createTrace(1, 1, 0));
    expect(a.sent).toHaveLength(0);
  });
});

describe('CONTROL / RAW_CUSTOM', () => {
  it('zero-hop CONTROL with bit 7 only; RAW_CUSTOM only direct (fw: Mesh.cpp:70-76, 292-299)', async () => {
    const { net, a, r, b } = line();
    const ctl = createControlData(Uint8Array.of(0x80, 0xff, 1, 2, 3, 4));
    const raw = createRawData(Uint8Array.of(9, 9));
    if (!ctl || !raw) throw new Error('build failed');
    a.mesh.sendZeroHop(ctl);
    a.mesh.sendDirect(ctl, h(R), 1); // hops > 0 → dropped by everyone
    a.mesh.sendZeroHop(raw);
    a.mesh.sendFlood(raw);
    await net.run(1000);
    expect(callsOf(r, 'control')).toHaveLength(1);
    expect(callsOf(r, 'raw')).toHaveLength(1);
    expect(r.sent).toHaveLength(0);
    expect(b.heard).toHaveLength(0);
  });
});

describe('send* (fw: Mesh.cpp:637-741)', () => {
  it('sets route, path and transport codes; marks own packets seen; delays via the scheduler', async () => {
    const net = new TestNet();
    const a = net.add('a', A);
    const ack = createAck(Uint8Array.of(1, 2, 3, 4));
    a.mesh.sendFlood(ack, { transportCodes: [0x1234, 0x5678], pathHashSize: 3 });
    expect(a.sent[0]).toMatchObject({
      routeType: ROUTE_TYPE.TRANSPORT_FLOOD,
      transportCodes: [0x1234, 0x5678],
      pathHashSize: 3,
    });
    expect(a.mesh.seen.wasSeen(ack)).toBe(true);
    a.mesh.sendZeroHop(ack, { transportCodes: [1, 2], delayMs: 50 });
    expect(a.sent).toHaveLength(1);
    await net.run(50);
    expect(a.sent[1]).toMatchObject({
      routeType: ROUTE_TYPE.TRANSPORT_DIRECT,
      transportCodes: [1, 2],
      path: new Uint8Array(0),
    });
    a.mesh.sendDirect(ack, Uint8Array.of(1, 2, 3, 4), 0x42);
    expect(a.sent[2]).toMatchObject({ routeType: ROUTE_TYPE.DIRECT, pathHashSize: 2, path: Uint8Array.of(1, 2, 3, 4) });
    expect(ack.routeType).toBe(ROUTE_TYPE.FLOOD); // caller's packet untouched
    expect(a.mesh.stats).toMatchObject({ rawSent: 3, sentFlood: 1, sentDirect: 2 });
    a.mesh.resetStats();
    expect(a.mesh.stats.rawSent).toBe(0);
  });

  it('TRACE sendDirect appends the route to the payload (fw: Mesh.cpp:698-704)', () => {
    const net = new TestNet();
    const a = net.add('a', A);
    a.mesh.sendDirect(createTrace(5, 6, 0), Uint8Array.of(0xaa, 0xbb), 2);
    expect(a.sent[0]?.payload.subarray(9)).toEqual(Uint8Array.of(0xaa, 0xbb));
    expect(a.sent[0]?.path.length).toBe(0);
  });

  it('drops what firmware cannot send, through logTxFail (fw: Dispatcher.cpp:372-374)', () => {
    const fails: string[] = [];
    const net = new TestNet();
    const a = net.add('a', A, { hooks: () => ({ logTxFail: (_p, reason) => fails.push(reason) }) });
    a.mesh.sendDirect(createAck(Uint8Array.of(1, 2, 3, 4)), new Uint8Array(0), 0xff); // OUT_PATH_UNKNOWN
    a.mesh.sendFlood(createAck(Uint8Array.of(1, 2, 3, 4)), { pathHashSize: 4 as 1 }); // invalid → silently ignored
    a.mesh.sendDirect(createTrace(1, 1, 0), new Uint8Array(180), 180); // payload too long
    expect(a.sent).toHaveLength(0);
    expect(fails).toHaveLength(2);
  });
});

describe('SeenTable (SimpleMeshTables)', () => {
  it('is a circular buffer with dup counters and clear', () => {
    const t = new SeenTable(2);
    const p = (n: number): Packet => createAck(Uint8Array.of(n, 0, 0, 0));
    t.markSeen(p(1));
    t.markSeen(p(2));
    expect(t.wasSeen(p(1))).toBe(true);
    t.markSeen(p(3)); // evicts 1
    expect(t.wasSeen(p(1))).toBe(false);
    expect(t.wasSeen({ ...p(2), routeType: ROUTE_TYPE.DIRECT })).toBe(true);
    expect([t.floodDups, t.directDups]).toEqual([1, 1]);
    t.clear(p(2));
    expect(t.wasSeen(p(2))).toBe(false);
    expect(toHex(calculatePacketHash(p(3)))).toHaveLength(16);
  });
});

describe('reset and refused transmits', () => {
  it('SeenTable.reset forgets every hash and zeroes the counters', () => {
    const t = new SeenTable(4);
    const p = createAck(Uint8Array.of(9, 0, 0, 0));
    t.markSeen(p);
    expect(t.wasSeen(p)).toBe(true);
    t.reset();
    expect(t.wasSeen(p)).toBe(false);
    expect([t.floodDups, t.directDups]).toEqual([0, 0]);
  });

  it('Mesh.reset (reboot) drops queued sends, clears the seen ring and the counters (fw: Dispatcher.cpp:356-378 RAM queue)', async () => {
    const net = new TestNet();
    const a = net.add('a', A);
    const ack = createAck(Uint8Array.of(1, 2, 3, 4));
    a.mesh.sendFlood(ack, { delayMs: 500 });
    a.mesh.sendFlood(createAck(Uint8Array.of(5, 6, 7, 8)));
    expect(a.mesh.stats.rawSent).toBe(1);
    a.mesh.reset();
    expect(a.mesh.stats.rawSent).toBe(0);
    expect(a.mesh.seen.wasSeen(ack)).toBe(false);
    await net.run(1000);
    expect(a.sent).toHaveLength(1);
    a.mesh.sendFlood(createAck(Uint8Array.of(1, 1, 1, 1)), { delayMs: 10 });
    await net.run(1000);
    expect(a.sent).toHaveLength(2); // queued after the reset → sent
  });

  it('a transmit callback returning false is not counted and not logged (fw: Dispatcher.cpp:105-114)', () => {
    const logged: Packet[] = [];
    const net = new TestNet();
    const m = new Mesh({ self: A, scheduler: net.clock, transmit: () => false, hooks: { logTx: (p) => logged.push(p) } });
    m.sendFlood(createAck(Uint8Array.of(1, 2, 3, 4)));
    expect(m.stats).toMatchObject({ rawSent: 0, sentFlood: 0, sentDirect: 0 });
    expect(logged).toEqual([]);
  });
});

describe('end-to-end DM + ACK through the hooks (BaseChatMesh flow)', () => {
  it('receiver answers a flood DM with PATH+ACK; sender matches the expected ACK', async () => {
    const net = new TestNet(100);
    const ackSeen: number[] = [];
    const a = net.add('a', A, {
      hooks: (node) => ({
        onPeerPathRecv: (_i: InboundPacket, _peer, path) => {
          if (path.extraType === PAYLOAD_TYPE.ACK)
            ackSeen.push(
              ((path.extra[0] ?? 0) |
                ((path.extra[1] ?? 0) << 8) |
                ((path.extra[2] ?? 0) << 16) |
                ((path.extra[3] ?? 0) << 24)) >>>
                0,
            );
          node.calls.push({ hook: 'peerPath', args: [path] });
          return true;
        },
      }),
    });
    net.add('r', R, { forward: true });
    net.add('b', B, {
      hooks: (node) => ({
        onPeerDataRecv: (inbound, type, peer, data) => {
          node.calls.push({ hook: 'peerData', inbound, args: [type] });
          // fw: helpers-BaseChatMesh.cpp:243-254 — PATH return with the 6-byte ACK, flooded after TXT_ACK_DELAY
          const ack = plainTextAck(data, peer.publicKey, node.prng);
          const ret = createPathReturn(
            B,
            peer.publicKey,
            peer.secret,
            inbound.packet.path,
            inbound.packet.path.length,
            PAYLOAD_TYPE.ACK,
            ack,
            node.prng,
          );
          if (ret) node.mesh.sendFlood(ret, { delayMs: 200 });
        },
      }),
    });
    net.link('a', 'r').link('r', 'b');
    const { packet, expectedAck } = dm();
    a.mesh.sendFlood(packet);
    await net.run(5000);
    expect(ackSeen).toEqual([expectedAck >>> 0]);
  });
});
