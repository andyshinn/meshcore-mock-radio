/**
 * `createWorld` (docs/M2-CONTRACTS.md §1.1): option defaults and resolution, clock ownership, and the
 * DESIGN §8 sketch running end to end from the package root.
 */
import { describe, expect, it } from 'vitest';
import {
  createWorld,
  decodeFrame,
  encodeCommand,
  type Frame,
  FW_1_18_PROFILE,
  FW_1_19_PROFILE,
  StrictModeError,
  VirtualClock,
  World,
} from '../../src/index.js';

describe('createWorld options', () => {
  it('defaults: virtual clock (owned), seed 1, fw-1.19, not strict, 300 ms hop latency', async () => {
    const w = createWorld();
    expect(w).toBeInstanceOf(World);
    expect(w.clock.kind).toBe('virtual');
    expect(w.seed).toBe(1);
    expect(w.profile).toBe(FW_1_19_PROFILE);
    expect(w.strict).toBe(false);
    expect(w.hopLatencyMs).toBe(300);
    expect(w.nodes).toEqual([]);
    expect(w.timers.pending).toBe(0);
    await w.stop();
  });

  it('resolves seed (uint32), hopLatency durations, profile names/objects and strict', async () => {
    const w = createWorld({ seed: -1, hopLatency: '1.5s', profile: 'fw-1.18', strict: true });
    expect(w.seed).toBe(0xffffffff);
    expect(w.hopLatencyMs).toBe(1500);
    expect(w.strict).toBe(true);
    expect(() => w.warn('test', 'boom')).toThrow(StrictModeError);
    await w.stop();
    const custom = { ...FW_1_18_PROFILE, name: 'custom' };
    const w2 = createWorld({ profile: custom, hopLatency: 0 });
    expect(w2.profile).toBe(custom);
    expect(w2.hopLatencyMs).toBe(0);
    await w2.stop();
  });

  it('rejects bad options before building anything', () => {
    expect(() => createWorld({ profile: 'fw-0.1' })).toThrow(/unknown firmware profile/);
    expect(() => createWorld({ hopLatency: '-1s' })).toThrow(RangeError);
    expect(() => createWorld({ seed: Number.NaN })).toThrow(TypeError);
    expect(() => createWorld({ clock: 'sundial' as never })).toThrow(/unknown clock kind/);
  });

  it('a passed Clock is shared and never disposed; a built one is', async () => {
    const shared = new VirtualClock({ startTime: 1_000_000 });
    let fired = 0;
    shared.setTimeout(() => fired++, 10);
    const w = createWorld({ clock: shared });
    expect(w.clock).toBe(shared);
    await w.stop();
    await shared.advance(20);
    expect(fired).toBe(1); // the world did not dispose the caller's clock

    const own = createWorld({ clockOptions: { startTime: 5_000 } });
    expect(own.clock.now()).toBe(5_000);
    let ownFired = 0;
    own.clock.setTimeout(() => ownFired++, 10);
    await own.stop();
    await own.clock.advance(20);
    expect(ownFired).toBe(0); // disposed with the world
  });

  it('same seed → same identities, independent of creation order', async () => {
    const a = createWorld({ seed: 9 });
    const b = createWorld({ seed: 9 });
    const ra = a.radio();
    const xa = a.companion({ name: 'Alice' });
    const xb = b.companion({ name: 'Alice' });
    const rb = b.radio();
    expect(ra.publicKey).toEqual(rb.publicKey);
    expect(xa.publicKey).toEqual(xb.publicKey);
    await a.stop();
    await b.stop();
  });
});

describe('DESIGN §8 sketch from the package root', () => {
  it('radio ← Hilltop ← Alice: channel post and DM arrive, frames and on-air are logged', async () => {
    const world = createWorld({ seed: 42, clock: 'virtual', profile: 'fw-1.18', strict: true, hopLatency: '300ms' });
    const radio = world.radio({ name: 'Base', channels: ['Public', { name: '#test' }] });
    const alice = world.companion({ name: 'Alice', rtc: { offset: '-90s' } });
    const rpt = world.repeater({ name: 'Hilltop', password: 'hunter2' });
    world.link(radio, rpt, { snr: 9.5, rssi: -72 });
    world.link(rpt, alice, { snr: 4.0, rssi: -101, jitter: 0.5, drop: 0 });
    radio.knows(alice, rpt);
    const transport = radio.connectInProcess();
    const got: Frame[] = [];
    transport.onData((b) => got.push(decodeFrame(b, { fwVerCode: 14, appTargetVer: 3 })));
    await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));

    alice.channelPost('Public', 'hi');
    alice.dm(radio, 'psst', { sentAt: '-90s' });
    rpt.advert();
    await world.clock.advance('5s');
    await radio.waitForPush('MSG_WAITING');
    await transport.send(encodeCommand({ type: 'SYNC_NEXT_MESSAGE' }));
    await transport.send(encodeCommand({ type: 'SYNC_NEXT_MESSAGE' }));
    const texts = got.flatMap((f) => (f.type === 'CONTACT_MSG_RECV_V3' || f.type === 'CHANNEL_MSG_RECV_V3' ? [f.text] : []));
    expect(texts.sort()).toEqual(['Alice: hi', 'psst']);
    expect(radio.frames.length).toBeGreaterThan(5);
    expect(world.onAir.map((o) => o.from)).toEqual(expect.arrayContaining(['alice', 'hilltop', 'radio']));
    rpt.offline();
    await world.stop();
    expect(world.stopped).toBe(true);
    expect(radio.stopped).toBe(true);
    expect(transport.getState()).toBe('idle');
  });
});
