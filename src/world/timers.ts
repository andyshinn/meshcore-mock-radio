/**
 * `TimerScope` over a `Clock` (docs/M2-CONTRACTS.md §2.2): every package timer goes through one of these so
 * `world.stop()` can cancel all of them without disposing a clock it does not own.
 */
import { parseDuration } from '../clock/duration.js';
import type { Clock, Duration, TimerHandle } from '../clock/types.js';
import type { TimerScope } from './types.js';

const INERT: TimerHandle = Object.freeze({ cancel() {} });

/**
 * A cancellable group of timers on `clock`. After `close()` (world stopped) new timers are inert: they are
 * never scheduled and `sleep` promises never settle (the world is gone; nothing should wait on it).
 */
export class ClockTimerScope implements TimerScope {
  private readonly live = new Set<TimerHandle>();
  private closed = false;

  constructor(private readonly clock: Clock) {}

  now(): number {
    return this.clock.now();
  }

  setTimeout(fn: () => void, delay: Duration): TimerHandle {
    if (this.closed) return INERT;
    const ms = Math.max(0, parseDuration(delay));
    let inner: TimerHandle | undefined;
    const handle: TimerHandle = {
      cancel: () => {
        if (this.live.delete(handle)) inner?.cancel();
      },
    };
    this.live.add(handle);
    inner = this.clock.setTimeout(() => {
      if (!this.live.delete(handle)) return;
      fn();
    }, ms);
    return handle;
  }

  sleep(delay: Duration): Promise<void> {
    return new Promise<void>((resolve) => {
      this.setTimeout(resolve, delay);
    });
  }

  cancelAll(): void {
    const all = [...this.live];
    for (const h of all) h.cancel();
  }

  /** Cancel everything and refuse new timers. */
  close(): void {
    this.closed = true;
    this.cancelAll();
  }

  get pending(): number {
    return this.live.size;
  }
}
