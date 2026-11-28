/**
 * A busy, fully scripted world for the determinism snapshot and the on-air decoder oracle. Virtual clock only;
 * the client side is our own codec over the in-process transport (no third-party timers or ids), so the run is a
 * pure function of the seed.
 *
 *   radio ── Hilltop ── Alice            Hilltop and Ridge are repeaters; Bob floods with 2-byte path hashes.
 *     │         │
 *     └─ Ridge ─┴─ Bob                   Links carry SNR/RSSI/latency jitter and a little loss.
 *
 * After the chat traffic the radio administers Hilltop (M3): login (ANON_REQ → PATH), status / telemetry /
 * neighbours (REQ → RESPONSE), an anonymous OWNER request, a remote CLI command (TXT_MSG CLI_DATA both ways), a
 * path discovery and a TRACE through Hilltop → Ridge → Hilltop. Sensor Temp (next to the radio) is logged into and
 * asked for telemetry.
 */
import { decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { resolveChannel } from '../../src/mesh/index.js';
import type { MockRadio } from '../../src/radio/radio.js';
import { toHex } from '../../src/util/bytes.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { BaseNode } from '../../src/world/node.js';
import type { World } from '../../src/world/world.js';

export const TEST_CHANNEL = { name: '#test' } as const;

export interface ScenarioRun {
  world: World;
  radio: MockRadio;
  nodes: BaseNode[];
  /** Client-side decoded frames, in arrival order. */
  received: Frame[];
  /** Expected ACK CRCs of every DM sent (radio and companions). */
  expectedAcks: number[];
}

export async function runScenario(seed: number): Promise<ScenarioRun> {
  const world = createWorld({ seed, clock: 'virtual', hopLatency: '250ms', strict: true });
  const radio = world.radio({ name: 'Base', channels: ['Public', TEST_CHANNEL] });
  const rpt = world.repeater({
    name: 'Hilltop',
    location: { lat: 47.6062, lon: -122.3321 },
    password: 'hunter2',
    owner: 'Ops|ops@example.com',
    battMv: 4020,
    mcuTemperature: 31.5,
    telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 21.5 }],
  });
  const ridge = world.repeater({ name: 'Ridge' });
  const alice = world.companion({ name: 'Alice', rtc: { offset: '-90s' }, channels: ['Public', TEST_CHANNEL] });
  const bob = world.companion({ name: 'Bob', pathHashSize: 2, rtc: { skew: 0.001 } });
  world.link(radio, rpt, { snr: 9.5, rssi: -72, jitter: { snr: 1, rssi: 3, ms: 40 } });
  world.link(radio, ridge, { snr: -3.25, rssi: -110, jitter: 0.75, drop: 0.05 });
  world.link(rpt, alice, { snr: 4, rssi: -101, jitter: { snr: 0.5, ms: 25 } });
  world.link(rpt, ridge, { snr: 7, rssi: -88, latency: '400ms' });
  world.link(ridge, bob, { snr: 1.5, rssi: -108, jitter: { snr: 1.5, rssi: 2 }, drop: 0.1 });
  radio.knows(alice, rpt);
  // created last so the M2 part of the run (identities are per-id forks, but world-PRNG draws are ordered) is
  // unchanged by its presence
  const temp = world.sensor({ name: 'Temp', telemetry: [{ channel: 2, type: 'RELATIVE_HUMIDITY', value: 48.5 }] });
  world.link(radio, temp, { snr: 6.25, rssi: -88 });
  radio.knows(temp);

  const t = radio.connectInProcess();
  const received: Frame[] = [];
  t.onData((b) => received.push(decodeFrame(b, { fwVerCode: 14, appTargetVer: radio.state.appTargetVer })));
  const send = (cmd: Parameters<typeof encodeCommand>[0]) => t.send(encodeCommand(cmd));
  const expectedAcks: number[] = [];
  const lastSent = () => {
    const s = [...received].reverse().find((f) => f.type === 'SENT');
    if (s?.type === 'SENT') expectedAcks.push(s.expectedAck);
  };

  await send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
  await send({ type: 'APP_START', reserved: new Uint8Array(7), appName: 'e2e' });
  await send({ type: 'GET_CONTACTS' });

  // adverts in: Bob is new (auto-added, 2 hops via Ridge), the repeaters re-advertise
  bob.advert();
  rpt.advert();
  ridge.advert({ flood: false });
  await world.advance('3s');
  // our own advert, flooded
  await send({ type: 'SEND_SELF_ADVERT', flood: true });
  await world.advance('2s');

  // inbound DMs (Alice via Hilltop, with RTC offset; Bob via Ridge with 2-byte hashes) and channel posts
  expectedAcks.push(alice.dm(radio, 'hello base').expectedAck);
  expectedAcks.push(bob.dm(radio, 'bob here', { sentAt: '-10m' }).expectedAck);
  alice.channelPost('Public', 'morning all');
  alice.channelPost(TEST_CHANNEL, 'test channel post');
  bob.channelPost('#elsewhere', 'nobody here can read this');
  await world.advance('5s');
  for (let i = 0; i < 6; i++) await send({ type: 'SYNC_NEXT_MESSAGE' });

  // outbound: DM Alice twice (flood then direct once the path is learnt), DM Bob, and a channel post
  for (const [to, text] of [
    [alice, 'hi alice'],
    [bob, 'hi bob'],
  ] as const) {
    await send({
      type: 'SEND_TXT_MSG',
      txtType: 0,
      attempt: 0,
      timestamp: radio.rtc.now(),
      pubKeyPrefix: to.publicKey.slice(0, 6),
      text,
    });
    lastSent();
    await world.advance('4s');
  }
  await send({
    type: 'SEND_TXT_MSG',
    txtType: 0,
    attempt: 1,
    timestamp: radio.rtc.now(),
    pubKeyPrefix: alice.publicKey.slice(0, 6),
    text: 'direct now?',
  });
  lastSent();
  await send({ type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 1, timestamp: radio.rtc.now(), text: 'on #test' });
  await world.advance('6s');

  // ---- M3: repeater and sensor admin ------------------------------------------------------------
  await send({ type: 'SEND_LOGIN', publicKey: rpt.publicKey, password: 'hunter2' });
  await world.advance('3s');
  await send({ type: 'SEND_STATUS_REQ', publicKey: rpt.publicKey });
  await world.advance('2s');
  await send({ type: 'SEND_TELEMETRY_REQ', publicKey: rpt.publicKey });
  await world.advance('2s');
  // GET_NEIGHBOURS: version 0, count 8, offset 0, newest first, 4-byte prefixes (rpt:276-371)
  await send({ type: 'SEND_BINARY_REQ', publicKey: rpt.publicKey, data: Uint8Array.of(0x06, 0, 8, 0, 0, 0, 4) });
  await world.advance('2s');
  // anonymous OWNER with a zero-hop reply path (rpt:165-182)
  await send({ type: 'SEND_ANON_REQ', publicKey: rpt.publicKey, data: Uint8Array.of(0x02, 0x00) });
  await world.advance('2s');
  await send({
    type: 'SEND_TXT_MSG',
    txtType: 1, // CLI_DATA
    attempt: 0,
    timestamp: radio.rtc.now(),
    pubKeyPrefix: rpt.publicKey.slice(0, 6),
    text: 'ver',
  });
  await world.advance('3s');
  await send({ type: 'SYNC_NEXT_MESSAGE' });
  await send({ type: 'SEND_PATH_DISCOVERY_REQ', publicKey: rpt.publicKey });
  await world.advance('3s');
  const h = rpt.publicKey[0] as number;
  const r = ridge.publicKey[0] as number;
  await send({ type: 'SEND_TRACE_PATH', tag: 0x1234, authCode: 7, flags: 0, path: Uint8Array.of(h, r, h) });
  await world.advance('3s');
  await send({ type: 'SEND_LOGIN', publicKey: temp.publicKey, password: 'password' });
  await world.advance('3s');
  await send({ type: 'SEND_TELEMETRY_REQ', publicKey: temp.publicKey });
  await world.advance('3s');

  return { world, radio, nodes: [...world.nodes], received, expectedAcks };
}

