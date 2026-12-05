/**
 * The World as a broadcast medium (docs/M2-CONTRACTS.md §2.1–§2.2): links, the on-air log, delivery timing,
 * offline nodes, drop/jitter determinism, warnings and teardown. No mesh routing involved.
 */
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { calculatePacketHash } from '../../src/packet/packet.js';
import { toHex } from '../../src/util/bytes.js';
import type { DeliveryEvent, DropEvent } from '../../src/world/types.js';
import { StrictModeError } from '../../src/world/world.js';
import { makeWorld, Recorder, rawBytes, rawPacket } from './helpers.js';

describe('World links', () => {
  it('links are undirected, listed in creation order, replaceable, and removable', () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    new Recorder(w, { id: 'c' });
    w.link(a, b, { snr: 5, rssi: -80 });
    w.link('c', 'a', { snr: 1, rssi: -100, reverse: { snr: 2 } });
    expect(w.links().map((l) => [l.a, l.b])).toEqual([
      ['a', 'b'],
      ['c', 'a'],
    ]);
    expect(w.neighbours(a).map((n) => n.id)).toEqual(['b', 'c']);
    expect(w.neighbours('b').map((n) => n.id)).toEqual(['a']);
    const ca = w.links()[1];
    expect(ca?.ab).toMatchObject({ snr: 1, rssi: -100 });
    expect(ca?.ba).toMatchObject({ snr: 2, rssi: -100 });

    // Replace in place (keeps the position), oriented by the new call.
    w.link(a, b, { snr: 9, rssi: -60 });
    expect(w.links()).toHaveLength(2);
    expect(w.links()[0]?.ab.snr).toBe(9);

    expect(w.unlink(b, a)).toBe(true);
    expect(w.unlink(b, a)).toBe(false);
    expect(w.neighbours(a).map((n) => n.id)).toEqual(['c']);
    expect(() => w.link(a, a, { snr: 0, rssi: 0 })).toThrow(/itself/);
    expect(() => w.link(a, 'nope', { snr: 0, rssi: 0 })).toThrow(/unknown node/);
    expect(() => w.link(a, b, { snr: 0, rssi: 0, drop: 2 })).toThrow(RangeError);
  });

  it('registers nodes once and resolves refs', () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    expect(w.node('a')).toBe(a);
    expect(w.node(a)).toBe(a);
    expect(w.node('x')).toBeUndefined();
    expect(() => new Recorder(w, { id: 'a' })).toThrow(/duplicate/);
    const other = makeWorld();
    const foreign = new Recorder(other, { id: 'a' });
    expect(w.node(foreign)).toBeUndefined();
  });

  it('derives identities from the seed and the node id, independent of creation order', () => {
    const w1 = makeWorld({ seed: 7 });
    const x1 = new Recorder(w1, { id: 'x' });
    const y1 = new Recorder(w1, { id: 'y' });
    const w2 = makeWorld({ seed: 7 });
    const y2 = new Recorder(w2, { id: 'y' });
    const x2 = new Recorder(w2, { id: 'x' });
    expect(toHex(x1.publicKey)).toBe(toHex(x2.publicKey));
    expect(toHex(y1.publicKey)).toBe(toHex(y2.publicKey));
    const w3 = makeWorld({ seed: 8 });
    expect(toHex(new Recorder(w3, { id: 'x' }).publicKey)).not.toBe(toHex(x1.publicKey));
  });
});

