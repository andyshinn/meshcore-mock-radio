/**
 * CompanionNode: a remote person's companion device (DESIGN §4.6). Behaviour follows firmware
 * `BaseChatMesh` (helpers-BaseChatMesh.cpp) — the same base class the radio under test runs — minus the
 * companion serial protocol.
 *
 * Owned by the world implementer (docs/M2-CONTRACTS.md §2.5).
 */
import { parseDuration } from '../../clock/duration.js';
import { COMPANION_LIMITS } from '../../constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, TXT_TYPE } from '../../constants/packet.js';
import {
  composeTextMessage,
  createAck,
  createGroupDatagram,
  createPathReturn,
  plainTextAck,
  resolveChannel,
  signedTextAck,
} from '../../mesh/index.js';
import type { ChannelInput, ChannelMatch, InboundPacket, PathRecv, PeerMatch, ResolvedChannel } from '../../mesh/types.js';
import { PacketFormatError } from '../../packet/errors.js';
import { isRouteFlood, packetPathLen, pathHashCount } from '../../packet/packet.js';
import { decodeGrpTxtPlain, encodeGrpTxtPlain } from '../../packet/plain/group.js';
import { decodeTxtMsgPlain } from '../../packet/plain/txtMsg.js';
import { isValidUtf8TextAndPadding } from '../../packet/text.js';
import { companionFeatures } from '../../profiles/index.js';
import { hasPrefix, toHex } from '../../util/bytes.js';
import { BaseNode } from '../node.js';
import type {
  ChannelPostOptions,
  CompanionEvents,
  CompanionOptions,
  DmOptions,
  NodeRef,
  OnAirEntry,
  ReceivedChannelText,
  ReceivedText,
  SentText,
  WorldPort,
} from '../types.js';

/** fw: helpers-BaseChatMesh.cpp:8-10 TXT_ACK_DELAY. */
export const TXT_ACK_DELAY_MS = 200;
/**
 * handleReturnPathRetry delay (fw: helpers-BaseChatMesh.cpp:389; fw-1.19: helpers-BaseChatMesh.cpp:401). Reached from a
 * flooded ACK on fw-1.19 (`ackReturnPathRetry`); the flooded-RESPONSE retry is not modelled (no requests here).
 */
export const RETURN_PATH_RETRY_DELAY_MS = 3000;
/** Bound on remembered expected ACKs (the radio's table is 8; a remote node model keeps more). */
const MAX_PENDING_ACKS = 64;
const DEFAULT_AUTO_REPLY_DELAY_MS = 1000;

/** What a companion knows about a peer (its "contact"). */
export interface CompanionPeer {
  publicKey: Uint8Array;
  /** The world node, when the key belongs to one. */
  node: BaseNode | undefined;
  /** Encoded path_len; OUT_PATH_UNKNOWN (0xFF) until a PATH teaches one. */
  outPathLen: number;
  outPath: Uint8Array;
}

/** `ContactInfo::isEmptySlot` (fw-1.19: helpers-ContactInfo.h:34-39): the pub_key is all zero. */
function isEmptySlot(publicKey: Uint8Array): boolean {
  return publicKey.every((b) => b === 0);
}

/**
 * One of the MAX_ANON_CONTACTS reserved slots at the head of BaseChatMesh `contacts[]`, memset to zero
 * (fw: helpers-BaseChatMesh.h:97-100): all-zero key, out_path_len 0, no world node.
 */
function emptyAnonSlot(): CompanionPeer {
  return { publicKey: new Uint8Array(32), node: undefined, outPathLen: 0, outPath: new Uint8Array(0) };
}

interface PendingAck {
  sentAt: number;
  peer: CompanionPeer;
}

function u32le(b: Uint8Array): number {
  return ((b[0] ?? 0) | ((b[1] ?? 0) << 8) | ((b[2] ?? 0) << 16) | ((b[3] ?? 0) << 24)) >>> 0;
}

