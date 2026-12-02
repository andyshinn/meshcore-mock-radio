/**
 * Run collapsing for failure transcripts: consecutive repeats of the same command / response unit (a client
 * walking 40 channel slots with GET_CHANNEL → CHANNEL_INFO, the CONTACT frames of a GET_CONTACTS reply, …) become
 * one summary line, e.g. `#12–#89 @…–… [in-process-1] GET_CHANNEL → CHANNEL_INFO ×39 (channelIdx 1–39, name "",
 * secret 0x0000…)`.
 *
 * Runner-agnostic: no vitest import.
 */
import type { FrameLogEntry } from '../radio/types.js';
import { toHex } from '../util/bytes.js';
import { describeValue } from './frameLog.js';

/** Fewest repeats of a unit that collapse into one line. */
export const MIN_FRAME_RUN = 3;
/** Longest unit (in frames) looked for, e.g. 2 for a command and its one response. */
export const MAX_FRAME_RUN_PERIOD = 4;

/** A collapsed run: `count` consecutive repeats of a `period`-frame unit. */
export interface FrameRun {
  /** The frames, oldest first (`period * count` of them). */
  readonly entries: readonly FrameLogEntry[];
  readonly period: number;
  readonly count: number;
}

/** One rendered transcript line: a single frame or a collapsed run. */
export type FrameItem = { readonly entry: FrameLogEntry } | { readonly run: FrameRun };

type Fields = Record<string, unknown>;

/**
 * Frames that may be grouped share a signature: direction, kind, type and connections. A frame that did not
 * decode (or carries a decode error), or that a fault dropped (`dropped`) or a `faults.replyTo` fault dropped or
 * delayed (`fault`), never groups, so its line (and its `… by fault` marker) stays in the transcript.
 */
function signature(e: FrameLogEntry): string {
  if (e.frame === undefined || e.error !== undefined || e.dropped !== undefined || e.fault !== undefined) {
    return `#${e.seq}`;
  }
  return `${e.dir} ${e.kind} ${e.type} ${e.conns.join(',')}`;
}

/** The decoded fields of a frame without its `type`. */
function fieldsOf(e: FrameLogEntry): Fields {
  const { type: _type, ...rest } = (e.frame ?? {}) as Fields;
  return rest;
}

/** Field names at each unit position, in first-seen order. */
function unitKeys(entries: readonly FrameLogEntry[], period: number): string[][] {
  const keys: string[][] = Array.from({ length: period }, () => []);
  entries.forEach((e, i) => {
    const at = keys[i % period] as string[];
    for (const k of Object.keys(fieldsOf(e))) if (!at.includes(k)) at.push(k);
  });
  return keys;
}

/** Values of field `key` at unit position `pos`, one per unit. */
function column(entries: readonly FrameLogEntry[], period: number, pos: number, key: string): unknown[] {
  const out: unknown[] = [];
  for (let i = pos; i < entries.length; i += period) out.push(fieldsOf(entries[i] as FrameLogEntry)[key]);
  return out;
}

/** Integers counting up by one from unit to unit (a slot index, a page number). */
function isCounter(values: readonly unknown[]): boolean {
  return values.every((v, i) => Number.isInteger(v) && (i === 0 || v === (values[i - 1] as number) + 1));
}

/** `pos:key` of each counter field of the run. */
function counterFields(entries: readonly FrameLogEntry[], period: number): Set<string> {
  const counters = new Set<string>();
  unitKeys(entries, period).forEach((keys, pos) => {
    for (const k of keys) if (isCounter(column(entries, period, pos, k))) counters.add(`${pos}:${k}`);
  });
  return counters;
}

/** A unit's fields without its counters, as one string: units with equal fingerprints differ only in counters. */
function fingerprint(unit: readonly FrameLogEntry[], counters: ReadonlySet<string>): string {
  return unit
    .map((e, pos) => {
      const f = fieldsOf(e);
      const kept = Object.keys(f)
        .filter((k) => !counters.has(`${pos}:${k}`))
        .map((k) => [k, f[k]]);
      return describeValue(Object.fromEntries(kept));
    })
    .join('\n');
}

/**
 * Split a run of same-signature units into what is rendered: stretches of at least `minRun` units that differ
 * only in counter fields (the empty channel slots) become uniform runs and the units around them (slot 0
 * "Public") stay single lines. When every unit differs from the next (the CONTACTs of a GET_CONTACTS reply) the
 * whole run collapses and its summary lists the varying values. Otherwise (short stretches of alike units between
 * outliers) nothing collapses: a summary would hide which unit was the odd one.
 */
function splitRun(entries: readonly FrameLogEntry[], period: number, minRun: number): FrameItem[] {
  const count = entries.length / period;
  const counters = counterFields(entries, period);
  const prints: string[] = [];
  for (let u = 0; u < count; u++) prints.push(fingerprint(entries.slice(u * period, (u + 1) * period), counters));
  const stretches: Array<[number, number]> = [];
  for (let u = 0; u < count; ) {
    let end = u + 1;
    while (end < count && prints[end] === prints[u]) end++;
    stretches.push([u, end]);
    u = end;
  }
  if (!stretches.some(([a, b]) => b - a >= minRun)) {
    return stretches.length === count ? [{ run: { entries, period, count } }] : entries.map((entry) => ({ entry }));
  }
  const items: FrameItem[] = [];
  for (const [a, b] of stretches) {
    const part = entries.slice(a * period, b * period);
    if (b - a >= minRun) items.push({ run: { entries: part, period, count: b - a } });
    else for (const entry of part) items.push({ entry });
  }
  return items;
}

