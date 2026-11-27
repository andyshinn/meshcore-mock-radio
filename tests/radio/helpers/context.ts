/**
 * Shared test fixture (docs/M2-CONTRACTS.md §5.3): a `RadioContext` built from stubs, so command handlers
 * and on-air receivers can be unit-tested without a World, a Mesh router or transports.
 *
 * Owned by the architect; implementers may ADD options/fields but must not change existing ones.
 */

import type { Duration, TimerHandle } from '../../../src/clock/types.js';
import { VirtualClock } from '../../../src/clock/virtual.js';
import { type Command, decodeFrame, encodeFrame, type Frame } from '../../../src/codec/index.js';
import { COMPANION_LIMITS, ERR_CODE } from '../../../src/constants/companion.js';
import { sharedSecret } from '../../../src/crypto/ecdh.js';
import { createIdentity, type Identity } from '../../../src/crypto/identity.js';
import type {
  MeshSender,
  MeshStats,
  ResolvedChannel,
  SendDirectOptions,
  SendFloodOptions,
} from '../../../src/mesh/types.js';
import type { Packet } from '../../../src/packet/packet.js';
import type { RadioContext, TransmitRoute } from '../../../src/radio/context.js';
import { FW_1_18_PROFILE } from '../../../src/radio/profile.js';
import { defaultRadioPrefs, RadioState } from '../../../src/radio/state.js';
import type { ContactEntry, RadioLimits, RadioPrefs, RadioProfile } from '../../../src/radio/types.js';
import type { ClientConnection } from '../../../src/transports/types.js';
import { createPrng } from '../../../src/util/prng.js';
import { NodeRtc } from '../../../src/world/node.js';
import type { TimerScope, WorldPort } from '../../../src/world/types.js';

export interface TestContextOptions {
  seed?: number;
  profile?: RadioProfile;
  prefs?: Partial<RadioPrefs>;
  limits?: Partial<RadioLimits>;
  channels?: ResolvedChannel[];
  /** Whether a client is "connected" (gates pushes like firmware `_serial->isConnected()`). Default true. */
  connected?: boolean;
  /** Value returned by `ctx.airtimeMs` (default 100). */
  airtimeMs?: number;
  identity?: Identity;
  /** The command the context is "handling" (default `{ type: 'GET_DEVICE_TIME' }`). */
  command?: Command;
}

export interface RecordedSend {
  kind: 'flood' | 'direct' | 'zero-hop';
  packet: Packet;
  opts?: SendFloodOptions | SendDirectOptions;
  outPath?: Uint8Array;
  outPathLen?: number;
}

export interface TestHarness {
  ctx: RadioContext;
  state: RadioState;
  clock: VirtualClock;
  rtc: NodeRtc;
  identity: Identity;
  /** Replies to the requesting connection, decoded. */
  replies: Frame[];
  /** Pushes to all clients (only recorded while `connected`), decoded. */
  pushes: Frame[];
  /** `ctx.transmit` / `ctx.transmitTo` calls. */
  transmits: { packet: Packet; route: TransmitRoute; contact?: ContactEntry }[];
  /** Raw `ctx.mesh.send*` calls (when code uses the mesh directly). */
  meshSends: RecordedSend[];
  warnings: string[];
  rebooted: number;
  /** Flip the simulated connection state. */
  setConnected(v: boolean): void;
  /** Decoded frames currently in the offline queue. */
  offlineFrames(): Frame[];
}

function fakeTimers(clock: VirtualClock): TimerScope {
  const handles = new Set<TimerHandle>();
  return {
    now: () => clock.now(),
    setTimeout(fn: () => void, delay: Duration): TimerHandle {
      const h = clock.setTimeout(() => {
        handles.delete(h);
        fn();
      }, delay);
      handles.add(h);
      return h;
    },
    sleep: (delay) => clock.sleep(delay),
    cancelAll() {
      for (const h of handles) h.cancel();
      handles.clear();
    },
    get pending() {
      return handles.size;
    },
  };
}

const conn: ClientConnection = {
  id: 'test-1',
  kind: 'in-process',
  open: true,
  write: () => undefined,
  close: () => undefined,
};

