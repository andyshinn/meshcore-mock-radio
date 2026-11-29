/**
 * Per-node packet router: port of firmware `Dispatcher::checkRecv`/`processRecvPacket`/`checkSend`
 * plumbing and `Mesh::onRecvPacket`/`routeRecvPacket`/`send*` (fw: Dispatcher.cpp:191-262, 307-378,
 * Mesh.cpp:41-402, 637-741). See docs/M2-CONTRACTS.md §2.3-2.4, §3.1.
 */
import {
  CIPHER_MAC_SIZE,
  MAX_ADVERT_DATA_SIZE,
  MAX_PATH_HASH_COUNT,
  MAX_PATH_SIZE,
  PATH_EXTRA_TYPE_MASK,
  PATH_HASH_SIZE,
  PAYLOAD_TYPE,
  PUB_KEY_SIZE,
  ROUTE_TYPE,
  SIGNATURE_SIZE,
  TRACE_FLAG_PATH_SZ_MASK,
} from '../constants/packet.js';
import { verifyAdvert } from '../crypto/advert.js';
import { macThenDecrypt } from '../crypto/cipher.js';
import { sharedSecret } from '../crypto/ecdh.js';
import type { Identity } from '../crypto/identity.js';
import { PacketFormatError } from '../packet/errors.js';
import {
  encodePacket,
  isRouteDirect,
  isRouteFlood,
  type Packet,
  packetPathLen,
  pathHashCount,
  tryDecodePacket,
} from '../packet/packet.js';
import { decodePathLen, isValidPathLen, type PathHashSize } from '../packet/path.js';
import { multipartAckInner } from '../packet/payloads/multipart.js';
import { TRACE_HEADER_SIZE } from '../packet/payloads/trace.js';
import { bytesEqual, concatBytes } from '../util/bytes.js';
import { createPrng, type Prng } from '../util/prng.js';
import { createAck, createMultiAck, createPathReturn } from './builders.js';
import { DEFAULT_SEEN_CAPACITY, SeenTable } from './seen.js';
import type {
  InboundPacket,
  MeshHooks,
  MeshOptions,
  MeshScheduler,
  MeshSender,
  MeshStats,
  PathRecv,
  PeerMatch,
  RxInfo,
  SendDirectOptions,
  SendFloodOptions,
} from './types.js';

/** Multi-ACK spacing (fw: Mesh.cpp:373, 389; helpers-BaseChatMesh.cpp:52). */
const MULTI_ACK_SPACING_MS = 300;
/** Delay of the reciprocal path return (fw: Mesh.cpp:177). */
const RECIPROCAL_PATH_DELAY_MS = 500;

const EMPTY = new Uint8Array(0);

/** Structural copy, so a relay/send never mutates a packet someone else holds. */
export function clonePacket(p: Packet): Packet {
  const out: Packet = {
    routeType: p.routeType,
    payloadType: p.payloadType,
    payloadVersion: p.payloadVersion,
    pathHashSize: p.pathHashSize,
    path: p.path.slice(),
    payload: p.payload.slice(),
  };
  if (p.transportCodes) out.transportCodes = [p.transportCodes[0], p.transportCodes[1]];
  return out;
}

/** `(int8_t)(snr * 4)` as firmware stores `pkt->_snr` and appends it to a TRACE path (fw: Dispatcher.cpp:206, Mesh.cpp:61). */
export function snrToTraceByte(snr: number): number {
  const v = Math.max(-128, Math.min(127, Math.trunc(snr * 4)));
  return v & 0xff;
}

/** `TxMeta.relays` for a packet relayed from `inbound`: one more than the copy that was accepted. */
function relayedOnce(inbound: InboundPacket): number {
  return (inbound.rx.relays ?? 0) + 1;
}

function readU32(b: Uint8Array, at: number): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

function asDirect(p: Packet): Packet {
  // fw: Mesh.cpp:386-387, 397-398 — header &= ~PH_ROUTE_MASK; header |= ROUTE_TYPE_DIRECT (codes dropped).
  const out = clonePacket(p);
  out.routeType = ROUTE_TYPE.DIRECT;
  delete out.transportCodes;
  return out;
}

/** fw: Mesh.cpp:334-342 removeSelfFromPath — drop the first hop. */
function removeSelfFromPath(p: Packet): Packet {
  const out = clonePacket(p);
  out.path = p.path.slice(p.pathHashSize);
  return out;
}

