/**
 * Transport contracts (docs/M2-CONTRACTS.md §4).
 *
 * Client side: `Transport` is structurally identical to meshcore-ts `Ports.Transport` (member names and
 * semantics copied, nothing imported — DESIGN §3), so `radio.connectInProcess()` can be handed straight
 * to a meshcore-ts `MeshCoreSession`.
 *
 * Radio side: every transport turns a client into a `ClientConnection` and talks to the radio only
 * through `RadioLink` (implemented by `MockRadio`). In-process, TCP and WebSocket share that path.
 *
 * Type-only module: no runtime code.
 */
import type { Clock, Duration } from '../clock/types.js';
import type { Command } from '../codec/index.js';
import type { RespName } from '../constants/companion.js';
import type { CommandName, CommandOfName, Matcher } from '../radio/types.js';

// ---------------------------------------------------------------------------------------------
// Client side (meshcore-ts Ports.Transport, structurally)
// ---------------------------------------------------------------------------------------------

/** meshcore-ts `TransportState`, verbatim. */
export type TransportState = 'idle' | 'scanning' | 'connecting' | 'connected' | 'error';

/**
 * meshcore-ts `Ports.Transport`, verbatim member names and semantics:
 * - `send(bytes)`: write ONE complete companion frame to the radio.
 * - `onData(cb)`: each `chunk` is ONE complete companion frame. Registering again REPLACES the previous
 *   callback (meshcore-ts LoopbackTransport/TcpTransport keep a single `dataCb`).
 * - `onStateChange(cb)`: single callback, replaced on re-registration.
 * - `getState()`: current state.
 */
export interface Transport {
  send(bytes: Uint8Array): Promise<void>;
  onData(cb: (chunk: Uint8Array) => void): void;
  onStateChange(cb: (s: TransportState) => void): void;
  getState(): TransportState;
}

// ---------------------------------------------------------------------------------------------
// Faults (DESIGN §11 "All transports support injected faults")
// ---------------------------------------------------------------------------------------------

/** Initial fault settings (all optional) accepted by `connectInProcess` / `listenTcp`. */
export interface FaultSettings {
  /** Silently drop the next N radio→client frames. */
  dropNext?: number;
  /** Silently drop the next N client→radio frames (the radio never sees them; `send` still resolves). */
  dropNextIn?: number;
  /** Extra latency for every radio→client frame, on the radio's clock. Order is preserved. */
  delay?: Duration;
  /**
   * TCP only: write each serial-framed chunk in pieces of at most this many bytes (exercises client
   * re-assembly). 0/undefined = one write per frame. In-process ignores it (frames are atomic, like BLE).
   */
  splitWrites?: number;
  /**
   * TCP and WS `'serial'` only: write just the first N bytes of the next radio→client serial frame
   * (`'>'` + len16 + frame), then close the connection (reason `'fault: cut'`), so the client sees a partial frame
   * followed by EOF. One-shot: cleared when it fires. 0/undefined = off. N ≥ the framed length writes the whole frame
   * before closing. Applies to the next frame actually written: a `dropNext` or `replyTo` drop does not use it up, a
   * `delay` or `replyTo` delay is waited out first, and any earlier frame still being written goes first. Frames
   * queued behind it are never written. Split into `splitWrites` pieces when both are set. The cut frame and the
   * frames behind it are reported to `write`'s `onDropped` (the cut one with the byte count), so the frame log marks
   * them. In-process and WS `'frame'` ignore it (and leave it set).
   */
  cutNext?: number;
  /** Listener-level: refuse new connections while true (TCP accepts then destroys; in-process → state 'error'). */
  refuse?: boolean;
}

/**
 * What `faults.replyTo` does to the response frames of one command: `delay` holds each back that much longer than
 * the connection's own `delay` (radio→client order is kept, so later frames wait behind it); `drop` discards them;
 * `duplicate` sends each one twice (the radio writes a second copy right after it, logged as its own entry).
 * `frames` limits it to response frames of those types (e.g. `['CONTACTS_START']` drops only the start frame of a
 * GET_CONTACTS reply, the contacts and END_OF_CONTACTS still arrive); without it every response frame is faulted.
 */
export type ReplyFault = ({ delay: Duration } | { drop: true } | { duplicate: true }) & { frames?: readonly RespName[] };

