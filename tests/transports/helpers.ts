/** Fake `RadioLink` for transport tests (docs/M2-CONTRACTS.md §5.2): records everything, replies on demand. */
import type { Clock } from '../../src/clock/types.js';
import { VirtualClock } from '../../src/clock/virtual.js';
import type { ClientConnection, ConnectionKind, RadioLink } from '../../src/transports/types.js';

export interface Handled {
  bytes: Uint8Array;
  conn: string;
}

export type FrameHandler = (bytes: Uint8Array, conn: ClientConnection, link: FakeLink) => void | Promise<void>;

/** Default handler: echo the frame back with its first byte replaced by 0x80 | code. */
export const echo: FrameHandler = (bytes, conn) => {
  const out = bytes.slice();
  out[0] = 0x80 | (bytes[0] ?? 0);
  conn.write(out);
};

export class FakeLink implements RadioLink {
  readonly attached: ClientConnection[] = [];
  readonly detached: { id: string; reason?: string }[] = [];
  readonly handled: Handled[] = [];
  /** Frames a `dropNextIn` fault dropped (`handleDroppedFrame`). */
  readonly droppedIn: Handled[] = [];
  readonly warnings: string[] = [];
  private counters = new Map<ConnectionKind, number>();
  handler: FrameHandler;

  constructor(
    readonly clock: Clock = new VirtualClock(),
    handler: FrameHandler = echo,
  ) {
    this.handler = handler;
  }

  get open(): ClientConnection[] {
    return this.attached.filter((c) => c.open);
  }

  allocConnectionId(kind: ConnectionKind): string {
    const n = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, n);
    return `${kind}-${n}`;
  }

  attach(conn: ClientConnection): void {
    this.attached.push(conn);
  }

  detach(conn: ClientConnection, reason?: string): void {
    this.detached.push({ id: conn.id, reason });
  }

  async handleFrame(bytes: Uint8Array, conn: ClientConnection): Promise<void> {
    this.handled.push({ bytes, conn: conn.id });
    await this.handler(bytes, conn, this);
  }

  async handleDroppedFrame(bytes: Uint8Array, conn: ClientConnection): Promise<void> {
    this.droppedIn.push({ bytes, conn: conn.id });
  }

  warn(message: string): void {
    this.warnings.push(message);
  }

  /** Radio push: write to every open connection; `onDropped` gets the id of each connection that dropped it. */
  push(frame: Uint8Array, onDropped?: (id: string) => void): void {
    for (const c of this.open) c.write(frame, undefined, onDropped && (() => onDropped(c.id)));
  }
}

export const u8 = (...b: number[]) => Uint8Array.from(b);

/** Poll `cond` once per event-loop turn (real I/O tests only) until true or `timeoutMs` elapses. */
export async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = performance.now();
  while (!cond()) {
    if (performance.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    await new Promise((r) => setImmediate(r));
  }
}
