/**
 * End to end with a REAL @andyshinn/meshcore-ts `MeshCoreSession` driving the MockRadio, over the in-process
 * transport and over TCP, on one shared fake timeline (Vitest fake timers + the world's `'vitest'` clock).
 *
 * Topology: radio (Base) —(9.5 dB / -72 dBm)— Hilltop (repeater) —(4 dB / -101 dBm)— Alice (companion).
 * Every flow is checked on three surfaces: what meshcore-ts surfaced (events/state), the radio frame log
 * (commands, replies, pushes), and the on-air log.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Frame } from '../../src/codec/index.js';
import { toHex } from '../../src/util/bytes.js';
import { connectE2e, E2E_TIMEOUT_MS, type E2e, type E2eOptions, START_MS, type TransportKind } from './helpers.js';

type FrameOf<K extends Frame['type']> = Extract<Frame, { type: K }>;

let current: E2e | undefined;
afterEach(async () => {
  await current?.stop();
  current = undefined;
});

async function setup(kind: TransportKind, opts?: E2eOptions): Promise<E2e> {
  current = await connectE2e(kind, opts);
  return current;
}

/** Outbound frames (responses + pushes) of `type`, decoded. */
function out<K extends Frame['type']>(e: E2e, type: K): FrameOf<K>[] {
  return e.radio.frames.filter((f) => f.dir === 'out' && f.type === type).map((f) => f.frame as FrameOf<K>);
}

