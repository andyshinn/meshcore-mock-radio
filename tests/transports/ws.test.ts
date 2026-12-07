/**
 * WebSocket server (docs/M3-CONTRACTS.md §7.1): real sockets on 127.0.0.1, a fake RadioLink (radio clock virtual —
 * only the `delay` fault uses it), raw `ws` clients and our `connectWsClient` helper. meshcore-ts' serial framing
 * (`Transports.encodeSerialFrame` / `SerialDeframer`) is the oracle for `'serial'` framing.
 */
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { Transports } from '@andyshinn/meshcore-ts';
import { afterEach, describe, expect, it } from 'vitest';
import { type RawData, WebSocket } from 'ws';
import { VirtualClock } from '../../src/clock/virtual.js';
import { encodeClientSerialFrame } from '../../src/transports/tcp.js';
import type { ClientConnection, WsConnectionInfo, WsListenOptions, WsServerHandle } from '../../src/transports/types.js';
import { connectWsClient, listenWs } from '../../src/transports/ws.js';
import { fromHex, toHex } from '../../src/util/bytes.js';
import { FakeLink, u8, waitFor } from './helpers.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function server(opts: Partial<WsListenOptions> = {}, link = new FakeLink(new VirtualClock())) {
  const handle = await listenWs(link, { port: 0, ...opts });
  cleanups.push(() => handle.close());
  return { link, handle, clock: link.clock as VirtualClock };
}

/** Raw `ws` client: records every message (bytes) and the close code. */
interface RawClient {
  ws: WebSocket;
  messages: Uint8Array[];
  closeCode?: number;
  closed: boolean;
  send(bytes: Uint8Array | string): Promise<void>;
  /** Serial framing: re-assembled radio frames over all messages (meshcore-ts SerialDeframer). */
  serialFrames(): Uint8Array[];
}

function toU8(d: RawData): Uint8Array {
  return Array.isArray(d) ? new Uint8Array(Buffer.concat(d)) : new Uint8Array(d as ArrayBuffer);
}

async function rawClient(handle: WsServerHandle, url = handle.url): Promise<RawClient> {
  const before = handle.connections.length;
  const ws = new WebSocket(url);
  const c: RawClient = {
    ws,
    messages: [],
    closed: false,
    send: (bytes) => new Promise((resolve, reject) => ws.send(bytes, (err) => (err ? reject(err) : resolve()))),
    serialFrames: () => {
      const total = c.messages.reduce((n, m) => n + m.length, 0);
      const all = new Uint8Array(total);
      let off = 0;
      for (const m of c.messages) {
        all.set(m, off);
        off += m.length;
      }
      return new Transports.SerialDeframer().push(all);
    },
  };
  ws.on('message', (d: RawData) => c.messages.push(toU8(d)));
  ws.on('error', () => {});
  ws.on('close', (code: number) => {
    c.closed = true;
    c.closeCode = code;
  });
  cleanups.push(() => ws.terminate());
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await waitFor(() => handle.connections.length > before || c.closed);
  return c;
}

