/**
 * Shared fault-injection plumbing for every transport (DESIGN §11, docs/M2-CONTRACTS.md §4.5).
 *
 * Not firmware behaviour: faults model a flaky link (BLE drop-outs, lossy serial bridges, slow Wi-Fi), so nothing
 * here is cited. Everything time-based goes through the radio's `Clock` (IMPLEMENTATION.md: no global timers).
 */
import { parseDuration } from '../clock/duration.js';
import type { Clock, TimerHandle } from '../clock/types.js';
import type { Command } from '../codec/index.js';
import { canonicalCmdName, RESP, type RespName } from '../constants/companion.js';
import { matchesPartial } from '../testing/expect.js';
import type { FaultSettings, Faults, OnDropped, ReplyFault } from './types.js';

function count(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** One `faults.replyTo` waiting for its command. */
interface ArmedReply {
  /** Canonical command type. */
  type: string;
  fault: ReplyFault;
  where: unknown;
}

/** Armed `replyTo` faults of each `Faults` object, in arming order. */
const armedReplies = new WeakMap<Faults, ArmedReply[]>();
/** A connection's `Faults` → its listener's (listener `replyTo` applies to any of its connections). */
const parentFaults = new WeakMap<Faults, Faults>();

const FAULT_SHAPE =
  'faults.replyTo: fault must be { delay: Duration }, { drop: true } or { duplicate: true }, with optional frames';

/** Validate and copy `replyTo`'s `frames`: a non-empty array of response frame names. */
function checkFrames(frames: unknown): readonly RespName[] | undefined {
  if (frames === undefined) return undefined;
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new TypeError('faults.replyTo: frames must be a non-empty array of response frame names');
  }
  const names = new Set<RespName>();
  for (const f of frames as unknown[]) {
    if (typeof f !== 'string' || !Object.hasOwn(RESP, f)) {
      throw new TypeError(`faults.replyTo: ${JSON.stringify(f)} is not a response frame`);
    }
    names.add(f as RespName); // the value validated is the value stored (each element is read once)
  }
  return [...names];
}

/** Validate and copy a `replyTo` fault (an invalid duration throws now rather than when the reply is written). */
function checkReplyFault(fault: ReplyFault): ReplyFault {
  if (fault === null || typeof fault !== 'object') throw new TypeError(FAULT_SHAPE);
  let base: ReplyFault;
  if ('drop' in fault && fault.drop === true) base = { drop: true };
  else if ('duplicate' in fault && fault.duplicate === true) base = { duplicate: true };
  else if ('delay' in fault) {
    parseDuration(fault.delay);
    base = { delay: fault.delay };
  } else throw new TypeError(FAULT_SHAPE);
  const frames = checkFrames(fault.frames);
  return frames === undefined ? base : { ...base, frames };
}

/** A copy of a `replyTo` fault (and its `frames`) for a frame log entry. */
export function snapshotFault(fault: ReplyFault): ReplyFault {
  return fault.frames === undefined ? { ...fault } : { ...fault, frames: [...fault.frames] };
}

/** True when a `replyTo` fault applies to a response frame of `type` (no `frames` = every response frame). */
export function replyFaultCovers(fault: ReplyFault, type: string): boolean {
  return fault.frames === undefined || (fault.frames as readonly string[]).includes(type);
}

/**
 * Build a live `Faults` object from initial settings. `disconnect` is what `faults.disconnect()` does for the owner
 * (close one connection, or every connection of a listener). `parent` is the listener's `Faults` for a connection
 * accepted by a listener: its armed `replyTo` faults also apply to this connection.
 */
