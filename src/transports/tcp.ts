/**
 * TCP transport (DESIGN §11, docs/M2-CONTRACTS.md §4.4): companion serial framing over `node:net`.
 * Radio → client `'>' (0x3E) + len u16 LE + frame` (fw: helpers-ArduinoSerialInterface.cpp:24-37);
 * client → radio `'<' (0x3C) + len u16 LE + frame`, parsed by the firmware state machine
 * (fw: helpers-ArduinoSerialInterface.cpp:39-73). Multiple clients; pushes go to all (meshcomod behaviour).
 *
 * Deviations from the firmware Wi-Fi companion (upstream src/helpers/wifi/SerialWifiInterface.cpp
 * @ companion-v1.18.0, not in the fetched set), all deliberate:
 * - Wi-Fi firmware serves ONE client (a new connection kicks the old one, :57-70); we serve many (DESIGN §11).
 * - Wi-Fi firmware reads a fixed 3-byte header without resyncing and SKIPS frames whose type is not '<' or whose
 *   length exceeds MAX_FRAME_SIZE (:102-153). We use the serial (`ArduinoSerialInterface`) state machine, as the
 *   contract requires: resync on '<', over-long frames truncated to MAX_FRAME_SIZE. Well-formed client traffic
 *   (meshcore-ts, meshcore.js, the official apps) behaves identically under both.
 * - Wi-Fi firmware drops radio→client frames when its send queue is full (:27-31; FRAME_QUEUE_SIZE 4,
 *   SerialWifiInterface.h:27); we let Node buffer the socket instead, up to `maxBufferedBytes` (default
 *   DEFAULT_MAX_BUFFERED_BYTES, ~6000 max-size frames). A client that stops reading for longer than that is
 *   disconnected (reason 'write buffer overflow …') rather than growing the process without bound in a long serve.
 */
import { createServer, type Server, type Socket } from 'node:net';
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
import type {
  ClientConnection,
  Faults,
  OnDropped,
  RadioLink,
  ReplyFault,
  TcpConnectionInfo,
  TcpListenOptions,
  TcpServerHandle,
} from './types.js';

/** Client → radio frame marker. fw: helpers-ArduinoSerialInterface.cpp:46 */
export const SERIAL_FRAME_IN = 0x3c;
/** Radio → client frame marker. fw: helpers-ArduinoSerialInterface.cpp:31 */
export const SERIAL_FRAME_OUT = 0x3e;
/** Serial header length: marker + len LSB + len MSB. fw: helpers-ArduinoSerialInterface.cpp:30-35 */
export const SERIAL_HEADER_LENGTH = 3;

const MAX_FRAME_SIZE = COMPANION_LIMITS.MAX_FRAME_SIZE;

/**
 * Default `maxBufferedBytes` for `listenTcp` / `listenWs`: radio→client bytes Node may hold for one connection whose
 * peer is not reading before that connection is dropped (1 MiB).
 */
export const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;

/** Validated `maxBufferedBytes` option. */
export function maxBufferedBytesOption(fn: string, v: number | undefined): number {
  if (v === undefined) return DEFAULT_MAX_BUFFERED_BYTES;
  if (!(v > 0) || !Number.isFinite(v)) throw new RangeError(`${fn}: maxBufferedBytes must be a positive number`);
  return v;
}

/** `ClientConnection` close reason for a peer that stopped reading. */
export function overflowReason(buffered: number, max: number): string {
  return `write buffer overflow (${buffered} bytes queued > ${max}; client not reading)`;
}

function frameWithHeader(marker: number, frame: Uint8Array): Uint8Array {
  const out = new Uint8Array(SERIAL_HEADER_LENGTH + frame.length);
  out[0] = marker;
  out[1] = frame.length & 0xff; // LSB  fw: helpers-ArduinoSerialInterface.cpp:32
  out[2] = (frame.length >> 8) & 0xff; // MSB  fw: helpers-ArduinoSerialInterface.cpp:33
  out.set(frame, SERIAL_HEADER_LENGTH);
  return out;
}

/**
 * Wrap one radio→client frame: `[0x3E][len LSB][len MSB][frame]`. Returns undefined for frames longer than
 * MAX_FRAME_SIZE (176), which firmware refuses to write (fw: helpers-ArduinoSerialInterface.cpp:25-28).
 */
export function encodeRadioSerialFrame(frame: Uint8Array): Uint8Array | undefined {
  if (frame.length > MAX_FRAME_SIZE) return undefined;
  return frameWithHeader(SERIAL_FRAME_OUT, frame);
}

