/**
 * SensorNode (DESIGN §4.6; docs/M3-CONTRACTS.md §3): a simple_sensor build — admin login, telemetry (CayenneLPP),
 * min/max/avg series, access list, subscribe / unsubscribe, node discovery. Firmware: simple_sensor-SensorMesh.cpp
 * (cited `fw: :<line>` below when the file is that one).
 *
 * Not modelled (docs/M3-CONTRACTS.md §9): alerts (`alertIf` / `sendAlert`, fw: :262-313, :1075-1109) and telemetry
 * pushes to subscribers (fw: :1042-1068) — subscriptions are stored but never pushed; advert timers; the sensor CLI
 * (lines are answered by `cliHandler`, else `mock: not implemented: <cmd>` plus a warning); a region map beyond one
 * optional default region.
 */
import { parseDuration } from '../../clock/duration.js';
import {
  ADV_TYPE,
  MAX_PACKET_PAYLOAD,
  OUT_PATH_UNKNOWN,
  PAYLOAD_TYPE,
  PERM_ACL,
  REQ_TYPE,
  ROUTE_TYPE,
  TELEM_PERM,
  TXT_TYPE,
} from '../../constants/packet.js';
import { calcTransportCode, hashtagKey } from '../../crypto/hash.js';
import { createControlData, createDatagram, createPathReturn } from '../../mesh/builders.js';
import { createSelfAdvert } from '../../mesh/chat.js';
import { snrToTraceByte } from '../../mesh/router.js';
import type { InboundPacket, PathRecv, PeerMatch } from '../../mesh/types.js';
import { isRouteFlood, type Packet, packetPathLen } from '../../packet/packet.js';
import type { PathHashSize } from '../../packet/path.js';
import { sensorProfile } from '../../profiles/index.js';
import type { SensorProfile } from '../../profiles/types.js';
import { ByteWriter, bytesEqual, concatBytes, fromHex } from '../../util/bytes.js';
import { encodeMinMaxAvg, LPP, LppBuilder, type LppReading, lppTypeId, TELEM_CHANNEL_SELF } from '../lpp.js';
import { BaseNode } from '../node.js';
import { aclRoleBits, ClientAcl, isAdmin } from '../repeater/acl.js';
import { chooseReplyScope } from '../repeater/routing.js';
import type { ClientInfo, SensorSubscription } from '../repeater/types.js';
import type {
  AdvertOptions,
  OnAirEntry,
  SensorEvents,
  SensorOptions,
  SensorReadContext,
  SensorSeriesSource,
  SensorTelemetrySource,
  WorldPort,
} from '../types.js';

/** fw: simple_sensor-SensorMesh.cpp:33-35 ADMIN_PASSWORD. */
export const SENSOR_DEFAULT_PASSWORD = 'password';

/** Sensor ACL permission bits above the role (fw: simple_sensor-SensorMesh.h PERM_RECV_ALERTS_*). */
export const SENSOR_PERM = {
  RECV_ALERTS_LO: 0x40, // fw: simple_sensor-SensorMesh.h:33
  RECV_ALERTS_HI: 0x80, // fw: simple_sensor-SensorMesh.h:34
} as const;

/** Sensor firmware timing and limits. */
export const SENSOR_DEFAULTS = {
  /** fw: simple_sensor-SensorMesh.cpp:37-39 SERVER_RESPONSE_DELAY. */
  serverResponseDelayMs: 300,
  /** fw: simple_sensor-SensorMesh.cpp:66 CLI_REPLY_DELAY_MILLIS (the repeater uses 600). */
  cliReplyDelayMs: 1000,
  /** fw: simple_sensor-SensorMesh.h:46 MAX_SEARCH_RESULTS (profile `maxSearchResults` overrides). */
  maxSearchResults: 24,
  /** fw: simple_sensor-SensorMesh.cpp:172 `MinMaxAvg data[8]`. */
  maxSeries: 8,
  /** fw: helpers-ClientACL.h:35 `min_deltas[14]`. */
  maxMinDeltas: 14,
  /** fw: helpers-CommonCLI.h:31 `char password[16]` (15 chars + NUL). */
  maxPasswordLen: 15,
  /** Mock id of the default region (firmware ids start at 1, fw: helpers-RegionMap.cpp:166). */
  defaultRegionId: 1,
} as const;

