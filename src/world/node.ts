/**
 * BaseNode: what every simulated node (the radio under test, remote companions, repeaters, …) shares —
 * identity, RTC, online state, and a `Mesh` router whose hooks forward to overridable protected methods,
 * the way each firmware subclasses `mesh::Mesh` (docs/M2-CONTRACTS.md §2.3).
 *
 * PARTIAL SKELETON — owned by the world implementer. `NodeRtc`, the constructor, hook forwarding,
 * online/offline and `receiveRaw` are implemented (they are pure glue the radio depends on); `advert()`
 * is left to implement. The implementer may change anything here that keeps the documented contract.
 */
import { parseDuration } from '../clock/duration.js';
import type { Clock, Duration } from '../clock/types.js';
import { sharedSecret } from '../crypto/ecdh.js';
import { createIdentity, type Identity } from '../crypto/identity.js';
import { createSelfAdvert, Mesh } from '../mesh/index.js';
import type {
  AdvertRecv,
  ChannelMatch,
  InboundPacket,
  MeshHooks,
  NodeId,
  PathRecv,
  PeerMatch,
  RxInfo,
  TraceRecv,
} from '../mesh/types.js';
import type { Packet } from '../packet/packet.js';
import type { PathHashSize } from '../packet/path.js';
import { toHex } from '../util/bytes.js';
import { EventEmitter } from '../util/events.js';
import type { Prng } from '../util/prng.js';
import type {
  AdvertOptions,
  BaseNodeEvents,
  GeoLocation,
  NodeKind,
  NodeOptions,
  OnAirEntry,
  RtcOptions,
  WorldPort,
} from './types.js';

// =============================================================================================
// RTC
// =============================================================================================

/**
 * A node's real-time clock (firmware `mesh::RTCClock`), derived from the world clock with an offset and
 * a drift factor. All values are unix SECONDS (uint32) except `nowMs`.
 */
export class NodeRtc {
  private anchorClockMs: number;
  private anchorRtcMs: number;
  private lastUnique = 0;
  private readonly setListeners = new Set<(prevSecs: number) => void>();
  readonly skew: number;

  constructor(
    private readonly clock: Pick<Clock, 'now'>,
    opts: RtcOptions = {},
  ) {
    this.skew = opts.skew ?? 0;
    this.anchorClockMs = clock.now();
    this.anchorRtcMs = opts.epoch !== undefined ? opts.epoch * 1000 : this.anchorClockMs + parseDuration(opts.offset ?? 0);
  }

  /** RTC in epoch ms (fractional allowed). */
  nowMs(): number {
    return this.anchorRtcMs + (this.clock.now() - this.anchorClockMs) * (1 + this.skew);
  }

  /** `getCurrentTime()` — unix seconds, truncated, uint32. */
  now(): number {
    return Math.floor(this.nowMs() / 1000) >>> 0;
  }

  /** `getCurrentTimeUnique()` — strictly increasing seconds (fw: MeshCore.h:119-125). */
  nowUnique(): number {
    const t = this.now();
    if (t <= this.lastUnique) {
      this.lastUnique = (this.lastUnique + 1) >>> 0;
      return this.lastUnique;
    }
    this.lastUnique = t;
    return t;
  }

  /**
   * Boot: `last_unique` is a RAM member zeroed by the `RTCClock` constructor (fw: MeshCore.h:99-101), so after a
   * reboot `getCurrentTimeUnique()` follows the (possibly reset) RTC again. The clock itself keeps running.
   */
  resetUnique(): void {
    this.lastUnique = 0;
  }

  /** `setCurrentTime(secs)`; keeps the skew. Then calls the `onSet` listeners with the time it read before. */
  set(epochSecs: number): void {
    const prevSecs = this.now();
    this.anchorClockMs = this.clock.now();
    this.anchorRtcMs = epochSecs * 1000;
    for (const fn of [...this.setListeners]) fn(prevSecs);
  }

  /** Call `fn(prevSecs)` after every `set()` (timers waiting for an RTC time re-evaluate). Returns an unsubscribe. */
  onSet(fn: (prevSecs: number) => void): () => void {
    this.setListeners.add(fn);
    return () => this.setListeners.delete(fn);
  }

