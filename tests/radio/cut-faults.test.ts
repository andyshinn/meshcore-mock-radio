/**
 * `faults.cutNext` (issue #27) end to end: a MockRadio on a virtual-clock World over a real TCP socket. The cut frame
 * and the frames queued behind it are marked in the frame log (#28), and the cut waits for a `faults.replyTo` (#25)
 * delay and is not used up by a `faults.replyTo` drop.
 */
import { createConnection, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeCommand } from '../../src/codec/index.js';
import type { MockRadio } from '../../src/radio/radio.js';
import type { FrameLogEntry } from '../../src/radio/types.js';
import { droppedEverywhere, formatFrameLogEntry } from '../../src/testing/frameLog.js';
import { encodeClientSerialFrame } from '../../src/transports/tcp.js';
import type { TcpConnectionInfo } from '../../src/transports/types.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { World } from '../../src/world/world.js';
import { waitFor } from '../transports/helpers.js';

let current: World | undefined;
const sockets: Socket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await current?.stop();
  current = undefined;
});

const TIME = encodeClientSerialFrame(encodeCommand({ type: 'GET_DEVICE_TIME' }));
const QUERY = encodeClientSerialFrame(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));

interface RawClient {
  socket: Socket;
  bytes: number[];
  closed: boolean;
}

async function rig() {
  const world = createWorld({ seed: 27 });
  current = world;
  const radio: MockRadio = world.radio({ name: 'Base' });
  const handle = await radio.listen({ tcp: 0 });
  const tcp = handle.tcp;
  if (!tcp) throw new Error('no tcp listener');
  const socket = createConnection({ host: tcp.host, port: tcp.port });
  sockets.push(socket);
  const c: RawClient = { socket, bytes: [], closed: false };
  socket.on('data', (d: Uint8Array) => c.bytes.push(...d));
  socket.on('error', () => {});
  socket.on('close', () => {
    c.closed = true;
  });
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  await waitFor(() => tcp.connections.length === 1);
  const conn = tcp.connections[0] as TcpConnectionInfo;
  const outs = () => radio.frames.filter((e) => e.dir === 'out');
  return { world, radio, c, conn, outs };
}

describe('faults.cutNext (#27) in the frame log', () => {
  it('the cut reply is marked cut (and dropped) with the byte count; the client gets just those bytes', async () => {
    const { radio, c, conn, outs } = await rig();
    conn.faults.cutNext = 3;
    c.socket.write(TIME);
    await waitFor(() => c.closed);
    expect(c.bytes).toHaveLength(3);
    expect(c.bytes[0]).toBe(0x3e);
    const reply = outs()[0] as FrameLogEntry;
    expect(reply).toMatchObject({ type: 'CURR_TIME', dropped: ['tcp-1'], cut: [{ conn: 'tcp-1', bytes: 3 }] });
    expect(droppedEverywhere(reply)).toBe(true);
    const line = formatFrameLogEntry(reply);
    expect(line).toMatch(/ CURR_TIME \{.*\} \(cut by fault: tcp-1 after 3 bytes\)$/);
    expect(line).not.toContain('dropped');
    expect(radio.frames.filter((e) => e.dir === 'in').map((e) => e.dropped)).toEqual([undefined]);
  });

  it('cutNext ≥ the framed length delivers the whole frame: not marked', async () => {
    const { c, conn, outs } = await rig();
    conn.faults.cutNext = 1000;
    c.socket.write(TIME);
    await waitFor(() => c.closed);
    const reply = outs()[0] as FrameLogEntry;
    expect(c.bytes).toHaveLength(reply.bytes.length + 3);
    expect(reply.dropped).toBeUndefined();
    expect(reply.cut).toBeUndefined();
  });

  it('a replyTo drop does not use up the cut; the next reply is cut', async () => {
    const { c, conn, outs } = await rig();
    conn.faults.cutNext = 3;
    conn.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    c.socket.write(TIME);
    await waitFor(() => outs().length === 1);
    expect(conn.faults.cutNext).toBe(3);
    expect(conn.connection.open).toBe(true);
    c.socket.write(QUERY);
    await waitFor(() => c.closed);
    expect(c.bytes).toHaveLength(3);
    expect(outs().map((e) => [e.type, e.dropped, e.cut])).toEqual([
      ['CURR_TIME', ['tcp-1'], undefined],
      ['DEVICE_INFO', ['tcp-1'], [{ conn: 'tcp-1', bytes: 3 }]],
    ]);
    expect(outs().map((e) => formatFrameLogEntry(e).replace(/^.*\} /, ''))).toEqual([
      '(dropped by fault: tcp-1)',
      '(cut by fault: tcp-1 after 3 bytes)',
    ]);
  });

  it('a replyTo delay is waited out first; the frame queued behind the cut one is marked dropped', async () => {
    const { world, c, conn, outs } = await rig();
    conn.faults.cutNext = 5;
    conn.faults.replyTo('GET_DEVICE_TIME', { delay: '7s' });
    c.socket.write(TIME);
    await waitFor(() => outs().length === 1);
    c.socket.write(QUERY); // its reply waits behind the late one
    await waitFor(() => outs().length === 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(c.bytes).toEqual([]);
    expect(conn.faults.cutNext).toBe(5);
    await world.advance('7s');
    await waitFor(() => c.closed);
    expect(c.bytes).toHaveLength(5);
    const [time, info] = outs() as [FrameLogEntry, FrameLogEntry];
    expect(time).toMatchObject({ fault: { delay: '7s' }, dropped: ['tcp-1'], cut: [{ conn: 'tcp-1', bytes: 5 }] });
    expect(formatFrameLogEntry(time)).toMatch(/ \(delayed by fault: 7s; cut by fault: tcp-1 after 5 bytes\)$/);
    expect(info).toMatchObject({ type: 'DEVICE_INFO', dropped: ['tcp-1'] });
    expect(info.cut).toBeUndefined();
    expect(formatFrameLogEntry(info)).toMatch(/ \(dropped by fault: tcp-1\)$/);
  });
});

describe('formatFrameLogEntry: cut marker', () => {
  it('lists cut connections once, after the ones dropped some other way', () => {
    const e: FrameLogEntry = {
      seq: 4,
      at: 0,
      dir: 'out',
      kind: 'push',
      type: 'ADVERT',
      frame: undefined,
      bytes: Uint8Array.of(0x80),
      conns: ['tcp-1', 'tcp-2', 'tcp-3'],
      dropped: ['tcp-2', 'tcp-1', 'tcp-3'],
      cut: [
        { conn: 'tcp-1', bytes: 3 },
        { conn: 'tcp-3', bytes: 1 },
      ],
    };
    expect(formatFrameLogEntry(e)).toBe(
      '#4 @0 out [tcp-1,tcp-2,tcp-3] push ADVERT 0x80 (dropped by fault: tcp-2; cut by fault: tcp-1 after 3 bytes, tcp-3 after 1 bytes)',
    );
  });
});