function httpStatus(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('listenWs (frame framing)', () => {
  it('listens on an ephemeral port and reports host/port/url/framing', async () => {
    const { handle } = await server();
    expect(handle.kind).toBe('ws');
    expect(handle.host).toBe('127.0.0.1');
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.url).toBe(`ws://127.0.0.1:${handle.port}/`);
    expect(handle.framing).toBe('frame');
    expect(handle.connections).toEqual([]);
  });

  it('rejects when the port is taken; rejects an unknown framing', async () => {
    const { handle } = await server();
    await expect(listenWs(new FakeLink(), { port: handle.port })).rejects.toThrow(/EADDRINUSE/);
    await expect(listenWs(new FakeLink(), { port: 0, framing: 'bogus' as never })).rejects.toThrow(/unknown framing/);
  });

  it('one binary message per frame both ways; deterministic ids; remote address', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    expect(link.attached.map((a) => a.id)).toEqual(['ws-1']);
    expect(link.attached[0]?.kind).toBe('ws');
    expect(handle.connections[0]?.remoteAddress).toMatch(/127\.0\.0\.1/);
    expect(handle.connections[0]?.remotePort).toBeGreaterThan(0);

    await c.send(fromHex('1603'));
    await c.send(fromHex('0103000000000000006d63636c69'));
    await waitFor(() => c.messages.length === 2);
    expect(link.handled.map((h) => toHex(h.bytes))).toEqual(['1603', '0103000000000000006d63636c69']);
    expect(c.messages.map(toHex)).toEqual(['9603', '8103000000000000006d63636c69']);
  });

  it('hands frames to handleFrame one at a time per connection', async () => {
    const { link, handle, clock } = await server();
    const order: string[] = [];
    link.handler = async (bytes, conn) => {
      order.push(`start ${bytes[0]}`);
      await clock.sleep(10);
      order.push(`end ${bytes[0]}`);
      conn.write(u8(bytes[0] ?? 0));
    };
    const c = await rawClient(handle);
    await c.send(u8(1));
    await c.send(u8(2));
    await waitFor(() => order.length === 1);
    await clock.advance(10);
    await waitFor(() => order.length === 3);
    expect(order).toEqual(['start 1', 'end 1', 'start 2']);
    await clock.advance(10);
    await waitFor(() => c.messages.length === 2);
    expect(c.messages).toEqual([u8(1), u8(2)]);
  });

  it('multiple clients: replies go to the requester, pushes fan out to all', async () => {
    const { link, handle } = await server();
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    expect(handle.connections.map((x) => x.connection.id)).toEqual(['ws-1', 'ws-2']);
    await b.send(u8(0x07));
    await waitFor(() => b.messages.length === 1);
    expect(link.handled[0]?.conn).toBe('ws-2');
    link.push(u8(0x83));
    await waitFor(() => a.messages.length === 1 && b.messages.length === 2);
    expect(a.messages).toEqual([u8(0x83)]);
    expect(b.messages).toEqual([u8(0x87), u8(0x83)]);
  });

  it('drops text, empty and > 176-byte messages with a warning; never writes > 176-byte frames', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    await c.send('hello');
    await c.send(new Uint8Array(0));
    await c.send(new Uint8Array(177).fill(1));
    await c.send(new Uint8Array(176).fill(2));
    await waitFor(() => link.handled.length === 1);
    expect(link.handled[0]?.bytes.length).toBe(176);
    expect(link.warnings).toEqual([
      'ws ws-1: text message dropped (binary messages only)',
      'ws ws-1: empty frame dropped',
      'ws ws-1: 177-byte frame dropped (> MAX_FRAME_SIZE 176)',
    ]);
    link.push(new Uint8Array(177));
    link.push(u8(0x88));
    await waitFor(() => c.messages.length === 2);
    expect(c.messages[1]).toEqual(u8(0x88));
  });

  it('a strict-mode warn() throw is recorded and closes the connection (1011)', async () => {
    const link = new FakeLink(new VirtualClock());
    link.warn = () => {
      throw new Error('strict: dropped');
    };
    const { handle } = await server({}, link);
    const c = await rawClient(handle);
    await c.send('text');
    await waitFor(() => c.closed);
    expect(c.closeCode).toBe(1011);
    expect((handle.errors[0] as Error).message).toBe('strict: dropped');
  });

  it('client disconnect detaches once and removes the connection', async () => {
    const { link, handle } = await server();
    const c = await rawClient(handle);
    c.ws.close();
    await waitFor(() => link.detached.length === 1);
    expect(link.detached).toEqual([{ id: 'ws-1', reason: 'closed by client' }]);
    expect(handle.connections).toEqual([]);
    expect(link.attached[0]?.open).toBe(false);
  });

  it('radio-side close sends a normal close (1000) with the reason', async () => {
    const { link, handle } = await server();
    let reason = '';
    const c = await rawClient(handle);
    c.ws.on('close', (_code: number, r: Buffer) => {
      reason = r.toString();
    });
    handle.connections[0]?.connection.close('reboot');
    await waitFor(() => c.closed);
    expect(c.closeCode).toBe(1000);
    expect(reason).toBe('reboot');
    expect(link.detached).toEqual([{ id: 'ws-1', reason: 'reboot' }]);
  });

  it('a rejected handleFrame is recorded in errors and closes only that connection (1011)', async () => {
    const { link, handle } = await server();
    link.handler = (bytes) => {
      if (bytes[0] === 0xee) throw new Error('strict: nope');
    };
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    await a.send(u8(0xee));
    await waitFor(() => a.closed);
    expect(a.closeCode).toBe(1011);
    expect((handle.errors[0] as Error).message).toBe('strict: nope');
    expect(link.detached).toEqual([{ id: 'ws-1', reason: 'error: strict: nope' }]);
    expect(b.closed).toBe(false);
    expect(handle.connections.map((x) => x.connection.id)).toEqual(['ws-2']);
  });

  it('close() closes every client with 1001, detaches all, stops listening; idempotent', async () => {
    const { link, handle } = await server();
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    await Promise.all([handle.close(), handle.close()]);
    await waitFor(() => a.closed && b.closed);
    expect([a.closeCode, b.closeCode]).toEqual([1001, 1001]);
    expect(link.detached.map((d) => d.reason)).toEqual(['listener closed', 'listener closed']);
    await expect(connectWsClient(handle.url, { timeoutMs: 1000 })).rejects.toThrow(/ECONNREFUSED/);
  });

  it('close() does not wait for a peer that never answers the close frame (frozen tab, paused debugger)', async () => {
    const { link, handle } = await server();
    // A raw TCP client that completes the upgrade, reads, and never replies to the close frame.
    const sock = createConnection({ host: '127.0.0.1', port: handle.port });
    cleanups.push(() => sock.destroy());
    let rx = Buffer.alloc(0);
    sock.on('data', (d: Buffer) => {
      rx = Buffer.concat([rx, d]);
    });
    sock.on('error', () => {});
    const ended = new Promise<void>((resolve) => sock.once('end', () => resolve()));
    await new Promise<void>((resolve) => sock.once('connect', () => resolve()));
    sock.write(
      'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    await waitFor(() => rx.includes('101 Switching Protocols') && link.attached.length === 1);
    const t0 = performance.now();
    await handle.close(); // used to hang for ws's 30 s closeTimeout
    expect(performance.now() - t0).toBeLessThan(2000);
    await ended; // FIN after the close frame
    // The 1001 close frame went out first: opcode 0x88, then the code.
    const at = rx.indexOf(Buffer.from([0x88]), rx.indexOf('\r\n\r\n') + 4);
    expect(at).toBeGreaterThan(0);
    expect(rx.readUInt16BE(at + 2)).toBe(1001);
    expect(link.detached.map((d) => d.reason)).toEqual(['listener closed']);
  });

  /** Raw TCP client that completes the upgrade and then stops reading (paused): its unread frames back up. */
  async function pausedPeer(handle: WsServerHandle, link: FakeLink) {
    const sock = createConnection({ host: '127.0.0.1', port: handle.port });
    cleanups.push(() => sock.destroy());
    let rx = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      rx = Buffer.concat([rx, d]);
    };
    sock.on('data', onData);
    sock.on('error', () => {});
    await new Promise<void>((resolve) => sock.once('connect', () => resolve()));
    sock.write(
      'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    await waitFor(() => rx.includes('101 Switching Protocols') && link.attached.length === 1);
    sock.off('data', onData);
    sock.pause();
    return link.attached[0] as ClientConnection;
  }

  /** Flood `conn` with max-size frames until `stop()` holds (yielding so the kernel buffers fill). */
  async function flood(conn: ClientConnection, stop: () => boolean): Promise<void> {
    const frame = new Uint8Array(170).fill(0x5a);
    for (let batch = 0; batch < 2000 && !stop(); batch++) {
      for (let i = 0; i < 500 && conn.open; i++) conn.write(frame);
      await new Promise((r) => setImmediate(r));
    }
  }

  it('close() is prompt even when a peer that stopped reading leaves a write backlog (no 30 s ws close timeout)', async () => {
    const { link, handle } = await server({ maxBufferedBytes: 1 << 30 });
    const conn = await pausedPeer(handle, link);
    // The server-side net.Socket under ws: flood until Node itself holds a backlog the kernel will not take.
    const raw = (handle.connections[0] as unknown as { socket: { _socket: import('node:net').Socket } }).socket._socket;
    await flood(conn, () => raw.writableNeedDrain && raw.writableLength > 256 * 1024);
    expect(raw.writableNeedDrain).toBe(true);
    const t0 = performance.now();
    await handle.close(); // socket.end() never reached 'finish' here: ws destroyed it only after its 30 s timeout
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(link.detached.map((d) => d.reason)).toEqual(['listener closed']);
  });

  it('drops a connection whose unread backlog exceeds maxBufferedBytes', async () => {
    const { link, handle } = await server({ maxBufferedBytes: 64 * 1024 });
    const conn = await pausedPeer(handle, link);
    await flood(conn, () => !conn.open);
    expect(conn.open).toBe(false);
    expect(link.detached).toHaveLength(1);
    expect(link.detached[0]?.reason).toMatch(/^write buffer overflow \(\d+ bytes queued > 65536; client not reading\)$/);
    expect(handle.connections).toHaveLength(0);
  });

  it('rejects a non-positive maxBufferedBytes', async () => {
    await expect(listenWs(new FakeLink(), { port: 0, maxBufferedBytes: 0 })).rejects.toThrow(RangeError);
  });

  it('path: only that path upgrades (404 otherwise); plain HTTP gets 426', async () => {
    const { link, handle } = await server({ path: 'radio' });
    expect(handle.url).toBe(`ws://127.0.0.1:${handle.port}/radio`);
    await expect(connectWsClient(`ws://127.0.0.1:${handle.port}/other`)).rejects.toThrow(/HTTP 404/);
    const c = await rawClient(handle, `${handle.url}?x=1`);
    expect(c.closed).toBe(false);
    expect(link.attached).toHaveLength(1);
    expect(await httpStatus(handle.port, '/radio')).toBe(426);
  });
});