class Inbound implements InboundPacket {
  private marked = false;
  constructor(
    readonly packet: Packet,
    readonly raw: Uint8Array,
    readonly rx: RxInfo,
  ) {}
  /**
   * fw: Packet.h:89 — firmware sets `header = 0xFF`, which also makes later `isRouteFlood()` checks on the
   * same packet false (e.g. helpers-BaseChatMesh.cpp:376-378). The mock keeps the packet intact and only
   * records the flag; receivers that read the route after marking must mirror that themselves.
   */
  markDoNotRetransmit(): void {
    this.marked = true;
  }
  get doNotRetransmit(): boolean {
    return this.marked;
  }
}

/**
 * Per-node packet router. Port of `Dispatcher::checkRecv`/`processRecvPacket` and
 * `Mesh::onRecvPacket`/`routeRecvPacket` plus `Mesh::send*`.
 *
 * Receive pipeline for each delivered copy (`receive(raw, rx)`), in firmware order:
 *  1. `stats.rawRecv++`, `hooks.logRxRaw(raw, rx)` — BEFORE parsing and dedup (fw: Dispatcher.cpp:199).
 *  2. `tryDecodePacket(raw)`; on failure `stats.recvErrors++` and stop (fw: Dispatcher.cpp:205-213).
 *  3. Build `InboundPacket`; `hooks.logRx`; count recvFlood/recvDirect (fw: Dispatcher.cpp:238-257).
 *     The mock processes floods immediately (no `calcRxDelay` queue — deviation, contracts §3.4).
 *  4. `onRecvPacket` exactly as fw: Mesh.cpp:41-332 — TRACE / zero-hop CONTROL / direct relay with
 *     `removeSelfFromPath` / `filterRecvFloodPacket` / per-payload handling with `wasSeen`→`markSeen`
 *     dedup, peer/channel decrypt via the search hooks, `markDoNotRetransmit` when decrypted for us,
 *     reciprocal path return for flood PATH (fw: Mesh.cpp:173-177), multipart ACK unwrap.
 *  5. `routeRecvPacket` (fw: Mesh.cpp:344-357): flood && !doNotRetransmit && room in path &&
 *     `allowPacketForward` → CLONE the packet, append `self.publicKey[0..pathHashSize]` to its path,
 *     and transmit after `getRetransmitDelay`. Direct relay (path[0] matches self) clones, removes self
 *     from the path and transmits after `getDirectRetransmitDelay` (ACKs via `routeDirectRecvAcks`).
 *
 * Every transmit (own or relayed) goes through `options.transmit(encodePacket(p), p, { relays })` and
 * `hooks.logTx`, and bumps rawSent + sentFlood/sentDirect. `relays` (simulation metadata, `TxMeta`) is 0 for
 * packets this node originates and the accepted inbound copy's `rx.relays + 1` for every relay above, so the
 * World can report how many relays a copy really crossed even when a direct route consumed its path.
 *
 * Deviations (all edge cases firmware itself mishandles):
 *  - a packet marked do-not-retransmit by the early direct-ACK hook is not relayed (firmware would relay
 *    it with its mangled 0xFF header, which every receiver drops — fw: Mesh.cpp:85, 89-106, Packet.h:89);
 *  - relays never grow a path past 63 hops (firmware's `setPathHashCount(64)` would corrupt the
 *    hash-size bits — fw: Mesh.cpp:61, 350, Packet.h:82);
 *  - TRACE payloads shorter than 9 bytes and PATH plaintexts whose path runs past the decrypted block are
 *    ignored instead of reading stale buffer bytes (fw: Mesh.cpp:52, 169-172).
 */
export class Mesh<P = unknown, C = unknown> implements MeshSender {
  readonly stats: MeshStats = {
    rawRecv: 0,
    rawSent: 0,
    sentFlood: 0,
    sentDirect: 0,
    recvFlood: 0,
    recvDirect: 0,
    recvErrors: 0,
    lastSnr: 0,
    lastRssi: 0,
    floodDups: 0,
    directDups: 0,
  };
  readonly seen: SeenTable;
  protected readonly hooks: MeshHooks<P, C>;
  protected readonly scheduler: MeshScheduler;
  protected readonly transmitFn: MeshOptions<P, C>['transmit'];
  protected readonly prng: Prng;
  private selfId: Identity;
  /** Bumped by `reset()`: delayed sends queued under an older generation never go on air. */
  private generation = 0;

