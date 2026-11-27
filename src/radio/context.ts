/**
 * The context handed to command handlers and on-air receivers (docs/M2-CONTRACTS.md §3.2).
 *
 * `MockRadio` builds one `RadioContext` per command (it knows the requesting connection) and one shared
 * `RadioCoreContext` for on-air receivers (no requester → no `reply`). Tests build them from stubs
 * (`tests/radio/helpers/context.ts`), so handlers and receivers are unit-testable without a World.
 *
 * Type-only module: no runtime code.
 */
import type { Clock } from '../clock/types.js';
import type { Command, Frame } from '../codec/index.js';
import type { CodecContext } from '../codec/types.js';
import type { Identity } from '../crypto/identity.js';
import type { MeshSender } from '../mesh/types.js';
import type { Packet } from '../packet/packet.js';
import type { PathHashSize } from '../packet/path.js';
import type { ClientConnection } from '../transports/types.js';
import type { Prng } from '../util/prng.js';
import type { NodeRtc } from '../world/node.js';
import type { TimerScope, WorldPort } from '../world/types.js';
import type { RadioState } from './state.js';
import type { ContactEntry, RadioProfile } from './types.js';

/**
 * How `ctx.transmit` routes a packet.
 * - `flood`: `mesh.sendFlood` with `pathHashSize` default `state.prefs.pathHashMode + 1` and scope per
 *   `MyMesh::sendFloodScoped` (fw: companion_radio-MyMesh.cpp:491-525): `'auto'` (default) = unscoped when
 *   `state.sendUnscoped`, else `state.sendScope` if set, else `prefs.defaultScope.key` if set (transport code
 *   via crypto `calcTransportCode`, codes `[code, 0]`), else plain FLOOD; `'default'` = only
 *   `prefs.defaultScope` (SEND_SELF_ADVERT flood, fw: companion_radio-MyMesh.cpp:1303-1307); `'none'` = always
 *   plain FLOOD.
 * - `direct`: `mesh.sendDirect(packet, outPath, outPathLen)`.
 * - `zero-hop`: `mesh.sendZeroHop(packet)`.
 */
export type TransmitRoute =
  | { route: 'flood'; delayMs?: number; pathHashSize?: PathHashSize; scope?: 'auto' | 'default' | 'none' }
  | { route: 'direct'; outPath: Uint8Array; outPathLen: number; delayMs?: number }
  | { route: 'zero-hop'; delayMs?: number };

/** Everything except the requester. Used by on-air receivers. */
export interface RadioCoreContext {
  readonly state: RadioState;
  /** World clock (epoch ms) — `msg_sent`, round trips, timeouts. */
  readonly clock: Clock;
  /** World-owned timers (cancelled by `world.stop()`); never use `clock.setTimeout` directly. */
  readonly timers: TimerScope;
  /** The radio's RTC (unix seconds; GET/SET_DEVICE_TIME, lastmod, message timestamps). */
  readonly rtc: NodeRtc;
  /** The radio's PRNG stream (`world.forkPrng('node:<id>')`). */
  readonly prng: Prng;
  readonly profile: RadioProfile;
  /** `{ fwVerCode: profile.fwVerCode, appTargetVer: state.appTargetVer, maxFrameSize: 176 }`, read at call time. */
  readonly codec: CodecContext;
  /** Send primitives of the radio's router. */
  readonly mesh: MeshSender;
  /** For warnings and timers only. Never read other nodes' state through it. */
  readonly world: WorldPort;
  /** Current self identity (`self_id`). */
  readonly identity: Identity;
  /** Replace the identity everywhere (node, mesh, state) — IMPORT_PRIVATE_KEY (fw: companion_radio-MyMesh.cpp:1537-1555). */
  setIdentity(id: Identity): void;

  /** True while ≥ 1 client is connected (firmware `_serial->isConnected()`). */
  isConnected(): boolean;
  /**
   * Write a push (or any frame) to every connected client and log it. No-op (but logged with `conns: []`)
   * when none is connected. Frames > MAX_FRAME_SIZE are dropped with a warning
   * (fw: helpers-ArduinoSerialInterface.cpp:25-28).
   */
  push(frame: Frame | Uint8Array): void;
  /**
   * Encode now (layout fixed at queue time, like firmware's byte copy) and append to the offline queue with
   * firmware's overflow rule (fw: companion_radio-MyMesh.cpp:224-246), then push MSG_WAITING when connected
   * (fw: :471-472, :586-589).
   */
  queueOffline(frame: Frame): void;
  /** Route and send a packet (see `TransmitRoute`). */
  transmit(packet: Packet, route: TransmitRoute): void;
  /**
   * Direct along `contact.outPath` when known, else flood with scope 'auto' — the pattern used by sendMessage,
   * sendRequest, sendAckTo (fw: helpers-BaseChatMesh.cpp:43-58, 473-490).
   */
  transmitTo(contact: ContactEntry, packet: Packet, opts?: { delayMs?: number }): void;
  /** Cached ECDH secret with a contact (fw: helpers-ContactInfo.h:21-27). */
  sharedSecret(contact: ContactEntry): Uint8Array;
  /** Estimated LoRa airtime (ms) for `lenBytes` at the current radio params (`_radio->getEstAirtimeFor`). */
  airtimeMs(lenBytes: number): number;
  /** World warning with this radio as source (throws in strict mode). */
  warn(message: string, details?: unknown): void;
  /**
   * REBOOT / FACTORY_RESET: drop all client connections and reset RAM state (contacts/channels/prefs persist).
   * `reason` only labels the radio's `'reboot'` event (default `'reboot'`).
   */
  reboot(reason?: 'reboot' | 'factory-reset'): void;
}

/** Per-command context. */
export interface RadioContext extends RadioCoreContext {
  /** The connection the command came from; replies go only to it. */
  readonly conn: ClientConnection;
  readonly command: Command;
  /** Encode with `codec` and write to `conn` (logged as a response or push by code). */
  reply(frame: Frame | Uint8Array): void;
  /** `reply({ type: 'OK' })` (fw: companion_radio-MyMesh.cpp:153-156). */
  ok(): void;
  /** `reply({ type: 'ERR', errCode })` (fw: companion_radio-MyMesh.cpp:158-162). */
  err(errCode: number): void;
  /** `reply({ type: 'DISABLED' })` (fw: companion_radio-MyMesh.cpp:165-169). */
  disabled(): void;
}
