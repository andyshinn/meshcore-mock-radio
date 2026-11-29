/**
 * Mesh-layer contracts (docs/M2-CONTRACTS.md §3). The `Mesh` class in ./index.ts is a port of
 * firmware `mesh::Dispatcher` receive/send plumbing plus `mesh::Mesh::onRecvPacket` routing
 * (fw: Dispatcher.cpp:191-262, Mesh.cpp:41-357, 637-741). Every simulated node — the radio under test,
 * remote companions, repeaters — owns one `Mesh` and supplies `MeshHooks`, exactly as each firmware
 * subclasses `mesh::Mesh` and overrides its virtuals (fw: Mesh.h:51-167).
 *
 * Type-only module: no runtime code.
 */
import type { Clock, Duration, TimerHandle } from '../clock/types.js';
import type { Identity } from '../crypto/identity.js';
import type { Packet } from '../packet/packet.js';
import type { PathHashSize } from '../packet/path.js';
import type { TracePayload } from '../packet/payloads/trace.js';
import type { Prng } from '../util/prng.js';

/** World-unique node id (e.g. `'radio'`, `'alice'`). Simulation metadata only; never on air. */
export type NodeId = string;

/**
 * Per-copy receive metadata. One `RxInfo` per delivered copy of a transmission (World → node).
 * Firmware keeps these as `_radio->getLastSNR()/getLastRSSI()` and `pkt->_snr = snr * 4`
 * (fw: Dispatcher.cpp:199, 206).
 */
export interface RxInfo {
  /** dB, float. Wire form everywhere is `(int8)(snr * 4)` (see codec `snrToWire`). */
  snr: number;
  /** dBm. Wire form is `(int8)rssi`. */
  rssi: number;
  /** The neighbour whose transmission this is (simulation metadata, for logs/tests only). */
  from: NodeId;
  /** `clock.now()` (epoch ms) at delivery. */
  at: number;
  /**
   * Relays this copy actually traversed before it was heard (simulation metadata, firmware has no such field):
   * the `relays` of the transmission it belongs to (`OnAirEntry.relays`). Set by the World on every delivery;
   * absent on copies handed to `receiveRaw` by hand (read as 0).
   */
  relays?: number;
}

/**
 * Simulation metadata the router attaches to each transmission (never on air). Firmware has no equivalent: it is
 * how the World learns how many relays a packet has crossed, for every route type (see `OnAirEntry.relays`).
 */
export interface TxMeta {
  /**
   * Relays the packet has traversed including this transmission: 0 when the node originates it, the inbound copy's
   * `RxInfo.relays` + 1 when it relays one (flood re-broadcast, direct next hop, ACK / multipart ACK forward, TRACE).
   */
  relays: number;
}

/**
 * A parsed inbound packet as the hooks see it. Mirrors the firmware `Packet*` handed to the
 * `on*Recv` virtuals, plus the RX metadata firmware reads from the radio driver.
 */
export interface InboundPacket {
  /** Structurally decoded packet. Treat as read-only: the router clones before mutating paths. */
  readonly packet: Packet;
  /** The exact bytes heard on air (what the RX log reports). */
  readonly raw: Uint8Array;
  readonly rx: RxInfo;
  /** fw: Packet.h `markDoNotRetransmit()` — e.g. an ACK addressed to this node (helpers-BaseChatMesh.cpp:376). */
  markDoNotRetransmit(): void;
  readonly doNotRetransmit: boolean;
}

/**
 * One candidate sender returned by `searchPeersByHash` (fw: Mesh.h:78-85 searchPeersByHash +
 * getPeerSharedSecret). `ref` is the hook owner's own record (e.g. the radio's `ContactEntry`).
 */
export interface PeerMatch<P = unknown> {
  publicKey: Uint8Array;
  /** 32-byte ECDH shared secret (`ContactInfo::getSharedSecret`, fw: helpers-ContactInfo.h:21-27). */
  secret: Uint8Array;
  ref: P;
}

/** One candidate channel returned by `searchChannelsByHash` (fw: Mesh.h:153, `GroupChannel`, Mesh.h:7-11). */
export interface ChannelMatch<C = unknown> {
  /** Channel hash byte (fw: helpers-BaseChatMesh.cpp:918, 939-941). */
  hash: number;
  /** 16- or 32-byte secret, exactly as stored (group crypto zero-pads to 32). */
  secret: Uint8Array;
  ref: C;
}