  constructor(opts: MeshOptions<P, C>) {
    this.selfId = opts.self;
    this.hooks = opts.hooks;
    this.scheduler = opts.scheduler;
    this.transmitFn = opts.transmit;
    this.seen = new SeenTable(opts.seenCapacity ?? DEFAULT_SEEN_CAPACITY);
    this.prng = opts.prng ?? createPrng(readU32(opts.self.publicKey, 0)).fork('mesh');
  }

  get self(): Identity {
    return this.selfId;
  }

  /** Replace `self_id` (IMPORT_PRIVATE_KEY). Does not clear the seen table. */
  setIdentity(id: Identity): void {
    this.selfId = id;
  }

  /**
   * Reset counters (fw: Dispatcher.h:190-192 resetStats; SimpleMeshTables::resetStats; the radio driver's
   * `resetStats` zeroes only n_recv / n_sent / n_recv_errors — upstream src/helpers/radiolib/RadioLibWrappers.h:71).
   * `lastSnr` / `lastRssi` are read from the radio chip, not counters, so they survive (`clear stats`).
   */
  resetStats(): void {
    for (const k of Object.keys(this.stats) as (keyof MeshStats)[]) {
      if (k !== 'lastSnr' && k !== 'lastRssi') this.stats[k] = 0;
    }
    this.seen.resetStats();
  }

  /**
   * Power cycle: everything the Dispatcher/Mesh keep in RAM is lost — the counters, the `SimpleMeshTables`
   * seen ring, and the packet pool / outbound queue, so delayed sends still pending never go on air
   * (fw: companion_radio-MyMesh.cpp:1512-1516 `board.reboot()`; Dispatcher.cpp:356-378 queue in RAM).
   * The identity is kept (it lives in flash).
   */
  reset(): void {
    this.generation++;
    this.resetStats();
    this.stats.lastSnr = 0; // the radio chip is re-initialised too
    this.stats.lastRssi = 0;
    this.seen.reset();
  }

  // ===========================================================================================
  // Receive
  // ===========================================================================================

  /** Handle one delivered copy (see class doc). Never throws on malformed bytes. */
  receive(raw: Uint8Array, rx: RxInfo): void {
    this.stats.rawRecv++;
    this.hooks.logRxRaw?.(raw, rx); // fw: Dispatcher.cpp:199
    this.stats.lastSnr = rx.snr;
    this.stats.lastRssi = rx.rssi;
    const packet = tryDecodePacket(raw); // fw: Dispatcher.cpp:205 tryParsePacket
    if (!packet) {
      this.stats.recvErrors++; // fw: Dispatcher.cpp:210-212
      return;
    }
    const inbound = new Inbound(packet, raw, rx);
    this.hooks.logRx?.(inbound); // fw: Dispatcher.cpp:238
    if (isRouteFlood(packet.routeType))
      this.stats.recvFlood++; // fw: Dispatcher.cpp:241
    else this.stats.recvDirect++; // fw: Dispatcher.cpp:255
    this.onRecvPacket(inbound);
  }

  private wasSeen(p: Packet): boolean {
    const r = this.seen.wasSeen(p);
    this.stats.floodDups = this.seen.floodDups;
    this.stats.directDups = this.seen.directDups;
    return r;
  }

  private allowForward(p: Packet): boolean {
    return this.hooks.allowPacketForward?.(p) ?? false; // fw: Mesh.cpp:14-16
  }

  private isSelfHash(hash: Uint8Array, len: number = PATH_HASH_SIZE): boolean {
    // fw: Identity.h:27-32 isHashMatch — prefix of the public key.
    return hash.length >= len && bytesEqual(hash.subarray(0, len), this.selfId.publicKey.subarray(0, len));
  }

