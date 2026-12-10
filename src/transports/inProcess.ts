/**
 * In-process transport (DESIGN §11, docs/M2-CONTRACTS.md §4.3): one companion frame per `onData` call,
 * like BLE notifications. No sockets, no framing.
 */
import { COMPANION_LIMITS } from '../constants/companion.js';
import { createFaults, frameDelayMs, OrderedDelivery, takeDrop, takeReplyFault } from './faults.js';
import type {
  ClientConnection,
  Faults,
  InProcessOptions,
  RadioLink,
  ReplyFault,
  Transport,
  TransportState,
} from './types.js';

const NOT_CONNECTED = 'in-process transport: not connected';

/**
 * Client end of an in-process link; structurally a meshcore-ts `Ports.Transport`.
 *
 * Contract:
 * - Created already `'connected'` and attached to the radio (`link.attach(this.connection)`), like
 *   meshcore-ts's BLE transport which starts `'connected'`. No initial `onStateChange` notification is made
 *   (a meshcore-ts `MeshCoreSession.start()` checks `getState()` itself). With `faults.refuse` it starts
 *   `'error'` and is never attached (its connection id is then `'in-process-refused'`, no id is allocated).
 * - `send(bytes)`: rejects with `Error('in-process transport: not connected')` unless `'connected'`.
 *   A zero-length frame is ignored (firmware dispatches only `len > 0`, fw: companion_radio-MyMesh.cpp:2388-2391)
 *   and a frame longer than MAX_FRAME_SIZE (176) is dropped with a `link.warn` — both firmware BLE stacks
 *   discard oversize writes before they reach handleCmdFrame (upstream src/helpers/esp32/SerialBLEInterface.cpp:118-119,
 *   src/helpers/nrf52/SerialBLEInterface.cpp:387-393 @ companion-v1.18.0); either way `send` still resolves.
 *   A frame dropped by `faults.dropNextIn` goes to `link.handleDroppedFrame` (logged, never dispatched) instead.
 *   Otherwise calls `link.handleFrame(frame, conn)` and resolves after it resolves AND after every frame
 *   written meanwhile (without `delay`) has been handed to `onData` — so `await t.send(x)` returns with the replies
 *   already delivered. Sends are processed one at a time in call order, even when not awaited. `frame` (also the
 *   oversize warning's `bytes`) is a plain `Uint8Array` copy taken when `send` is called, whatever subclass the
 *   client passed (a Node `Buffer`'s own `slice()` is a `Buffer` view), so later changes to the caller's array
 *   never reach the radio.
 * - Radio → client frames are delivered in FIFO order via `queueMicrotask` (never synchronously inside
 *   `ClientConnection.write`), each as its own `Uint8Array` copy. With `faults.delay` they are delivered
 *   via `link.clock.setTimeout`, still FIFO (an undelayed frame waits behind a delayed one). Frames written
 *   while no `onData` callback is set are dropped. A frame dropped by a `faults.replyTo` drop or `faults.dropNext`,
 *   or discarded by a disconnect before delivery, calls the `onDropped` callback passed to `write`.
 * - `close()` (client side) / `faults.disconnect()` / `connection.close()` (radio side): state → `'idle'`, notify
 *   `onStateChange`, `link.detach(conn)` exactly once. Pending deliveries are discarded, and so are sends queued
 *   on that connection (they reject).
 * - `reconnect()` (from `'idle'` or `'error'`): a new connection (next `'in-process-N'` id) replaces `connection`,
 *   is attached, and the state goes `'connected'` with an `onStateChange('connected')` notification (unlike
 *   construction: the client is already listening). `faults` and the callbacks carry over; `faults.refuse` → `'error'`.
 *   The old connection stays closed: its writes are ignored and closing it again does nothing.
 */
export class InProcessTransport implements Transport {
  readonly faults: Faults;

  private conn!: ClientConnection;
  private state!: TransportState;
  private dataCb?: (chunk: Uint8Array) => void;
  private stateCb?: (s: TransportState) => void;
  private readonly delivery: OrderedDelivery;
  private chain: Promise<void> = Promise.resolve();
  /** True while `open()` attaches: a radio that closes the connection inside `attach` causes no notification. */
  private opening = false;

  constructor(
    private readonly link: RadioLink,
    opts: InProcessOptions = {},
  ) {
    this.faults = createFaults(opts.faults, () => this.conn.close('fault: disconnect'));
    this.delivery = new OrderedDelivery(link.clock, (frame) => this.dataCb?.(frame));
    this.open();
  }

  /** The radio-side view of the current link (id `'in-process-N'`); `reconnect()` replaces it. */
  get connection(): ClientConnection {
    return this.conn;
  }

