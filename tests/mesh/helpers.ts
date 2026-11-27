/**
 * Test harness for the mesh layer: identities with distinct 1-byte hashes and a tiny radio medium that
 * wires `Mesh` routers together on a VirtualClock (a stand-in for the World, which lives in src/world).
 */
import { VirtualClock } from '../../src/clock/virtual.js';
import { sharedSecret } from '../../src/crypto/ecdh.js';
import { createIdentity, type Identity } from '../../src/crypto/identity.js';
import { Mesh } from '../../src/mesh/index.js';
import type { InboundPacket, MeshHooks, PeerMatch, RxInfo } from '../../src/mesh/types.js';
import { decodePacket, type Packet } from '../../src/packet/packet.js';
import { createPrng, type Prng } from '../../src/util/prng.js';

/** `n` identities whose first public-key byte (the 1-byte path/peer hash) is unique. */
export function identities(n: number, seed = 7): Identity[] {
  const prng = createPrng(seed);
  const out: Identity[] = [];
  const used = new Set<number>();
  while (out.length < n) {
    const id = createIdentity(prng);
    const h = id.publicKey[0] as number;
    if (used.has(h)) continue;
    used.add(h);
    out.push(id);
  }
  return out;
}

/** Two identities sharing the first public-key byte (a src-hash collision, fw: Mesh.cpp:148-152). */
export function collidingPair(seed = 11): [Identity, Identity] {
  const prng = createPrng(seed);
  const seen = new Map<number, Identity>();
  for (;;) {
    const id = createIdentity(prng);
    const h = id.publicKey[0] as number;
    const prev = seen.get(h);
    if (prev) return [prev, id];
    seen.set(h, id);
  }
}

export interface Heard {
  raw: Uint8Array;
  rx: RxInfo;
}

export interface TestNode {
  id: string;
  identity: Identity;
  mesh: Mesh<Identity, unknown>;
  /** Every raw copy heard (logRxRaw). */
  heard: Heard[];
  /** Every packet put on air (logTx), decoded. */
  sent: Packet[];
  prng: Prng;
  calls: { hook: string; inbound?: InboundPacket; args: unknown[] }[];
}

export interface NodeSpec {
  /** Allow forwarding (repeater / client repeat). Default false like `Mesh::allowPacketForward` (fw: Mesh.cpp:14). */
  forward?: boolean;
  /** Extra hooks; recording hooks run first. */
  hooks?: (node: TestNode) => MeshHooks<Identity, unknown>;
  /** Peers this node knows (default: every other node in the net). */
  peers?: Identity[];
}

/** A line/graph of `Mesh` routers on a shared VirtualClock. Links are symmetric, `latency` ms per hop. */
export class TestNet {
  readonly clock = new VirtualClock({ startTime: 1_767_225_600_000 });
  readonly nodes = new Map<string, TestNode>();
  readonly links = new Map<string, Set<string>>();
  readonly snr = new Map<string, number>();

  constructor(readonly latency = 100) {}

  add(id: string, identity: Identity, spec: NodeSpec = {}): TestNode {
    const node: TestNode = {
      id,
      identity,
      heard: [],
      sent: [],
      prng: createPrng(identity.publicKey[0] as number).fork(id),
      calls: [],
      mesh: undefined as unknown as Mesh<Identity, unknown>,
    };
    const rec =
      (hook: string) =>
      (inbound?: InboundPacket, ...args: unknown[]): void => {
        node.calls.push({ hook, ...(inbound ? { inbound } : {}), args });
      };
    const extra = spec.hooks?.(node) ?? {};
    const hooks: MeshHooks<Identity, unknown> = {
      logRxRaw: (raw, rx) => node.heard.push({ raw, rx }),
      logTx: (p) => node.sent.push(p),
      allowPacketForward: () => spec.forward ?? false,
      searchPeersByHash: (hash): PeerMatch<Identity>[] => {
        const peers = spec.peers ?? [...this.nodes.values()].filter((n) => n !== node).map((n) => n.identity);
        return peers
          .filter((p) => p.publicKey[0] === hash)
          .map((p) => ({ publicKey: p.publicKey, secret: sharedSecret(node.identity, p.publicKey), ref: p }));
      },
      onPeerDataRecv: (i, ...a) => rec('peerData')(i, ...a),
      onPeerPathRecv: (i, ...a) => {
        rec('peerPath')(i, ...a);
        return true;
      },
      onAnonDataRecv: (i, ...a) => rec('anonData')(i, ...a),
      onGroupDataRecv: (i, ...a) => rec('groupData')(i, ...a),
      onAdvertRecv: (i, ...a) => rec('advert')(i, ...a),
      onAckRecv: (i, ...a) => rec('ack')(i, ...a),
      onTraceRecv: (i, ...a) => rec('trace')(i, ...a),
      onControlDataRecv: (i) => rec('control')(i),
      onRawDataRecv: (i) => rec('raw')(i),
      ...extra,
    };
    node.mesh = new Mesh<Identity, unknown>({
      self: identity,
      hooks,
      scheduler: this.clock,
      prng: node.prng.fork('mesh'),
      transmit: (raw) => {
        this.deliver(id, raw);
        return true;
      },
    });
    this.nodes.set(id, node);
    this.links.set(id, new Set());
    return node;
  }

  link(a: string, b: string, snr = 8): this {
    this.links.get(a)?.add(b);
    this.links.get(b)?.add(a);
    this.snr.set(`${a}|${b}`, snr);
    this.snr.set(`${b}|${a}`, snr);
    return this;
  }

  node(id: string): TestNode {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`no node ${id}`);
    return n;
  }

  private deliver(from: string, raw: Uint8Array): void {
    for (const to of this.links.get(from) ?? []) {
      const snr = this.snr.get(`${from}|${to}`) ?? 0;
      this.clock.setTimeout(() => {
        this.node(to).mesh.receive(raw, { snr, rssi: -80, from, at: this.clock.now() });
      }, this.latency);
    }
  }

  async run(ms = 10_000): Promise<void> {
    await this.clock.advance(ms);
  }
}

export function callsOf(node: TestNode, hook: string) {
  return node.calls.filter((c) => c.hook === hook);
}

export function decoded(heard: Heard[]): Packet[] {
  return heard.map((h) => decodePacket(h.raw));
}
