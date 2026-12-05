/**
 * Runner-agnostic bodies of the `/vitest` matchers (DESIGN §12a, docs/M3-CONTRACTS.md §7.4):
 * `toHaveReceivedCommand`, `toHavePushed`, `toHaveResponded`, `toHaveSentOnAir`, `toHaveHeard`. Each is a
 * synchronous check over what was already logged (`radio.frames`, or only the frames after a `radio.frameLog.mark()`
 * with `since`; `world.onAir`; `world.delivered`) and returns `{ pass, message }` in the shape Jest / Vitest custom
 * matchers use; `message()` is worded for the direction that failed (`isNot`). No test-runner import here.
 */
import { CMD, canonicalCmdName, PUSH, RESP } from '../constants/companion.js';
import { PAYLOAD_TYPE } from '../constants/packet.js';
import type { FrameLogEntry } from '../radio/types.js';
import { matchesPartial } from '../testing/expect.js';
import { describeValue, droppedEverywhere, type FrameLogMark, formatFrameLogEntry } from '../testing/frameLog.js';
import type { DeliveryEvent, OnAirEntry } from '../world/types.js';
import { formatOnAirEntry, nodeLabel } from './transcript.js';

export interface MatcherOutcome {
  pass: boolean;
  message: () => string;
}

/** What a matcher needs from a radio (a `MockRadio` satisfies it). */
export interface FrameLogHolder {
  readonly id: string;
  readonly name: string;
  readonly frames: readonly FrameLogEntry[];
  /**
   * Read for `since: 'mark'` (a `MockRadio`'s `frameLog`); when `marks` is there, a mark passed as `since` must be
   * one of them.
   */
  readonly frameLog?: { readonly lastMark?: FrameLogMark | undefined; readonly marks?: readonly FrameLogMark[] };
}

/** Options of `toHaveReceivedCommand` / `toHavePushed` / `toHaveResponded`. */
export interface LogMatcherOptions {
  /**
   * Which frames to check: `'start'` (default) the whole log; `'mark'` only frames after the radio's latest
   * `radio.frameLog.mark()` (a `TypeError` when there is none); a {@link FrameLogMark} only frames after that mark,
   * which must come from the same radio's `frameLog` (a `TypeError` for another radio's mark).
   */
  since?: 'start' | 'mark' | FrameLogMark;
}

/** What `toHaveSentOnAir` needs: a `World` (every entry) or a node (entries it transmitted). */
export interface OnAirHolder {
  readonly onAir: readonly OnAirEntry[];
}
/** What `toHaveHeard` needs: a `World` (every delivered copy) or a node (the copies it heard). */
export interface DeliveredHolder {
  readonly delivered: readonly DeliveryEvent[];
}
export interface OnAirNode {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly world: unknown;
}

/** Entries listed in a failure message before the rest are summarised. */
const MAX_LISTED = 20;

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && (typeof v === 'object' || typeof v === 'function');
}

function describeReceived(v: unknown): string {
  if (v === null || v === undefined) return String(v);
  if (isObject(v)) {
    const ctor = (v as { constructor?: { name?: string } }).constructor?.name;
    return ctor && ctor !== 'Object' ? `a ${ctor}` : 'an object';
  }
  return `${typeof v} ${String(v)}`;
}

/**
 * A radio from `received`: a `MockRadio`, or anything with a `.radio` that is one (a `ServeHandle`, the
 * Playwright `mockRadio` fixture). Throws a `TypeError` otherwise (matcher misuse is not an assertion failure).
 */
export function asRadio(received: unknown, matcher: string): FrameLogHolder {
  const isRadio = (v: unknown): v is FrameLogHolder => isObject(v) && Array.isArray((v as { frames?: unknown }).frames);
  if (isRadio(received)) return received;
  if (isObject(received) && isRadio(received.radio)) return received.radio;
  throw new TypeError(
    `${matcher}: expected a MockRadio (or an object with a .radio), received ${describeReceived(received)}`,
  );
}

