/**
 * Repeater test harness: a RepeaterNode in a world with a virtual clock, driven directly with src/mesh builders from
 * a test identity (no MockRadio). Packets are handed to `rpt.receiveRaw` as if heard on air; everything the repeater
 * puts on air is collected from its `'tx'` events.
 */
import { VirtualClock } from '../../../src/clock/virtual.js';
import { PAYLOAD_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../../src/constants/packet.js';
import { sharedSecret } from '../../../src/crypto/ecdh.js';
import { createIdentity, type Identity } from '../../../src/crypto/identity.js';
import {
  composeAnonLogin,
  composeAnonRequest,
  composeRequest,
  composeTextMessage,
  openPeerDatagram,
} from '../../../src/mesh/index.js';
import type { PathRecv } from '../../../src/mesh/types.js';
import { encodePacket, type Packet } from '../../../src/packet/packet.js';
import type { PathHashSize } from '../../../src/packet/path.js';
import type { TxtMsgPlain } from '../../../src/packet/plain/txtMsg.js';
import { FW_1_17_PROFILE, FW_1_18_PROFILE, FW_1_19_PROFILE } from '../../../src/radio/profile.js';
import type { RadioProfile } from '../../../src/radio/types.js';
import { ByteWriter } from '../../../src/util/bytes.js';
import { createPrng } from '../../../src/util/prng.js';
import type { RepeaterNode } from '../../../src/world/nodes/repeater.js';
import type { OnAirEntry, RepeaterOptions } from '../../../src/world/types.js';
import { World } from '../../../src/world/world.js';

export interface RepeaterHarness {
  clock: VirtualClock;
  world: World;
  rpt: RepeaterNode;
  /** Everything the repeater put on air, in order. */
  sent: OnAirEntry[];
  /** Advance the virtual clock (replies are delayed 200 / 300 / 600 ms). */
  advance(ms: number): Promise<void>;
}

export type RepeaterTestProfile = 'fw-1.19' | 'fw-1.18' | 'fw-1.17';

/** Most repeater suites predate fw-1.19 and pin fw-1.18; the fw-1.19 switches have their own suite. */
export function setupRepeater(opts: RepeaterOptions = {}, profile: RepeaterTestProfile = 'fw-1.18'): RepeaterHarness {
  const clock = new VirtualClock();
  const p: RadioProfile =
    profile === 'fw-1.17' ? FW_1_17_PROFILE : profile === 'fw-1.19' ? FW_1_19_PROFILE : FW_1_18_PROFILE;
  const world = new World({ clock, ownsClock: true, seed: 1, profile: p, strict: false, hopLatencyMs: 300 });
  const rpt = world.repeater({ name: 'Hilltop', ...opts });
  const sent: OnAirEntry[] = [];
  rpt.on('tx', (e) => sent.push(e));
  return { clock, world, rpt, sent, advance: (ms) => clock.advance(ms) };
}

/** How a test packet arrives at the repeater. */
export interface Arrival {
  /** `'direct'` (default) = zero-hop DIRECT; `'flood'` = FLOOD with `path` hops already traversed. */
  route?: 'direct' | 'flood';
  /** Hop hashes already in the path (flood only). */
  path?: number[];
  pathHashSize?: PathHashSize;
  /** TRANSPORT_FLOOD with these codes (flood only). */
  transportCodes?: [number, number];
  snr?: number;
  rssi?: number;
}

export function arrive(p: Packet, a: Arrival = {}): Packet {
  if ((a.route ?? 'direct') === 'direct') {
    return { ...p, routeType: ROUTE_TYPE.DIRECT, path: new Uint8Array(0), pathHashSize: 1 };
  }
  const out: Packet = {
    ...p,
    routeType: a.transportCodes ? ROUTE_TYPE.TRANSPORT_FLOOD : ROUTE_TYPE.FLOOD,
    path: Uint8Array.from(a.path ?? []),
    pathHashSize: a.pathHashSize ?? 1,
  };
  if (a.transportCodes) out.transportCodes = a.transportCodes;
  else delete out.transportCodes;
  return out;
}

/** What a client decrypts from one repeater transmission. */
export type OpenedReply =
  | { kind: 'response'; entry: OnAirEntry; data: Uint8Array }
  | { kind: 'path'; entry: OnAirEntry; path: PathRecv; data: Uint8Array }
  | { kind: 'txt'; entry: OnAirEntry; message: TxtMsgPlain; data: Uint8Array };

/** A test client (its own identity) talking to one repeater. */
export class TestClient {
  readonly identity: Identity;
  readonly secret: Uint8Array;
  private clock = 0;

  constructor(
    readonly h: RepeaterHarness,
    seed = 7,
  ) {
    this.identity = createIdentity(createPrng(seed));
    this.secret = sharedSecret(this.identity, h.rpt.publicKey);
    this.clock = h.rpt.rtc.now();
  }

  get publicKey(): Uint8Array {
    return this.identity.publicKey;
  }

  /** A strictly increasing sender timestamp (like `getCurrentTimeUnique`). */
  nextTs(): number {
    this.clock += 1;
    return this.clock;
  }

  deliver(p: Packet | undefined, a: Arrival = {}): void {
    if (!p) throw new Error('builder returned undefined');
    const pkt = arrive(p, a);
    this.h.rpt.receiveRaw(encodePacket(pkt), {
      snr: a.snr ?? 10,
      rssi: a.rssi ?? -70,
      from: 'client',
      at: this.h.clock.now(),
    });
  }

  login(password: string, a: Arrival = {}, timestamp = this.nextTs()): number {
    this.deliver(
      composeAnonLogin({ self: this.identity, recipientPublicKey: this.h.rpt.publicKey, timestamp, password }),
      a,
    );
    return timestamp;
  }

  /** REQ with explicit bytes after the tag (`reqType` first). Returns the tag. */
  request(body: number[] | Uint8Array, a: Arrival = {}, tag = this.nextTs()): number {
    this.deliver(
      composeRequest({
        self: this.identity,
        recipientPublicKey: this.h.rpt.publicKey,
        tag,
        data: body instanceof Uint8Array ? body : Uint8Array.from(body),
      }),
      a,
    );
    return tag;
  }

  /** Typed anon request with a reply path (path_len encoded with hash size 1 by default). */
  anon(type: 'REGIONS' | 'OWNER' | 'BASIC', a: Arrival = {}, replyPath: number[] = [], tag = this.nextTs()): number {
    this.deliver(
      composeAnonRequest({
        self: this.identity,
        recipientPublicKey: this.h.rpt.publicKey,
        tag,
        type,
        replyPath: Uint8Array.from(replyPath),
      }),
      a,
    );
    return tag;
  }

  /** Raw anon request bytes after the tag. */
  anonRaw(data: number[], a: Arrival = {}, tag = this.nextTs()): number {
    this.deliver(
      composeAnonRequest({
        self: this.identity,
        recipientPublicKey: this.h.rpt.publicKey,
        tag,
        data: Uint8Array.from(data),
      }),
      a,
    );
    return tag;
  }

  /**
   * TXT_MSG to the repeater. `attempt` goes into the flags' low bits (a client retry bumps it, so the retry's packet
   * hash differs and it is not dropped as already seen, fw: Mesh.cpp:141).
   */
  text(text: string, txtType: number = TXT_TYPE.CLI_DATA, a: Arrival = {}, timestamp = this.nextTs(), attempt = 0): number {
    const composed = composeTextMessage({
      self: this.identity,
      recipientPublicKey: this.h.rpt.publicKey,
      secret: this.secret,
      timestamp,
      attempt,
      text,
      txtType,
    });
    this.deliver(composed?.packet, a);
    return timestamp;
  }

  /** Decrypt every repeater transmission addressed to this client (RESPONSE / PATH / TXT_MSG). */
  opened(entries: readonly OnAirEntry[] = this.h.sent): OpenedReply[] {
    const out: OpenedReply[] = [];
    for (const entry of entries) {
      const o = openPeerDatagram(entry.packet, this.identity, [{ publicKey: this.h.rpt.publicKey }]);
      if (!o) continue;
      if (o.type === 'RESPONSE') out.push({ kind: 'response', entry, data: o.data });
      else if (o.type === 'PATH') out.push({ kind: 'path', entry, path: o.path, data: o.path.extra });
      else if (o.type === 'TXT_MSG') out.push({ kind: 'txt', entry, message: o.message, data: o.data });
    }
    return out;
  }

  /** The single reply (RESPONSE datagram or PATH-carried RESPONSE) — throws when there is not exactly one. */
  reply(entries: readonly OnAirEntry[] = this.h.sent): OpenedReply {
    const r = this.opened(entries).filter((o) => o.kind !== 'txt');
    if (r.length !== 1) throw new Error(`expected exactly one reply, got ${r.length}`);
    return r[0] as OpenedReply;
  }
}

export function u32le(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

export function readU32(b: Uint8Array, at = 0): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

/** GET_NEIGHBOURS request body (fw: simple_repeater-MyMesh.cpp:277-289). */
export function neighboursReq(count: number, offset: number, orderBy: number, prefixLen: number, version = 0): number[] {
  return [0x06, version, count, offset & 0xff, (offset >> 8) & 0xff, orderBy, prefixLen, 1, 2, 3, 4];
}

/** A PAYLOAD_TYPE-agnostic RESPONSE body after the tag: `data[4..]`. */
export function body(r: OpenedReply, len?: number): Uint8Array {
  return r.data.subarray(4, len === undefined ? undefined : 4 + len);
}

export const RESPONSE = PAYLOAD_TYPE.RESPONSE;

/** Build a byte array like firmware memcpy's would. */
export function bytes(...parts: (number | number[] | Uint8Array)[]): Uint8Array {
  const w = new ByteWriter(64);
  for (const p of parts) {
    if (typeof p === 'number') w.u8(p);
    else w.bytes(p instanceof Uint8Array ? p : Uint8Array.from(p));
  }
  return w.finish();
}