/** fw: simple_sensor-SensorMesh.cpp:64. */
const RESP_SERVER_LOGIN_OK = 0;
/** fw: simple_sensor-SensorMesh.cpp:712-713. */
const CTL_TYPE_NODE_DISCOVER_REQ = 0x80;
const CTL_TYPE_NODE_DISCOVER_RESP = 0x90;

/** Resolved per-node identity strings (profile section + option overrides). */
export interface ResolvedSensorProfile extends SensorProfile {}

/**
 * Answers a sensor CLI line (after the optional `XX|` prefix is stripped). Return the reply text ('' = no reply), or
 * undefined to fall back to `mock: not implemented: <cmd>`.
 */
export type SensorCliHandler = (
  command: string,
  ctx: { senderTimestamp: number; client: ClientInfo | undefined; node: SensorNode },
) => string | undefined;

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder();

function u32le(b: Uint8Array, at: number): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

function u16le(b: Uint8Array, at: number): number {
  return (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
}

/** Bytes from `at` up to the first NUL (C string; firmware NUL-terminates `data[len]`). */
function cstr(b: Uint8Array, at: number): Uint8Array {
  const rest = b.subarray(at);
  const nul = rest.indexOf(0);
  return nul < 0 ? rest : rest.subarray(0, nul);
}

function emptySubscription(): SensorSubscription {
  return { expiryTimestamp: 0, pushTag: 0, scopeRegionId: 0, minDeltas: new Uint8Array(0), prevTelem: new Uint8Array(0) };
}

/**
 * Transport key of a region (fw: helpers-RegionMap.cpp:173-187): "#name" → auto key of the name, a plain name →
 * implicit "#name" key. `$private` keys are not modelled (implicit hashtag key used).
 */
function regionKey(name: string): Uint8Array {
  return hashtagKey(name.startsWith('#') ? name : `#${name}`);
}

/**
 * simple_sensor model. Behaviour (each branch cites firmware):
 * - `searchPeersByHash` over the ACL, ≤ `maxSearchResults` (fw: :567-575);
 * - `onAnonDataRecv` login only (fw: :538-565 + `handleLoginReq` :367-414); flood → PATH return, direct → RESPONSE
 *   datagram, both via `sendFloodReply` (fw: :555-563);
 * - `onPeerDataRecv` REQ (fw: :604-641) → `handleRequest` (fw: :143-253); TXT_MSG CLI from admins (fw: :642-700);
 * - `onPeerPathRecv` stores the out-path (fw: :745-768);
 * - `onControlDataRecv` answers NODE_DISCOVER_REQ for sensors (fw: :715-743);
 * - no forwarding (`disable_fwd = true`, fw: :814 — the BaseNode default).
 */
export class SensorNode extends BaseNode<SensorEvents, ClientInfo> {
  readonly options: Readonly<SensorOptions>;
  readonly profile: ResolvedSensorProfile;
  /** Admin password (mutable). */
  password: string;
  battMv: number;
  mcuTemperature: number | undefined;
  readonly acl: ClientAcl;
  /** Telemetry readings source (`opts.telemetry`; mutable — swap readings at runtime). */
  readings: SensorTelemetrySource | undefined;
  /** GET_AVG_MIN_MAX source (`opts.series`; mutable). */
  series: SensorSeriesSource | undefined;
  /** Default scope region name (`opts.defaultRegion`; mutable). Undefined = no regions (firmware default). */
  defaultRegion: string | undefined;
  /** Answers admin CLI lines (see `SensorCliHandler`). */
  cliHandler: SensorCliHandler | undefined;

  constructor(world: WorldPort, opts: SensorOptions = {}) {
    super(world, 'sensor', opts, { name: (_identity, id) => id });
    this.options = opts;
    const base = sensorProfile(world.profile);
    this.profile = {
      ...base,
      ...(opts.fwVersion !== undefined ? { fwVersion: opts.fwVersion } : {}),
      ...(opts.buildDate !== undefined ? { buildDate: opts.buildDate } : {}),
      ...(opts.fwLevel !== undefined ? { fwLevel: opts.fwLevel } : {}),
      ...(opts.maxClients !== undefined ? { maxClients: opts.maxClients } : {}),
      ...(opts.manufacturer !== undefined ? { manufacturer: opts.manufacturer } : {}),
    };
    this.password = opts.password ?? SENSOR_DEFAULT_PASSWORD;
    this.battMv = opts.battMv ?? 4100;
    this.mcuTemperature = opts.mcuTemperature;
    this.readings = opts.telemetry;
    this.series = opts.series;
    this.defaultRegion = opts.defaultRegion;
    this.acl = new ClientAcl(this.profile.maxClients, (pub) => this.sharedSecretWith(pub));
    for (const seed of opts.acl ?? []) {
      let key: Uint8Array;
      if (seed.node !== undefined) {
        const n = world.node(seed.node);
        if (!n) throw new Error('SensorNode acl: unknown node');
        key = n.publicKey;
      } else if (seed.publicKey !== undefined) {
        key = typeof seed.publicKey === 'string' ? fromHex(seed.publicKey) : seed.publicKey;
      } else throw new TypeError('SensorNode acl: give node or publicKey');
      const c = this.acl.putClient(key, 0);
      c.permissions = (seed.permissions ?? aclRoleBits(seed.role ?? 'admin')) & 0xff;
    }
  }

  /** The ACL / client table (live array). */
  get clients(): readonly ClientInfo[] {
    return this.acl.clients;
  }

  /**
   * The LPP telemetry this node would send for `permMask` (fw: :151-159): voltage `battMv / 1000` (float32) on
   * TELEM_CHANNEL_SELF, then the readings (`sensors.querySensors(perm_mask, …)`), then the MCU temperature on
   * TELEM_CHANNEL_SELF when set (profile `mcuTemperatureTelemetry`). A function source returning a Uint8Array
   * replaces the whole buffer.
   */
  telemetry(permMask = 0xff): Uint8Array {
    const mask = permMask & 0xff;
    const src = this.readings;
    let readings: readonly LppReading[] = [];
    if (typeof src === 'function') {
      const r = src(mask, this.readContext());
      if (r instanceof Uint8Array) return r.slice();
      readings = r;
    } else if (src) {
      // upstream src/helpers/sensors/EnvironmentSensorManager.cpp:684-699 @ repeater-v1.18.0: GPS needs
      // TELEM_PERM_LOCATION, environment sensors TELEM_PERM_ENVIRONMENT.
      readings = src.filter((r) =>
        lppTypeId(r.type) === LPP.GPS ? (mask & TELEM_PERM.LOCATION) !== 0 : (mask & TELEM_PERM.ENVIRONMENT) !== 0,
      );
    }
    const lpp = new LppBuilder(); // fw: :788 telemetry(MAX_PACKET_PAYLOAD - 4)
    lpp.addVoltage(TELEM_CHANNEL_SELF, Math.fround(Math.fround(this.battMv) / 1000)); // fw: :152
    lpp.addAll(readings); // fw: :154
    const t = this.mcuTemperature;
    if (this.profile.mcuTemperatureTelemetry !== false && t !== undefined && !Number.isNaN(t)) {
      lpp.addTemperature(TELEM_CHANNEL_SELF, t); // fw: :156-159
    }
    return lpp.toBytes();
  }

  /** Run a CLI line locally (serial console: `senderTimestamp` 0). Returns the reply ('' = none). */
  cli(text: string): string {
    return this.runCli(text, 0, undefined);
  }

  /**
   * Self advert (`sendSelfAdvertisement`, fw: :941-952): a flood advert is scoped with the default region's key
   * (`sendFloodScoped(default_scope, pkt, …)`, fw: :945 → TRANSPORT_FLOOD codes {code(key), 0}, fw: :909-918) when
   * `defaultRegion` is set; un-scoped flood otherwise; zero-hop for `flood: false` (fw: :947). fw-1.17
   * (`scopedFloodReplies: false`): always the plain `sendFlood` (upstream repeater-v1.17.1
   * examples/simple_sensor/SensorMesh.cpp:823-828 — `default_scope` is never read there).
   */
  override advert(opts: AdvertOptions = {}): OnAirEntry | undefined {
    const name = this.defaultRegion;
    if (opts.flood === false || name === undefined || this.profile.scopedFloodReplies === false) {
      return super.advert(opts);
    }
    // fw: Mesh.cpp:404-438 createAdvert stamps `_rtc->getCurrentTime()`
    // Deviation (as on the repeater): firmware's buildAdvertData (fw: :257, helpers-CommonCLI.cpp:170-181) always
    // encodes lat/lon under the default ADVERT_LOC_PREFS policy (fw: :822), so an unset location goes out as 0,0
    // with the location flag. The mock omits the location when none is set (BaseNode.advert does the same).
    const packet = createSelfAdvert(this.identity, {
      advType: this.advertType(),
      name: this.name,
      ...(this.location ? { location: this.location } : {}),
      timestamp: this.rtc.resolve(opts.timestamp),
    });
    if (!packet) {
      this.world.warn(this.id, 'advert failed to build');
      return undefined;
    }
    const delayMs = opts.delay !== undefined ? Math.max(0, parseDuration(opts.delay)) : 0;
    const codes: [number, number] = [calcTransportCode(regionKey(name), packet.payloadType, packet.payload), 0]; // fw: :914-915
    return this.captureTx(() =>
      this.mesh.sendFlood(packet, { delayMs, pathHashSize: this.floodPathHashSize(), transportCodes: codes }),
    ); // fw: :916
  }

  protected advertType(): number {
    return ADV_TYPE.SENSOR; // fw: simple_sensor-SensorMesh.cpp:255-260
  }

  // ---- firmware hooks --------------------------------------------------------------------------

  protected override searchPeersByHash(hash: number): readonly PeerMatch<ClientInfo>[] {
    const max = this.profile.maxSearchResults ?? SENSOR_DEFAULTS.maxSearchResults;
    const out: PeerMatch<ClientInfo>[] = [];
    for (const c of this.acl.clients) {
      if (out.length >= max) break; // fw: :569
      if (c.publicKey[0] === (hash & 0xff)) out.push({ publicKey: c.publicKey, secret: c.sharedSecret, ref: c }); // fw: :570-572
    }
    return out;
  }

  protected override onAnonDataRecv(
    inbound: InboundPacket,
    secret: Uint8Array,
    senderPublicKey: Uint8Array,
    data: Uint8Array,
  ): void {
    const pkt = inbound.packet;
    if (pkt.payloadType !== PAYLOAD_TYPE.ANON_REQ || data.length < 5) return; // fw: :539
    const timestamp = u32le(data, 0); // fw: :540-541
    const first = data[4] as number;
    if (!(first === 0 || first >= 0x20)) return; // fw: :545-551 only logins; other anon types → no reply
    const isFlood = isRouteFlood(pkt.routeType);
    const reply = this.handleLoginReq(senderPublicKey, secret, timestamp, cstr(data, 4), isFlood); // fw: :546
    if (!reply) return; // fw: :553
    let out: Packet | undefined;
    if (isFlood) {
      // fw: :555-559 PATH return carrying the RESPONSE
      out = createPathReturn(
        this.identity,
        senderPublicKey,
        secret,
        pkt.path,
        packetPathLen(pkt),
        PAYLOAD_TYPE.RESPONSE,
        reply,
        this.prng,
      );
    } else {
      // fw: :560-563 direct login → RESPONSE datagram, still sent with sendFloodReply (firmware quirk)
      out = createDatagram(PAYLOAD_TYPE.RESPONSE, this.identity, senderPublicKey, secret, reply);
    }
    if (out) this.sendFloodReply(out, SENSOR_DEFAULTS.serverResponseDelayMs, pkt.pathHashSize, inbound);
  }

  protected override onPeerDataRecv(
    inbound: InboundPacket,
    payloadType: number,
    peer: PeerMatch<ClientInfo>,
    data: Uint8Array,
  ): void {
    const from = peer.ref;
    if (!this.acl.clients.includes(from)) return; // fw: :605-609 invalid sender idx
    const pkt = inbound.packet;
    if (payloadType === PAYLOAD_TYPE.REQ) {
      if (data.length < 5) return;
      const timestamp = u32le(data, 0); // fw: :614-615
      const reqType = data[4] as number;
      let replied = false;
      if (timestamp > from.lastTimestamp) {
        // fw: :617 replay protection
        const reply = this.handleRequest(from, timestamp, reqType, data.subarray(5)); // fw: :618
        if (reply) {
          from.lastTimestamp = timestamp; // fw: :621
          from.lastActivity = this.rtc.now(); // fw: :622
          replied = this.sendServerReply(inbound, peer, reply);
        }
      }
      this.emit('request', { client: from, reqType, replied });
      return;
    }
    if (payloadType === PAYLOAD_TYPE.TXT_MSG && data.length > 5 && isAdmin(from)) {
      // fw: :642 a CLI command
      const senderTimestamp = u32le(data, 0); // fw: :643-644
      const flags = (data[4] as number) >> 2; // fw: :645
      if (senderTimestamp <= from.lastTimestamp) return; // fw: :647 replay
      // fw: :648-662 PLAIN: handleIncomingMsg returns false (fw: :703-710) → no ACK, nothing sent.
      const cliType =
        flags === TXT_TYPE.CLI_DATA || (flags === TXT_TYPE.CLI_COMMAND && this.profile.cliCommandTxtType !== false);
      if (!cliType) return; // fw: :694-696 unsupported text type
      from.lastTimestamp = senderTimestamp; // fw: :664
      from.lastActivity = this.rtc.now(); // fw: :665
      const command = utf8Decoder.decode(cstr(data, 5)); // fw: :668-671
      const text = this.runCli(command, senderTimestamp, from); // fw: :673
      if (text.length === 0) return; // fw: :676
      let ts = this.rtc.nowUnique(); // fw: :677
      if (ts === senderTimestamp) ts = (ts + 1) >>> 0; // fw: :678-681
      const plain = new ByteWriter(5 + text.length)
        .u32(ts) // fw: :682
        .u8(TXT_TYPE.CLI_DATA << 2) // fw: :683
        .bytes(utf8.encode(text))
        .finish();
      const out = createDatagram(PAYLOAD_TYPE.TXT_MSG, this.identity, peer.publicKey, peer.secret, plain); // fw: :685
      if (!out) return;
      if (from.outPathLen === OUT_PATH_UNKNOWN) {
        this.sendFloodReply(out, SENSOR_DEFAULTS.cliReplyDelayMs, pkt.pathHashSize, inbound); // fw: :687-688
      } else {
        this.mesh.sendDirect(out, from.outPath, from.outPathLen, { delayMs: SENSOR_DEFAULTS.cliReplyDelayMs }); // fw: :690
      }
    }
  }

  protected override onPeerPathRecv(_inbound: InboundPacket, peer: PeerMatch<ClientInfo>, path: PathRecv): boolean {
    const from = peer.ref;
    if (!this.acl.clients.includes(from)) return false; // fw: :746-750
    from.outPath = path.path.slice(); // fw: :757 copyPath
    from.outPathLen = path.pathLen;
    from.lastActivity = this.rtc.now(); // fw: :758
    return false; // fw: :766-767 no reciprocal path
  }

  /** NODE_DISCOVER_REQ → zero-hop NODE_DISCOVER_RESP when the filter includes sensors (fw: :715-743). */
  protected override onControlDataRecv(inbound: InboundPacket): void {
    const p = inbound.packet.payload;
    if (((p[0] ?? 0) & 0xf0) !== CTL_TYPE_NODE_DISCOVER_REQ || p.length < 6) return; // fw: :716-717
    const filter = p[1] as number; // fw: :720
    const tag = u32le(p, 2); // fw: :722
    const since = p.length >= 10 ? u32le(p, 6) : 0; // fw: :724-728
    const discoveryModTimestamp = 0; // NodePrefs default; `region save` is not modelled on sensors
    if ((filter & (1 << ADV_TYPE.SENSOR)) === 0 || discoveryModTimestamp < since) return; // fw: :730
    const prefixOnly = ((p[0] as number) & 1) !== 0; // fw: :731
    const data = new ByteWriter(38)
      .u8(CTL_TYPE_NODE_DISCOVER_RESP | ADV_TYPE.SENSOR) // fw: :733
      .u8(snrToTraceByte(inbound.rx.snr)) // fw: :734 packet->_snr (SNR × 4)
      .u32(tag) // fw: :735
      .bytes(this.publicKey.subarray(0, prefixOnly ? 8 : 32)) // fw: :736-737
      .finish();
    const resp = createControlData(data);
    // fw: :739 delay getRetransmitDelay()*4 — the mock's retransmit delay is 0 (contracts §3.4)
    if (resp) this.mesh.sendZeroHop(resp, { delayMs: this.getRetransmitDelay(resp) * 4 });
  }

  // ---- firmware logic --------------------------------------------------------------------------

  /** `handleLoginReq` (fw: :367-414). Undefined = no reply (firmware never sends a login failure). */
  private handleLoginReq(
    senderPublicKey: Uint8Array,
    secret: Uint8Array,
    senderTimestamp: number,
    password: Uint8Array,
    isFlood: boolean,
  ): Uint8Array | undefined {
    let client: ClientInfo | undefined;
    if (password.length === 0) {
      client = this.acl.getClient(senderPublicKey); // fw: :369-376 blank password → must be in the ACL
    } else {
      // fw: :378 strcmp against the admin password (NodePrefs.password[16], fw: helpers-CommonCLI.h:31)
      const expected = utf8.encode(this.password).subarray(0, SENSOR_DEFAULTS.maxPasswordLen);
      if (bytesEqual(password, expected)) {
        const c = this.acl.putClient(senderPublicKey, SENSOR_PERM.RECV_ALERTS_HI | SENSOR_PERM.RECV_ALERTS_LO); // fw: :385
        if (senderTimestamp > c.lastTimestamp) {
          // fw: :386-389 replay → no reply
          c.lastTimestamp = senderTimestamp; // fw: :392
          c.lastActivity = this.rtc.now(); // fw: :393
          c.permissions = (c.permissions | PERM_ACL.ADMIN) & 0xff; // fw: :394
          c.sharedSecret = secret.slice(); // fw: :395
          client = c;
        }
      }
    }
    const event = { publicKey: senderPublicKey.slice(), password: utf8Decoder.decode(password), isFlood };
    if (!client) {
      this.emit('login', { ...event, success: false });
      return undefined;
    }
    if (isFlood) {
      client.outPathLen = OUT_PATH_UNKNOWN; // fw: :400-402 rediscover the out-path
      client.outPath = new Uint8Array(0);
    }
    const reply = new ByteWriter(13)
      .u32(this.rtc.nowUnique()) // fw: :404-405
      .u8(RESP_SERVER_LOGIN_OK) // fw: :406
      .u8(0) // fw: :407
      .u8(isAdmin(client) ? 1 : 0) // fw: :408
      .u8(client.permissions) // fw: :409
      .bytes(this.prng.bytes(4)) // fw: :410
      .u8(this.profile.fwLevel) // fw: :411 FIRMWARE_VER_LEVEL
      .finish();
    this.emit('login', { ...event, success: true, permissions: client.permissions });
    return reply;
  }

  /** `handleRequest` (fw: :143-253): reply data starting with the 4-byte tag, or undefined (no reply). */
  private handleRequest(
    from: ClientInfo,
    senderTimestamp: number,
    reqType: number,
    payload: Uint8Array,
  ): Uint8Array | undefined {
    const perms = isAdmin(from) ? 0xff : from.permissions; // fw: :144
    const role = perms & PERM_ACL.ROLE_MASK;
    const at = (i: number) => payload[i] ?? 0;
    const w = new ByteWriter(MAX_PACKET_PAYLOAD).u32(senderTimestamp); // fw: :146 tag

    if (reqType === REQ_TYPE.GET_TELEMETRY_DATA) {
      // fw: :148-164 allow all; payload[0] is the inverse permission mask
      const permMask = ~at(0) & 0xff; // fw: :149
      return w.bytes(this.telemetry(0xff & permMask)).finish(); // fw: :154, :161-163
    }
    if (reqType === REQ_TYPE.GET_AVG_MIN_MAX && role >= PERM_ACL.READ_ONLY) {
      // fw: :165-198
      const startSecsAgo = u32le(payload, 0); // fw: :167
      const endSecsAgo = u32le(payload, 4); // fw: :168
      const entries =
        at(8) === 0 && at(9) === 0 // fw: :169-178 reserved bytes must be 0
          ? (this.series?.(startSecsAgo, endSecsAgo, this.readContext()) ?? []).slice(0, SENSOR_DEFAULTS.maxSeries)
          : [];
      w.u32(this.rtc.now()); // fw: :181-184
      const body = encodeMinMaxAvg(entries); // fw: :186-196
      return concatBytes(w.finish(), body).subarray(0, MAX_PACKET_PAYLOAD); // mock cap: reply_data[MAX_PACKET_PAYLOAD]
    }
    if (reqType === REQ_TYPE.GET_ACCESS_LIST && role === PERM_ACL.ADMIN && at(0) === 0 && at(1) === 0) {
      // fw: :199-212
      let ofs = 4;
      for (const c of this.acl.clients) {
        if (ofs + 7 > MAX_PACKET_PAYLOAD - 4) break; // fw: :204
        if (c.permissions === 0) continue; // fw: :206 skip deleted entries
        w.bytes(c.publicKey.subarray(0, 6)).u8(c.permissions); // fw: :207-208
        ofs += 7;
      }
      return w.finish(); // fw: :210
    }
    const subscribe = this.profile.subscribeRequests !== false;
    if (subscribe && reqType === REQ_TYPE.SUBSCRIBE && payload.length >= 8 && role >= PERM_ACL.READ_ONLY) {
      // fw: :213-241
      if (!from.sensor) from.sensor = emptySubscription();
      const sub = from.sensor;
      sub.pushTag = u32le(payload, 0); // fw: :214 (stored even when the request is then refused)
      const timeoutSecs = u16le(payload, 4); // fw: :215-216
      const minDeltasLen = at(7); // fw: :218
      // fw: :219-224 request scope when known and not the wildcard, else the default region — with only the default
      // region modelled both branches name it.
      const region = this.defaultRegion;
      if (region !== undefined && minDeltasLen >= 3 && minDeltasLen <= SENSOR_DEFAULTS.maxMinDeltas) {
        sub.scopeRegionId = SENSOR_DEFAULTS.defaultRegionId; // fw: :227
        sub.expiryTimestamp = (this.rtc.now() + timeoutSecs) >>> 0; // fw: :228
        sub.minDeltas = payload.slice(8, 8 + minDeltasLen); // fw: :229-230
        w.u16(timeoutSecs).u16(0).bytes(utf8.encode(region)); // fw: :232-235
      } else {
        w.u32(0); // fw: :237-238 expiry 0 = error
      }
      return w.finish();
    }
    if (subscribe && reqType === REQ_TYPE.UNSUBSCRIBE && role >= PERM_ACL.READ_ONLY) {
      // fw: :242-251
      from.sensor = { ...emptySubscription(), prevTelem: from.sensor?.prevTelem ?? new Uint8Array(0) }; // fw: :243-246
      return w.bytes(new Uint8Array(8)).bytes(this.prng.bytes(2)).finish(); // fw: :248-250
    }
    return undefined; // fw: :252 unknown command (incl. GET_STATUS, KEEP_ALIVE, not permitted)
  }

  /** Reply to a REQ (fw: :624-638). Returns whether a packet was queued. */
  private sendServerReply(inbound: InboundPacket, peer: PeerMatch<ClientInfo>, reply: Uint8Array): boolean {
    const pkt = inbound.packet;
    const from = peer.ref;
    const delayMs = SENSOR_DEFAULTS.serverResponseDelayMs;
    if (isRouteFlood(pkt.routeType)) {
      // fw: :624-628 PATH return carrying the RESPONSE
      const path = createPathReturn(
        this.identity,
        peer.publicKey,
        peer.secret,
        pkt.path,
        packetPathLen(pkt),
        PAYLOAD_TYPE.RESPONSE,
        reply,
        this.prng,
      );
      if (!path) return false;
      this.sendFloodReply(path, delayMs, pkt.pathHashSize, inbound);
      return true;
    }
    const out = createDatagram(PAYLOAD_TYPE.RESPONSE, this.identity, peer.publicKey, peer.secret, reply); // fw: :630
    if (!out) return false;
    if (from.outPathLen !== OUT_PATH_UNKNOWN) {
      this.mesh.sendDirect(out, from.outPath, from.outPathLen, { delayMs }); // fw: :632-633
    } else {
      this.sendFloodReply(out, delayMs, pkt.pathHashSize, inbound); // fw: :635
    }
    return true;
  }

  /**
   * `recv_pkt_region` (fw: :523-535): TRANSPORT_FLOOD → `findMatch(pkt, REGION_DENY_FLOOD)` (wildcard for code 0,
   * the default region when its key's code matches, fw: helpers-RegionMap.cpp:190-205); FLOOD → the wildcard (flags
   * 0); DIRECT → none. The modelled default region allows flood (a `region put` region would start DENY_FLOOD).
   */
  private recvRegion(pkt: Packet): 'wildcard' | 'default' | undefined {
    if (pkt.routeType === ROUTE_TYPE.TRANSPORT_FLOOD) {
      const code = pkt.transportCodes?.[0] ?? 0;
      if (code === 0) return 'wildcard';
      const name = this.defaultRegion;
      if (name !== undefined && calcTransportCode(regionKey(name), pkt.payloadType, pkt.payload) === code) return 'default';
      return undefined;
    }
    if (pkt.routeType === ROUTE_TYPE.FLOOD) return 'wildcard';
    return undefined;
  }

  /** `sendFloodReply` (fw: :920-939) + `sendFloodScoped` (fw: :909-918), scope via `chooseReplyScope`. */
  private sendFloodReply(packet: Packet, delayMs: number, pathHashSize: PathHashSize, request: InboundPacket): void {
    if (this.profile.scopedFloodReplies === false) {
      // fw-1.17: plain sendFlood (upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:475, :478, :544, …)
      this.mesh.sendFlood(packet, { delayMs, pathHashSize });
      return;
    }
    const region = this.recvRegion(request.packet);
    const name = this.defaultRegion;
    const scope = chooseReplyScope(region === 'default', region === 'wildcard', name !== undefined); // fw: :922-926
    if (scope === 'none' || name === undefined) {
      this.mesh.sendFlood(packet, { delayMs, pathHashSize }); // fw: :935-936
      return;
    }
    // fw: :927-934 request scope (only the default region is modelled, so it is the same key) or default scope
    const codes: [number, number] = [calcTransportCode(regionKey(name), packet.payloadType, packet.payload), 0]; // fw: :914-915
    this.mesh.sendFlood(packet, { delayMs, pathHashSize, transportCodes: codes });
  }

  /** `handleCommand` (fw: :416-521), reduced to the prefix reflection and the `cliHandler` hook. */
  private runCli(command: string, senderTimestamp: number, client: ClientInfo | undefined): string {
    let cmd = command.replace(/^ +/, ''); // fw: :451
    let prefix = '';
    if (cmd.length > 4 && cmd[2] === '|') {
      // fw: :453-457 optional "XX|" prefix (companion CLI), reflected back
      prefix = cmd.slice(0, 3);
      cmd = cmd.slice(3);
    }
    let reply = this.cliHandler?.(cmd, { senderTimestamp, client, node: this });
    if (reply === undefined) {
      reply = `mock: not implemented: ${cmd}`;
      this.world.warn(this.id, `sensor CLI not implemented: ${cmd}`, { command: cmd });
    }
    const text = prefix + reply;
    this.emit('cli', {
      command: cmd,
      reply: text.length > 0 ? text : undefined,
      senderTimestamp,
      ...(client ? { client } : {}),
    });
    return text;
  }

  private readContext(): SensorReadContext {
    return { now: this.world.clock.now(), rtc: this.rtc.now() };
  }
}