/** The on-air log and the node filter for `toHaveSentOnAir`'s receiver. */
export function asOnAirSource(received: unknown): { onAir: readonly OnAirEntry[]; node?: OnAirNode; label: string } {
  const hasOnAir = (v: unknown): v is OnAirHolder => isObject(v) && Array.isArray((v as { onAir?: unknown }).onAir);
  if (isObject(received) && typeof received.id === 'string' && hasOnAir(received.world)) {
    const node = received as unknown as OnAirNode;
    return { onAir: (received.world as OnAirHolder).onAir, node, label: nodeLabel(node.kind, node.id, node.name) };
  }
  if (hasOnAir(received)) return { onAir: received.onAir, label: 'world' };
  if (isObject(received) && hasOnAir(received.world)) return { onAir: received.world.onAir, label: 'world' };
  throw new TypeError(
    `toHaveSentOnAir: expected a World or a node (radio, companion, repeater, sensor), received ${describeReceived(received)}`,
  );
}

/** The delivery log and the node filter for `toHaveHeard`'s receiver (same receivers as `toHaveSentOnAir`). */
export function asDeliveredSource(received: unknown): {
  delivered: readonly DeliveryEvent[];
  node?: OnAirNode;
  label: string;
} {
  const hasDelivered = (v: unknown): v is DeliveredHolder =>
    isObject(v) && Array.isArray((v as { delivered?: unknown }).delivered);
  if (isObject(received) && typeof received.id === 'string' && hasDelivered(received.world)) {
    const node = received as unknown as OnAirNode;
    return {
      delivered: (received.world as DeliveredHolder).delivered,
      node,
      label: nodeLabel(node.kind, node.id, node.name),
    };
  }
  if (hasDelivered(received)) return { delivered: received.delivered, label: 'world' };
  if (isObject(received) && hasDelivered(received.world)) return { delivered: received.world.delivered, label: 'world' };
  throw new TypeError(
    `toHaveHeard: expected a World or a node (radio, companion, repeater, sensor), received ${describeReceived(received)}`,
  );
}

function radioLabel(r: FrameLogHolder): string {
  return nodeLabel('radio', r.id, r.name);
}

/** `#1 @1000 alice FLOOD ADVERT hops=0 … → hill @1300 snr=9.5 rssi=-72`. */
function formatDelivery(e: DeliveryEvent): string {
  const round = (n: number) => Math.round(n * 100) / 100;
  return `${formatOnAirEntry(e.entry)} → ${e.to} @${e.at} snr=${round(e.snr)} rssi=${round(e.rssi)}`;
}

function checkPayloadType(matcher: string, payloadType: string): void {
  if (payloadType !== 'UNKNOWN' && !Object.hasOwn(PAYLOAD_TYPE, payloadType)) {
    throw new TypeError(
      `${matcher}: unknown payload type "${payloadType}" (expected one of ${Object.keys(PAYLOAD_TYPE).join(', ')}, UNKNOWN)`,
    );
  }
}

function matchingClause(match: unknown): string {
  return match === undefined ? '' : ` matching ${describeValue(match)}`;
}

function listEntries<T>(items: readonly T[], fmt: (e: T) => string): string {
  const shown = items.slice(0, MAX_LISTED).map((e) => `  ${fmt(e)}`);
  if (items.length > MAX_LISTED) shown.push(`  … and ${items.length - MAX_LISTED} more`);
  return shown.join('\n');
}

/** `DEVICE_QUERY ×1, APP_START ×1, GET_CHANNEL ×40` (first-seen order). */
function countTypes(types: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const t of types) counts.set(t, (counts.get(t) ?? 0) + 1);
  return counts.size === 0 ? 'none' : [...counts].map(([t, n]) => `${t} ×${n}`).join(', ');
}

/** `\nDropped by fault: SEND_TXT_MSG ×1` for the dropped entries of `type`, or '' when there are none. */
function droppedNote(dropped: readonly FrameLogEntry[], type: string): string {
  const named = dropped.filter((e) => e.type === type);
  return named.length === 0 ? '' : `\nDropped by fault: ${countTypes(named.map((e) => e.type))}`;
}

