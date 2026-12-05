/**
 * src/testing/frameRuns.ts: which consecutive frames collapse into one transcript line, and how the line reads.
 */
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import type { Command, Frame } from '../../src/codec/index.js';
import type { FrameLogEntry } from '../../src/radio/types.js';
import { FrameLog } from '../../src/testing/frameLog.js';
import { collapseFrames, type FrameItem, type FrameRun, formatFrameRun } from '../../src/testing/frameRuns.js';

const ZERO = new Uint8Array(16);
const SECRET = Uint8Array.from({ length: 16 }, (_, i) => i + 1);

function setup() {
  const clock = new VirtualClock({ startTime: 0 });
  const log = new FrameLog(clock);
  const cmd = (frame: Command, conn = 'c-1') =>
    log.append({ dir: 'in', kind: 'command', type: frame.type, frame, bytes: new Uint8Array(1), conns: [conn] });
  const out = (frame: Frame, kind: FrameLogEntry['kind'] = 'response', conn = 'c-1') =>
    log.append({ dir: 'out', kind, type: frame.type, frame, bytes: new Uint8Array(1), conns: [conn] });
  /** A client sweeping channel slots `from..to-1`; `named` slots have a name and secret. */
  const sweep = async (from: number, to: number, named: Record<number, string> = {}) => {
    for (let i = from; i < to; i++) {
      cmd({ type: 'GET_CHANNEL', channelIdx: i });
      const name = named[i];
      out({ type: 'CHANNEL_INFO', channelIdx: i, name: name ?? '', secret: name === undefined ? ZERO : SECRET });
      await clock.advance(50);
    }
  };
  return { clock, log, cmd, out, sweep };
}

/** `entry #n` / `run #a–#b ×k` per item, for compact assertions. */
function shape(items: readonly FrameItem[]): string[] {
  return items.map((it) =>
    'entry' in it
      ? `entry #${it.entry.seq}`
      : `run #${it.run.entries[0]?.seq}–#${it.run.entries.at(-1)?.seq} ×${it.run.count}`,
  );
}

function runLine(items: readonly FrameItem[], index = 0): string {
  const run = items.flatMap((it): FrameRun[] => ('run' in it ? [it.run] : []))[index];
  if (!run) throw new Error(`no run #${index} in ${shape(items).join(', ')}`);
  return formatFrameRun(run);
}

