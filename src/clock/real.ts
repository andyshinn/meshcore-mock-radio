import { parseDuration } from './duration.js';
import type { Clock, Duration, TimerHandle } from './types.js';

/**
 * Wall-clock time for e2e runs and manual demos.
 *
 * This file is one of the two places in `src/` allowed to touch the global
 * `setTimeout` / `clearTimeout` / `Date.now` (the other is `vitest.ts`).
 */
export class RealClock implements Clock {
  readonly kind = 'real' as const;

  private readonly handles = new Set<ReturnType<typeof setTimeout>>();

  now(): number {
    return Date.now();
  }

  setTimeout(fn: () => void, delay: Duration): TimerHandle {
    const ms = Math.max(0, parseDuration(delay));
    const h = setTimeout(() => {
      this.handles.delete(h);
      fn();
    }, ms);
    this.handles.add(h);
    return {
      cancel: () => {
        if (this.handles.delete(h)) clearTimeout(h);
      },
    };
  }

  sleep(delay: Duration): Promise<void> {
    return new Promise<void>((resolve) => {
      this.setTimeout(resolve, delay);
    });
  }

  /** Waits `by` in real time; timers fire on their own as it passes. */
  advance(by: Duration): Promise<void> {
    const ms = parseDuration(by);
    if (ms < 0) return Promise.reject(new RangeError(`RealClock.advance: cannot go backwards (${String(by)})`));
    return this.sleep(ms);
  }

  /** Number of scheduled, not-yet-fired, not-cancelled timers. */
  pending(): number {
    return this.handles.size;
  }

  dispose(): void {
    for (const h of this.handles) clearTimeout(h);
    this.handles.clear();
  }
}
