/**
 * Runner-agnostic bodies of the `/vitest` matchers (DESIGN §12a, docs/M3-CONTRACTS.md §7.4):
 * `toHaveReceivedCommand`, `toHavePushed`, `toHaveSentOnAir`. Each is a synchronous check over what was already
 * logged (`radio.frames`, `world.onAir`) and returns `{ pass, message }` in the shape Jest / Vitest custom matchers
 * use; `message()` is worded for the direction that failed (`isNot`). No test-runner import here.
 */
import { CMD, canonicalCmdName, PUSH } from '../constants/companion.js';
import { PAYLOAD_TYPE } from '../constants/packet.js';
import type { FrameLogEntry } from '../radio/types.js';
import { matchesPartial } from '../testing/expect.js';
import { describeValue, droppedEverywhere, formatFrameLogEntry } from '../testing/frameLog.js';
import type { OnAirEntry } from '../world/types.js';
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
}

/** What `toHaveSentOnAir` needs: a `World` (every entry) or a node (entries it transmitted). */
export interface OnAirHolder {
  readonly onAir: readonly OnAirEntry[];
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

function radioLabel(r: FrameLogHolder): string {
  return nodeLabel('radio', r.id, r.name);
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
  isNot: boolean;
}

function check<T>(c: LogCheck<T>): MatcherOutcome {
  const hits = c.candidates.filter((e) => safeMatch(c.value(e), c.match));
  const pass = hits.length > 0;
  const head = `expected ${c.subject} ${c.isNot ? 'not ' : ''}to ${c.verb}${matchingClause(c.match)}`;
  return {
    pass,
    message: () => {
      if (pass) {
        // Only shown for `.not`.
        return `${head}, but ${hits.length} did:\n${listEntries(hits, c.format)}`;
      }
      if (c.candidates.length === 0) return `${head}, but there were no ${c.noun}.\n${c.others()}`;
      return `${head}, but none of the ${c.candidates.length} ${c.noun} matched:\n${listEntries(c.candidates, c.format)}`;
    },
  };
}

/**
 * `expect(radio).toHaveReceivedCommand(name, match?)`: some logged inbound command of that (alias-resolved) name.
 * A command a transport fault dropped (`dropNextIn`) never reached the radio and does not count.
 */
export function toHaveReceivedCommand(received: unknown, name: string, match: unknown, isNot = false): MatcherOutcome {
  const radio = asRadio(received, 'toHaveReceivedCommand');
  const type = canonicalCmdName(name);
  if (type === undefined) {
    throw new TypeError(
      `toHaveReceivedCommand: unknown command name "${name}" (expected one of ${Object.keys(CMD).join(', ')})`,
    );
  }
  const logged = radio.frames.filter((e) => e.dir === 'in' && e.kind === 'command' && e.frame !== undefined);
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
      `Commands received: ${countTypes(commands.map((e) => e.type))}${droppedNote(logged.filter(droppedEverywhere), type)}`,
    isNot,
  });
}

/**
 * `expect(radio).toHavePushed(name, match?)`: some logged push frame (code ≥ 0x80) of that name. A push that
 * transport faults dropped (or a disconnect discarded) on every connection it was written to does not count.
 */
export function toHavePushed(received: unknown, name: string, match: unknown, isNot = false): MatcherOutcome {
  const radio = asRadio(received, 'toHavePushed');
  if (!Object.hasOwn(PUSH, name)) {
    throw new TypeError(`toHavePushed: "${name}" is not a push (expected one of ${Object.keys(PUSH).join(', ')})`);
  }
  const logged = radio.frames.filter((e) => e.dir === 'out' && e.kind === 'push' && e.frame !== undefined);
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
      `Pushes sent: ${countTypes(pushes.map((e) => e.type))}${droppedNote(logged.filter(droppedEverywhere), name)}`,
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
  if (payloadType !== 'UNKNOWN' && !Object.hasOwn(PAYLOAD_TYPE, payloadType)) {
    throw new TypeError(
      `toHaveSentOnAir: unknown payload type "${payloadType}" (expected one of ${Object.keys(PAYLOAD_TYPE).join(', ')}, UNKNOWN)`,
    );
  }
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