/** Live, mutable fault controls. Counters decrement as they fire. */
export interface Faults {
  dropNext: number;
  dropNextIn: number;
  delay: Duration;
  splitWrites: number;
  cutNext: number;
  refuse: boolean;
  /**
   * Fault the response frame(s) the radio writes to this connection while it handles the next `command` it receives
   * from this connection (meshcore-ts aliases allowed), optionally only one that matches `where` (a partial or a
   * predicate, as `toHaveReceivedCommand` / `expectCommand` take). Pushes are not affected. One-shot: the first
   * matching command takes it. Several armed faults fire in arming order, one per command. `fault.frames` limits it
   * to response frames of those types (each one of them in that reply). Frame log entries of the faulted responses
   * carry `fault`. `reset()` clears it. Returns a function that disarms it if it has not fired.
   *
   * On a TCP / WebSocket listener's `faults` it applies to the next matching command on any of its connections
   * (a connection's own armed faults are tried first). Throws a `TypeError` for an unknown command, an invalid
   * fault / duration, or a `frames` that is empty or names something other than a response frame.
   */
  replyTo<N extends CommandName>(command: N, fault: ReplyFault, where?: Matcher<CommandOfName<N>>): () => void;
  /** Drop the connection(s) now, from the radio side (client sees state 'idle' / socket close). */
  disconnect(): void;
  /** Restore all settings to 0/false and disarm every `replyTo`. */
  reset(): void;
}

// ---------------------------------------------------------------------------------------------
// Radio side
// ---------------------------------------------------------------------------------------------

export type ConnectionKind = 'in-process' | 'tcp' | 'ws';

/** `ClientConnection.write`'s drop report; `cutAfter` is set only for a frame `cutNext` cut short. */
export type OnDropped = (cutAfter?: number) => void;

/**
 * One connected client, as the radio sees it. Created by a transport, registered with
 * `RadioLink.attach`, unregistered with `RadioLink.detach` (exactly once, on whichever side closes first).
 */
export interface ClientConnection {
  /** From `RadioLink.allocConnectionId(kind)`, e.g. `'in-process-1'`, `'tcp-2'`. Deterministic per radio. */
  readonly id: string;
  readonly kind: ConnectionKind;
  /** False after close (either side). Writes to a closed connection are ignored. */
  readonly open: boolean;
  /**
   * Radio → client: one complete, already-encoded companion frame (code byte + body). The transport applies
   * faults and framing ('>' + len16 LE + frame for TCP). Never throws; never synchronously re-enters the radio.
   * `fault`: a `faults.replyTo` fault the radio applies to this response frame (from `takeReplyFault`). The radio
   * handles a `duplicate` itself (two plain writes) and never passes one here.
   * `onDropped` is called (at most once) when the frame will never reach the client: synchronously when a fault
   * drops it (`dropNext`, a `replyTo` drop), later when a disconnect discards it while it waits for delivery
   * (`delay`, a `replyTo` delay) or a `cutNext` cut discards it. A frame `cutNext` cuts calls it with `cutAfter`, the
   * number of framed bytes the client did get.
   */
  write(frame: Uint8Array, fault?: ReplyFault, onDropped?: OnDropped): void;
  /**
   * Optional: called by the radio when it starts handling a decoded command from this connection. Returns (and
   * disarms) the first armed `faults.replyTo` fault that matches it; the radio then passes it to `write` with
   * every response frame it writes to this connection for that command.
   */
  takeReplyFault?(command: Command): ReplyFault | undefined;
  /** Close from the radio side (reboot, `world.stop()`, `faults.disconnect()`). Calls `RadioLink.detach`. */
  close(reason?: string): void;
}

/** What transports need from the radio. `MockRadio` implements it. */
export interface RadioLink {
  /** Radio clock: used for fault `delay`. */
  readonly clock: Clock;
  /** Deterministic connection ids: `${kind}-${n}`, n counting from 1 per radio. */
  allocConnectionId(kind: ConnectionKind): string;
  /** A client connected; from now on pushes go to it too. */
  attach(conn: ClientConnection): void;
  /** A client went away (either side). Idempotent. */
  detach(conn: ClientConnection, reason?: string): void;
  /**
   * One complete client→radio command frame. The radio processes frames strictly one at a time, in arrival
   * order across all connections (firmware has a single loop). Resolves once the command is fully handled and
   * every frame it wrote has been passed to `conn.write`. Rejects only on internal errors / strict-mode warnings.
   */
  handleFrame(bytes: Uint8Array, conn: ClientConnection): Promise<void>;
  /**
   * Optional: a client→radio frame that a transport fault (`dropNextIn`) dropped instead of calling `handleFrame`.
   * MockRadio logs it, decoded and marked `dropped`, in arrival order, but never dispatches it.
   */
  handleDroppedFrame?(bytes: Uint8Array, conn: ClientConnection): Promise<void>;
  /**
   * Optional: report a client-side protocol problem the transport swallowed (e.g. an oversize BLE write that
   * firmware drops). MockRadio records it as a warning (strict mode: throws `StrictModeError`).
   */
  warn?(message: string, details?: unknown): void;
}

