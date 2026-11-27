import { parseDuration } from './duration.js';
import type { Clock, Duration, TimerHandle } from './types.js';

/** 2026-01-01T00:00:00Z. */
export const DEFAULT_VIRTUAL_START_TIME = 1_767_225_600_000;

/** Default number of `await Promise.resolve()` rounds run to let promise chains settle. */
export const DEFAULT_MICROTASK_ROUNDS = 32;

export interface VirtualClockOptions {
  /** Initial `now()` in epoch ms. Default 1767225600000 (2026-01-01T00:00:00Z). */
  startTime?: number;
  /**
   * Microtask rounds awaited before the first timer, between timers and at the end of a
   * window, so `await` chains started by a timer can schedule further timers inside the
   * same window. Each `await` of a native promise costs one round. Default 32.
   */
  microtaskRounds?: number;
}

export interface RunAllOptions {
  /** Safety valve against self-rescheduling timers. Default 10000. */
  maxTimers?: number;
}

interface Timer {
  due: number;
  seq: number;
  fn: () => void;
  cancelled: boolean;
}

function before(a: Timer, b: Timer): boolean {
  return a.due < b.due || (a.due === b.due && a.seq < b.seq);
}

/** Binary min-heap ordered by (due, seq). Cancelled timers are removed lazily. */
class TimerHeap {
  private items: Timer[] = [];

  get size(): number {
    return this.items.length;
  }

  push(t: Timer): void {
    const a = this.items;
    a.push(t);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(a[i] as Timer, a[p] as Timer)) break;
      [a[i], a[p]] = [a[p] as Timer, a[i] as Timer];
      i = p;
    }
  }

  peek(): Timer | undefined {
    return this.items[0];
  }

  pop(): Timer | undefined {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0 && last) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && before(a[l] as Timer, a[m] as Timer)) m = l;
        if (r < a.length && before(a[r] as Timer, a[m] as Timer)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m] as Timer, a[i] as Timer];
        i = m;
      }
    }
    return top;
  }

  clear(): void {
    this.items = [];
  }
}

/**
 * Deterministic, instant clock. Time only moves when `advance` / `advanceTo` / `runAll`
 * is called. Timers fire in (due time, insertion order); `now()` equals the firing
 * timer's due time while it runs. Never touches global timers.
 */
export class VirtualClock implements Clock {
  readonly kind = 'virtual' as const;

  private current: number;
  private seq = 0;
  private live = 0;
  private readonly heap = new TimerHeap();
  private readonly rounds: number;
  /** Serialises advance/advanceTo/runAll so concurrent calls run back to back. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: VirtualClockOptions = {}) {
    const start = opts.startTime ?? DEFAULT_VIRTUAL_START_TIME;
    if (!Number.isFinite(start)) throw new TypeError(`VirtualClock: invalid startTime ${start}`);
    this.current = start;
    this.rounds = Math.max(1, Math.floor(opts.microtaskRounds ?? DEFAULT_MICROTASK_ROUNDS));
  }

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, delay: Duration): TimerHandle {
    // Negative delays fire "immediately" (at the current instant), like the platform setTimeout.
    const ms = Math.max(0, parseDuration(delay));
    const timer: Timer = { due: this.current + ms, seq: this.seq++, fn, cancelled: false };
    this.heap.push(timer);
    this.live++;
    return {
      cancel: () => {
        if (timer.cancelled) return;
        timer.cancelled = true;
        this.live--;
      },
    };
  }

  sleep(delay: Duration): Promise<void> {
    return new Promise<void>((resolve) => {
      this.setTimeout(resolve, delay);
    });
  }

  /** Number of scheduled, not-yet-fired, not-cancelled timers. */
  pending(): number {
    return this.live;
  }

  /** Due time (epoch ms) of the next live timer, or undefined when none. */
  nextTimerAt(): number | undefined {
    return this.peekLive()?.due;
  }

  /**
   * Move time forward by `by`, firing every timer due within `(now, now + by]` (and any
   * already due at `now`) in order — including timers scheduled by those timers or by
   * promise chains they start. Ends with `now() === start + by`. Timer callback errors do
   * not stop the window; the first is rethrown at the end (an `AggregateError` if several).
   */
  advance(by: Duration): Promise<void> {
    const ms = parseDuration(by);
    if (ms < 0) return Promise.reject(new RangeError(`VirtualClock.advance: cannot go backwards (${String(by)})`));
    return this.exclusive(() => this.runUntil(this.current + ms));
  }

  /** Advance to an absolute epoch-ms instant. Rejects if it is in the past. */
  advanceTo(epochMs: number): Promise<void> {
    if (!Number.isFinite(epochMs)) return Promise.reject(new TypeError(`VirtualClock.advanceTo: invalid time ${epochMs}`));
    return this.exclusive(async () => {
      if (epochMs < this.current) {
        throw new RangeError(`VirtualClock.advanceTo: ${epochMs} is before now (${this.current})`);
      }
      await this.runUntil(epochMs);
    });
  }

  /**
   * Fire timers in order until none are pending (time jumps to each timer's due time).
   * Resolves with the number of timers fired. Rejects if more than `maxTimers` fire,
   * which usually means something reschedules itself forever.
   */
  runAll(opts: RunAllOptions = {}): Promise<number> {
    const max = opts.maxTimers ?? 10_000;
    return this.exclusive(async () => {
      const errors: unknown[] = [];
      let fired = 0;
      await this.settle();
      for (;;) {
        if (!this.peekLive()) break;
        if (fired >= max) {
          throw new Error(`VirtualClock.runAll: exceeded maxTimers (${max}); ${this.live} timer(s) still pending`);
        }
        const t = this.takeNext(Number.POSITIVE_INFINITY) as Timer;
        fired++;
        this.fire(t, errors);
        await this.settle();
      }
      throwCollected(errors);
      return fired;
    });
  }

  /** Cancel all pending timers. The clock stays usable. */
  dispose(): void {
    this.heap.clear();
    this.live = 0;
  }

  private async runUntil(target: number): Promise<void> {
    const errors: unknown[] = [];
    await this.settle();
    for (;;) {
      const t = this.takeNext(target);
      if (t) {
        this.fire(t, errors);
        await this.settle();
        continue;
      }
      if (this.current < target) {
        // Nothing left before the end of the window: land on it, then let chains settle
        // (they may schedule zero-delay timers due exactly at `target`).
        this.current = target;
        await this.settle();
        continue;
      }
      break;
    }
    throwCollected(errors);
  }

  private fire(t: Timer, errors: unknown[]): void {
    this.current = Math.max(this.current, t.due);
    try {
      t.fn();
    } catch (err) {
      errors.push(err);
    }
  }

  private peekLive(): Timer | undefined {
    let t = this.heap.peek();
    while (t?.cancelled) {
      this.heap.pop();
      t = this.heap.peek();
    }
    return t;
  }

  /** Remove and return the next live timer due at or before `limit`. */
  private takeNext(limit: number): Timer | undefined {
    const t = this.peekLive();
    if (!t || t.due > limit) return undefined;
    this.heap.pop();
    // Mark as consumed so a late cancel() is a no-op and does not skew the count.
    t.cancelled = true;
    this.live--;
    return t;
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < this.rounds; i++) await Promise.resolve();
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
}

function throwCollected(errors: unknown[]): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} timer callbacks threw`);
}
