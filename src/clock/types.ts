/** Milliseconds, or a duration string like '5s', '300ms', '2m', '1h', '-90s'. */
export type Duration = number | string;

export interface TimerHandle {
  cancel(): void;
}

/**
 * The only source of time in the package. Nothing calls the global setTimeout /
 * Date.now directly; everything goes through a Clock.
 */
export interface Clock {
  readonly kind: 'virtual' | 'real' | 'vitest';
  /** Milliseconds since the Unix epoch, as this clock sees it. */
  now(): number;
  setTimeout(fn: () => void, delay: Duration): TimerHandle;
  /**
   * Advance time, firing due timers in order (virtual/vitest). Resolves after all
   * timers due within the window — including ones scheduled by those timers — ran
   * and the microtask queue settled between them. On RealClock this waits in real time.
   */
  advance(by: Duration): Promise<void>;
  /** Promise that resolves after `delay` on this clock. */
  sleep(delay: Duration): Promise<void>;
  /** Cancel all pending timers. */
  dispose(): void;
}
