/**
 * `/vitest` adapter: fixtures (world / radio / transport, options, teardown, the `'vitest'` clock on fake timers)
 * and the matchers (pass, fail messages, `.not`, aliases, misuse). The failure transcript and the global setup are
 * exercised in child Vitest runs (vitest-child.test.ts).
 */
import { beforeEach, describe, expectTypeOf, vi } from 'vitest';
import { DEFAULT_VIRTUAL_START_TIME } from '../../src/clock/index.js';
import { decodeFrame, encodeCommand } from '../../src/codec/index.js';
import { ERR_CODE, RESP } from '../../src/constants/companion.js';
import { toHaveHeard, toHaveReceivedCommand, toHaveResponded, toHaveSentOnAir } from '../../src/integrations/matchers.js';
import { formatTranscript } from '../../src/integrations/transcript.js';
import {
  createMockRadioTest,
  expect,
  installMatchers,
  type MeshcoreMatchers,
  mergeTestOptions,
  meshcoreMatchers,
  resolveWorldOptions,
  test,
} from '../../src/integrations/vitest.js';
import type { World } from '../../src/world/world.js';

describe('fixtures', () => {
  let previous: World | undefined;

  test('world: seed 1, virtual clock, fw-1.19; radio "Base"; transport connected', async ({ world, radio, transport }) => {
    previous = world;
    expect(world.seed).toBe(1);
    expect(world.clock.kind).toBe('virtual');
    expect(world.profile.id).toBe('fw-1.19');
    expect(radio.name).toBe('Base');
    expect(world.nodes).toContain(radio);
    expect(transport.getState()).toBe('connected');

    const replies: Uint8Array[] = [];
    transport.onData((b) => replies.push(b));
    await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    expect(replies.map((b) => decodeFrame(b).type)).toEqual(['DEVICE_INFO']);
    expect(radio).toHaveReceivedCommand('DEVICE_QUERY', { appTargetVer: 3 });
  });

  test('the previous world was stopped in teardown', () => {
    expect(previous?.stopped).toBe(true);
  });

  test('world alone does not create a radio', ({ world }) => {
    expect(world.nodes).toEqual([]);
  });

  describe('test.override({ mockRadioOptions })', () => {
    test.override({ mockRadioOptions: { seed: 7, profile: 'fw-1.17', radio: { name: 'Other' } } });

    test('seed / profile / radio options apply', ({ world, radio }) => {
      expect(world.seed).toBe(7);
      expect(world.profile.id).toBe('fw-1.17');
      expect(radio.name).toBe('Other');
    });
  });

  describe('createMockRadioTest(defaults) merges under per-test options', () => {
    const custom = createMockRadioTest({ seed: 99, world: { hopLatency: 50 }, radio: { name: 'Dflt' } });
    custom.override({ mockRadioOptions: { world: { strict: true } } });

    custom('defaults and overrides both apply', ({ world, radio }) => {
      expect(world.seed).toBe(99);
      expect(world.hopLatencyMs).toBe(50);
      expect(world.strict).toBe(true);
      expect(radio.name).toBe('Dflt');
    });
  });

  // A failing check would fail this test; the failing side runs in the child Vitest run (vitest-child.test.ts).
  describe('createMockRadioTest({ failOnWarnings: false }) on a strict world', () => {
    const lenient = createMockRadioTest({ world: { strict: true }, failOnWarnings: false });

    lenient('a warning the test caught does not fail it', ({ world }) => {
      expect(() => world.warn('test', 'expected')).toThrowError(/expected/);
      expect(world.warnings).toHaveLength(1);
    });
  });
});