// ---------------------------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------------------------

export interface InProcessOptions {
  /** Initial faults for this connection. `refuse` here = connect fails (state 'error', never attached). */
  faults?: FaultSettings;
}

export interface TcpListenOptions {
  /** 0 = ephemeral; the bound port is in the handle. */
  port: number;
  /** Default '127.0.0.1'. */
  host?: string;
  /** Listener faults: `refuse`, plus defaults copied to each new connection's `faults`. */
  faults?: FaultSettings;
  /**
   * Radio→client bytes Node may buffer for one connection whose peer stopped reading; past it the connection is
   * dropped (close reason 'write buffer overflow …'). Default DEFAULT_MAX_BUFFERED_BYTES (1 MiB).
   */
  maxBufferedBytes?: number;
}

/** A running TCP listener. */
export interface TcpServerHandle {
  readonly kind: 'tcp';
  readonly host: string;
  readonly port: number;
  /** Listener-level faults (`refuse`; `disconnect()` drops every connection). */
  readonly faults: Faults;
  /** Currently open connections, oldest first. */
  readonly connections: readonly TcpConnectionInfo[];
  /** Errors from rejected `handleFrame` calls (each closed its connection). */
  readonly errors: readonly unknown[];
  /** Stop listening and close every connection. Idempotent. */
  close(): Promise<void>;
}

export interface TcpConnectionInfo {
  readonly connection: ClientConnection;
  /** Per-connection faults (initialised from the listener's settings). */
  readonly faults: Faults;
  readonly remoteAddress?: string;
  readonly remotePort?: number;
}

// ---------------------------------------------------------------------------------------------
// WebSocket (M3, DESIGN §11, docs/M3-CONTRACTS.md §7.1)
// ---------------------------------------------------------------------------------------------

/**
 * WebSocket payload framing: `'frame'` (default) = one binary message per companion frame, both directions;
 * `'serial'` = the TCP serial framing ('<'/'>' + len16 LE + frame) carried in binary messages, for bridges that
 * forward the serial stream (the deframer handles frames split across / joined within messages).
 */
export type WsFraming = 'frame' | 'serial';

export interface WsListenOptions {
  /** 0 = ephemeral; the bound port is in the handle. */
  port: number;
  /** Default '127.0.0.1'. */
  host?: string;
  /** Accept upgrades on this path only. Default: any path. */
  path?: string;
  framing?: WsFraming;
  /** Listener faults: `refuse` (upgrade rejected with HTTP 503), plus defaults for each new connection. `splitWrites` applies to `'serial'` framing only. */
  faults?: FaultSettings;
  /**
   * Radio→client bytes Node may buffer for one connection whose peer stopped reading; past it the connection is
   * dropped (close reason 'write buffer overflow …'). Default DEFAULT_MAX_BUFFERED_BYTES (1 MiB).
   */
  maxBufferedBytes?: number;
}

/** A running WebSocket listener. */
export interface WsServerHandle {
  readonly kind: 'ws';
  readonly host: string;
  readonly port: number;
  /** `ws://host:port/` (+ path). */
  readonly url: string;
  readonly framing: WsFraming;
  readonly faults: Faults;
  readonly connections: readonly WsConnectionInfo[];
  /** Errors from rejected `handleFrame` calls (each closed its connection). */
  readonly errors: readonly unknown[];
  /** Stop listening and close every connection (close code 1001). Idempotent. */
  close(): Promise<void>;
}

export interface WsConnectionInfo {
  readonly connection: ClientConnection;
  readonly faults: Faults;
  readonly remoteAddress?: string;
  readonly remotePort?: number;
}

/** `radio.listen(...)` options. */
export interface ListenOptions {
  tcp?: number | TcpListenOptions;
  /** M3: WebSocket listener (a bare number = port with defaults). */
  ws?: number | WsListenOptions;
}

/** `radio.listen(...)` result. */
export interface ListenHandle {
  tcp?: TcpServerHandle;
  /** M3. */
  ws?: WsServerHandle;
  /** Close every listener started by this call. */
  close(): Promise<void>;
}
