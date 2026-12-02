/**
 * End-to-end helpers: a world on Vitest fake timers (so meshcore-ts's own timers — handshake write gaps,
 * drain back-off, request timeouts — and the world's timers share one timeline) and a REAL meshcore-ts
 * `MeshCoreSession` connected over the in-process transport, over TCP (`radio.listen({ tcp: 0 })` +
 * meshcore-ts `Transports.createTcp`) or over WebSocket (`radio.listen({ ws: 0 })` + our `connectWsClient`, a
 * meshcore-ts-shaped transport: meshcore-ts ships no WebSocket transport).
 *
 * Only the timer and Date globals are faked: `setImmediate` / `process.nextTick` stay real so TCP socket I/O
 * (real loopback sockets) can be pumped between fake-time steps.
 */
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
import { vi } from 'vitest';
import type { MockRadio } from '../../src/radio/radio.js';
import type { RadioOptions } from '../../src/radio/types.js';
import type { InProcessTransport } from '../../src/transports/inProcess.js';
import { connectWsClient } from '../../src/transports/ws.js';
import { toHex } from '../../src/util/bytes.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { CompanionNode } from '../../src/world/nodes/companion.js';
import type { RepeaterNode } from '../../src/world/nodes/repeater.js';
import type { SensorNode } from '../../src/world/nodes/sensor.js';
import type { CompanionOptions, LinkOptions, RepeaterOptions, SensorOptions } from '../../src/world/types.js';
import type { World } from '../../src/world/world.js';

/** 2026-01-01T00:00:00Z — the fake `Date.now()` at the start of every e2e test. */
export const START_MS = 1_767_225_600_000;

export const RADIO_RPT: LinkOptions = { snr: 9.5, rssi: -72 };
export const RPT_ALICE: LinkOptions = { snr: 4, rssi: -101 };
export const RADIO_SENSOR: LinkOptions = { snr: 6.25, rssi: -88 };
export const RPT_RIDGE: LinkOptions = { snr: -2.75, rssi: -112 };

export type TransportKind = 'in-process' | 'tcp' | 'ws';
export const TRANSPORT_KINDS: readonly TransportKind[] = ['in-process', 'tcp', 'ws'];

/** Fake only timers + Date; keep setImmediate/nextTick/queueMicrotask real for socket I/O. */
export function useSessionTimers(): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    now: START_MS,
  });
}

