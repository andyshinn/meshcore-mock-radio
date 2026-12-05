/**
 * TCP server: real sockets on 127.0.0.1, a fake RadioLink, and meshcore-ts as the client-side oracle
 * (`Transports.createTcp` + `SerialDeframer`). Radio-side clock is virtual (only the `delay` fault uses it).
 */
import { createConnection, Socket } from 'node:net';
import { Transports } from '@andyshinn/meshcore-ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { DEFAULT_MAX_BUFFERED_BYTES, encodeClientSerialFrame, listenTcp } from '../../src/transports/tcp.js';
import type { TcpConnectionInfo, TcpListenOptions, TcpServerHandle } from '../../src/transports/types.js';
import { fromHex, toHex } from '../../src/util/bytes.js';
import { FakeLink, u8, waitFor } from './helpers.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function server(opts: Partial<TcpListenOptions> = {}, link = new FakeLink(new VirtualClock())) {
  const handle = await listenTcp(link, { port: 0, ...opts });
  cleanups.push(() => handle.close());
  return { link, handle, clock: link.clock as VirtualClock };
}

/** Raw socket client: records the byte stream and the number of 'data' events. */
interface RawClient {
  socket: Socket;
  bytes: number[];
  dataEvents: number;
  closed: boolean;
  frames(): Uint8Array[];
}

async function rawClient(handle: TcpServerHandle): Promise<RawClient> {
  const before = handle.connections.length;
  const socket = createConnection({ host: handle.host, port: handle.port });
  socket.setNoDelay(true);
  const c: RawClient = {
    socket,
    bytes: [],
    dataEvents: 0,
    closed: false,
    frames: () => new Transports.SerialDeframer().push(Uint8Array.from(c.bytes)),
  };
  socket.on('data', (d: Uint8Array) => {
    c.dataEvents++;
    c.bytes.push(...d);
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    c.closed = true;
  });
  cleanups.push(() => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  await waitFor(() => handle.connections.length > before || c.closed);
  return c;
}

function write(socket: Socket, bytes: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => socket.write(bytes, (err) => (err ? reject(err) : resolve())));
}