  /** fw: Mesh.cpp:41-332 */
  private onRecvPacket(inbound: Inbound): void {
    const p = inbound.packet;
    const direct = isRouteDirect(p.routeType);

    if (direct && p.payloadType === PAYLOAD_TYPE.TRACE) {
      this.recvDirectTrace(inbound); // fw: Mesh.cpp:42-68
      return;
    }

    // fw: Mesh.cpp:70-76 — zero-hop-only CONTROL subset (bit 7 of payload[0]).
    if (
      direct &&
      p.payloadType === PAYLOAD_TYPE.CONTROL &&
      p.payload.length > 0 &&
      ((p.payload[0] as number) & 0x80) !== 0
    ) {
      if (pathHashCount(p) === 0) this.hooks.onControlDataRecv?.(inbound); // fw: Mesh.cpp:71-73
      return;
    }

    if (direct && pathHashCount(p) > 0) {
      this.recvDirectRelay(inbound); // fw: Mesh.cpp:78-110
      return;
    }

    if (isRouteFlood(p.routeType) && this.hooks.filterRecvFloodPacket?.(p)) return; // fw: Mesh.cpp:112

    switch (p.payloadType) {
      case PAYLOAD_TYPE.ACK: {
        if (p.payload.length < 4) return; // fw: Mesh.cpp:121-122 incomplete ACK
        if (this.wasSeen(p)) return; // fw: Mesh.cpp:123
        this.seen.markSeen(p); // fw: Mesh.cpp:124
        this.hooks.onAckRecv?.(inbound, readU32(p.payload, 0)); // fw: Mesh.cpp:120, 125
        this.routeRecvPacket(inbound); // fw: Mesh.cpp:126
        return;
      }
      case PAYLOAD_TYPE.PATH:
      case PAYLOAD_TYPE.REQ:
      case PAYLOAD_TYPE.RESPONSE:
      case PAYLOAD_TYPE.TXT_MSG:
        this.recvPeerDatagram(inbound); // fw: Mesh.cpp:130-196
        return;
      case PAYLOAD_TYPE.ANON_REQ:
        this.recvAnon(inbound); // fw: Mesh.cpp:197-224
        return;
      case PAYLOAD_TYPE.GRP_DATA:
      case PAYLOAD_TYPE.GRP_TXT:
        this.recvGroup(inbound); // fw: Mesh.cpp:225-251
        return;
      case PAYLOAD_TYPE.ADVERT:
        this.recvAdvert(inbound); // fw: Mesh.cpp:252-291
        return;
      case PAYLOAD_TYPE.RAW_CUSTOM:
        // fw: Mesh.cpp:292-299 — direct only, never flood-routed.
        if (direct && !this.wasSeen(p)) {
          this.seen.markSeen(p);
          this.hooks.onRawDataRecv?.(inbound);
        }
        return;
      case PAYLOAD_TYPE.MULTIPART: {
        // fw: Mesh.cpp:300-324 — only multipart ACKs; not routed onwards.
        const tmp = multipartAckInner(p); // fw: Mesh.cpp:305-310 (payload_len > 2, inner ACK, >= 5 bytes)
        if (!tmp || this.wasSeen(tmp)) return; // fw: Mesh.cpp:312
        this.seen.markSeen(tmp); // fw: Mesh.cpp:313
        this.hooks.onAckRecv?.(new Inbound(tmp, inbound.raw, inbound.rx), readU32(tmp.payload, 0)); // fw: Mesh.cpp:314-317
        return;
      }
      default:
        // fw: Mesh.cpp:326-329 — unknown types (and flood TRACE / non-zero-hop CONTROL) are not routed.
        return;
    }
  }

  /** fw: Mesh.cpp:42-68 */
  private recvDirectTrace(inbound: Inbound): void {
    const p = inbound.packet;
    const pathLen = packetPathLen(p);
    if (pathLen >= MAX_PATH_SIZE) return; // fw: Mesh.cpp:43
    if (p.payload.length < TRACE_HEADER_SIZE) return; // deviation: firmware reads past the payload (fw: Mesh.cpp:44-52)
    const tag = readU32(p.payload, 0); // fw: Mesh.cpp:46
    const authCode = readU32(p.payload, 4); // fw: Mesh.cpp:48
    const flags = p.payload[8] as number; // fw: Mesh.cpp:49
    const pathSz = flags & TRACE_FLAG_PATH_SZ_MASK; // fw: Mesh.cpp:50
    const hashes = p.payload.subarray(TRACE_HEADER_SIZE);
    const offset = pathLen << pathSz; // fw: Mesh.cpp:55
    if (offset >= hashes.length) {
      // fw: Mesh.cpp:56-57 — reached the end of the given path.
      this.hooks.onTraceRecv?.(inbound, { tag, authCode, flags, pathHashes: hashes.slice(), pathSnrs: p.path.slice() });
      return;
    }
    const size = 1 << pathSz;
    const next = hashes.subarray(offset, offset + size);
    // fw: Mesh.cpp:58 — next hop is us, forwarding allowed, not seen.
    if (next.length === size && this.isSelfHash(next, size) && this.allowForward(p) && !this.wasSeen(p)) {
      this.seen.markSeen(p); // fw: Mesh.cpp:59
      if (pathLen + 1 > MAX_PATH_HASH_COUNT) return; // deviation: see class doc
      const fwd = clonePacket(p);
      fwd.path = concatBytes(p.path, Uint8Array.of(snrToTraceByte(inbound.rx.snr))); // fw: Mesh.cpp:61 (SNR, not hash)
      this.queue(fwd, this.hooks.getDirectRetransmitDelay?.(fwd) ?? 0, relayedOnce(inbound)); // fw: Mesh.cpp:63-64
    }
  }