/** The part of a radio's frame log a matcher checks, per {@link LogMatcherOptions.since}. */
interface LogWindow {
  entries: readonly FrameLogEntry[];
  /** ` after mark "handshake done"`, or '' for the whole log. */
  clause: string;
  /** Entries before the window (not checked). */
  before: readonly FrameLogEntry[];
}

function isMark(v: unknown): v is FrameLogMark {
  return isObject(v) && typeof v.seq === 'number' && typeof v.at === 'number';
}

function logWindow(radio: FrameLogHolder, opts: LogMatcherOptions | undefined, matcher: string): LogWindow {
  const since = opts?.since ?? 'start';
  if (since === 'start') return { entries: radio.frames, clause: '', before: [] };
  let mark: FrameLogMark | undefined;
  if (since === 'mark') {
    mark = radio.frameLog?.lastMark;
    if (mark === undefined) {
      throw new TypeError(
        `${matcher}: since: 'mark' but ${radioLabel(radio)} has no mark; call radio.frameLog.mark() first`,
      );
    }
  } else if (isMark(since)) {
    const marks = radio.frameLog?.marks;
    if (Array.isArray(marks) && !marks.includes(since)) {
      throw new TypeError(
        `${matcher}: since is a mark from another radio's frameLog (${radioLabel(radio)} did not set it); pass a mark from this radio's frameLog.mark()`,
      );
    }
    mark = since;
  } else {
    throw new TypeError(
      `${matcher}: unknown since ${describeValue(since)} (expected 'start', 'mark' or a mark from radio.frameLog.mark())`,
    );
  }
  const at = mark.seq;
  const clause = mark.label === undefined ? ` after the mark at #${at}` : ` after mark ${JSON.stringify(mark.label)}`;
  return {
    entries: radio.frames.filter((e) => e.seq > at),
    clause,
    before: radio.frames.filter((e) => e.seq <= at),
  };
}

/**
 * Throws when `match` is a plain object whose `since` is a matcher window (`'start'`, `'mark'` or a mark) and no
 * options were given: the options were passed as the second argument, where they would be read as a partial (and
 * `.not` would pass silently). No frame field takes those values (GET_CONTACTS `since` is a number).
 */
function rejectOptionsAsMatch(match: unknown, opts: LogMatcherOptions | undefined, matcher: string): void {
  if (opts !== undefined || match === null || typeof match !== 'object' || Array.isArray(match)) return;
  const since = (match as { since?: unknown }).since;
  if (since === 'start' || since === 'mark' || isMark(since)) {
    throw new TypeError(
      `${matcher}: { since } looks like options; pass them as the third argument: (type, undefined, { since: ${since === 'start' || since === 'mark' ? `'${since}'` : 'mark'} })`,
    );
  }
}

function safeMatch(value: unknown, match: unknown): boolean {
  return match === undefined || matchesPartial(value, match);
}

interface LogCheck<T> {
  /** Entries of the asked-for type. */
  candidates: readonly T[];
  match: unknown;
  value(e: T): unknown;
  format(e: T): string;
  /** `expected <subject> to <verb>` */
  subject: string;
  verb: string;
  /** Plural noun for the candidate entries, e.g. `SEND_TXT_MSG commands`. */
  noun: string;
  /** What else was seen when there is no candidate at all. */
  others(): string;
  /** ` after mark "…"` when only part of the log is checked. */
  window?: string;
  /** How many entries of the asked-for type came before the window (not checked). */
  skipped?: number;
  isNot: boolean;
}

