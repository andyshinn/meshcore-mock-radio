/**
 * Frames a transport fault dropped are marked in the frame log (issue #28): `dropped` on the entry, per connection,
 * for `dropNext`, for delayed frames a disconnect discards, and for `dropNextIn` (logged but never dispatched).
 */
import { describe, expect, it } from 'vitest';
import { encodeCommand } from '../../src/codec/index.js';
import type { FrameLogEntry } from '../../src/radio/types.js';
import { droppedEverywhere, formatFrameLogEntry } from '../../src/testing/frameLog.js';
import { createWorld } from '../../src/world/createWorld.js';

function setup() {
  const world = createWorld({ seed: 1 });
  const radio = world.radio({ name: 'Base' });
  const alice = world.companion({ name: 'Alice' });
  return { world, radio, alice };
}

const DEVICE_QUERY = encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 });

describe('frame log: fault-dropped frames', () => {
  it('dropNext: the reply is logged with `dropped` and the transcript line says so', async () => {
    const { radio } = setup();
    const t = radio.connectInProcess({ faults: { dropNext: 1 } });
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.send(DEVICE_QUERY);
    expect(rx).toEqual([]);
    const reply = radio.frames.find((e) => e.dir === 'out');
    expect(reply).toMatchObject({ type: 'DEVICE_INFO', conns: ['in-process-1'], dropped: ['in-process-1'] });
    expect(formatFrameLogEntry(reply as FrameLogEntry)).toMatch(/ DEVICE_INFO \{.*\} \(dropped by fault: in-process-1\)$/);

    await t.send(DEVICE_QUERY);
    expect(rx).toHaveLength(1);
    const second = radio.frames.filter((e) => e.dir === 'out')[1];
    expect(second?.dropped).toBeUndefined();
    expect(formatFrameLogEntry(second as FrameLogEntry)).not.toContain('dropped');
  });

  it('the `frame` event already carries a synchronous drop', async () => {
    const { radio } = setup();
    const seen: (string[] | undefined)[] = [];
    radio.on('frame', (e) => {
      if (e.dir === 'out') seen.push(e.dropped && [...e.dropped]);
    });
    const t = radio.connectInProcess({ faults: { dropNext: 1 } });
    await t.send(DEVICE_QUERY);
    expect(seen).toEqual([['in-process-1']]);
  });

  it('a push written to two clients lists only the connection that dropped it', async () => {
    const { radio, alice } = setup();
    const a = radio.connectInProcess();
    const b = radio.connectInProcess();
    b.faults.dropNext = 10;
    radio.hears(alice);
    await Promise.resolve();
    const push = radio.frames.find((e) => e.type === 'ADVERT');
    expect(push).toMatchObject({ kind: 'push', conns: ['in-process-1', 'in-process-2'], dropped: ['in-process-2'] });
    expect(formatFrameLogEntry(push as FrameLogEntry)).toMatch(
      /\[in-process-1,in-process-2\] .*\(dropped by fault: in-process-2\)$/,
    );
    expect(a.getState()).toBe('connected');
  });

  it('delayed frames a disconnect discards are marked after they were logged', async () => {
    const { world, radio } = setup();
    const t = radio.connectInProcess({ faults: { delay: '1s' } });
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.send(DEVICE_QUERY);
    const reply = radio.frames.find((e) => e.dir === 'out');
    expect(reply?.type).toBe('DEVICE_INFO');
    expect(reply?.dropped).toBeUndefined();
    t.faults.disconnect();
    expect(reply?.dropped).toEqual(['in-process-1']);
    await world.advance('2s');
    expect(rx).toEqual([]);
  });

  it('dropNextIn: the command is logged decoded with `dropped`, but never dispatched', async () => {
    const { radio } = setup();
    const t = radio.connectInProcess({ faults: { dropNextIn: 1 } });
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.send(encodeCommand({ type: 'SET_ADVERT_NAME', name: 'Renamed' }));
    expect(rx).toEqual([]);
    expect(radio.name).toBe('Base');
    expect(radio.frames).toHaveLength(1);
    const entry = radio.frames[0];
    expect(entry).toMatchObject({
      dir: 'in',
      kind: 'command',
      type: 'SET_ADVERT_NAME',
      frame: { type: 'SET_ADVERT_NAME', name: 'Renamed' },
      conns: ['in-process-1'],
      dropped: ['in-process-1'],
    });
    expect(formatFrameLogEntry(entry as FrameLogEntry)).toMatch(
      / in {2}\[in-process-1\] command SET_ADVERT_NAME .*\(dropped by fault: in-process-1\)$/,
    );
  });

  it('dropNextIn: an undecodable frame is logged as UNKNOWN with its decode error and `dropped`', async () => {
    const { radio } = setup();
    const t = radio.connectInProcess({ faults: { dropNextIn: 1 } });
    await t.send(Uint8Array.of(0xfe));
    expect(radio.frames).toHaveLength(1);
    expect(radio.frames[0]).toMatchObject({ type: 'UNKNOWN', frame: undefined, dropped: ['in-process-1'] });
    expect(radio.frames[0]?.error).toEqual(expect.any(String));
  });

  it('dropNextIn: expectCommand ignores the dropped command and resolves with the next one', async () => {
    const { radio } = setup();
    const t = radio.connectInProcess({ faults: { dropNextIn: 1 } });
    let settled = false;
    const got = radio.expectCommand('DEVICE_QUERY').finally(() => {
      settled = true;
    });
    await t.send(DEVICE_QUERY);
    await Promise.resolve();
    expect(settled).toBe(false);
    await t.send(DEVICE_QUERY);
    await expect(got).resolves.toMatchObject({ type: 'DEVICE_QUERY' });
    expect(radio.frames.map((e) => [e.dir, e.type, e.dropped])).toEqual([
      ['in', 'DEVICE_QUERY', ['in-process-1']],
      ['in', 'DEVICE_QUERY', undefined],
      ['out', 'DEVICE_INFO', undefined],
    ]);
  });
});

