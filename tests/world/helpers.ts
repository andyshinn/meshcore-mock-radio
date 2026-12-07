/**
 * World test helpers: build a World directly (createWorld belongs to the integrator) and a minimal node
 * that records what it hears without running the mesh router.
 */
import { VirtualClock } from '../../src/clock/virtual.js';
import { ADV_TYPE, PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import type { RxInfo } from '../../src/mesh/types.js';
import { encodePacket, type Packet } from '../../src/packet/packet.js';
import { FW_1_18_PROFILE, type RadioProfile } from '../../src/radio/profile.js';
import { BaseNode } from '../../src/world/node.js';
import type { NodeOptions, WorldPort } from '../../src/world/types.js';
import { World } from '../../src/world/world.js';

export interface MakeWorldOptions {
  seed?: number;
  strict?: boolean;
  hopLatencyMs?: number;
  clock?: VirtualClock;
  /** Default FW_1_18_PROFILE (the tests here were written against v1.18.0); pass FW_1_19_PROFILE for 1.19. */
  profile?: RadioProfile;
}

export function makeWorld(opts: MakeWorldOptions = {}): World {
  const clock = opts.clock ?? new VirtualClock();
  return new World({
    clock,
    ownsClock: opts.clock === undefined,
    seed: opts.seed ?? 1,
    profile: opts.profile ?? FW_1_18_PROFILE,
    strict: opts.strict ?? false,
    hopLatencyMs: opts.hopLatencyMs ?? 300,
  });
}

export interface Heard {
  raw: Uint8Array;
  rx: RxInfo;
}

/** A node that only records deliveries (bypasses the Mesh router). */
export class Recorder extends BaseNode {
  readonly heard: Heard[] = [];

  constructor(world: WorldPort, opts: NodeOptions = {}) {
    super(world, 'sensor', opts, { name: (_i, id) => id });
  }

  override receiveRaw(raw: Uint8Array, rx: RxInfo): void {
    if (!this.isOnline) return;
    this.heard.push({ raw, rx });
  }

  protected advertType(): number {
    return ADV_TYPE.SENSOR;
  }
}

/** A small structurally valid packet (RAW_CUSTOM, flood, empty path) with a distinguishing payload. */
export function rawPacket(tag: number, overrides: Partial<Packet> = {}): Packet {
  return {
    routeType: ROUTE_TYPE.FLOOD,
    payloadType: PAYLOAD_TYPE.RAW_CUSTOM,
    payloadVersion: 0,
    pathHashSize: 1,
    path: new Uint8Array(0),
    payload: Uint8Array.of(tag, 1, 2, 3),
    ...overrides,
  };
}

export function rawBytes(tag: number): Uint8Array {
  return encodePacket(rawPacket(tag));
}