describe.each(['in-process', 'tcp'] as const)('meshcore-ts session over %s', { timeout: E2E_TIMEOUT_MS }, (kind) => {
  it('handshake: DEVICE_QUERY → DEVICE_INFO, APP_START → SELF_INFO, contacts and channels synced', async () => {
    const e = await setup(kind);
    const { radio, session } = e;

    // meshcore-ts announces protocol version 4 (≥ 3 → V3 message frames, fw: companion_radio-MyMesh.cpp:1058)
    await expect(radio.expectCommand('DEVICE_QUERY', { appTargetVer: 4 })).resolves.toBeDefined();
    await expect(radio.waitForFrame('DEVICE_INFO', { fwVerCode: 14, fwVersion: 'v1.19.0' })).resolves.toBeDefined();
    await expect(radio.expectCommand('APP_START', { appName: 'meshcore-ts' })).resolves.toBeDefined();
    await expect(radio.waitForFrame('SELF_INFO', { name: 'Base', publicKey: radio.publicKey })).resolves.toBeDefined();
    expect(radio.state.appTargetVer).toBe(4);

    // command order as meshcore-ts drives it
    const cmds = radio.frames.filter((f) => f.dir === 'in').map((f) => f.type);
    expect(cmds.slice(0, 4)).toEqual(['DEVICE_QUERY', 'APP_START', 'GET_AUTOADD_CONFIG', 'GET_CONTACTS']);
    expect(cmds.filter((t) => t === 'GET_CHANNEL')).toHaveLength(40);
    expect(cmds).toContain('GET_BATT_AND_STORAGE');

    expect(session.state.getOwner()).toEqual({
      name: 'Base',
      publicKeyHex: toHex(radio.publicKey),
      publicKeyShort: toHex(radio.publicKey.slice(0, 6)),
    });
    expect(session.state.getDeviceInfo()).toMatchObject({
      firmwareVerCode: 14,
      firmwareVersion: 'v1.19.0',
      deviceModel: 'Mock Radio',
      maxContacts: 350,
      maxChannels: 40,
    });
    expect(session.state.getChannels()).toEqual([expect.objectContaining({ key: 'ch:Public', name: 'Public', idx: 0 })]);
    expect(e.world.warnings).toEqual([]);
  });

  it('lists the contacts seeded with radio.knows(alice, rpt)', async () => {
    const e = await setup(kind);
    const contacts = e.session.state.getContacts();
    expect(contacts.map((c) => [c.name, c.kind, c.key]).sort()).toEqual(
      [
        ['Alice', 'chat', e.key(e.alice)],
        ['Hilltop', 'repeater', e.key(e.rpt)],
      ].sort(),
    );
    const start = out(e, 'CONTACTS_START');
    expect(start).toEqual([{ type: 'CONTACTS_START', totalCount: 2 }]);
    expect(out(e, 'CONTACT').map((c) => c.outPathLen)).toEqual([0xff, 0xff]); // flood: no out-path yet
  });

  it('inbound DM via the repeater: MSG_WAITING → GET_NEXT_MSG → CONTACT_MSG_RECV_V3, ACK back on air', async () => {
    const e = await setup(kind);
    const { radio, alice, session, world } = e;
    const acks: { ackCrc: number; rtt: number }[] = [];
    alice.on('ack', (a) => acks.push(a));

    const sent = alice.dm(radio, 'psst');
    expect(sent.flood).toBe(true);
    await e.until(() => session.state.getMessagesForKey(e.key(alice)).length > 0);
    await e.advance(3000);

    const waiting = radio.frames.find((f) => f.type === 'MSG_WAITING');
    const pull = radio.frames.find((f) => f.dir === 'in' && f.type === 'SYNC_NEXT_MESSAGE' && f.seq > (waiting?.seq ?? 0));
    const msg = radio.frames.find((f) => f.type === 'CONTACT_MSG_RECV_V3');
    expect(waiting?.kind).toBe('push');
    expect(pull).toBeDefined();
    expect(msg?.seq).toBeGreaterThan(pull?.seq ?? Infinity);
    // the alias resolves to the canonical command
    await expect(radio.expectCommand('GET_NEXT_MSG')).resolves.toEqual({ type: 'SYNC_NEXT_MESSAGE' });
    // fw: companion_radio-MyMesh.cpp:527-556 — V3: snr×4 byte, path_len of the flood copy (1 hop)
    expect(msg?.frame).toMatchObject({
      type: 'CONTACT_MSG_RECV_V3',
      snr: 9.5,
      pathLen: 1,
      txtType: 0,
      text: 'psst',
      pubKeyPrefix: alice.publicKey.slice(0, 6),
      senderTimestamp: sent.timestamp,
    });

    const [m] = session.state.getMessagesForKey(e.key(alice));
    expect(m).toMatchObject({ body: 'psst', state: 'received', fromPublicKeyHex: toHex(alice.publicKey) });
    expect(m?.meta?.snr).toBe(9.5);

    // ACK on air: the radio answers a flooded DM with a flooded PATH return carrying the ACK
    // (fw: helpers-BaseChatMesh.cpp:251-255), relayed by Hilltop, matched by Alice.
    const path = world.onAir.filter((o) => o.payloadType === 'PATH');
    expect(path.map((o) => [o.from, o.routeType])).toContainEqual(['radio', 'FLOOD']);
    expect(path.map((o) => o.from)).toContain('hilltop');
    expect(acks).toEqual([{ ackCrc: sent.expectedAck, rtt: 1400 }]);
    expect(world.warnings).toEqual([]);
  });

  it('outbound DM: SENT → SEND_CONFIRMED with the round trip; the next one goes direct', async () => {
    const e = await setup(kind);
    const { radio, alice, session } = e;
    const states: string[] = [];
    session.events.on('messageState', (id, s) => states.push(`${id}:${s}`));

    const r = await session.sendDmText(e.key(alice), 'hello', 'm1');
    expect(r.ok).toBe(true);
    await e.until(() => states.includes('m1:ack'));
    await expect(radio.expectCommand('SEND_TXT_MSG', { text: 'hello', txtType: 0 })).resolves.toBeDefined();
    const [sent] = out(e, 'SENT');
    expect(sent).toMatchObject({ isFlood: true });
    // t+0 DM, +300 Hilltop relay, +600 Alice, +800 PATH+ACK (TXT_ACK_DELAY 200), +1100 relay, +1400 radio
    expect(out(e, 'SEND_CONFIRMED')).toEqual([{ type: 'SEND_CONFIRMED', ackCode: sent?.expectedAck, roundTripMs: 1400 }]);
    expect(states).toEqual(expect.arrayContaining(['m1:sent', 'm1:ack']));
    expect(states.indexOf('m1:sent')).toBeLessThan(states.indexOf('m1:ack'));
    expect(alice.messages.map((m) => [m.text, m.flood, m.hops])).toEqual([['hello', true, 1]]);
    expect(radio.state.findContact(alice.publicKey)?.outPathLen).toBe(1); // learnt from Alice's PATH

    await e.advance(2000); // let the reciprocal path settle
    await session.sendDmText(e.key(alice), 'again', 'm2');
    await e.until(() => states.includes('m2:ack'));
    expect(out(e, 'SENT')[1]).toMatchObject({ isFlood: false });
    expect(alice.messages.map((m) => [m.text, m.flood])).toEqual([
      ['hello', true],
      ['again', false],
    ]);
    // direct DM (2 hops, 600 ms) + TXT_ACK_DELAY 200 + direct ACK back (600 ms); fw: helpers-BaseChatMesh.cpp:43-58
    expect(out(e, 'SEND_CONFIRMED')[1]?.roundTripMs).toBe(1400);
    expect(e.world.warnings).toEqual([]);
  });

  it('ACK dropped on the way back: SENT but never SEND_CONFIRMED', async () => {
    // Alice → Hilltop direction loses everything (link options `reverse` = b → a).
    const e = await setup(kind, { rptAlice: { snr: 4, rssi: -101, reverse: { drop: 1 } } });
    const { alice, session, world } = e;
    const states: string[] = [];
    session.events.on('messageState', (id, s) => states.push(`${id}:${s}`));
    const drops: string[] = [];
    world.on('drop', (d) => drops.push(`${d.entry.from}>${d.to}:${d.reason}:${d.entry.payloadType}`));

    await session.sendDmText(e.key(alice), 'hello?', 'm1');
    await e.advance(10_000);
    expect(alice.messages.map((m) => m.text)).toEqual(['hello?']); // delivered...
    expect(drops).toContain('alice>hilltop:link-drop:PATH'); // ...but the PATH+ACK is lost
    expect(out(e, 'SENT')).toHaveLength(1);
    expect(out(e, 'SEND_CONFIRMED')).toEqual([]);
    expect(states).toContain('m1:sent');
    expect(states).not.toContain('m1:ack');
  });

  it('channel post in on a known channel → CHANNEL_MSG_RECV_V3; unknown channel → only LOG_RX_DATA', async () => {
    const e = await setup(kind);
    const { radio, alice, session } = e;
    const rxBefore = out(e, 'LOG_RX_DATA').length;
    alice.channelPost('Public', 'hi all');
    alice.channelPost('#secret', 'psst');
    await e.until(() => session.state.getMessagesForKey('ch:Public').length > 0);
    await e.advance(1000);

    expect(out(e, 'LOG_RX_DATA').length - rxBefore).toBe(2);
    expect(out(e, 'CHANNEL_MSG_RECV_V3')).toEqual([
      expect.objectContaining({ channelIdx: 0, pathLen: 1, snr: 9.5, text: 'Alice: hi all' }),
    ]);
    const msgs = session.state.getMessagesForKey('ch:Public');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.body).toContain('hi all');
    expect(radio.state.offlineQueue).toEqual([]); // drained
    expect(e.world.warnings).toEqual([]);
  });

  it('sender timestamps follow the sender RTC, not the receive time (node RTC offset)', async () => {
    const e = await setup(kind, { alice: { rtc: { offset: '-90s' } } });
    const { radio, alice, session } = e;
    alice.dm(radio, 'from the past');
    alice.channelPost('Public', 'also late', { sentAt: '-1h' });
    await e.until(() => out(e, 'CHANNEL_MSG_RECV_V3').length > 0 && out(e, 'CONTACT_MSG_RECV_V3').length > 0);
    const dm = out(e, 'CONTACT_MSG_RECV_V3')[0];
    const ch = out(e, 'CHANNEL_MSG_RECV_V3')[0];
    const nowS = Math.floor(Date.now() / 1000);
    expect(radio.rtc.now()).toBe(nowS); // radio RTC = world clock (no offset)
    expect(alice.rtc.now()).toBe(nowS - 90);
    expect(dm?.senderTimestamp).toBeLessThanOrEqual(nowS - 90);
    expect(dm?.senderTimestamp).toBeGreaterThan(nowS - 100);
    expect(ch?.timestamp).toBeLessThanOrEqual(nowS - 90 - 3600);
    const m = session.state.getMessagesForKey(e.key(alice))[0];
    expect(m?.ts).toBe((dm?.senderTimestamp ?? 0) * 1000);
    expect(Date.now() - (m?.ts ?? 0)).toBeGreaterThanOrEqual(90_000);
  });

  it('an offline repeater means silence: nothing heard, no MSG_WAITING, no SEND_CONFIRMED', async () => {
    const e = await setup(kind);
    const { radio, rpt, alice, session, world } = e;
    const states: string[] = [];
    session.events.on('messageState', (id, s) => states.push(`${id}:${s}`));
    const framesBefore = radio.frames.length;
    rpt.offline();

    alice.dm(radio, 'anyone?');
    await e.advance(5000);
    expect(radio.frames.slice(framesBefore)).toEqual([]);
    expect(radio.state.offlineQueue).toEqual([]);

    await session.sendDmText(e.key(alice), 'hello?', 'm1');
    await e.advance(10_000);
    expect(out(e, 'SENT')).toHaveLength(1);
    expect(out(e, 'SEND_CONFIRMED')).toEqual([]);
    expect(states).not.toContain('m1:ack');
    expect(alice.messages).toEqual([]);
    expect(world.onAir.filter((o) => o.from === 'hilltop')).toEqual([]);

    // back online: the next DM gets through and is confirmed
    rpt.online();
    await session.sendDmText(e.key(alice), 'now?', 'm2');
    await e.until(() => states.includes('m2:ack'));
    expect(alice.messages.map((m) => m.text)).toEqual(['now?']);
  });

  it('an offline sender transmits nothing', async () => {
    const e = await setup(kind);
    const { radio, alice } = e;
    alice.offline();
    const sent = alice.dm(radio, 'x');
    expect(sent.entry).toBeUndefined();
    expect(alice.channelPost('Public', 'y')).toBeUndefined();
    await e.advance(3000);
    expect(out(e, 'LOG_RX_DATA').length).toBe(0);
    expect(e.world.onAir).toEqual([]);
  });
});