describe('frame log: faults.replyTo (#25) and fault drops', () => {
  const TIME = encodeCommand({ type: 'GET_DEVICE_TIME' });

  it('a replyTo drop is a fault drop: `dropped` lists the connection, one marker, dropNext untouched', async () => {
    const { radio } = setup();
    const t = radio.connectInProcess({ faults: { dropNext: 1 } });
    t.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.send(TIME);
    expect(t.faults.dropNext).toBe(1);
    const reply = radio.frames.find((e) => e.dir === 'out') as FrameLogEntry;
    expect(reply).toMatchObject({ type: 'CURR_TIME', fault: { drop: true }, dropped: ['in-process-1'] });
    expect(droppedEverywhere(reply)).toBe(true);
    const line = formatFrameLogEntry(reply);
    expect(line).toMatch(/ CURR_TIME \{.*\} \(dropped by fault: in-process-1\)$/);
    expect(line.match(/fault/g)).toHaveLength(1);
    expect(rx).toEqual([]);
  });

  it('a replyTo delay that is delivered is marked delayed, not dropped', async () => {
    const { world, radio } = setup();
    const t = radio.connectInProcess();
    t.faults.replyTo('GET_DEVICE_TIME', { delay: '7s' });
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.send(TIME);
    await world.advance('7s');
    expect(rx).toHaveLength(1);
    const reply = radio.frames.find((e) => e.dir === 'out') as FrameLogEntry;
    expect(reply.dropped).toBeUndefined();
    expect(formatFrameLogEntry(reply)).toMatch(/ CURR_TIME \{.*\} \(delayed by fault: 7s\)$/);
  });

  it('a replyTo-delayed reply a disconnect discards is marked dropped as well, in the same marker', async () => {
    const { world, radio } = setup();
    const t = radio.connectInProcess();
    t.faults.replyTo('GET_DEVICE_TIME', { delay: '7s' });
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.send(TIME);
    const reply = radio.frames.find((e) => e.dir === 'out') as FrameLogEntry;
    expect(reply.dropped).toBeUndefined();
    await world.advance('3s');
    t.faults.disconnect();
    expect(reply).toMatchObject({ fault: { delay: '7s' }, dropped: ['in-process-1'] });
    expect(formatFrameLogEntry(reply)).toMatch(/ \(delayed by fault: 7s; dropped by fault: in-process-1\)$/);
    await world.advance('10s');
    expect(rx).toEqual([]);
  });

  it('dropNextIn wins over an armed replyTo: the dropped command does not take it', async () => {
    const { radio } = setup();
    const t = radio.connectInProcess({ faults: { dropNextIn: 1 } });
    t.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    await t.send(TIME); // dropped inbound: never handled, so the replyTo stays armed
    await t.send(TIME); // handled: its reply is the one dropped
    await t.send(TIME);
    expect(radio.frames.map((e) => [e.dir, e.type, e.dropped])).toEqual([
      ['in', 'GET_DEVICE_TIME', ['in-process-1']],
      ['in', 'GET_DEVICE_TIME', undefined],
      ['out', 'CURR_TIME', ['in-process-1']],
      ['in', 'GET_DEVICE_TIME', undefined],
      ['out', 'CURR_TIME', undefined],
    ]);
  });
});