describe('World.transmit', () => {
  it('logs the transmission and delivers to every neighbour after the hop latency, never to itself', async () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    const c = new Recorder(w, { id: 'c' });
    const far = new Recorder(w, { id: 'far' });
    w.link(a, b, { snr: 7.25, rssi: -70 });
    w.link(a, c, { snr: -3.5, rssi: -110 });
    w.link(c, far, { snr: 0, rssi: -90 });
    const t0 = w.clock.now();
    const pkt = rawPacket(1, { path: Uint8Array.of(0xaa, 0xbb) });
    const entry = w.transmit(a, pkt);
    expect(entry).toMatchObject({
      seq: 1,
      at: t0,
      from: 'a',
      payloadType: 'RAW_CUSTOM',
      routeType: 'FLOOD',
      path: ['aa', 'bb'],
      hops: 2,
      relays: 0, // put on air by hand: a pre-filled path is not a relay the world performed
      hash: toHex(calculatePacketHash(pkt)),
    });
    expect(w.onAir).toEqual([entry]);
    expect(b.heard).toHaveLength(0); // never synchronous

    await w.advance(299);
    expect(b.heard).toHaveLength(0);
    await w.advance(1);
    expect(b.heard.map((h) => h.rx)).toEqual([{ snr: 7.25, rssi: -70, from: 'a', at: t0 + 300, relays: 0 }]);
    expect(c.heard[0]?.rx).toMatchObject({ snr: -3.5, rssi: -110 });
    expect(a.heard).toHaveLength(0);
    expect(far.heard).toHaveLength(0); // the medium never relays
    expect(b.heard[0]?.raw).toEqual(entry?.raw);
  });

  it('meta.relays becomes the entry relays and travels with every delivered copy', async () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    w.link(a, b, { snr: 1, rssi: -90 });
    const entry = w.transmit(a, rawPacket(2), { relays: 3 });
    expect(entry).toMatchObject({ relays: 3, hops: 0 });
    await w.advance(300);
    expect(b.heard[0]?.rx.relays).toBe(3);
  });

  it('is asynchronous even at zero latency, and per-link latency orders deliveries', async () => {
    const w = makeWorld({ hopLatencyMs: 0 });
    const a = new Recorder(w, { id: 'a' });
    const slow = new Recorder(w, { id: 'slow' });
    const fast = new Recorder(w, { id: 'fast' });
    w.link(a, slow, { snr: 0, rssi: 0, latency: '250ms' });
    w.link(a, fast, { snr: 0, rssi: 0 });
    const order: string[] = [];
    w.on('deliver', (e: DeliveryEvent) => order.push(`${e.to}@${e.at - w.clock.now()}`));
    w.transmit(a, rawBytes(1));
    expect(fast.heard).toHaveLength(0);
    await w.advance(0);
    expect(fast.heard).toHaveLength(1);
    expect(slow.heard).toHaveLength(0);
    await w.advance(250);
    expect(slow.heard).toHaveLength(1);
    expect(order.map((o) => o.split('@')[0])).toEqual(['fast', 'slow']);
  });

  it('logs every delivered copy in world.delivered, in delivery order, as emitted by deliver', async () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    const c = new Recorder(w, { id: 'c' });
    w.link(a, b, { snr: 6, rssi: -75, latency: 100 });
    w.link(a, c, { snr: -2, rssi: -105 });
    const emitted: DeliveryEvent[] = [];
    w.on('deliver', (e) => emitted.push(e));
    const t0 = w.clock.now();
    const entry = w.transmit(a, rawBytes(1));
    expect(w.delivered).toEqual([]); // nothing delivered yet
    await w.advance(300);
    expect(w.delivered).toEqual([
      { entry, to: 'b', at: t0 + 100, snr: 6, rssi: -75 },
      { entry, to: 'c', at: t0 + 300, snr: -2, rssi: -105 },
    ]);
    expect(w.delivered[0]?.entry).toBe(entry); // the on-air entry itself, not a copy
    expect(emitted).toEqual(w.delivered);
  });

  it('applies reverse-direction settings', async () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    w.link(a, b, { snr: 10, rssi: -50, reverse: { snr: -5, latency: 50 } });
    w.transmit(b, rawBytes(1));
    await w.advance(50);
    expect(a.heard[0]?.rx).toMatchObject({ snr: -5, rssi: -50 });
    w.transmit(a, rawBytes(2));
    await w.advance(300);
    expect(b.heard[0]?.rx).toMatchObject({ snr: 10, rssi: -50 });
  });

  it('keeps undecodable bytes on air as UNKNOWN', async () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    w.link(a, b, { snr: 0, rssi: 0 });
    const junk = Uint8Array.of(0x05, 0xff); // path_len 0xFF: hash size 4 is reserved
    const e = w.transmit(a, junk);
    expect(e?.payloadType).toBe('UNKNOWN');
    await w.advance(300);
    expect(b.heard[0]?.raw).toEqual(junk);
  });

  it('warns (and does not transmit) when a Packet fails to encode', () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const e = w.transmit(a, rawPacket(1, { payload: new Uint8Array(200) }));
    expect(e).toBeUndefined();
    expect(w.onAir).toHaveLength(0);
    expect(w.warnings[0]).toMatchObject({ source: 'a', message: expect.stringMatching(/failed to build/) });
  });

  it('logs TRACE paths as one SNR byte per hop', () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const e = w.transmit(
      a,
      rawPacket(1, {
        routeType: ROUTE_TYPE.DIRECT,
        payloadType: PAYLOAD_TYPE.TRACE,
        path: Uint8Array.of(0x1c, 0xf4),
        payload: new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x22]),
      }),
    );
    expect(e).toMatchObject({ payloadType: 'TRACE', routeType: 'DIRECT', path: ['1c', 'f4'], hops: 2 });
  });
});