/** A few real event-loop turns (lets loopback socket reads/writes complete). */
export async function realTick(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export interface E2eOptions {
  seed?: number;
  /** Firmware profile name (default fw-1.18). */
  profile?: string;
  radio?: RadioOptions;
  alice?: CompanionOptions;
  /** Hilltop's options (name defaults to 'Hilltop'). */
  rpt?: RepeaterOptions;
  /** Add a sensor ('Temp') linked straight to the radio and known by it. */
  sensor?: SensorOptions;
  /** Add a second repeater ('Ridge') behind Hilltop (out of the radio's range), known by the radio. */
  ridge?: RepeaterOptions;
  /** Override the rpt — alice link. */
  rptAlice?: LinkOptions;
}

export interface E2e {
  kind: TransportKind;
  world: World;
  radio: MockRadio;
  rpt: RepeaterNode;
  alice: CompanionNode;
  /** Present when `E2eOptions.sensor` was given. */
  sensor: SensorNode | undefined;
  /** Present when `E2eOptions.ridge` was given. */
  ridge: RepeaterNode | undefined;
  session: MeshCoreSession;
  /** The session's transport when `kind` is `'in-process'` (fault / reconnect controls). */
  inProcess: InProcessTransport | undefined;
  /** `c:<pubkey hex>` — meshcore-ts contact key of a node. */
  key(node: { publicKey: Uint8Array }): string;
  /**
   * Advance the shared fake timeline by `ms` in small steps, pumping real I/O between steps (TCP needs it;
   * in-process is microtask-only and just advances).
   */
  advance(ms: number): Promise<void>;
  /** Advance in steps until `cond()` holds; throws after `maxMs` of fake time. */
  until(cond: () => boolean, maxMs?: number): Promise<void>;
  stop(): Promise<void>;
}

const STEP_MS = 10;

/**
 * Per-test wall-clock budget for the meshcore-ts e2e suites. `until` moves fake time 10 ms per step, so a test that
 * sits out a client timeout (20 s ADMIN_REPLY_TIMEOUT → ~2000 steps, plus the 40×GET_CHANNEL handshake) takes
 * ~40-400 ms alone; Vitest's 5 s default left only ~12× headroom for a loaded CI runner or coverage.
 */
export const E2E_TIMEOUT_MS = 30_000;

/**
 * radio — Hilltop (repeater) — Alice (companion); the radio knows both. Connects a meshcore-ts session over
 * `kind` and runs it through the handshake (DEVICE_QUERY → APP_START → GET_CONTACTS → 40 × GET_CHANNEL →
 * GET_BATT_AND_STORAGE → drain).
 */
export async function connectE2e(kind: TransportKind, opts: E2eOptions = {}): Promise<E2e> {
  useSessionTimers();
  const world = createWorld({
    seed: opts.seed ?? 42,
    ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
    clock: 'vitest',
    clockOptions: { advance: (ms) => vi.advanceTimersByTimeAsync(ms) },
  });
  const radio = world.radio({ name: 'Base', ...opts.radio });
  const rpt = world.repeater({ name: 'Hilltop', ...opts.rpt });
  const alice = world.companion({ name: 'Alice', ...opts.alice });
  world.link(radio, rpt, RADIO_RPT);
  world.link(rpt, alice, opts.rptAlice ?? RPT_ALICE);
  radio.knows(alice, rpt);
  const sensor = opts.sensor ? world.sensor({ name: 'Temp', ...opts.sensor }) : undefined;
  if (sensor) {
    world.link(radio, sensor, RADIO_SENSOR);
    radio.knows(sensor);
  }
  const ridge = opts.ridge ? world.repeater({ name: 'Ridge', ...opts.ridge }) : undefined;
  if (ridge) {
    world.link(rpt, ridge, RPT_RIDGE);
    radio.knows(ridge);
  }

  let transport: ConstructorParameters<typeof MeshCoreSession>[0]['transport'];
  let closeTcp: (() => Promise<void>) | undefined;
  let inProcess: InProcessTransport | undefined;
  if (kind === 'in-process') {
    inProcess = radio.connectInProcess();
    transport = inProcess;
  } else if (kind === 'ws') {
    const handle = await radio.listen({ ws: { port: 0, host: '127.0.0.1' } });
    const ws = handle.ws;
    if (!ws) throw new Error('no ws handle');
    const t = await connectWsClient(ws.url);
    transport = t;
    closeTcp = async () => {
      const closed = t.close();
      // the close handshake is real socket I/O: pump the event loop while it completes
      let done = false;
      void closed.then(() => {
        done = true;
      });
      for (let i = 0; i < 200 && !done; i++) await realTick();
      await handle.close();
    };
  } else {
    const handle = await radio.listen({ tcp: { port: 0, host: '127.0.0.1' } });
    const tcp = handle.tcp;
    if (!tcp) throw new Error('no tcp handle');
    const t = Transports.createTcp({ host: '127.0.0.1', port: tcp.port });
    await t.connect();
    transport = t;
    closeTcp = () => t.close();
  }

  const session = new MeshCoreSession({ transport });
  const io = kind !== 'in-process';
  const advance = async (ms: number) => {
    if (!io) {
      await world.advance(ms);
      return;
    }
    for (let t = 0; t < ms; t += STEP_MS) {
      await realTick();
      await world.advance(Math.min(STEP_MS, ms - t));
    }
    await realTick();
  };
  const until = async (cond: () => boolean, maxMs = 30_000) => {
    for (let t = 0; t <= maxMs; t += STEP_MS) {
      if (cond()) return;
      if (io) await realTick();
      if (cond()) return;
      await world.advance(STEP_MS);
    }
    throw new Error(`until: condition not met within ${maxMs} ms of fake time`);
  };

  session.start();
  await until(() => session.getSyncProgress().phase === 'done');
  // let the post-handshake drain round (250 ms back-off → SYNC_NEXT_MESSAGE → NO_MORE_MESSAGES) settle
  await advance(500);

  let stopped = false;
  return {
    kind,
    world,
    radio,
    rpt,
    alice,
    sensor,
    ridge,
    session,
    inProcess,
    key: (n) => `c:${toHex(n.publicKey)}`,
    advance,
    until,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      session.stop();
      await closeTcp?.();
      await world.stop();
      vi.useRealTimers();
    },
  };
}

/** How a client promise settled, and after how much fake time. */
export interface Outcome<T> {
  ok?: T;
  err?: Error;
  /** World-clock ms from the call to settling. */
  ms: number;
}

/**
 * Drive the shared timeline until `p` settles (client timeouts included — they run on the same fake clock) and
 * report how. Never throws for a rejection: tests assert on `err`.
 */
export async function outcome<T>(e: E2e, p: Promise<T>, maxMs = 60_000): Promise<Outcome<T>> {
  let out: { ok?: T; err?: Error } | undefined;
  p.then(
    (ok) => {
      out = { ok };
    },
    (err: unknown) => {
      out = { err: err instanceof Error ? err : new Error(String(err)) };
    },
  );
  const t0 = e.world.clock.now();
  await e.until(() => out !== undefined, maxMs);
  return { ...out, ms: e.world.clock.now() - t0 };
}