/** Wrap one client→radio frame: `[0x3C][len LSB][len MSB][frame]` (test helper; clients normally do this). */
export function encodeClientSerialFrame(frame: Uint8Array): Uint8Array {
  if (frame.length > 0xffff) throw new RangeError(`encodeClientSerialFrame: frame too long (${frame.length} > 65535)`);
  return frameWithHeader(SERIAL_FRAME_IN, frame);
}

// fw: helpers-ArduinoSerialInterface.cpp:3-6
const RECV_STATE_IDLE = 0;
const RECV_STATE_HDR_FOUND = 1;
const RECV_STATE_LEN1_FOUND = 2;
const RECV_STATE_LEN2_FOUND = 3;

/**
 * Radio-side de-framer, a byte-exact port of `ArduinoSerialInterface::checkRecvFrame`
 * (fw: helpers-ArduinoSerialInterface.cpp:39-73): skip bytes until '<'; read len LSB, MSB; len 0 → back to
 * idle; collect len bytes keeping at most MAX_FRAME_SIZE; a longer frame is truncated to MAX_FRAME_SIZE.
 * State persists across `push` calls (split writes).
 *
 * Note the firmware quirk this keeps: after '<' the next two bytes are ALWAYS taken as the length, and inside a
 * frame body a '<' is plain data — there is no resync mid-frame, only between frames.
 */
export class RadioSerialDeframer {
  private readonly maxFrameSize: number;
  private readonly rxBuf: Uint8Array;
  private state = RECV_STATE_IDLE;
  private frameLen = 0;
  private rxLen = 0;

  constructor(opts: { maxFrameSize?: number } = {}) {
    this.maxFrameSize = opts.maxFrameSize ?? MAX_FRAME_SIZE;
    this.rxBuf = new Uint8Array(this.maxFrameSize); // fw: helpers-ArduinoSerialInterface.h:12
  }

  /** Feed bytes; returns every complete frame now available (possibly none). */
  push(chunk: Uint8Array): Uint8Array[] {
    const frames: Uint8Array[] = [];
    // Firmware returns after one frame and re-enters on the next loop() with the rest still buffered; consuming
    // the whole chunk here is equivalent.
    for (const c of chunk) {
      switch (this.state) {
        case RECV_STATE_IDLE:
          if (c === SERIAL_FRAME_IN) this.state = RECV_STATE_HDR_FOUND; // fw: :45-49
          break;
        case RECV_STATE_HDR_FOUND:
          this.frameLen = c; // LSB  fw: :50-53
          this.state = RECV_STATE_LEN1_FOUND;
          break;
        case RECV_STATE_LEN1_FOUND:
          this.frameLen |= c << 8; // MSB  fw: :54-58
          this.rxLen = 0;
          this.state = this.frameLen > 0 ? RECV_STATE_LEN2_FOUND : RECV_STATE_IDLE;
          break;
        default: {
          // fw: :59-69
          if (this.rxLen < this.maxFrameSize) this.rxBuf[this.rxLen] = c; // rest discarded if > MAX
          this.rxLen++;
          if (this.rxLen >= this.frameLen) {
            const len = Math.min(this.frameLen, this.maxFrameSize); // truncate
            frames.push(this.rxBuf.slice(0, len));
            this.state = RECV_STATE_IDLE;
          }
        }
      }
    }
    return frames;
  }