  /**
   * World-clock ms until this RTC reads `rtcMs` at its current rate (`1 + skew`): 0 when already reached, undefined
   * when it never will (a frozen or backwards RTC, skew ≤ -1). Rounded up (at least 1 ms when not yet reached), so a
   * timer with this delay fires at or after the RTC time — unless `set()` moves the RTC first.
   */
  worldDelayUntil(rtcMs: number): number | undefined {
    const remaining = rtcMs - this.nowMs();
    if (remaining <= 0) return 0;
    const rate = 1 + this.skew;
    if (!(rate > 0)) return undefined;
    return Math.max(1, Math.ceil(remaining / rate));
  }

  /** RTC − world clock, in ms (positive = RTC ahead). */
  get offsetMs(): number {
    return this.nowMs() - this.clock.now();
  }

  /** Resolve a timestamp option: absolute unix seconds, or a Duration relative to this RTC (`'-90s'`). */
  resolve(t: number | Duration | undefined): number {
    if (t === undefined) return this.now();
    if (typeof t === 'number' && t >= 1_000_000_000) return t >>> 0;
    return Math.floor((this.nowMs() + parseDuration(t)) / 1000) >>> 0;
  }
}

// =============================================================================================
// BaseNode
// =============================================================================================

/** Per-model defaults a subclass passes to the BaseNode constructor. */
export interface NodeDefaults {
  /** Default name, computed after the identity exists (the radio uses the pubkey hex prefix). */
  name: (identity: Identity, id: NodeId) => string;
}

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Base class of every node model. Generic over its event map and over the record types its peer/channel
 * search hooks return (`P`, `C`).
 *
 * Firmware virtuals are protected methods with the `mesh::Mesh` base behaviour; subclasses override them.
 * The `Mesh` calls them through a hooks object created in the constructor (so overrides work).
 */
export abstract class BaseNode<E extends BaseNodeEvents = BaseNodeEvents, P = unknown, C = unknown> extends EventEmitter<E> {
  readonly kind: NodeKind;
  readonly id: NodeId;
  readonly world: WorldPort;
  /** Advert name. */
  name: string;
  location: GeoLocation | undefined;
  readonly rtc: NodeRtc;
  protected readonly prng: Prng;
  protected readonly mesh: Mesh<P, C>;
  private identityValue: Identity;
  private onlineValue = true;
  private readonly ownPathHashSize: PathHashSize;
  /** Last entry put on air by this node (see `captureTx`). */
  private lastTx: OnAirEntry | undefined;
  private readonly secretCache = new Map<string, Uint8Array>();

  constructor(world: WorldPort, kind: NodeKind, opts: NodeOptions, defaults: NodeDefaults) {
    super();
    this.world = world;
    this.kind = kind;
    const n = world.nodes.filter((x) => x.kind === kind).length + 1;
    this.id = opts.id ?? (opts.name !== undefined && slug(opts.name) !== '' ? slug(opts.name) : `${kind}-${n}`);
    this.identityValue = opts.identity ?? createIdentity(world.forkPrng(`identity:${this.id}`));
    this.name = opts.name ?? defaults.name(this.identityValue, this.id);
    this.location = opts.location;
    this.ownPathHashSize = opts.pathHashSize ?? 1;
    if (![1, 2, 3].includes(this.ownPathHashSize)) throw new RangeError(`pathHashSize must be 1, 2 or 3`);
    this.rtc = new NodeRtc(world.clock, opts.rtc);
    this.prng = world.forkPrng(`node:${this.id}`);
    this.mesh = new Mesh<P, C>({
      self: this.identityValue,
      hooks: this.createHooks(),
      scheduler: world.timers,
      transmit: (raw, _packet, meta) => {
        const entry = world.transmit(this as unknown as BaseNode, raw, meta);
        if (!entry) return false; // refused (offline / world stopped): not counted as sent (§2.1 step 1)
        this.lastTx = entry;
        this.onTransmitted(entry);
        return true;
      },
    });
    world.register(this as unknown as BaseNode);
  }

  get identity(): Identity {
    return this.identityValue;
  }

  get publicKey(): Uint8Array {
    return this.identityValue.publicKey;
  }

  /** Router counters (GET_STATS packets for the radio). */
  get meshStats(): Mesh<P, C>['stats'] {
    return this.mesh.stats;
  }

  get isOnline(): boolean {
    return this.onlineValue;
  }