  /**
   * Open a new link after a disconnect (`close()`, `faults.disconnect()`, a radio-side close) or a refused connect:
   * allocate a new `'in-process-N'` connection, attach it, go `'connected'` and notify `onStateChange('connected')`.
   * The `onData` / `onStateChange` callbacks and the `faults` object carry over. With `faults.refuse` the state
   * becomes `'error'` instead (notified when it changes) and nothing is attached. Throws when already connected.
   */
  reconnect(): void {
    if (this.state === 'connected') throw new Error('in-process transport: already connected');
    const before = this.state;
    this.open();
    if (this.state !== before) this.stateCb?.(this.state);
  }

  send(bytes: Uint8Array): Promise<void> {
    if (this.state !== 'connected') return Promise.reject(new Error(NOT_CONNECTED));
    const conn = this.conn;
    const frame = new Uint8Array(bytes); // a plain copy even for a Buffer (whose `slice()` is a Buffer view)
    const run = async (): Promise<void> => {
      // A frame queued on a link that has since dropped is not carried over to a later reconnect.
      if (!conn.open) throw new Error(NOT_CONNECTED);
      if (takeDrop(this.faults, 'dropNextIn')) {
        await this.link.handleDroppedFrame?.(frame, conn);
        return;
      }
      if (frame.length === 0) return; // fw: companion_radio-MyMesh.cpp:2389-2391 `if (len > 0) handleCmdFrame(len)`
      if (frame.length > COMPANION_LIMITS.MAX_FRAME_SIZE) {
        // BLE onWrite: "frame too big" → dropped (esp32 SerialBLEInterface.cpp:118-119; nrf52 :387-393 drains it)
        this.link.warn?.(
          `in-process: client frame dropped: ${frame.length} bytes > MAX_FRAME_SIZE ${COMPANION_LIMITS.MAX_FRAME_SIZE} (BLE drops oversize writes)`,
          { bytes: frame, conn: conn.id },
        );
        return;
      }
      await this.link.handleFrame(frame, conn);
      // Every frame the radio wrote while handling was queued for delivery by a microtask enqueued before
      // handleFrame settled; microtasks run FIFO, so one more hop lets all undelayed ones reach onData.
      await Promise.resolve();
    };
    const result = this.chain.then(run);
    this.chain = result.catch(() => undefined);
    return result;
  }

  onData(cb: (chunk: Uint8Array) => void): void {
    this.dataCb = cb;
  }

  onStateChange(cb: (s: TransportState) => void): void {
    this.stateCb = cb;
  }

  getState(): TransportState {
    return this.state;
  }

  /** Client-initiated disconnect. Idempotent. */
  close(): Promise<void> {
    this.conn.close('closed by client');
    return Promise.resolve();
  }

  /** Make a new connection current: refused (state 'error', no id allocated) or attached (state 'connected'). */
  private open(): void {
    if (this.faults.refuse) {
      this.state = 'error';
      this.conn = {
        id: 'in-process-refused',
        kind: 'in-process',
        open: false,
        write: () => undefined,
        close: () => undefined,
      };
      return;
    }
    let isOpen = true;
    const conn: ClientConnection = {
      id: this.link.allocConnectionId('in-process'),
      kind: 'in-process',
      get open() {
        return isOpen;
      },
      write: (frame, fault, onDropped) => {
        if (isOpen) this.radioWrite(frame, fault, onDropped);
      },
      takeReplyFault: (command) => takeReplyFault(this.faults, command),
      close: (reason) => {
        if (!isOpen) return;
        isOpen = false;
        this.shutdown(conn, reason ?? 'closed by radio');
      },
    };
    this.conn = conn;
    this.state = 'connected';
    this.opening = true;
    try {
      this.link.attach(conn);
    } finally {
      this.opening = false;
    }
  }

  private radioWrite(frame: Uint8Array, fault?: ReplyFault, onDropped?: () => void): void {
    const delay = frameDelayMs(this.faults, fault);
    // faults.replyTo drop (dropNext is not consumed), then dropNext
    if (delay === undefined || takeDrop(this.faults, 'dropNext')) {
      onDropped?.();
      return;
    }
    // a plain copy even for a Buffer (whose `slice()` is a view sharing the logged bytes)
    this.delivery.push(new Uint8Array(frame), delay, onDropped);
  }

  private shutdown(conn: ClientConnection, reason: string): void {
    this.delivery.clear();
    this.state = 'idle';
    this.link.detach(conn, reason);
    if (!this.opening) this.stateCb?.('idle');
  }
}

/** Factory used by `MockRadio.connectInProcess`. */
export function connectInProcess(link: RadioLink, opts?: InProcessOptions): InProcessTransport {
  return new InProcessTransport(link, opts);
}