  reset(): void {
    this.state = RECV_STATE_IDLE; // fw: helpers-ArduinoSerialInterface.cpp:8-11 (enable())
    this.frameLen = 0;
    this.rxLen = 0;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface OutChunk {
  bytes: Uint8Array;
  /** Wait for the kernel to take this chunk before writing the next one (split writes). */
  waitDrain: boolean;
  /**
   * `cutNext`: the last bytes of a cut frame; close the connection once they are written. Called with true when
   * written, false when a close discards them first.
   */
  cut?: (written: boolean) => void;
}

/** One accepted socket. */
class TcpConnection implements TcpConnectionInfo {
  readonly connection: ClientConnection;
  readonly faults: Faults;
  readonly remoteAddress?: string;
  readonly remotePort?: number;

  private isOpen = true;
  private readonly deframer = new RadioSerialDeframer();
  private readonly delivery: OrderedDelivery;
  private inbound: Promise<void> = Promise.resolve();
  private readonly outQueue: OutChunk[] = [];
  private pumping = false;
  /** A `cutNext` frame is queued: later frames are never written. */
  private cutting = false;

  constructor(
    private readonly link: RadioLink,
    private readonly socket: Socket,
    listenerFaults: Faults,
    private readonly onError: (err: unknown) => void,
    private readonly onClosed: (c: TcpConnection) => void,
    private readonly maxBuffered: number,
  ) {
    this.remoteAddress = socket.remoteAddress;
    this.remotePort = socket.remotePort;
    this.faults = createFaults(connectionSettings(listenerFaults), () => this.shutdown('fault: disconnect'), listenerFaults);
    this.delivery = new OrderedDelivery(link.clock, (bytes, onDropped) => this.writeSerial(bytes, onDropped));
    const self = this;
    this.connection = {
      id: link.allocConnectionId('tcp'),
      kind: 'tcp',
      get open() {
        return self.isOpen;
      },
      write: (frame, fault, onDropped) => this.radioWrite(frame, fault, onDropped),
      takeReplyFault: (command) => takeReplyFault(this.faults, command),
      close: (reason) => this.shutdown(reason ?? 'closed by radio'),
    };

    socket.setNoDelay(true);
    socket.on('data', (chunk: Uint8Array) => this.onData(chunk));
    socket.on('error', () => {
      // 'close' always follows; ECONNRESET etc. are a normal way for a client to leave.
    });
    socket.on('close', () => this.shutdown('closed by client'));
    link.attach(this.connection);
  }

  private onData(chunk: Uint8Array): void {
    if (!this.isOpen) return;
    for (const frame of this.deframer.push(chunk)) {
      const dropped = takeDrop(this.faults, 'dropNextIn');
      // Per-socket sequencing: the next frame is handed over only after the previous handleFrame settled.
      this.inbound = this.inbound.then(async () => {
        if (!this.isOpen) return;
        try {
          if (dropped) await this.link.handleDroppedFrame?.(frame, this.connection);
          else await this.link.handleFrame(frame, this.connection);
        } catch (err) {
          this.onError(err);
          this.shutdown(`error: ${errorMessage(err)}`);
        }
      });
    }
  }

  private radioWrite(frame: Uint8Array, fault?: ReplyFault, onDropped?: OnDropped): void {
    if (!this.isOpen) return;
    if (this.cutting) {
      onDropped?.(); // behind a cut: never written
      return;
    }
    const delay = frameDelayMs(this.faults, fault);
    // faults.replyTo drop (dropNext is not consumed), then dropNext
    if (delay === undefined || takeDrop(this.faults, 'dropNext')) {
      onDropped?.();
      return;
    }
    // fw: helpers-ArduinoSerialInterface.cpp:25-28 — oversize frames are silently not written.
    const framed = encodeRadioSerialFrame(frame);
    if (!framed) return;
    this.delivery.push(framed, delay, onDropped);
  }

  private writeSerial(framed: Uint8Array, onDropped?: OnDropped): void {
    if (!this.isOpen) return;
    if (this.cutting) {
      onDropped?.();
      return;
    }
    const buffered = this.socket.writableLength;
    if (buffered > this.maxBuffered) {
      this.shutdown(overflowReason(buffered, this.maxBuffered));
      return;
    }
    let bytes = framed;
    const cut = takeCut(this.faults);
    if (cut > 0) {
      this.cutting = true;
      this.delivery.clear(); // frames behind the cut one are never written
      bytes = framed.slice(0, cut);
    }
    const n = this.faults.splitWrites;
    if (n > 0 && bytes.length > n) {
      for (let i = 0; i < bytes.length; i += n) this.outQueue.push({ bytes: bytes.slice(i, i + n), waitDrain: true });
    } else {
      this.outQueue.push({ bytes, waitDrain: false });
    }
    if (cut > 0) {
      // Truncated: dropped, with the byte count. Whole (cutNext ≥ framed length): delivered, unless a close comes first.
      const cutAfter = bytes.length < framed.length ? bytes.length : undefined;
      (this.outQueue[this.outQueue.length - 1] as OutChunk).cut = (written) => {
        if (!written) onDropped?.();
        else if (cutAfter !== undefined) onDropped?.(cutAfter);
      };
    }
    this.pump();
  }

  /** Writes queued chunks in order; split chunks wait for the previous write's callback so they leave separately. */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    while (this.outQueue.length > 0) {
      if (!this.isOpen || this.socket.destroyed) {
        this.discardOutQueue();
        break;
      }
      const chunk = this.outQueue.shift() as OutChunk;
      if (chunk.cut) {
        // end() rather than destroy(): destroy() would discard bytes Node has not yet handed to the kernel. The
        // socket is destroyed once they are flushed, so a peer that ignores the FIN cannot hold handle.close() open.
        this.socket.end(chunk.bytes, () => this.socket.destroy());
        chunk.cut(true);
        this.shutdown('fault: cut', false);
        break;
      }
      if (chunk.waitDrain) {
        this.socket.write(chunk.bytes, () => {
          this.pumping = false;
          this.pump();
        });
        return;
      }
      this.socket.write(chunk.bytes);
    }
    this.pumping = false;
  }

  private discardOutQueue(): void {
    const q = this.outQueue.splice(0);
    for (const c of q) c.cut?.(false);
  }

  /** Close once. `destroy` false: the caller already ended the socket (`cutNext`). */
  shutdown(reason: string, destroy = true): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.delivery.clear();
    this.discardOutQueue();
    this.deframer.reset();
    if (destroy && !this.socket.destroyed) this.socket.destroy();
    this.onClosed(this);
    this.link.detach(this.connection, reason);
  }
}

