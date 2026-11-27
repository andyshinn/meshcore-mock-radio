/** Helpers for serve / CLI tests: fixture paths, raw TCP client (meshcore-ts SerialDeframer as the oracle), polling. */
import { createConnection, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Transports } from '@andyshinn/meshcore-ts';
import { encodeClientSerialFrame } from '../../src/transports/tcp.js';

export const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
export const fixture = (name: string) => `${FIXTURES}${name}`;

export const u8 = (...b: number[]) => Uint8Array.from(b);

/** Poll `cond` once per event-loop turn (real I/O) until true or `timeoutMs` elapses. */
export async function waitFor(cond: () => boolean, timeoutMs = 3000, what = 'condition'): Promise<void> {
  const start = performance.now();
  while (!cond()) {
    if (performance.now() - start > timeoutMs) throw new Error(`waitFor: ${what} not met within ${timeoutMs} ms`);
    await new Promise((r) => setImmediate(r));
  }
}

export interface TcpClient {
  socket: Socket;
  closed: boolean;
  /** Complete radio→client frames so far. */
  frames(): Uint8Array[];
  send(frame: Uint8Array): Promise<void>;
  close(): void;
}

export async function tcpClient(port: number, host = '127.0.0.1'): Promise<TcpClient> {
  const socket = createConnection({ host, port });
  const deframer = new Transports.SerialDeframer();
  const frames: Uint8Array[] = [];
  const c: TcpClient = {
    socket,
    closed: false,
    frames: () => frames,
    send: (frame) =>
      new Promise((resolve, reject) =>
        socket.write(encodeClientSerialFrame(frame), (err) => (err ? reject(err) : resolve())),
      ),
    close: () => socket.destroy(),
  };
  socket.on('data', (d: Uint8Array) => frames.push(...deframer.push(new Uint8Array(d))));
  socket.on('error', () => {});
  socket.on('close', () => {
    c.closed = true;
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  return c;
}