  /** fw: Mesh.cpp:78-110 — direct packet with hops left. */
  private recvDirectRelay(inbound: Inbound): void {
    const p = inbound.packet;
    if (p.payloadType === PAYLOAD_TYPE.ACK && p.payload.length >= 4) {
      this.hooks.onAckRecv?.(inbound, readU32(p.payload, 0)); // fw: Mesh.cpp:79-87 'early received' ACK
    }
    if (inbound.doNotRetransmit) return; // deviation: see class doc
    if (!this.isSelfHash(p.path, p.pathHashSize) || !this.allowForward(p)) return; // fw: Mesh.cpp:89, 109
    const d = this.hooks.getDirectRetransmitDelay?.(p) ?? 0; // fw: Mesh.cpp:90
    const relays = relayedOnce(inbound);
    if (p.payloadType === PAYLOAD_TYPE.MULTIPART) {
      this.forwardMultipartDirect(p, d, relays); // fw: Mesh.cpp:91-92
      return;
    }
    if (p.payloadType === PAYLOAD_TYPE.ACK) {
      // fw: Mesh.cpp:93-99
      if (!this.wasSeen(p)) {
        this.seen.markSeen(p);
        this.routeDirectRecvAcks(removeSelfFromPath(p), false, d, relays);
      }
      return;
    }
    if (!this.wasSeen(p)) {
      // fw: Mesh.cpp:102-106
      this.seen.markSeen(p);
      this.queue(removeSelfFromPath(p), d, relays);
    }
  }

  /** fw: Mesh.cpp:359-377 */
  private forwardMultipartDirect(p: Packet, delayMs: number, relays: number): void {
    const remaining = (p.payload[0] ?? 0) >> 4; // fw: Mesh.cpp:360
    const tmp = multipartAckInner(p); // fw: Mesh.cpp:363-368
    if (!tmp || this.wasSeen(tmp)) return; // fw: Mesh.cpp:370
    this.seen.markSeen(tmp); // fw: Mesh.cpp:371
    // fw: Mesh.cpp:372-373 — multipart ACKs are expected 300 ms apart.
    this.routeDirectRecvAcks(removeSelfFromPath(tmp), false, delayMs + (remaining + 1) * MULTI_ACK_SPACING_MS, relays);
  }

  /** fw: Mesh.cpp:379-402 — re-send an ACK onwards, with this node's extra multi-ACKs first. */
  private routeDirectRecvAcks(p: Packet, doNotRetransmit: boolean, delayMs: number, relays: number): void {
    if (doNotRetransmit) return; // fw: Mesh.cpp:380
    let d = delayMs;
    for (let extra = this.hooks.getExtraAckTransmitCount?.() ?? 0; extra > 0; extra--) {
      // fw: Mesh.cpp:381-392 — sendPacket (not sendDirect): no markSeen.
      const a1 = asDirect({ ...createMultiAck(p.payload, extra), path: p.path, pathHashSize: p.pathHashSize });
      this.queue(a1, d, relays);
      d += MULTI_ACK_SPACING_MS;
    }
    const a2 = asDirect({ ...createAck(p.payload), path: p.path, pathHashSize: p.pathHashSize }); // fw: Mesh.cpp:394-399
    this.queue(a2, d, relays);
  }

