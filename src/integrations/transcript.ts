/**
 * Readable failure transcripts (DESIGN §12a): the decoded companion frame log of every radio in a world, the
 * on-air log and the warnings, as plain text. Used by the Vitest `onTestFailed` hook; runner-agnostic (no test
 * runner import), so other adapters and plain scripts can print one too.
 */
import type { MockRadio } from '../radio/radio.js';
import type { FrameLogEntry } from '../radio/types.js';
import { type FrameLog, type FrameLogMark, formatFrameLogEntry } from '../testing/frameLog.js';
import { collapseFrames, type FrameItem, formatFrameRun } from '../testing/frameRuns.js';
import type { OnAirEntry, WarningEvent } from '../world/types.js';
import type { World } from '../world/world.js';

/** A frame to leave out of a transcript: a frame `type` name (`'GET_CHANNEL'`) or a predicate. */
export type FrameOmit = string | ((entry: FrameLogEntry) => boolean);

export interface TranscriptOptions {
  /**
   * Keep at most this many of the newest lines per section (older ones are summarised). In a frame section a
   * collapsed run is one line, so collapsing frees room for the frames that matter. Default 200.
   */
  limit?: number;
  /**
   * Collapse consecutive repeats of the same command / response unit (three or more) into one summary line, e.g.
   * `#12–#89 … GET_CHANNEL → CHANNEL_INFO ×39 (channelIdx 1–39, name "", secret 0x0000…)`. Default true.
   */
  collapse?: boolean;
  /**
   * Where each radio's frame section starts: `'mark'` (default) after the radio's latest
   * `radio.frameLog.mark()` (everything when there is none), with a note of how many earlier frames were hidden;
   * `'start'` from the first frame, with each mark as a divider line.
   */
  since?: 'mark' | 'start';
  /**
   * Frames to leave out of the frame sections: type names and / or predicates (a frame matching any is left out).
   * A note per radio counts what was left out, by type. The on-air log and warnings are not affected.
   */
  omit?: FrameOmit | readonly FrameOmit[];
  /**
   * The time printed in the header (`clock vitest @…`). Default `world.clock.now()`. The Vitest fixture sets it to
   * the time the test ended, because its `onTestFailed` hook runs after teardown has restored real timers.
   */
  at?: number;
}

/** Default per-section line limit of {@link formatTranscript}. */
export const DEFAULT_TRANSCRIPT_LIMIT = 200;

/**
 * One on-air line: `#4 @1767225600300 hilltop FLOOD ADVERT hops=1 path=[a1] len=110 hash=0f…`.
 * `path` is the per-hop hash list at transmit time (SNR bytes for TRACE). A direct packet that already crossed relays
 * also shows `relays=N` after `hops` (its path shrinks per relay: `hops=0 relays=2 path=[]`); floods never do (there
 * `relays` equals `hops`).
 */
export function formatOnAirEntry(e: OnAirEntry): string {
  return `#${e.seq} @${e.at} ${e.from} ${e.routeType} ${e.payloadType} hops=${e.hops}${relaysSuffix(e)} path=[${e.path.join(',')}] len=${e.raw.length} hash=${e.hash}`;
}

/** ` relays=N` for a direct(-routed) entry that crossed relays, else ''. */
function relaysSuffix(e: Pick<OnAirEntry, 'routeType' | 'relays'>): string {
  return e.relays > 0 && !e.routeType.endsWith('FLOOD') ? ` relays=${e.relays}` : '';
}

/** `radio "Base"`, `repeater "Hilltop"`; the id is added when the name does not give it away. */
export function nodeLabel(kind: string, id: string, name: string): string {
  const obvious =
    id === kind ||
    id ===
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
  return `${kind} "${name}"${obvious ? '' : ` (${id})`}`;
}

