/**
 * The radio's frame log (DESIGN §8 `radio.frames`, docs/M2-CONTRACTS.md §3.9): an append-only list of every
 * companion frame in and out, decoded, with a `'frame'` event per entry.
 *
 * Runner-agnostic: no vitest import.
 */
import type { Clock } from '../clock/types.js';
import type { FrameOf, FrameType } from '../codec/index.js';
import { canonicalCmdName } from '../constants/companion.js';
import type { CommandName, CommandOfName, FrameDirection, FrameLogEntry, LoggedFrame } from '../radio/types.js';
import { toHex } from '../util/bytes.js';
import { EventEmitter } from '../util/events.js';
import { describeAsymmetricMatcher, isAsymmetricMatcher } from './asymmetric.js';

export type FrameLogEvents = {
  frame: (entry: FrameLogEntry) => void;
};

/** What `FrameLog.append` needs; `seq` and `at` are assigned by the log. */
export type FrameLogInput = Omit<FrameLogEntry, 'seq' | 'at'>;

/** A point in the log set by {@link FrameLog.mark}: frames with `seq > mark.seq` came after it. */
export interface FrameLogMark {
  /** `lastSeq` when the mark was set (0 before any frame). */
  readonly seq: number;
  /** `clock.now()` when the mark was set. */
  readonly at: number;
  readonly label?: string;
}

export class FrameLog extends EventEmitter<FrameLogEvents> {
  /** Every entry, oldest first. Never mutated except by `append` and `trim` (which drops the oldest). */
  readonly entries: FrameLogEntry[] = [];
  /** Every {@link mark}, oldest first. */
  readonly marks: FrameLogMark[] = [];

  constructor(private readonly clock: Pick<Clock, 'now'>) {
    super();
  }

  /** Seq of the newest entry (0 when empty). */
  get lastSeq(): number {
    return this.entries.length === 0 ? 0 : (this.entries[this.entries.length - 1] as FrameLogEntry).seq;
  }

  /** The newest {@link mark}, if any. */
  get lastMark(): FrameLogMark | undefined {
    return this.marks[this.marks.length - 1];
  }

  /**
   * Set a "since" marker after the newest frame, e.g. once a test's setup (client handshake) is done. Failure
   * transcripts then show only the frames after the latest mark, with a note of how many earlier ones were hidden
   * (`TranscriptOptions.since: 'start'` shows them all, each mark as a divider line). Returns the mark.
   */
  mark(label?: string): FrameLogMark {
    const mark: FrameLogMark =
      label === undefined ? { seq: this.lastSeq, at: this.clock.now() } : { seq: this.lastSeq, at: this.clock.now(), label };
    this.marks.push(mark);
    return mark;
  }

  /**
   * Entries after `mark` (`seq > mark.seq`), oldest first; after the latest {@link mark} when none is given. Throws
   * when no mark is given and none has been set (so a forgotten `mark()` fails instead of returning the whole log).
   */
  since(mark?: FrameLogMark): FrameLogEntry[] {
    const from = mark ?? this.lastMark;
    if (from === undefined) throw new Error('frameLog.since(): no mark given and none set; call frameLog.mark() first');
    return this.entries.filter((e) => e.seq > from.seq);
  }

  /** Append, assign `seq` (1-based) and `at` (`clock.now()`), emit `'frame'`. Returns the stored entry. */
  append(input: FrameLogInput): FrameLogEntry {
    const entry = this.record(input);
    this.emit('frame', entry);
    return entry;
  }

  /**
   * Like {@link append} but without emitting `'frame'`: the caller emits it, e.g. after recording several entries
   * that went out together so a listener sees them all in wire order. Internal to the radio.
   * @internal
   */
  record(input: FrameLogInput): FrameLogEntry {
    const entry: FrameLogEntry = { seq: this.lastSeq + 1, at: this.clock.now(), ...input };
    this.entries.push(entry);
    return entry;
  }

  /**
   * Drop the oldest entries so at most `keep` remain (in place: aliases such as `radio.frames` see it). `seq` keeps
   * counting from the newest entry. Used by long-running `serve` to bound memory. Returns how many were dropped.
   */
  trim(keep: number): number {
    const n = this.entries.length - Math.max(0, Math.floor(keep));
    if (n <= 0) return 0;
    this.entries.splice(0, n);
    return n;
  }