  /** fw: Mesh.cpp:130-196 */
  private recvPeerDatagram(inbound: Inbound): void {
    const p = inbound.packet;
    if (2 * PATH_HASH_SIZE + CIPHER_MAC_SIZE >= p.payload.length) return; // fw: Mesh.cpp:139-140 incomplete
    if (this.wasSeen(p)) return; // fw: Mesh.cpp:141
    this.seen.markSeen(p); // fw: Mesh.cpp:142
    const destHash = p.payload[0] as number; // fw: Mesh.cpp:135
    const srcHash = p.payload[1] as number; // fw: Mesh.cpp:136
    const macAndData = p.payload.subarray(2); // fw: Mesh.cpp:138
    if (this.isSelfHash(Uint8Array.of(destHash))) {
      // fw: Mesh.cpp:147-152 — try every candidate whose hash matches src_hash.
      const peers = this.hooks.searchPeersByHash?.(srcHash) ?? [];
      let found = false;
      for (const peer of peers) {
        const data = macThenDecrypt(peer.secret, macAndData); // fw: Mesh.cpp:158
        if (!data || data.length === 0) continue; // fw: Mesh.cpp:159
        if (p.payloadType === PAYLOAD_TYPE.PATH) {
          const path = parsePathRecv(data);
          if (!path) break; // fw: Mesh.cpp:163-166 — reject bad encoding (found stays false)
          if (this.hooks.onPeerPathRecv?.(inbound, peer, path) && isRouteFlood(p.routeType)) {
            this.sendReciprocalPath(inbound, srcHash, peer, path); // fw: Mesh.cpp:173-178
          }
        } else {
          this.hooks.onPeerDataRecv?.(inbound, p.payloadType, peer, data); // fw: Mesh.cpp:181
        }
        found = true; // fw: Mesh.cpp:183-184
        break;
      }
      if (found) inbound.markDoNotRetransmit(); // fw: Mesh.cpp:187-188
    }
    this.routeRecvPacket(inbound); // fw: Mesh.cpp:193
  }

  /** fw: Mesh.cpp:174-177 — send a reciprocal return path to the sender, DIRECTLY along the path it gave us. */
  private sendReciprocalPath(inbound: Inbound, srcHash: number, peer: PeerMatch<P>, path: PathRecv): void {
    const p = inbound.packet;
    const rpath = createPathReturn(
      this.selfId,
      Uint8Array.of(srcHash),
      peer.secret,
      p.path,
      packetPathLen(p),
      0,
      EMPTY,
      this.prng,
    );
    if (rpath) this.sendDirect(rpath, path.path, path.pathLen, { delayMs: RECIPROCAL_PATH_DELAY_MS });
  }

  /** fw: Mesh.cpp:197-224 */
  private recvAnon(inbound: Inbound): void {
    const p = inbound.packet;
    const i = PATH_HASH_SIZE + PUB_KEY_SIZE;
    if (i + 2 >= p.payload.length) return; // fw: Mesh.cpp:203-204 incomplete
    if (this.wasSeen(p)) return; // fw: Mesh.cpp:205
    this.seen.markSeen(p); // fw: Mesh.cpp:206
    if (this.isSelfHash(p.payload.subarray(0, PATH_HASH_SIZE))) {
      const sender = p.payload.slice(PATH_HASH_SIZE, i); // fw: Mesh.cpp:200, 208
      const secret = sharedSecret(this.selfId, sender); // fw: Mesh.cpp:210-211
      const data = macThenDecrypt(secret, p.payload.subarray(i)); // fw: Mesh.cpp:215
      if (data && data.length > 0) {
        this.hooks.onAnonDataRecv?.(inbound, secret, sender, data); // fw: Mesh.cpp:217
        inbound.markDoNotRetransmit(); // fw: Mesh.cpp:218
      }
    }
    this.routeRecvPacket(inbound); // fw: Mesh.cpp:221
  }

  /** fw: Mesh.cpp:225-251 */
  private recvGroup(inbound: Inbound): void {
    const p = inbound.packet;
    if (PATH_HASH_SIZE + 2 >= p.payload.length) return; // fw: Mesh.cpp:231-232 incomplete
    if (this.wasSeen(p)) return; // fw: Mesh.cpp:233
    this.seen.markSeen(p); // fw: Mesh.cpp:234
    const hash = p.payload[0] as number; // fw: Mesh.cpp:228
    const macAndData = p.payload.subarray(PATH_HASH_SIZE); // fw: Mesh.cpp:230
    const channels = (this.hooks.searchChannelsByHash?.(hash, 4) ?? []).slice(0, 4); // fw: Mesh.cpp:236-237
    for (const ch of channels) {
      const data = macThenDecrypt(ch.secret, macAndData); // fw: Mesh.cpp:242 (secret zero-padded to 32 by the cipher)
      if (data && data.length > 0) {
        this.hooks.onGroupDataRecv?.(inbound, p.payloadType, ch, data); // fw: Mesh.cpp:244
        break; // fw: Mesh.cpp:245 — first MAC success wins
      }
    }
    this.routeRecvPacket(inbound); // fw: Mesh.cpp:248 (group posts are never marked do-not-retransmit)
  }