describe('listenWs (serial framing)', () => {
  it('re-assembles frames split across and joined within messages; replies are ">"-framed', async () => {
    const { link, handle } = await server({ framing: 'serial' });
    expect(handle.framing).toBe('serial');
    const c = await rawClient(handle);
    const one = Transports.encodeSerialFrame(fromHex('0103000000000000006d63636c69')); // client '<' framing;
    for (const b of one) await c.send(u8(b)); // byte by byte
    await c.send(
      Uint8Array.from([...encodeClientSerialFrame(u8(0x04)), ...encodeClientSerialFrame(u8(0x05, 1)), 0x3c, 0x01]),
    );
    await c.send(u8(0x00, 0x06));
    await waitFor(() => link.handled.length === 4 && c.serialFrames().length === 4);
    expect(link.handled.map((h) => toHex(h.bytes))).toEqual(['0103000000000000006d63636c69', '04', '0501', '06']);
    expect(c.serialFrames().map(toHex)).toEqual(['8103000000000000006d63636c69', '84', '8501', '86']);
    // Each radio frame is one message unless splitWrites is set.
    expect(toHex(c.messages[1] as Uint8Array)).toBe('3e010084');
  });

  it('splitWrites spreads each framed chunk over several messages', async () => {
    const { link, handle } = await server({ framing: 'serial', faults: { splitWrites: 2 } });
    const c = await rawClient(handle);
    const big = Uint8Array.from({ length: 40 }, (_, i) => i);
    link.push(big);
    link.push(u8(0x99));
    await waitFor(() => c.serialFrames().length === 2);
    expect(c.serialFrames()).toEqual([big, u8(0x99)]);
    expect(c.messages.map((m) => m.length)).toEqual([...Array(21).fill(2), 1, 2, 2]);
  });

  it('cutNext sends the first N bytes of the next framed chunk, then drops the socket (1006)', async () => {
    const { link, handle } = await server({ framing: 'serial' });
    const c = await rawClient(handle);
    const conn = handle.connections[0];
    if (!conn) throw new Error('no connection');
    link.push(u8(0x81));
    await waitFor(() => c.messages.length === 1);
    conn.faults.cutNext = 4;
    link.push(u8(0x82, 1, 2, 3));
    link.push(u8(0x83)); // never sent
    await waitFor(() => c.closed);
    expect(c.messages.map(toHex)).toEqual(['3e010081', '3e040082']);
    expect(c.closeCode).toBe(1006);
    expect(conn.faults.cutNext).toBe(0);
    expect(link.detached).toEqual([{ id: 'ws-1', reason: 'fault: cut' }]);
    expect(handle.connections).toEqual([]);
  });

  it('cutNext reports the cut frame to onDropped with the byte count, the frame behind it without', async () => {
    const { handle } = await server({ framing: 'serial' });
    const c = await rawClient(handle);
    const conn = handle.connections[0];
    if (!conn) throw new Error('no connection');
    const reports: [string, number | undefined][] = [];
    conn.faults.cutNext = 4;
    conn.connection.write(u8(0x81, 1, 2), undefined, (n) => reports.push(['cut', n]));
    conn.connection.write(u8(0x82), undefined, (n) => reports.push(['behind', n]));
    await waitFor(() => c.closed);
    expect(reports).toEqual([
      ['cut', 4],
      ['behind', undefined],
    ]);
  });

  it('cutNext bytes are split by splitWrites', async () => {
    const { link, handle } = await server({ framing: 'serial', faults: { splitWrites: 2, cutNext: 5 } });
    const c = await rawClient(handle);
    link.push(u8(0x81, 1, 2, 3));
    await waitFor(() => c.closed);
    expect(c.messages.map(toHex)).toEqual(['3e04', '0081', '01']);
  });

  it('connectWsClient in serial mode round-trips whole frames', async () => {
    const { link, handle } = await server({ framing: 'serial', faults: { splitWrites: 1 } });
    const t = await connectWsClient(handle.url, { framing: 'serial' });
    cleanups.push(() => t.close());
    const rx: Uint8Array[] = [];
    t.onData((f) => rx.push(f));
    await t.send(u8(0x16, 0x03));
    await waitFor(() => rx.length === 1);
    expect(link.handled.map((h) => toHex(h.bytes))).toEqual(['1603']);
    expect(rx).toEqual([u8(0x96, 0x03)]);
  });
});