describe("clock: 'vitest'", () => {
  describe('with the fixture installing fake timers', () => {
    test.override({
      mockRadioOptions: {
        clock: 'vitest',
        fakeTimers: { now: 1_767_225_600_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] },
      },
    });

    test('vi.advanceTimersByTime moves the client and the mock together', async ({ world }) => {
      expect(vi.isFakeTimers()).toBe(true);
      expect(world.clock.kind).toBe('vitest');
      expect(world.clock.now()).toBe(1_767_225_600_000);

      const fired: string[] = [];
      setTimeout(() => fired.push('client@1000'), 1000);
      world.timers.setTimeout(() => fired.push('mock@500'), 500);
      world.timers.setTimeout(() => fired.push('mock@1500'), 1500);

      vi.advanceTimersByTime(1000);
      expect(fired).toEqual(['mock@500', 'client@1000']);
      await world.advance(500); // clockOptions.advance → vi.advanceTimersByTimeAsync
      expect(fired).toEqual(['mock@500', 'client@1000', 'mock@1500']);
      expect(Date.now()).toBe(1_767_225_601_500);
    });

    test('world.advanceUntil moves fake time until a client timer settles a promise', async ({
      world,
      radio,
      transport,
    }) => {
      // A client call whose reply sits behind the client's own (fake) timer.
      const call = new Promise<string>((resolve) => setTimeout(() => resolve('reply'), 1234));
      await expect(world.advanceUntil(call)).resolves.toBe('reply');
      expect(Date.now()).toBe(1_767_225_600_000 + 1250);

      // A waiter, satisfied by a command the client sends from a fake timer.
      setTimeout(() => void transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 })), 500);
      await expect(world.advanceUntil(radio.expectCommand('DEVICE_QUERY'))).resolves.toEqual({
        type: 'DEVICE_QUERY',
        appTargetVer: 3,
      });
      await expect(world.advanceUntil(() => false, { timeout: '2s' })).rejects.toThrow(/timed out after 2000ms/);
    });
  });

  test('fake timers are restored after a test that installed them', () => {
    expect(vi.isFakeTimers()).toBe(false);
  });

  describe('start time', () => {
    describe('default', () => {
      test.override({ mockRadioOptions: { clock: 'vitest' } });

      test('fake time starts at DEFAULT_VIRTUAL_START_TIME, like the virtual clock', ({ world }) => {
        expect(DEFAULT_VIRTUAL_START_TIME).toBe(Date.UTC(2026, 0, 1));
        expect(world.clock.now()).toBe(DEFAULT_VIRTUAL_START_TIME);
        expect(Date.now()).toBe(DEFAULT_VIRTUAL_START_TIME);
      });
    });

    describe('fakeTimers: true', () => {
      test.override({ mockRadioOptions: { clock: 'vitest', fakeTimers: true } });

      test('also starts at DEFAULT_VIRTUAL_START_TIME', ({ world }) => {
        expect(world.clock.now()).toBe(DEFAULT_VIRTUAL_START_TIME);
      });
    });

    describe('world.clockOptions.startTime', () => {
      test.override({ mockRadioOptions: { clock: 'vitest', world: { clockOptions: { startTime: 1_000_000 } } } });

      test('sets the start', async ({ world }) => {
        expect(world.clock.now()).toBe(1_000_000);
        await world.advance(250);
        expect(Date.now()).toBe(1_000_250);
      });
    });

    describe('an explicit fakeTimers.now', () => {
      test.override({
        mockRadioOptions: {
          clock: 'vitest',
          fakeTimers: { now: 5_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] },
          world: { clockOptions: { startTime: 1_000_000 } },
        },
      });

      test('wins over startTime', ({ world }) => {
        expect(world.clock.now()).toBe(5_000);
      });
    });

    describe('fakeTimers: false with fake timers off', () => {
      const t = createMockRadioTest({ clock: 'vitest', fakeTimers: false, world: { clockOptions: { startTime: 1 } } });

      // The fixture throws before building the world, so the test fails without running its body.
      t.fails('startTime throws instead of being ignored', ({ world }) => {
        expect(world).toBeDefined();
      });

      test('nothing leaked', () => {
        expect(vi.isFakeTimers()).toBe(false);
      });
    });
  });
});

// `vi.useFakeTimers` before the fixture: fixtures are set up after beforeEach hooks.
describe('with fake timers already on (beforeEach)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 42_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  test.override({ mockRadioOptions: { clock: 'vitest' } });

  test('uses the caller’s timeline', async ({ world }) => {
    expect(world.clock.now()).toBe(42_000);
    await world.advance(1000);
    expect(Date.now()).toBe(43_000);
    vi.useRealTimers();
  });

  describe('with world.clockOptions.startTime', () => {
    test.override({ mockRadioOptions: { clock: 'vitest', world: { clockOptions: { startTime: 7_000_000 } } } });

    test('moves the caller’s fake time there (vi.setSystemTime)', async ({ world }) => {
      expect(world.clock.now()).toBe(7_000_000);
      await world.advance(1000);
      expect(Date.now()).toBe(7_001_000);
      vi.useRealTimers();
    });
  });
});

describe('option helpers', () => {
  test('resolveWorldOptions: defaults and shorthands', () => {
    expect(resolveWorldOptions({})).toEqual({ seed: 1, clock: 'virtual' });
    expect(resolveWorldOptions({ world: { seed: 3, strict: true }, seed: 4, clock: 'real', profile: 'fw-1.17' })).toEqual({
      seed: 4,
      clock: 'real',
      strict: true,
      profile: 'fw-1.17',
    });
  });

  test('mergeTestOptions merges world / radio one level deep', () => {
    expect(
      mergeTestOptions(
        { world: { seed: 1, strict: true }, radio: { name: 'A' } },
        { world: { seed: 2 }, transcript: false, failOnWarnings: false },
      ),
    ).toEqual({ world: { seed: 2, strict: true }, radio: { name: 'A' }, transcript: false, failOnWarnings: false });
  });
});