describe('offline nodes and in-flight changes', () => {
  it('an offline sender transmits nothing; an offline receiver drops the copy', async () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    w.link(a, b, { snr: 0, rssi: 0 });
    const drops: DropEvent[] = [];
    w.on('drop', (d) => drops.push(d));

    a.offline();
    expect(a.isOnline).toBe(false);
    expect(w.transmit(a, rawBytes(1))).toBeUndefined();
    expect(w.onAir).toHaveLength(0);
    expect(w.warnings).toHaveLength(0);

    a.online();
    w.transmit(a, rawBytes(2));
    b.offline();
    await w.advance(300);
    expect(b.heard).toHaveLength(0);
    expect(drops.map((d) => d.reason)).toEqual(['offline']);
    expect(w.delivered).toEqual([]); // drops are not deliveries

    b.online();
    w.transmit(a, rawBytes(3));
    await w.advance(300);
    expect(b.heard).toHaveLength(1);
  });

  it('copies in flight are dropped when the link is removed (even if re-created)', async () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    w.link(a, b, { snr: 0, rssi: 0 });
    const reasons: string[] = [];
    w.on('drop', (d) => reasons.push(d.reason));
    w.transmit(a, rawBytes(1));
    w.unlink(a, b);
    w.link(a, b, { snr: 0, rssi: 0 });
    await w.advance(300);
    expect(b.heard).toHaveLength(0);
    expect(reasons).toEqual(['unlinked']);
    // Replacing settings keeps copies in flight.
    w.transmit(a, rawBytes(2));
    w.link(a, b, { snr: 3, rssi: 0 });
    await w.advance(300);
    expect(b.heard).toHaveLength(1);
  });
});

describe('drop and jitter determinism', () => {
  async function run(seed: number): Promise<{ delivered: number[]; snrs: number[]; ats: number[] }> {
    const w = makeWorld({ seed });
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    w.link(a, b, { snr: 5, rssi: -80, drop: 0.3, jitter: { snr: 2, rssi: 4, ms: 100 } });
    for (let i = 0; i < 200; i++) w.transmit(a, rawBytes(i & 0xff));
    await w.advance(1000);
    const t0 = w.onAir[0]?.at ?? 0;
    return {
      delivered: b.heard.map((h) => h.raw[2] as number),
      snrs: b.heard.map((h) => h.rx.snr),
      ats: b.heard.map((h) => h.rx.at - t0),
    };
  }

  it('same seed ⇒ same losses and jitter; different seed ⇒ different', async () => {
    const r1 = await run(42);
    const r2 = await run(42);
    const r3 = await run(43);
    expect(r1).toEqual(r2);
    expect(r3.delivered).not.toEqual(r1.delivered);
    // ~30% loss
    expect(r1.delivered.length).toBeGreaterThan(110);
    expect(r1.delivered.length).toBeLessThan(170);
    for (const s of r1.snrs) expect(Math.abs(s - 5)).toBeLessThanOrEqual(2);
    for (const t of r1.ats) {
      expect(t).toBeGreaterThanOrEqual(300);
      expect(t).toBeLessThanOrEqual(400);
    }
    expect(new Set(r1.snrs).size).toBeGreaterThan(50);
  });

  it('drop=1 loses everything with reason link-drop; a bare jitter number is ±SNR', async () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    const c = new Recorder(w, { id: 'c' });
    w.link(a, b, { snr: 0, rssi: 0, drop: 1 });
    w.link(a, c, { snr: 0, rssi: -90, jitter: 1 });
    const reasons: string[] = [];
    w.on('drop', (d) => reasons.push(d.reason));
    for (let i = 0; i < 5; i++) w.transmit(a, rawBytes(i));
    await w.advance(300);
    expect(b.heard).toHaveLength(0);
    expect(reasons).toEqual(Array(5).fill('link-drop'));
    expect(w.delivered.map((e) => e.to)).toEqual(Array(5).fill('c')); // lost copies are not logged
    expect(c.heard.every((h) => Math.abs(h.rx.snr) <= 1 && h.rx.rssi === -90)).toBe(true);
  });
});