describe('listenWs faults', () => {
  it('refuse: upgrade answered with HTTP 503, never attaches; can be toggled live', async () => {
    const { link, handle } = await server({ faults: { refuse: true } });
    await expect(connectWsClient(handle.url)).rejects.toThrow(/HTTP 503/);
    expect(await httpStatus(handle.port, '/', { Connection: 'Upgrade', Upgrade: 'websocket' })).toBe(503);
    expect(link.attached).toEqual([]);
    handle.faults.refuse = false;
    const c = await rawClient(handle);
    expect(c.closed).toBe(false);
    expect(link.attached.map((a) => a.id)).toEqual(['ws-1']);
  });

  it('listener settings are copied to new connections; per-connection faults are independent', async () => {
    const { handle } = await server({ faults: { dropNext: 2, delay: '1s' } });
    await rawClient(handle);
    handle.faults.dropNext = 0;
    await rawClient(handle);
    expect(handle.connections.map((c) => c.faults.dropNext)).toEqual([2, 0]);
    expect(handle.connections.map((c) => c.faults.delay)).toEqual(['1s', '1s']);
    expect(handle.connections[0]?.faults.refuse).toBe(false);
  });

  it('dropNext / dropNextIn', async () => {
    const { link, handle } = await server({ faults: { dropNext: 1, dropNextIn: 1 } });
    const c = await rawClient(handle);
    await c.send(u8(1)); // dropped inbound
    await c.send(u8(2)); // reply dropped outbound
    await c.send(u8(3));
    await waitFor(() => c.messages.length === 1);
    expect(link.handled.map((h) => h.bytes[0])).toEqual([2, 3]);
    expect(link.droppedIn).toEqual([{ bytes: u8(1), conn: handle.connections[0]?.connection.id }]);
    expect(c.messages).toEqual([u8(0x83)]);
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
    expect(c.messages).toEqual([]);
    await clock.advance('1s');
    await waitFor(() => c.messages.length === 2);
    expect(c.messages).toEqual([u8(0x81), u8(0x82)]);
  });

  it('replyTo: listener faults reach every connection (its own first); write(frame, fault) drops or delays', async () => {
    const { handle, clock } = await server();
    const c = await rawClient(handle);
    const info = handle.connections[0] as WsConnectionInfo;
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
    expect(c.messages).toEqual([]);
    await clock.advance('1s');
    await waitFor(() => c.messages.length === 2);
    expect(c.messages).toEqual([u8(0x82), u8(0x83)]);
  });

  it("cutNext is ignored with 'frame' framing and left set", async () => {
    const { link, handle } = await server({ faults: { cutNext: 1 } });
    const c = await rawClient(handle);
    link.push(u8(0x81, 1));
    await waitFor(() => c.messages.length === 1);
    expect(c.messages).toEqual([u8(0x81, 1)]);
    expect(handle.connections[0]?.faults.cutNext).toBe(1);
    expect(c.closed).toBe(false);
  });

  it('per-connection disconnect() and listener disconnect() drop sockets abruptly (1006)', async () => {
    const { link, handle } = await server();
    const a = await rawClient(handle);
    const b = await rawClient(handle);
    const c = await rawClient(handle);
    handle.connections[0]?.faults.disconnect();
    await waitFor(() => a.closed);
    expect(a.closeCode).toBe(1006);
    expect(b.closed).toBe(false);
    handle.faults.disconnect();
    await waitFor(() => b.closed && c.closed);
    expect(link.detached.map((d) => d.reason)).toEqual(['fault: disconnect', 'fault: disconnect', 'fault: disconnect']);
    const d = await rawClient(handle);
    expect(d.closed).toBe(false);
  });
});