describe.each(['in-process', 'tcp'] as const)('adverts and channel relays over %s', { timeout: E2E_TIMEOUT_MS }, (kind) => {
  it('advert from an unknown node: auto-added (PUSH ADVERT) and fetched by meshcore-ts', async () => {
    const e = await setup(kind);
    const { world, radio, rpt, session } = e;
    const bob = world.companion({ name: 'Bob' });
    world.link(rpt, bob, { snr: 6, rssi: -90 });
    const upserted: string[] = [];
    session.events.on('contactUpserted', (c) => upserted.push(c.name));

    bob.advert();
    await e.until(() => session.state.getContact(e.key(bob)) !== null);
    // fw: helpers-BaseChatMesh.cpp:156, 200 — an auto-added contact is announced with the pubkey-only ADVERT push
    expect(out(e, 'ADVERT')).toEqual([{ type: 'ADVERT', publicKey: bob.publicKey }]);
    expect(out(e, 'NEW_ADVERT')).toEqual([]);
    expect(radio.state.findContact(bob.publicKey)?.name).toBe('Bob');
    await expect(radio.expectCommand('GET_CONTACT_BY_KEY', { publicKey: bob.publicKey })).resolves.toBeDefined();
    expect(session.state.getContact(e.key(bob))).toMatchObject({ name: 'Bob', kind: 'chat' });
    expect(upserted).toContain('Bob');
  });

  it('advert with manual add: NEW_ADVERT (full record), not stored; meshcore-ts discovers it', async () => {
    const e = await setup(kind, { radio: { prefs: { manualAddContacts: 1 } } });
    const { world, radio, rpt, session } = e;
    const bob = world.companion({ name: 'Bob' });
    world.link(rpt, bob, { snr: 6, rssi: -90 });
    const discovered: string[] = [];
    session.events.on('contactDiscovered', (c) => discovered.push(c.name));
    bob.advert();
    await e.until(() => discovered.length > 0);
    // fw: helpers-BaseChatMesh.cpp:108-111, 157-161 — the unstored record carries OUT_PATH_UNKNOWN
    expect(out(e, 'NEW_ADVERT')).toEqual([
      expect.objectContaining({ publicKey: bob.publicKey, name: 'Bob', advType: 1, outPathLen: 0xff }),
    ]);
    expect(radio.state.findContact(bob.publicKey)).toBeUndefined();
    expect(discovered).toEqual(['Bob']);
  });

  it('contacts full: NEW_ADVERT then CONTACTS_FULL; meshcore-ts raises contactsFull', async () => {
    const e = await setup(kind, { radio: { limits: { maxContacts: 2 } } });
    const { world, radio, rpt, session } = e;
    const bob = world.companion({ name: 'Bob' });
    world.link(rpt, bob, { snr: 6, rssi: -90 });
    let full = 0;
    session.events.on('contactsFull', () => full++);
    bob.advert();
    await e.until(() => full > 0);
    const pushes = radio.frames.filter((f) => f.kind === 'push' && f.type !== 'LOG_RX_DATA').map((f) => f.type);
    expect(pushes).toEqual(['NEW_ADVERT', 'CONTACTS_FULL']);
    expect(radio.state.contacts).toHaveLength(2);
  });

  it('channel post out: OK, then every heard relay is its own LOG_RX_DATA with that link’s SNR', async () => {
    const e = await setup(kind);
    const { world, radio, alice, session } = e;
    // a second repeater between the radio and Alice, with a weaker link to the radio
    const ridge = world.repeater({ name: 'Ridge' });
    world.link(radio, ridge, { snr: -3.25, rssi: -110 });
    world.link(ridge, alice, { snr: 2, rssi: -105 });
    const heard: string[] = [];
    session.events.on('messagePathHeard', ({ id }) => heard.push(id));
    const rxBefore = out(e, 'LOG_RX_DATA').length;

    const r = await session.sendChannelText('ch:Public', 'hello mesh');
    expect(r.ok).toBe(true);
    if (r.channelHash !== undefined)
      session.registerChannelSend({ messageId: 'c1', channelHash: r.channelHash, timestampUnix: r.timestampUnix });
    await e.until(() => out(e, 'LOG_RX_DATA').length - rxBefore >= 2);
    await e.advance(2000);

    await expect(radio.expectCommand('SEND_CHANNEL_TXT_MSG', { channelIdx: 0, text: 'hello mesh' })).resolves.toBeDefined();
    const grp = world.onAir.filter((o) => o.payloadType === 'GRP_TXT');
    expect(grp.map((o) => [o.from, o.hops])).toEqual([
      ['radio', 0],
      ['hilltop', 1],
      ['ridge', 1],
    ]);
    expect(new Set(grp.map((o) => o.hash)).size).toBe(1);
    const rx = out(e, 'LOG_RX_DATA').slice(rxBefore);
    expect(rx.map((f) => f.snr).sort((a, b) => a - b)).toEqual([-3.25, 9.5]);
    for (const f of rx) {
      const relay = grp.find((o) => toHex(o.raw) === toHex(f.raw));
      expect(relay?.from).toBe(f.snr === 9.5 ? 'hilltop' : 'ridge');
      expect(f.rssi).toBe(f.snr === 9.5 ? -72 : -110);
    }
    expect(alice.channelMessages.map((m) => m.text)).toEqual(['Base: hello mesh']); // deduped
    expect(heard).toEqual(['c1', 'c1']);
    expect(world.warnings).toEqual([]);
  });
});