describe('matchers', () => {
  test('toHaveReceivedCommand: name, alias, partial, predicate, .not', async ({ radio, transport }) => {
    await transport.send(encodeCommand({ type: 'APP_START', appName: 'my-app' }));
    await transport.send(encodeCommand({ type: 'SYNC_NEXT_MESSAGE' }));

    expect(radio).toHaveReceivedCommand('APP_START');
    expect(radio).toHaveReceivedCommand('APP_START', { appName: 'my-app' });
    expect(radio).toHaveReceivedCommand('APP_START', (c) => c.appName.startsWith('my'));
    expect(radio).toHaveReceivedCommand('GET_NEXT_MSG'); // meshcore-ts alias of SYNC_NEXT_MESSAGE
    expect(radio).not.toHaveReceivedCommand('APP_START', { appName: 'other' });
    expect(radio).not.toHaveReceivedCommand('DEVICE_QUERY');
  });

  test('toHaveReceivedCommand failure messages', async ({ radio, transport }) => {
    await transport.send(encodeCommand({ type: 'APP_START', appName: 'my-app' }));

    expect(() => expect(radio).toHaveReceivedCommand('APP_START', { appName: 'nope' })).toThrowError(
      /expected radio "Base" to have received command APP_START matching \{"appName":"nope"\}, but none of the 1 APP_START commands matched:\n {2}#1 @\d+ in {2}\[in-process-1\] command APP_START/,
    );
    expect(() => expect(radio).toHaveReceivedCommand('DEVICE_QUERY')).toThrowError(
      'expected radio "Base" to have received command DEVICE_QUERY, but there were no DEVICE_QUERY commands.\nCommands received: APP_START ×1',
    );
    expect(() => expect(radio).not.toHaveReceivedCommand('APP_START')).toThrowError(
      /expected radio "Base" not to have received command APP_START, but 1 did:\n {2}#1 /,
    );
  });

  test('toHavePushed: pushes only, partial on the decoded frame', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    alice.knows(radio);
    await transport.send(encodeCommand({ type: 'APP_START', appName: 't' }));
    alice.dm(radio, 'hello');
    await world.advance('2s');

    expect(radio).toHavePushed('MSG_WAITING');
    expect(radio).toHavePushed('MSG_WAITING', { type: 'MSG_WAITING' });
    expect(radio).not.toHavePushed('SEND_CONFIRMED');
    expect(() => expect(radio).toHavePushed('SEND_CONFIRMED')).toThrowError(
      /there were no SEND_CONFIRMED pushes\.\nPushes sent: (.*)MSG_WAITING ×1/,
    );
  });

  test('toHavePushed skips a push every client lost to a fault; one client dropping it is not enough', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const other = radio.connectInProcess();
    transport.faults.dropNext = 10;
    radio.hears(alice);
    expect(radio).toHavePushed('ADVERT'); // `other` got it
    other.faults.dropNext = 10;
    radio.hears(bob);
    expect(radio).toHavePushed('ADVERT', { publicKey: alice.publicKey });
    expect(radio).not.toHavePushed('ADVERT', { publicKey: bob.publicKey });
  });

  test('toHavePushed / toHaveReceivedCommand failures mention frames a fault dropped', async ({
    world,
    radio,
    transport,
  }) => {
    transport.faults.dropNextIn = 1;
    await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    expect(radio).not.toHaveReceivedCommand('DEVICE_QUERY');
    expect(() => expect(radio).toHaveReceivedCommand('DEVICE_QUERY')).toThrowError(
      'expected radio "Base" to have received command DEVICE_QUERY, but there were no DEVICE_QUERY commands.\nCommands received: none\nDropped by fault: DEVICE_QUERY ×1',
    );
    transport.faults.dropNext = 10;
    radio.hears(world.companion({ name: 'Alice' }));
    expect(() => expect(radio).toHavePushed('ADVERT')).toThrowError(
      /there were no ADVERT pushes\.\nPushes sent: none\nDropped by fault: ADVERT ×1$/,
    );
  });

  test('toHaveResponded skips a response a fault dropped, and the failure mentions it', async ({ radio, transport }) => {
    transport.faults.replyTo('GET_CHANNEL', { drop: true });
    await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: 200 }));
    expect(radio).not.toHaveResponded('ERR');
    expect(() => expect(radio).toHaveResponded('ERR')).toThrowError(
      /there were no ERR responses\.\nResponses sent: none\nDropped by fault: ERR ×1$/,
    );
    await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: 200 }));
    expect(radio).toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND });
  });

  test('toHaveReceivedCommand since: whole log by default, after the latest mark or a given mark', async ({
    radio,
    transport,
  }) => {
    await transport.send(encodeCommand({ type: 'GET_CONTACTS' }));
    const handshake = radio.frameLog.mark('handshake done');
    await transport.send(encodeCommand({ type: 'APP_START', appName: 'after' }));

    // default 'start': handshake traffic counts
    expect(radio).toHaveReceivedCommand('GET_CONTACTS');
    expect(radio).toHaveReceivedCommand('GET_CONTACTS', undefined, { since: 'start' });
    expect(radio).not.toHaveReceivedCommand('GET_CONTACTS', undefined, { since: 'mark' });
    expect(radio).toHaveReceivedCommand('APP_START', { appName: 'after' }, { since: 'mark' });
    expect(radio).toHaveReceivedCommand('APP_START', undefined, { since: handshake });

    // a later mark: `'mark'` follows it, the earlier mark object still selects from where it was set
    radio.frameLog.mark();
    await transport.send(encodeCommand({ type: 'GET_CONTACTS' }));
    expect(radio).not.toHaveReceivedCommand('APP_START', undefined, { since: 'mark' });
    expect(radio).toHaveReceivedCommand('GET_CONTACTS', undefined, { since: 'mark' });
    expect(radio).toHaveReceivedCommand('APP_START', undefined, { since: handshake });
  });

  test('toHaveReceivedCommand since: failure messages name the window', async ({ radio, transport }) => {
    await transport.send(encodeCommand({ type: 'GET_CONTACTS' }));
    radio.frameLog.mark('handshake done');
    await transport.send(encodeCommand({ type: 'APP_START', appName: 'a' }));

    expect(() => expect(radio).toHaveReceivedCommand('GET_CONTACTS', undefined, { since: 'mark' })).toThrowError(
      'expected radio "Base" to have received command GET_CONTACTS after mark "handshake done", but there were no ' +
        'GET_CONTACTS commands.\nCommands received after mark "handshake done": APP_START ×1\n' +
        '(1 earlier GET_CONTACTS commands before the mark not checked)',
    );
    expect(() => expect(radio).not.toHaveReceivedCommand('APP_START', undefined, { since: 'mark' })).toThrowError(
      /^expected radio "Base" not to have received command APP_START after mark "handshake done", but 1 did:\n {2}#4 /,
    );
    expect(() => expect(radio).toHaveReceivedCommand('APP_START', { appName: 'b' }, { since: 'mark' })).toThrowError(
      /^expected radio "Base" to have received command APP_START matching \{"appName":"b"\} after mark "handshake done", but none of the 1 APP_START commands matched:\n {2}#4 [^\n]+$/,
    );
    const unlabeled = radio.frameLog.mark();
    expect(() => expect(radio).toHaveReceivedCommand('APP_START', undefined, { since: unlabeled })).toThrowError(
      'expected radio "Base" to have received command APP_START after the mark at #5, but there were no APP_START ' +
        'commands.\nCommands received after the mark at #5: none\n(1 earlier APP_START commands before the mark not checked)',
    );
  });

  test('toHavePushed since: only pushes after the mark', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    alice.knows(radio);
    await transport.send(encodeCommand({ type: 'APP_START', appName: 't' }));
    alice.dm(radio, 'first');
    await world.advance('2s');
    radio.frameLog.mark('first read');

    expect(radio).toHavePushed('MSG_WAITING');
    expect(radio).not.toHavePushed('MSG_WAITING', undefined, { since: 'mark' });
    expect(() => expect(radio).toHavePushed('MSG_WAITING', undefined, { since: 'mark' })).toThrowError(
      /after mark "first read", but there were no MSG_WAITING pushes\.\nPushes sent after mark "first read": none\n\(1 earlier MSG_WAITING pushes before the mark not checked\)$/,
    );

    alice.dm(radio, 'second');
    await world.advance('2s');
    expect(radio).toHavePushed('MSG_WAITING', { type: 'MSG_WAITING' }, { since: 'mark' });
  });

  test('since misuse throws a TypeError', ({ radio }) => {
    expect(() => expect(radio).toHaveReceivedCommand('APP_START', undefined, { since: 'mark' })).toThrowError(
      new TypeError(`toHaveReceivedCommand: since: 'mark' but radio "Base" has no mark; call radio.frameLog.mark() first`),
    );
    expect(() => expect(radio).not.toHavePushed('MSG_WAITING', undefined, { since: 'mark' })).toThrowError(
      /^toHavePushed: since: 'mark' but radio "Base" has no mark/,
    );
    expect(() => expect(radio).toHaveResponded('OK', undefined, { since: 'mark' })).toThrowError(
      new TypeError(`toHaveResponded: since: 'mark' but radio "Base" has no mark; call radio.frameLog.mark() first`),
    );
    // ExpectOptions.since values are not matcher windows
    // @ts-expect-error 'now' belongs to ExpectOptions.since
    expect(() => expect(radio).toHavePushed('MSG_WAITING', undefined, { since: 'now' })).toThrowError(
      `toHavePushed: unknown since "now" (expected 'start', 'mark' or a mark from radio.frameLog.mark())`,
    );
    // a frame-log-like holder without a frameLog cannot use 'mark'
    expect(() =>
      toHaveReceivedCommand({ id: 'x', name: 'X', frames: [] }, 'APP_START', undefined, false, { since: 'mark' }),
    ).toThrowError(/has no mark/);
  });

  test('frameLog.ofType agrees with the radio matchers on aliases, undecoded entries and marks', async ({
    radio,
    transport,
  }) => {
    radio.handlers = {
      ...radio.handlers,
      GET_DEVICE_TIME: (_cmd, ctx) => ctx.reply(Uint8Array.of(RESP.CURR_TIME, 1)), // body too short to decode
    };
    await transport.send(encodeCommand({ type: 'SYNC_NEXT_MESSAGE' }));
    const mark = radio.frameLog.mark('setup');
    await transport.send(encodeCommand({ type: 'SYNC_NEXT_MESSAGE' }));
    await transport.send(encodeCommand({ type: 'GET_DEVICE_TIME' }));
    const afterMark = <E extends { seq: number }>(es: E[]) => es.filter((e) => e.seq > mark.seq);

    // Alias resolution: both see the two SYNC_NEXT_MESSAGE commands, one of them after the mark.
    expect(radio.frameLog.ofType('GET_NEXT_MSG')).toHaveLength(2);
    expect(toHaveReceivedCommand(radio, 'GET_NEXT_MSG', undefined).pass).toBe(true);
    const since = afterMark(radio.frameLog.ofType('GET_NEXT_MSG'));
    expect(since.map((e) => e.seq)).toEqual(
      radio.frameLog
        .since(mark)
        .filter((e) => e.type === 'SYNC_NEXT_MESSAGE')
        .map((e) => e.seq),
    );
    expect(toHaveReceivedCommand(radio, 'GET_NEXT_MSG', undefined, false, { since: mark }).pass).toBe(true);
    expect(afterMark(radio.frameLog.ofType('NO_MORE_MESSAGES'))).toHaveLength(1);
    expect(toHaveResponded(radio, 'NO_MORE_MESSAGES', undefined, false, { since: 'mark' }).pass).toBe(true);

    // An undecoded CURR_TIME is in the log, but neither ofType nor toHaveResponded counts it.
    expect(radio.frames.at(-1)).toMatchObject({ dir: 'out', kind: 'response', type: 'CURR_TIME', frame: undefined });
    expect(radio.frameLog.ofType('CURR_TIME')).toEqual([]);
    expect(toHaveResponded(radio, 'CURR_TIME', undefined).pass).toBe(false);
  });

  test('toHaveResponded: responses only, partial on the decoded frame', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 8, rssi: -80 });
    radio.knows(alice);
    alice.knows(radio);
    await transport.send(encodeCommand({ type: 'APP_START', appName: 't' }));
    await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: 200 }));
    alice.dm(radio, 'hello');
    await world.advance('2s');

    expect(radio).toHaveResponded('SELF_INFO');
    expect(radio).toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND });
    expect(radio).toHaveResponded('ERR', (f) => f.errCode === ERR_CODE.NOT_FOUND);
    expect(radio).not.toHaveResponded('ERR', { errCode: ERR_CODE.BAD_STATE });
    expect(radio).not.toHaveResponded('OK');
    // The MSG_WAITING push is in the log but is not a response.
    expect(radio).toHavePushed('MSG_WAITING');
    expect(() => expect(radio).toHaveResponded('OK')).toThrowError(
      'expected radio "Base" to have responded OK, but there were no OK responses.\nResponses sent: SELF_INFO ×1, ERR ×1',
    );
    expect(() => expect(radio).toHaveResponded('ERR', { errCode: ERR_CODE.BAD_STATE })).toThrowError(
      /expected radio "Base" to have responded ERR matching \{"errCode":4\}, but none of the 1 ERR responses matched:\n {2}#\d+ /,
    );
    expect(() => expect(radio).not.toHaveResponded('ERR')).toThrowError(
      /expected radio "Base" not to have responded ERR, but 1 did:\n {2}#\d+ /,
    );
  });

  test('toHaveResponded since: only responses after the mark', async ({ radio, transport }) => {
    await transport.send(encodeCommand({ type: 'APP_START', appName: 't' }));
    await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: 200 }));
    const handshake = radio.frameLog.mark('handshake');
    await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: 0 }));

    // default 'start': the handshake replies count
    expect(radio).toHaveResponded('SELF_INFO');
    expect(radio).toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND });
    expect(radio).not.toHaveResponded('SELF_INFO', undefined, { since: 'mark' });
    expect(radio).not.toHaveResponded('ERR', undefined, { since: 'mark' });
    expect(radio).toHaveResponded('CHANNEL_INFO', { channelIdx: 0 }, { since: 'mark' });
    expect(radio).toHaveResponded('CHANNEL_INFO', undefined, { since: handshake });

    expect(() => expect(radio).toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND }, { since: 'mark' })).toThrowError(
      'expected radio "Base" to have responded ERR matching {"errCode":2} after mark "handshake", but there were no ' +
        'ERR responses.\nResponses sent after mark "handshake": CHANNEL_INFO ×1\n' +
        '(1 earlier ERR responses before the mark not checked)',
    );
    expect(() => expect(radio).not.toHaveResponded('CHANNEL_INFO', undefined, { since: handshake })).toThrowError(
      /^expected radio "Base" not to have responded CHANNEL_INFO after mark "handshake", but 1 did:\n {2}#\d+ /,
    );

    // a later mark: `'mark'` follows it
    radio.frameLog.mark();
    await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: 201 }));
    expect(radio).not.toHaveResponded('CHANNEL_INFO', undefined, { since: 'mark' });
    expect(radio).toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND }, { since: 'mark' });
  });

  test('since passed as the second argument throws instead of matching as a partial', async ({ radio, transport }) => {
    const mark = radio.frameLog.mark();
    await transport.send(encodeCommand({ type: 'GET_CONTACTS', since: 5 }));

    // read as a partial, `.not` would pass: no GET_CONTACTS has since === 'mark'
    expect(() =>
      expect(radio).not.toHaveReceivedCommand('GET_CONTACTS', { since: 'mark' } as unknown as { since: number }),
    ).toThrowError(
      new TypeError(
        `toHaveReceivedCommand: { since } looks like options; pass them as the third argument: (type, undefined, { since: 'mark' })`,
      ),
    );
    expect(() => expect(radio).toHavePushed('MSG_WAITING', { since: mark } as never)).toThrowError(
      /^toHavePushed: \{ since \} looks like options; pass them as the third argument/,
    );
    expect(() => expect(radio).not.toHaveResponded('ERR', { since: 'mark' } as never)).toThrowError(
      /^toHaveResponded: \{ since \} looks like options; pass them as the third argument/,
    );
    // a real `since` field still matches as a partial
    expect(radio).toHaveReceivedCommand('GET_CONTACTS', { since: 5 });
    expect(radio).toHaveReceivedCommand('GET_CONTACTS', { since: 5 }, { since: mark });
  });

  test('since: a mark from another radio throws; a hand-built mark on a holder without a frameLog works', async ({
    world,
    radio,
    transport,
  }) => {
    const other = world.radio({ id: 'other', name: 'Other' });
    const foreign = other.frameLog.mark('other');
    await transport.send(encodeCommand({ type: 'GET_CONTACTS' }));

    expect(() => expect(radio).toHaveReceivedCommand('GET_CONTACTS', undefined, { since: foreign })).toThrowError(
      new TypeError(
        `toHaveReceivedCommand: since is a mark from another radio's frameLog (radio "Base" did not set it); pass a mark from this radio's frameLog.mark()`,
      ),
    );
    const holder = { id: 'x', name: 'X', frames: radio.frames };
    expect(toHaveReceivedCommand(holder, 'GET_CONTACTS', undefined, false, { since: { seq: 0, at: 0 } }).pass).toBe(true);
  });

  test('toHaveSentOnAir: world or node receiver, partial or predicate', ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    world.link(alice, bob, { snr: 5, rssi: -90 });
    alice.advert({ flood: false });

    expect(world).toHaveSentOnAir('ADVERT');
    expect(alice).toHaveSentOnAir('ADVERT', { routeType: 'DIRECT', hops: 0 });
    expect(alice).toHaveSentOnAir('ADVERT', (e) => e.from === 'alice');
    // Field matchers at depth: a Uint8Array field predicate, an empty array, asymmetric matchers.
    expect(alice).toHaveSentOnAir('ADVERT', { raw: (b) => b.length > 0, path: [], from: expect.stringMatching(/^ali/) });
    expect(alice).not.toHaveSentOnAir('ADVERT', { raw: (b) => b.length === 0 });
    expect(alice).toHaveSentOnAir('ADVERT', expect.objectContaining({ from: 'alice' }));
    expect(alice).not.toHaveSentOnAir('ADVERT', { asymmetricMatch: (e) => (e as { from?: string }).from === 'bob' });
    expect(bob).not.toHaveSentOnAir('ADVERT');
    expect(radio).not.toHaveSentOnAir('ADVERT');
    expect(world).not.toHaveSentOnAir('TXT_MSG');
    expect(() => expect(bob).toHaveSentOnAir('ADVERT')).toThrowError(
      'expected companion "Bob" to have sent ADVERT on air, but there were no ADVERT transmissions from bob.\nOn air from bob: none',
    );
    expect(() => expect(world).toHaveSentOnAir('ADVERT', { hops: 3 })).toThrowError(
      /expected world to have sent ADVERT on air matching \{"hops":3\}, but none of the 1 ADVERT transmissions matched:\n {2}#1 @\d+ alice DIRECT ADVERT hops=0 path=\[\] len=\d+ hash=[0-9a-f]+/,
    );
  });

  test('toHaveHeard: copies delivered to a node (or any node), partial on the entry, predicate on the delivery', async ({
    world,
    radio,
  }) => {
    // radio — hill — alice in a line; bob is linked to alice but offline.
    const hill = world.repeater({ name: 'Hill' });
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    world.link(radio, hill, { snr: 9.5, rssi: -72 });
    world.link(hill, alice, { snr: 4, rssi: -101 });
    world.link(alice, bob, { snr: 2, rssi: -110 });
    bob.offline();

    radio.advert({ flood: false });
    expect(hill).not.toHaveHeard('ADVERT'); // not delivered yet
    await world.advance('1s');
    expect(hill).toHaveHeard('ADVERT', { from: radio.id });
    expect(hill).toHaveHeard('ADVERT', { from: radio.id, routeType: 'DIRECT', hops: 0 });
    expect(hill).toHaveHeard('ADVERT', (e) => e.entry.from === radio.id && e.snr === 9.5 && e.rssi === -72);
    expect(world).toHaveHeard('ADVERT');
    expect(alice).not.toHaveHeard('ADVERT'); // zero-hop: two hops away hears nothing
    expect(radio).not.toHaveHeard('ADVERT'); // the sender never hears itself
    expect(hill).not.toHaveHeard('TXT_MSG');

    alice.advert(); // flood: hill relays it on to the radio
    await world.advance('5s');
    expect(radio).toHaveHeard('ADVERT', { from: hill.id, packet: { routeType: 1 }, hops: 1 });
    expect(bob).not.toHaveHeard('ADVERT'); // offline: the copy was dropped, not heard

    expect(() => expect(bob).toHaveHeard('ADVERT')).toThrowError(
      'expected companion "Bob" to have heard ADVERT, but there were no ADVERT copies delivered to bob.\nDelivered to bob: none',
    );
    expect(() => expect(alice).toHaveHeard('ADVERT', { from: radio.id })).toThrowError(
      /expected companion "Alice" to have heard ADVERT matching \{"from":"radio"\}, but none of the 1 ADVERT copies delivered to alice matched:\n {2}#\d+ @\d+ hill FLOOD ADVERT hops=1 .* → alice @\d+ snr=4 rssi=-101/,
    );
    expect(() => expect(hill).not.toHaveHeard('ADVERT', { from: radio.id })).toThrowError(
      /expected repeater "Hill" not to have heard ADVERT matching \{"from":"radio"\}, but 1 did:\n {2}#1 @\d+ radio DIRECT ADVERT .* → hill @\d+ snr=9\.5 rssi=-72/,
    );
  });

  test('a ServeHandle-like { radio, world } works as the receiver', async ({ world, radio, transport }) => {
    await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    const handle = { world, radio };
    expect(handle).toHaveReceivedCommand('DEVICE_QUERY');
    expect(handle).not.toHaveSentOnAir('ADVERT');
    expect(handle).not.toHaveHeard('ADVERT');
  });

  test('misuse throws a TypeError', ({ world, radio }) => {
    expect(() => expect(42).toHaveReceivedCommand('APP_START')).toThrowError(
      'toHaveReceivedCommand: expected a MockRadio (or an object with a .radio), received number 42',
    );
    expect(() => expect(world).toHavePushed('MSG_WAITING')).toThrowError(/expected a MockRadio .* received a World/);
    // @ts-expect-error not a command name
    expect(() => expect(radio).toHaveReceivedCommand('NOPE')).toThrowError(/unknown command name "NOPE"/);
    // @ts-expect-error a response, not a push
    expect(() => expect(radio).toHavePushed('SELF_INFO')).toThrowError(/"SELF_INFO" is not a push/);
    expect(() => expect(world).toHaveResponded('OK')).toThrowError(
      /toHaveResponded: expected a MockRadio .* received a World/,
    );
    // @ts-expect-error a push, not a response
    expect(() => expect(radio).toHaveResponded('MSG_WAITING')).toThrowError(/"MSG_WAITING" is not a response/);
    // @ts-expect-error not a payload type
    expect(() => expect(world).toHaveSentOnAir('NOPE')).toThrowError(/unknown payload type "NOPE"/);
    expect(() => expect({}).toHaveSentOnAir('ADVERT')).toThrowError(/expected a World or a node/);
    // @ts-expect-error not a payload type
    expect(() => expect(radio).toHaveHeard('NOPE')).toThrowError(/toHaveHeard: unknown payload type "NOPE"/);
    expect(() => expect('radio').toHaveHeard('ADVERT')).toThrowError(
      'toHaveHeard: expected a World or a node (radio, companion, repeater, sensor), received string radio',
    );
  });

  test('installMatchers is idempotent; implementations are exported', () => {
    installMatchers();
    installMatchers();
    expect(Object.keys(meshcoreMatchers).sort()).toEqual([
      'toHaveHeard',
      'toHavePushed',
      'toHaveReceivedCommand',
      'toHaveResponded',
      'toHaveSentOnAir',
    ]);
  });

  test('runner-agnostic bodies return { pass, message }', ({ world, radio }) => {
    const r = toHaveReceivedCommand(radio, 'APP_START', undefined);
    expect(r.pass).toBe(false);
    expect(r.message()).toContain('there were no APP_START commands');
    const o = toHaveSentOnAir(world, 'ADVERT', undefined, true);
    expect(o.pass).toBe(false);
    expect(o.message()).toContain('expected world not to have sent ADVERT on air');
    const resp = toHaveResponded(radio, 'ERR', { errCode: ERR_CODE.NOT_FOUND });
    expect(resp.pass).toBe(false);
    expect(resp.message()).toBe(
      'expected radio "Base" to have responded ERR matching {"errCode":2}, but there were no ERR responses.\nResponses sent: none',
    );
    const h = toHaveHeard(radio, 'ADVERT', undefined);
    expect(h.pass).toBe(false);
    expect(h.message()).toContain('there were no ADVERT copies delivered to radio');
  });

  test('field-level predicates and asymmetric matchers match, and failures name them (issue #59)', async ({
    radio,
    transport,
  }) => {
    await transport.send(encodeCommand({ type: 'RUN_CLI_COMMAND', command: 'a7|get tz.offset' }));
    expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND', { command: (c) => /^..\|get tz\.offset$/.test(c) });
    expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND', { command: expect.stringMatching(/^..\|get tz\.offset$/) });
    expect(radio).not.toHaveReceivedCommand('RUN_CLI_COMMAND', { command: expect.stringMatching(/get name$/) });
    const r = toHaveReceivedCommand(radio, 'RUN_CLI_COMMAND', { command: expect.stringMatching(/get name$/) });
    expect(r.pass).toBe(false);
    expect(r.message()).toMatch(
      /^expected radio "Base" to have received command RUN_CLI_COMMAND matching \{"command":"\[StringMatching \/get name\$\/\]"\}, but none of the 1 RUN_CLI_COMMAND commands matched:\n.*"command":"a7\|get tz\.offset"/,
    );
  });

  test('typing: matcher arguments are checked against the command / push / OnAirEntry types', ({ radio, world }) => {
    expectTypeOf<ReturnType<MeshcoreMatchers['toHaveSentOnAir']>>().toEqualTypeOf<void>();
    expectTypeOf(expect(radio).toHaveSentOnAir)
      .parameter(0)
      .toEqualTypeOf<Parameters<MeshcoreMatchers['toHaveSentOnAir']>[0]>();
    if (Math.abs(1) === 2) {
      // never runs: compile-time checks only
      expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'x', attempt: 0 });
      // @ts-expect-error `text` is a string
      expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 1 });
      expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND', { command: (c) => c.endsWith('|get tz.offset') });
      expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: expect.stringContaining('x'), attempt: (n) => n > 0 });
      // @ts-expect-error a field predicate gets the field's type
      expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { attempt: (n: string) => n === '1' });
      expect(world).toHaveSentOnAir('TXT_MSG', { path: (p) => p.length === 0, routeType: (r) => r !== 'DIRECT' });
      // A union frame (STATS variants): a shared field gets the union of its types, a variant-only one adds undefined.
      expect(radio).toHaveResponded('STATS', { statsType: (t) => t === 1 });
      expect(radio).toHaveResponded('STATS', { lastSnr: (s) => s !== undefined && s > 0 });
      // @ts-expect-error `lastSnr` is undefined on the CORE / PACKETS variants
      expect(radio).toHaveResponded('STATS', { lastSnr: (s) => s > 0 });
      // A structural asymmetric matcher types like Vitest's.
      expect(radio).toHaveReceivedCommand('RUN_CLI_COMMAND', { command: { asymmetricMatch: (v) => v === 'x' } });
      expect(radio).toHavePushed('LOGIN_SUCCESS', { permissions: 3 });
      // @ts-expect-error no such field on LOGIN_SUCCESS
      expect(radio).toHavePushed('LOGIN_SUCCESS', { nope: 3 });
      expect(radio).toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND });
      expect(radio).toHaveResponded('CURR_TIME', (f) => f.epochSecs > 0);
      // @ts-expect-error `errCode` is a number
      expect(radio).toHaveResponded('ERR', { errCode: 'NOT_FOUND' });
      // @ts-expect-error no such field on OK
      expect(radio).toHaveResponded('OK', { errCode: 2 });
      expect(radio).toHaveResponded('ERR', undefined, { since: 'mark' });
      // @ts-expect-error `since` takes 'start' | 'mark' | FrameLogMark
      expect(radio).toHaveResponded('ERR', undefined, { since: 'now' });
      expect(world).toHaveSentOnAir('TXT_MSG', { routeType: 'FLOOD' });
      expect(radio).toHaveReceivedCommand('GET_CONTACTS', undefined, { since: radio.frameLog.mark() });
      expect(radio).toHavePushed('MSG_WAITING', undefined, { since: 'start' });
      // @ts-expect-error `since` takes 'start' | 'mark' | FrameLogMark
      expect(radio).toHavePushed('MSG_WAITING', undefined, { since: 'unclaimed' });
      expect(radio).toHaveHeard('ADVERT', { from: 'hill', hops: 1 });
      expect(radio).toHaveHeard('ADVERT', (e) => e.snr > 5 && e.entry.from === 'hill');
      // @ts-expect-error `hops` is a number
      expect(radio).toHaveHeard('ADVERT', { hops: '1' });
    }
  });
});

