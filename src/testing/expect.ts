/**
 * Expectation helpers over a `FrameLog` (DESIGN §8, docs/M2-CONTRACTS.md §3.9): `expectCommand`,
 * `waitForPush` / `waitForFrame`, partial matching and claim bookkeeping.
 *
 * Claims are per family: `commands` (client → radio) and `frames` (radio → client; shared by waitForPush and
 * waitForFrame). With `since: 'unclaimed'` (default) the earliest unclaimed matching entry wins, history included;
 * with `since: 'now'` only entries logged after the call count. A matched entry is claimed either way, so two
 * expectations never resolve with the same entry.
 *
 * Timeouts run on the supplied timer scope (the world's), so on a virtual clock they only elapse when someone
 * advances it. Runner-agnostic: no vitest import.
 */
import { parseDuration } from '../clock/duration.js';
import type { Duration, TimerHandle } from '../clock/types.js';
import { canonicalCmdName } from '../constants/companion.js';
import type { ExpectOptions, FrameLogEntry } from '../radio/types.js';
import { bytesEqual } from '../util/bytes.js';
import { isAsymmetricMatcher } from './asymmetric.js';
import { describeValue, type FrameLog, formatFrameLogEntry } from './frameLog.js';

/** Default expectation timeout (ms). */
export const DEFAULT_EXPECT_TIMEOUT_MS = 5000;

export type ExpectFamily = 'commands' | 'frames';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Partial deep match (`DeepPartial` rules): a function is a predicate on the value; an asymmetric matcher
 * (`expect.stringMatching(…)`) decides with its `asymmetricMatch`; `Uint8Array` compares
 * byte-wise; arrays element-wise with equal length; plain objects recursively over the matcher's own keys;
 * everything else with `Object.is`.
 */