/**
 * Group consecutive repeats of the same unit of 1–{@link MAX_FRAME_RUN_PERIOD} frames (same direction, kind,
 * type and connection at each position) seen at least `minRun` times. Scans oldest first and, at each frame, takes
 * the unit covering the most frames (the shortest on a tie). A unit that contains a command starts with one, so
 * `GET_CHANNEL → CHANNEL_INFO` is never read as `CHANNEL_INFO → GET_CHANNEL`.
 */
export function collapseFrames(entries: readonly FrameLogEntry[], minRun = MIN_FRAME_RUN): FrameItem[] {
  const min = Math.max(2, Math.floor(minRun));
  const sigs = entries.map(signature);
  const items: FrameItem[] = [];
  let i = 0;
  while (i < entries.length) {
    let bestPeriod = 0;
    let bestCount = 0;
    for (let p = 1; p <= MAX_FRAME_RUN_PERIOD && i + p * min <= entries.length; p++) {
      const unit = entries.slice(i, i + p);
      if (p > 1 && unit.some((e) => e.dir === 'in') && (unit[0] as FrameLogEntry).dir !== 'in') continue;
      if (sigs.slice(i, i + p).some((s) => s.startsWith('#'))) continue;
      let k = 1;
      while (i + (k + 1) * p <= entries.length && sigs.slice(i + k * p, i + (k + 1) * p).every((s, j) => s === sigs[i + j]))
        k++;
      if (k >= min && k * p > bestPeriod * bestCount) {
        bestPeriod = p;
        bestCount = k;
      }
    }
    if (bestPeriod === 0) {
      items.push({ entry: entries[i] as FrameLogEntry });
      i++;
      continue;
    }
    items.push(...splitRun(entries.slice(i, i + bestPeriod * bestCount), bestPeriod, min));
    i += bestPeriod * bestCount;
  }
  return items;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Longest rendered value of a field that is the same in every unit. */
const CONSTANT_MAX = 40;
/** Longest rendered value in a list of varying values. */
const VARYING_MAX = 20;
/** Distinct values listed for a varying field before `… (N distinct)`. */
const VARYING_LIST = 3;
/** Longest summary (the part in parentheses). */
const SUMMARY_MAX = 300;

/** A field value for a summary: bytes as bare `0x…` hex, everything else as {@link describeValue}. */
function fieldText(v: unknown): string {
  return v instanceof Uint8Array ? `0x${toHex(v)}` : describeValue(v);
}

/** One field across the units: `channelIdx 1–39`, `name ""` or `name "Alice" | "Bob" | … (12 distinct)`. */
function summarizeField(key: string, values: readonly unknown[]): string {
  if (values.length > 1 && isCounter(values)) return `${key} ${values[0] as number}–${values[values.length - 1] as number}`;
  const distinct = [...new Set(values.map(fieldText))];
  if (distinct.length === 1) return `${key} ${clip(distinct[0] as string, CONSTANT_MAX)}`;
  const listed = distinct.slice(0, VARYING_LIST).map((v) => clip(v, VARYING_MAX));
  const more = distinct.length > VARYING_LIST ? ` | … (${distinct.length} distinct)` : '';
  return `${key} ${listed.join(' | ')}${more}`;
}

/**
 * The fields of a run, position by position: counters as ranges, constants once, varying values listed. A field
 * that reads the same at two positions (`channelIdx` of GET_CHANNEL and CHANNEL_INFO) is shown once; one that
 * differs is prefixed with its frame type.
 */
function summarizeRun(run: FrameRun): string {
  const parts: Array<{ type: string; key: string; text: string }> = [];
  unitKeys(run.entries, run.period).forEach((keys, pos) => {
    const type = (run.entries[pos] as FrameLogEntry).type;
    for (const key of keys) parts.push({ type, key, text: summarizeField(key, column(run.entries, run.period, pos, key)) });
  });
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    if (seen.has(p.text)) continue;
    seen.add(p.text);
    const clash = parts.some((q) => q.key === p.key && q.text !== p.text);
    out.push(clash ? `${p.type}.${p.text}` : p.text);
  }
  return clip(out.join(', '), SUMMARY_MAX);
}

/**
 * One line for a collapsed run: `#12–#89 @t1–t2 [in-process-1] GET_CHANNEL → CHANNEL_INFO ×39 (channelIdx 1–39,
 * name "", secret 0x00000000000000000000000000000000)`.
 */
export function formatFrameRun(run: FrameRun): string {
  const first = run.entries[0] as FrameLogEntry;
  const last = run.entries[run.entries.length - 1] as FrameLogEntry;
  const at = first.at === last.at ? `@${first.at}` : `@${first.at}–${last.at}`;
  const connIds = [...new Set(run.entries.flatMap((e) => e.conns))];
  const conns = connIds.length === 0 ? '[-]' : `[${connIds.join(',')}]`;
  const types = run.entries
    .slice(0, run.period)
    .map((e) => e.type)
    .join(' → ');
  const summary = summarizeRun(run);
  return `#${first.seq}–#${last.seq} ${at} ${conns} ${types} ×${run.count}${summary === '' ? '' : ` (${summary})`}`;
}
