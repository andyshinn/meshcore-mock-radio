/**
 * Routing through the world: every node runs its own Mesh router (port of firmware Dispatcher/Mesh), the
 * world is only the medium. Flood relays append path hashes (fw: Mesh.cpp:344-357), dedup by packet hash
 * (fw: Mesh.cpp:141, 222-223; SimpleMeshTables), direct packets follow their path with next-hop checks
 * (fw: Mesh.cpp:72-110), TRACE appends per-hop SNR (fw: Mesh.cpp:42-62), repeater forwarding rules
 * (fw: simple_repeater-MyMesh.cpp:434-458).
 *
 * Packets are structural (no crypto) except the advert hop-limit test.
 */
import { describe, expect, it } from 'vitest';
import { PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { createTrace } from '../../src/mesh/index.js';
import type { InboundPacket, TraceRecv } from '../../src/mesh/types.js';
import type { Packet } from '../../src/packet/packet.js';
import type { PathHashSize } from '../../src/packet/path.js';
import { toHex } from '../../src/util/bytes.js';
import type { BaseNode } from '../../src/world/node.js';
import { CompanionNode } from '../../src/world/nodes/companion.js';
import { RepeaterNode } from '../../src/world/nodes/repeater.js';
import type { CompanionOptions, OnAirEntry, RepeaterOptions, WorldPort } from '../../src/world/types.js';
import type { World } from '../../src/world/world.js';
import { makeWorld } from './helpers.js';

/** Companion with its router exposed and TRACE arrivals recorded. */
class TestCompanion extends CompanionNode {
  readonly traces: TraceRecv[] = [];
  constructor(world: WorldPort, opts: CompanionOptions = {}) {
    super(world, opts);
  }
  get router() {
    return this.mesh;
  }
  protected override onTraceRecv(_inbound: InboundPacket, trace: TraceRecv): void {
    this.traces.push(trace);
  }
}

const L = { snr: 5, rssi: -80 } as const;

/** A GRP_TXT on a channel nobody has: relayed by repeaters, decrypted by no one. */
function grp(tag: number): Packet {
  return {
    routeType: ROUTE_TYPE.FLOOD,
    payloadType: PAYLOAD_TYPE.GRP_TXT,
    payloadVersion: 0,
    pathHashSize: 1,
    path: new Uint8Array(0),
    payload: Uint8Array.from([0x00, 0xde, 0xad, tag, ...new Array(15).fill(tag)]),
  };
}

/** A TXT_MSG-shaped datagram (fake ciphertext) from `from` to `to`. */
function datagram(from: BaseNode, to: BaseNode, tag: number): Packet {
  return {
    routeType: ROUTE_TYPE.DIRECT,
    payloadType: PAYLOAD_TYPE.TXT_MSG,
    payloadVersion: 0,
    pathHashSize: 1,
    path: new Uint8Array(0),
    payload: Uint8Array.from([
      to.publicKey[0] as number,
      from.publicKey[0] as number,
      0xbe,
      0xef,
      ...new Array(16).fill(tag),
    ]),
  };
}

function hashOf(n: BaseNode, size: PathHashSize = 1): string {
  return toHex(n.publicKey.subarray(0, size));
}

function summary(w: World, since = 0): Array<{ from: string; path: string[]; dt: number }> {
  const t0 = w.onAir[since]?.at ?? 0;
  return w.onAir.slice(since).map((e: OnAirEntry) => ({ from: e.from, path: e.path, dt: e.at - t0 }));
}

function setup(seed = 3) {
  const w = makeWorld({ seed });
  const companion = (id: string, o: CompanionOptions = {}) => new TestCompanion(w, { id, ...o });
  const repeater = (id: string, o: RepeaterOptions = {}) => new RepeaterNode(w, { id, ...o });
  return { w, companion, repeater };
}

function expectDistinctHashes(nodes: BaseNode[], size: PathHashSize = 1): void {
  expect(new Set(nodes.map((n) => hashOf(n, size))).size).toBe(nodes.length);
}

describe('flood relaying', () => {
  it('a chain produces one relay per repeater with the path growing hop by hop, 300 ms apart', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const r1 = repeater('r1');
    const r2 = repeater('r2');
    const r3 = repeater('r3');
    const b = companion('b');
    expectDistinctHashes([a, r1, r2, r3, b]);
    w.link(a, r1, L);
    w.link(r1, r2, L);
    w.link(r2, r3, L);
    w.link(r3, b, L);
    const relays: string[] = [];
    for (const r of [r1, r2, r3]) r.on('relay', (e) => relays.push(`${r.id}:${e.seq}`));
    const heardByB: number[] = [];
    b.on('rx', (_raw, rx) => heardByB.push(rx.at));

    a.router.sendFlood(grp(1));
    await w.advance('5s');

    expect(summary(w)).toEqual([
      { from: 'a', path: [], dt: 0 },
      { from: 'r1', path: [hashOf(r1)], dt: 300 },
      { from: 'r2', path: [hashOf(r1), hashOf(r2)], dt: 600 },
      { from: 'r3', path: [hashOf(r1), hashOf(r2), hashOf(r3)], dt: 900 },
    ]);
    expect(new Set(w.onAir.map((e) => e.hash)).size).toBe(1); // hash excludes the path
    expect(w.onAir.map((e) => e.hops)).toEqual([0, 1, 2, 3]);
    expect(w.onAir.map((e) => e.relays)).toEqual([0, 1, 2, 3]); // floods: relays === hops
    expect(relays).toEqual(['r1:2', 'r2:3', 'r3:4']);
    expect(heardByB).toHaveLength(1);
  });

  it.each([2, 3] as const)('relays append %i-byte hashes when the originator floods with that size', async (size) => {
    const { w, companion, repeater } = setup();
    const a = companion('a', { pathHashSize: size });
    const r1 = repeater('r1');
    const r2 = repeater('r2');
    w.link(a, r1, L);
    w.link(r1, r2, L);
    a.router.sendFlood(grp(1), { pathHashSize: size });
    await w.advance('2s');
    expect(w.onAir.map((e) => e.path)).toEqual([[], [hashOf(r1, size)], [hashOf(r1, size), hashOf(r2, size)]]);
    expect(w.onAir.map((e) => e.packet.pathHashSize)).toEqual([size, size, size]);
  });

  it('a diamond: both branches relay once, the merge node relays only the first copy it hears', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const r1 = repeater('r1');
    const r2 = repeater('r2');
    const r3 = repeater('r3');
    const b = companion('b');
    expectDistinctHashes([a, r1, r2, r3, b]);
    w.link(a, r1, L);
    w.link(a, r2, L);
    w.link(r1, r3, L);
    w.link(r2, r3, L);
    w.link(r3, b, L);
    a.router.sendFlood(grp(1));
    await w.advance('5s');
    expect(summary(w)).toEqual([
      { from: 'a', path: [], dt: 0 },
      { from: 'r1', path: [hashOf(r1)], dt: 300 },
      { from: 'r2', path: [hashOf(r2)], dt: 300 },
      { from: 'r3', path: [hashOf(r1), hashOf(r3)], dt: 600 },
    ]);
  });

  it('first copy wins: a faster branch decides the merge node path', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const r1 = repeater('r1');
    const r2 = repeater('r2');
    const r3 = repeater('r3');
    w.link(a, r1, L);
    w.link(a, r2, { ...L, latency: 50 });
    w.link(r1, r3, L);
    w.link(r2, r3, { ...L, latency: 50 });
    a.router.sendFlood(grp(1));
    await w.advance('5s');
    expect(summary(w)).toEqual([
      { from: 'a', path: [], dt: 0 },
      { from: 'r2', path: [hashOf(r2)], dt: 50 },
      { from: 'r3', path: [hashOf(r2), hashOf(r3)], dt: 100 },
      { from: 'r1', path: [hashOf(r1)], dt: 300 },
    ]);
  });

  it('dedup: fully meshed repeaters each relay exactly once and the originator ignores echoes', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const rs = [repeater('r1'), repeater('r2'), repeater('r3'), repeater('r4')];
    for (const r of rs) w.link(a, r, L);
    for (let i = 0; i < rs.length; i++)
      for (let j = i + 1; j < rs.length; j++) w.link(rs[i] as BaseNode, rs[j] as BaseNode, L);
    a.router.sendFlood(grp(1));
    await w.advance('5s');
    expect(w.onAir).toHaveLength(1 + rs.length);
    expect(w.onAir.slice(1).map((e) => e.hops)).toEqual([1, 1, 1, 1]);
    // A second, different packet is relayed again (dedup is per packet hash).
    a.router.sendFlood(grp(2));
    await w.advance('5s');
    expect(w.onAir).toHaveLength(2 * (1 + rs.length));
  });

  it('companions never relay (fw: Mesh.cpp:14)', async () => {
    const { w, companion } = setup();
    const a = companion('a');
    const b = companion('b');
    const c = companion('c');
    w.link(a, b, L);
    w.link(b, c, L);
    a.router.sendFlood(grp(1));
    await w.advance('2s');
    expect(w.onAir).toHaveLength(1);
  });
});