export function matchesPartial(value: unknown, matcher: unknown): boolean {
  if (typeof matcher === 'function') return Boolean((matcher as (v: unknown) => unknown)(value));
  if (isAsymmetricMatcher(matcher)) return Boolean(matcher.asymmetricMatch(value));
  if (matcher instanceof Uint8Array) return value instanceof Uint8Array && bytesEqual(value, matcher);
  if (Array.isArray(matcher)) {
    return Array.isArray(value) && value.length === matcher.length && matcher.every((m, i) => matchesPartial(value[i], m));
  }
  if (isPlainObject(matcher)) {
    if (value === null || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return Object.keys(matcher).every((k) => matchesPartial(obj[k], matcher[k]));
  }
  return Object.is(value, matcher);
}

/**
 * Which family an entry belongs to; undefined for undecodable entries and for commands a fault dropped (logged with
 * `dropped`, never dispatched to the radio).
 */
export function familyOf(e: FrameLogEntry): ExpectFamily | undefined {
  if (e.frame === undefined) return undefined;
  if (e.dir === 'in') return e.kind === 'command' && e.dropped === undefined ? 'commands' : undefined;
  return 'frames';
}

/** Canonical command type for a name or meshcore-ts alias (`SEND_CHAN_TXT_MSG` → `SEND_CHANNEL_TXT_MSG`). */
export function resolveCommandName(name: string): string | undefined {
  return canonicalCmdName(name);
}

interface Waiter {
  family: ExpectFamily;
  type: string;
  /** Only entries of this kind (`waitForPush` → `'push'`). */
  kind?: FrameLogEntry['kind'];
  matcher: unknown;
  minSeq: number;
  resolve(entry: FrameLogEntry): void;
  reject(err: unknown): void;
  timer?: TimerHandle;
}

/** Minimal scheduler (the world's `TimerScope` satisfies it). */
export interface ExpectScheduler {
  setTimeout(fn: () => void, delay: Duration): TimerHandle;
}

/** Thrown (as a rejection) when an expectation times out or is cancelled. */
export class ExpectationError extends Error {
  override readonly name = 'ExpectationError';
}

export class Expectations {
  private readonly claimed: Record<ExpectFamily, Set<number>> = { commands: new Set(), frames: new Set() };
  private waiters: Waiter[] = [];
  /** Set by `close()`: new expectations that history cannot satisfy reject at once (no timer can fire). */
  private closedReason: string | undefined;

  constructor(
    private readonly log: FrameLog,
    private readonly scheduler: ExpectScheduler,
  ) {
    log.on('frame', (e) => this.onEntry(e));
  }

  /** Number of expectations still waiting. */
  get pending(): number {
    return this.waiters.length;
  }

  /** Resolve with the decoded command of `name` (alias allowed) matching `matcher`. */
  expectCommand(name: string, matcher?: unknown, opts?: ExpectOptions): Promise<unknown> {
    const type = resolveCommandName(name);
    if (type === undefined) return Promise.reject(new TypeError(`expectCommand: unknown command name "${name}"`));
    return this.expect('commands', type, matcher, opts, `expectCommand('${name}')`);
  }

  /** Resolve with the decoded outbound frame of `type` matching `matcher`. */
  waitForFrame(type: string, matcher?: unknown, opts?: ExpectOptions, label = 'waitForFrame'): Promise<unknown> {
    return this.expect('frames', type, matcher, opts, `${label}('${type}')`);
  }

  /** Like `waitForFrame`, but only push frames (code ≥ 0x80) match — a response of the same type never does. */
  waitForPush(type: string, matcher?: unknown, opts?: ExpectOptions): Promise<unknown> {
    return this.expect('frames', type, matcher, opts, `waitForPush('${type}')`, 'push');
  }

  /** True after `close()`. */
  get closed(): boolean {
    return this.closedReason !== undefined;
  }

  /**
   * Reject every pending expectation and refuse new ones that history cannot satisfy (radio / world stopped:
   * the timer scope is closed, so a timeout would never fire). Idempotent.
   */
  close(reason: string): void {
    this.closedReason ??= reason;
    this.cancelAll(reason);
  }

  /** Reject every pending expectation (radio stopped). */
  cancelAll(reason: string): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) {
      w.timer?.cancel();
      w.reject(
        new ExpectationError(
          `${w.family === 'commands' ? 'expectCommand' : w.kind === 'push' ? 'waitForPush' : 'waitForFrame'}('${w.type}'): ${reason}`,
        ),
      );
    }
  }

  private test(w: Pick<Waiter, 'family' | 'type' | 'kind' | 'matcher' | 'minSeq'>, e: FrameLogEntry): boolean {
    if (e.seq <= w.minSeq || e.type !== w.type || familyOf(e) !== w.family) return false;
    if (w.kind !== undefined && e.kind !== w.kind) return false;
    if (this.claimed[w.family].has(e.seq)) return false;
    return w.matcher === undefined || matchesPartial(e.frame, w.matcher);
  }

  private expect(
    family: ExpectFamily,
    type: string,
    matcher: unknown,
    opts: ExpectOptions | undefined,
    label: string,
    kind?: FrameLogEntry['kind'],
  ): Promise<unknown> {
    const since = opts?.since ?? 'unclaimed';
    const minSeq = since === 'now' ? this.log.lastSeq : 0;
    const probe = { family, type, matcher, minSeq, ...(kind !== undefined ? { kind } : {}) };
    if (since === 'unclaimed') {
      try {
        const hit = this.log.entries.find((e) => this.test(probe, e));
        if (hit) {
          this.claimed[family].add(hit.seq);
          return Promise.resolve(hit.frame);
        }
      } catch (err) {
        return Promise.reject(err);
      }
    }
    if (this.closedReason !== undefined) {
      return Promise.reject(new ExpectationError(`${label}: ${this.closedReason}`));
    }
    let timeoutMs: number;
    try {
      timeoutMs = parseDuration(opts?.timeout ?? DEFAULT_EXPECT_TIMEOUT_MS);
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise<unknown>((resolve, reject) => {
      const w: Waiter = {
        ...probe,
        resolve: (e) => resolve(e.frame),
        reject,
      };
      w.timer = this.scheduler.setTimeout(() => {
        this.remove(w);
        try {
          reject(new ExpectationError(this.timeoutMessage(label, w, timeoutMs)));
        } catch (err) {
          // The message could not be rendered (e.g. a circular partial): still settle, never leave it pending.
          reject(err);
        }
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  private remove(w: Waiter): void {
    const i = this.waiters.indexOf(w);
    if (i >= 0) this.waiters.splice(i, 1);
  }

  private onEntry(e: FrameLogEntry): void {
    const family = familyOf(e);
    if (family === undefined) return;
    for (const w of [...this.waiters]) {
      if (w.family !== family) continue;
      let ok: boolean;
      try {
        ok = this.test(w, e);
      } catch (err) {
        this.remove(w);
        w.timer?.cancel();
        w.reject(err);
        continue;
      }
      if (!ok) continue;
      this.claimed[family].add(e.seq);
      this.remove(w);
      w.timer?.cancel();
      w.resolve(e);
      return;
    }
  }

  private timeoutMessage(label: string, w: Waiter, timeoutMs: number): string {
    const seen = this.log.entries.filter((e) => e.type === w.type && familyOf(e) === w.family);
    const want = w.matcher === undefined ? '' : ` matching ${describeValue(w.matcher)}`;
    const list = seen.length === 0 ? ' none' : `\n  ${seen.map((e) => formatFrameLogEntry(e)).join('\n  ')}`;
    return `${label}${want} timed out after ${timeoutMs}ms; ${w.type} entries seen:${list}`;
  }
}