describe('connectWsClient', () => {
  it('is a meshcore-ts-shaped Transport: states, single onData callback, send', async () => {
    const { link, handle } = await server();
    const t = await connectWsClient(handle.url);
    cleanups.push(() => t.close());
    const states: string[] = [];
    t.onStateChange((s) => states.push(s));
    expect(t.getState()).toBe('connected');
    const first: Uint8Array[] = [];
    const rx: Uint8Array[] = [];
    t.onData((f) => first.push(f));
    t.onData((f) => rx.push(f)); // replaces
    await waitFor(() => link.attached.length === 1);
    await t.send(u8(0x16, 0x03));
    await waitFor(() => rx.length === 1);
    link.push(u8(0x83));
    await waitFor(() => rx.length === 2);
    expect(rx).toEqual([u8(0x96, 0x03), u8(0x83)]);
    expect(first).toEqual([]);

    handle.faults.disconnect();
    await waitFor(() => t.getState() === 'idle');
    expect(states).toEqual(['idle']);
    expect(t.closeCode).toBe(1006);
    await expect(t.send(u8(1))).rejects.toThrow(/not connected/);
  });

  it('close() resolves after the close handshake; idempotent', async () => {
    const { link, handle } = await server();
    const t = await connectWsClient(handle.url);
    await waitFor(() => link.attached.length === 1);
    await Promise.all([t.close(), t.close()]);
    expect(t.getState()).toBe('idle');
    expect(t.closeCode).toBe(1000);
    await waitFor(() => link.detached.length === 1);
    await t.close();
  });
});