/** `@1767225600300 [hilltop] message`. */
export function formatWarning(w: WarningEvent): string {
  return `@${w.at} [${w.source}] ${w.message}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function section<T>(title: string, items: readonly T[], fmt: (item: T) => string, limit: number): string[] {
  const lines = [`--- ${title} (${items.length}) ---`];
  if (items.length === 0) {
    lines.push('(none)');
    return lines;
  }
  const keep = Math.max(0, limit);
  const skipped = items.length - Math.min(items.length, keep);
  if (skipped > 0) lines.push(`… ${plural(skipped, 'earlier entry', 'earlier entries')} omitted`);
  for (const item of items.slice(skipped)) lines.push(fmt(item));
  return lines;
}

/** The radios of a world, in creation order. */
export function radiosOf(world: Pick<World, 'nodes'>): MockRadio[] {
  return world.nodes.filter((n) => n.kind === 'radio') as unknown as MockRadio[];
}

/** `== mark "after handshake" @1767225600300 (after #95) ==`. */
export function formatFrameLogMark(m: FrameLogMark): string {
  return `== mark${m.label === undefined ? '' : ` ${JSON.stringify(m.label)}`} @${m.at} (after #${m.seq}) ==`;
}

function omitTest(omit: TranscriptOptions['omit']): ((e: FrameLogEntry) => boolean) | undefined {
  if (omit === undefined) return undefined;
  const list: readonly FrameOmit[] = typeof omit === 'string' || typeof omit === 'function' ? [omit] : omit;
  if (list.length === 0) return undefined;
  const names = new Set(list.filter((o): o is string => typeof o === 'string'));
  const preds = list.filter((o): o is (e: FrameLogEntry) => boolean => typeof o === 'function');
  return (e) => names.has(e.type) || preds.some((p) => p(e));
}

/** `GET_CHANNEL ×40, CHANNEL_INFO ×40`, in first-seen order. */
function countByType(entries: readonly FrameLogEntry[]): string {
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  return [...counts].map(([type, n]) => `${type} ×${n}`).join(', ');
}

type FrameLine = FrameItem | { readonly mark: FrameLogMark };

function frameCount(line: FrameLine): number {
  return 'entry' in line ? 1 : 'run' in line ? line.run.entries.length : 0;
}

/**
 * The lines of one frame log (without a section header), per {@link TranscriptOptions}: frames before the latest
 * mark hidden (`since`), `omit` applied, repeats collapsed (`collapse`), then the newest `limit` lines kept, each
 * step announced with a `… ` note so a reader knows frames were hidden.
 */
export function formatFrameLogLines(log: Pick<FrameLog, 'entries' | 'marks'>, opts: TranscriptOptions = {}): string[] {
  const limit = Math.max(0, opts.limit ?? DEFAULT_TRANSCRIPT_LIMIT);
  const lines: string[] = [];
  let entries: readonly FrameLogEntry[] = log.entries;
  let marks: readonly FrameLogMark[] = log.marks;
  const since = opts.since === 'start' ? undefined : marks[marks.length - 1];
  if (since !== undefined) {
    entries = entries.filter((e) => e.seq > since.seq);
    const hidden = log.entries.length - entries.length;
    if (hidden > 0) {
      lines.push(`… ${plural(hidden, 'frame', 'frames')} before the latest mark hidden (since: 'start' shows them)`);
    }
    lines.push(formatFrameLogMark(since));
    marks = [];
  }
  const omit = omitTest(opts.omit);
  if (omit !== undefined) {
    const left = entries.filter(omit);
    if (left.length > 0) {
      lines.push(`… ${plural(left.length, 'frame', 'frames')} omitted (omit: ${countByType(left)})`);
      entries = entries.filter((e) => !omit(e));
    }
  }
  // Frames between marks, each stretch collapsed on its own so a run never spans a mark.
  const body: FrameLine[] = [];
  const flush = (part: readonly FrameLogEntry[]) =>
    body.push(...(opts.collapse === false ? part.map((entry) => ({ entry })) : collapseFrames(part)));
  let from = 0;
  for (const mark of marks) {
    let to = from;
    while (to < entries.length && (entries[to] as FrameLogEntry).seq <= mark.seq) to++;
    flush(entries.slice(from, to));
    body.push({ mark });
    from = to;
  }
  flush(entries.slice(from));
  // `limit` counts frame lines (single frames and collapsed runs); marks ride along.
  let kept = 0;
  let cut = body.length;
  while (cut > 0 && (frameCount(body[cut - 1] as FrameLine) === 0 || kept < limit)) {
    if (frameCount(body[cut - 1] as FrameLine) > 0) kept++;
    cut--;
  }
  const dropped = body.slice(0, cut).filter((l) => frameCount(l) > 0);
  if (dropped.length > 0) {
    const frames = dropped.reduce((n, l) => n + frameCount(l), 0);
    lines.push(
      frames === dropped.length
        ? `… ${plural(frames, 'earlier entry', 'earlier entries')} omitted`
        : `… ${plural(dropped.length, 'earlier line', 'earlier lines')} omitted (${plural(frames, 'frame', 'frames')})`,
    );
  }
  const shown = body.slice(cut);
  if (entries.length === 0) lines.push('(none)');
  for (const l of shown) {
    lines.push(
      'entry' in l ? formatFrameLogEntry(l.entry) : 'run' in l ? formatFrameRun(l.run) : formatFrameLogMark(l.mark),
    );
  }
  return lines;
}

/**
 * The whole story of a world as text: a header (seed, profile, clock time: `opts.at`, else the clock's now), then per radio its decoded frame log
 * (`formatFrameLogLines`: since the latest mark, `omit` applied, repeats collapsed), the on-air log
 * (`formatOnAirEntry`) and the warnings.
 */
export function formatTranscript(world: World, opts: TranscriptOptions = {}): string {
  const limit = opts.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
  const lines = [
    `meshcore-mock-radio transcript: seed ${world.seed}, profile ${world.profile.id}, clock ${world.clock.kind} @${opts.at ?? world.clock.now()}`,
  ];
  const radios = radiosOf(world);
  if (radios.length === 0) lines.push('--- no radio ---');
  for (const radio of radios) {
    lines.push(`--- ${nodeLabel('radio', radio.id, radio.name)} frames (${radio.frames.length}) ---`);
    lines.push(...formatFrameLogLines(radio.frameLog, opts));
  }
  lines.push(...section('on air', world.onAir, formatOnAirEntry, limit));
  lines.push(...section('warnings', world.warnings, formatWarning, limit));
  return lines.join('\n');
}