/** Byte-exact, human-diffable record of a run: every frame (both directions) and every transmission. */
export function transcript(run: ScenarioRun): { frames: string[]; onAir: string[] } {
  return {
    frames: run.radio.frames.map(
      (f) => `#${f.seq} +${f.at - (run.radio.frames[0]?.at ?? 0)} ${f.dir} ${f.type} ${toHex(f.bytes)}`,
    ),
    onAir: run.world.onAir.map(
      (o) => `#${o.seq} +${o.at - (run.world.onAir[0]?.at ?? 0)} ${o.from} ${o.payloadType}/${o.routeType} ${toHex(o.raw)}`,
    ),
  };
}

/** Channel secrets (hex) the scenario uses, for decoder key stores. */
export const scenarioChannelSecrets = (): string[] =>
  ['Public', TEST_CHANNEL, '#elsewhere'].map((c) => toHex(resolveChannel(c).secret));

/** `runExtrasScenario` result: the M2/M3 run above leaves these on-air types out (its snapshot pins nine types). */
export interface ExtrasRun extends ScenarioRun {
  /** A second MockRadio ("Other", behind Hilltop) that receives the GRP_DATA through the world. */
  other: MockRadio;
  /** Frames Other's client decoded, in arrival order. */
  otherReceived: Frame[];
  /** Tags of the NODE_DISCOVER_REQs: the radio's SEND_CONTROL_DATA, then Hilltop's `discover.neighbors`. */
  discoverTags: { radio: number; hilltop?: number };
}

