/**
 * Shared fault-injection plumbing for every transport (DESIGN §11, docs/M2-CONTRACTS.md §4.5).
 *
 * Not firmware behaviour: faults model a flaky link (BLE drop-outs, lossy serial bridges, slow Wi-Fi), so nothing
 * here is cited. Everything time-based goes through the radio's `Clock` (IMPLEMENTATION.md: no global timers).
 */
import { parseDuration } from '../clock/duration.js';
import type { Clock, TimerHandle } from '../clock/types.js';
import type { FaultSettings, Faults } from './types.js';

function count(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Build a live `Faults` object from initial settings. `disconnect` is what `faults.disconnect()` does for the owner
 * (close one connection, or every connection of a listener).
 */
export function createFaults(init: FaultSettings | undefined, disconnect: () => void): Faults {
  const s = init ?? {};
  return {
    dropNext: count(s.dropNext),
    dropNextIn: count(s.dropNextIn),
    delay: s.delay ?? 0,
    splitWrites: count(s.splitWrites),
    refuse: s.refuse === true,
    disconnect,
    reset() {
      this.dropNext = 0;
      this.dropNextIn = 0;
      this.delay = 0;
      this.splitWrites = 0;
      this.refuse = false;
    },
  };
}

/** Per-connection copy of a listener's current settings (`refuse` is listener-only and not copied). */
export function connectionSettings(listener: Faults): FaultSettings {
  return {
    dropNext: listener.dropNext,
    dropNextIn: listener.dropNextIn,
    delay: listener.delay,
    splitWrites: listener.splitWrites,
  };
}

/** Consume one `dropNext` / `dropNextIn` token. True = drop this frame. */
export function takeDrop(faults: Faults, key: 'dropNext' | 'dropNextIn'): boolean {
  if (count(faults[key]) > 0) {
    faults[key] = count(faults[key]) - 1;
    return true;
  }
  return false;
}

/** Current `delay` in ms, clamped to ≥ 0 (an invalid Duration counts as 0 rather than throwing inside `write`). */
export function delayMs(faults: Faults): number {
  try {
    const ms = parseDuration(faults.delay);
    return ms > 0 ? ms : 0;
  } catch {
    return 0;
  }
}

interface Pending {
  frame: Uint8Array;
  ready: boolean;
  timer?: TimerHandle;
  onDiscard?: () => void;
}

/**
 * Order-preserving radio→client delivery queue. Each frame becomes ready after its own delay (a microtask when 0, else
 * a timer on `clock`), but frames are always handed to `deliver` in the order they were pushed: a ready frame waits
 * behind an earlier frame that is still delayed. `clear()` discards everything pending (disconnect) and calls each
 * discarded frame's `onDiscard`.
 *
 * Errors thrown by `deliver` do not break the queue: the remaining ready frames are still delivered and the first
 * error is re-thrown from a fresh microtask, so it surfaces as an uncaught error instead of being swallowed.
 */
export class OrderedDelivery {
  private queue: Pending[] = [];

  constructor(
    private readonly clock: Clock,
    private readonly deliver: (frame: Uint8Array) => void,
  ) {}

  /** Frames pushed but not yet delivered. */
  get pending(): number {
    return this.queue.length;
  }

  push(frame: Uint8Array, delay: number, onDiscard?: () => void): void {
    const entry: Pending = onDiscard ? { frame, ready: false, onDiscard } : { frame, ready: false };
    this.queue.push(entry);
    const fire = () => {
      entry.ready = true;
      this.flush();
    };
    if (delay > 0) entry.timer = this.clock.setTimeout(fire, delay);
    else queueMicrotask(fire);
  }

  clear(): void {
    const q = this.queue;
    this.queue = [];
    for (const e of q) {
      e.ready = false;
      e.timer?.cancel();
    }
    for (const e of q) e.onDiscard?.();
  }

  private flush(): void {
    let error: unknown;
    let failed = false;
    while (this.queue.length > 0 && (this.queue[0] as Pending).ready) {
      const e = this.queue.shift() as Pending;
      try {
        this.deliver(e.frame);
      } catch (err) {
        if (!failed) {
          failed = true;
          error = err;
        }
      }
    }
    if (failed) {
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}
