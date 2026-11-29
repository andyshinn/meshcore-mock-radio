/**
 * Late replies (DESIGN §5, issue #2): a CLI override, a request handler or the login hook may answer
 * `{ reply, delay }` or a promise, so a test can make the repeater answer after the client's own timeout.
 *
 * Firmware has no such knob; the mock adds it on top of the firmware reply delays (CLI_REPLY_DELAY 600 ms,
 * SERVER_RESPONSE_DELAY 300 ms, fw: simple_repeater-MyMesh.cpp:36-38, :59), which still apply. All waiting runs on
 * the world's timers (`ctx.timers`, the world clock), never the global `setTimeout`, so virtual, real and Vitest
 * fake-timer clocks all see it; `world.stop()` cancels it with every other world timer, and a reboot drops it
 * (`DeferredReplies.cancelAll`, RAM is lost like the outbound queue in `mesh.reset()`).
 */
import { parseDuration } from '../../clock/duration.js';
import type { Duration, TimerHandle } from '../../clock/types.js';
import type { TimerScope } from '../types.js';

/**
 * A reply sent late: `delay` (ms or a duration string, ≥ 0) on the world clock, added to the firmware's own reply
 * delay. `reply: null | undefined` = no reply, which makes wrapping a built-in handler that may decline easy.
 */
export interface DelayedReply<T> {
  reply: T | null | undefined;
  /** Extra time before the reply goes on air (default 0). */
  delay?: Duration;
}

/** A hook's answer once known: the reply, `{ reply, delay }`, or `null` / `undefined` for no reply. */
export type ReplyValue<T> = T | DelayedReply<T> | null | undefined;

/** What a reply hook may return: a `ReplyValue` now, or a promise of one (settled on the world's timeline). */
export type ReplyResult<T> = ReplyValue<T> | PromiseLike<ReplyValue<T>>;

/** Whether `v` is a thenable (a promise from an async hook). */
export function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return (
    (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function'
  );
}

/** `delay` in ms: a finite, non-negative Duration (undefined = 0). Throws `TypeError` / `RangeError` otherwise. */
export function parseReplyDelay(delay: Duration | undefined, where = 'reply delay'): number {
  if (delay === undefined) return 0;
  const ms = parseDuration(delay);
  if (!(ms >= 0)) throw new RangeError(`${where}: delay must be >= 0 (got ${String(delay)})`);
  return ms;
}

/** Whether `v` is the `{ reply, delay }` form (as opposed to a bare reply). */
export function isDelayedReply(v: unknown): v is DelayedReply<unknown> {
  return typeof v === 'object' && v !== null && !(v instanceof Uint8Array) && 'reply' in v;
}

/**
 * Split a settled hook answer into the reply (undefined = none) and its extra delay in ms. `isReply` checks the bare
 * reply type (string, bytes); anything else throws a `TypeError` naming `where`.
 */
export function unwrapReply<T>(
  value: ReplyValue<T>,
  isReply: (v: unknown) => v is T,
  where: string,
): { reply: T | undefined; delayMs: number } {
  if (value === null || value === undefined) return { reply: undefined, delayMs: 0 };
  if (isReply(value)) return { reply: value, delayMs: 0 };
  if (isDelayedReply(value)) {
    const delayMs = parseReplyDelay(value.delay, where);
    const r = value.reply;
    if (r === null || r === undefined) return { reply: undefined, delayMs };
    if (isReply(r)) return { reply: r, delayMs };
  }
  throw new TypeError(`${where}: expected a reply, { reply, delay }, null or undefined (got ${describe(value)})`);
}

function describe(v: unknown): string {
  if (typeof v !== 'object' || v === null) return typeof v;
  return v.constructor?.name ?? 'object';
}

/**
 * The late replies of one node: timers on the world's `TimerScope` plus promises from async hooks still to settle.
 * `cancelAll()` (reboot) drops both: a cancelled timer never fires, a promise that settles afterwards is ignored.
 * When the world stops, its scope cancels the timers and settled promises are ignored too.
 */
export class DeferredReplies {
  private readonly handles = new Set<TimerHandle>();
  private inflight = 0;
  private epoch = 0;

  constructor(
    private readonly scope: TimerScope,
    private readonly stopped: () => boolean,
  ) {}

  /** Late replies still waiting (timers and unsettled async hooks); 0 once the world stopped. */
  get pending(): number {
    return this.stopped() ? 0 : this.handles.size + this.inflight;
  }

  /** Run `fn` after `delayMs` on the world timers; `delayMs <= 0` runs it now (synchronously). */
  after(delayMs: number, fn: () => void): void {
    if (delayMs <= 0) {
      fn();
      return;
    }
    const handle = this.scope.setTimeout(() => {
      this.handles.delete(handle);
      fn();
    }, delayMs);
    this.handles.add(handle);
  }

  /**
   * Continue with `onValue` once `promise` settles, unless `cancelAll()` ran or the world stopped meanwhile. A
   * rejection, or an exception thrown by `onValue`, goes to `onError` (never an unhandled rejection).
   */
  settle<T>(promise: PromiseLike<T>, onValue: (v: T) => void, onError: (err: unknown) => void): void {
    const epoch = this.epoch;
    this.inflight++;
    const live = (): boolean => {
      if (epoch !== this.epoch) return false;
      this.inflight--;
      return !this.stopped();
    };
    Promise.resolve(promise).then(
      (v) => {
        if (!live()) return;
        try {
          onValue(v);
        } catch (err) {
          onError(err);
        }
      },
      (err: unknown) => {
        if (live()) onError(err);
      },
    );
  }

  /** Drop every pending late reply (reboot). */
  cancelAll(): void {
    this.epoch++;
    this.inflight = 0;
    const all = [...this.handles];
    this.handles.clear();
    for (const h of all) h.cancel();
  }
}
