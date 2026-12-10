/**
 * WebSocket transport (DESIGN §11, docs/M3-CONTRACTS.md §7.1): a `ws` server whose clients are `ClientConnection`s
 * of kind `'ws'` on a `RadioLink`, exactly like TCP (src/transports/tcp.ts) — per-connection sequential
 * `handleFrame`, replies to the requester, pushes to all, faults per listener and per connection.
 *
 * Firmware has no WebSocket interface; this models the bridges people put in front of a companion radio
 * (Wi-Fi/serial → WS gateways, browser apps). Two payload framings:
 * - `'frame'` (default): one binary message = one companion frame, both directions (like a BLE characteristic
 *   write / notify). Text messages, empty messages and frames longer than MAX_FRAME_SIZE (176,
 *   upstream src/helpers/BaseSerialInterface.h:5 @ companion-v1.18.0) are dropped with `link.warn` — the BLE
 *   interface likewise ignores over-long writes and refuses to notify over-long frames (upstream
 *   src/helpers/esp32/SerialBLEInterface.cpp:118-120, :167-171 @ companion-v1.18.0).
 * - `'serial'`: the companion serial framing (fw: helpers-ArduinoSerialInterface.cpp:24-73) carried inside binary
 *   messages, for bridges that forward the raw serial byte stream. Messages feed a `RadioSerialDeframer`, so frames
 *   may be split across, or joined within, messages. Radio frames are `encodeRadioSerialFrame`d; `splitWrites`
 *   spreads one framed chunk over several messages.
 *
 * Faults (src/transports/faults.ts): `refuse` → the upgrade is answered with HTTP 503; `disconnect()` drops the
 * socket abruptly (no close frame, client sees 1006); `dropNext` / `dropNextIn` / `delay` as for TCP. `'serial'` only:
 * `cutNext` sends the first N bytes of the next framed chunk, then drops the socket like `disconnect()` (reason
 * `'fault: cut'`).
 * `connectWsClient` is a client-side helper for tests / examples (a meshcore-ts `Ports.Transport`-shaped object).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import { COMPANION_LIMITS } from '../constants/companion.js';
import {
  connectionSettings,
  createFaults,
  frameDelayMs,
  OrderedDelivery,
  takeCut,
  takeDrop,
  takeReplyFault,
} from './faults.js';
import {
  encodeClientSerialFrame,
  encodeRadioSerialFrame,
  maxBufferedBytesOption,
  overflowReason,
  RadioSerialDeframer,
  SERIAL_FRAME_OUT,
} from './tcp.js';
import type {
  ClientConnection,
  Faults,
  OnDropped,
  RadioLink,
  ReplyFault,
  Transport,
  TransportState,
  WsConnectionInfo,
  WsFraming,
  WsListenOptions,
  WsServerHandle,
} from './types.js';

const MAX_FRAME_SIZE = COMPANION_LIMITS.MAX_FRAME_SIZE;
/** Largest WebSocket message accepted (bytes). Frame mode drops anything over 176 anyway. */
const MAX_PAYLOAD = 64 * 1024;
/**
 * How long ws waits for a peer's close reply before destroying the socket (ws's own default is 30 s). Bounds
 * `handle.close()` and per-connection closes when the peer has stopped reading.
 */
const CLOSE_TIMEOUT_MS = 1000;

/** RFC 6455 close codes used by the server. */
export const WS_CLOSE = {
  /** Radio-side close (reboot, `world.stop()`, `conn.close()`). */
  NORMAL: 1000,
  /** Listener closed (`handle.close()`). */
  GOING_AWAY: 1001,
  /** `handleFrame` rejected (strict-mode warning / internal error). */
  INTERNAL_ERROR: 1011,
} as const;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `ws` message payload → a fresh plain `Uint8Array` (never a pooled Buffer view). */
function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) {
    let len = 0;
    for (const d of data) len += d.length;
    const out = new Uint8Array(len);
    let off = 0;
    for (const d of data) {
      out.set(d, off);
      off += d.length;
    }
    return out;
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  return new Uint8Array(data);
}

/** Close reasons are limited to 123 UTF-8 bytes (RFC 6455 §5.5); keep it short and ASCII-safe. */
function closeReason(reason: string): string {
  const ascii = reason.replace(/[^\x20-\x7e]/g, '?');
  return ascii.length > 123 ? ascii.slice(0, 123) : ascii;
}