  /** Stop hearing and transmitting (DESIGN §4.4). Scheduled sends that fire while offline are suppressed by the world. */
  offline(): this {
    if (this.onlineValue) {
      this.onlineValue = false;
      this.emitBase('offline');
    }
    return this;
  }

  online(): this {
    if (!this.onlineValue) {
      this.onlineValue = true;
      this.emitBase('online');
    }
    return this;
  }

  /**
   * Called by the World for each delivered copy. Offline → ignored. Otherwise emits `'rx'` and runs the
   * router (which calls `logRxRaw` first, then parses, dedups, dispatches and relays).
   */
  receiveRaw(raw: Uint8Array, rx: RxInfo): void {
    if (!this.onlineValue) return;
    this.emitBase('rx', raw, rx);
    this.mesh.receive(raw, rx);
  }

  /**
   * Send this node's self advert: app_data = `advertType()` + name + location (when set), signed with the
   * node RTC time (or `opts.timestamp`), flooded with `floodPathHashSize()` (default) or zero-hop.
   * Returns the on-air entry when sent immediately; undefined when delayed/offline.
   */
  advert(opts: AdvertOptions = {}): OnAirEntry | undefined {
    const packet = this.buildAdvert(opts.timestamp)?.packet;
    if (!packet) {
      this.world.warn(this.id, 'advert failed to build');
      return undefined;
    }
    const delayMs = opts.delay !== undefined ? Math.max(0, parseDuration(opts.delay)) : 0;
    return this.captureTx(() => {
      // fw: helpers-BaseChatMesh / simple_repeater sendSelfAdvertisement: flood, or zero-hop for local adverts.
      if (opts.flood === false) this.mesh.sendZeroHop(packet, { delayMs });
      else this.mesh.sendFlood(packet, { delayMs, pathHashSize: this.floodPathHashSize() });
    });
  }

  /**
   * The self advert `advert()` sends, built but not sent: app_data = `advertType()` + name + location (when set),
   * signed with the node RTC time (or `timestamp`: unix seconds, or a Duration relative to the RTC). Returns the
   * packet (ROUTE_TYPE_FLOOD, empty path) with the path-hash size this node floods with (`floodPathHashSize()`), or
   * undefined when it fails to build. `MockRadio.hears()` uses it to hear a node's advert without a link.
   */
  buildAdvert(timestamp?: number | Duration): { packet: Packet; pathHashSize: PathHashSize } | undefined {
    // fw: Mesh.cpp:404-438 createAdvert stamps `_rtc->getCurrentTime()` (not the unique variant).
    const packet = createSelfAdvert(this.identity, {
      advType: this.advertType(),
      name: this.name,
      ...this.advertNameBytes(),
      ...(this.location ? { location: this.location } : {}),
      timestamp: this.rtc.resolve(timestamp),
    });
    return packet ? { packet, pathHashSize: this.floodPathHashSize() } : undefined;
  }

  /**
   * Run `send` (which may transmit synchronously through the router) and return the entry it put on air,
   * or undefined when nothing went out now (delayed, offline, world stopped).
   */
  protected captureTx(send: () => void): OnAirEntry | undefined {
    this.lastTx = undefined;
    send();
    const entry = this.lastTx;
    this.lastTx = undefined;
    return entry;
  }

  /** Called for every entry this node put on air (own sends and relays). Default: emit `'tx'`. */
  protected onTransmitted(entry: OnAirEntry): void {
    this.emitBase('tx', entry);
  }

  /** ADV_TYPE this node advertises as. */
  protected abstract advertType(): number;

  /** Raw name bytes for the self advert (`{ nameBytes }`) when the node keeps them; default `{}` (= `utf8(name)`). */
  protected advertNameBytes(): { nameBytes?: Uint8Array } {
    return {};
  }

  /** Path-hash size for this node's own floods: `opts.pathHashSize`, default 1. */
  protected floodPathHashSize(): PathHashSize {
    return this.ownPathHashSize;
  }

  /** Replace the identity (node + router). Clears the ECDH cache. */
  protected setIdentity(id: Identity): void {
    this.identityValue = id;
    this.secretCache.clear();
    this.mesh.setIdentity(id);
  }

  /** Cached ECDH secret with a peer public key. */
  protected sharedSecretWith(publicKey: Uint8Array): Uint8Array {
    const k = toHex(publicKey);
    let s = this.secretCache.get(k);
    if (!s) {
      s = sharedSecret(this.identityValue, publicKey);
      this.secretCache.set(k, s);
    }
    return s;
  }

