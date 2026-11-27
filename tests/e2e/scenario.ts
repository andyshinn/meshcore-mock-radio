/**
 * A busy, fully scripted world for the determinism snapshot and the on-air decoder oracle. Virtual clock only;
 * the client side is our own codec over the in-process transport (no third-party timers or ids), so the run is a
 * pure function of the seed.
 *
 *   radio ── Hilltop ── Alice            Hilltop and Ridge are repeaters; Bob floods with 2-byte path hashes.
 *     │         │
 *     └─ Ridge ─┴─ Bob                   Links carry SNR/RSSI/latency jitter and a little loss.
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
  const rpt = world.repeater({ name: 'Hilltop', location: { lat: 47.6062, lon: -122.3321 } });
  const ridge = world.repeater({ name: 'Ridge' });
  const alice = world.companion({ name: 'Alice', rtc: { offset: '-90s' }, channels: ['Public', TEST_CHANNEL] });
  const bob = world.companion({ name: 'Bob', pathHashSize: 2, rtc: { skew: 0.001 } });
  world.link(radio, rpt, { snr: 9.5, rssi: -72, jitter: { snr: 1, rssi: 3, ms: 40 } });
  world.link(radio, ridge, { snr: -3.25, rssi: -110, jitter: 0.75, drop: 0.05 });
  world.link(rpt, alice, { snr: 4, rssi: -101, jitter: { snr: 0.5, ms: 25 } });
  world.link(rpt, ridge, { snr: 7, rssi: -88, latency: '400ms' });
  world.link(ridge, bob, { snr: 1.5, rssi: -108, jitter: { snr: 1.5, rssi: 2 }, drop: 0.1 });
  radio.knows(alice, rpt);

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