/** One upgraded WebSocket. */
class WsConnection implements WsConnectionInfo {
  readonly connection: ClientConnection;
  readonly faults: Faults;
  readonly remoteAddress?: string;
  readonly remotePort?: number;

  private isOpen = true;
  private readonly deframer: RadioSerialDeframer | undefined;
  private readonly delivery: OrderedDelivery;
  private inbound: Promise<void> = Promise.resolve();

  constructor(
    private readonly link: RadioLink,
    private readonly socket: WebSocket,
    req: IncomingMessage,
    private readonly framing: WsFraming,
    listenerFaults: Faults,
    private readonly onError: (err: unknown) => void,
    private readonly onClosed: (c: WsConnection) => void,
    private readonly maxBuffered: number,
  ) {
    this.remoteAddress = req.socket.remoteAddress;
    this.remotePort = req.socket.remotePort;
    this.deframer = framing === 'serial' ? new RadioSerialDeframer() : undefined;
    this.faults = createFaults(
      connectionSettings(listenerFaults),
      () => this.shutdown('fault: disconnect', 'abort'),
      listenerFaults,
    );
    this.delivery = new OrderedDelivery(link.clock, (bytes, onDropped) => this.send(bytes, onDropped));
    const self = this;
    this.connection = {
      id: link.allocConnectionId('ws'),
      kind: 'ws',
      get open() {
        return self.isOpen;
      },
      write: (frame, fault, onDropped) => this.radioWrite(frame, fault, onDropped),
      takeReplyFault: (command) => takeReplyFault(this.faults, command),
      close: (reason) => this.shutdown(reason ?? 'closed by radio', WS_CLOSE.NORMAL),
    };

    socket.on('message', (data: RawData, isBinary: boolean) => this.onMessage(data, isBinary));
    socket.on('error', () => {
      // 'close' always follows; protocol errors / resets are a normal way for a client to leave.
    });
    socket.on('close', () => this.shutdown('closed by client', 'none'));
    link.attach(this.connection);
  }

  /** Report a swallowed client-side problem; a strict-mode throw closes the connection like a rejected frame. */
  private warn(message: string, details?: unknown): boolean {
    try {
      this.link.warn?.(message, details);
      return true;
    } catch (err) {
      this.onError(err);
      this.shutdown(`error: ${errorMessage(err)}`, WS_CLOSE.INTERNAL_ERROR);
      return false;
    }
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (!this.isOpen) return;
    const bytes = toBytes(data);
    if (!isBinary) {
      this.warn(`ws ${this.connection.id}: text message dropped (binary messages only)`, { length: bytes.length });
      return;
    }
    let frames: Uint8Array[];
    if (this.deframer) {
      frames = this.deframer.push(bytes);
    } else {
      if (bytes.length === 0) {
        this.warn(`ws ${this.connection.id}: empty frame dropped`);
        return;
      }
      if (bytes.length > MAX_FRAME_SIZE) {
        this.warn(`ws ${this.connection.id}: ${bytes.length}-byte frame dropped (> MAX_FRAME_SIZE ${MAX_FRAME_SIZE})`, {
          length: bytes.length,
        });
        return;
      }
      frames = [bytes];
    }
    for (const frame of frames) {
      const dropped = takeDrop(this.faults, 'dropNextIn');
      // Per-connection sequencing: the next frame is handed over only after the previous handleFrame settled.
      this.inbound = this.inbound.then(async () => {
        if (!this.isOpen) return;
        try {
          if (dropped) await this.link.handleDroppedFrame?.(frame, this.connection);
          else await this.link.handleFrame(frame, this.connection);
        } catch (err) {
          this.onError(err);
          this.shutdown(`error: ${errorMessage(err)}`, WS_CLOSE.INTERNAL_ERROR);
        }
      });
    }
  }

