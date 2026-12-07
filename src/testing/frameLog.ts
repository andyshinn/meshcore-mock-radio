/**
 * The radio's frame log (DESIGN §8 `radio.frames`, docs/M2-CONTRACTS.md §3.9): an append-only list of every
 * companion frame in and out, decoded, with a `'frame'` event per entry.
 *
 * Runner-agnostic: no vitest import.
 */
import type { Clock } from '../clock/types.js';
import type { FrameLogEntry } from '../radio/types.js';
import { toHex } from '../util/bytes.js';
import { EventEmitter } from '../util/events.js';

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
    const entry: FrameLogEntry = { seq: this.lastSeq + 1, at: this.clock.now(), ...input };
    this.entries.push(entry);
    this.emit('frame', entry);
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

  /** Entries with this `type`, optionally restricted to one direction. */
  ofType(type: string, dir?: FrameLogEntry['dir']): FrameLogEntry[] {
    return this.entries.filter((e) => e.type === type && (dir === undefined || e.dir === dir));
  }

  /** The whole log as readable lines (see `formatFrameLogEntry`). */
  format(): string {
    return this.entries.map((e) => formatFrameLogEntry(e)).join('\n');
  }
}

/**
 * JSON-ish rendering where byte arrays (`Buffer`s included) print as hex and bigint as decimal; for messages and
 * transcripts.
 */
export function describeValue(value: unknown): string {
  return (
    JSON.stringify(value, function (this: Record<string, unknown>, k: string, raw: unknown) {
      // `raw` has been through `Buffer#toJSON` already; the holder still has the Buffer itself.
      const v = this[k] instanceof Uint8Array ? this[k] : raw;
      if (v instanceof Uint8Array) return `0x${toHex(v)}`;
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'function') return `[Function${v.name ? ` ${v.name}` : ''}]`;
      if (v === undefined) return undefined;
      return v;
    }) ?? String(value)
  );
}

/** One line: `#3 @1700000000123 in  [in-process-1] APP_START {"type":"APP_START",...}`. */
export function formatFrameLogEntry(e: FrameLogEntry): string {
  const arrow = e.dir === 'in' ? 'in ' : 'out';
  const conns = e.conns.length === 0 ? '[-]' : `[${e.conns.join(',')}]`;
  const body = e.frame !== undefined ? describeValue(e.frame) : `0x${toHex(e.bytes)}`;
  const err = e.error ? ` error: ${e.error}` : '';
  return `#${e.seq} @${e.at} ${arrow} ${conns} ${e.kind} ${e.type} ${body}${err}`;
}
