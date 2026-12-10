/**
 * MockRadio — the device under test: a companion-firmware node in the World that clients drive over the
 * companion protocol (DESIGN §4.5, docs/M2-CONTRACTS.md §3).
 *
 * Command path (`handleFrame`): frames are processed strictly one at a time across all connections (firmware has
 * a single loop) by `dispatchCommand` (./dispatcher.ts): log 'in' → `decodeCommand`; CodecError with errCode →
 * ERR(errCode), without → no reply + warning; command not in `profile.commands` → ERR UNSUPPORTED_CMD; no handler
 * → ERR UNSUPPORTED_CMD + warning `mock: not implemented: <TYPE>` (fw: companion_radio-MyMesh.cpp:2059-2060); else
 * the handler runs with a fresh `RadioContext`. A `faults.replyTo` fault armed on the sending connection that matches
 * the decoded command is passed with every response frame written to that connection until the command is handled.
 *
 * On-air path: the inherited `Mesh` calls the overridden hooks below; payload semantics live in
 * `src/radio/receive/**` (`receivers`), called with the shared `RadioCoreContext`.
 */
import type { Clock } from '../clock/types.js';
import {
  type Command,
  decodeCommand,
  decodeFrame,
  encodeFrame,
  type Frame,
  type FrameOf,
  type FrameType,
  frameTypeOf,
} from '../codec/index.js';
import type { CodecContext } from '../codec/types.js';
import { COMPANION_LIMITS, isPushCode } from '../constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, ROUTE_TYPE } from '../constants/packet.js';
import { calcTransportCode } from '../crypto/hash.js';
import type { Identity } from '../crypto/identity.js';
import { createSelfAdvert, resolveChannel } from '../mesh/index.js';
import type {
  AdvertRecv,
  ChannelMatch,
  InboundPacket,
  PathRecv,
  PeerMatch,
  RxInfo,
  SendFloodOptions,
  TraceRecv,
} from '../mesh/types.js';
import { encodePacket, type Packet } from '../packet/packet.js';
import type { PathHashSize } from '../packet/path.js';
import { currentBytes } from '../packet/text.js';
import { Expectations } from '../testing/expect.js';
import { FrameLog } from '../testing/frameLog.js';
import { replyFaultCovers, snapshotFault } from '../transports/faults.js';
import { connectInProcess, type InProcessTransport } from '../transports/inProcess.js';
import { listenTcp } from '../transports/tcp.js';
import type {
  ClientConnection,
  ConnectionKind,
  InProcessOptions,
  ListenHandle,
  ListenOptions,
  RadioLink,
  ReplyFault,
  TcpServerHandle,
  WsServerHandle,
} from '../transports/types.js';
import { listenWs } from '../transports/ws.js';
import { bytesEqual, concatBytes } from '../util/bytes.js';
import { BaseNode } from '../world/node.js';
import { type SensorSettings, sensorSettingsFromRecord } from '../world/sensorSettings.js';
import type { NodeKind, NodeRef, WorldPort } from '../world/types.js';
import { estAirtimeMs } from './airtime.js';
import { applyBootPrefs, applyGpsPrefs, type CompanionCliPrefs, companionCliPrefs } from './cli.js';
import type { RadioContext, RadioCoreContext, TransmitRoute } from './context.js';
import { dispatchCommand, HANDLERS, isStrictModeError } from './dispatcher.js';
import { MockGps, type MockGpsOptions } from './gps.js';
import { companionFeatures } from './profile.js';
import { receivers } from './receive/index.js';
import { isEmptyContactSlot, lookupContact, nodeNameBytes, removeContactEntry } from './receive/shared.js';
import { defaultRadioPrefs, type RadioBoard, RadioState, resolveRadioBoard, sanitisePrefs } from './state.js';
import type {
  AdvertOutcome,
  AdvertRecvOptions,
  ChannelEntry,
  CommandName,
  CommandOfName,
  ContactEntry,
  ExpectOptions,
  FrameLogEntry,
  GroupDataType,
  HandlerMap,
  HearsOptions,
  Matcher,
  PeerDataType,
  PushType,
  RadioEvents,
  RadioOptions,
  RadioReceivers,
} from './types.js';

/** ADV_TYPE a node kind advertises as (fw: helpers-AdvertDataHelpers.h:7-11). */
function advTypeOfKind(kind: NodeKind): number {
  switch (kind) {
    case 'repeater':
      return ADV_TYPE.REPEATER;
    case 'room':
      return ADV_TYPE.ROOM;
    case 'sensor':
      return ADV_TYPE.SENSOR;
    default:
      return ADV_TYPE.CHAT;
  }
}

/** RX values of a `hears()` advert when not given: the scenario link defaults (10 dB / -70 dBm). */
const HEARS_DEFAULT_SNR = 10;
const HEARS_DEFAULT_RSSI = -70;

/** The advert `hears()` is injecting, matched by its bytes in `onAdvertRecv`. */
interface PendingHear {
  raw: Uint8Array;
  opts: AdvertRecvOptions;
  reached: boolean;
  outcome?: AdvertOutcome;
}

function isZeroKey(key: Uint8Array | undefined): boolean {
  return key === undefined || key.every((b) => b === 0);
}

/** `RadioOptions.sensors`, or the default hook `customVars` builds (both → TypeError). */
function radioSensors(opts: RadioOptions): SensorSettings {
  if (opts.sensors !== undefined && opts.customVars !== undefined) {
    throw new TypeError('MockRadio: pass customVars or sensors, not both');
  }
  return opts.sensors ?? sensorSettingsFromRecord(opts.customVars);
}

interface BuiltGps {
  gps: MockGps;
  enabled: boolean | undefined;
  period: number | undefined;
}

/** A `MockGps` from `RadioOptions.gps` plus its boot-time prefs; throws on bad values. */
function buildGps(clock: Clock, opts: true | MockGpsOptions): BuiltGps {
  const { enabled, period, ...readings } = opts === true ? {} : opts;
  if (period !== undefined && (!Number.isInteger(period) || period < 0 || period > 0xffffffff))
    throw new RangeError(`MockRadio: gps.period must be a uint32, got ${period}`);
  return { gps: new MockGps(clock, readings), enabled, period };
}