describe('repeater forwarding rules (fw: simple_repeater-MyMesh.cpp:434-458)', () => {
  it('stops relaying at flood.max hops', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const rs = [1, 2, 3, 4].map((i) => repeater(`r${i}`, { floodMax: 2 }));
    w.link(a, rs[0] as BaseNode, L);
    for (let i = 0; i + 1 < rs.length; i++) w.link(rs[i] as BaseNode, rs[i + 1] as BaseNode, L);
    a.router.sendFlood(grp(1));
    await w.advance('5s');
    expect(w.onAir.map((e) => [e.from, e.hops])).toEqual([
      ['a', 0],
      ['r1', 1],
      ['r2', 2],
    ]);
  });

  it('adverts stop at flood.advert.max (default 8 hops)', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const rs = Array.from({ length: 10 }, (_, i) => repeater(`r${i + 1}`));
    w.link(a, rs[0] as BaseNode, L);
    for (let i = 0; i + 1 < rs.length; i++) w.link(rs[i] as BaseNode, rs[i + 1] as BaseNode, L);
    const e = a.advert();
    expect(e?.payloadType).toBe('ADVERT');
    await w.advance('10s');
    expect(w.onAir.map((x) => x.hops)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('no regions configured: scoped TRANSPORT_FLOOD (code[0] != 0) is not relayed; code 0 matches the wildcard (fw: :440-443, helpers-RegionMap.cpp:190-205)', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const r = repeater('r');
    const b = companion('b');
    w.link(a, r, L);
    w.link(r, b, L);
    a.router.sendFlood(grp(1), { transportCodes: [0x1234, 0] });
    await w.advance('2s');
    expect(w.onAir.map((e) => [e.from, e.routeType])).toEqual([['a', 'TRANSPORT_FLOOD']]);
    a.router.sendFlood(grp(2), { transportCodes: [0, 0] });
    await w.advance('2s');
    expect(w.onAir.map((e) => e.from)).toEqual(['a', 'a', 'r']);
  });

  it('repeat off (disableForward) silences a repeater; it can be switched back on', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const r1 = repeater('r1', { disableForward: true });
    w.link(a, r1, L);
    a.router.sendFlood(grp(1));
    await w.advance('2s');
    expect(w.onAir).toHaveLength(1);
    r1.disableForward = false;
    a.router.sendFlood(grp(2));
    await w.advance('2s');
    expect(w.onAir.map((e) => e.from)).toEqual(['a', 'a', 'r1']);
  });

  it('an offline repeater is silent; back online it relays again', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const r1 = repeater('r1');
    const r2 = repeater('r2');
    w.link(a, r1, L);
    w.link(r1, r2, L);
    r2.offline();
    a.router.sendFlood(grp(1));
    await w.advance('2s');
    expect(w.onAir.map((e) => e.from)).toEqual(['a', 'r1']);
    r2.online();
    a.router.sendFlood(grp(2));
    await w.advance('2s');
    expect(w.onAir.map((e) => e.from)).toEqual(['a', 'r1', 'a', 'r1', 'r2']);
  });
});

