/**
 * End to end over a World (radio — repeater — alice): RX log for every received copy
 * (fw: Dispatcher.cpp:199 logRxRaw before parsing/dedup; companion_radio-MyMesh.cpp:291-302), DMs in and out with
 * ACK / SEND_CONFIRMED, channel posts on known vs unknown channels, adverts. The radio never pushes message
 * frames unprompted (fw: companion_radio-MyMesh.cpp:467-473).
 */
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { encodePacket } from '../../src/packet/packet.js';
import { FW_1_18_PROFILE } from '../../src/radio/profile.js';
import { World } from '../../src/world/world.js';

const L1 = { snr: 9.5, rssi: -72 } as const;
const L2 = { snr: 4, rssi: -101 } as const;

function setup() {
  const world = new World({
    clock: new VirtualClock(),
    ownsClock: true,
    seed: 42,
    profile: FW_1_18_PROFILE,
    strict: true,
    hopLatencyMs: 300,
  });
  const radio = world.radio({ name: 'Base' });
  const rpt = world.repeater({ name: 'Hilltop' });
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, rpt, L1);
  world.link(rpt, alice, L2);
  const transport = radio.connectInProcess();
  const frames: Frame[] = [];
  transport.onData((b) => frames.push(decodeFrame(b, { fwVerCode: 14, appTargetVer: radio.state.appTargetVer })));
  const send = async (cmd: Parameters<typeof encodeCommand>[0]) => {
    await transport.send(encodeCommand(cmd));
  };
  const take = () => frames.splice(0, frames.length);
  return { world, radio, rpt, alice, frames, send, take };
}

describe('RX log + inbound DM', () => {
  it('every copy heard is LOG_RX_DATA (incl. relays of our own packets); DM queued, pulled, ACKed back', async () => {
    const { world, radio, alice, send, take } = setup();
    radio.knows(alice);
    await send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    take();
    const acks: number[] = [];
    alice.on('ack', (e) => acks.push(e.ackCrc));

    const sent = alice.dm(radio, 'psst');
    await world.advance('3s');
    const got = take();
    // t+600: rpt's relay of alice's DM; t+1100: rpt's relay of the radio's own PATH+ACK flood ("heard" relay);
    // alice answers the flooded PATH with a reciprocal path sent direct (fw: Mesh.cpp:173-177) → t+2200 via rpt:
    // LOG_RX_DATA + PATH_UPDATED (out-path to alice learnt).
    expect(got.map((f) => f.type)).toEqual(['LOG_RX_DATA', 'MSG_WAITING', 'LOG_RX_DATA', 'LOG_RX_DATA', 'PATH_UPDATED']);
    expect(radio.state.findContact(alice.publicKey)?.outPathLen).toBe(1);
    const rx1 = got[0] as Extract<Frame, { type: 'LOG_RX_DATA' }>;
    expect(rx1).toMatchObject({ snr: 9.5, rssi: -72 });
    expect(rx1.raw).toEqual(world.onAir.find((e) => e.from === 'hilltop' && e.payloadType === 'TXT_MSG')?.raw);
    expect(acks).toEqual([sent.expectedAck]);

    await send({ type: 'SYNC_NEXT_MESSAGE' });
    await send({ type: 'SYNC_NEXT_MESSAGE' });
    const msgs = take();
    expect(msgs[0]).toMatchObject({ type: 'CONTACT_MSG_RECV_V3', snr: 9.5, pathLen: 1, txtType: 0, text: 'psst' });
    expect(msgs[1]).toEqual({ type: 'NO_MORE_MESSAGES' });
    await world.stop();
  });

  it('unparsable bytes and packets for others are still RX-logged', async () => {
    const { world, radio, rpt, take } = setup();
    world.transmit(rpt, Uint8Array.of(0xff));
    world.transmit(rpt, {
      routeType: ROUTE_TYPE.DIRECT,
      payloadType: PAYLOAD_TYPE.RAW_CUSTOM,
      payloadVersion: 0,
      pathHashSize: 1,
      path: Uint8Array.of(0x01),
      payload: Uint8Array.of(1, 2, 3, 4),
    });
    await world.advance('1s');
    const got = take();
    expect(got.map((f) => f.type)).toEqual(['LOG_RX_DATA', 'LOG_RX_DATA']);
    expect((got[0] as { raw: Uint8Array }).raw).toEqual(Uint8Array.of(0xff));
    expect(radio.state.offlineQueue).toEqual([]);
    await world.stop();
  });

  it('nothing is pushed while no client is connected, but messages are queued', async () => {
    const world = new World({
      clock: new VirtualClock(),
      ownsClock: true,
      seed: 1,
      profile: FW_1_18_PROFILE,
      strict: true,
      hopLatencyMs: 300,
    });
    const radio = world.radio({ name: 'Base' });
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, L1);
    radio.knows(alice);
    alice.dm(radio, 'offline msg');
    await world.advance('2s');
    expect(radio.state.offlineQueue).toHaveLength(1);
    expect(radio.frames.filter((f) => f.dir === 'out' && f.conns.length > 0)).toEqual([]);
    await world.stop();
  });
});