/** Decoded ADVERT handed to `onAdvertRecv` after signature verification (fw: Mesh.cpp:252-291). */
export interface AdvertRecv {
  publicKey: Uint8Array;
  /** Sender RTC, unix seconds. */
  timestamp: number;
  /** app_data clamped to MAX_ADVERT_DATA_SIZE (fw: Mesh.cpp:269). */
  appData: Uint8Array;
}

/** Decoded PATH plaintext handed to `onPeerPathRecv` (fw: Mesh.cpp:160-171). */
export interface PathRecv {
  /** Encoded `path_len` byte (hash size bits + hop count). */
  pathLen: number;
  /** `pathByteLength(pathLen)` bytes. */
  path: Uint8Array;
  /** `data[k] & 0x0F` (fw: Mesh.cpp:170). PATH_EXTRA_TYPE_NONE-masked = 0x0F means "none". */
  extraType: number;
  /** Remainder of the decrypted block — may carry zero padding (fw: Mesh.cpp:172). */
  extra: Uint8Array;
}

/** Arguments of `onTraceRecv` (fw: Mesh.cpp:42-56, Mesh.h:107). */
export interface TraceRecv extends TracePayload {
  /** Per-hop SNR bytes collected so far (the packet `path`), int8 dB×4 each. */
  pathSnrs: Uint8Array;
}

/**
 * The firmware virtuals a node overrides. Every member is optional; an omitted member behaves like
 * the `mesh::Mesh` base implementation (no-op / `false` / no matches). Hooks run synchronously inside
 * `Mesh.receive`; anything they transmit goes through the same `Mesh` (`sendFlood`/`sendDirect`/…).
 */
export interface MeshHooks<P = unknown, C = unknown> {
  /** Every raw copy, BEFORE parsing and dedup (fw: Dispatcher.cpp:199 `logRxRaw`). */
  logRxRaw?(raw: Uint8Array, rx: RxInfo): void;
  /** Every successfully parsed copy, before routing (fw: Dispatcher.cpp:238 `logRx`). */
  logRx?(inbound: InboundPacket): void;
  /** Every packet this node actually puts on air (fw: Dispatcher.h:162 `logTx`). */
  logTx?(packet: Packet, raw: Uint8Array): void;
  /**
   * A send the router dropped because the packet cannot be put on air (invalid path_len, payload or
   * frame too long — fw: Dispatcher.cpp:372-374, 320-323, 333 `logTxFail`). Firmware drops these
   * silently; the hook lets a node surface them (e.g. as a world warning). Additive (mesh implementer).
   */
  logTxFail?(packet: Packet, reason: string): void;
  /** fw: Mesh.cpp:14 — base returns false (no forwarding). Repeaters/client-repeat return true. */
  allowPacketForward?(packet: Packet): boolean;
  /** fw: Mesh.h:51 — return true to drop an inbound flood before payload handling. */
  filterRecvFloodPacket?(packet: Packet): boolean;
  /**
   * fw: Mesh.h:78 — candidates whose public key hash (first PATH_HASH_SIZE byte) equals `hash`.
   * Firmware caps results at MAX_SEARCH_RESULTS 24 (fw: helpers-BaseChatMesh.h:12, .cpp:205).
   */
  searchPeersByHash?(hash: number): readonly PeerMatch<P>[];
  /** fw: Mesh.h:153 — at most `max` (4) channels whose hash byte equals `hash`. */
  searchChannelsByHash?(hash: number, max: number): readonly ChannelMatch<C>[];
  /** REQ / RESPONSE / TXT_MSG decrypted from `peer` (fw: Mesh.h:95). `data` is block-padded plaintext. */
  onPeerDataRecv?(inbound: InboundPacket, payloadType: number, peer: PeerMatch<P>, data: Uint8Array): void;
  /**
   * PATH decrypted from `peer` (fw: Mesh.h:116). Return true to have the router send the
   * reciprocal path return when the PATH arrived by flood (fw: Mesh.cpp:173-177).
   */
  onPeerPathRecv?(inbound: InboundPacket, peer: PeerMatch<P>, path: PathRecv): boolean;
  /** ANON_REQ addressed to this node, decrypted (fw: Mesh.h:130). */
  onAnonDataRecv?(inbound: InboundPacket, secret: Uint8Array, senderPublicKey: Uint8Array, data: Uint8Array): void;
  /** GRP_TXT / GRP_DATA decrypted with `channel` (fw: Mesh.h:161). */
  onGroupDataRecv?(inbound: InboundPacket, payloadType: number, channel: ChannelMatch<C>, data: Uint8Array): void;
  /** Verified ADVERT from another node (fw: Mesh.h:122). Own adverts never reach this (fw: Mesh.cpp:263). */
  onAdvertRecv?(inbound: InboundPacket, advert: AdvertRecv): void;
  /** ACK crc (plain, early direct, or multipart) (fw: Mesh.h:167, Mesh.cpp:79-87, 117-129, 300-324). */
  onAckRecv?(inbound: InboundPacket, ackCrc: number): void;
  /** TRACE reached the end of its path at this node (fw: Mesh.h:107, Mesh.cpp:55-56). */
  onTraceRecv?(inbound: InboundPacket, trace: TraceRecv): void;
  /** Zero-hop CONTROL (fw: Mesh.h:141, Mesh.cpp:70-76). */
  onControlDataRecv?(inbound: InboundPacket): void;
  /** Direct RAW_CUSTOM (fw: Mesh.h:146, Mesh.cpp:292-299). */
  onRawDataRecv?(inbound: InboundPacket): void;
  /** fw: Mesh.cpp:17-21 / companion_radio-MyMesh.cpp:278-281. Default 0 in the mock (see contracts §3.4). */
  getRetransmitDelay?(packet: Packet): number;
  /** fw: Mesh.cpp:22-24. Default 0. */
  getDirectRetransmitDelay?(packet: Packet): number;
  /** fw: Mesh.cpp:25-27 / companion_radio-MyMesh.cpp:287-289 (`prefs.multi_acks`). Default 0. */
  getExtraAckTransmitCount?(): number;
}