export function makeTestContext(opts: TestContextOptions = {}): TestHarness {
  const seed = opts.seed ?? 1;
  const prng = createPrng(seed);
  const identity = opts.identity ?? createIdentity(prng.fork('identity:radio'));
  const clock = new VirtualClock();
  const timers = fakeTimers(clock);
  const rtc = new NodeRtc(clock);
  const profile = opts.profile ?? FW_1_18_PROFILE;
  const state = new RadioState({
    profile,
    prefs: { ...defaultRadioPrefs(identity.publicKey), ...opts.prefs },
    limits: opts.limits,
    channels: opts.channels,
  });
  let connected = opts.connected ?? true;
  let currentIdentity = identity;
  const replies: Frame[] = [];
  const pushes: Frame[] = [];
  const transmits: TestHarness['transmits'] = [];
  const meshSends: RecordedSend[] = [];
  const warnings: string[] = [];
  const h: { rebooted: number } = { rebooted: 0 };

  const codec = () => ({
    fwVerCode: profile.fwVerCode,
    appTargetVer: state.appTargetVer,
    maxFrameSize: COMPANION_LIMITS.MAX_FRAME_SIZE,
  });
  const asFrame = (f: Frame | Uint8Array): Frame => (f instanceof Uint8Array ? decodeFrame(f, codec()) : f);

  const stats: MeshStats = {
    rawRecv: 0,
    rawSent: 0,
    sentFlood: 0,
    sentDirect: 0,
    recvFlood: 0,
    recvDirect: 0,
    recvErrors: 0,
    lastSnr: 0,
    lastRssi: 0,
    floodDups: 0,
    directDups: 0,
  };
  const mesh: MeshSender = {
    get self() {
      return currentIdentity;
    },
    stats,
    sendFlood: (packet, o) => void meshSends.push({ kind: 'flood', packet, opts: o }),
    sendDirect: (packet, outPath, outPathLen, o) =>
      void meshSends.push({ kind: 'direct', packet, outPath, outPathLen, opts: o }),
    sendZeroHop: (packet, o) => void meshSends.push({ kind: 'zero-hop', packet, opts: o }),
  };

  const world: WorldPort = {
    clock,
    timers,
    profile,
    strict: false,
    stopped: false,
    forkPrng: (label) => prng.fork(label),
    register: () => undefined,
    transmit: () => undefined,
    warn: (_source, message) => void warnings.push(message),
    node: () => undefined,
    nodes: [],
  };

  const push = (f: Frame | Uint8Array) => {
    if (connected) pushes.push(asFrame(f));
  };

  const ctx: RadioContext = {
    state,
    clock,
    timers,
    rtc,
    prng: prng.fork('node:radio'),
    profile,
    get codec() {
      return codec();
    },
    mesh,
    world,
    get identity() {
      return currentIdentity;
    },
    setIdentity: (id) => {
      currentIdentity = id;
    },
    isConnected: () => connected,
    push,
    queueOffline: (frame) => {
      state.addToOfflineQueue(encodeFrame(frame, codec()));
      if (connected) push({ type: 'MSG_WAITING' });
    },
    transmit: (packet, route) => void transmits.push({ packet, route }),
    transmitTo: (contact, packet, o) =>
      void transmits.push({
        packet,
        contact,
        route:
          contact.outPathLen === 0xff
            ? { route: 'flood', delayMs: o?.delayMs }
            : { route: 'direct', outPath: contact.outPath, outPathLen: contact.outPathLen, delayMs: o?.delayMs },
      }),
    sharedSecret: (contact) => {
      contact.sharedSecret ??= sharedSecret(currentIdentity, contact.publicKey);
      return contact.sharedSecret;
    },
    airtimeMs: () => opts.airtimeMs ?? 100,
    warn: (message) => void warnings.push(message),
    reboot: () => {
      h.rebooted++;
    },
    conn,
    command: opts.command ?? { type: 'GET_DEVICE_TIME' },
    reply: (f) => void replies.push(asFrame(f)),
    ok: () => void replies.push({ type: 'OK' }),
    err: (errCode) => void replies.push({ type: 'ERR', errCode }),
    disabled: () => void replies.push({ type: 'DISABLED' }),
  };

  return {
    ctx,
    state,
    clock,
    rtc,
    identity,
    replies,
    pushes,
    transmits,
    meshSends,
    warnings,
    get rebooted() {
      return h.rebooted;
    },
    setConnected: (v) => {
      connected = v;
    },
    offlineFrames: () => state.offlineQueue.map((b) => decodeFrame(b, codec())),
  };
}

export { ERR_CODE };