function peerDataName(payloadType: number): PeerDataType | undefined {
  if (payloadType === PAYLOAD_TYPE.TXT_MSG) return 'TXT_MSG';
  if (payloadType === PAYLOAD_TYPE.REQ) return 'REQ';
  if (payloadType === PAYLOAD_TYPE.RESPONSE) return 'RESPONSE';
  return undefined;
}

function groupDataName(payloadType: number): GroupDataType | undefined {
  if (payloadType === PAYLOAD_TYPE.GRP_TXT) return 'GRP_TXT';
  if (payloadType === PAYLOAD_TYPE.GRP_DATA) return 'GRP_DATA';
  return undefined;
}

export class MockRadio extends BaseNode<RadioEvents, ContactEntry, ChannelEntry> implements RadioLink {
  readonly state: RadioState;
  /** Every frame in and out, decoded (DESIGN §8 `radio.frames`). */
  readonly frames: readonly FrameLogEntry[];
  /** The log behind `frames` (with its `'frame'` event and `format()` transcript). */
  readonly frameLog: FrameLog;
  /**
   * Command handlers used by this radio (default: every built-in group). Replace entries to override one
   * command's behaviour in a test: `radio.handlers = { ...radio.handlers, GET_DEVICE_TIME: (cmd, ctx) => … }`.
   */
  handlers: HandlerMap = HANDLERS;
  /** On-air receivers used by this radio (default: `src/radio/receive`). Overridable like `handlers`. */
  receivers: RadioReceivers = receivers;

  private readonly expectations: Expectations;
  private readonly core: RadioCoreContext;
  private readonly conns: ClientConnection[] = [];
  private readonly connCounters = new Map<ConnectionKind, number>();
  private readonly listenHandles: ListenHandle[] = [];
  private queue: Promise<void> = Promise.resolve();
  private stoppedFlag = false;
  private stopPromise: Promise<void> | undefined;
  private hearing: PendingHear | undefined;
  /** The `faults.replyTo` fault for the command being handled (set once it decoded, cleared when it is handled). */
  private replyFault: { conn: ClientConnection; fault: ReplyFault } | undefined;

  constructor(world: WorldPort, opts: RadioOptions = {}) {
    // The first radio defaults to id 'radio'; a later one takes the BaseNode rule (name slug, else `radio-<n>`).
    const id = opts.id ?? (world.nodes.some((n) => n.kind === 'radio') ? undefined : 'radio');
    // Resolved before `super()` registers the node, so a bad channel throws without taking the id.
    // fw: companion_radio-MyMesh.cpp:1002 addChannel("Public", PUBLIC_GROUP_PSK)
    const channels = (opts.channels ?? ['Public']).map((c) => resolveChannel(c));
    const board = resolveRadioBoard(opts.board);
    const gps = opts.gps ? buildGps(world.clock, opts.gps) : undefined;
    super(world, 'radio', { ...opts, id }, { name: (identity) => defaultRadioPrefs(identity.publicKey).nodeName });
    const prefs = {
      ...defaultRadioPrefs(this.publicKey),
      nodeName: this.name,
      nodeLat: opts.location?.lat ?? 0,
      nodeLon: opts.location?.lon ?? 0,
      ...opts.prefs,
    };
    this.state = new RadioState({
      profile: world.profile,
      prefs,
      limits: opts.limits,
      battery: opts.battery,
      channels,
      sensors: radioSensors(opts),
      board,
    });
    if (gps) this.installGps(gps);
    // First boot: `begin()` sanitises the stored prefs (fw: companion_radio-MyMesh.cpp:984-995). No contacts are
    // loaded yet, so bootstrapRTCfromContacts (fw: :1001) is a no-op here.
    sanitisePrefs(this.state.prefs, world.profile.maxTxPowerDbm);
    applyBootPrefs({ state: this.state, profile: world.profile }); // adc_multiplier, GPS prefs (fw-1.19)
    this.state.bootedAt = world.clock.now();
    this.frameLog = new FrameLog(world.clock);
    this.frames = this.frameLog.entries;
    this.frameLog.on('frame', (e) => this.emit('frame', e));
    this.expectations = new Expectations(this.frameLog, world.timers);
    this.core = this.createCoreContext();
    this.syncFromPrefs();
  }

  /** RadioLink.clock — the world clock. */
  get clock(): Clock {
    return this.world.clock;
  }

  /**
   * The board's SensorManager settings behind GET/SET_CUSTOM_VAR(S) (`RadioOptions.sensors` / `customVars`).
   * Replace it to model another board: `radio.sensors = gpsSensorSettings()`.
   */
  get sensors(): SensorSettings {
    return this.state.sensors;
  }

  set sensors(hook: SensorSettings) {
    this.state.sensors = hook;
  }

  /**
   * The board's build options (`RadioOptions.board`): `buzzer` (PIN_BUZZER `get/set buzzer`) and `adcMultiplier`
   * (the default of an adjustable battery ADC, undefined = not adjustable). Mutable mid-test.
   */
  get board(): RadioBoard {
    return this.state.board;
  }

  /**
   * The board's GPS (`RadioOptions.gps`), undefined = none. Its fields are live: `radio.gps.fix = true`,
   * `radio.gps.update({ sats: 7, lat, lon })`; the fw-1.19 companion CLI's `gps …` commands read and drive it.
   */
  get gps(): MockGps | undefined {
    return this.state.gps;
  }

  /**
   * Put a GPS on the board (`true` or its readings, like `RadioOptions.gps`) or take it off (`false`), as a different
   * board build would. Its on/off, period and first-fix timeout come from the stored prefs, as at boot; `enabled` /
   * `period` here set those prefs first. Returns the new GPS.
   */
  setGps(opts: boolean | MockGpsOptions): MockGps | undefined {
    if (opts === false) {
      this.state.gps = undefined;
      return undefined;
    }
    const gps = this.installGps(buildGps(this.world.clock, opts));
    applyGpsPrefs({ state: this.state, profile: this.world.profile });
    return gps;
  }

  private installGps({ gps, enabled, period }: BuiltGps): MockGps {
    const x = companionCliPrefs(this.state);
    if (enabled !== undefined) x.gpsEnabled = enabled;
    if (period !== undefined) x.gpsPeriod = period;
    this.state.gps = gps;
    return gps;
  }