/** Minimal scheduler the router needs. Both `Clock` and the world's `TimerScope` satisfy it. */
export type MeshScheduler = Pick<Clock, 'now'> & {
  setTimeout(fn: () => void, delay: Duration): TimerHandle;
};

export interface MeshOptions<P = unknown, C = unknown> {
  /** This node's identity (`self_id`). Replaceable later via `Mesh.setIdentity`. */
  self: Identity;
  hooks: MeshHooks<P, C>;
  /** Used for send delays. Nodes pass the world `TimerScope` so `world.stop()` cancels them. */
  scheduler: MeshScheduler;
  /**
   * Put encoded bytes on air NOW (the node forwards to `world.transmit`). Called synchronously from
   * `send*` when the delay is 0, otherwise from a scheduler callback. Return `false` when nothing went on
   * air (sender offline, world stopped): the sent counters and `hooks.logTx` are then skipped. Any other
   * return value (including none) counts as transmitted. `meta` carries the relay count (see `TxMeta`).
   */
  transmit(raw: Uint8Array, packet: Packet, meta: TxMeta): boolean | undefined;
  /** Seen-table capacity. Default 160 = MAX_PACKET_HASHES (upstream src/helpers/SimpleMeshTables.h:9 @ companion-v1.18.0). */
  seenCapacity?: number;
  /**
   * Randomness for router-originated packets: the reciprocal path return's 4 random bytes
   * (fw: Mesh.cpp:176, 477). Default: a stream seeded from `self.publicKey`, so it stays deterministic.
   * Nodes should pass `world.forkPrng('node:<id>')`. Additive (mesh implementer).
   */
  prng?: Prng;
}

/**
 * Counters behind GET_STATS (fw: companion_radio-MyMesh.cpp:1914-1963, Dispatcher.h:126-127, 183-189).
 * Mutated by the router only.
 */
export interface MeshStats {
  /** Raw copies heard (radio driver `getPacketsRecv`), including unparsable ones. */
  rawRecv: number;
  /** Packets put on air (radio driver `getPacketsSent`). */
  rawSent: number;
  /** fw: Dispatcher.h:126 n_sent_flood / n_sent_direct (counted when actually transmitted). */
  sentFlood: number;
  sentDirect: number;
  /** fw: Dispatcher.h:127 n_recv_flood / n_recv_direct (fw: Dispatcher.cpp:241, 256) — parsed packets. */
  recvFlood: number;
  recvDirect: number;
  /** Mock approximation of `getPacketsRecvErrors`: raw copies that failed `tryParsePacket`. */
  recvErrors: number;
  /** Last delivered copy's SNR (dB) / RSSI (dBm); 0 before anything is heard. */
  lastSnr: number;
  lastRssi: number;
  /** Flood / direct duplicates suppressed by the seen table (SimpleMeshTables `_flood_dups`/`_direct_dups`). */
  floodDups: number;
  directDups: number;
}

/** Options for `Mesh.sendFlood` (fw: Mesh.cpp:637-691). */
export interface SendFloodOptions {
  delayMs?: number;
  /** 1..3; companion uses `prefs.path_hash_mode + 1` (fw: companion_radio-MyMesh.cpp:493). Default 1. */
  pathHashSize?: PathHashSize;
  /** When given, sends ROUTE_TYPE_TRANSPORT_FLOOD with these codes (fw: Mesh.cpp:664-691). */
  transportCodes?: [number, number];
}