  private radioWrite(frame: Uint8Array, fault?: ReplyFault, onDropped?: OnDropped): void {
    if (!this.isOpen) return;
    const delay = frameDelayMs(this.faults, fault);
    // faults.replyTo drop (dropNext is not consumed), then dropNext
    if (delay === undefined || takeDrop(this.faults, 'dropNext')) {
      onDropped?.();
      return;
    }
    // Same rule as the serial / BLE interfaces: oversize frames are silently not written
    // (fw: helpers-ArduinoSerialInterface.cpp:25-28; upstream src/helpers/esp32/SerialBLEInterface.cpp:167-171).
    if (this.framing === 'serial') {
      const framed = encodeRadioSerialFrame(frame);
      if (!framed) return;
      this.delivery.push(framed, delay, onDropped);
    } else {
      if (frame.length > MAX_FRAME_SIZE) return;
      // a plain copy even for a Buffer (whose `slice()` is a view sharing the logged bytes)
      this.delivery.push(new Uint8Array(frame), delay, onDropped);
    }
  }

  private send(bytes: Uint8Array, onDropped?: OnDropped): void {
    if (!this.isOpen || this.socket.readyState !== WebSocket.OPEN) return;
    const buffered = this.socket.bufferedAmount;
    if (buffered > this.maxBuffered) {
      // A close frame would only queue behind the backlog: drop the TCP socket.
      this.shutdown(overflowReason(buffered, this.maxBuffered), 'abort');
      return;
    }
    const cut = this.framing === 'serial' ? takeCut(this.faults) : 0;
    const out = cut > 0 ? bytes.subarray(0, cut) : bytes;
    const n = this.framing === 'serial' ? this.faults.splitWrites : 0;
    const pieces: Uint8Array[] = [];
    if (n > 0 && out.length > n) {
      for (let i = 0; i < out.length; i += n) pieces.push(out.subarray(i, i + n));
    } else {
      pieces.push(out);
    }
    // cutNext: drop the TCP socket like disconnect(), but only once the cut bytes are written (terminate() right away
    // would discard what Node has not yet handed to the kernel).
    const last = pieces.length - 1;
    pieces.forEach((piece, i) => {
      this.socket.send(piece, { binary: true }, cut > 0 && i === last ? () => this.socket.terminate() : undefined);
    });
    if (cut > 0) {
      if (out.length < bytes.length) onDropped?.(out.length);
      this.shutdown('fault: cut', 'none');
    }
  }