  /**
   * The companion CLI's NodePrefs fields that `prefs` does not model (`tz.offset`, `ble.name`, radio tuning, fw-1.19
   * `buzzer_quiet`, `adc_multiplier`, the gps prefs), as a live object: read it to assert what the CLI stored, or
   * write it to seed a value (the buzzer setting at once; `adcMultiplier` and the gps prefs reach the board at the next
   * boot).
   */
  get cliPrefs(): CompanionCliPrefs {
    return companionCliPrefs(this.state);
  }

  /** True after `stop()`. */
  get stopped(): boolean {
    return this.stoppedFlag;
  }

  // ---- public API (DESIGN §8) ------------------------------------------------------------------

  /**
   * Pre-seed contacts as if their adverts had been heard (flood, unknown out-path): type from the node kind,
   * name, location, `lastAdvertTimestamp` = node RTC now, `lastmod` = radio RTC now, `advertPacket` = the node's
   * self advert. Already-known nodes are updated. No frames are emitted. Throws when the table is full.
   * Meant for the state before a client connects: to make the radio announce a contact mid-session, the way
   * firmware does when it hears an advert, use `hears()`.
   */
  knows(...nodes: NodeRef[]): this {
    for (const ref of nodes) {
      const node = this.world.node(ref);
      if (!node) throw new Error(`MockRadio.knows: unknown node ${typeof ref === 'string' ? ref : ref.id}`);
      if (node === (this as unknown)) throw new Error('MockRadio.knows: a radio cannot know itself');
      const advType = advTypeOfKind(node.kind);
      const timestamp = node.rtc.now();
      const advert = createSelfAdvert(node.identity, {
        advType,
        name: node.name,
        location: node.location,
        timestamp,
      });
      // fw: helpers-BaseChatMesh.cpp:140-147 — the stored copy is re-encoded with ROUTE_TYPE_FLOOD
      const advertPacket = advert ? encodePacket(advert) : undefined;
      let c = this.state.findContact(node.publicKey);
      if (!c) {
        if (this.state.contactsFull)
          throw new Error(`MockRadio.knows: contacts table full (${this.state.limits.maxContacts})`);
        c = RadioState.newContact(node.publicKey.slice());
        this.state.contacts.push(c);
      }
      c.name = node.name;
      c.type = advType;
      if (node.location) {
        // AdvertDataBuilder stores int32 lat * 1e6 (fw: helpers-AdvertDataHelpers.cpp)
        c.gpsLatE6 = Math.trunc(node.location.lat * 1_000_000);
        c.gpsLonE6 = Math.trunc(node.location.lon * 1_000_000);
      }
      c.lastAdvertTimestamp = timestamp;
      c.lastmod = this.rtc.now();
      if (advertPacket) c.advertPacket = advertPacket;
    }
    return this;
  }

  /**
   * Remove contacts as if another client had sent REMOVE_CONTACT for each one (fw: companion_radio-MyMesh.cpp:1349-1358):
   * the entry with the node's full key is looked up in the whole table, reserved slots included, and removed with
   * `state.removeContact` (fw: helpers-BaseChatMesh.cpp:892-906), so later entries shift down and the stored advert
   * goes with it. No frames are sent; firmware pushes nothing for a removed contact either, so a connected client
   * still lists it until it syncs again. A node that is not stored is skipped. Throws for an unknown node or the
   * radio itself, like `knows()`.
   */
  forgets(...nodes: NodeRef[]): this {
    for (const ref of nodes) {
      const node = this.world.node(ref);
      if (!node) throw new Error(`MockRadio.forgets: unknown node ${typeof ref === 'string' ? ref : ref.id}`);
      if (node === (this as unknown)) throw new Error('MockRadio.forgets: a radio cannot forget itself');
      const c = lookupContact(this.state, node.publicKey);
      if (c) removeContactEntry(this.state, c);
    }
    return this;
  }