/** Options for `Mesh.sendDirect` / `Mesh.sendZeroHop` (fw: Mesh.cpp:693-741). */
export interface SendDirectOptions {
  delayMs?: number;
  /** sendZeroHop only: ROUTE_TYPE_TRANSPORT_DIRECT with these codes (fw: Mesh.cpp:728-741). */
  transportCodes?: [number, number];
}

/**
 * The send-side surface of a `Mesh`, as handlers and node models use it. Test fixtures implement this
 * with recorders instead of a real router.
 */
export interface MeshSender {
  readonly self: Identity;
  readonly stats: Readonly<MeshStats>;
  /** fw: Mesh.cpp:637 — sets FLOOD route + empty path of `pathHashSize`, marks seen, transmits after delay. */
  sendFlood(packet: Packet, opts?: SendFloodOptions): void;
  /**
   * fw: Mesh.cpp:693 — sets DIRECT route and copies `outPath` (`outPathLen` is the encoded path_len byte);
   * TRACE appends the path to the payload instead (fw: Mesh.cpp:699-705). Marks seen, transmits after delay.
   */
  sendDirect(packet: Packet, outPath: Uint8Array, outPathLen: number, opts?: SendDirectOptions): void;
  /** fw: Mesh.cpp:717 — DIRECT with an empty path. */
  sendZeroHop(packet: Packet, opts?: SendDirectOptions): void;
}

// ---------------------------------------------------------------------------------------------
// Channels (shared by MockRadio options and node models)
// ---------------------------------------------------------------------------------------------

/**
 * How callers name a channel:
 * - `'Public'` → the built-in public PSK (fw: companion_radio-MyMesh.cpp:114, :1002);
 * - `'#name'` → hashtag secret SHA-256('#name')[0..16] (crypto `hashtagChannelSecret`);
 * - `{ name, secret }` → explicit secret: 16/32 raw bytes, or a string that is 32/64 hex chars or a
 *   base64 PSK that decodes to 16/32 bytes (fw: helpers-BaseChatMesh.cpp:911-925).
 * Any other bare string throws (no secret can be derived).
 */
export type ChannelInput = string | { name: string; secret?: Uint8Array | string };

/** A channel with its key material resolved. */
export interface ResolvedChannel {
  name: string;
  /** 16 or 32 bytes as given (radio SET_CHANNEL accepts only 16 — fw: companion_radio-MyMesh.cpp:1774). */
  secret: Uint8Array;
  /** fw: helpers-BaseChatMesh.cpp:933-945 `setChannel` hash rule (crypto `channelHash`). */
  hash: number;
}

// ---------------------------------------------------------------------------------------------
// Chat helpers (BaseChatMesh logic shared by MockRadio and CompanionNode)
// ---------------------------------------------------------------------------------------------

/** Input of `composeTextMessage` (fw: helpers-BaseChatMesh.cpp:451-470 composeMsgPacket, :492-501 sendCommandData). */
export interface ComposeTextInput {
  self: Identity;
  recipientPublicKey: Uint8Array;
  /** ECDH secret with the recipient. */
  secret: Uint8Array;
  /** Sender RTC, unix seconds. */
  timestamp: number;
  /** 0..255 for PLAIN (extended tail when > 3), 0..3 otherwise. */
  attempt: number;
  text: string;
  /**
   * Raw text bytes, used instead of `text` when set (C string: cut at the first NUL). Firmware memcpy's the
   * client's bytes and checks `strlen` against MAX_TEXT_LEN on them (fw: helpers-BaseChatMesh.cpp:452-459), so
   * bytes that are not valid UTF-8 must not be decoded and re-encoded.
   */
  textBytes?: Uint8Array;
  /** TXT_TYPE; default PLAIN. CLI_DATA/CLI_COMMAND produce no expected ACK (fw: :492-501). */
  txtType?: number;
  /**
   * SIGNED_PLAIN only: the original author whose first 4 key bytes are embedded (room server push,
   * fw: simple_room_server-MyMesh.cpp:77-79). Default `self.publicKey`. Additive (mesh implementer).
   */
  authorPublicKey?: Uint8Array;
}

export interface ComposedText {
  /** TXT_MSG datagram; route is set by the subsequent send*. */
  packet: Packet;
  /** fw: helpers-BaseChatMesh.cpp:462 — uint32 (LE) of sha256(timestamp|flags|text ‖ sender pub)[0..4]; 0 when none. */
  expectedAck: number;
}
