/**
 * src/testing: FrameLog, matchesPartial and the claim/timeout rules of Expectations (docs/M2-CONTRACTS.md §3.9).
 */
import { describe, expect, expectTypeOf, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import type { Command, CommandOf, Frame, FrameOf } from '../../src/codec/index.js';
import type { FrameLogEntry, LoggedFrame } from '../../src/radio/types.js';
import {
  describeValue,
  ExpectationError,
  Expectations,
  FrameLog,
  formatFrameLogEntry,
  matchesPartial,
  resolveCommandName,
} from '../../src/testing/index.js';

function setup() {
  const clock = new VirtualClock();
  const log = new FrameLog(clock);
  const ex = new Expectations(log, clock);
  const cmd = (frame: Command) =>
    log.append({ dir: 'in', kind: 'command', type: frame.type, frame, bytes: new Uint8Array(1), conns: ['c-1'] });
  const out = (frame: Frame, kind: FrameLogEntry['kind'] = 'push') =>
    log.append({ dir: 'out', kind, type: frame.type, frame, bytes: new Uint8Array(1), conns: ['c-1'] });
  return { clock, log, ex, cmd, out };
}

describe('matchesPartial', () => {
  it('follows the DeepPartial rules', () => {
    const v = { a: 1, b: { c: 'x', d: Uint8Array.of(1, 2) }, e: [1, { f: 2 }], g: Number.NaN };
    expect(matchesPartial(v, {})).toBe(true);
    expect(matchesPartial(v, { a: 1, b: { d: Uint8Array.of(1, 2) } })).toBe(true);
    expect(matchesPartial(v, { b: { d: Uint8Array.of(1) } })).toBe(false);
    expect(matchesPartial(v, { e: [1, { f: 2 }] })).toBe(true);
    expect(matchesPartial(v, { e: [1] })).toBe(false); // arrays need equal length
    expect(matchesPartial(v, { g: Number.NaN })).toBe(true); // Object.is
    expect(matchesPartial(v, { a: '1' })).toBe(false);
    expect(matchesPartial(v, { missing: undefined })).toBe(true);
    expect(matchesPartial(v, { b: (b: { c: string }) => b.c === 'x' })).toBe(true);
    expect(matchesPartial(v, (x: typeof v) => x.a === 2)).toBe(false);
    expect(matchesPartial(null, { a: 1 })).toBe(false);
    expect(matchesPartial(Uint8Array.of(1), [1])).toBe(false);
  });

  it('honours Vitest asymmetric matchers at any depth (issue #59)', () => {
    const v = { command: 'a7|get tz.offset', n: 3, list: ['x', 'y'], sub: { a: 1, b: 2 } };
    expect(matchesPartial(v, { command: expect.stringMatching(/^..\|get tz\.offset$/) })).toBe(true);
    expect(matchesPartial(v, { command: expect.stringMatching(/^..\|get name$/) })).toBe(false);
    expect(matchesPartial(v, { n: expect.any(Number), sub: expect.objectContaining({ a: 1 }) })).toBe(true);
    expect(matchesPartial(v, { list: [expect.any(String), 'y'] })).toBe(true);
    expect(matchesPartial(v, { list: expect.arrayContaining(['z']) })).toBe(false);
    expect(matchesPartial(v, expect.objectContaining({ n: 3 }))).toBe(true);
    expect(matchesPartial(v, { command: expect.not.stringContaining('get') })).toBe(false);
    // Anything with asymmetricMatch counts (no runner import).
    expect(matchesPartial(4, { asymmetricMatch: (x: unknown) => x === 4 })).toBe(true);
  });
});

describe('FrameLog', () => {
  it('assigns seq/at, emits frame, filters and formats', async () => {
    const { clock, log, cmd, out } = setup();
    const seen: number[] = [];
    log.on('frame', (e) => seen.push(e.seq));
    cmd({ type: 'GET_DEVICE_TIME' });
    await clock.advance(5);
    out({ type: 'CURR_TIME', epochSecs: 1 }, 'response');
    expect(seen).toEqual([1, 2]);
    expect(log.lastSeq).toBe(2);
    expect(log.entries[1]?.at - (log.entries[0]?.at ?? 0)).toBe(5);
    expect(log.ofType('CURR_TIME', 'out')).toHaveLength(1);
    expect(log.ofType('CURR_TIME', 'in')).toHaveLength(0);
    expect(formatFrameLogEntry(log.entries[1] as FrameLogEntry)).toMatch(
      /^#2 @\d+ out \[c-1\] response CURR_TIME \{"type":"CURR_TIME","epochSecs":1\}$/,
    );
    expect(log.format().split('\n')).toHaveLength(2);
    expect(describeValue({ k: Uint8Array.of(0xab, 1) })).toBe('{"k":"0xab01"}');
  });

  it('ofType types frame by name, resolves command aliases and skips undecoded entries', () => {
    const { log, cmd, out } = setup();
    cmd({ type: 'GET_DEVICE_TIME' });
    out({ type: 'CURR_TIME', epochSecs: 1 }, 'response');
    cmd({ type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 2, timestamp: 5, text: 'hi' });
    // Pre-encoded bytes with a known code that did not decode (what `writeFrame` logs for a malformed raw reply).
    log.append({ dir: 'out', kind: 'response', type: 'CURR_TIME', frame: undefined, bytes: Uint8Array.of(9), conns: [] });
    log.append({ dir: 'in', kind: 'command', type: 'UNKNOWN', frame: undefined, bytes: Uint8Array.of(0xfe), conns: [] });

    const times = log.ofType('CURR_TIME');
    expectTypeOf(times).toEqualTypeOf<LoggedFrame<FrameOf<'CURR_TIME'>>[]>();
    expect(times.map((e) => e.frame.epochSecs)).toEqual([1]);
    expect(log.ofType('CURR_TIME', 'out')).toEqual(times);

    const posts = log.ofType('SEND_CHAN_TXT_MSG', 'in'); // meshcore-ts alias
    expectTypeOf(posts).toEqualTypeOf<LoggedFrame<CommandOf<'SEND_CHANNEL_TXT_MSG'>>[]>();
    expect(posts.map((e) => e.frame.channelIdx)).toEqual([2]);
    expect(log.ofType('SEND_CHANNEL_TXT_MSG')).toEqual(posts);
    expect(log.ofType('SEND_CHAN_TXT_MSG', 'out')).toEqual([]);

    expectTypeOf(log.ofType('CURR_TIME', 'in')).toEqualTypeOf<FrameLogEntry[]>();
    const name: string = 'CURR_TIME';
    expectTypeOf(log.ofType(name)).toEqualTypeOf<FrameLogEntry[]>();
    expect(log.ofType(name)).toEqual(times);
    expect(log.ofType('UNKNOWN').map((e) => e.seq)).toEqual([5]);
    expect(log.ofType('NOT_A_TYPE')).toEqual([]);
  });

  it('describeValue prints a Buffer as hex too (not its toJSON form)', () => {
    expect(describeValue({ k: Buffer.from([0xab, 1]) })).toBe('{"k":"0xab01"}');
    expect(describeValue(Buffer.from([7]))).toBe('"0x07"');
  });

  it('describeValue names predicates and asymmetric matchers', () => {
    expect(describeValue({ command: (c: string) => c.length > 0 })).toBe('{"command":"[Function command]"}');
    expect(describeValue({ command: expect.stringMatching(/^..\|get/) })).toBe(
      '{"command":"[StringMatching /^..\\\\|get/]"}',
    );
    expect(describeValue({ n: expect.any(Number) })).toBe('{"n":"[Any<Number>]"}');
    expect(describeValue(expect.objectContaining({ a: Uint8Array.of(1) }))).toBe(
      '"[ObjectContaining {\\"a\\":\\"0x01\\"}]"',
    );
    expect(describeValue({ m: { asymmetricMatch: () => true } })).toBe('{"m":"[AsymmetricMatcher]"}');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(describeValue({ m: expect.objectContaining(circular) })).toBe('{"m":"[ObjectContaining]"}');
  });

  it('mark() records a since-marker after the newest frame', async () => {
    const { clock, log, cmd } = setup();
    expect(log.lastMark).toBeUndefined();
    const first = log.mark();
    expect(first).toEqual({ seq: 0, at: clock.now() });
    cmd({ type: 'GET_DEVICE_TIME' });
    cmd({ type: 'GET_DEVICE_TIME' });
    await clock.advance(7);
    const second = log.mark('after setup');
    expect(second).toEqual({ seq: 2, at: first.at + 7, label: 'after setup' });
    expect(log.marks).toEqual([first, second]);
    expect(log.lastMark).toBe(second);
    cmd({ type: 'GET_DEVICE_TIME' });
    expect(log.entries.filter((e) => e.seq > second.seq).map((e) => e.seq)).toEqual([3]);
    expect(log.entries).toHaveLength(3); // marks are not entries
  });

  it('since(mark?) returns the entries after a mark, the latest one by default', () => {
    const { log, cmd, out } = setup();
    expect(() => log.since()).toThrowError('frameLog.since(): no mark given and none set; call frameLog.mark() first');
    const empty = log.mark('empty');
    cmd({ type: 'GET_DEVICE_TIME' });
    const first = log.mark('first');
    cmd({ type: 'APP_START', appName: 'x' });
    out({ type: 'CURR_TIME', epochSecs: 1 }, 'response');
    expect(log.since().map((e) => e.type)).toEqual(['APP_START', 'CURR_TIME']);
    expect(log.since(first).map((e) => e.seq)).toEqual([2, 3]);
    expect(log.since(empty).map((e) => e.seq)).toEqual([1, 2, 3]);
    log.mark('last');
    expect(log.since()).toEqual([]);
    expect(log.since(first)).toHaveLength(2);
  });
});

describe('Expectations', () => {
  it('waitForPush only matches push entries; a response of the same type never resolves it', async () => {
    const { ex, out } = setup();
    out({ type: 'CURR_TIME', epochSecs: 1 }, 'response');
    const p = ex.waitForPush('CURR_TIME', undefined, { timeout: 10 });
    out({ type: 'CURR_TIME', epochSecs: 2 }, 'response');
    out({ type: 'CURR_TIME', epochSecs: 3 }, 'push');
    await expect(p).resolves.toEqual({ type: 'CURR_TIME', epochSecs: 3 });
    // the responses stay unclaimed for waitForFrame
    await expect(ex.waitForFrame('CURR_TIME')).resolves.toEqual({ type: 'CURR_TIME', epochSecs: 1 });
  });

  it('close() rejects pending expectations and every later one history cannot satisfy, without a timer', async () => {
    const { ex, cmd, out } = setup();
    out({ type: 'MSG_WAITING' });
    const pending = ex.expectCommand('APP_START');
    ex.close('radio stopped');
    ex.close('again'); // idempotent, first reason kept
    expect(ex.closed).toBe(true);
    await expect(pending).rejects.toThrow("expectCommand('APP_START'): radio stopped");
    await expect(ex.expectCommand('APP_START', undefined, { timeout: 10 })).rejects.toThrow(ExpectationError);
    await expect(ex.waitForPush('SEND_CONFIRMED')).rejects.toThrow("waitForPush('SEND_CONFIRMED'): radio stopped");
    await expect(ex.waitForFrame('MSG_WAITING')).resolves.toEqual({ type: 'MSG_WAITING' }); // history still answers
    cmd({ type: 'GET_DEVICE_TIME' });
    await expect(ex.expectCommand('GET_DEVICE_TIME')).resolves.toEqual({ type: 'GET_DEVICE_TIME' });
    expect(ex.pending).toBe(0);
  });

  it('claims history oldest-first; a claimed entry is never returned twice', async () => {
    const { ex, out } = setup();
    out({ type: 'MSG_WAITING' });
    out({ type: 'MSG_WAITING' });
    const first = ex.waitForFrame('MSG_WAITING');
    const second = ex.waitForFrame('MSG_WAITING');
    const third = ex.waitForFrame('MSG_WAITING', undefined, { timeout: 10 });
    await expect(first).resolves.toEqual({ type: 'MSG_WAITING' });
    await expect(second).resolves.toEqual({ type: 'MSG_WAITING' });
    expect(ex.pending).toBe(1);
    out({ type: 'MSG_WAITING' });
    await expect(third).resolves.toEqual({ type: 'MSG_WAITING' });
    expect(ex.pending).toBe(0);
  });

  it('matcher picks the earliest matching unclaimed entry', async () => {
    const { ex, cmd } = setup();
    cmd({ type: 'SET_DEVICE_TIME', epochSecs: 1 });
    cmd({ type: 'SET_DEVICE_TIME', epochSecs: 2 });
    await expect(ex.expectCommand('SET_DEVICE_TIME', { epochSecs: 2 })).resolves.toEqual({
      type: 'SET_DEVICE_TIME',
      epochSecs: 2,
    });
    await expect(ex.expectCommand('SET_DEVICE_TIME')).resolves.toMatchObject({ epochSecs: 1 });
  });

  it("since: 'now' ignores history", async () => {
    const { ex, out, clock } = setup();
    out({ type: 'MSG_WAITING' });
    const p = ex.waitForFrame('MSG_WAITING', undefined, { since: 'now' });
    expect(ex.pending).toBe(1);
    out({ type: 'MSG_WAITING' });
    await expect(p).resolves.toEqual({ type: 'MSG_WAITING' });
    // the history entry is still unclaimed
    await expect(ex.waitForFrame('MSG_WAITING', undefined, { timeout: 1 })).resolves.toBeDefined();
    const none = ex.waitForFrame('MSG_WAITING', undefined, { timeout: 1 });
    const done = expect(none).rejects.toBeInstanceOf(ExpectationError);
    await clock.advance(1);
    await done;
  });

  it('families are separate: commands and frames have independent claims', async () => {
    const { ex, cmd, out } = setup();
    cmd({ type: 'GET_DEVICE_TIME' });
    out({ type: 'OK' }, 'response');
    await expect(ex.expectCommand('GET_DEVICE_TIME')).resolves.toBeDefined();
    await expect(ex.waitForFrame('OK')).resolves.toEqual({ type: 'OK' });
  });

  it('aliases resolve to canonical command names; unknown names reject', async () => {
    const { ex, cmd } = setup();
    expect(resolveCommandName('SEND_CHAN_TXT_MSG')).toBe('SEND_CHANNEL_TXT_MSG');
    expect(resolveCommandName('GET_NEXT_MSG')).toBe('SYNC_NEXT_MESSAGE');
    expect(resolveCommandName('NOPE')).toBeUndefined();
    cmd({ type: 'SYNC_NEXT_MESSAGE' });
    await expect(ex.expectCommand('GET_NEXT_MSG')).resolves.toEqual({ type: 'SYNC_NEXT_MESSAGE' });
    await expect(ex.expectCommand('NOPE')).rejects.toThrow(/unknown command name/);
  });

  it('times out on the clock with a transcript of same-type entries', async () => {
    const { ex, out, clock } = setup();
    out({ type: 'SEND_CONFIRMED', ackCode: 1, roundTripMs: 5 });
    const p = ex.waitForFrame('SEND_CONFIRMED', { ackCode: 2 }, { timeout: '1s' });
    const assertion = expect(p).rejects.toThrow(
      /waitForFrame\('SEND_CONFIRMED'\) matching \{"ackCode":2\} timed out after 1000ms; SEND_CONFIRMED entries seen:\n {2}#1 .*"ackCode":1/,
    );
    await clock.advance(999);
    expect(ex.pending).toBe(1);
    await clock.advance(1);
    await assertion;
    expect(ex.pending).toBe(0);
  });

  it('a timeout whose message cannot be rendered still rejects (never left pending)', async () => {
    const { ex, clock } = setup();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const p = ex.waitForFrame('OK', { nested: circular } as never, { timeout: 10 });
    const assertion = expect(p).rejects.toThrow(TypeError);
    await clock.advance(10);
    await assertion;
    expect(ex.pending).toBe(0);
  });

  it('a throwing predicate rejects the expectation', async () => {
    const { ex, out } = setup();
    const p = ex.waitForFrame('OK', () => {
      throw new Error('bad predicate');
    });
    out({ type: 'OK' }, 'response');
    await expect(p).rejects.toThrow('bad predicate');
  });

  it('cancelAll rejects pending expectations and cancels their timers', async () => {
    const { ex, clock } = setup();
    const p = ex.expectCommand('APP_START');
    ex.cancelAll('radio stopped');
    await expect(p).rejects.toThrow("expectCommand('APP_START'): radio stopped");
    await clock.advance('10s');
    expect(ex.pending).toBe(0);
  });

  it('ignores undecodable entries', async () => {
    const { ex, log } = setup();
    log.append({
      dir: 'in',
      kind: 'command',
      type: 'UNKNOWN',
      frame: undefined,
      bytes: Uint8Array.of(1),
      conns: [],
      error: 'x',
    });
    const p = ex.waitForFrame('UNKNOWN', undefined, { timeout: 0 });
    await expect(Promise.race([p.then(() => 'resolved'), Promise.resolve('pending')])).resolves.toBe('pending');
  });
});