  /**
   * Hear `node`'s self advert now, as if it had just arrived on air — the way firmware learns of a contact
   * mid-session. Unlike `knows()` (silent seeding), this runs the radio's on-air receive path: LOG_RX_DATA, then
   * `onAdvertRecv` (fw: helpers-BaseChatMesh.cpp:122-201) with its pushes, so connected clients see:
   *
   * - new node, auto-add (`as: 'auto-add'`, or the prefs say so for its type): stored, PUSH_ADVERT (0x80);
   * - new node, manual add (`as: 'new-advert'`, or the prefs say so): PUSH_NEW_ADVERT (0x8A), not stored;
   * - new node, table full: with AUTO_ADD_OVERWRITE_OLDEST the oldest non-favourite is replaced (PUSH_CONTACT_DELETED
   *   for it, then PUSH_ADVERT); otherwise PUSH_NEW_ADVERT + PUSH_CONTACTS_FULL (0x90), not stored;
   * - over the `autoaddMaxHops` limit (`opts.via`): PUSH_NEW_ADVERT, not stored;
   * - already a contact: name / type / location / timestamp updated, PUSH_ADVERT.
   *
   * The advert is built like `node.advert()` (type, name, location, signed with `opts.timestamp` or the node's RTC)
   * and heard as a plain flood over `opts.via` without going on air: no link is needed and nothing is put in
   * `world.onAir`, but the radio itself relays it when `clientRepeat` is on, as it would a real flood. Throws for an
   * unknown node, the radio itself, an offline radio, `as: 'new-advert'` for a stored contact, and an advert the
   * radio ignores: a replay (timestamp not newer than the stored contact's — advance the clock or pass a later
   * `timestamp`) or a packet it already heard.
   */
  hears(ref: NodeRef, opts: HearsOptions = {}): this {
    const what = typeof ref === 'string' ? ref : ref.id;
    const node = this.world.node(ref);
    if (!node) throw new Error(`MockRadio.hears: unknown node ${what}`);
    if (node === (this as unknown)) throw new Error('MockRadio.hears: a radio cannot hear itself');
    if (!this.isOnline) throw new Error('MockRadio.hears: the radio is offline');
    if (opts.as === 'new-advert') {
      const c = this.state.findContact(node.publicKey);
      if (c && c.type !== ADV_TYPE.NONE)
        throw new Error(
          `MockRadio.hears: ${node.id} is already a contact; firmware updates a stored contact and pushes ADVERT ` +
            `whatever the auto-add mode (fw: helpers-BaseChatMesh.cpp:129-139, 189-200) — omit 'as'`,
        );
    }
    const via = (opts.via ?? []).map((r) => {
      const n = this.world.node(r);
      if (!n) throw new Error(`MockRadio.hears: unknown relay ${typeof r === 'string' ? r : r.id}`);
      if (n === (this as unknown)) throw new Error('MockRadio.hears: the radio cannot be a relay of its own advert');
      return n;
    });
    const built = node.buildAdvert(opts.timestamp);
    if (!built) throw new Error(`MockRadio.hears: ${node.id}'s advert failed to build`);
    const { pathHashSize } = built;
    const raw = encodePacket({
      ...built.packet,
      routeType: ROUTE_TYPE.FLOOD,
      pathHashSize,
      path: concatBytes(...via.map((n) => n.publicKey.subarray(0, pathHashSize))),
    });
    const pending: PendingHear = {
      raw,
      opts: opts.as === undefined ? {} : { autoAdd: opts.as === 'auto-add' },
      reached: false,
    };
    this.hearing = pending;
    try {
      this.receiveRaw(raw, {
        snr: opts.snr ?? HEARS_DEFAULT_SNR,
        rssi: opts.rssi ?? HEARS_DEFAULT_RSSI,
        from: (via.at(-1) ?? node).id,
        at: this.world.clock.now(),
      });
    } finally {
      this.hearing = undefined;
    }
    if (!pending.reached)
      throw new Error(`MockRadio.hears: ${node.id}'s advert was dropped as a duplicate of a packet the radio already heard`);
    if (pending.outcome === 'replay')
      throw new Error(
        `MockRadio.hears: ${node.id}'s advert was ignored as a replay: its timestamp is not newer than the stored ` +
          `contact's last_advert_timestamp (fw: helpers-BaseChatMesh.cpp:133-136); advance the clock or pass a later timestamp`,
      );
    if (pending.outcome === 'invalid') throw new Error(`MockRadio.hears: ${node.id}'s advert has no name and was ignored`);
    return this;
  }

  /** New in-process client connection (meshcore-ts `Ports.Transport`-compatible). */
  connectInProcess(opts?: InProcessOptions): InProcessTransport {
    return connectInProcess(this, opts);
  }

  /**
   * Start network listeners: `tcp` (companion serial framing) and / or `ws` (WebSocket, docs/M3-CONTRACTS.md §7.1).
   * A bare number is a port with defaults (0 = ephemeral). If a listener fails to bind, the ones already started by
   * this call are closed and the call rejects.
   */
  async listen(opts: ListenOptions): Promise<ListenHandle> {
    if (this.stoppedFlag) throw new Error('MockRadio.listen: radio is stopped');
    let tcp: TcpServerHandle | undefined;
    let ws: WsServerHandle | undefined;
    const closeAll = async () => {
      await Promise.all([tcp?.close(), ws?.close()]);
    };
    try {
      if (opts.tcp !== undefined) {
        tcp = await listenTcp(this, typeof opts.tcp === 'number' ? { port: opts.tcp } : opts.tcp);
      }
      if (opts.ws !== undefined) {
        ws = await listenWs(this, typeof opts.ws === 'number' ? { port: opts.ws } : opts.ws);
      }
      if (this.stoppedFlag) throw new Error('MockRadio.listen: radio stopped while listening');
    } catch (err) {
      await closeAll();
      throw err;
    }
    const handle: ListenHandle = {
      tcp,
      ws,
      close: async () => {
        const i = this.listenHandles.indexOf(handle);
        if (i >= 0) this.listenHandles.splice(i, 1);
        await closeAll();
      },
    };
    this.listenHandles.push(handle);
    return handle;
  }

  /** Currently connected clients. */
  get connections(): readonly ClientConnection[] {
    return [...this.conns];
  }

  /** True while ≥ 1 client is connected (firmware `_serial->isConnected()`). */
  isConnected(): boolean {
    return this.conns.length > 0;
  }

  /**
   * Resolve with the first logged command of `type` (aliases allowed) matching `match` — see
   * `ExpectOptions.since` for history semantics. Rejects with a descriptive Error (listing the commands seen)
   * after `timeout` on the world clock.
   */
  expectCommand<N extends CommandName>(
    type: N,
    match?: Matcher<CommandOfName<N>>,
    opts?: ExpectOptions,
  ): Promise<CommandOfName<N>> {
    return this.expectations.expectCommand(type, match, opts) as Promise<CommandOfName<N>>;
  }

  /** Like `expectCommand`, for pushes (radio → client, code ≥ 0x80). */
  waitForPush<K extends PushType>(type: K, match?: Matcher<FrameOf<K>>, opts?: ExpectOptions): Promise<FrameOf<K>> {
    return this.expectations.waitForPush(type, match, opts) as Promise<FrameOf<K>>;
  }

  /** Like `waitForPush`, for any outbound frame type (responses included). */
  waitForFrame<K extends FrameType>(type: K, match?: Matcher<FrameOf<K>>, opts?: ExpectOptions): Promise<FrameOf<K>> {
    return this.expectations.waitForFrame(type, match, opts) as Promise<FrameOf<K>>;
  }

  /**
   * Close transports/listeners and stop processing. Called by `world.stop()`. Idempotent. Every connection,
   * listener and pending expectation is torn down even when a `'disconnect'` listener throws; the first such
   * error is rethrown afterwards. Memoised: every caller (`world.stop()` included) awaits the same teardown, so a
   * second concurrent call does not resolve while listeners are still closing.
   */
  stop(): Promise<void> {
    this.stopPromise ??= this.teardown();
    return this.stopPromise;
  }

