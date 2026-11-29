/**
 * Readable failure transcripts (DESIGN §12a): the decoded companion frame log of every radio in a world, the
 * on-air log and the warnings, as plain text. Used by the Vitest `onTestFailed` hook; runner-agnostic (no test
 * runner import), so other adapters and plain scripts can print one too.
 */
import type { MockRadio } from '../radio/radio.js';
import { formatFrameLogEntry } from '../testing/frameLog.js';
import type { OnAirEntry, WarningEvent } from '../world/types.js';
import type { World } from '../world/world.js';

export interface TranscriptOptions {
  /** Keep at most this many of the newest entries per section (older ones are summarised). Default 200. */
  limit?: number;
}

/** Default per-section entry limit of {@link formatTranscript}. */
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

function section<T>(title: string, items: readonly T[], fmt: (item: T) => string, limit: number): string[] {
  const lines = [`--- ${title} (${items.length}) ---`];
  if (items.length === 0) {
    lines.push('(none)');
    return lines;
  }
  const keep = Math.max(0, limit);
  const skipped = items.length - Math.min(items.length, keep);
  if (skipped > 0) lines.push(`… ${skipped} earlier entr${skipped === 1 ? 'y' : 'ies'} omitted`);
  for (const item of items.slice(skipped)) lines.push(fmt(item));
  return lines;
}

/** The radios of a world, in creation order. */
export function radiosOf(world: Pick<World, 'nodes'>): MockRadio[] {
  return world.nodes.filter((n) => n.kind === 'radio') as unknown as MockRadio[];
}

/**
 * The whole story of a world as text: a header (seed, profile, clock time), then per radio its decoded frame log
 * (`formatFrameLogEntry`), the on-air log (`formatOnAirEntry`) and the warnings.
 */
export function formatTranscript(world: World, opts: TranscriptOptions = {}): string {
  const limit = opts.limit ?? DEFAULT_TRANSCRIPT_LIMIT;
  const lines = [
    `meshcore-mock-radio transcript: seed ${world.seed}, profile ${world.profile.id}, clock ${world.clock.kind} @${world.clock.now()}`,
  ];
  const radios = radiosOf(world);
  if (radios.length === 0) lines.push('--- no radio ---');
  for (const radio of radios) {
    lines.push(
      ...section(`${nodeLabel('radio', radio.id, radio.name)} frames`, radio.frames, (e) => formatFrameLogEntry(e), limit),
    );
  }
  lines.push(...section('on air', world.onAir, formatOnAirEntry, limit));
  lines.push(...section('warnings', world.warnings, formatWarning, limit));
  return lines.join('\n');
}
