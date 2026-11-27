import { parseDuration } from './duration.js';
import type { Clock, Duration, TimerHandle } from './types.js';

/** Largest delay Node's setTimeout honours (a signed 32-bit ms count). */
const MAX_TIMEOUT_MS = 0x7fffffff;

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
    let remaining = Math.max(0, parseDuration(delay));
    let h: ReturnType<typeof setTimeout> | undefined;
    // Node clamps a delay above 2^31-1 ms (~24.8 days) to 1 ms: chain shorter timers behind one handle instead.
    const arm = (): void => {
      const step = Math.min(remaining, MAX_TIMEOUT_MS);
      remaining -= step;
      const t = setTimeout(() => {
        this.handles.delete(t);
        if (remaining > 0) arm();
        else fn();
      }, step);
      h = t;
      this.handles.add(t);
    };
    arm();
    return {
      cancel: () => {
        if (h !== undefined && this.handles.delete(h)) clearTimeout(h);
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