function check<T>(c: LogCheck<T>): MatcherOutcome {
  const hits = c.candidates.filter((e) => safeMatch(c.value(e), c.match));
  const pass = hits.length > 0;
  const head = `expected ${c.subject} ${c.isNot ? 'not ' : ''}to ${c.verb}${matchingClause(c.match)}${c.window ?? ''}`;
  const skipped = c.skipped ? `\n(${c.skipped} earlier ${c.noun} before the mark not checked)` : '';
  return {
    pass,
    message: () => {
      if (pass) {
        // Only shown for `.not`.
        return `${head}, but ${hits.length} did:\n${listEntries(hits, c.format)}`;
      }
      if (c.candidates.length === 0) return `${head}, but there were no ${c.noun}.\n${c.others()}${skipped}`;
      return `${head}, but none of the ${c.candidates.length} ${c.noun} matched:\n${listEntries(c.candidates, c.format)}${skipped}`;
    },
  };
}

const isCommand = (e: FrameLogEntry) => e.dir === 'in' && e.kind === 'command' && e.frame !== undefined;
const isPush = (e: FrameLogEntry) => e.dir === 'out' && e.kind === 'push' && e.frame !== undefined;
const isResponse = (e: FrameLogEntry) => e.dir === 'out' && e.kind === 'response' && e.frame !== undefined;

/**
 * `expect(radio).toHaveReceivedCommand(name, match?, opts?)`: some logged inbound command of that (alias-resolved)
 * name, in the part of the log `opts.since` selects. A command a transport fault dropped (`dropNextIn`) never
 * reached the radio and does not count.
 */
export function toHaveReceivedCommand(
  received: unknown,
  name: string,
  match: unknown,
  isNot = false,
  opts?: LogMatcherOptions,
): MatcherOutcome {
  const radio = asRadio(received, 'toHaveReceivedCommand');
  const type = canonicalCmdName(name);
  if (type === undefined) {
    throw new TypeError(
      `toHaveReceivedCommand: unknown command name "${name}" (expected one of ${Object.keys(CMD).join(', ')})`,
    );
  }
  rejectOptionsAsMatch(match, opts, 'toHaveReceivedCommand');
  const win = logWindow(radio, opts, 'toHaveReceivedCommand');
  const logged = win.entries.filter(isCommand);
  const commands = logged.filter((e) => !droppedEverywhere(e));
  const named = type === name ? type : `${name} (${type})`;
  return check({
    candidates: commands.filter((e) => e.type === type),
    match,
    value: (e) => e.frame,
    format: formatFrameLogEntry,
    subject: radioLabel(radio),
    verb: `have received command ${named}`,
    noun: `${type} commands`,
    others: () =>
      `Commands received${win.clause}: ${countTypes(commands.map((e) => e.type))}${droppedNote(logged.filter(droppedEverywhere), type)}`,
    window: win.clause,
    skipped: win.before.filter((e) => isCommand(e) && e.type === type).length,
    isNot,
  });
}

/**
 * `expect(radio).toHavePushed(name, match?, opts?)`: some logged push frame (code ≥ 0x80) of that name, in the part
 * of the log `opts.since` selects. A push that transport faults dropped (or a disconnect discarded) on every
 * connection it was written to does not count.
 */
export function toHavePushed(
  received: unknown,
  name: string,
  match: unknown,
  isNot = false,
  opts?: LogMatcherOptions,
): MatcherOutcome {
  const radio = asRadio(received, 'toHavePushed');
  if (!Object.hasOwn(PUSH, name)) {
    throw new TypeError(`toHavePushed: "${name}" is not a push (expected one of ${Object.keys(PUSH).join(', ')})`);
  }
  rejectOptionsAsMatch(match, opts, 'toHavePushed');
  const win = logWindow(radio, opts, 'toHavePushed');
  const logged = win.entries.filter(isPush);
  const pushes = logged.filter((e) => !droppedEverywhere(e));
  return check({
    candidates: pushes.filter((e) => e.type === name),
    match,
    value: (e) => e.frame,
    format: formatFrameLogEntry,
    subject: radioLabel(radio),
    verb: `have pushed ${name}`,
    noun: `${name} pushes`,
    others: () =>
      `Pushes sent${win.clause}: ${countTypes(pushes.map((e) => e.type))}${droppedNote(logged.filter(droppedEverywhere), name)}`,
    window: win.clause,
    skipped: win.before.filter((e) => isPush(e) && e.type === name).length,
    isNot,
  });
}