/**
 * Behaviour (each cites the BaseChatMesh code it mirrors):
 * - Peers: `knowsAll` (default) → `searchPeersByHash` matches every world node's key (as if all adverts were
 *   heard); else only `knows(...)` nodes. Max profile `maxSearchResults` matches (fw: helpers-BaseChatMesh.cpp:203-211).
 *   Up to fw-1.18 the 8 empty reserved anon slots (all-zero key, zero shared secret) come first and match hash 0x00;
 *   fw-1.19 skips every all-zero key (`skipEmptyContactSlots`, fw-1.19: helpers-BaseChatMesh.cpp:212).
 * - fw-1.19 (`txtMsgUtf8Validation`): a TXT_MSG whose text is not valid UTF-8 + zero padding is dropped before any
 *   branch — no event, no ACK (fw-1.19: helpers-BaseChatMesh.cpp:246-249).
 * - Received TXT_MSG PLAIN (fw: helpers-BaseChatMesh.cpp:231-262): emit `'message'`; unless `ack: false`,
 *   reply with `plainTextAck` — flood arrival → PATH return carrying ACK extra, flooded after TXT_ACK_DELAY
 *   200 ms (fw: :251-255); direct arrival → `sendAckTo` (fw: :43-58). Then optional `autoReply`.
 *   CLI_DATA → `'message'` only, no ACK (fw: :258-261). SIGNED_PLAIN → ACK with own key (fw: :292-308).
 * - Received PATH (fw: helpers-BaseChatMesh.cpp:341-370): store out-path, emit `'path'`, process an ACK extra;
 *   return true so the router sends the reciprocal path for floods.
 * - Received ACK (fw: :372-383): match own expected ACKs → emit `'ack'` with round trip, mark do-not-retransmit.
 *   fw-1.19 (`ackReturnPathRetry`): a flooded one from a peer with a known out-path also gets a reciprocal PATH,
 *   direct, after 3 s (fw-1.19: helpers-BaseChatMesh.cpp:388-391, :397-401).
 * - Received GRP_TXT on a known channel (fw: :410-433): emit `'channelMessage'` (no ACK, no queue).
 * - `allowPacketForward` false: companions never relay (fw: Mesh.cpp:14).
 *
 * Not modelled here (no counterpart in this node): the other fw-1.19 empty-slot skips (`lookupContactByPubKey`,
 * `searchContactsByPrefix`, `removeContact`, `onAdvertRecv`; fw-1.19: helpers-BaseChatMesh.cpp:132, :886, :895, :913) —
 * the node has no contact table API or advert handling; the CLI_COMMAND reply buffer growth (fw-1.19: :272-274) — the
 * base `onCLICommandRecv` never replies; the negative `text_len` guard in `sendGroupMessage` (fw-1.19: :531-534) —
 * `channelPost` always passes a non-negative length.
 */
export class CompanionNode extends BaseNode<CompanionEvents, CompanionPeer, ResolvedChannel> {
  /** Channels this node can read/post, resolved (`resolveChannel`). */
  readonly channels: ResolvedChannel[] = [];
  readonly options: Readonly<CompanionOptions>;
  /** Every DM received (all text types), in order; the newest `inboxLimit` are kept. */
  readonly messages: ReceivedText[] = [];
  /** Every channel post received, in order; the newest `inboxLimit` are kept. */
  readonly channelMessages: ReceivedChannelText[] = [];
  /**
   * Bound on `messages` and `channelMessages` (oldest dropped first, applied on the next receive). Default
   * `opts.inboxLimit ?? Infinity`. Mutable.
   */
  inboxLimit: number;

  private readonly peers = new Map<string, CompanionPeer>();
  private readonly explicitPeers = new Set<string>();
  private readonly pendingAcks = new Map<number, PendingAck>();
  /** The reserved anon slots (fw: helpers-BaseChatMesh.h:97-100); only searched when empty slots are not skipped. */
  private readonly anonSlots: CompanionPeer[] = Array.from({ length: COMPANION_LIMITS.MAX_ANON_CONTACTS }, emptyAnonSlot);