describe('transcript', () => {
  test('formatTranscript lists the frame log, on-air log and warnings', async ({ world, transport }) => {
    await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    const alice = world.companion({ name: 'Alice' });
    alice.advert();
    world.warn('alice', 'something odd');
    const text = formatTranscript(world);
    expect(text).toMatch(/^meshcore-mock-radio transcript: seed 1, profile fw-1\.19, clock virtual @\d+$/m);
    expect(text).toContain('--- radio "Base" frames (2) ---');
    expect(text).toMatch(/#1 @\d+ in {2}\[in-process-1\] command DEVICE_QUERY \{"type":"DEVICE_QUERY","appTargetVer":3\}/);
    expect(text).toMatch(/#2 @\d+ out \[in-process-1\] response DEVICE_INFO /);
    expect(text).toContain('--- on air (1) ---');
    expect(text).toMatch(/#1 @\d+ alice FLOOD ADVERT hops=0 path=\[\] len=\d+ hash=/);
    expect(text).toContain('--- warnings (1) ---');
    expect(text).toMatch(/@\d+ \[alice\] something odd/);
  });

  test('limit keeps the newest entries', async ({ world, transport }) => {
    for (let i = 0; i < 3; i++) await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    const text = formatTranscript(world, { limit: 2, collapse: false });
    expect(text).toContain('--- radio "Base" frames (6) ---\n… 4 earlier entries omitted\n#5 ');
    expect(text).toContain('--- on air (0) ---\n(none)');
    // collapsed (the default), the three identical exchanges are one line
    expect(formatTranscript(world, { limit: 2 })).toMatch(
      /--- radio "Base" frames \(6\) ---\n#1–#6 @\d+ \[in-process-1\] DEVICE_QUERY → DEVICE_INFO ×3 \(appTargetVer 3, fwVerCode 14,/,
    );
  });
});