  private async teardown(): Promise<void> {
    this.stoppedFlag = true;
    const errors: unknown[] = [];
    for (const c of [...this.conns]) {
      try {
        this.dropConnection(c, 'stop');
      } catch (err) {
        errors.push(err);
      }
    }
    const ls = this.listenHandles.splice(0);
    const closed = await Promise.allSettled(ls.map((l) => l.close()));
    for (const r of closed) if (r.status === 'rejected') errors.push(r.reason);
    this.expectations.close('radio stopped');
    if (errors.length > 0) throw errors[0];
  }

  // ---- RadioLink (transports) ------------------------------------------------------------------

  allocConnectionId(kind: ConnectionKind): string {
    const n = (this.connCounters.get(kind) ?? 0) + 1;
    this.connCounters.set(kind, n);
    return `${kind}-${n}`;
  }

  attach(conn: ClientConnection): void {
    if (this.stoppedFlag) {
      conn.close('radio stopped');
      return;
    }
    if (this.conns.includes(conn)) return;
    this.conns.push(conn);
    this.emit('connect', conn);
  }

  detach(conn: ClientConnection, reason?: string): void {
    const i = this.conns.indexOf(conn);
    if (i < 0) return;
    this.conns.splice(i, 1);
    this.emit('disconnect', conn, reason);
  }