/** Tag of the radio's NODE_DISCOVER_REQ (SEND_CONTROL_DATA). */
export const EXTRAS_DISCOVER_TAG = 0x11223344;

/**
 * The on-air types the busy scenario never emits, for the decoder oracle (DESIGN §12: "parses and decrypts every
 * emitted on-air packet"):
 *  - GRP_DATA: SEND_CHANNEL_DATA flood and direct via Hilltop (received by Other → CHANNEL_DATA_RECV);
 *  - RAW_CUSTOM: SEND_RAW_DATA direct via Hilltop;
 *  - CONTROL: SEND_CONTROL_DATA NODE_DISCOVER_REQ (Hilltop answers) and Hilltop's CLI `discover.neighbors` (Ridge
 *    answers);
 *  - MULTIPART: a DM from Alice received with `prefs.multiAcks = 1` once her out-path is known.
 *
 *   radio ── Hilltop ── Alice
 *               ├── Ridge
 *               └── Other (a second MockRadio)
 */
export async function runExtrasScenario(seed: number): Promise<ExtrasRun> {
  const world = createWorld({ seed, clock: 'virtual', hopLatency: '250ms', strict: true });
  const radio = world.radio({ name: 'Base', channels: ['Public'] });
  const rpt = world.repeater({ name: 'Hilltop' });
  const ridge = world.repeater({ name: 'Ridge' });
  const alice = world.companion({ name: 'Alice' });
  const other = world.radio({ id: 'other', name: 'Other', channels: ['Public'] });
  world.link(radio, rpt, { snr: 9.5, rssi: -72 });
  world.link(rpt, alice, { snr: 4, rssi: -101 });
  world.link(rpt, ridge, { snr: 7, rssi: -88 });
  world.link(rpt, other, { snr: 5.5, rssi: -95 });
  radio.knows(alice, rpt);

  const ctx = (r: MockRadio) => ({ fwVerCode: 14, appTargetVer: r.state.appTargetVer });
  const t = radio.connectInProcess();
  const received: Frame[] = [];
  t.onData((b) => received.push(decodeFrame(b, ctx(radio))));
  const send = (cmd: Parameters<typeof encodeCommand>[0]) => t.send(encodeCommand(cmd));
  const t2 = other.connectInProcess();
  const otherReceived: Frame[] = [];
  t2.onData((b) => otherReceived.push(decodeFrame(b, ctx(other))));
  const sendOther = (cmd: Parameters<typeof encodeCommand>[0]) => t2.send(encodeCommand(cmd));
  for (const s of [send, sendOther]) {
    await s({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    await s({ type: 'APP_START', reserved: new Uint8Array(7), appName: 'e2e' });
  }
  const h = rpt.publicKey[0] as number;

  // GRP_DATA on Public: flood, then direct along [Hilltop] (fw: companion_radio-MyMesh.cpp:1198-1237)
  await send({
    type: 'SEND_CHANNEL_DATA',
    channelIdx: 0,
    pathLen: 0xff,
    path: new Uint8Array(0),
    dataType: 0x1234,
    payload: Uint8Array.of(1, 2, 3),
  });
  await world.advance('3s');
  await send({
    type: 'SEND_CHANNEL_DATA',
    channelIdx: 0,
    pathLen: 1,
    path: Uint8Array.of(h),
    dataType: 0x4321,
    payload: Uint8Array.of(4, 5),
  });
  await world.advance('3s');
  // Other queued both (MSG_WAITING); its client fetches them as CHANNEL_DATA_RECV
  for (let i = 0; i < 3; i++) await sendOther({ type: 'SYNC_NEXT_MESSAGE' });
  // RAW_CUSTOM direct along [Hilltop] (fw: companion_radio-MyMesh.cpp:1557-1576)
  await send({
    type: 'SEND_RAW_DATA',
    pathLen: 1,
    path: Uint8Array.of(h),
    payload: Uint8Array.of(0xde, 0xad, 0xbe, 0xef, 1),
  });
  await world.advance('3s');
  // CONTROL: NODE_DISCOVER_REQ for repeaters (filter bit 1 << ADV_TYPE_REPEATER), zero hop; Hilltop answers
  const tag = EXTRAS_DISCOVER_TAG;
  await send({
    type: 'SEND_CONTROL_DATA',
    payload: Uint8Array.of(0x80, 0x04, tag & 0xff, (tag >>> 8) & 0xff, (tag >>> 16) & 0xff, tag >>> 24),
  });
  await world.advance('3s');
  // Hilltop's own discovery (fw: simple_repeater-MyMesh.cpp:846-862): Ridge answers
  rpt.cli('discover.neighbors');
  await world.advance('3s');
  const hilltopReq = world.onAir.find(
    (o) => o.from === 'hilltop' && o.payloadType === 'CONTROL' && ((o.packet.payload[0] as number) & 0xf0) === 0x80,
  );
  const p = hilltopReq?.packet.payload;
  const hilltopTag = p ? new DataView(p.buffer, p.byteOffset + 2, 4).getUint32(0, true) : undefined;

  // MULTIPART: learn Alice's out-path (flood DM → her PATH reply), then receive her DM with multi_acks on
  const expectedAcks: number[] = [];
  await send({
    type: 'SEND_TXT_MSG',
    txtType: 0,
    attempt: 0,
    timestamp: radio.rtc.now(),
    pubKeyPrefix: alice.publicKey.slice(0, 6),
    text: 'ping alice',
  });
  await world.advance('4s');
  radio.state.prefs.multiAcks = 1;
  expectedAcks.push(alice.dm(radio, 'multi please').expectedAck);
  await world.advance('4s');

  return {
    world,
    radio,
    nodes: [...world.nodes],
    received,
    expectedAcks,
    other,
    otherReceived,
    discoverTags: { radio: tag, ...(hilltopTag !== undefined ? { hilltop: hilltopTag } : {}) },
  };
}