  constructor(world: WorldPort, opts: CompanionOptions = {}) {
    super(world, 'companion', opts, { name: (_identity, id) => id });
    this.options = opts;
    this.inboxLimit = opts.inboxLimit ?? Number.POSITIVE_INFINITY;
    for (const c of opts.channels ?? ['Public']) this.channels.push(resolveChannel(c));
  }

  /** Append to an inbox and drop the oldest entries beyond `inboxLimit`. */
  private pushBounded<T>(inbox: T[], item: T): void {
    inbox.push(item);
    const limit = Math.max(0, Math.floor(this.inboxLimit));
    if (inbox.length > limit) inbox.splice(0, inbox.length - limit);
  }

  /** Add explicit peers (used when `knowsAll` is false; harmless otherwise). */
  knows(...nodes: NodeRef[]): this {
    for (const ref of nodes) {
      const n = this.world.node(ref);
      if (!n) throw new Error(`CompanionNode.knows: unknown node ${typeof ref === 'string' ? ref : ref.id}`);
      if (n === (this as unknown as BaseNode)) continue;
      this.explicitPeers.add(toHex(n.publicKey));
      this.peerFor(n);
    }
    return this;
  }

  /** Current knowledge about a peer (out-path etc.), or undefined when this node does not know it. */
  peer(node: NodeRef | Uint8Array): CompanionPeer | undefined {
    if (node instanceof Uint8Array) {
      for (const p of this.peers.values()) if (hasPrefix(p.publicKey, node)) return p;
      if (this.knowsAll) {
        const n = this.world.nodes.find((x) => x !== (this as unknown as BaseNode) && hasPrefix(x.publicKey, node));
        return n ? this.peerFor(n) : undefined;
      }
      return undefined;
    }
    const n = this.world.node(node);
    if (!n || !this.isKnown(n)) return undefined;
    return this.peerFor(n);
  }

  /** Expected ACK codes of DMs still waiting for their ACK. */
  get awaitingAcks(): readonly number[] {
    return [...this.pendingAcks.keys()];
  }

  /**
   * Send a DM (fw: helpers-BaseChatMesh.cpp:473-490 sendMessage): `composeTextMessage`, route per `opts.route`,
   * remember the expected ACK. Returns what was sent (entry undefined when delayed/offline). Sending to a node
   * makes it a known peer (as adding a contact would).
   */
  dm(to: NodeRef, text: string, opts: DmOptions = {}): SentText {
    const n = this.world.node(to);
    if (!n) throw new Error(`CompanionNode.dm: unknown node ${typeof to === 'string' ? to : to.id}`);
    if (n === (this as unknown as BaseNode)) throw new Error('CompanionNode.dm: cannot DM itself');
    if (!this.knowsAll) this.explicitPeers.add(toHex(n.publicKey));
    return this.sendDm(this.peerFor(n), text, opts);
  }

  /**
   * Post to a channel (fw: helpers-BaseChatMesh.cpp:518-537 sendGroupMessage): plaintext
   * `timestamp | 0 (PLAIN) | "<senderName>: <text>"`, GRP_TXT, flood. The channel must be one of this node's
   * channels or resolvable by `resolveChannel` ('Public', '#hashtag', explicit secret).
   */
  channelPost(channel: ChannelInput, text: string, opts: ChannelPostOptions = {}): OnAirEntry | undefined {
    const ch =
      typeof channel === 'string'
        ? (this.channels.find((c) => c.name === channel) ?? resolveChannel(channel))
        : resolveChannel(channel);
    const timestamp = opts.sentAt !== undefined ? this.rtc.resolve(opts.sentAt) : this.rtc.nowUnique();
    // fw: helpers-BaseChatMesh.cpp:519-531 — "<sender>: <text>", truncated to MAX_TEXT_LEN, no NUL on air.
    const data = encodeGrpTxtPlain({ timestamp, sender: opts.senderName ?? this.name, message: text });
    const packet = createGroupDatagram(PAYLOAD_TYPE.GRP_TXT, ch, data);
    if (!packet) {
      this.world.warn(this.id, `channel post failed to build (${ch.name})`);
      return undefined;
    }
    const delayMs = opts.delay !== undefined ? Math.max(0, parseDuration(opts.delay)) : 0;
    // fw: helpers-BaseChatMesh.cpp:533 sendFloodScoped(channel, pkt) → sendFlood (fw: :17-19).
    return this.captureTx(() => this.mesh.sendFlood(packet, { delayMs, pathHashSize: this.floodPathHashSize() }));
  }

