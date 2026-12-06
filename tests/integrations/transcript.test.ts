/**
 * Failure transcripts (src/integrations/transcript.ts): collapsed runs, `radio.frameLog.mark()` and `since`,
 * `omit`, and how `limit` counts the rendered lines. The fixture path (`transcript: {...}` on a failing test) is
 * exercised in the child Vitest run (vitest-child.test.ts).
 */
import { MeshCoreSession } from '@andyshinn/meshcore-ts';
import { describe, vi } from 'vitest';
import { encodeCommand } from '../../src/codec/index.js';
import { formatFrameLogLines, formatTranscript, type TranscriptOptions } from '../../src/integrations/transcript.js';
import { createMockRadioTest, expect, mergeTestOptions, test } from '../../src/integrations/vitest.js';
import type { InProcessTransport } from '../../src/transports/inProcess.js';
import type { World } from '../../src/world/world.js';

/** A client walking every channel slot (fw-1.18: 40), like a handshake. */
async function sweepChannels(transport: InProcessTransport, slots = 40): Promise<void> {
  for (let i = 0; i < slots; i++) await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: i }));
}

async function deviceQuery(transport: InProcessTransport): Promise<void> {
  await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
}

/** The lines of the radio's frame section of `formatTranscript` (without its header). */
function frameSection(world: World, opts?: TranscriptOptions): string[] {
  const lines = formatTranscript(world, opts).split('\n');
  const start = lines.findIndex((l) => l.startsWith('--- radio '));
  const end = lines.findIndex((l, i) => i > start && l.startsWith('--- '));
  return lines.slice(start + 1, end);
}

const EMPTY_SLOTS = `(channelIdx 1–39, name "", secret 0x${'00'.repeat(16)})`;