it('fake timeline sanity: Date.now() starts at START_MS under the session timers', async () => {
  const e = await setup('in-process');
  expect(Date.now()).toBeGreaterThan(START_MS);
  expect(e.world.clock.kind).toBe('vitest');
});

it('reconnect: the same session and transport re-run the handshake on the new in-process link', {
  timeout: E2E_TIMEOUT_MS,
}, async () => {
  const e = await setup('in-process');
  const { radio, session } = e;
  const t = e.inProcess;
  if (!t) throw new Error('no in-process transport');
  const commandsOn = (id: string) => radio.frames.filter((f) => f.dir === 'in' && f.conns.includes(id)).map((f) => f.type);
  expect(commandsOn('in-process-1').slice(0, 2)).toEqual(['DEVICE_QUERY', 'APP_START']);

  t.faults.disconnect();
  expect(session.getTransportState()).toBe('idle');
  await e.advance(1000);
  expect(commandsOn('in-process-2')).toEqual([]);

  t.reconnect();
  expect(t.connection.id).toBe('in-process-2');
  expect(radio.connections).toEqual([t.connection]);
  await e.until(
    () => session.getSyncProgress().phase === 'done' && commandsOn('in-process-2').includes('GET_BATT_AND_STORAGE'),
  );
  const again = commandsOn('in-process-2');
  expect(again.slice(0, 4)).toEqual(['DEVICE_QUERY', 'APP_START', 'GET_AUTOADD_CONFIG', 'GET_CONTACTS']);
  expect(again.filter((c) => c === 'GET_CHANNEL')).toHaveLength(40);
  expect(session.getTransportState()).toBe('connected');
  expect(e.world.warnings).toEqual([]);
});