describe('warnings and lifecycle', () => {
  it('warn records and emits; strict mode throws StrictModeError after emitting', () => {
    const w = makeWorld();
    const seen: string[] = [];
    w.on('warning', (x) => seen.push(x.message));
    w.warn('world', 'hello', { x: 1 });
    expect(w.warnings[0]).toMatchObject({ source: 'world', message: 'hello', details: { x: 1 } });
    expect(seen).toEqual(['hello']);

    const s = makeWorld({ strict: true });
    let emitted = false;
    s.on('warning', () => {
      emitted = true;
    });
    expect(() => s.warn('radio', 'boom')).toThrow(StrictModeError);
    expect(emitted).toBe(true);
    expect(s.warnings).toHaveLength(1);
  });

  it('play runs a scenario script on the world clock (M3; full coverage in tests/scenario)', async () => {
    const w = makeWorld();
    const t0 = w.clock.now();
    await expect(w.play((s) => s.wait('2s'))).resolves.toMatchObject({ steps: 1, iterations: 1, stopped: false });
    expect(w.clock.now() - t0).toBe(2000);
  });

  it('stop is idempotent, cancels in-flight deliveries and world timers, and silences transmit', async () => {
    const clock = new VirtualClock();
    const w = makeWorld({ clock });
    const a = new Recorder(w, { id: 'a' });
    const b = new Recorder(w, { id: 'b' });
    w.link(a, b, { snr: 0, rssi: 0 });
    let fired = false;
    w.timers.setTimeout(() => {
      fired = true;
    }, 100);
    w.transmit(a, rawBytes(1));
    expect(w.timers.pending).toBe(2);
    let stops = 0;
    w.on('stop', () => stops++);
    const p1 = w.stop();
    expect(w.stopped).toBe(true);
    expect(w.stop()).toBe(p1);
    await p1;
    expect(stops).toBe(1);
    expect(w.timers.pending).toBe(0);
    await clock.advance(1000); // shared clock is not disposed
    expect(fired).toBe(false);
    expect(b.heard).toHaveLength(0);
    expect(w.transmit(a, rawBytes(2))).toBeUndefined();
    w.timers.setTimeout(() => {
      fired = true;
    }, 0);
    await clock.advance(10);
    expect(fired).toBe(false);
  });

  it('stop always tears down: a throwing radio "disconnect" listener rejects stop() but timers, clock and the stop event still go', async () => {
    const w = makeWorld();
    const radio = w.radio();
    const a = w.companion({ name: 'A' });
    w.link(a, radio, { snr: 5, rssi: -80 });
    radio.connectInProcess();
    radio.on('disconnect', () => {
      throw new Error('listener boom');
    });
    a.dm('radio', 'x', { delay: 5000 });
    expect(w.timers.pending).toBe(1);
    let stops = 0;
    w.on('stop', () => stops++);
    await expect(w.stop()).rejects.toThrow('listener boom');
    expect(w.stopped).toBe(true);
    expect(w.timers.pending).toBe(0);
    expect(stops).toBe(1);
    expect(radio.connections).toEqual([]);
    await expect(w.stop()).rejects.toThrow('listener boom'); // idempotent: same settled promise
  });

  it('timers.cancelAll cancels only this scope', async () => {
    const clock = new VirtualClock();
    const w = makeWorld({ clock });
    let world = 0;
    let outside = 0;
    w.timers.setTimeout(() => world++, 10);
    const h = w.timers.setTimeout(() => world++, 10);
    clock.setTimeout(() => outside++, 10);
    h.cancel();
    expect(w.timers.pending).toBe(1);
    w.timers.cancelAll();
    await clock.advance(20);
    expect([world, outside]).toEqual([0, 1]);
    const slept = w.timers.sleep('1s').then(() => 'done');
    await clock.advance('1s');
    await expect(slept).resolves.toBe('done');
  });
});

describe('node RTC and online events', () => {
  it('nodes get an RTC offset from the world clock and emit online/offline once per change', () => {
    const w = makeWorld();
    const a = new Recorder(w, { id: 'a', rtc: { offset: '-90s' } });
    expect(a.rtc.now()).toBe(Math.floor(w.clock.now() / 1000) - 90);
    const events: string[] = [];
    a.on('offline', () => events.push('off'));
    a.on('online', () => events.push('on'));
    a.offline().offline().online().online();
    expect(events).toEqual(['off', 'on']);
  });
});