  protected advertType(): number {
    return ADV_TYPE.CHAT;
  }

  // ---- peers ---------------------------------------------------------------------------------

  private get knowsAll(): boolean {
    return this.options.knowsAll ?? true;
  }

  private isKnown(n: BaseNode): boolean {
    if (n === (this as unknown as BaseNode)) return false;
    return this.knowsAll || this.explicitPeers.has(toHex(n.publicKey));
  }

  private peerFor(n: BaseNode): CompanionPeer {
    const k = toHex(n.publicKey);
    let p = this.peers.get(k);
    if (!p) {
      p = { publicKey: n.publicKey, node: n, outPathLen: OUT_PATH_UNKNOWN, outPath: new Uint8Array(0) };
      this.peers.set(k, p);
    }
    return p;
  }

  private match(p: CompanionPeer): PeerMatch<CompanionPeer> {
    return { publicKey: p.publicKey, secret: this.sharedSecretWith(p.publicKey), ref: p };
  }

  /**
   * fw: helpers-BaseChatMesh.cpp:203-211 — first-byte hash match over `contacts[]` (anon slots, then contacts), at
   * most `maxSearchResults` (24; 8 on fw-1.17). Up to fw-1.18 the empty anon slots match hash 0x00 like any entry, so
   * a datagram with src hash 0x00 encrypted with the all-zero secret is accepted as from a keyless peer; fw-1.19
   * skips all-zero keys (`skipEmptyContactSlots`, fw-1.19: helpers-BaseChatMesh.cpp:208-212) — also a world node
   * given an all-zero key.
   */
  protected override searchPeersByHash(hash: number): readonly PeerMatch<CompanionPeer>[] {
    const features = companionFeatures(this.world.profile);
    const max = features.maxSearchResults;
    const out: PeerMatch<CompanionPeer>[] = [];
    if (!features.skipEmptyContactSlots && hash === 0) {
      for (const slot of this.anonSlots) {
        if (out.length >= max) break;
        if (isEmptySlot(slot.publicKey)) out.push(this.match(slot));
      }
    }
    for (const n of this.world.nodes) {
      if (out.length >= max) break;
      if (n.publicKey[0] !== hash || !this.isKnown(n)) continue;
      if (features.skipEmptyContactSlots && isEmptySlot(n.publicKey)) continue; // fw-1.19: :212
      out.push(this.match(this.peerFor(n)));
    }
    return out;
  }

  /** fw: helpers-BaseChatMesh.cpp:393-406 — configured channels whose hash byte matches, at most `max`. */
  protected override searchChannelsByHash(hash: number, max: number): readonly ChannelMatch<ResolvedChannel>[] {
    const out: ChannelMatch<ResolvedChannel>[] = [];
    for (const c of this.channels) {
      if (out.length >= max) break;
      if (c.hash === hash) out.push({ hash: c.hash, secret: c.secret, ref: c });
    }
    return out;
  }

  // ---- sending -------------------------------------------------------------------------------