describe('collapseFrames', () => {
  it('a 40-slot GET_CHANNEL sweep of empty slots is one line', async () => {
    const { log, sweep } = setup();
    await sweep(0, 40);
    const items = collapseFrames(log.entries);
    expect(shape(items)).toEqual(['run #1–#80 ×40']);
    expect(runLine(items)).toBe(
      `#1–#80 @0–1950 [c-1] GET_CHANNEL → CHANNEL_INFO ×40 (channelIdx 0–39, name "", secret 0x${'00'.repeat(16)})`,
    );
  });

  it('non-empty slots break the run and stay in full; the empty stretches collapse', async () => {
    const { log, sweep } = setup();
    await sweep(0, 40, { 0: 'Public', 7: '#ops' });
    const items = collapseFrames(log.entries);
    expect(shape(items)).toEqual(['entry #1', 'entry #2', 'run #3–#14 ×6', 'entry #15', 'entry #16', 'run #17–#80 ×32']);
    expect(runLine(items, 0)).toContain('GET_CHANNEL → CHANNEL_INFO ×6 (channelIdx 1–6, name "", secret 0x0000');
    expect(runLine(items, 1)).toContain('×32 (channelIdx 8–39, name "",');
  });

  it('a faults.replyTo-faulted response never groups, so its fault marker stays visible', async () => {
    const { log, cmd } = setup();
    for (let i = 0; i < 10; i++) {
      cmd({ type: 'GET_CHANNEL', channelIdx: i });
      const frame: Frame = { type: 'CHANNEL_INFO', channelIdx: i, name: '', secret: ZERO };
      log.append({
        dir: 'out',
        kind: 'response',
        type: frame.type,
        frame,
        bytes: new Uint8Array(1),
        conns: ['c-1'],
        ...(i === 5 ? { fault: { drop: true as const } } : {}),
      });
    }
    const items = collapseFrames(log.entries);
    expect(shape(items)).toEqual(['run #1–#10 ×5', 'entry #11', 'entry #12', 'run #13–#20 ×4']);
  });

  it('a frame a fault dropped (`dropped`) never groups either', async () => {
    const { log, cmd } = setup();
    for (let i = 0; i < 10; i++) {
      cmd({ type: 'GET_CHANNEL', channelIdx: i });
      const frame: Frame = { type: 'CHANNEL_INFO', channelIdx: i, name: '', secret: ZERO };
      log.append({
        dir: 'out',
        kind: 'response',
        type: frame.type,
        frame,
        bytes: new Uint8Array(1),
        conns: ['c-1'],
        ...(i === 5 ? { dropped: ['c-1'] } : {}),
      });
    }
    const items = collapseFrames(log.entries);
    expect(shape(items)).toEqual(['run #1–#10 ×5', 'entry #11', 'entry #12', 'run #13–#20 ×4']);
  });

  it('a short stretch between non-empty slots stays as single lines', async () => {
    const { log, sweep } = setup();
    await sweep(0, 6, { 0: 'A', 3: 'B' }); // slots 1–2 empty (2 < 3), 4–5 empty
    expect(shape(collapseFrames(log.entries))).toEqual(Array.from({ length: 12 }, (_, i) => `entry #${i + 1}`));
  });

  it('a run whose units all differ collapses as a whole and lists the varying values', async () => {
    const { log, cmd, out } = setup();
    cmd({ type: 'GET_CONTACTS' });
    out({ type: 'CONTACTS_START', totalCount: 5 });
    for (const name of ['Alice', 'Bob', 'Carol', 'Dave', 'Erin']) {
      out({
        type: 'CONTACT',
        publicKey: new Uint8Array(32).fill(name.charCodeAt(0)),
        advType: 1,
        flags: 0,
        outPathLen: 255,
        outPath: new Uint8Array(0),
        name,
        lastAdvertTimestamp: 100,
        lat: 0,
        lon: 0,
        lastmod: 100,
      });
    }
    out({ type: 'END_OF_CONTACTS', mostRecentLastmod: 100 });
    const items = collapseFrames(log.entries);
    expect(shape(items)).toEqual(['entry #1', 'entry #2', 'run #3–#7 ×5', 'entry #8']);
    const line = runLine(items);
    expect(line).toMatch(/^#3–#7 @0 \[c-1\] CONTACT ×5 \(publicKey 0x4141/);
    expect(line).toContain('name "Alice" | "Bob" | "Carol" | … (5 distinct)');
    expect(line).toContain('advType 1, flags 0, outPathLen 255, outPath 0x,');
  });

  it('needs three repeats', async () => {
    const { log, sweep } = setup();
    await sweep(0, 2);
    expect(shape(collapseFrames(log.entries))).toEqual(['entry #1', 'entry #2', 'entry #3', 'entry #4']);
    expect(shape(collapseFrames(log.entries, 2))).toEqual(['run #1–#4 ×2']);
  });

  it('identical single frames collapse with no summary when they carry no fields', () => {
    const { log, out } = setup();
    for (let i = 0; i < 4; i++) out({ type: 'MSG_WAITING' }, 'push');
    const items = collapseFrames(log.entries);
    expect(shape(items)).toEqual(['run #1–#4 ×4']);
    expect(runLine(items)).toBe('#1–#4 @0 [c-1] MSG_WAITING ×4');
  });

  it('a unit with a command starts with it (a stray response before the run stays single)', async () => {
    const { log, out, sweep } = setup();
    out({ type: 'CHANNEL_INFO', channelIdx: 9, name: '', secret: ZERO });
    await sweep(0, 4);
    expect(shape(collapseFrames(log.entries))).toEqual(['entry #1', 'run #2–#9 ×4']);
  });

  it('frames on different connections or that did not decode never group', async () => {
    const { log, cmd, out } = setup();
    for (let i = 0; i < 3; i++) cmd({ type: 'GET_DEVICE_TIME' }, i % 2 === 0 ? 'c-1' : 'c-2');
    for (let i = 0; i < 3; i++) {
      log.append({
        dir: 'in',
        kind: 'command',
        type: 'UNKNOWN',
        frame: undefined,
        bytes: Uint8Array.of(0xfe),
        conns: ['c-1'],
      });
    }
    for (let i = 0; i < 3; i++) out({ type: 'OK' }, 'response', 'c-1');
    expect(shape(collapseFrames(log.entries))).toEqual([
      'entry #1',
      'entry #2',
      'entry #3',
      'entry #4',
      'entry #5',
      'entry #6',
      'run #7–#9 ×3',
    ]);
  });

  it('prefers the unit that covers the most frames, the shortest on a tie', () => {
    const { log, cmd, out } = setup();
    for (let i = 0; i < 4; i++) out({ type: 'OK' }); // [OK] ×4, not [OK, OK] ×2
    for (let i = 0; i < 3; i++) {
      cmd({ type: 'SYNC_NEXT_MESSAGE' });
      out({ type: 'NO_MORE_MESSAGES' });
      out({ type: 'MSG_WAITING' }, 'push');
    }
    const items = collapseFrames(log.entries);
    expect(shape(items)).toEqual(['run #1–#4 ×4', 'run #5–#13 ×3']);
    expect(runLine(items, 1)).toBe('#5–#13 @0 [c-1] SYNC_NEXT_MESSAGE → NO_MORE_MESSAGES → MSG_WAITING ×3');
  });

  it('a field that reads differently at two unit positions is prefixed with its frame type', async () => {
    const { log, cmd, out, clock } = setup();
    for (let i = 0; i < 3; i++) {
      cmd({ type: 'GET_CHANNEL', channelIdx: 5 });
      out({ type: 'CHANNEL_INFO', channelIdx: 10 + i, name: '', secret: ZERO });
      await clock.advance(0);
    }
    expect(runLine(collapseFrames(log.entries))).toContain(
      '(GET_CHANNEL.channelIdx 5, CHANNEL_INFO.channelIdx 10–12, name ""',
    );
  });
});
