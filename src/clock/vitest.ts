import { parseDuration } from './duration.js';
import type { Clock, Duration, TimerHandle } from './types.js';

/**
 * Moves the shared fake time forward by `ms`. With Vitest this is
 * `(ms) => vi.advanceTimersByTimeAsync(ms)`.
 */
export type VitestAdvancer = (ms: number) => unknown;

/** Sets the shared fake `Date.now()` to `ms` (epoch ms). With Vitest this is `(ms) => vi.setSystemTime(ms)`. */
export type VitestSystemTimeSetter = (ms: number) => unknown;

export interface VitestClockOptions {
  /**
   * How `advance(by)` moves time. Pass `(ms) => vi.advanceTimersByTimeAsync(ms)`
   * (preferred: it lets promise chains settle between timers) or the sync
   * `vi.advanceTimersByTime`. Without it, `advance()` rejects; tests can still drive
   * time with `vi.advanceTimersByTime*` directly.
   */
  advance?: VitestAdvancer;
  /**
   * Fake time to start at, in epoch ms. The constructor passes it to {@link setSystemTime}, so construct the clock
   * after `vi.useFakeTimers()`. Without a `setSystemTime` hook the constructor throws rather than ignore it. (The
   * `/vitest` fixture handles `startTime` itself: it is `vi.useFakeTimers`'s `now`.)
   */
  startTime?: number;
  /** How the constructor applies {@link startTime}. Pass `(ms) => vi.setSystemTime(ms)`. */
  setSystemTime?: VitestSystemTimeSetter;
}

/**
 * Drives mock timing from Vitest fake timers without importing vitest.
 *
 * Every call looks up `globalThis.setTimeout` / `clearTimeout` / `Date.now` at CALL
 * time, so once a test calls `vi.useFakeTimers()` the mock's timers and the client's
 * timers share one fake timeline: `vi.advanceTimersByTime(ms)` advances both, in order.
 * (Construct it before or after `vi.useFakeTimers()`; timers scheduled while fake
 * timers are off are real timers and are not moved by Vitest.)
 *
 * ```ts
 * vi.useFakeTimers();
 * const clock = new VitestClock({ advance: (ms) => vi.advanceTimersByTimeAsync(ms) });
 * ```
 *
 * This file is one of the two places in `src/` allowed to touch the global timers
 * (the other is `real.ts`).
 */
export class VitestClock implements Clock {
  readonly kind = 'vitest' as const;

  private readonly advancer: VitestAdvancer | undefined;
  private readonly handles = new Map<unknown, (h: unknown) => void>();

  constructor(opts: VitestClockOptions = {}) {
    this.advancer = opts.advance;
    if (opts.startTime !== undefined) {
      if (!opts.setSystemTime) {
        throw new TypeError(
          'VitestClock: startTime needs a setSystemTime hook to move fake time; construct with { startTime, setSystemTime: (ms) => vi.setSystemTime(ms) }',
        );
      }
      opts.setSystemTime(opts.startTime);
    }
  }

  now(): number {
    return globalThis.Date.now();
  }

  setTimeout(fn: () => void, delay: Duration): TimerHandle {
    const ms = Math.max(0, parseDuration(delay));
    // Resolve the (possibly faked) globals now, and remember the matching clearTimeout
    // in case fake timers are swapped out before cancel().
    const set = globalThis.setTimeout;
    const clear = globalThis.clearTimeout as (h: unknown) => void;
    const h: unknown = set(() => {
      this.handles.delete(h);
      fn();
    }, ms);
    this.handles.set(h, clear);
    return {
      cancel: () => {
        const c = this.handles.get(h);
        if (!c) return;
        this.handles.delete(h);
        c(h);
      },
    };
  }

  sleep(delay: Duration): Promise<void> {
    return new Promise<void>((resolve) => {
      this.setTimeout(resolve, delay);
    });
  }

  /** Advances via the injected advancer (see {@link VitestClockOptions.advance}). */
  async advance(by: Duration): Promise<void> {
    const ms = parseDuration(by);
    if (ms < 0) throw new RangeError(`VitestClock.advance: cannot go backwards (${String(by)})`);
    if (!this.advancer) {
      throw new Error(
        'VitestClock.advance: no advancer configured; construct with { advance: (ms) => vi.advanceTimersByTimeAsync(ms) }',
      );
    }
    await this.advancer(ms);
  }

  /** Number of timers this clock scheduled that have not fired or been cancelled. */
  pending(): number {
    return this.handles.size;
  }

  dispose(): void {
    for (const [h, clear] of this.handles) clear(h);
    this.handles.clear();
  }
}
