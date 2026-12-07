/**
 * A bare test client for the sensor tests: knows the sensor, sends ANON_REQ / REQ / TXT_MSG / PATH / CONTROL and
 * records what comes back (built with the src/mesh builders).
 */
import { ADV_TYPE, PATH_EXTRA_TYPE_NONE, PAYLOAD_TYPE } from '../../src/constants/packet.js';
import { createAnonDatagram, createControlData, createDatagram, createPathReturn } from '../../src/mesh/builders.js';
import type { InboundPacket, PathRecv, PeerMatch } from '../../src/mesh/types.js';
import type { Packet } from '../../src/packet/packet.js';
import { ByteWriter } from '../../src/util/bytes.js';
import { BaseNode } from '../../src/world/node.js';
import type { BaseNodeEvents, WorldPort } from '../../src/world/types.js';

export interface Peer {
  publicKey: Uint8Array;
  secret: Uint8Array;
}

export interface Got {
  via: 'path' | 'datagram' | 'control';
  /** RESPONSE / TXT_MSG for datagrams; the extra type for PATH returns. */
  type: number;
  data: Uint8Array;
  inbound: InboundPacket;
}

export type Route = 'flood' | 'direct';

/** A bare client: knows the sensor, sends ANON_REQ / REQ / TXT_MSG / PATH / CONTROL, records replies. */
export class Client extends BaseNode<BaseNodeEvents, Peer> {
  readonly got: Got[] = [];
  private readonly peers: Peer[] = [];

  constructor(world: WorldPort, name: string) {
    super(world, 'companion', { name }, { name: (_i, id) => id });
  }

  protected advertType(): number {
    return ADV_TYPE.CHAT;
  }

  know(n: BaseNode): this {
    this.peers.push({ publicKey: n.publicKey, secret: this.sharedSecretWith(n.publicKey) });
    return this;
  }

  private send(pkt: Packet | undefined, route: Route): void {
    if (!pkt) throw new Error('packet did not build');
    if (route === 'flood') this.mesh.sendFlood(pkt);
    else this.mesh.sendZeroHop(pkt);
  }

  login(to: BaseNode, password: string, ts: number, route: Route = 'flood'): void {
    const data = new ByteWriter().u32(ts).utf8(password).finish();
    this.send(createAnonDatagram(this.identity, to.publicKey, this.sharedSecretWith(to.publicKey), data), route);
  }

  req(to: BaseNode, ts: number, reqType: number, payload: Uint8Array = new Uint8Array(4), route: Route = 'direct'): void {
    const data = new ByteWriter().u32(ts).u8(reqType).bytes(payload).finish();
    this.send(
      createDatagram(PAYLOAD_TYPE.REQ, this.identity, to.publicKey, this.sharedSecretWith(to.publicKey), data),
      route,
    );
  }

  txt(to: BaseNode, ts: number, txtType: number, text: string, route: Route = 'direct'): void {
    const data = new ByteWriter()
      .u32(ts)
      .u8(txtType << 2)
      .utf8(text)
      .finish();
    this.send(
      createDatagram(PAYLOAD_TYPE.TXT_MSG, this.identity, to.publicKey, this.sharedSecretWith(to.publicKey), data),
      route,
    );
  }

  /** A TXT_MSG with raw bytes after the 5-byte header (e.g. invalid UTF-8). */
  txtRaw(to: BaseNode, ts: number, txtType: number, text: Uint8Array, route: Route = 'direct'): void {
    const data = new ByteWriter()
      .u32(ts)
      .u8(txtType << 2)
      .bytes(text)
      .finish();
    this.send(
      createDatagram(PAYLOAD_TYPE.TXT_MSG, this.identity, to.publicKey, this.sharedSecretWith(to.publicKey), data),
      route,
    );
  }

  /** A zero-hop PATH (empty path) telling `to` to reply direct. */
  pathTo(to: BaseNode): void {
    const secret = this.sharedSecretWith(to.publicKey);
    const empty = new Uint8Array(0);
    this.send(
      createPathReturn(this.identity, to.publicKey, secret, empty, 0, PATH_EXTRA_TYPE_NONE, empty, this.prng),
      'direct',
    );
  }

  control(data: Uint8Array): void {
    this.send(createControlData(data), 'direct');
  }

  protected override searchPeersByHash(hash: number): readonly PeerMatch<Peer>[] {
    return this.peers
      .filter((p) => p.publicKey[0] === hash)
      .map((p) => ({ publicKey: p.publicKey, secret: p.secret, ref: p }));
  }

  protected override onPeerDataRecv(inbound: InboundPacket, type: number, _peer: PeerMatch<Peer>, data: Uint8Array): void {
    this.got.push({ via: 'datagram', type, data, inbound });
  }

  protected override onPeerPathRecv(inbound: InboundPacket, _peer: PeerMatch<Peer>, path: PathRecv): boolean {
    this.got.push({ via: 'path', type: path.extraType, data: path.extra, inbound });
    return false;
  }

  protected override onControlDataRecv(inbound: InboundPacket): void {
    this.got.push({ via: 'control', type: inbound.packet.payload[0] ?? 0, data: inbound.packet.payload, inbound });
  }
}