describe('listenTcp', () => {
  it('listens on an ephemeral port and reports host/port', async () => {
    const { handle } = await server();
    expect(handle.kind).toBe('tcp');
    expect(handle.host).toBe('127.0.0.1');
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.connections).toEqual([]);
  });

  it('rejects when the port is taken', async () => {
    const { handle } = await server();
    await expect(listenTcp(new FakeLink(), { port: handle.port })).rejects.toThrow(/EADDRINUSE/);
  });

  it('accepts a client: attach with a deterministic id, remote address, reply framed with ">"', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    expect(link.attached.map((a) => a.id)).toEqual(['tcp-1']);
    expect(handle.connections[0]?.connection.id).toBe('tcp-1');
    expect(handle.connections[0]?.remoteAddress).toMatch(/127\.0\.0\.1/);
    expect(handle.connections[0]?.remotePort).toBe(c.socket.localPort);

    await write(c.socket, fromHex('3c0200' + '1601')); // golden client bytes
    await waitFor(() => c.bytes.length >= 5);
    expect(toHex(link.handled[0]?.bytes as Uint8Array)).toBe('1601');
    expect(toHex(Uint8Array.from(c.bytes))).toBe('3e0200' + '9601'); // golden radio bytes
  });

  it('re-assembles split client writes and handles coalesced frames in order', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    const one = encodeClientSerialFrame(fromHex('0103000000000000006d63636c69'));
    for (const b of one) await write(c.socket, u8(b)); // byte by byte
    const many = Uint8Array.from([
      ...encodeClientSerialFrame(u8(0x04)),
      ...encodeClientSerialFrame(u8(0x05, 1)),
      ...encodeClientSerialFrame(u8(0x06, 2, 2)),
    ]);
    await write(c.socket, many); // coalesced
    await waitFor(() => link.handled.length === 4 && c.frames().length === 4);
    expect(link.handled.map((h) => toHex(h.bytes))).toEqual(['0103000000000000006d63636c69', '04', '0501', '060202']);
    expect(c.frames().map(toHex)).toEqual(['8103000000000000006d63636c69', '84', '8501', '860202']);
  });

  it('hands frames to handleFrame one at a time per socket', async () => {
    const { link, handle, clock } = await server();
    const order: string[] = [];
    link.handler = async (bytes, conn) => {
      order.push(`start ${bytes[0]}`);
      await clock.sleep(10);
      order.push(`end ${bytes[0]}`);
      conn.write(u8(bytes[0] ?? 0));
    };
    const c = await rawClient(handle);
    await write(c.socket, Uint8Array.from([...encodeClientSerialFrame(u8(1)), ...encodeClientSerialFrame(u8(2))]));
    await waitFor(() => order.length === 1);
    await clock.advance(10);
    await waitFor(() => order.length === 3);
    expect(order).toEqual(['start 1', 'end 1', 'start 2']);
    await clock.advance(10);
    await waitFor(() => c.frames().length === 2);
    expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('multiple clients: replies go to the requester, pushes fan out to all', async () => {
    const { link, handle } = await server();
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    expect(handle.connections.map((x) => x.connection.id)).toEqual(['tcp-1', 'tcp-2']);
    await write(b.socket, encodeClientSerialFrame(u8(0x07)));
    await waitFor(() => b.frames().length === 1);
    expect(link.handled[0]?.conn).toBe('tcp-2');
    link.push(u8(0x83)); // PUSH_CODE_MSG_WAITING
    await waitFor(() => a.frames().length === 1 && b.frames().length === 2);
    expect(a.frames()).toEqual([u8(0x83)]);
    expect(b.frames()).toEqual([u8(0x87), u8(0x83)]);
  });

  it('does not write frames over MAX_FRAME_SIZE (fw: helpers-ArduinoSerialInterface.cpp:25-28)', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    link.push(new Uint8Array(177).fill(1));
    link.push(u8(0x88));
    await waitFor(() => c.bytes.length >= 4);
    expect(c.frames()).toEqual([u8(0x88)]);
  });

  it('client disconnect detaches once and removes the connection', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    c.socket.destroy();
    await waitFor(() => link.detached.length === 1);
    expect(link.detached).toEqual([{ id: 'tcp-1', reason: 'closed by client' }]);
    expect(handle.connections).toEqual([]);
    expect(link.attached[0]?.open).toBe(false);
  });

  it('radio-side close destroys the socket', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    handle.connections[0]?.connection.close('reboot');
    await waitFor(() => c.closed);
    expect(link.detached).toEqual([{ id: 'tcp-1', reason: 'reboot' }]);
  });

  it('a rejected handleFrame is recorded in errors and closes only that connection', async () => {
    const { link, handle } = await server();
    link.handler = (bytes) => {
      if (bytes[0] === 0xee) throw new Error('strict: nope');
    };
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    await write(a.socket, encodeClientSerialFrame(u8(0xee)));
    await waitFor(() => a.closed);
    expect(handle.errors).toHaveLength(1);
    expect((handle.errors[0] as Error).message).toBe('strict: nope');
    expect(link.detached).toEqual([{ id: 'tcp-1', reason: 'error: strict: nope' }]);
    expect(b.closed).toBe(false);
    expect(handle.connections.map((x) => x.connection.id)).toEqual(['tcp-2']);
  });

  it('close() stops listening, closes every client, detaches all; idempotent', async () => {
    const { link, handle } = await server();
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    await Promise.all([handle.close(), handle.close()]);
    await waitFor(() => a.closed && b.closed);
    expect(link.detached.map((d) => d.reason)).toEqual(['listener closed', 'listener closed']);
    const s = createConnection({ host: handle.host, port: handle.port });
    await expect(
      new Promise((resolve, reject) => {
        s.once('connect', resolve);
        s.once('error', reject);
      }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('listenTcp write back-pressure', () => {
  it('drops a connection whose unread backlog exceeds maxBufferedBytes (a stalled client cannot grow serve forever)', async () => {
    const { link, handle } = await server({ maxBufferedBytes: 64 * 1024 });
    const c = await rawClient(handle);
    c.socket.pause(); // stops reading: the kernel buffers fill, then Node's
    const conn = link.attached[0] as (typeof link.attached)[number];
    const frame = new Uint8Array(170).fill(0x5a);
    for (let batch = 0; batch < 2000 && conn.open; batch++) {
      for (let i = 0; i < 500 && conn.open; i++) conn.write(frame);
      await new Promise((r) => setImmediate(r));
    }
    expect(conn.open).toBe(false);
    expect(link.detached).toHaveLength(1);
    expect(link.detached[0]?.reason).toMatch(/^write buffer overflow \(\d+ bytes queued > 65536; client not reading\)$/);
    expect(handle.connections).toHaveLength(0);
  });

  it('a client that keeps reading is never dropped', async () => {
    const { link, handle } = await server({ maxBufferedBytes: 64 * 1024 });
    const c = await rawClient(handle);
    const frame = new Uint8Array(170).fill(0x5a);
    for (let batch = 0; batch < 20; batch++) {
      for (let i = 0; i < 100; i++) link.push(frame);
      await waitFor(() => c.bytes.length >= (batch + 1) * 100 * 173);
    }
    expect(link.detached).toEqual([]);
  });

  it('rejects a non-positive maxBufferedBytes; the default is DEFAULT_MAX_BUFFERED_BYTES', async () => {
    await expect(listenTcp(new FakeLink(), { port: 0, maxBufferedBytes: -1 })).rejects.toThrow(RangeError);
    expect(DEFAULT_MAX_BUFFERED_BYTES).toBe(1024 * 1024);
  });
});

describe('listenTcp faults', () => {
  it('refuse: accepts then destroys, never attaches; can be toggled live', async () => {
    const { link, handle } = await server({ faults: { refuse: true } });
    const c = await rawClient(handle);
    await waitFor(() => c.closed);
    expect(link.attached).toEqual([]);
    handle.faults.refuse = false;
    const d = await rawClient(handle);
    expect(d.closed).toBe(false);
    expect(link.attached.map((a) => a.id)).toEqual(['tcp-1']);
  });

  it('listener settings are copied to new connections; per-connection faults are independent', async () => {
    const { handle } = await server({ faults: { dropNext: 2, splitWrites: 3 } });
    await rawClient(handle);
    handle.faults.dropNext = 0;
    await rawClient(handle);
    expect(handle.connections.map((c) => c.faults.dropNext)).toEqual([2, 0]);
    expect(handle.connections.map((c) => c.faults.splitWrites)).toEqual([3, 3]);
    expect(handle.connections[0]?.faults.refuse).toBe(false);
  });

  it('dropNext / dropNextIn', async () => {
    const { link, handle } = await server({ faults: { dropNext: 1, dropNextIn: 1 } });
    const c = await rawClient(handle);
    await write(c.socket, encodeClientSerialFrame(u8(1))); // dropped inbound
    await write(c.socket, encodeClientSerialFrame(u8(2))); // reply dropped outbound
    await write(c.socket, encodeClientSerialFrame(u8(3)));
    await waitFor(() => c.frames().length === 1);
    expect(link.handled.map((h) => h.bytes[0])).toEqual([2, 3]);
    expect(link.droppedIn).toEqual([{ bytes: u8(1), conn: handle.connections[0]?.connection.id }]);
    expect(c.frames()).toEqual([u8(0x83)]);
  });

  it('dropNext and a disconnect discarding delayed frames call the writer back', async () => {
    const { link, handle } = await server({ faults: { dropNext: 1, delay: '1s' } });
    await rawClient(handle);
    const dropped: number[] = [];
    link.push(u8(0x90), () => dropped.push(0x90));
    expect(dropped).toEqual([0x90]);
    link.push(u8(0x91), () => dropped.push(0x91));
    expect(dropped).toEqual([0x90]);
    handle.connections[0]?.faults.disconnect();
    expect(dropped).toEqual([0x90, 0x91]);
  });

  it('delay holds radio→client frames on the radio clock, in order', async () => {
    const { link, handle, clock } = await server({ faults: { delay: '1s' } });
    const c = await rawClient(handle);
    const conn = handle.connections[0];
    link.push(u8(0x81));
    if (conn) conn.faults.delay = 0;
    link.push(u8(0x82));
    await new Promise((r) => setTimeout(r, 20));
    expect(c.bytes).toEqual([]);
    await clock.advance('1s');
    await waitFor(() => c.frames().length === 2);
    expect(c.frames()).toEqual([u8(0x81), u8(0x82)]);
  });

  it('replyTo: listener faults reach every connection (its own first); write(frame, fault) drops or delays', async () => {
    const { handle, clock } = await server();
    const c = await rawClient(handle);
    const info = handle.connections[0] as TcpConnectionInfo;
    const cmd = { type: 'GET_DEVICE_TIME' } as const;
    handle.faults.replyTo('GET_DEVICE_TIME', { delay: '1s' });
    info.faults.replyTo('GET_DEVICE_TIME', { drop: true });
    expect(info.connection.takeReplyFault?.(cmd)).toEqual({ drop: true });
    expect(info.connection.takeReplyFault?.(cmd)).toEqual({ delay: '1s' });
    expect(info.connection.takeReplyFault?.(cmd)).toBeUndefined();

    info.faults.dropNext = 1;
    info.connection.write(u8(0x81), { drop: true }); // replyTo drop: dropNext not consumed
    expect(info.faults.dropNext).toBe(1);
    info.faults.dropNext = 0;
    info.connection.write(u8(0x82), { delay: '1s' });
    info.connection.write(u8(0x83));
    await new Promise((r) => setTimeout(r, 20));
    expect(c.bytes).toEqual([]);
    await clock.advance('1s');
    await waitFor(() => c.frames().length === 2);
    expect(c.frames()).toEqual([u8(0x82), u8(0x83)]);
  });

  it('splitWrites sends each framed chunk in pieces the client must re-assemble', async () => {
    const { link, handle } = await server({ faults: { splitWrites: 2 } });
    const c = await rawClient(handle);
    // Count the server socket's writes (the peer may still coalesce reads: same process, same event loop).
    const sizes: number[] = [];
    const orig = Socket.prototype.write;
    const spy = vi.spyOn(Socket.prototype, 'write').mockImplementation(function (this: Socket, ...args: unknown[]) {
      if (this.localPort === handle.port) sizes.push((args[0] as Uint8Array).length);
      return (orig as (...a: unknown[]) => boolean).apply(this, args);
    });
    cleanups.push(() => spy.mockRestore());
    const big = Uint8Array.from({ length: 40 }, (_, i) => i);
    link.push(big);
    link.push(u8(0x99));
    await waitFor(() => c.frames().length === 2);
    expect(c.frames()).toEqual([big, u8(0x99)]);
    // 43 framed bytes → 21×2 + 1, then the 4-byte frame → 2×2.
    expect(sizes).toEqual([...Array(21).fill(2), 1, 2, 2]);
  });

  it('cutNext writes the first N bytes of the next frame, then closes (one-shot, after dropNext)', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    const conn = handle.connections[0];
    if (!conn) throw new Error('no connection');
    link.push(u8(0x81, 1, 2));
    await waitFor(() => c.frames().length === 1);
    conn.faults.dropNext = 1;
    conn.faults.cutNext = 3;
    link.push(u8(0x82)); // dropped: does not consume the cut
    link.push(u8(0x83, 4, 5, 6));
    link.push(u8(0x84)); // never written
    await waitFor(() => c.closed);
    expect(toHex(Uint8Array.from(c.bytes))).toBe('3e0300810102' + '3e0400');
    expect(c.frames()).toEqual([u8(0x81, 1, 2)]);
    expect(conn.faults.cutNext).toBe(0);
    expect(conn.connection.open).toBe(false);
    expect(link.detached).toEqual([{ id: 'tcp-1', reason: 'fault: cut' }]);
    expect(handle.connections).toEqual([]);
  });

  it('cutNext waits for earlier split writes and splits the cut bytes too', async () => {
    const { link, handle } = await server({ faults: { splitWrites: 2 } });
    const c = await rawClient(handle);
    const conn = handle.connections[0];
    if (!conn) throw new Error('no connection');
    const big = Uint8Array.from({ length: 40 }, (_, i) => i);
    link.push(big);
    await Promise.resolve(); // big is now queued in 2-byte pieces, each waiting for the previous write
    conn.faults.cutNext = 5;
    link.push(u8(0x81, 1, 2, 3, 4, 5));
    await waitFor(() => c.closed);
    expect(c.frames()).toEqual([big]);
    expect(toHex(Uint8Array.from(c.bytes.slice(43)))).toBe('3e06008101');
    expect(link.detached.map((d) => d.reason)).toEqual(['fault: cut']);
  });

  it('cutNext reports the cut frame to onDropped with the byte count, and every frame behind it without', async () => {
    const { handle, clock } = await server({ faults: { splitWrites: 2 } });
    const c = await rawClient(handle);
    const conn = handle.connections[0];
    if (!conn) throw new Error('no connection');
    const reports: [string, number | undefined][] = [];
    const report = (name: string) => (cutAfter?: number) => reports.push([name, cutAfter]);
    conn.connection.write(
      Uint8Array.from({ length: 40 }, (_, i) => i),
      undefined,
      report('big'),
    );
    await Promise.resolve(); // big is being split-written
    conn.faults.cutNext = 4;
    conn.connection.write(u8(0x81, 1, 2), undefined, report('cut'));
    conn.faults.delay = '1s';
    conn.connection.write(u8(0x82), undefined, report('delayed')); // still in the delivery queue at the cut
    await Promise.resolve(); // the cut frame was delivered: its bytes wait behind big's pieces
    expect(conn.connection.open).toBe(true);
    conn.connection.write(u8(0x83), undefined, report('late')); // written while the cut is pending
    await waitFor(() => c.closed);
    await clock.advance('1s');
    expect(reports).toEqual([
      ['delayed', undefined],
      ['late', undefined],
      ['cut', 4],
    ]);
    expect(c.bytes.length).toBe(43 + 4);
  });

  it('cutNext past the end of the frame writes the whole frame, then closes', async () => {
    const { handle } = await server();
    const c = await rawClient(handle);
    const conn = handle.connections[0];
    const reports: (number | undefined)[] = [];
    if (conn) conn.faults.cutNext = 1000;
    conn?.connection.write(u8(0x81, 1), undefined, (n) => reports.push(n));
    await waitFor(() => c.closed);
    expect(c.frames()).toEqual([u8(0x81, 1)]);
    expect(reports).toEqual([]); // delivered whole: not dropped
  });

  it('cutNext on the listener is copied to each new connection; reset() clears it; close() is not held open', async () => {
    const { link, handle } = await server({ faults: { cutNext: 1 } });
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    expect(handle.connections.map((c) => c.faults.cutNext)).toEqual([1, 1]);
    handle.connections[1]?.faults.reset();
    link.push(u8(0x81));
    await waitFor(() => a.closed && b.frames().length === 1);
    expect(a.bytes).toEqual([0x3e]);
    expect(b.closed).toBe(false);
    expect(handle.faults.cutNext).toBe(1); // the listener's default is not consumed
    // A reconnecting client gets a clean stream on its new connection.
    handle.faults.cutNext = 0;
    const d = await rawClient(handle);
    link.push(u8(0x82));
    await waitFor(() => d.frames().length === 1);
    expect(d.frames()).toEqual([u8(0x82)]);
    await handle.close();
  });

  it('per-connection disconnect() and listener disconnect() (= all)', async () => {
    const { link, handle } = await server();
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    const c = await rawClient(handle);
    handle.connections[0]?.faults.disconnect();
    await waitFor(() => a.closed);
    expect(b.closed).toBe(false);
    handle.faults.disconnect();
    await waitFor(() => b.closed && c.closed);
    expect(link.detached.map((d) => d.reason)).toEqual(['fault: disconnect', 'fault: disconnect', 'fault: disconnect']);
    // The listener itself keeps running.
    const d = await rawClient(handle);
    expect(d.closed).toBe(false);
  });
});

describe('oracle: meshcore-ts Transports.Tcp against our server', () => {
  it('connects, sends a raw frame, receives the reply and a push as whole frames', async () => {
    const { link, handle } = await server();
    // Fake radio: answer CMD_DEVICE_QUERY (0x16) with a canned RESP_CODE_DEVICE_INFO-shaped frame.
    link.handler = (bytes, conn) => {
      if (bytes[0] === 0x16) conn.write(fromHex('0d0e00000000'));
    };
    const t = Transports.createTcp({ host: handle.host, port: handle.port });
    cleanups.push(() => t.close());
    const states: string[] = [];
    const rx: Uint8Array[] = [];
    t.onStateChange((s) => states.push(s));
    t.onData((f) => rx.push(f));
    await t.connect();
    expect(t.getState()).toBe('connected');
    await waitFor(() => link.attached.length === 1);

    await t.send(u8(0x16, 0x03)); // CMD_DEVICE_QUERY, app target ver 3
    await waitFor(() => rx.length === 1);
    expect(link.handled.map((h) => toHex(h.bytes))).toEqual(['1603']);
    expect(rx).toEqual([fromHex('0d0e00000000')]);

    link.push(u8(0x83));
    await waitFor(() => rx.length === 2);
    expect(rx[1]).toEqual(u8(0x83));

    // Radio-side disconnect → meshcore-ts sees the socket close and goes idle.
    handle.faults.disconnect();
    await waitFor(() => t.getState() === 'idle');
    expect(states).toEqual(['connecting', 'connected', 'idle']);
  });

  it('meshcore-ts client goes idle after a mid-frame cut', async () => {
    const { link, handle } = await server();
    const t = Transports.createTcp({ host: handle.host, port: handle.port });
    cleanups.push(() => t.close());
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.connect();
    await waitFor(() => link.attached.length === 1);
    const conn = handle.connections[0];
    if (conn) conn.faults.cutNext = 3; // '>' + len16 arrive, the body never does
    link.push(u8(0x83, 1, 2));
    await waitFor(() => t.getState() === 'idle');
    expect(rx).toEqual([]);
    expect(link.detached.map((d) => d.reason)).toEqual(['fault: cut']);
  });

  it('meshcore-ts client re-assembles our split writes', async () => {
    const { link, handle } = await server({ faults: { splitWrites: 1 } });
    const t = Transports.createTcp({ host: handle.host, port: handle.port });
    cleanups.push(() => t.close());
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.connect();
    await waitFor(() => link.attached.length === 1);
    const frames = [u8(0x05, 1, 2, 3), new Uint8Array(176).fill(0xab), u8(0x83)];
    for (const f of frames) link.push(f);
    await waitFor(() => rx.length === 3);
    expect(rx).toEqual(frames);
  });
});