describe('direct routing (fw: Mesh.cpp:72-110)', () => {
  function line() {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const r1 = repeater('r1');
    const r2 = repeater('r2');
    const b = companion('b');
    expectDistinctHashes([a, r1, r2, b]);
    w.link(a, r1, L);
    w.link(r1, r2, L);
    w.link(r2, b, L);
    w.link(a, r2, L); // r2 hears a directly but is not the next hop
    return { w, a, r1, r2, b };
  }

  it('follows the path; only the next hop relays, removing itself', async () => {
    const { w, a, r1, r2, b } = line();
    const heard: number[] = [];
    b.on('rx', (_raw, rx) => heard.push(rx.at - (w.onAir[0]?.at ?? 0)));
    a.router.sendDirect(datagram(a, b, 1), Uint8Array.of(r1.publicKey[0] as number, r2.publicKey[0] as number), 2);
    await w.advance('5s');
    expect(summary(w)).toEqual([
      { from: 'a', path: [hashOf(r1), hashOf(r2)], dt: 0 },
      { from: 'r1', path: [hashOf(r2)], dt: 300 },
      { from: 'r2', path: [], dt: 600 },
    ]);
    expect(w.onAir.every((e) => e.routeType === 'DIRECT')).toBe(true);
    // The path shrinks per hop while the relay count grows; r2 also heard a's copy (not its hop) and ignored it.
    expect(w.onAir.map((e) => [e.hops, e.relays])).toEqual([
      [2, 0],
      [1, 1],
      [0, 2],
    ]);
    expect(heard).toEqual([900]);
  });

  it('a broken path (next hop offline or unlinked) silently fails', async () => {
    const { w, a, r1, r2, b } = line();
    const heard: number[] = [];
    b.on('rx', () => heard.push(1));
    r2.offline();
    a.router.sendDirect(datagram(a, b, 1), Uint8Array.of(r1.publicKey[0] as number, r2.publicKey[0] as number), 2);
    await w.advance('5s');
    expect(w.onAir.map((e) => e.from)).toEqual(['a', 'r1']);
    expect(heard).toEqual([]);

    r2.online();
    w.unlink(r1, r2);
    a.router.sendDirect(datagram(a, b, 2), Uint8Array.of(r1.publicKey[0] as number, r2.publicKey[0] as number), 2);
    await w.advance('5s');
    expect(w.onAir.map((e) => e.from)).toEqual(['a', 'r1', 'a', 'r1']);
    expect(heard).toEqual([]);
  });
});