describe('outbound DM → SENT → SEND_CONFIRMED', () => {
  it('flood DM: SENT(flood), alice ACKs via path return, SEND_CONFIRMED carries the round trip; out-path learnt', async () => {
    const { world, radio, alice, send, take } = setup();
    radio.knows(alice);
    const got: string[] = [];
    alice.on('message', (m) => got.push(m.text));
    await send({
      type: 'SEND_TXT_MSG',
      txtType: 0,
      attempt: 0,
      timestamp: radio.rtc.now(),
      pubKeyPrefix: alice.publicKey.slice(0, 6),
      text: 'hello',
    });
    const sent = take()[0] as Extract<Frame, { type: 'SENT' }>;
    expect(sent).toMatchObject({ type: 'SENT', isFlood: true });
    expect(sent.expectedAck).not.toBe(0);
    await world.advance('3s');
    expect(got).toEqual(['hello']);
    const after = take();
    // rpt relays our DM (heard relay), alice's PATH+ACK arrives via rpt: PATH_UPDATED, SEND_CONFIRMED.
    // ...and the radio's reciprocal path (direct, fw: Mesh.cpp:173-177) relayed by rpt is heard once more.
    expect(after.map((f) => f.type)).toEqual([
      'LOG_RX_DATA',
      'LOG_RX_DATA',
      'PATH_UPDATED',
      'SEND_CONFIRMED',
      'LOG_RX_DATA',
    ]);
    const conf = after[3] as Extract<Frame, { type: 'SEND_CONFIRMED' }>;
    // t+0 DM, +300 rpt relay, +600 alice, +800 PATH (TXT_ACK_DELAY), +1100 relay, +1400 radio.
    expect(conf).toEqual({ type: 'SEND_CONFIRMED', ackCode: sent.expectedAck, roundTripMs: 1400 });
    const c = radio.state.findContact(alice.publicKey);
    expect(c?.outPathLen).toBe(1);
    // the second DM goes direct
    await send({
      type: 'SEND_TXT_MSG',
      txtType: 0,
      attempt: 0,
      timestamp: radio.rtc.now(),
      pubKeyPrefix: alice.publicKey.slice(0, 6),
      text: 'again',
    });
    expect(take()[0]).toMatchObject({ type: 'SENT', isFlood: false });
    await world.advance('3s');
    expect(got).toEqual(['hello', 'again']);
    expect(take().some((f) => f.type === 'SEND_CONFIRMED')).toBe(true);
    await world.stop();
  });

  it('a dropped ACK leaves the client to time out (no SEND_CONFIRMED)', async () => {
    const { world, radio, alice, send, take } = setup();
    radio.knows(alice);
    await send({
      type: 'SEND_TXT_MSG',
      txtType: 0,
      attempt: 0,
      timestamp: 1,
      pubKeyPrefix: alice.publicKey.slice(0, 6),
      text: 'x',
    });
    take();
    alice.offline();
    await world.advance('5s');
    expect(take().some((f) => f.type === 'SEND_CONFIRMED')).toBe(false);
    await world.stop();
  });
});

describe('channel posts and adverts', () => {
  it('known channel → queued CHANNEL_MSG_RECV_V3; unknown channel → only LOG_RX_DATA', async () => {
    const { world, radio, alice, send, take } = setup();
    await send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    take();
    alice.channelPost('Public', 'hi all');
    alice.channelPost('#secret', 'psst');
    await world.advance('2s');
    expect(take().map((f) => f.type)).toEqual(['LOG_RX_DATA', 'MSG_WAITING', 'LOG_RX_DATA']);
    expect(radio.state.offlineQueue).toHaveLength(1);
    await send({ type: 'SYNC_NEXT_MESSAGE' });
    expect(take()[0]).toMatchObject({ type: 'CHANNEL_MSG_RECV_V3', channelIdx: 0, pathLen: 1, text: 'Alice: hi all' });
    await world.stop();
  });

  it('outbound channel post: OK, then the repeater rebroadcast is heard back (LOG_RX_DATA)', async () => {
    const { world, alice, send, take } = setup();
    const heard: string[] = [];
    alice.on('channelMessage', (m) => heard.push(m.text));
    await send({ type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 0, timestamp: 5, text: 'hello mesh' });
    expect(take()).toEqual([{ type: 'OK' }]);
    await world.advance('2s');
    expect(heard).toEqual(['Base: hello mesh']);
    expect(take().map((f) => f.type)).toEqual(['LOG_RX_DATA']);
    await world.stop();
  });

  it('advert from a new repeater: auto-added, ADVERT push (is_new quirk), then GET_CONTACTS lists it', async () => {
    const { world, rpt, send, take } = setup();
    rpt.advert();
    await world.advance('1s');
    const got = take();
    expect(got.map((f) => f.type)).toEqual(['LOG_RX_DATA', 'ADVERT']);
    expect(got[1]).toEqual({ type: 'ADVERT', publicKey: rpt.publicKey });
    await send({ type: 'GET_CONTACTS' });
    const list = take();
    expect(list.map((f) => f.type)).toEqual(['CONTACTS_START', 'CONTACT', 'END_OF_CONTACTS']);
    expect(list[1]).toMatchObject({ name: 'Hilltop', advType: 2 });
    await send({ type: 'EXPORT_CONTACT', publicKey: rpt.publicKey });
    const exp = take()[0] as Extract<Frame, { type: 'EXPORT_CONTACT' }>;
    const onAir = world.onAir.find((e) => e.from === 'hilltop' && e.payloadType === 'ADVERT');
    expect(exp.advertPacket).toEqual(
      encodePacket({ ...(onAir?.packet as NonNullable<typeof onAir>['packet']), routeType: ROUTE_TYPE.FLOOD }),
    );
    await world.stop();
  });
});