export function createFaults(init: FaultSettings | undefined, disconnect: () => void, parent?: Faults): Faults {
  const s = init ?? {};
  const replies: ArmedReply[] = [];
  const faults: Faults = {
    dropNext: count(s.dropNext),
    dropNextIn: count(s.dropNextIn),
    delay: s.delay ?? 0,
    splitWrites: count(s.splitWrites),
    cutNext: count(s.cutNext),
    refuse: s.refuse === true,
    replyTo(command: string, fault: ReplyFault, where?: unknown): () => void {
      const type = canonicalCmdName(command);
      if (type === undefined) throw new TypeError(`faults.replyTo: unknown command ${JSON.stringify(command)}`);
      const armed: ArmedReply = { type, fault: checkReplyFault(fault), where };
      replies.push(armed);
      return () => {
        const i = replies.indexOf(armed);
        if (i >= 0) replies.splice(i, 1);
      };
    },
    disconnect,
    reset() {
      this.dropNext = 0;
      this.dropNextIn = 0;
      this.delay = 0;
      this.splitWrites = 0;
      this.cutNext = 0;
      this.refuse = false;
      replies.length = 0;
    },
  };
  armedReplies.set(faults, replies);
  if (parent) parentFaults.set(faults, parent);
  return faults;
}

/**
 * The radio started handling `command` from the connection owning `faults`: remove and return the first armed
 * `replyTo` fault that matches it (the connection's own first, then its listener's). A `where` predicate that throws
 * is disarmed (so it warns once and stops shadowing faults armed after it) and the error propagates to the caller.
 */
export function takeReplyFault(faults: Faults, command: Command): ReplyFault | undefined {
  for (let f: Faults | undefined = faults; f !== undefined; f = parentFaults.get(f)) {
    const list = armedReplies.get(f);
    if (list === undefined) continue;
    for (let i = 0; i < list.length; i++) {
      const a = list[i] as ArmedReply;
      if (a.type !== command.type) continue;
      let hit: boolean;
      try {
        hit = a.where === undefined || matchesPartial(command, a.where);
      } catch (err) {
        list.splice(i, 1); // a broken matcher is disarmed so it warns once
        throw err;
      }
      if (hit) return (list.splice(i, 1)[0] as ArmedReply).fault;
    }
  }
  return undefined;
}

/**
 * Delivery delay in ms for one radio→client frame: the connection's `delay` plus a `replyTo` `delay`, or undefined
 * when a `replyTo` `drop` discards the frame.
 */
export function frameDelayMs(faults: Faults, fault: ReplyFault | undefined): number | undefined {
  if (fault === undefined) return delayMs(faults);
  if ('drop' in fault) return undefined;
  if (!('delay' in fault)) return delayMs(faults); // duplicate: the radio writes the copy itself, no extra delay
  let extra = 0;
  try {
    extra = Math.max(0, parseDuration(fault.delay));
  } catch {
    // checked when armed
  }
  return delayMs(faults) + extra;
}

/** Per-connection copy of a listener's current settings (`refuse` is listener-only and not copied). */
export function connectionSettings(listener: Faults): FaultSettings {
  return {
    dropNext: listener.dropNext,
    dropNextIn: listener.dropNextIn,
    delay: listener.delay,
    splitWrites: listener.splitWrites,
    cutNext: listener.cutNext,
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

/** Consume the one-shot `cutNext` setting: the byte count to write before closing, or 0 when off. */
export function takeCut(faults: Faults): number {
  const n = count(faults.cutNext);
  faults.cutNext = 0;
  return n;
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
  onDiscard?: OnDropped;
}

/**
 * Order-preserving radio→client delivery queue. Each frame becomes ready after its own delay (a microtask when 0, else
 * a timer on `clock`), but frames are always handed to `deliver` in the order they were pushed: a ready frame waits
 * behind an earlier frame that is still delayed. `clear()` discards everything pending (disconnect) and calls each
 * discarded frame's `onDiscard`. `deliver` also gets the frame's `onDiscard`, so a later stage that drops it (a
 * `cutNext` cut) can still report it.
 *
 * Errors thrown by `deliver` do not break the queue: the remaining ready frames are still delivered and the first
 * error is re-thrown from a fresh microtask, so it surfaces as an uncaught error instead of being swallowed.
 */
export class OrderedDelivery {
  private queue: Pending[] = [];

  constructor(
    private readonly clock: Clock,
    private readonly deliver: (frame: Uint8Array, onDiscard?: OnDropped) => void,
  ) {}

  /** Frames pushed but not yet delivered. */
  get pending(): number {
    return this.queue.length;
  }

  push(frame: Uint8Array, delay: number, onDiscard?: OnDropped): void {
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
        this.deliver(e.frame, e.onDiscard);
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
