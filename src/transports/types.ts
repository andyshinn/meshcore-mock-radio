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
  /** Listener-level: refuse new connections while true (TCP accepts then destroys; in-process → state 'error'). */
  refuse?: boolean;
}

/** Live, mutable fault controls. Counters decrement as they fire. */
export interface Faults {
  dropNext: number;
  dropNextIn: number;
  delay: Duration;
  splitWrites: number;
  refuse: boolean;
  /** Drop the connection(s) now, from the radio side (client sees state 'idle' / socket close). */
  disconnect(): void;
  /** Restore all settings to 0/false. */
  reset(): void;
}

// ---------------------------------------------------------------------------------------------
// Radio side
// ---------------------------------------------------------------------------------------------

export type ConnectionKind = 'in-process' | 'tcp' | 'ws';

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
   * `onDropped` is called (at most once) when the frame will never reach the client: synchronously when a fault
   * drops it (`dropNext`), later when a disconnect discards it while it waits for delivery (`delay`).
   */
  write(frame: Uint8Array, onDropped?: () => void): void;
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