/**
 * Start a TCP listener for `link`.
 *
 * Contract:
 * - Resolves once listening; `handle.port` is the bound port (ephemeral when `port: 0`). Rejects on a listen error
 *   (e.g. EADDRINUSE).
 * - Each accepted socket → a `ClientConnection` (`link.allocConnectionId('tcp')`), `link.attach`, a
 *   `RadioSerialDeframer`; every complete frame → `link.handleFrame(frame, conn)` (sequenced: the next frame of
 *   a socket is handed over only after the previous `handleFrame` settled). A rejected `handleFrame` (strict-mode
 *   warning or internal error) is appended to `handle.errors` and that connection is closed with reason
 *   `'error: <message>'`; nothing is logged to the console. A frame dropped by `faults.dropNextIn` goes to
 *   `link.handleDroppedFrame` instead, in the same sequence.
 * - `conn.write(frame, fault, onDropped)` → `encodeRadioSerialFrame`, faults applied (`replyTo` `fault`, `dropNext`,
 *   `delay` on `link.clock`, `splitWrites` chunking, `cutNext` truncation then `socket.end()`, reason
 *   `'fault: cut'`), `socket.write`. `onDropped` runs when a `replyTo` drop or `dropNext` drops the frame, a disconnect
 *   discards it before delivery, or `cutNext` cuts it (with the byte count written) or discards it behind a cut.
 * - Socket close/error → `link.detach(conn)` once. `faults.refuse` → accept then `destroy()` immediately.
 * - `handle.close()` stops listening, destroys sockets, detaches all.
 * Uses only `node:net` (real I/O; no timers — `delay` uses the radio clock).
 */
export function listenTcp(link: RadioLink, opts: TcpListenOptions): Promise<TcpServerHandle> {
  const host = opts.host ?? '127.0.0.1';
  let maxBuffered: number;
  try {
    maxBuffered = maxBufferedBytesOption('listenTcp', opts.maxBufferedBytes);
  } catch (err) {
    return Promise.reject(err);
  }
  const conns: TcpConnection[] = [];
  /** Every accepted socket until it closes (a `cutNext` socket outlives its connection while it flushes). */
  const sockets = new Set<Socket>();
  const errors: unknown[] = [];
  const server: Server = createServer();
  let closing: Promise<void> | undefined;

  const closeAll = (reason: string) => {
    for (const c of [...conns]) c.shutdown(reason);
  };
  const faults = createFaults(opts.faults, () => closeAll('fault: disconnect'));

  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (closing || faults.refuse) {
      socket.on('error', () => {});
      socket.destroy();
      return;
    }
    const conn = new TcpConnection(
      link,
      socket,
      faults,
      (err) => errors.push(err),
      (c) => {
        const i = conns.indexOf(c);
        if (i >= 0) conns.splice(i, 1);
      },
      maxBuffered,
    );
    conns.push(conn);
  });

  return new Promise<TcpServerHandle>((resolve, reject) => {
    const onListenError = (err: Error) => reject(err);
    server.once('error', onListenError);
    server.listen(opts.port, host, () => {
      server.off('error', onListenError);
      server.on('error', (err) => errors.push(err));
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : opts.port;
      const handle: TcpServerHandle = {
        kind: 'tcp',
        host,
        port,
        faults,
        get connections() {
          return [...conns];
        },
        errors,
        close() {
          if (!closing) {
            closing = new Promise<void>((done) => {
              server.close(() => done());
              closeAll('listener closed');
              for (const socket of sockets) socket.destroy();
            });
          }
          return closing;
        },
      };
      resolve(handle);
    });
  });
}