  /** Typed emit for the base events, usable from the generic class body. */
  protected emitBase<K extends keyof BaseNodeEvents>(event: K, ...args: Parameters<BaseNodeEvents[K]>): void {
    (this as unknown as EventEmitter<BaseNodeEvents>).emit(event, ...args);
  }

  // ---- firmware virtuals (mesh::Mesh base behaviour) -----------------------------------------

  protected logRxRaw(_raw: Uint8Array, _rx: RxInfo): void {}
  protected logRx(_inbound: InboundPacket): void {}
  protected logTx(_packet: Packet, _raw: Uint8Array): void {}
  /** fw: Mesh.cpp:14 — no forwarding by default. */
  protected allowPacketForward(_packet: Packet): boolean {
    return false;
  }
  protected filterRecvFloodPacket(_packet: Packet): boolean {
    return false;
  }
  protected searchPeersByHash(_hash: number): readonly PeerMatch<P>[] {
    return [];
  }
  protected searchChannelsByHash(_hash: number, _max: number): readonly ChannelMatch<C>[] {
    return [];
  }
  protected onPeerDataRecv(_inbound: InboundPacket, _payloadType: number, _peer: PeerMatch<P>, _data: Uint8Array): void {}
  protected onPeerPathRecv(_inbound: InboundPacket, _peer: PeerMatch<P>, _path: PathRecv): boolean {
    return false;
  }
  protected onAnonDataRecv(
    _inbound: InboundPacket,
    _secret: Uint8Array,
    _senderPublicKey: Uint8Array,
    _data: Uint8Array,
  ): void {}
  protected onGroupDataRecv(
    _inbound: InboundPacket,
    _payloadType: number,
    _channel: ChannelMatch<C>,
    _data: Uint8Array,
  ): void {}
  protected onAdvertRecv(_inbound: InboundPacket, _advert: AdvertRecv): void {}
  protected onAckRecv(_inbound: InboundPacket, _ackCrc: number): void {}
  protected onTraceRecv(_inbound: InboundPacket, _trace: TraceRecv): void {}
  protected onControlDataRecv(_inbound: InboundPacket): void {}
  protected onRawDataRecv(_inbound: InboundPacket): void {}
  /** Mock default 0: the world's per-hop latency stands in for airtime + random backoff (contracts §3.4). */
  protected getRetransmitDelay(_packet: Packet): number {
    return 0;
  }
  protected getDirectRetransmitDelay(_packet: Packet): number {
    return 0;
  }
  protected getExtraAckTransmitCount(): number {
    return 0;
  }

  private createHooks(): MeshHooks<P, C> {
    return {
      logRxRaw: (raw, rx) => this.logRxRaw(raw, rx),
      logRx: (inb) => this.logRx(inb),
      logTx: (p, raw) => this.logTx(p, raw),
      allowPacketForward: (p) => this.allowPacketForward(p),
      filterRecvFloodPacket: (p) => this.filterRecvFloodPacket(p),
      searchPeersByHash: (h) => this.searchPeersByHash(h),
      searchChannelsByHash: (h, max) => this.searchChannelsByHash(h, max),
      onPeerDataRecv: (inb, t, peer, data) => this.onPeerDataRecv(inb, t, peer, data),
      onPeerPathRecv: (inb, peer, path) => this.onPeerPathRecv(inb, peer, path),
      onAnonDataRecv: (inb, secret, pub, data) => this.onAnonDataRecv(inb, secret, pub, data),
      onGroupDataRecv: (inb, t, ch, data) => this.onGroupDataRecv(inb, t, ch, data),
      onAdvertRecv: (inb, adv) => this.onAdvertRecv(inb, adv),
      onAckRecv: (inb, crc) => this.onAckRecv(inb, crc),
      onTraceRecv: (inb, tr) => this.onTraceRecv(inb, tr),
      onControlDataRecv: (inb) => this.onControlDataRecv(inb),
      onRawDataRecv: (inb) => this.onRawDataRecv(inb),
      getRetransmitDelay: (p) => this.getRetransmitDelay(p),
      getDirectRetransmitDelay: (p) => this.getDirectRetransmitDelay(p),
      getExtraAckTransmitCount: () => this.getExtraAckTransmitCount(),
    };
  }
}