  private sendDm(peer: CompanionPeer, text: string, opts: DmOptions): SentText {
    const timestamp = opts.sentAt !== undefined ? this.rtc.resolve(opts.sentAt) : this.rtc.nowUnique();
    const composed = composeTextMessage({
      self: this.identity,
      recipientPublicKey: peer.publicKey,
      secret: this.sharedSecretWith(peer.publicKey),
      timestamp,
      attempt: opts.attempt ?? 0,
      text,
      txtType: opts.txtType ?? TXT_TYPE.PLAIN,
    });
    const route = opts.route ?? 'auto';
    // fw: helpers-BaseChatMesh.cpp:480-489 — flood when out_path unknown, else direct.
    const flood = route === 'flood' || (route === 'auto' && peer.outPathLen === OUT_PATH_UNKNOWN);
    if (!composed) {
      this.world.warn(this.id, 'DM failed to build (text too long?)', { text });
      return { expectedAck: 0, timestamp, flood, entry: undefined };
    }
    const delayMs = opts.delay !== undefined ? Math.max(0, parseDuration(opts.delay)) : 0;
    if (composed.expectedAck !== 0) this.rememberAck(composed.expectedAck, peer);
    const entry = this.captureTx(() => {
      if (flood) this.mesh.sendFlood(composed.packet, { delayMs, pathHashSize: this.floodPathHashSize() });
      else if (peer.outPathLen === OUT_PATH_UNKNOWN)
        this.mesh.sendDirect(composed.packet, new Uint8Array(0), 0, { delayMs });
      else this.mesh.sendDirect(composed.packet, peer.outPath, peer.outPathLen, { delayMs });
    });
    return { expectedAck: composed.expectedAck, timestamp, flood, entry };
  }

  private rememberAck(ack: number, peer: CompanionPeer): void {
    this.pendingAcks.delete(ack);
    this.pendingAcks.set(ack, { sentAt: this.world.clock.now(), peer });
    while (this.pendingAcks.size > MAX_PENDING_ACKS) {
      const oldest = this.pendingAcks.keys().next().value as number;
      this.pendingAcks.delete(oldest);
    }
  }

  /** fw: helpers-BaseChatMesh.cpp:43-58 sendAckTo (no extra multi-ACKs: getExtraAckTransmitCount() is 0). */
  private sendAckTo(peer: CompanionPeer, ack: Uint8Array): void {
    const pkt = createAck(ack);
    if (peer.outPathLen === OUT_PATH_UNKNOWN) {
      this.mesh.sendFlood(pkt, { delayMs: TXT_ACK_DELAY_MS, pathHashSize: this.floodPathHashSize() }); // fw: :44-46
    } else {
      this.mesh.sendDirect(pkt, peer.outPath, peer.outPathLen, { delayMs: TXT_ACK_DELAY_MS }); // fw: :55-56
    }
  }

  /** Flood arrival → PATH return with the ACK as extra; direct arrival → plain ACK (fw: :251-257, :301-307). */
  private replyAck(inbound: InboundPacket, peer: PeerMatch<CompanionPeer>, ack: Uint8Array): void {
    const pkt = inbound.packet;
    if (isRouteFlood(pkt.routeType)) {
      const path = createPathReturn(
        this.identity,
        peer.publicKey,
        peer.secret,
        pkt.path,
        packetPathLen(pkt),
        PAYLOAD_TYPE.ACK,
        ack,
        this.prng,
      );
      if (path) this.mesh.sendFlood(path, { delayMs: TXT_ACK_DELAY_MS, pathHashSize: this.floodPathHashSize() });
    } else {
      this.sendAckTo(peer.ref, ack);
    }
  }

  /** Match an ACK crc against own sent DMs (companion `processAck` semantics: one match, then forgotten). */
  private processAck(ackCrc: number): CompanionPeer | undefined {
    const p = this.pendingAcks.get(ackCrc);
    if (!p) return undefined;
    this.pendingAcks.delete(ackCrc);
    this.emit('ack', { ackCrc, rtt: this.world.clock.now() - p.sentAt });
    return p.peer;
  }

  // ---- receiving -----------------------------------------------------------------------------