/**
 * `expect(radio).toHaveResponded(name, match?, opts?)`: some logged response frame (code < 0x80) of that name, in the
 * part of the log `opts.since` selects. Like a push, a response that transport faults dropped (`dropNext`,
 * `faults.replyTo`) on every connection it was written to does not count.
 */
export function toHaveResponded(
  received: unknown,
  name: string,
  match: unknown,
  isNot = false,
  opts?: LogMatcherOptions,
): MatcherOutcome {
  const radio = asRadio(received, 'toHaveResponded');
  if (!Object.hasOwn(RESP, name)) {
    throw new TypeError(`toHaveResponded: "${name}" is not a response (expected one of ${Object.keys(RESP).join(', ')})`);
  }
  rejectOptionsAsMatch(match, opts, 'toHaveResponded');
  const win = logWindow(radio, opts, 'toHaveResponded');
  const logged = win.entries.filter(isResponse);
  const responses = logged.filter((e) => !droppedEverywhere(e));
  return check({
    candidates: responses.filter((e) => e.type === name),
    match,
    value: (e) => e.frame,
    format: formatFrameLogEntry,
    subject: radioLabel(radio),
    verb: `have responded ${name}`,
    noun: `${name} responses`,
    others: () =>
      `Responses sent${win.clause}: ${countTypes(responses.map((e) => e.type))}${droppedNote(logged.filter(droppedEverywhere), name)}`,
    window: win.clause,
    skipped: win.before.filter((e) => isResponse(e) && e.type === name).length,
    isNot,
  });
}

/**
 * `expect(worldOrNode).toHaveSentOnAir(payloadType, match?)`: some `world.onAir` entry (transmitted by that node
 * when a node is given) whose `payloadType` is the PAYLOAD_TYPE key name and that matches `match` (an `OnAirEntry`
 * partial or predicate).
 */
export function toHaveSentOnAir(received: unknown, payloadType: string, match: unknown, isNot = false): MatcherOutcome {
  const src = asOnAirSource(received);
  checkPayloadType('toHaveSentOnAir', payloadType);
  const node = src.node;
  const sent = node ? src.onAir.filter((e) => e.from === node.id) : src.onAir;
  return check({
    candidates: sent.filter((e) => e.payloadType === payloadType),
    match,
    value: (e) => e,
    format: formatOnAirEntry,
    subject: src.label,
    verb: `have sent ${payloadType} on air`,
    noun: `${payloadType} transmissions${node ? ` from ${node.id}` : ''}`,
    others: () => `On air${node ? ` from ${node.id}` : ''}: ${countTypes(sent.map((e) => e.payloadType))}`,
    isNot,
  });
}

/**
 * `expect(worldOrNode).toHaveHeard(payloadType, match?)`: some `world.delivered` copy (delivered to that node when a
 * node is given) whose entry's `payloadType` is the PAYLOAD_TYPE key name and that matches `match`. A partial is
 * matched against the copy's `OnAirEntry` (as in `toHaveSentOnAir`); a predicate gets the whole `DeliveryEvent`, so
 * it can check `snr`, `rssi` and the delivery `at` too.
 */
export function toHaveHeard(received: unknown, payloadType: string, match: unknown, isNot = false): MatcherOutcome {
  const src = asDeliveredSource(received);
  checkPayloadType('toHaveHeard', payloadType);
  const node = src.node;
  const heard = node ? src.delivered.filter((e) => e.to === node.id) : src.delivered;
  const to = node ? ` to ${node.id}` : '';
  return check({
    candidates: heard.filter((e) => e.entry.payloadType === payloadType),
    match,
    value: (e) => (typeof match === 'function' ? e : e.entry),
    format: formatDelivery,
    subject: src.label,
    verb: `have heard ${payloadType}`,
    noun: `${payloadType} copies delivered${to}`,
    others: () => `Delivered${to}: ${countTypes(heard.map((e) => e.entry.payloadType))}`,
    isNot,
  });
}
