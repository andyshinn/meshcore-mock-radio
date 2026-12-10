/**
 * `faults.replyTo` (issue #25) end to end: a MockRadio on a virtual-clock World, driven over the in-process transport.
 * The fault targets the response frames of one command on one connection; pushes, other commands and other
 * connections are untouched, radio→client order is kept, and the frame log records what was faulted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { type Command, decodeFrame, encodeCommand, encodeFrame, type Frame } from '../../src/codec/index.js';
import { TXT_TYPE } from '../../src/constants/packet.js';
import type { MockRadio } from '../../src/radio/radio.js';
import { formatFrameLogEntry } from '../../src/testing/frameLog.js';
import type { InProcessTransport } from '../../src/transports/inProcess.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { World } from '../../src/world/world.js';

let current: World | undefined;
afterEach(async () => {
  await current?.stop();
  current = undefined;
});

const CODEC = { fwVerCode: 10, appTargetVer: 0, maxFrameSize: 176 };

interface Client {
  t: InProcessTransport;
  frames: Frame[];
  send(cmd: Command): Promise<void>;
}

function client(world: World, radio: MockRadio): Client {
  const t = radio.connectInProcess();
  const frames: Frame[] = [];
  const codec = { ...CODEC, fwVerCode: world.profile.fwVerCode };
  t.onData((b) => frames.push(decodeFrame(b, codec)));
  return { t, frames, send: (cmd) => t.send(encodeCommand(cmd, codec)) };
}

function rig() {
  const world = createWorld({ seed: 25 });
  current = world;
  const radio = world.radio({ name: 'Base' });
  const a = client(world, radio);
  return { world, radio, a, advance: (ms: number) => world.clock.advance(ms) };
}

const chan = (text: string, channelIdx = 0): Command => ({
  type: 'SEND_CHANNEL_TXT_MSG',
  txtType: TXT_TYPE.PLAIN,
  channelIdx,
  timestamp: 1_700_000_000,
  text,
});
const time: Command = { type: 'GET_DEVICE_TIME' };
const types = (frames: Frame[]) => frames.map((f) => f.type);

describe('faults.replyTo (#25)', () => {
  it('delay: only the matching command reply is late, once; the frame log marks it', async () => {
    const { radio, a, advance } = rig();
    a.t.faults.replyTo('SEND_CHANNEL_TXT_MSG', { delay: '7s' });
    await a.send(time); // another command: unaffected
    expect(types(a.frames)).toEqual(['CURR_TIME']);
    await a.send(chan('a'));
    expect(types(a.frames)).toEqual(['CURR_TIME']);
    await advance(6999);
    expect(types(a.frames)).toEqual(['CURR_TIME']);
    await advance(1);
    expect(types(a.frames)).toEqual(['CURR_TIME', 'OK']);
    await a.send(chan('b')); // one-shot
    expect(types(a.frames)).toEqual(['CURR_TIME', 'OK', 'OK']);

    const outs = radio.frames.filter((e) => e.dir === 'out');
    expect(outs.map((e) => e.fault)).toEqual([undefined, { delay: '7s' }, undefined]);
    expect(formatFrameLogEntry(outs[1] as (typeof outs)[number])).toMatch(/response OK .* \(delayed by fault: 7s\)$/);
  });

  it('delay keeps radio→client order: later replies wait behind the late one', async () => {
    const { a, advance } = rig();
    a.t.faults.replyTo('SEND_CHANNEL_TXT_MSG', { delay: 500 });
    await a.send(chan('a'));
    await a.send(time);
    expect(a.frames).toEqual([]);
    await advance(500);
    expect(types(a.frames)).toEqual(['OK', 'CURR_TIME']);
  });

  it('drop + where (alias name): only the matching command loses its reply; the log shows the drop', async () => {
    const { radio, a } = rig();
    a.t.faults.replyTo('SEND_CHAN_TXT_MSG', { drop: true }, { text: 'a' });
    await a.send(chan('b'));
    await a.send(chan('a'));
    await a.send(chan('a'));
    expect(types(a.frames)).toEqual(['OK', 'OK']);
    const outs = radio.frames.filter((e) => e.dir === 'out');
    expect(outs.map((e) => [e.type, e.conns, e.fault])).toEqual([
      ['OK', [a.t.connection.id], undefined],
      ['OK', [a.t.connection.id], { drop: true }],
      ['OK', [a.t.connection.id], undefined],
    ]);
    expect(formatFrameLogEntry(outs[1] as (typeof outs)[number])).toMatch(/ \(dropped by fault: in-process-1\)$/);
  });

  it('a field predicate or asymmetric matcher in `where` stays armed on a miss and fires on the first hit', async () => {
    const { a } = rig();
    a.t.faults.replyTo('SEND_CHANNEL_TXT_MSG', { drop: true }, { text: (t) => t.startsWith('x'), channelIdx: 0 });
    await a.send(chan('a'));
    await a.send(chan('xy', 1));
    await a.send(chan('xy'));
    await a.send(chan('xz'));
    expect(types(a.frames)).toEqual(['OK', 'OK', 'OK']);
    a.t.faults.replyTo('SEND_CHANNEL_TXT_MSG', { drop: true }, { text: expect.stringMatching(/^q/) });
    await a.send(chan('a'));
    await a.send(chan('qq'));
    expect(types(a.frames)).toEqual(['OK', 'OK', 'OK', 'OK']);
  });

  it('a predicate `where` works like expectCommand matchers', async () => {
    const { a } = rig();
    a.t.faults.replyTo('SEND_CHANNEL_TXT_MSG', { drop: true }, (cmd) => cmd.text.startsWith('x'));
    await a.send(chan('a'));
    await a.send(chan('xy'));
    expect(types(a.frames)).toEqual(['OK']);
  });

  it('covers ERR replies too, and does not consume dropNext', async () => {
    const { a } = rig();
    a.t.faults.replyTo('SEND_CHANNEL_TXT_MSG', { drop: true });
    a.t.faults.dropNext = 1;
    await a.send(chan('a', 7)); // bad channel → ERR NOT_FOUND, dropped by replyTo
    expect(a.t.faults.dropNext).toBe(1);
    await a.send(time); // dropNext takes this one
    await a.send(time);
    expect(types(a.frames)).toEqual(['CURR_TIME']);
  });

  it('pushes written while handling the command are not affected', async () => {
    const { radio, a, advance } = rig();
    radio.handlers = {
      ...radio.handlers,
      GET_DEVICE_TIME: (_cmd, ctx) => {
        ctx.push({ type: 'MSG_WAITING' });
        ctx.reply({ type: 'CURR_TIME', epochSecs: 1 });
      },
    };
    a.t.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    await a.send(time);
    expect(types(a.frames)).toEqual(['MSG_WAITING']);
    a.t.faults.replyTo('GET_DEVICE_TIME', { delay: '1s' });
    await a.send(time);
    expect(types(a.frames)).toEqual(['MSG_WAITING', 'MSG_WAITING']);
    await advance(1000);
    expect(types(a.frames)).toEqual(['MSG_WAITING', 'MSG_WAITING', 'CURR_TIME']);
  });

  it('applies to the arming connection only', async () => {
    const { world, radio, a } = rig();
    const b = client(world, radio);
    a.t.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    await b.send(time);
    expect(types(b.frames)).toEqual(['CURR_TIME']);
    await a.send(time);
    await a.send(time);
    expect(types(a.frames)).toEqual(['CURR_TIME']);
  });

  it('several armed faults fire in arming order, one per command', async () => {
    const { a, advance } = rig();
    a.t.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    a.t.faults.replyTo('GET_DEVICE_TIME', { delay: 100 });
    await a.send(time);
    await a.send(time);
    expect(a.frames).toEqual([]);
    await advance(100);
    expect(types(a.frames)).toEqual(['CURR_TIME']);
  });

  it('the returned function disarms it before it fires; reset() disarms everything', async () => {
    const { a } = rig();
    const disarm = a.t.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    disarm();
    await a.send(time);
    a.t.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    a.t.faults.reset();
    await a.send(time);
    disarm(); // no-op once gone
    expect(types(a.frames)).toEqual(['CURR_TIME', 'CURR_TIME']);
  });

  it('a throwing `where` predicate is a radio warning once; the reply is not faulted and the matcher is disarmed', async () => {
    const { radio, a } = rig();
    const warnings: string[] = [];
    radio.on('warning', (m) => warnings.push(m));
    a.t.faults.replyTo('GET_DEVICE_TIME', { drop: true }, () => {
      throw new Error('boom');
    });
    a.t.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    await a.send(time);
    expect(types(a.frames)).toEqual(['CURR_TIME']);
    await a.send(time); // the broken matcher no longer shadows the fault armed after it
    expect(types(a.frames)).toEqual(['CURR_TIME']);
    await a.send(time);
    expect(types(a.frames)).toEqual(['CURR_TIME', 'CURR_TIME']);
    expect(warnings).toEqual(['faults.replyTo matcher threw: boom']);
  });

  it('frames: drops only CONTACTS_START of a GET_CONTACTS reply; contacts and END_OF_CONTACTS still arrive (#75)', async () => {
    const { world, radio, a } = rig();
    radio.knows(world.companion({ name: 'Alice' }), world.companion({ name: 'Bob' }));
    a.t.faults.replyTo('GET_CONTACTS', { drop: true, frames: ['CONTACTS_START'] });
    await a.send({ type: 'GET_CONTACTS' });
    expect(types(a.frames)).toEqual(['CONTACT', 'CONTACT', 'END_OF_CONTACTS']);
    await a.send({ type: 'GET_CONTACTS' }); // one-shot
    expect(types(a.frames).slice(3)).toEqual(['CONTACTS_START', 'CONTACT', 'CONTACT', 'END_OF_CONTACTS']);

    const outs = radio.frames.filter((e) => e.dir === 'out').slice(0, 4);
    expect(outs.map((e) => [e.type, e.fault, e.dropped])).toEqual([
      ['CONTACTS_START', { drop: true, frames: ['CONTACTS_START'] }, [a.t.connection.id]],
      ['CONTACT', undefined, undefined],
      ['CONTACT', undefined, undefined],
      ['END_OF_CONTACTS', undefined, undefined],
    ]);
    expect(formatFrameLogEntry(outs[0] as (typeof outs)[number])).toMatch(/ \(dropped by fault: in-process-1\)$/);
  });

  it('frames: drops END_OF_CONTACTS only, or delays every frame of the listed types', async () => {
    const { world, radio, a, advance } = rig();
    radio.knows(world.companion({ name: 'Alice' }), world.companion({ name: 'Bob' }));
    a.t.faults.replyTo('GET_CONTACTS', { drop: true, frames: ['END_OF_CONTACTS'] });
    await a.send({ type: 'GET_CONTACTS' });
    expect(types(a.frames)).toEqual(['CONTACTS_START', 'CONTACT', 'CONTACT']);

    a.frames.length = 0;
    a.t.faults.replyTo('GET_CONTACTS', { delay: '2s', frames: ['CONTACT', 'CONTACT'] });
    await a.send({ type: 'GET_CONTACTS' });
    expect(types(a.frames)).toEqual(['CONTACTS_START']); // END_OF_CONTACTS waits behind the late contacts
    await advance(2000);
    expect(types(a.frames)).toEqual(['CONTACTS_START', 'CONTACT', 'CONTACT', 'END_OF_CONTACTS']);
    const faulted = radio.frames.filter((e) => e.dir === 'out' && e.fault !== undefined).map((e) => e.type);
    expect(faulted).toEqual(['END_OF_CONTACTS', 'CONTACT', 'CONTACT']);
  });

  it('frames: editing a logged fault does not change how the rest of the reply is faulted', async () => {
    const { world, radio, a } = rig();
    radio.knows(world.companion({ name: 'Alice' }));
    radio.on('frame', (e) => {
      if (e.fault !== undefined) delete (e.fault as { frames?: unknown }).frames;
    });
    a.t.faults.replyTo('GET_CONTACTS', { drop: true, frames: ['CONTACTS_START'] });
    await a.send({ type: 'GET_CONTACTS' });
    expect(types(a.frames)).toEqual(['CONTACT', 'END_OF_CONTACTS']);
  });

  it('frames: each name is read once, so the stored filter is the validated one', async () => {
    const { world, radio, a } = rig();
    radio.knows(world.companion({ name: 'Alice' }));
    let reads = 0;
    const frames = ['CONTACTS_START'];
    Object.defineProperty(frames, 0, { get: () => (reads++ === 0 ? 'CONTACTS_START' : 'MSG_WAITING') });
    a.t.faults.replyTo('GET_CONTACTS', { drop: true, frames: frames as never });
    await a.send({ type: 'GET_CONTACTS' });
    expect(types(a.frames)).toEqual(['CONTACT', 'END_OF_CONTACTS']);
  });

  it('frames: a reply with no frame of the listed types is not faulted, and the fault is still used up', async () => {
    const { a } = rig();
    a.t.faults.replyTo('SEND_CHANNEL_TXT_MSG', { drop: true, frames: ['ERR'] });
    await a.send(chan('a')); // OK, not ERR
    await a.send(chan('a', 250)); // ERR, but the fault already fired
    expect(types(a.frames)).toEqual(['OK', 'ERR']);
  });

  it('duplicate + frames: END_OF_CONTACTS arrives twice; the copy is its own log entry (#75)', async () => {
    const { world, radio, a } = rig();
    radio.knows(world.companion({ name: 'Alice' }));
    a.t.faults.replyTo('GET_CONTACTS', { duplicate: true, frames: ['END_OF_CONTACTS'] });
    await a.send({ type: 'GET_CONTACTS' });
    expect(types(a.frames)).toEqual(['CONTACTS_START', 'CONTACT', 'END_OF_CONTACTS', 'END_OF_CONTACTS']);
    expect(a.frames[3]).toEqual(a.frames[2]);
    await a.send({ type: 'GET_CONTACTS' }); // one-shot
    expect(types(a.frames).slice(4)).toEqual(['CONTACTS_START', 'CONTACT', 'END_OF_CONTACTS']);

    const outs = radio.frames.filter((e) => e.dir === 'out').slice(0, 4);
    expect(outs.map((e) => [e.type, e.conns, e.fault])).toEqual([
      ['CONTACTS_START', [a.t.connection.id], undefined],
      ['CONTACT', [a.t.connection.id], undefined],
      ['END_OF_CONTACTS', [a.t.connection.id], undefined],
      ['END_OF_CONTACTS', [a.t.connection.id], { duplicate: true, frames: ['END_OF_CONTACTS'] }],
    ]);
    expect(formatFrameLogEntry(outs[3] as (typeof outs)[number])).toMatch(/ \(duplicated by fault\)$/);
    expect(formatFrameLogEntry(outs[2] as (typeof outs)[number])).not.toMatch(/fault/);
  });

  it('duplicate without frames copies every response frame; each copy keeps order and the connection delay', async () => {
    const { a, advance } = rig();
    a.t.faults.delay = 100;
    a.t.faults.replyTo('GET_DEVICE_TIME', { duplicate: true });
    await a.send(time);
    await a.send(chan('a'));
    expect(a.frames).toEqual([]);
    await advance(100);
    expect(types(a.frames)).toEqual(['CURR_TIME', 'CURR_TIME', 'OK']);
  });

  it('duplicate: each copy is a frame on the link, so dropNext takes the original and the copy still arrives', async () => {
    const { radio, a } = rig();
    a.t.faults.replyTo('GET_DEVICE_TIME', { duplicate: true });
    a.t.faults.dropNext = 1;
    await a.send(time);
    expect(types(a.frames)).toEqual(['CURR_TIME']);
    const outs = radio.frames.filter((e) => e.dir === 'out');
    expect(outs.map((e) => [e.dropped, e.fault])).toEqual([
      [[a.t.connection.id], undefined],
      [undefined, { duplicate: true }],
    ]);
  });

  it('duplicate: a log listener on the original cannot change the copy, and a disconnect marks the copy dropped', async () => {
    const { radio, a } = rig();
    const sub = radio.on('frame', (e) => {
      if (e.dir === 'out' && e.type === 'CURR_TIME' && e.fault === undefined) e.bytes.fill(0, 1);
    });
    a.t.faults.replyTo('GET_DEVICE_TIME', { duplicate: true });
    await a.send(time);
    expect(a.frames).toHaveLength(2);
    expect(a.frames[1]).toEqual(a.frames[0]);
    const [orig, copy] = radio.frames.filter((e) => e.dir === 'out');
    expect(copy?.bytes).not.toBe(orig?.bytes);
    expect(copy?.frame).not.toBe(orig?.frame);
    sub();

    a.frames.length = 0;
    radio.on('frame', (e) => {
      if (e.dir === 'out' && e.fault === undefined) a.t.faults.disconnect();
    });
    a.t.faults.replyTo('GET_DEVICE_TIME', { duplicate: true });
    await a.send(time);
    expect(a.frames).toEqual([]);
    const outs = radio.frames.filter((e) => e.dir === 'out').slice(2);
    expect(outs.map((e) => [e.dropped, e.fault])).toEqual([
      [[a.t.connection.id], undefined],
      [[a.t.connection.id], { duplicate: true }],
    ]);
  });

  it('duplicate: the copy of a raw Buffer reply has its own bytes', async () => {
    const { radio, a } = rig();
    const raw = Buffer.from(encodeFrame({ type: 'CURR_TIME', epochSecs: 123 }, { ...CODEC, fwVerCode: 10 }));
    radio.handlers = { ...radio.handlers, GET_DEVICE_TIME: (_cmd, ctx) => ctx.reply(raw) };
    radio.on('frame', (e) => {
      if (e.dir === 'out' && e.fault === undefined) e.bytes.fill(0, 1);
    });
    a.t.faults.replyTo('GET_DEVICE_TIME', { duplicate: true });
    await a.send(time);
    // both delivered replies keep their bytes, even though the original's log entry was cleared
    expect(a.frames.slice(-2)).toEqual([
      { type: 'CURR_TIME', epochSecs: 123 },
      { type: 'CURR_TIME', epochSecs: 123 },
    ]);
    expect(radio.frames.filter((e) => e.dir === 'out').at(-1)?.frame).toEqual({ type: 'CURR_TIME', epochSecs: 123 });
  });

  it("duplicate: both entries are logged before the original's frame event runs", async () => {
    const { radio, a } = rig();
    const seen: (string | undefined)[][] = [];
    radio.on('frame', (e) => {
      if (e.dir === 'out' && e.type === 'CURR_TIME' && e.fault === undefined) {
        seen.push(radio.frames.slice(-2).map((f) => (f.fault === undefined ? f.type : `${f.type}+dup`)));
      }
    });
    a.t.faults.replyTo('GET_DEVICE_TIME', { duplicate: true });
    await a.send(time);
    expect(seen).toEqual([['CURR_TIME', 'CURR_TIME+dup']]);
  });

  it('duplicate only copies to the faulted connection', async () => {
    const { world, radio, a } = rig();
    const b = client(world, radio);
    a.t.faults.replyTo('GET_DEVICE_TIME', { duplicate: true });
    await b.send(time);
    await a.send(time);
    expect(types(a.frames)).toEqual(['CURR_TIME', 'CURR_TIME']);
    expect(types(b.frames)).toEqual(['CURR_TIME']);
  });

  it('rejects an unknown command, a bad fault or an invalid duration when armed', () => {
    const { a } = rig();
    const f = a.t.faults;
    expect(() => f.replyTo('NOPE' as never, { drop: true })).toThrow(/unknown command "NOPE"/);
    expect(() => f.replyTo('GET_DEVICE_TIME', {} as never)).toThrow(TypeError);
    expect(() => f.replyTo('GET_DEVICE_TIME', { drop: false } as never)).toThrow(TypeError);
    expect(() => f.replyTo('GET_DEVICE_TIME', { duplicate: 1 } as never)).toThrow(TypeError);
    expect(() => f.replyTo('GET_DEVICE_TIME', { delay: '7 parsecs' })).toThrow(TypeError);
    expect(() => f.replyTo('GET_CONTACTS', { drop: true, frames: [] })).toThrow(/non-empty array/);
    expect(() => f.replyTo('GET_CONTACTS', { drop: true, frames: 'CONTACT' as never })).toThrow(/non-empty array/);
    expect(() => f.replyTo('GET_CONTACTS', { drop: true, frames: ['NOPE' as never] })).toThrow(
      /"NOPE" is not a response frame/,
    );
    expect(() => f.replyTo('GET_CONTACTS', { drop: true, frames: ['MSG_WAITING' as never] })).toThrow(/not a response/);
  });
});