describe('TRACE (fw: Mesh.cpp:42-62)', () => {
  it('each hop appends its received SNR (int8 dB×4) and the end of the path reports it', async () => {
    const { w, companion, repeater } = setup();
    const a = companion('a');
    const r1 = repeater('r1');
    const r2 = repeater('r2');
    const b = companion('b');
    w.link(a, r1, { snr: 6.25, rssi: -70 });
    w.link(r1, r2, { snr: -2.5, rssi: -100 });
    w.link(r2, b, { snr: 1, rssi: -90 });
    const trace = createTrace(0x01020304, 0, 0);
    a.router.sendDirect(trace, Uint8Array.of(r1.publicKey[0] as number, r2.publicKey[0] as number), 2);
    await w.advance('5s');
    expect(w.onAir.map((e) => [e.from, e.payloadType, e.path])).toEqual([
      ['a', 'TRACE', []],
      ['r1', 'TRACE', ['19']],
      ['r2', 'TRACE', ['19', 'f6']],
    ]);
    expect(w.onAir.map((e) => e.relays)).toEqual([0, 1, 2]);
    expect(b.traces).toHaveLength(1);
    expect([...(b.traces[0]?.pathSnrs ?? [])]).toEqual([0x19, 0xf6]);
  });
});

describe('determinism with lossy links', () => {
  async function run(seed: number): Promise<string[]> {
    const w = makeWorld({ seed });
    const a = new TestCompanion(w, { id: 'a' });
    const rs = [1, 2, 3, 4].map((i) => new RepeaterNode(w, { id: `r${i}` }));
    const lossy = { ...L, drop: 0.4, jitter: { snr: 1, ms: 40 } };
    w.link(a, rs[0] as BaseNode, lossy);
    w.link(a, rs[1] as BaseNode, lossy);
    w.link(rs[0] as BaseNode, rs[2] as BaseNode, lossy);
    w.link(rs[1] as BaseNode, rs[2] as BaseNode, lossy);
    w.link(rs[2] as BaseNode, rs[3] as BaseNode, lossy);
    for (let i = 0; i < 20; i++) {
      a.router.sendFlood(grp(i));
      await w.advance('2s');
    }
    return w.onAir.map((e) => `${e.at}:${e.from}:${e.path.join('.')}`);
  }

  it('same seed ⇒ identical on-air log; another seed ⇒ different', async () => {
    const one = await run(11);
    expect(await run(11)).toEqual(one);
    expect(await run(12)).not.toEqual(one);
  });
});