  /**
   * Close once. `code`: a close code → close handshake; `'abort'` → drop the TCP socket without a close frame;
   * `'none'` → leave the socket alone (the client already closed, or a `cutNext` terminates it once flushed).
   */
  shutdown(reason: string, code: number | 'abort' | 'none'): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.delivery.clear();
    this.deframer?.reset();
    if (code === 'abort') this.socket.terminate();
    else if (code !== 'none' && this.socket.readyState === WebSocket.OPEN) this.socket.close(code, closeReason(reason));
    this.onClosed(this);
    this.link.detach(this.connection, reason);
  }
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  if (socket.destroyed) return;
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: 0\r\n\r\n`);
}

function pathOf(url: string | undefined): string {
  const u = url ?? '/';
  const q = u.indexOf('?');
  return q >= 0 ? u.slice(0, q) : u;
}

function normalisePath(path: string | undefined): string | undefined {
  if (path === undefined || path === '') return undefined;
  return path.startsWith('/') ? path : `/${path}`;
}

function hostForUrl(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

/**
 * Start a WebSocket listener for `link`. `'frame'` framing: each binary message is one command frame (text
 * messages, empty and > 176-byte frames are dropped with a `link.warn`); each radio frame is one binary message.
 * `'serial'` framing: messages feed a `RadioSerialDeframer`; radio frames are `encodeRadioSerialFrame`d.
 * Resolves once listening; rejects on bind errors.
 *
 * Contract (mirrors `listenTcp`): each accepted upgrade → a `ClientConnection` (`link.allocConnectionId('ws')`),
 * `link.attach`; frames → `link.handleFrame` sequenced per connection (`dropNextIn` drops →
 * `link.handleDroppedFrame`; `replyTo` / `dropNext` drops and disconnect discards → the `write` caller's
 * `onDropped`); a rejected `handleFrame` is appended to `handle.errors` and closes that connection (code 1011).
 * Client close → `link.detach` once. `faults.refuse` →
 * HTTP 503; a `path` mismatch → HTTP 404; plain HTTP requests → 426. `handle.close()` stops listening, sends every
 * connection a 1001 close frame and then ends and destroys its socket without waiting for the peer's close reply; a
 * socket with a backlog the peer is not reading (`writableNeedDrain`) is destroyed at once (that peer loses the 1001
 * frame), and ws's close timeout is cut to 1 s, so an unresponsive client cannot hold `close()` open. A connection
 * whose unread backlog exceeds `maxBufferedBytes` is dropped. No timers of our own: `delay` uses `link.clock`.
 */
export function listenWs(link: RadioLink, opts: WsListenOptions): Promise<WsServerHandle> {
  const host = opts.host ?? '127.0.0.1';
  const framing: WsFraming = opts.framing ?? 'frame';
  if (framing !== 'frame' && framing !== 'serial') {
    return Promise.reject(new TypeError(`listenWs: unknown framing "${String(framing)}" (expected 'frame' or 'serial')`));
  }
  let maxBuffered: number;
  try {
    maxBuffered = maxBufferedBytesOption('listenWs', opts.maxBufferedBytes);
  } catch (err) {
    return Promise.reject(err);
  }
  const path = normalisePath(opts.path);
  const conns: WsConnection[] = [];
  const errors: unknown[] = [];
  const server: Server = createServer();
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: MAX_PAYLOAD,
    perMessageDeflate: false,
    // ws ≥ 8.23 passes it on to every accepted socket (lib/websocket-server.js:82, :401); @types/ws lacks it.
    ...{ closeTimeout: CLOSE_TIMEOUT_MS },
  });
  let closing: Promise<void> | undefined;
  /** Every upgraded TCP socket until it closes (also ones whose WS is mid close handshake). */
  const upgraded = new Set<Duplex>();

  const closeAll = (reason: string, code: number | 'abort') => {
    for (const c of [...conns]) c.shutdown(reason, code);
  };
  const faults = createFaults(opts.faults, () => closeAll('fault: disconnect', 'abort'));

  server.on('request', (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(426, { 'Content-Type': 'text/plain', Connection: 'close', Upgrade: 'websocket' });
    res.end('meshcore-mock-radio: WebSocket endpoint\n');
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {});
    upgraded.add(socket);
    socket.once('close', () => upgraded.delete(socket));
    if (closing || faults.refuse) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    if (path !== undefined && pathOf(req.url) !== path) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      if (closing || faults.refuse) {
        ws.terminate();
        return;
      }
      const conn = new WsConnection(
        link,
        ws,
        req,
        framing,
        faults,
        (err) => errors.push(err),
        (c) => {
          const i = conns.indexOf(c);
          if (i >= 0) conns.splice(i, 1);
        },
        maxBuffered,
      );
      if (conn.connection.open) conns.push(conn);
    });
  });

  return new Promise<WsServerHandle>((resolve, reject) => {
    const onListenError = (err: Error) => reject(err);
    server.once('error', onListenError);
    server.listen(opts.port, host, () => {
      server.off('error', onListenError);
      server.on('error', (err) => errors.push(err));
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : opts.port;
      const url = `ws://${hostForUrl(host)}:${port}${path ?? '/'}`;
      const handle: WsServerHandle = {
        kind: 'ws',
        host,
        port,
        url,
        framing,
        faults,
        get connections() {
          return [...conns];
        },
        errors,
        close() {
          if (!closing) {
            closing = new Promise<void>((done) => {
              server.close(() => done());
              closeAll('listener closed', WS_CLOSE.GOING_AWAY);
              // server.close() waits for every upgraded socket, and ws would wait up to its close timeout for a peer
              // that never answers the close frame (frozen tab, paused debugger): flush what was written (the 1001
              // close frame), send FIN, then destroy — like listenTcp destroying its sockets. 'finish' never comes
              // while a peer that stopped reading leaves a backlog, so such a socket is destroyed right away.
              for (const socket of upgraded) {
                if (socket.destroyed) continue;
                if (socket.writableFinished || socket.writableNeedDrain) socket.destroy();
                else socket.end(() => socket.destroy());
              }
              wss.close();
              // Plain keep-alive HTTP connections would otherwise hold server.close() open.
              server.closeIdleConnections();
            });
          }
          return closing;
        },
      };
      resolve(handle);
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Client helper
// ---------------------------------------------------------------------------------------------

export interface WsClientOptions {
  framing?: WsFraming;
  /** Connect timeout (real ms). Default 5000. */
  timeoutMs?: number;
}