  /** fw: Mesh.cpp:252-291 */
  private recvAdvert(inbound: Inbound): void {
    const p = inbound.packet;
    const head = PUB_KEY_SIZE + 4 + SIGNATURE_SIZE;
    if (head > p.payload.length) return; // fw: Mesh.cpp:261-262 incomplete
    const publicKey = p.payload.slice(0, PUB_KEY_SIZE); // fw: Mesh.cpp:255
    if (bytesEqual(publicKey, this.selfId.publicKey)) return; // fw: Mesh.cpp:263-264 own advert (not marked seen)
    if (this.wasSeen(p)) return; // fw: Mesh.cpp:265
    this.seen.markSeen(p); // fw: Mesh.cpp:266
    const timestamp = readU32(p.payload, PUB_KEY_SIZE); // fw: Mesh.cpp:258
    const signature = p.payload.subarray(PUB_KEY_SIZE + 4, head); // fw: Mesh.cpp:259
    const appData = p.payload.slice(head, head + MAX_ADVERT_DATA_SIZE); // fw: Mesh.cpp:267-269 (clamped)
    if (!verifyAdvert(publicKey, timestamp, signature, appData)) return; // fw: Mesh.cpp:272-288 forged → drop
    this.hooks.onAdvertRecv?.(inbound, { publicKey, timestamp, appData }); // fw: Mesh.cpp:284
    this.routeRecvPacket(inbound); // fw: Mesh.cpp:285
  }

  /** fw: Mesh.cpp:344-357 */
  private routeRecvPacket(inbound: Inbound): void {
    const p = inbound.packet;
    if (!isRouteFlood(p.routeType) || inbound.doNotRetransmit) return; // fw: Mesh.cpp:346
    const n = pathHashCount(p);
    if ((n + 1) * p.pathHashSize > MAX_PATH_SIZE || n + 1 > MAX_PATH_HASH_COUNT) return; // fw: Mesh.cpp:347 (+ deviation)
    if (!this.allowForward(p)) return; // fw: Mesh.cpp:347
    const relay = clonePacket(p);
    relay.path = concatBytes(p.path, this.selfId.publicKey.subarray(0, p.pathHashSize)); // fw: Mesh.cpp:349-350
    this.queue(relay, this.hooks.getRetransmitDelay?.(relay) ?? 0, relayedOnce(inbound)); // fw: Mesh.cpp:352-354
  }

  // ===========================================================================================
  // Send
  // ===========================================================================================

  /** fw: Mesh.cpp:637-691 — FLOOD (or TRANSPORT_FLOOD with codes) with an empty path, marked seen. */
  sendFlood(packet: Packet, opts: SendFloodOptions = {}): void {
    if (packet.payloadType === PAYLOAD_TYPE.TRACE) return; // fw: Mesh.cpp:638-641 TRACE not supported
    const size = opts.pathHashSize ?? 1;
    if (size !== 1 && size !== 2 && size !== 3) return; // fw: Mesh.cpp:642-645
    const p = clonePacket(packet);
    if (opts.transportCodes) {
      p.routeType = ROUTE_TYPE.TRANSPORT_FLOOD; // fw: Mesh.cpp:674-677
      p.transportCodes = [opts.transportCodes[0], opts.transportCodes[1]];
    } else {
      p.routeType = ROUTE_TYPE.FLOOD; // fw: Mesh.cpp:647-648
      delete p.transportCodes;
    }
    p.pathHashSize = size as PathHashSize; // fw: Mesh.cpp:649
    p.path = new Uint8Array(0);
    this.seen.markSeen(p); // fw: Mesh.cpp:651
    this.queue(p, opts.delayMs ?? 0); // fw: Mesh.cpp:661
  }

