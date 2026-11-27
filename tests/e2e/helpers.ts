/**
 * End-to-end helpers: a world on Vitest fake timers (so meshcore-ts's own timers — handshake write gaps,
 * drain back-off, request timeouts — and the world's timers share one timeline) and a REAL meshcore-ts
 * `MeshCoreSession` connected over the in-process transport or over TCP (`radio.listen({ tcp: 0 })` +
 * meshcore-ts `Transports.createTcp`).
 *
 * Only the timer and Date globals are faked: `setImmediate` / `process.nextTick` stay real so TCP socket I/O
 * (real loopback sockets) can be pumped between fake-time steps.
 */
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
import { vi } from 'vitest';
import type { MockRadio } from '../../src/radio/radio.js';
import type { RadioOptions } from '../../src/radio/types.js';
import { toHex } from '../../src/util/bytes.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { CompanionNode } from '../../src/world/nodes/companion.js';
import type { RepeaterNode } from '../../src/world/nodes/repeater.js';
import type { CompanionOptions, LinkOptions } from '../../src/world/types.js';
import type { World } from '../../src/world/world.js';

/** 2026-01-01T00:00:00Z — the fake `Date.now()` at the start of every e2e test. */
export const START_MS = 1_767_225_600_000;

export const RADIO_RPT: LinkOptions = { snr: 9.5, rssi: -72 };
export const RPT_ALICE: LinkOptions = { snr: 4, rssi: -101 };

export type TransportKind = 'in-process' | 'tcp';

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
  radio?: RadioOptions;
  alice?: CompanionOptions;
  /** Override the rpt — alice link. */
  rptAlice?: LinkOptions;
}

export interface E2e {
  kind: TransportKind;
  world: World;
  radio: MockRadio;
  rpt: RepeaterNode;
  alice: CompanionNode;
  session: MeshCoreSession;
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
 * radio — Hilltop (repeater) — Alice (companion); the radio knows both. Connects a meshcore-ts session over
 * `kind` and runs it through the handshake (DEVICE_QUERY → APP_START → GET_CONTACTS → 40 × GET_CHANNEL →
 * GET_BATT_AND_STORAGE → drain).
 */
export async function connectE2e(kind: TransportKind, opts: E2eOptions = {}): Promise<E2e> {
  useSessionTimers();
  const world = createWorld({
    seed: opts.seed ?? 42,
    clock: 'vitest',
    clockOptions: { advance: (ms) => vi.advanceTimersByTimeAsync(ms) },
  });
  const radio = world.radio({ name: 'Base', ...opts.radio });
  const rpt = world.repeater({ name: 'Hilltop' });
  const alice = world.companion({ name: 'Alice', ...opts.alice });
  world.link(radio, rpt, RADIO_RPT);
  world.link(rpt, alice, opts.rptAlice ?? RPT_ALICE);
  radio.knows(alice, rpt);

  let transport: ConstructorParameters<typeof MeshCoreSession>[0]['transport'];
  let closeTcp: (() => Promise<void>) | undefined;
  if (kind === 'in-process') {
    transport = radio.connectInProcess();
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
  const io = kind === 'tcp';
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
    session,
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