/** `connectWsClient` result: a meshcore-ts-compatible `Transport` plus `close()`. */
export interface WsClientTransport extends Transport {
  readonly url: string;
  readonly framing: WsFraming;
  /** Close code / reason of the last close (undefined while open). */
  readonly closeCode: number | undefined;
  /** Close the socket (normal close handshake). Resolves once closed. Idempotent. */
  close(): Promise<void>;
}

/**
 * Client-side de-framer for radio→client serial frames (`'>' + len16 LE + frame`, fw:
 * helpers-ArduinoSerialInterface.cpp:24-37): skips bytes until '>', then reads the length and body.
 */
class ClientSerialDeframer {
  private buf = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    const joined = new Uint8Array(this.buf.length + chunk.length);
    joined.set(this.buf);
    joined.set(chunk, this.buf.length);
    const frames: Uint8Array[] = [];
    let i = 0;
    for (;;) {
      while (i < joined.length && joined[i] !== SERIAL_FRAME_OUT) i++;
      if (joined.length - i < 3) break;
      const len = (joined[i + 1] as number) | ((joined[i + 2] as number) << 8);
      if (joined.length - i - 3 < len) break;
      if (len > 0) frames.push(joined.slice(i + 3, i + 3 + len));
      i += 3 + len;
    }
    this.buf = joined.slice(i);
    return frames;
  }
}

/**
 * Connect a client to `url` and return a `Transport` (state `'connected'` once open; `'idle'` after close;
 * `'error'` on failure). Resolves when connected; rejects when the upgrade is refused or times out.
 * Frames that arrive while no `onData` callback is registered are dropped (like the in-process transport).
 */
export function connectWsClient(url: string, opts: WsClientOptions = {}): Promise<WsClientTransport> {
  const framing: WsFraming = opts.framing ?? 'frame';
  const deframer = framing === 'serial' ? new ClientSerialDeframer() : undefined;
  let state: TransportState = 'connecting';
  let dataCb: ((chunk: Uint8Array) => void) | undefined;
  let stateCb: ((s: TransportState) => void) | undefined;
  let closeCode: number | undefined;
  const setState = (s: TransportState) => {
    if (state === s) return;
    state = s;
    stateCb?.(s);
  };

  const ws = new WebSocket(url, { handshakeTimeout: opts.timeoutMs ?? 5000, perMessageDeflate: false });
  const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));

  ws.on('message', (data: RawData, isBinary: boolean) => {
    if (!isBinary) return;
    const bytes = toBytes(data);
    const frames = deframer ? deframer.push(bytes) : [bytes];
    for (const f of frames) dataCb?.(f);
  });
  ws.on('close', (code: number) => {
    closeCode = code;
    if (state !== 'error') setState('idle');
  });

  const transport: WsClientTransport = {
    url,
    framing,
    get closeCode() {
      return closeCode;
    },
    send(bytes: Uint8Array): Promise<void> {
      if (ws.readyState !== WebSocket.OPEN)
        return Promise.reject(new Error(`WebSocket transport: not connected (${state})`));
      const payload = framing === 'serial' ? encodeClientSerialFrame(bytes) : bytes;
      return new Promise<void>((resolve, reject) =>
        ws.send(payload, { binary: true }, (err) => (err ? reject(err) : resolve())),
      );
    },
    onData(cb) {
      dataCb = cb;
    },
    onStateChange(cb) {
      stateCb = cb;
    },
    getState() {
      return state;
    },
    close() {
      if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.close(WS_CLOSE.NORMAL);
      return closed;
    },
  };

  return new Promise<WsClientTransport>((resolve, reject) => {
    const onError = (err: Error) => {
      setState('error');
      reject(err);
    };
    ws.once('error', onError);
    ws.once('unexpected-response', (_req, res: IncomingMessage) => {
      setState('error');
      const err = new Error(`WebSocket upgrade refused: HTTP ${res.statusCode ?? '?'}`);
      ws.off('error', onError);
      ws.on('error', () => {});
      res.resume();
      ws.terminate();
      reject(err);
    });
    ws.once('open', () => {
      ws.off('error', onError);
      ws.on('error', () => {
        // 'close' follows.
      });
      setState('connected');
      resolve(transport);
    });
  });
}