  protected override onPeerDataRecv(
    inbound: InboundPacket,
    payloadType: number,
    peer: PeerMatch<CompanionPeer>,
    data: Uint8Array,
  ): void {
    // fw: helpers-BaseChatMesh.cpp:231 — TXT_MSG with len > 5. REQ/RESPONSE: base `onContactRequest` returns 0
    // (no reply) and there are no outstanding requests in M2, so they are ignored.
    if (payloadType !== PAYLOAD_TYPE.TXT_MSG || data.length <= 5) return;
    if (companionFeatures(this.world.profile).txtMsgUtf8Validation) {
      // fw-1.19: helpers-BaseChatMesh.cpp:246-249 — the text (after the 4-byte sender prefix for SIGNED_PLAIN) up to
      // the end of the decrypted block must be valid UTF-8 + zero padding, else the message is dropped before any
      // branch: no event, no ACK, no auto-reply. fw-1.18 has no check (fw: :236-239).
      const textOfs = (data[4] as number) >> 2 === TXT_TYPE.SIGNED_PLAIN ? 9 : 5;
      if (data.length < textOfs || !isValidUtf8TextAndPadding(data.subarray(textOfs))) return;
    }
    let plain: ReturnType<typeof decodeTxtMsgPlain>;
    try {
      plain = decodeTxtMsgPlain(data);
    } catch (err) {
      if (err instanceof PacketFormatError) return; // e.g. SIGNED_PLAIN shorter than its prefix: firmware reads garbage, we drop
      throw err;
    }
    const pkt = inbound.packet;
    const m: ReceivedText = {
      from: peer.ref.node?.id,
      fromPublicKey: peer.publicKey,
      txtType: plain.txtType,
      timestamp: plain.timestamp,
      text: plain.text,
      attempt: plain.attempt,
      flood: isRouteFlood(pkt.routeType),
      hops: pathHashCount(pkt),
      relays: inbound.rx.relays ?? 0,
      rx: inbound.rx,
    };
    switch (plain.txtType) {
      case TXT_TYPE.PLAIN: {
        this.record(m);
        if (this.options.ack !== false) {
          // fw: helpers-BaseChatMesh.cpp:243-249 — 4-byte hash, extended-attempt byte, random byte.
          this.replyAck(inbound, peer, plainTextAck(data, peer.publicKey, this.prng));
        }
        this.scheduleAutoReply(peer.ref, m);
        return;
      }
      case TXT_TYPE.SIGNED_PLAIN: {
        this.record(m);
        // fw: helpers-BaseChatMesh.cpp:296-299 — 4-byte ACK over the text and OUR pub key.
        if (this.options.ack !== false) this.replyAck(inbound, peer, signedTextAck(data, this.publicKey));
        return;
      }
      case TXT_TYPE.CLI_DATA: {
        this.record(m); // fw: :258-261 — no ACK.
        if (m.flood && companionFeatures(this.world.profile).cliDataPathReturn) {
          // fw-1.17 only (upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:258-263): a flooded CLI_DATA is
          // answered with a reciprocal PATH return (no extra), `sendFloodScoped(from, path)` with no delay.
          const path = createPathReturn(
            this.identity,
            peer.publicKey,
            peer.secret,
            pkt.path,
            packetPathLen(pkt),
            0,
            new Uint8Array(0),
            this.prng,
          );
          if (path) this.mesh.sendFlood(path, { delayMs: 0, pathHashSize: this.floodPathHashSize() });
        }
        return;
      }
      case TXT_TYPE.CLI_COMMAND:
        // fw: :262-291 — base onCLICommandRecv leaves the reply empty → no reply. fw-1.17 has no CLI_COMMAND branch:
        // "unsupported message type", ignored (upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:287-289).
        if (!companionFeatures(this.world.profile).cliCommandTxtType) return;
        this.record(m);
        return;
      default:
        return; // fw: :309-311 unsupported type: ignored.
    }
  }

  private record(m: ReceivedText): void {
    this.pushBounded(this.messages, m);
    this.emit('message', m);
  }

  private scheduleAutoReply(peer: CompanionPeer, m: ReceivedText): void {
    const auto = this.options.autoReply;
    if (auto === undefined) return;
    const reply = auto === 'echo' ? m.text : auto(m);
    if (reply === undefined) return;
    const delay = this.options.autoReplyDelay ?? DEFAULT_AUTO_REPLY_DELAY_MS;
    this.world.timers.setTimeout(() => {
      this.sendDm(peer, reply, {});
    }, delay);
  }