  /**
   * fw: Mesh.cpp:693-715 — DIRECT along `outPath` (`outPathLen` = encoded path_len byte). TRACE instead
   * appends `outPathLen` raw bytes of `outPath` to the payload and goes with an empty path (fw: :698-704).
   */
  sendDirect(packet: Packet, outPath: Uint8Array, outPathLen: number, opts: SendDirectOptions = {}): void {
    const p = clonePacket(packet);
    p.routeType = ROUTE_TYPE.DIRECT; // fw: Mesh.cpp:694-695
    delete p.transportCodes;
    if (p.payloadType === PAYLOAD_TYPE.TRACE) {
      p.payload = concatBytes(p.payload, outPath.subarray(0, outPathLen)); // fw: Mesh.cpp:700-701
      p.pathHashSize = 1;
      p.path = new Uint8Array(0); // fw: Mesh.cpp:703
    } else {
      // fw: Mesh.cpp:706, Packet.cpp:20-35 — copyPath; an invalid path_len is rejected by sendPacket (Dispatcher.cpp:372).
      const { hashSize, byteLength } = decodePathLen(outPathLen);
      if (!isValidPathLen(outPathLen) || outPath.length < byteLength) {
        this.hooks.logTxFail?.(p, `invalid path_len 0x${(outPathLen & 0xff).toString(16)}`);
        return;
      }
      p.pathHashSize = hashSize as PathHashSize;
      p.path = outPath.slice(0, byteLength);
    }
    this.seen.markSeen(p); // fw: Mesh.cpp:713
    this.queue(p, opts.delayMs ?? 0); // fw: Mesh.cpp:714
  }

  /** fw: Mesh.cpp:717-741 — DIRECT (or TRANSPORT_DIRECT with codes) with an empty path. */
  sendZeroHop(packet: Packet, opts: SendDirectOptions = {}): void {
    const p = clonePacket(packet);
    if (opts.transportCodes) {
      p.routeType = ROUTE_TYPE.TRANSPORT_DIRECT; // fw: Mesh.cpp:729-732
      p.transportCodes = [opts.transportCodes[0], opts.transportCodes[1]];
    } else {
      p.routeType = ROUTE_TYPE.DIRECT; // fw: Mesh.cpp:718-719
      delete p.transportCodes;
    }
    p.pathHashSize = 1;
    p.path = new Uint8Array(0); // fw: Mesh.cpp:721, 734
    this.seen.markSeen(p); // fw: Mesh.cpp:723, 736
    this.queue(p, opts.delayMs ?? 0); // fw: Mesh.cpp:725, 738
  }

  /**
   * `Dispatcher::sendPacket` + `checkSend` (fw: Dispatcher.cpp:371-378, 307-354): validate/encode now,
   * put on air after `delayMs` (synchronously when 0). Invalid packets are dropped (logTxFail). `relays` is the
   * simulation-only `TxMeta.relays` handed to `transmit` (0 = originated here).
   */
  protected queue(packet: Packet, delayMs: number, relays = 0): void {
    let raw: Uint8Array;
    try {
      raw = encodePacket(packet);
    } catch (e) {
      if (!(e instanceof PacketFormatError)) throw e;
      this.hooks.logTxFail?.(packet, e.message); // fw: Dispatcher.cpp:372-374, 320-323
      return;
    }
    if (delayMs > 0) {
      const gen = this.generation;
      this.scheduler.setTimeout(() => {
        if (gen === this.generation) this.emitTx(packet, raw, relays); // dropped by a reset() (reboot) meanwhile
      }, delayMs);
    } else this.emitTx(packet, raw, relays);
  }

  private emitTx(packet: Packet, raw: Uint8Array, relays: number): void {
    // Counted only once it really went on air: firmware bumps n_sent_* and calls logTx when the TX completes
    // (fw: Dispatcher.cpp:105-114); a failed start is logTxFail instead (fw: :329-336).
    if (this.transmitFn(raw, packet, { relays }) === false) return;
    this.stats.rawSent++;
    if (isRouteFlood(packet.routeType)) this.stats.sentFlood++;
    else this.stats.sentDirect++;
    this.hooks.logTx?.(packet, raw); // fw: Dispatcher.h:162
  }
}

/**
 * Parse a decrypted PATH plaintext the way `Mesh::onRecvPacket` does (fw: Mesh.cpp:161-172).
 * Undefined for a bad path_len (fw: :163-166) or — mock guard — a path running past the block.
 */
export function parsePathRecv(data: Uint8Array): PathRecv | undefined {
  const pathLen = data[0];
  if (pathLen === undefined || !isValidPathLen(pathLen)) return undefined; // fw: Mesh.cpp:162-166
  const { byteLength } = decodePathLen(pathLen); // fw: Mesh.cpp:167-169
  const k = 1 + byteLength;
  if (k >= data.length) return undefined; // mock guard (see Mesh class doc)
  return {
    pathLen,
    path: data.slice(1, k), // fw: Mesh.cpp:169
    extraType: (data[k] as number) & PATH_EXTRA_TYPE_MASK, // fw: Mesh.cpp:170
    extra: data.slice(k + 1), // fw: Mesh.cpp:171-172 (may carry zero padding)
  };
}