  /**
   * Decoded entries with this `type`, optionally restricted to one direction. A frame or command name (meshcore-ts
   * aliases such as `SEND_CHAN_TXT_MSG` included) types `frame` as that variant: `ofType('SENT')[0]?.frame.expectedAck`.
   * Command and frame names never overlap, so `dir` is optional. Pre-encoded outbound bytes that failed to decode are
   * logged under their code's name with `frame: undefined`; they are left out here (they stay in `entries`, and
   * `ofType('UNKNOWN')` still returns the entries whose code has no codec).
   */
  ofType<K extends FrameType>(type: K, dir?: 'out'): LoggedFrame<FrameOf<K>>[];
  ofType<N extends CommandName>(type: N, dir?: 'in'): LoggedFrame<CommandOfName<N>>[];
  ofType(type: string, dir?: FrameDirection): FrameLogEntry[];
  ofType(type: string, dir?: FrameDirection): FrameLogEntry[] {
    const t = canonicalCmdName(type) ?? type;
    return this.entries.filter(
      (e) => e.type === t && (dir === undefined || e.dir === dir) && (e.frame !== undefined || t === 'UNKNOWN'),
    );
  }

  /** The whole log as readable lines (see `formatFrameLogEntry`). */
  format(): string {
    return this.entries.map((e) => formatFrameLogEntry(e)).join('\n');
  }
}

/**
 * JSON-ish rendering where byte arrays (`Buffer`s included) print as hex, bigint as decimal, functions as
 * `[Function name]` and asymmetric matchers as `[StringMatching /…/]`; for messages and transcripts.
 */
export function describeValue(value: unknown): string {
  return (
    JSON.stringify(value, function (this: Record<string, unknown>, k: string, raw: unknown) {
      // `raw` has been through `Buffer#toJSON` already; the holder still has the Buffer itself.
      const v = this[k] instanceof Uint8Array ? this[k] : raw;
      if (v instanceof Uint8Array) return `0x${toHex(v)}`;
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'function') return `[Function${v.name ? ` ${v.name}` : ''}]`;
      if (isAsymmetricMatcher(v)) return `[${describeAsymmetricMatcher(v, describeValue)}]`;
      if (v === undefined) return undefined;
      return v;
    }) ?? String(value)
  );
}

/**
 * True when the frame reached none of its connections: every id in `conns` is in `dropped` (an 'in' frame a fault
 * dropped, or an 'out' frame dropped or discarded on every client). An 'out' frame with no connection is not dropped.
 */
export function droppedEverywhere(e: FrameLogEntry): boolean {
  const dropped = e.dropped;
  return dropped !== undefined && e.conns.length > 0 && e.conns.every((c) => dropped.includes(c));
}

/**
 * One line: `#3 @1700000000123 in  [in-process-1] APP_START {"type":"APP_START",...}`, with
 * ` (dropped by fault: in-process-1)` when a transport dropped it, ` (delayed by fault: 7s)` for a `faults.replyTo`
 * delay and ` (duplicated by fault)` on the injected copy of a `replyTo` duplicate (several in one pair of
 * parentheses, `; `-separated, e.g. when a disconnect then discarded the delayed frame).
 * A connection whose copy `faults.cutNext` cut short is listed as ` (cut by fault: tcp-1 after 3 bytes)` instead.
 */
export function formatFrameLogEntry(e: FrameLogEntry): string {
  const arrow = e.dir === 'in' ? 'in ' : 'out';
  const conns = e.conns.length === 0 ? '[-]' : `[${e.conns.join(',')}]`;
  const body = e.frame !== undefined ? describeValue(e.frame) : `0x${toHex(e.bytes)}`;
  const err = e.error ? ` error: ${e.error}` : '';
  const faults: string[] = [];
  if (e.fault !== undefined && 'delay' in e.fault) faults.push(`delayed by fault: ${String(e.fault.delay)}`);
  if (e.fault !== undefined && 'duplicate' in e.fault) faults.push('duplicated by fault');
  const cut = e.cut ?? [];
  const dropped = (e.dropped ?? []).filter((id) => !cut.some((c) => c.conn === id));
  if (dropped.length > 0) faults.push(`dropped by fault: ${dropped.join(',')}`);
  if (cut.length > 0) faults.push(`cut by fault: ${cut.map((c) => `${c.conn} after ${c.bytes} bytes`).join(', ')}`);
  const fault = faults.length > 0 ? ` (${faults.join('; ')})` : '';
  return `#${e.seq} @${e.at} ${arrow} ${conns} ${e.kind} ${e.type} ${body}${err}${fault}`;
}