  /** fw: helpers-BaseChatMesh.cpp:341-370 onPeerPathRecv → onContactPathRecv. */
  protected override onPeerPathRecv(inbound: InboundPacket, peer: PeerMatch<CompanionPeer>, path: PathRecv): boolean {
    void inbound;
    const p = peer.ref;
    p.outPathLen = path.pathLen; // fw: :356 copyPath
    p.outPath = path.path.slice();
    this.emit('path', { peer: p.node?.id, outPathLen: p.outPathLen, outPath: p.outPath });
    if (path.extraType === PAYLOAD_TYPE.ACK && path.extra.length >= 4) {
      this.processAck(u32le(path.extra)); // fw: :361-365
    }
    return true; // fw: :369 send reciprocal path if necessary
  }

  /** fw: helpers-BaseChatMesh.cpp:410-433 — GRP_TXT with PLAIN type only. */
  protected override onGroupDataRecv(
    inbound: InboundPacket,
    payloadType: number,
    channel: ChannelMatch<ResolvedChannel>,
    data: Uint8Array,
  ): void {
    if (payloadType !== PAYLOAD_TYPE.GRP_TXT || data.length < 5) return; // fw: :412-416
    const g = decodeGrpTxtPlain(data);
    if (g.flags >> 2 !== 0) return; // fw: :418-421
    const pkt = inbound.packet;
    const m: ReceivedChannelText = {
      channel: channel.ref.name,
      timestamp: g.timestamp,
      text: g.text,
      message: g.message,
      flood: isRouteFlood(pkt.routeType),
      hops: pathHashCount(pkt),
      relays: inbound.rx.relays ?? 0,
      rx: inbound.rx,
    };
    if (g.sender !== undefined) m.sender = g.sender;
    this.pushBounded(this.channelMessages, m);
    this.emit('channelMessage', m);
  }

  /** fw: helpers-BaseChatMesh.cpp:372-383; fw-1.19: helpers-BaseChatMesh.cpp:383-395. */
  protected override onAckRecv(inbound: InboundPacket, ackCrc: number): void {
    const peer = this.processAck(ackCrc);
    if (!peer) return;
    if (companionFeatures(this.world.profile).ackReturnPathRetry) {
      // fw-1.19: :388-391 — the route is tested BEFORE markDoNotRetransmit() rewrites the header: a flooded ACK from a
      // peer we already have a direct path to gets a reciprocal PATH, in case it never received our earlier one.
      const pkt = inbound.packet;
      if (isRouteFlood(pkt.routeType) && peer.outPathLen !== OUT_PATH_UNKNOWN) {
        this.handleReturnPathRetry(peer, pkt.path, packetPathLen(pkt));
      }
      inbound.markDoNotRetransmit(); // fw-1.19: :393
      return;
    }
    inbound.markDoNotRetransmit(); // fw: :376
    // fw: :378-381 — the `packet->isRouteFlood()` guard on handleReturnPathRetry reads the header AFTER
    // markDoNotRetransmit() set it to 0xFF (fw: Packet.h:89), i.e. route bits 3 = TRANSPORT_DIRECT
    // (fw: Packet.h:62-64): always false, so v1.18.0 (and v1.17.1) never send a return-path retry from an ACK.
  }

  /**
   * `handleReturnPathRetry` (fw-1.19: helpers-BaseChatMesh.cpp:397-401): a reciprocal path with no extra (0xFF + 4
   * random bytes), sent DIRECT along the peer's out-path after 3 s.
   */
  private handleReturnPathRetry(peer: CompanionPeer, path: Uint8Array, pathLen: number): void {
    const rpath = createPathReturn(
      this.identity,
      peer.publicKey,
      this.sharedSecretWith(peer.publicKey),
      path,
      pathLen,
      0,
      new Uint8Array(0),
      this.prng,
    );
    if (rpath) this.mesh.sendDirect(rpath, peer.outPath, peer.outPathLen, { delayMs: RETURN_PATH_RETRY_DELAY_MS });
  }
}