describe('collapse', () => {
  test('a 40-slot GET_CHANNEL sweep is slot 0 in full plus one line for the 39 empty slots', async ({
    world,
    transport,
  }) => {
    await sweepChannels(transport);
    const text = formatTranscript(world);
    expect(text).toContain('--- radio "Base" frames (80) ---');
    const lines = frameSection(world);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^#1 @\d+ in {2}\[in-process-1\] command GET_CHANNEL \{"type":"GET_CHANNEL","channelIdx":0\}$/);
    expect(lines[1]).toMatch(/^#2 @\d+ out \[in-process-1\] response CHANNEL_INFO .*"name":"Public"/);
    expect(lines[2]).toMatch(/^#3–#80 @\d+ \[in-process-1\] GET_CHANNEL → CHANNEL_INFO ×39 /);
    expect(lines[2]).toContain(EMPTY_SLOTS);
  });

  test('another non-empty slot breaks the run', async ({ world, transport }) => {
    await transport.send(
      encodeCommand({ type: 'SET_CHANNEL', channelIdx: 20, name: '#ops', secret: new Uint8Array(16).fill(7) }),
    );
    await sweepChannels(transport);
    const lines = frameSection(world);
    expect(lines.map((l) => l.replace(/ @[\d–]+ .*?(GET_CHANNEL|CHANNEL_INFO|SET_CHANNEL|OK)\b.*/, ' $1'))).toEqual([
      '#1 SET_CHANNEL',
      '#2 OK',
      '#3 GET_CHANNEL',
      '#4 CHANNEL_INFO',
      '#5–#42 GET_CHANNEL', // slots 1–19
      '#43 GET_CHANNEL',
      '#44 CHANNEL_INFO', // slot 20 "#ops"
      '#45–#82 GET_CHANNEL', // slots 21–39
    ]);
    expect(lines[4]).toContain('×19 (channelIdx 1–19, name ""');
    expect(lines[6]).toContain('"name":"#ops"');
    expect(lines[7]).toContain('×19 (channelIdx 21–39, name ""');
  });

  test('collapse: false prints every frame', async ({ world, transport }) => {
    await sweepChannels(transport);
    const lines = frameSection(world, { collapse: false });
    expect(lines).toHaveLength(80);
    expect(lines[79]).toMatch(
      /^#80 @\d+ out \[in-process-1\] response CHANNEL_INFO \{"type":"CHANNEL_INFO","channelIdx":39,/,
    );
  });

  test('a frame a fault dropped breaks the run and keeps its "dropped by fault" suffix', async ({ world, transport }) => {
    await sweepChannels(transport, 5);
    transport.faults.dropNext = 1;
    await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: 5 }));
    for (let i = 6; i < 9; i++) await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: i }));
    const lines = frameSection(world);
    expect(lines).toEqual([
      expect.stringMatching(/^#1 @\d+ in {2}\[in-process-1\] command GET_CHANNEL /),
      expect.stringMatching(/^#2 @\d+ out \[in-process-1\] response CHANNEL_INFO .*"Public"/),
      expect.stringMatching(/^#3–#10 @\d+ \[in-process-1\] GET_CHANNEL → CHANNEL_INFO ×4 /),
      expect.stringMatching(/^#11 @\d+ in {2}\[in-process-1\] command GET_CHANNEL \{.*"channelIdx":5\}$/),
      expect.stringMatching(
        /^#12 @\d+ out \[in-process-1\] response CHANNEL_INFO \{.*"channelIdx":5,.*\} \(dropped by fault: in-process-1\)$/,
      ),
      expect.stringMatching(/^#13–#18 @\d+ \[in-process-1\] GET_CHANNEL → CHANNEL_INFO ×3 /),
    ]);
  });

  test('a faults.replyTo delay breaks the run too and shows "delayed by fault"', async ({ world, transport }) => {
    await sweepChannels(transport, 5);
    transport.faults.replyTo('GET_CHANNEL', { delay: '2s' }, { channelIdx: 5 });
    for (let i = 5; i < 9; i++) await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: i }));
    await world.advance('2s');
    const lines = frameSection(world);
    expect(lines[4]).toMatch(
      /^#12 @\d+ out \[in-process-1\] response CHANNEL_INFO \{.*"channelIdx":5,.*\} \(delayed by fault: 2s\)$/,
    );
    expect(lines[5]).toMatch(/^#13–#18 @\d+ \[in-process-1\] GET_CHANNEL → CHANNEL_INFO ×3 /);
  });

  test('limit counts rendered lines, so a collapsed run costs one', async ({ world, transport }) => {
    await sweepChannels(transport);
    await deviceQuery(transport);
    // lines: #1, #2, run #3–#80, #81, #82
    expect(frameSection(world, { limit: 3 })).toEqual([
      '… 2 earlier entries omitted',
      expect.stringMatching(/^#3–#80 /),
      expect.stringMatching(/^#81 .* DEVICE_QUERY /),
      expect.stringMatching(/^#82 .* DEVICE_INFO /),
    ]);
    expect(frameSection(world, { limit: 2 })).toEqual([
      '… 3 earlier lines omitted (80 frames)',
      expect.stringMatching(/^#81 /),
      expect.stringMatching(/^#82 /),
    ]);
    expect(frameSection(world, { limit: 2, collapse: false })[0]).toBe('… 80 earlier entries omitted');
  });
});

describe('mark and since', () => {
  test("after a mark only later frames show, with a note of what was hidden; since: 'start' shows all", async ({
    world,
    radio,
    transport,
  }) => {
    await sweepChannels(transport);
    const mark = radio.frameLog.mark('handshake done');
    await deviceQuery(transport);
    expect(frameSection(world)).toEqual([
      "… 80 frames before the latest mark hidden (since: 'start' shows them)",
      `== mark "handshake done" @${mark.at} (after #80) ==`,
      expect.stringMatching(/^#81 .* DEVICE_QUERY /),
      expect.stringMatching(/^#82 .* DEVICE_INFO /),
    ]);
    expect(frameSection(world, { since: 'start' })).toEqual([
      expect.stringMatching(/^#1 /),
      expect.stringMatching(/^#2 /),
      expect.stringMatching(/^#3–#80 .*×39/),
      `== mark "handshake done" @${mark.at} (after #80) ==`,
      expect.stringMatching(/^#81 /),
      expect.stringMatching(/^#82 /),
    ]);
  });

  test('with several marks the latest wins; a run never spans a mark', async ({ world, radio, transport }) => {
    await sweepChannels(transport, 4);
    radio.frameLog.mark('a');
    await sweepChannels(transport, 4);
    radio.frameLog.mark();
    await deviceQuery(transport);
    const after = frameSection(world);
    expect(after[0]).toBe("… 16 frames before the latest mark hidden (since: 'start' shows them)");
    expect(after[1]).toMatch(/^== mark @\d+ \(after #16\) ==$/);
    expect(after.slice(2).map((l) => l.split(' ')[0])).toEqual(['#17', '#18']);
    const all = frameSection(world, { since: 'start' });
    expect(all.map((l) => l.split(' @')[0])).toEqual([
      '#1',
      '#2',
      '#3–#8', // slots 1–3 of the first sweep
      '== mark "a"',
      '#9',
      '#10',
      '#11–#16',
      '== mark',
      '#17',
      '#18',
    ]);
  });

  test('a mark with nothing after it, and a mark before the first frame', async ({ world, radio, transport }) => {
    radio.frameLog.mark('start');
    await deviceQuery(transport);
    expect(frameSection(world)).toEqual([
      expect.stringMatching(/^== mark "start" @\d+ \(after #0\) ==$/),
      expect.stringMatching(/^#1 /),
      expect.stringMatching(/^#2 /),
    ]);
    radio.frameLog.mark('end');
    expect(frameSection(world)).toEqual([
      "… 2 frames before the latest mark hidden (since: 'start' shows them)",
      expect.stringMatching(/^== mark "end" @\d+ \(after #2\) ==$/),
      '(none)',
    ]);
  });

  test('limit applies after since; a mark right before the kept lines stays', async ({ world, radio, transport }) => {
    await sweepChannels(transport, 1);
    radio.frameLog.mark('m');
    await deviceQuery(transport);
    expect(frameSection(world, { since: 'start', limit: 2 })).toEqual([
      '… 2 earlier entries omitted',
      expect.stringMatching(/^== mark "m" /),
      expect.stringMatching(/^#3 /),
      expect.stringMatching(/^#4 /),
    ]);
  });
});

describe('omit', () => {
  test('by type name, predicate or a mix; a note counts what was left out', async ({ world, transport }) => {
    await sweepChannels(transport);
    await deviceQuery(transport);
    const byName = frameSection(world, { omit: ['GET_CHANNEL', 'CHANNEL_INFO'] });
    expect(byName).toEqual([
      '… 80 frames omitted (omit: GET_CHANNEL ×40, CHANNEL_INFO ×40)',
      expect.stringMatching(/^#81 .* DEVICE_QUERY /),
      expect.stringMatching(/^#82 .* DEVICE_INFO /),
    ]);
    expect(frameSection(world, { omit: (e) => e.type.includes('CHANNEL') })).toEqual(byName);
    expect(frameSection(world, { omit: ['GET_CHANNEL', (e) => e.dir === 'out' && e.kind === 'response'] })).toEqual([
      '… 81 frames omitted (omit: GET_CHANNEL ×40, CHANNEL_INFO ×40, DEVICE_INFO ×1)',
      expect.stringMatching(/^#81 .* DEVICE_QUERY /),
    ]);
    expect(frameSection(world, { omit: 'DEVICE_INFO' })[0]).toBe('… 1 frame omitted (omit: DEVICE_INFO ×1)');
    expect(frameSection(world, { omit: 'NOTHING_LIKE_THIS' })).toEqual(frameSection(world));
    expect(frameSection(world, { omit: [] })).toEqual(frameSection(world));
  });

  test('omit, then collapse, then limit; marks still apply', async ({ world, radio, transport }) => {
    await deviceQuery(transport);
    radio.frameLog.mark();
    await sweepChannels(transport);
    await deviceQuery(transport);
    expect(frameSection(world, { omit: 'DEVICE_INFO', limit: 2 })).toEqual([
      "… 2 frames before the latest mark hidden (since: 'start' shows them)",
      expect.stringMatching(/^== mark /),
      '… 1 frame omitted (omit: DEVICE_INFO ×1)',
      '… 2 earlier entries omitted',
      expect.stringMatching(/^#5–#82 .*GET_CHANNEL → CHANNEL_INFO ×39/),
      expect.stringMatching(/^#83 .* DEVICE_QUERY /),
    ]);
  });

  test('the on-air log and warnings are not filtered', async ({ world, transport }) => {
    await deviceQuery(transport);
    world.companion({ name: 'Alice' }).advert();
    world.warn('alice', 'odd');
    const text = formatTranscript(world, { omit: () => true });
    expect(text).toContain(
      '--- radio "Base" frames (2) ---\n… 2 frames omitted (omit: DEVICE_QUERY ×1, DEVICE_INFO ×1)\n(none)\n--- on air (1) ---\n#1 ',
    );
    expect(text).toContain('--- warnings (1) ---\n@');
  });
});

describe('formatFrameLogLines', () => {
  test('renders a frame log on its own, defaults as in formatTranscript', async ({ radio, transport }) => {
    expect(formatFrameLogLines(radio.frameLog)).toEqual(['(none)']);
    await sweepChannels(transport);
    expect(formatFrameLogLines(radio.frameLog)).toHaveLength(3);
    expect(formatFrameLogLines(radio.frameLog, { collapse: false })).toHaveLength(80);
  });
});

describe('header time', () => {
  test("the clock's now by default; `at` replaces it", async ({ world }) => {
    await world.advance('3s');
    const now = world.clock.now();
    expect(formatTranscript(world).split('\n')[0]).toBe(
      `meshcore-mock-radio transcript: seed 1, profile fw-1.19, clock virtual @${now}`,
    );
    expect(formatTranscript(world, { at: 42 }).split('\n')[0]).toBe(
      'meshcore-mock-radio transcript: seed 1, profile fw-1.19, clock virtual @42',
    );
  });
});

describe('fixture options', () => {
  test('mergeTestOptions merges transcript objects field by field', () => {
    const omit = ['GET_CHANNEL'];
    expect(mergeTestOptions({ transcript: { limit: 40, omit } }, { transcript: { since: 'start' } })).toEqual({
      transcript: { limit: 40, omit, since: 'start' },
    });
    expect(mergeTestOptions({ transcript: { collapse: false } }, { transcript: false })).toEqual({ transcript: false });
  });
});

describe('a real client handshake (meshcore-ts)', () => {
  const sessionTest = createMockRadioTest({ clock: 'vitest' });

  sessionTest(
    'the 40-slot channel sweep is one line and the frames after the mark are all that shows',
    async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, { snr: 8, rssi: -80 });
      radio.knows(alice);
      const session = new MeshCoreSession({ transport });
      session.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(session.getSyncProgress().phase).toBe('done');
      try {
        const handshake = frameSection(world, { collapse: false }).length;
        expect(handshake).toBeGreaterThan(90);
        const collapsed = frameSection(world);
        expect(collapsed.length).toBeLessThan(20);
        expect(collapsed).toContainEqual(
          expect.stringMatching(/ GET_CHANNEL → CHANNEL_INFO ×39 \(channelIdx 1–39, name "",/),
        );

        radio.frameLog.mark('handshake done');
        await world.play((s) => s.dm({ from: alice, text: 'psst' }).wait('2s'));
        const after = frameSection(world);
        expect(after[0]).toBe(`… ${handshake} frames before the latest mark hidden (since: 'start' shows them)`);
        expect(after.join('\n')).toContain('"text":"psst"');
        expect(after.join('\n')).not.toContain('GET_CHANNEL');
      } finally {
        session.stop();
      }
    },
  );
});