  /**
   * One complete command frame. Frames are processed strictly in arrival order across connections. Frames from a
   * connection that is not attached (closed, dropped by a reboot) or arriving after `stop()` are ignored.
   *
   * The frame is copied into a plain `Uint8Array` first, whatever subclass the caller used (a Node `Buffer`'s
   * `slice()` would be a `Buffer` view), so decoded commands, `frames` and radio state never hold a `Buffer` and
   * `toEqual` against a `Uint8Array` works.
   */
  handleFrame(bytes: Uint8Array, conn: ClientConnection): Promise<void> {
    const frame = new Uint8Array(bytes);
    const run = this.queue.then(() => this.processFrame(frame, conn));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * A command frame a transport fault (`dropNextIn`) dropped: logged in arrival order, decoded and marked `dropped`,
   * but never dispatched (no reply, no state change). Ignored like `handleFrame` for a detached connection.
   */
  handleDroppedFrame(bytes: Uint8Array, conn: ClientConnection): Promise<void> {
    const run = this.queue.then(() => this.logDroppedFrame(bytes.slice(), conn));
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---- node model ------------------------------------------------------------------------------

  /** SELF_INFO / adverts say ADV_TYPE_CHAT (fw: companion_radio-MyMesh.cpp:1086, helpers-BaseChatMesh.cpp:25). */
  protected advertType(): number {
    return ADV_TYPE.CHAT;
  }

  /** The raw `node_name` bytes when they are not valid UTF-8 (fw: helpers-BaseChatMesh.cpp:25 passes the char[]). */
  protected override advertNameBytes(): { nameBytes?: Uint8Array } {
    return nodeNameBytes(this.state.prefs);
  }

  /** fw: companion_radio-MyMesh.cpp:493 `path_hash_mode + 1`. */
  protected override floodPathHashSize(): 1 | 2 | 3 {
    return (this.state.prefs.pathHashMode + 1) as PathHashSize;
  }

  // ---- Mesh hooks (radio-core wiring; payload semantics delegate to src/radio/receive) ---------

  /** LOG_RX_DATA push when connected and `raw.length + 3 <= MAX_FRAME_SIZE` (fw: companion_radio-MyMesh.cpp:291-302). */
  protected override logRxRaw(raw: Uint8Array, rx: RxInfo): void {
    if (!this.isConnected() || raw.length + 3 > COMPANION_LIMITS.MAX_FRAME_SIZE) return;
    this.writeFrame({ type: 'LOG_RX_DATA', snr: rx.snr, rssi: rx.rssi, raw }, this.conns);
  }

  /** Dispatcher `rx_air_time += getEstAirtimeFor(len)` for every parsed copy (fw: Dispatcher.cpp:205-209). */
  protected override logRx(inbound: InboundPacket): void {
    this.state.rxAirMs += this.core.airtimeMs(inbound.raw.length);
  }

  /** Dispatcher `total_air_time` (fw: Dispatcher.cpp:86-89); the mock uses the estimated airtime of the bytes. */
  protected override logTx(_packet: Packet, raw: Uint8Array): void {
    this.state.txAirMs += this.core.airtimeMs(raw.length);
  }

  /** `prefs.clientRepeat` (fw: companion_radio-MyMesh.cpp:487-489). */
  protected override allowPacketForward(_packet: Packet): boolean {
    return this.state.prefs.clientRepeat;
  }

  /**
   * Anon slots then contacts, pubkey[0] == hash, ≤ MAX_SEARCH_RESULTS (fw: helpers-BaseChatMesh.cpp:203-211). The cap
   * is the profile's `maxSearchResults`: fw: helpers-BaseChatMesh.h:12 = 24 vs upstream companion-v1.17.1
   * src/helpers/BaseChatMesh.h:12 = 8. Up to fw-1.18 the 8 free (all-zero) reserved slots match hash 0x00, so on fw-1.17
   * they use up every result and a real contact whose key starts with 0x00 is never tried; fw-1.19 skips them.
   */
  protected override searchPeersByHash(hash: number): readonly PeerMatch<ContactEntry>[] {
    const features = companionFeatures(this.world.profile);
    const max = features.maxSearchResults;
    const out: PeerMatch<ContactEntry>[] = [];
    for (const c of this.state.contactTable) {
      if (out.length >= max) break;
      // fw-1.19: helpers-BaseChatMesh.cpp:212 — empty (all-zero key) slots are skipped (`skipEmptyContactSlots`).
      if (features.skipEmptyContactSlots && isEmptyContactSlot(c)) continue;
      if (c.publicKey[0] === hash) out.push({ publicKey: c.publicKey, secret: this.core.sharedSecret(c), ref: c });
    }
    return out;
  }

  /**
   * Named slots with matching hash, ≤ max (fw: helpers-BaseChatMesh.cpp:393-406). fw-1.17 (`channelSearchSkipsEmpty`
   * false) also tries empty slots — hash 0, zero secret, like the firmware's memset slot — so null-key group traffic
   * lands in the first free slot (upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:368-376).
   */
  protected override searchChannelsByHash(hash: number, max: number): readonly ChannelMatch<ChannelEntry>[] {
    const skipEmpty = companionFeatures(this.world.profile).channelSearchSkipsEmpty;
    const out: ChannelMatch<ChannelEntry>[] = [];
    for (const ch of this.state.channels) {
      if (out.length >= max) break;
      // fw: :396-401 skip empty slots — `name[0] == 0`, a byte test (a lone-BOM name decodes to '' but is not empty)
      if (skipEmpty && ch.name === '' && !currentBytes(ch.name, ch.nameBytes)?.length) continue;
      if (ch.hash === hash) out.push({ hash: ch.hash, secret: ch.secret, ref: ch });
    }
    return out;
  }

  protected override onPeerDataRecv(
    inbound: InboundPacket,
    payloadType: number,
    peer: PeerMatch<ContactEntry>,
    data: Uint8Array,
  ): void {
    const name = peerDataName(payloadType);
    const fn = name ? this.receivers.peerData?.[name] : undefined;
    if (fn) this.runReceiver(`peerData.${name}`, () => fn(this.core, inbound, peer.ref, peer.secret, data));
  }

  protected override onPeerPathRecv(inbound: InboundPacket, peer: PeerMatch<ContactEntry>, path: PathRecv): boolean {
    const fn = this.receivers.peerPath;
    if (!fn) return false;
    return this.runReceiver('peerPath', () => fn(this.core, inbound, peer.ref, peer.secret, path)) ?? false;
  }

  protected override onAnonDataRecv(
    inbound: InboundPacket,
    secret: Uint8Array,
    senderPublicKey: Uint8Array,
    data: Uint8Array,
  ): void {
    const fn = this.receivers.anonData;
    if (fn) this.runReceiver('anonData', () => fn(this.core, inbound, secret, senderPublicKey, data));
  }

  protected override onGroupDataRecv(
    inbound: InboundPacket,
    payloadType: number,
    channel: ChannelMatch<ChannelEntry>,
    data: Uint8Array,
  ): void {
    const name = groupDataName(payloadType);
    const fn = name ? this.receivers.groupData?.[name] : undefined;
    if (fn) this.runReceiver(`groupData.${name}`, () => fn(this.core, inbound, channel.ref, data));
  }

  protected override onAdvertRecv(inbound: InboundPacket, advert: AdvertRecv): void {
    const fn = this.receivers.advert;
    const h = this.hearing;
    const heard = h !== undefined && bytesEqual(inbound.raw, h.raw) ? h : undefined;
    if (heard) heard.reached = true;
    if (!fn) return;
    const outcome = this.runReceiver('advert', () => fn(this.core, inbound, advert, heard?.opts));
    if (heard && outcome) heard.outcome = outcome;
  }

  protected override onAckRecv(inbound: InboundPacket, ackCrc: number): void {
    const fn = this.receivers.ack;
    if (fn) this.runReceiver('ack', () => fn(this.core, inbound, ackCrc));
  }

  protected override onTraceRecv(inbound: InboundPacket, trace: TraceRecv): void {
    const fn = this.receivers.trace;
    if (fn) this.runReceiver('trace', () => fn(this.core, inbound, trace));
  }

  protected override onControlDataRecv(inbound: InboundPacket): void {
    const fn = this.receivers.control;
    if (fn) this.runReceiver('control', () => fn(this.core, inbound));
  }

  protected override onRawDataRecv(inbound: InboundPacket): void {
    const fn = this.receivers.rawData;
    if (fn) this.runReceiver('rawData', () => fn(this.core, inbound));
  }

  /** `prefs.multi_acks` (fw: companion_radio-MyMesh.cpp:287-289). */
  protected override getExtraAckTransmitCount(): number {
    return this.state.prefs.multiAcks;
  }

  // ---- internals -------------------------------------------------------------------------------

  /** Live codec context (fw ver from the profile, app target version from the last DEVICE_QUERY). */
  private codecContext(): CodecContext {
    return {
      fwVerCode: this.world.profile.fwVerCode,
      appTargetVer: this.state.appTargetVer,
      maxFrameSize: COMPANION_LIMITS.MAX_FRAME_SIZE,
    };
  }

  /** Record a warning (`'warning'` event + `world.warn`; strict mode throws). Also `RadioLink.warn` for transports. */
  warn(message: string, details?: unknown): void {
    this.emit('warning', message, details);
    this.world.warn(this.id, message, details);
  }

  /** Receivers run inside world delivery: a non-strict exception becomes a warning instead of breaking the clock. */
  private runReceiver<T>(name: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (err) {
      if (isStrictModeError(err)) throw err;
      this.warn(`receiver ${name} threw: ${err instanceof Error ? err.message : String(err)}`, err);
      return undefined;
    }
  }

  /**
   * Encode (if needed), drop with a warning when > MAX_FRAME_SIZE (fw: helpers-ArduinoSerialInterface.cpp:25-28),
   * write to every open target, then log. A target whose transport drops the frame is listed in the entry's
   * `dropped`: before the entry is logged for a synchronous fault drop, added to it later for a discard or a
   * `cutNext` cut (which also goes in `cut`, with the byte count).
   */
  private writeFrame(frame: Frame | Uint8Array, targets: readonly ClientConnection[]): void {
    const codec = this.codecContext();
    const bytes = frame instanceof Uint8Array ? frame : encodeFrame(frame, codec);
    let decoded: Frame | undefined;
    try {
      decoded = decodeFrame(bytes, codec);
    } catch {
      decoded = frame instanceof Uint8Array ? undefined : frame;
    }
    const type = decoded?.type ?? frameTypeOf(bytes[0] ?? -1) ?? 'UNKNOWN';
    if (bytes.length > COMPANION_LIMITS.MAX_FRAME_SIZE) {
      this.warn(`frame ${type} dropped: ${bytes.length} bytes > MAX_FRAME_SIZE ${COMPANION_LIMITS.MAX_FRAME_SIZE}`, {
        bytes,
      });
      return;
    }
    const open = targets.filter((c) => c.open);
    const kind = isPushCode(bytes[0] ?? 0) ? 'push' : 'response';
    const rf =
      kind === 'response' &&
      this.replyFault !== undefined &&
      open.includes(this.replyFault.conn) &&
      replyFaultCovers(this.replyFault.fault, type)
        ? this.replyFault
        : undefined;
    const base = { kind, type, frame: decoded, bytes } as const;
    if (rf !== undefined && 'duplicate' in rf.fault) {
      // The frame goes out as usual, then an injected copy to the faulted connection only, with its own log entry.
      // Both are written, then both logged, before either entry's 'frame' event runs (a log listener runs
      // synchronously and may edit its entry, close the connection or send more frames, which must log after both),
      // and the copy's entry gets its own bytes and decoded frame.
      const copy: typeof base = {
        kind,
        type,
        frame: decoded === undefined ? undefined : structuredClone(decoded),
        bytes: new Uint8Array(bytes),
      };
      const logOriginal = this.send(base, open, undefined);
      const logCopy = this.send(copy, [rf.conn], undefined);
      const entries = [logOriginal(undefined), logCopy(rf.fault)];
      for (const e of entries) this.frameLog.emit('frame', e);
    } else {
      this.frameLog.emit('frame', this.send(base, open, rf)(rf?.fault));
    }
  }

  /**
   * Write one frame to `conns` (the `rf` connection's copy with its fault). Returns the function that records it in
   * the log, marked with `logFault` (snapshotted), without emitting its 'frame' event (the caller does); a drop
   * reported before or after recording lands in the entry. See `writeFrame`.
   */
  private send(
    base: Pick<FrameLogEntry, 'kind' | 'type' | 'frame' | 'bytes'>,
    conns: readonly ClientConnection[],
    rf: { conn: ClientConnection; fault: ReplyFault } | undefined,
  ): (logFault: ReplyFault | undefined) => FrameLogEntry {
    const dropped: string[] = [];
    const cut: { conn: string; bytes: number }[] = [];
    let entry: FrameLogEntry | undefined;
    const onDropped = (id: string) => (cutAfter?: number) => {
      if (entry !== undefined && entry.dropped === undefined) entry.dropped = [];
      const list = entry?.dropped ?? dropped;
      if (!list.includes(id)) list.push(id);
      if (cutAfter === undefined) return;
      if (entry !== undefined && entry.cut === undefined) entry.cut = [];
      (entry?.cut ?? cut).push({ conn: id, bytes: cutAfter });
    };
    // Transports never deliver or re-enter the radio inside `write`, so logging after it keeps the log in order.
    for (const c of conns) c.write(base.bytes, c === rf?.conn ? rf.fault : undefined, onDropped(c.id));
    return (logFault) => {
      entry = this.frameLog.record({
        dir: 'out',
        ...base,
        conns: conns.map((c) => c.id),
        // a snapshot, so a log listener that edits the entry cannot change how the rest of the reply is faulted
        ...(logFault !== undefined ? { fault: snapshotFault(logFault) } : {}),
        ...(dropped.length > 0 ? { dropped } : {}),
        ...(cut.length > 0 ? { cut } : {}),
      });
      // `entry` is set before its 'frame' event runs, so a drop reported then (a listener closed the connection)
      // lands in it directly
      return entry;
    };
  }

  /** Take the connection's armed `faults.replyTo` fault matching `command`, if any; a throwing `where` warns. */
  private takeReplyFault(conn: ClientConnection, command: Command): ReplyFault | undefined {
    try {
      return conn.takeReplyFault?.(command);
    } catch (err) {
      if (isStrictModeError(err)) throw err;
      this.warn(`faults.replyTo matcher threw: ${err instanceof Error ? err.message : String(err)}`, err);
      return undefined;
    }
  }

  private logDroppedFrame(bytes: Uint8Array, conn: ClientConnection): void {
    if (this.stoppedFlag || !this.conns.includes(conn)) return;
    let command: Command | undefined;
    let error: string | undefined;
    try {
      command = decodeCommand(bytes, this.codecContext());
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    this.frameLog.append({
      dir: 'in',
      kind: 'command',
      type: command?.type ?? 'UNKNOWN',
      frame: command,
      bytes,
      conns: [conn.id],
      ...(error !== undefined ? { error } : {}),
      dropped: [conn.id],
    });
  }

  private async processFrame(bytes: Uint8Array, conn: ClientConnection): Promise<void> {
    if (this.stoppedFlag || !this.conns.includes(conn)) return;
    try {
      await dispatchCommand(bytes, {
        codec: this.codecContext(),
        profile: this.world.profile,
        handlers: this.handlers,
        logIn: (command: Command | undefined, error?: string) => {
          this.frameLog.append({
            dir: 'in',
            kind: 'command',
            type: command?.type ?? 'UNKNOWN',
            frame: command,
            bytes,
            conns: [conn.id],
            ...(error !== undefined ? { error } : {}),
          });
          const fault = command !== undefined ? this.takeReplyFault(conn, command) : undefined;
          if (fault !== undefined) this.replyFault = { conn, fault };
        },
        replyErr: (errCode) => this.writeFrame({ type: 'ERR', errCode }, [conn]),
        warn: (message, details) => this.warn(message, details),
        context: (command) => this.commandContext(conn, command),
      });
    } finally {
      this.replyFault = undefined;
    }
    this.syncFromPrefs();
  }

  /** Keep the node-level name/location (used by node adverts and logs) in step with the firmware prefs. */
  private syncFromPrefs(): void {
    const p = this.state.prefs;
    this.name = p.nodeName;
    this.location = p.nodeLat === 0 && p.nodeLon === 0 ? undefined : { lat: p.nodeLat, lon: p.nodeLon };
  }

  /** Close a connection from the radio side and make sure it is detached (transports normally detach on close). */
  private dropConnection(conn: ClientConnection, reason: string): void {
    conn.close(reason);
    this.detach(conn, reason);
  }

  /**
   * REBOOT / FACTORY_RESET: clients drop, RAM state is lost, counters restart, and `MyMesh::begin()` replays its
   * boot-time state (fw: companion_radio-MyMesh.cpp:945-1003): stored prefs are sanitised (fw: :984-995), the RTC's
   * RAM `last_unique` restarts at 0 (fw: MeshCore.h:99-101), and the RTC is set to the newest contact `lastmod` + 1
   * when any contact has one — unconditionally, even backwards (fw: :1001, helpers-BaseChatMesh.cpp:60-70). After a
   * factory reset there are no contacts, so the RTC is left alone. The mock's RTC otherwise keeps running across a
   * reboot (no VolatileRTCClock reset to its build-time base).
   */
  private rebootNow(reason: 'reboot' | 'factory-reset'): void {
    for (const c of [...this.conns]) this.dropConnection(c, reason);
    this.state.resetVolatile(this.world.clock.now());
    sanitisePrefs(this.state.prefs, this.world.profile.maxTxPowerDbm); // fw: :984-995
    applyBootPrefs({ state: this.state, profile: this.world.profile }); // fw-1.19: :983-984, companion_radio-main.cpp:321
    this.rtc.resetUnique(); // fw: MeshCore.h:99-101
    const bootRtc = this.state.bootstrapRtcSecs(); // fw: :1001 bootstrapRTCfromContacts()
    if (bootRtc !== undefined) this.rtc.set(bootRtc);
    // Dispatcher counters, the SimpleMeshTables seen ring and the packet pool / outbound queue live in RAM:
    // queued ACKs, paths and relays are lost (fw: companion_radio-MyMesh.cpp:1512-1516 board.reboot()).
    this.mesh.reset();
    this.syncFromPrefs();
    this.emit('reboot', reason);
  }

  private floodScopeKey(scope: 'auto' | 'default' | 'none'): Uint8Array | undefined {
    if (scope === 'none') return undefined;
    const def = this.state.prefs.defaultScope?.key;
    const defaultKey = isZeroKey(def) ? undefined : def;
    if (scope === 'default') return defaultKey; // fw: companion_radio-MyMesh.cpp:1307-1309
    if (this.state.sendUnscoped) return undefined; // fw: :504-505
    return this.state.sendScope ?? defaultKey; // fw: :507-511 (null send_scope → default scope)
  }

  private transmitPacket(packet: Packet, route: TransmitRoute): void {
    switch (route.route) {
      case 'flood': {
        // fw: companion_radio-MyMesh.cpp:491-500 sendFloodScoped(TransportKey, ...)
        const opts: SendFloodOptions = {
          pathHashSize: route.pathHashSize ?? ((this.state.prefs.pathHashMode + 1) as PathHashSize),
        };
        if (route.delayMs !== undefined) opts.delayMs = route.delayMs;
        const key = this.floodScopeKey(route.scope ?? 'auto');
        if (key) opts.transportCodes = [calcTransportCode(key, packet.payloadType, packet.payload), 0];
        this.mesh.sendFlood(packet, opts);
        return;
      }
      case 'direct':
        this.mesh.sendDirect(
          packet,
          route.outPath,
          route.outPathLen,
          route.delayMs !== undefined ? { delayMs: route.delayMs } : {},
        );
        return;
      case 'zero-hop':
        this.mesh.sendZeroHop(packet, route.delayMs !== undefined ? { delayMs: route.delayMs } : {});
        return;
    }
  }

  private createCoreContext(): RadioCoreContext {
    const radio = this;
    return {
      get state() {
        return radio.state;
      },
      get clock() {
        return radio.world.clock;
      },
      get timers() {
        return radio.world.timers;
      },
      get rtc() {
        return radio.rtc;
      },
      get prng() {
        return radio.prng;
      },
      get profile() {
        return radio.world.profile;
      },
      get codec() {
        return radio.codecContext();
      },
      get mesh() {
        return radio.mesh;
      },
      get world() {
        return radio.world;
      },
      get identity() {
        return radio.identity;
      },
      setIdentity(id: Identity) {
        radio.setIdentity(id);
        for (const c of radio.state.contacts) c.sharedSecret = undefined;
        for (const c of radio.state.anonContacts) c.sharedSecret = undefined;
      },
      isConnected: () => radio.isConnected(),
      push: (frame) => radio.writeFrame(frame, radio.conns),
      queueOffline: (frame) => {
        // fw: companion_radio-MyMesh.cpp:466-472 — byte copy into the queue, then the MSG_WAITING tickle
        radio.state.addToOfflineQueue(encodeFrame(frame, radio.codecContext()));
        if (radio.isConnected()) radio.writeFrame({ type: 'MSG_WAITING' }, radio.conns);
      },
      transmit: (packet, route) => radio.transmitPacket(packet, route),
      transmitTo: (contact, packet, opts) => {
        // fw: helpers-BaseChatMesh.cpp:473-490 — direct along a known out-path, else scoped flood
        if (contact.outPathLen === OUT_PATH_UNKNOWN) {
          radio.transmitPacket(packet, { route: 'flood', scope: 'auto', delayMs: opts?.delayMs });
        } else {
          radio.transmitPacket(packet, {
            route: 'direct',
            outPath: contact.outPath,
            outPathLen: contact.outPathLen,
            delayMs: opts?.delayMs,
          });
        }
      },
      sharedSecret: (contact) => {
        // fw: helpers-ContactInfo.h:21-27 — lazily computed, cached on the contact
        contact.sharedSecret ??= radio.sharedSecretWith(contact.publicKey);
        return contact.sharedSecret;
      },
      airtimeMs: (len) => {
        const p = radio.state.prefs;
        return estAirtimeMs(len, { sf: p.sf, bwKhz: p.bwKhz, cr: p.cr });
      },
      warn: (message, details) => radio.warn(message, details),
      reboot: (reason) => radio.rebootNow(reason ?? 'reboot'),
    };
  }

  private commandContext(conn: ClientConnection, command: Command): RadioContext {
    const ctx = Object.create(this.core) as RadioContext;
    const reply = (frame: Frame | Uint8Array) => this.writeFrame(frame, [conn]);
    Object.defineProperties(ctx, {
      conn: { value: conn, enumerable: true },
      command: { value: command, enumerable: true },
      reply: { value: reply, enumerable: true },
      ok: { value: () => reply({ type: 'OK' }), enumerable: true }, // fw: companion_radio-MyMesh.cpp:153-156
      err: { value: (errCode: number) => reply({ type: 'ERR', errCode }), enumerable: true }, // fw: :158-162
      disabled: { value: () => reply({ type: 'DISABLED' }), enumerable: true }, // fw: :165-169
    });
    return ctx;
  }
}
