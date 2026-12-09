/**
 * SensorNode (DESIGN §4.6; docs/M3-CONTRACTS.md §3): a simple_sensor build — admin login, telemetry (CayenneLPP),
 * min/max/avg series, access list, subscribe / unsubscribe, node discovery. Firmware: simple_sensor-SensorMesh.cpp
 * (cited `fw: :<line>` below when the file is that one).
 *
 * Telemetry pushes to subscribers run on a 60 s read timer while a subscription is active (fw: :1031-1073;
 * fw-1.19: :1126-1174; same mock timing as the repeater, see src/world/repeater/telemetry.ts).
 *
 * CLI (`handleCommand`, fw: :416-521; fw-1.19: :500-609): the repeater's `executeCli` with the sensor's table — per-test
 * overrides (`onCli`), the deprecated `cliHandler` (firmware's `handleCustomCommand`), `setperm`, serial `get acl`,
 * `io`, then the shared CommonRadioPrefs + CommonCLI table (src/world/repeater/cli) over the sensor's NodePrefs
 * (`state.prefs`), with the sensor's `CommonCLICallbacks` (fw: simple_sensor-SensorMesh.h:57-83: `neighbors` →
 * "not supported", `neighbor.remove` / `clear stats` do nothing).
 *
 * Not modelled (docs/M3-CONTRACTS.md §9): alerts (`alertIf` / `sendAlert`, fw: :262-313, :1075-1109); advert timers;
 * a region map beyond one optional default region (the `region …` commands and `region load` answer
 * `mock: not implemented` plus a warning); reboot (`reboot` / `clkreboot` likewise) / ACL persistence; forwarding
 * (`set repeat on` only changes the pref).
 */
import { parseDuration } from '../../clock/duration.js';
import type { Duration, TimerHandle } from '../../clock/types.js';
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
import type { Identity } from '../../crypto/identity.js';
import { createControlData, createDatagram, createPathReturn } from '../../mesh/builders.js';
import { snrToTraceByte } from '../../mesh/router.js';
import type { InboundPacket, PathRecv, PeerMatch } from '../../mesh/types.js';
import { isRouteFlood, type Packet, packetPathLen } from '../../packet/packet.js';
import type { PathHashSize } from '../../packet/path.js';
import { decodeRaw, displayRaw, encodeRaw, validUtf8PrefixLength } from '../../packet/text.js';
import { repeaterProfile, sensorProfile } from '../../profiles/index.js';
import type { SensorProfile } from '../../profiles/types.js';
import { ByteWriter, bytesEqual, concatBytes, fromHex } from '../../util/bytes.js';
import type { Unsubscribe } from '../../util/events.js';
import { encodeMinMaxAvg, LPP, LppBuilder, type LppReading, lppDataSize, lppTypeId, TELEM_CHANNEL_SELF } from '../lpp.js';
import { BaseNode } from '../node.js';
import { aclRoleBits, ClientAcl, isAdmin } from '../repeater/acl.js';
import {
  type CliResult,
  COMMON_CLI_TABLE,
  executeCliWithEvent,
  GET_ACL_COMMAND,
  NOT_IMPLEMENTED_PREFIX,
  SETPERM_COMMAND,
} from '../repeater/cli/index.js';
import type { CliCallbacks, CliCommand, CliContext, CliInvocation, CliOverride, CliState } from '../repeater/cli/types.js';
import { DeferredReplies, type DelayedReply, isPromiseLike, parseReplyDelay } from '../repeater/deferred.js';
import { RegionMap } from '../repeater/regions.js';
import { chooseReplyScope } from '../repeater/routing.js';
import { DEFAULT_REPEATER_NOISE_FLOOR, defaultRepeaterPrefs } from '../repeater/state.js';
import { emptySubscription, idleReadTime, telemHasChanged } from '../repeater/telemetry.js';
import { ERR_EVENT_DIAG1 } from '../repeater/text.js';
import type { ClientInfo, RepeaterPrefs, ResolvedRepeaterProfile } from '../repeater/types.js';
import { ReplyEchoGuard } from '../replyEchoGuard.js';
import { sensorSettingsFromRecord } from '../sensorSettings.js';
import type {
  AdvertOptions,
  GeoLocation,
  OnAirEntry,
  SensorEvents,
  SensorOptions,
  SensorReadContext,
  SensorSeriesSource,
  SensorTelemetrySource,
  WorldPort,
} from '../types.js';
import { isValidUtf8TextAndPadding } from '../utf8.js';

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
  /** fw: helpers-CommonCLI.h:31 `char password[16]` (15 chars + NUL; also guest_password / ro_password). */
  maxPasswordLen: 15,
  /** fw: simple_sensor-SensorMesh.cpp:45-47 SENSOR_READ_INTERVAL_SECS (the subscription push cadence). */
  readIntervalSecs: 60,
  /** fw: simple_sensor-SensorMesh.cpp:670 `temp[166]` → 160 reply bytes; fw-1.19: :765 `temp[169]` → 163. */
  cliReplyMaxBytes: 163,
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
 * Answers a sensor CLI line (after the optional `XX|` prefix is stripped) before the built-in commands, like
 * firmware's `handleCustomCommand` (fw: simple_sensor-SensorMesh.cpp:460-462). Return the reply text ('' = no reply),
 * or undefined to fall through to `setperm` / `get acl` / `io` and CommonCLI.
 * @deprecated Use `SensorNode.onCli(key, reply)` (same as `RepeaterNode.onCli`: `{ reply, delay }`, promises,
 * `ctx.runDefault()`). Overrides run first; `cliHandler` still runs after them.
 */
export type SensorCliHandler = (
  command: string,
  ctx: { senderTimestamp: number; client: ClientInfo | undefined; node: SensorNode },
) => string | undefined;

/** CLI override (`sensor.onCli(key, fn)`): the repeater's `CliOverride`, with `ctx.node` the sensor. */
export type SensorCliOverride = CliOverride<SensorNode>;

/**
 * NodePrefs of a fresh simple_sensor (fw: simple_sensor-SensorMesh.cpp:799-824; fw-1.19: :895-920) over the NodePrefs
 * field initialisers (fw: helpers-CommonCLI.h:24-75): unlike the repeater, `direct.txdelay` 0.2 (fw: :802), no flood
 * adverts (fw: :813) and `repeat` off (fw: :814); `flood.max.unscoped`, `flood.max.advert`, `loop.detect` and
 * `radio.rxgain` keep their initialiser 0 (the sensor constructor does not set them).
 */
export function defaultSensorPrefs(nodeName: string, profile: ResolvedRepeaterProfile): RepeaterPrefs {
  return {
    ...defaultRepeaterPrefs(nodeName, profile),
    directTxDelayFactor: 0.2, // fw: :802
    floodAdvertInterval: 0, // fw: :813
    disableFwd: true, // fw: :814
    floodMaxUnscoped: 0,
    floodMaxAdvert: 0,
    loopDetect: 0,
    rxBoostedGain: false,
  };
}

/** `sprintf(reply, "%x", board.getGpio())` etc.: the `io` command (fw: :499-517; fw-1.19: :583-606), as a table entry. */
function ioCommand(node: SensorNode): CliCommand {
  return {
    name: 'io',
    fw: 'simple_sensor-SensorMesh.cpp:499-517; fw-1.19: simple_sensor-SensorMesh.cpp:583-606',
    // fw-1.19 (profile `strictIoCommand`): `io` / `io …` only; fw-1.18: `memcmp(command, "io ", 2)`, any "io…"
    match: (c) => (node.profile.strictIoCommand !== false ? c === 'io' || c.startsWith('io ') : c.startsWith('io')),
    run: (c) => node.ioCommand(c),
  };
}

/** The CommonCLI commands the mock sensor does not model: regions (one default region only) and reboots. */
const SENSOR_NOT_MODELLED = (c: CliCommand): boolean =>
  c.name === 'region' || c.name.startsWith('region ') || c.name === 'reboot' || c.name === 'clkreboot';

/**
 * The sensor's table (fw: :464-520; fw-1.19: :548-608): `setperm`, serial `get acl`, `io`, then CommonRadioPrefs +
 * CommonCLI. The region and reboot commands are flagged not implemented (see the module comment).
 */
function sensorCommands(node: SensorNode): readonly CliCommand[] {
  return Object.freeze([
    SETPERM_COMMAND,
    GET_ACL_COMMAND,
    ioCommand(node),
    ...COMMON_CLI_TABLE.map(
      (c): CliCommand =>
        SENSOR_NOT_MODELLED(c)
          ? {
              ...c,
              run: (cmd, ctx) => ctx.notImplemented(cmd),
              flags: { ...c.flags, noReply: false, notImplemented: true },
            }
          : c,
    ),
  ]);
}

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

/**
 * `hasGPSDelta(deltas, len)` (fw-1.19: simple_sensor-SensorMesh.cpp:114-119): an LPP_GPS entry among the min deltas,
 * stepping each entry by `2 + getDataSize(type)`.
 */
function hasGpsDelta(deltas: Uint8Array, len: number): boolean {
  for (let i = 0; i + 2 < len; i = (i + 2 + lppDataSize(deltas[i + 1] ?? 0)) & 0xff) {
    if (deltas[i + 1] === LPP.GPS) return true;
  }
  return false;
}

/**
 * `copyTelemWithoutGPS(dest, buf, size)` (fw-1.19: simple_sensor-SensorMesh.cpp:99-112): the LPP records except
 * LPP_GPS ones; a truncated trailing record ends the copy.
 */
export function copyTelemWithoutGps(buf: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [];
  let i = 0;
  while (i + 2 < buf.length) {
    const t = buf[i + 1] as number;
    const sz = 2 + lppDataSize(t); // :103 channel, type, data
    if (i + sz > buf.length) break; // :104 truncated record
    if (t !== LPP.GPS) out.push(buf.subarray(i, i + sz)); // :105-108
    i += sz;
  }
  return concatBytes(...out);
}

/**
 * `sscanf(s, "%x", &val) == 1` (strtoul rules): leading white space, an optional sign, an optional `0x`, then hex
 * digits. Undefined when nothing converts. A value past 32 bits saturates at 0xFFFFFFFF (strtoul's ULONG_MAX on the
 * 32-bit MCUs); a '-' negates modulo 2^32.
 */
function scanHex(s: string): number | undefined {
  const m = /^[ \t\n\v\f\r]*([+-]?)(?:0[xX](?=[0-9a-fA-F]))?([0-9a-fA-F]+)/.exec(s);
  if (!m) return undefined;
  const v = BigInt(`0x${m[2]}`);
  const sat = v > 0xffffffffn ? 0xffffffff : Number(v);
  return m[1] === '-' ? (0x100000000 - sat) % 0x100000000 : sat;
}

/**
 * Transport key of a region (fw: helpers-RegionMap.cpp:173-187): "#name" → auto key of the name, a plain name →
 * implicit "#name" key. `$private` keys are not modelled (implicit hashtag key used).
 */
function regionKey(name: string): Uint8Array {
  return hashtagKey(name.startsWith('#') ? name : `#${name}`);
}

/**
 * `getTransportKeysFor(r, &key, 1) > 0` for a subscription push (fw: simple_sensor-SensorMesh.cpp:1050-1051; fw-1.19:
 * :1146-1147): a `$private` region loads its keys from the key store (fw-1.19: helpers-RegionMap.cpp:175-176), which the
 * mock does not model, so it has none and the push is skipped; other names as `regionKey`.
 */
function pushRegionKey(name: string): Uint8Array | undefined {
  return name.startsWith('$') ? undefined : regionKey(name);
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
  /**
   * What the CommonCLI reads and writes: the sensor's NodePrefs (`state.prefs`; `nodeName` is `name`), the ACL, an
   * unused region map, the board / dispatcher values. `password`, `guestPassword`, `roPassword`, `battMv` and
   * `errFlags` are views over it.
   */
  readonly state: CliState;
  /** The board GPIO register read and written by the `io` CLI command (`board.getGpio()` / `setGpio()`). Mutable. */
  gpio: number;
  mcuTemperature: number | undefined;
  readonly acl: ClientAcl;
  /** Telemetry readings source (`opts.telemetry`; mutable — swap readings at runtime). */
  readings: SensorTelemetrySource | undefined;
  /** GET_AVG_MIN_MAX source (`opts.series`; mutable). */
  series: SensorSeriesSource | undefined;
  /** Default scope region name (`opts.defaultRegion`; mutable). Undefined = no regions (firmware default). */
  defaultRegion: string | undefined;
  /**
   * Answers admin CLI lines before the built-in commands (see `SensorCliHandler`).
   * @deprecated Use `onCli`.
   */
  cliHandler: SensorCliHandler | undefined;
  /** CLI overrides by key (command prefix). Prefer `onCli` / `on('cli', key, fn)`. */
  readonly cliHandlers = new Map<string, SensorCliOverride>();
  /** Staged by `set prv.key` (firmware saves it for the next boot; the mock sensor does not reboot). */
  pendingIdentity: Identity | undefined;
  /** fw-1.19 `_reply_echo` (profile `replyEchoGuard`). */
  readonly replyEcho = new ReplyEchoGuard();
  /** RTC seconds of the last subscription telemetry read (`last_read_time`; the first `loop()` reads at boot). */
  private lastReadTime: number;
  private readLoop: TimerHandle | undefined;
  /** `location` as last synced with `prefs.nodeLat/nodeLon`, copied (detects a direct `node.location` change). */
  private syncedLocation: GeoLocation | undefined;
  /** Late CLI replies (`{ reply, delay }` / promise overrides) on the world timers. */
  private readonly deferred: DeferredReplies;
  private readonly cliCommands: readonly CliCommand[];
  private readonly cliCallbacks: CliCallbacks;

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
    this.deferred = new DeferredReplies(world.timers, () => world.stopped);
    // CommonCLI is the same code in every build of a release: its switches come from the release's repeater
    // profile, the identity strings and the password rules from the sensor's.
    const cliProfile: ResolvedRepeaterProfile = {
      ...repeaterProfile(world.profile),
      fwVersion: this.profile.fwVersion,
      buildDate: this.profile.buildDate,
      fwLevel: this.profile.fwLevel,
      role: this.profile.role,
      maxClients: this.profile.maxClients,
      manufacturer: this.profile.manufacturer,
      readOnlyPassword: this.profile.sharedPasswordLogins !== false,
    };
    const prefs = defaultSensorPrefs(this.name, cliProfile);
    prefs.password = opts.password ?? SENSOR_DEFAULT_PASSWORD;
    prefs.guestPassword = opts.guestPassword ?? ''; // NodePrefs memset 0: blank = disabled
    prefs.roPassword = opts.roPassword ?? '';
    // NodeOptions.pathHashSize is the `path.hash.mode` option (own floods use mode + 1, as on the repeater)
    if (opts.pathHashSize !== undefined) prefs.pathHashMode = opts.pathHashSize - 1;
    prefs.nodeLat = opts.location?.lat ?? 0;
    prefs.nodeLon = opts.location?.lon ?? 0;
    // `set name` / `get name` read and write the node's name (what adverts carry)
    Object.defineProperty(prefs, 'nodeName', {
      get: () => this.name,
      set: (v: string) => {
        this.name = v;
      },
      enumerable: true,
    });
    this.gpio = (opts.gpio ?? 0) >>> 0;
    this.lastReadTime = this.rtc.now(); // fw: :792 last_read_time = 0 → the first loop() reads at boot
    this.rtc.onSet((prevSecs) => this.onRtcSet(prevSecs)); // subscription reads wait for RTC times
    this.mcuTemperature = opts.mcuTemperature;
    this.readings = opts.telemetry;
    this.series = opts.series;
    this.defaultRegion = opts.defaultRegion;
    // fw-1.19 ClientACL (shared_login, keep admins); fw-1.18 / fw-1.17 profiles switch both off (see `ClientAclOptions`).
    this.acl = new ClientAcl(this.profile.maxClients, (pub) => this.sharedSecretWith(pub), {
      sharedLogins: this.profile.sharedPasswordLogins !== false,
      keepAdmins: this.profile.aclKeepsAdmins !== false,
    });
    this.state = {
      profile: cliProfile,
      prefs,
      acl: this.acl,
      regions: new RegionMap(),
      battMv: opts.battMv ?? 4100,
      noiseFloor: DEFAULT_REPEATER_NOISE_FLOOR,
      errFlags: 0,
      bootedAt: world.clock.now(),
      txAirMs: 0,
      rxAirMs: 0,
      sensors: sensorSettingsFromRecord(), // base SensorManager: no settings (fw: helpers-SensorManager.h:22-25)
      regionLoad: undefined,
      defaultScopeKey: undefined,
    };
    const stats = this.mesh.stats;
    this.cliCallbacks = {
      stats,
      formatNeighborsReply: () => 'not supported', // fw: simple_sensor-SensorMesh.h:71-73
      removeNeighbor: () => {}, // CommonCLICallbacks default: no-op (fw: helpers-CommonCLI.h:258-260)
      clearStats: () => {}, // fw: simple_sensor-SensorMesh.h:79
    };
    this.cliCommands = sensorCommands(this);
    for (const [key, reply] of Object.entries(opts.cli ?? {})) this.onCli(key, reply);
    this.syncedLocation = this.location ? { ...this.location } : undefined;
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

  /** Admin password (`state.prefs.password`; also the `password` CLI command). Mutable. */
  get password(): string {
    return this.state.prefs.password;
  }
  set password(v: string) {
    this.state.prefs.password = v;
  }
  /**
   * fw-1.19 guest password (`guest.password`, blank = disabled; profile `sharedPasswordLogins`). Mutable. The fw-1.18 /
   * fw-1.17 sensor has no guest login (fw: simple_sensor-SensorMesh.cpp:378).
   */
  get guestPassword(): string {
    return this.state.prefs.guestPassword;
  }
  set guestPassword(v: string) {
    this.state.prefs.guestPassword = v;
  }
  /** fw-1.19 read-only password (`ro.password`, blank = disabled; profile `sharedPasswordLogins`). Mutable. */
  get roPassword(): string {
    return this.state.prefs.roPassword;
  }
  set roPassword(v: string) {
    this.state.prefs.roPassword = v;
  }
  /** `board.getBattMilliVolts()` (telemetry voltage, `power`, `stats-core`). Mutable. */
  get battMv(): number {
    return this.state.battMv;
  }
  set battMv(v: number) {
    this.state.battMv = v;
  }
  /**
   * `_err_flags` (fw-1.19: simple_sensor-SensorMesh.cpp:738): ERR_EVENT_DIAG1 (1 << 8) is set when an admin text is
   * not valid UTF-8 text + zero padding (profile `textPayloadValidation`). Reported by `stats-core`.
   */
  get errFlags(): number {
    return this.state.errFlags;
  }
  set errFlags(v: number) {
    this.state.errFlags = v;
  }

  /**
   * Install a CLI override for commands starting with `key` (whole words), exactly like `RepeaterNode.onCli`: a
   * function (see `CliOverride`: it may answer `{ reply, delay }` or a promise, and `ctx.runDefault()` runs the
   * built-in command), a fixed reply string, `null` for no reply, or `{ reply, delay }` for a fixed reply sent `delay`
   * late (ms or a duration string, on top of the sensor's 1 s CLI_REPLY_DELAY, on the world clock). The longest
   * matching key wins. Replaces an existing override for the same key. Returns an unsubscribe.
   */
  onCli(key: string, fn: SensorCliOverride | string | null | DelayedReply<string>): Unsubscribe {
    let handler: SensorCliOverride;
    if (typeof fn === 'function') {
      handler = fn;
    } else if (fn !== null && typeof fn === 'object') {
      parseReplyDelay(fn.delay, `onCli("${key}")`); // fail now, not when the command arrives
      const fixed: DelayedReply<string> = { reply: fn.reply, ...(fn.delay !== undefined ? { delay: fn.delay } : {}) };
      handler = () => fixed;
    } else {
      handler = () => (fn === null ? undefined : fn);
    }
    this.cliHandlers.set(key, handler);
    return () => {
      if (this.cliHandlers.get(key) === handler) this.cliHandlers.delete(key);
    };
  }

  /** Subscribe to an event; `on('cli', key, fn)` (three arguments) installs a CLI override (like the repeater). */
  override on<K extends keyof SensorEvents>(event: K, fn: SensorEvents[K]): Unsubscribe;
  override on(event: 'cli', key: string, fn: SensorCliOverride | string | null | DelayedReply<string>): Unsubscribe;
  override on(event: keyof SensorEvents, a: unknown, b?: unknown): Unsubscribe {
    if (event === 'cli' && typeof a === 'string')
      return this.onCli(a, b as SensorCliOverride | string | null | DelayedReply<string>);
    return super.on(event, a as SensorEvents[typeof event]);
  }

  /**
   * Late CLI replies still pending: `{ reply, delay }` answers waiting on the world timers plus async overrides not
   * settled yet (0 once the world stopped).
   */
  get pendingReplies(): number {
    return this.deferred.pending;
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

  /**
   * Run a CLI line locally, as the serial console would (`senderTimestamp` default 0 → serial-only commands allowed).
   * Returns the reply ('' = none). An override's `delay` does not apply, and an override returning a promise throws
   * a `TypeError` (use `cliAsync`).
   */
  cli(text: string, opts: { senderTimestamp?: number } = {}): string {
    const result = this.runCli(text, opts.senderTimestamp ?? 0, undefined);
    if (isPromiseLike(result)) {
      result.then(undefined, () => {}); // the TypeError below is the report
      throw new TypeError(`sensor CLI: the override for "${text}" returned a promise; use cliAsync() instead of cli()`);
    }
    return result.reply === undefined ? '' : displayRaw(result.reply);
  }

  /** `cli()` that also awaits an override returning a promise (its `delay` still does not apply on the console). */
  async cliAsync(text: string, opts: { senderTimestamp?: number } = {}): Promise<string> {
    const reply = (await this.runCli(text, opts.senderTimestamp ?? 0, undefined)).reply;
    return reply === undefined ? '' : displayRaw(reply);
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
    // fw: Mesh.cpp:404-438 createAdvert stamps `_rtc->getCurrentTime()` (BaseNode.buildAdvert)
    // Deviation (as on the repeater): firmware's buildAdvertData (fw: :257, helpers-CommonCLI.cpp:170-181) always
    // encodes lat/lon under the default ADVERT_LOC_PREFS policy (fw: :822), so an unset location goes out as 0,0
    // with the location flag. The mock omits the location when none is set (BaseNode.buildAdvert does the same).
    const packet = this.buildAdvert(opts.timestamp)?.packet;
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

  /**
   * App data from the prefs before building (`createSelfAdvert` → `_cli.buildAdvertData`, fw: :255-260,
   * helpers-CommonCLI.cpp:170-181): the location per `advert.loc` like the repeater (ADVERT_LOC_PREFS → `set lat` /
   * `set lon`, an unset 0,0 omitted; ADVERT_LOC_SHARE → 0,0; ADVERT_LOC_NONE → none). A direct `node.location = …`
   * moves the prefs first.
   */
  override buildAdvert(timestamp?: number | Duration): ReturnType<BaseNode['buildAdvert']> {
    const p = this.state.prefs;
    const loc = this.location;
    const synced = this.syncedLocation;
    if (loc?.lat !== synced?.lat || loc?.lon !== synced?.lon) {
      p.nodeLat = this.location?.lat ?? 0;
      p.nodeLon = this.location?.lon ?? 0;
    }
    if (p.advertLocPolicy === 0) this.location = undefined;
    else if (p.advertLocPolicy === 1) this.location = { lat: 0, lon: 0 };
    else this.location = p.nodeLat === 0 && p.nodeLon === 0 ? undefined : { lat: p.nodeLat, lon: p.nodeLon };
    this.syncedLocation = this.location ? { ...this.location } : undefined;
    return super.buildAdvert(timestamp);
  }

  /** Own floods use `prefs.pathHashMode + 1` byte hashes (`sendFloodScoped(…, _prefs.path_hash_mode + 1)`, fw: :945). */
  protected override floodPathHashSize(): PathHashSize {
    const size = this.state.prefs.pathHashMode + 1;
    return (size >= 1 && size <= 3 ? size : 1) as PathHashSize;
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
      if (this.profile.textPayloadValidation !== false && !isValidUtf8TextAndPadding(data.subarray(5))) {
        this.errFlags |= ERR_EVENT_DIAG1; // fw-1.19: :736-738 invalid text payload, any text type
        return;
      }
      // fw-1.19: :739-740 our own CLI reply coming back (hash of timestamp + flags + text up to the NUL)
      if (this.profile.replyEchoGuard !== false && this.replyEcho.matches(data.subarray(0, 5 + cstr(data, 5).length))) {
        return;
      }
      if (senderTimestamp <= from.lastTimestamp) return; // fw: :647 replay
      // fw: :648-662 PLAIN: handleIncomingMsg returns false (fw: :703-710) → no ACK, nothing sent.
      const cliType =
        flags === TXT_TYPE.CLI_DATA || (flags === TXT_TYPE.CLI_COMMAND && this.profile.cliCommandTxtType !== false);
      if (!cliType) return; // fw: :694-696 unsupported text type
      from.lastTimestamp = senderTimestamp; // fw: :664
      from.lastActivity = this.rtc.now(); // fw: :665
      // fw: :668-671 the raw char* — bytes that are not UTF-8 (fw-1.18 has no text check) survive as `decodeRaw` escapes
      const command = decodeRaw(cstr(data, 5));
      const result = this.runCli(command, senderTimestamp, from); // fw: :673
      // Mock extension (as on the repeater): an override's `{ reply, delay }` holds the reply back `delay` first, a
      // promise until it settles. The datagram is built when it is due (fresh RTC stamp, current out-path).
      const send = (r: CliResult): void => {
        const reply = r.reply;
        if (reply === undefined || reply === '') return; // fw: :676
        this.deferred.after(r.delayMs, () => this.sendCliReply(inbound, peer, senderTimestamp, command, reply));
      };
      if (isPromiseLike(result)) {
        this.deferred.settle(result, send, (err) =>
          this.world.warn(this.id, 'CLI override failed: no reply sent', { command, error: err }),
        );
      } else {
        send(result);
      }
    }
  }

  /** The CLI_DATA reply datagram (fw: :677-691; fw-1.19: :772-787), sent CLI_REPLY_DELAY later. */
  private sendCliReply(
    inbound: InboundPacket,
    peer: PeerMatch<ClientInfo>,
    senderTimestamp: number,
    command: string,
    reply: string,
  ): void {
    const from = peer.ref;
    let body = encodeRaw(reply); // raw bytes (a byte-cut password) go out as they are
    const max = this.profile.cliReplyMaxBytes ?? SENSOR_DEFAULTS.cliReplyMaxBytes;
    if (body.length > max) {
      // Firmware would overflow `temp[166]` / `temp[169]` (fw: :670; fw-1.19: :765); the mock cuts and warns.
      this.world.warn(this.id, `CLI reply longer than ${max} bytes truncated`, { command, length: body.length });
      body = body.subarray(0, validUtf8PrefixLength(body, max));
    }
    let ts = this.rtc.nowUnique(); // fw: :677
    if (ts === senderTimestamp) ts = (ts + 1) >>> 0; // fw: :678-681
    const plain = new ByteWriter(5 + body.length)
      .u32(ts) // fw: :682
      .u8(TXT_TYPE.CLI_DATA << 2) // fw: :683
      .bytes(body)
      .finish();
    if (this.profile.replyEchoGuard !== false) this.replyEcho.note(plain); // fw-1.19: :779 (before createDatagram)
    const out = createDatagram(PAYLOAD_TYPE.TXT_MSG, this.identity, peer.publicKey, peer.secret, plain); // fw: :685
    if (!out) return;
    if (from.outPathLen === OUT_PATH_UNKNOWN) {
      this.sendFloodReply(out, SENSOR_DEFAULTS.cliReplyDelayMs, inbound.packet.pathHashSize, inbound); // fw: :687-688
    } else {
      this.mesh.sendDirect(out, from.outPath, from.outPathLen, { delayMs: SENSOR_DEFAULTS.cliReplyDelayMs }); // fw: :690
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
    const discoveryModTimestamp = this.state.prefs.discoveryModTimestamp; // fw: :730 (`region save` is not modelled)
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

  /**
   * `handleLoginReq` (fw: :367-414; fw-1.19: :435-498). Undefined = no reply (firmware never sends a login failure).
   * Profile `sharedPasswordLogins` (fw-1.19): read-only / guest passwords, `shared_login` entries, the `saved` rule and
   * `last_activity` on every path; `aclKeepsAdmins` (fw-1.19): a full table of admins → no reply.
   */
  private handleLoginReq(
    senderPublicKey: Uint8Array,
    secret: Uint8Array,
    senderTimestamp: number,
    password: Uint8Array,
    isFlood: boolean,
  ): Uint8Array | undefined {
    const shared = this.profile.sharedPasswordLogins !== false;
    let client: ClientInfo | undefined;
    if (password.length === 0) {
      client = this.acl.getClient(senderPublicKey); // fw: :369-376 blank password → must be in the ACL
    } else {
      // fw: :378 strcmp against NodePrefs.password[16] (fw: helpers-CommonCLI.h:31); fw-1.19: :447-458 then a
      // non-blank ro_password → READ_ONLY, a non-blank guest_password → GUEST.
      const matches = (pw: string) => bytesEqual(password, encodeRaw(pw).subarray(0, SENSOR_DEFAULTS.maxPasswordLen));
      let perms: number | undefined;
      if (matches(this.password)) perms = PERM_ACL.ADMIN;
      else if (shared && this.roPassword !== '' && matches(this.roPassword))
        perms = PERM_ACL.READ_ONLY; // fw-1.19: :449
      else if (shared && this.guestPassword !== '' && matches(this.guestPassword)) perms = PERM_ACL.GUEST; // fw-1.19: :451
      if (perms !== undefined) {
        const sharedPw = perms !== PERM_ACL.ADMIN; // fw-1.19: :460
        const alerts = SENSOR_PERM.RECV_ALERTS_HI | SENSOR_PERM.RECV_ALERTS_LO;
        // fw: :385 / fw-1.19: :461 add to contacts (if not already known); NULL (table of admins) → no reply (:462)
        const c = this.acl.tryPutClient(senderPublicKey, sharedPw ? 0 : alerts, sharedPw);
        if (c && senderTimestamp > c.lastTimestamp) {
          // fw: :386-389 replay → no reply
          c.lastTimestamp = senderTimestamp; // fw: :392
          if (!shared) {
            c.lastActivity = this.rtc.now(); // fw: :393
            c.permissions = (c.permissions | PERM_ACL.ADMIN) & 0xff; // fw: :394
          } else {
            const saved = c.permissions !== 0 && !c.sharedLogin; // fw-1.19: :470
            if (!sharedPw) {
              if (!saved) c.permissions |= alerts; // fw-1.19: :472 same defaults as a new admin
              c.permissions = (c.permissions | PERM_ACL.ADMIN) & 0xff; // fw-1.19: :473
              c.sharedLogin = false; // fw-1.19: :474
            } else if (!saved) {
              c.permissions = perms; // fw-1.19: :476-479 shared passwords don't change saved entries
              c.sharedLogin = true;
            }
          }
          c.sharedSecret = secret.slice(); // fw: :395 / fw-1.19: :480
          client = c;
        }
      }
    }
    if (client && shared) client.lastActivity = this.rtc.now(); // fw-1.19: :482 every successful login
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
      let permMask = ~at(0) & 0xff; // fw: :149
      if (this.profile.telemetryPermsByRole !== false) {
        if (role === PERM_ACL.GUEST)
          permMask = 0; // fw-1.19: :216-217 just base telemetry allowed
        else if (from.sharedLogin) permMask &= ~TELEM_PERM.LOCATION; // fw-1.19: :218-219 shared read-only, no location
      }
      return w.bytes(this.telemetry(0xff & permMask)).finish(); // fw: :154, :161-163; fw-1.19: :221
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
      if (
        region !== undefined &&
        minDeltasLen >= 3 &&
        minDeltasLen <= SENSOR_DEFAULTS.maxMinDeltas &&
        !(from.sharedLogin && hasGpsDelta(payload.subarray(8), minDeltasLen)) // fw-1.19: :293-294 no movement alerts
      ) {
        sub.scopeRegionId = SENSOR_DEFAULTS.defaultRegionId; // fw: :227
        sub.scopeRegionName = region;
        sub.expiryTimestamp = (this.rtc.now() + timeoutSecs) >>> 0; // fw: :228
        sub.minDeltasLen = minDeltasLen; // fw: :229; fw-1.19: :297
        sub.minDeltas.set(payload.subarray(8, 8 + minDeltasLen)); // fw: :230 memcpy over the fixed min_deltas[14]
        w.u16(timeoutSecs).u16(0).bytes(utf8.encode(region)); // fw: :232-235
        this.scheduleReadLoop();
      } else {
        w.u32(0); // fw: :237-238 expiry 0 = error
      }
      return w.finish();
    }
    if (subscribe && reqType === REQ_TYPE.UNSUBSCRIBE && role >= PERM_ACL.READ_ONLY) {
      // fw: :242-251
      // fw: :243-246 scope, tag, expiry and min_deltas_len cleared; the min_deltas / prev_telem bytes stay
      const sub = from.sensor ?? emptySubscription();
      from.sensor = { ...sub, scopeRegionId: 0, pushTag: 0, expiryTimestamp: 0, minDeltasLen: 0 };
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

  /**
   * `handleCommand` (fw: :416-521; fw-1.19: :500-609) through the repeater's `executeCli`: leading spaces and the `XX|`
   * prefix (fw: :451-457), the overrides (`onCli`), `cliHandler` (`handleCustomCommand`, fw: :460-462), then the
   * sensor table (`setperm`, `get acl`, `io`, CommonRadioPrefs + CommonCLI). Emits `'cli'`.
   */
  private runCli(command: string, senderTimestamp: number, client: ClientInfo | undefined): CliResult | Promise<CliResult> {
    const inv: CliInvocation = client ? { senderTimestamp, client } : { senderTimestamp };
    return executeCliWithEvent(command, this.cliContext(inv), inv, (e) => this.emit('cli', e));
  }

  /** The `CliContext` one CLI line runs with. */
  private cliContext(inv: CliInvocation): CliContext {
    const warn = (message: string, details?: unknown) => this.world.warn(this.id, message, details);
    return {
      node: this,
      state: this.state,
      callbacks: this.cliCallbacks,
      repeater: undefined,
      senderTimestamp: inv.senderTimestamp,
      client: inv.client,
      clock: this.world.clock,
      rtc: this.rtc,
      warn,
      reboot: () => {
        warn('sensor CLI: reboot is not modelled', {}); // the table flags reboot / clkreboot not implemented
      },
      notImplemented: (cmd) => {
        warn(`sensor CLI: not implemented: ${cmd}`, { command: cmd });
        return `${NOT_IMPLEMENTED_PREFIX}${cmd}`;
      },
      commands: this.cliCommands,
      // called as a method, so a legacy `function () { this… }` handler keeps the sensor as `this`
      customCommand: (cmd: string) =>
        this.cliHandler?.(cmd, { senderTimestamp: inv.senderTimestamp, client: inv.client, node: this }),
    };
  }

  /**
   * The `io` command (fw: :499-517; fw-1.19: :583-606): `io` reads, `io <hex>` writes, `io r|s|t<hex>` resets / sets /
   * toggles bits; the reply is the register in lower-case hex. fw-1.19 (profile `strictIoCommand`): only `io` / `io …`
   * match and an unparsable value answers "Err - bad params"; fw-1.18: anything starting with "io" matches and an
   * unparsable value writes the uninitialised `val` (the mock uses 0, with a warning). Undefined = not an io command.
   */
  /** @internal The sensor table's `io` entry. */
  ioCommand(cmd: string): string | undefined {
    const strict = this.profile.strictIoCommand !== false;
    if (strict ? !(cmd === 'io' || cmd.startsWith('io ')) : !cmd.startsWith('io')) return undefined; // fw-1.19: :583
    if (cmd[2] === ' ') {
      // fw: :500 a write
      const g = this.gpio;
      const op = cmd[3];
      const parsed = scanHex(cmd.slice(op === 'r' || op === 's' || op === 't' ? 4 : 3)); // fw: :503-514
      if (parsed === undefined) {
        if (strict) return 'Err - bad params'; // fw-1.19: :600-603
        this.world.warn(this.id, 'sensor io: unparsable value writes an uninitialised val in fw-1.18 (mock: 0)', {
          command: cmd,
        });
      }
      const v = parsed ?? 0; // fw-1.19: :585 `val = 0`
      let val: number;
      if (op === 'r')
        val = g & ~v; // fw: :505
      else if (op === 's')
        val = v | g; // fw: :508
      else if (op === 't')
        val = v ^ g; // fw: :511
      else val = v; // fw: :513
      this.gpio = val >>> 0; // fw: :515 board.setGpio
    }
    return (this.gpio >>> 0).toString(16); // fw: :517 sprintf("%x", board.getGpio())
  }

  // ---- subscription pushes (fw: :1031-1073; fw-1.19: :1126-1174) -------------------------------

  /** A subscription the read loop would look at now (fw-1.19: :1141-1144). */
  private hasActiveSubscription(now: number): boolean {
    return this.acl.clients.some((c) => {
      const s = c.sensor;
      return (
        c.permissions !== 0 && s !== undefined && s.scopeRegionId !== 0 && s.minDeltasLen > 0 && now <= s.expiryTimestamp
      );
    });
  }

  /**
   * Keep the SENSOR_READ_INTERVAL_SECS read timer running while a subscription is active (the read has no observable
   * effect otherwise, so worlds without subscribers stay timer-free). Reads stay on the boot-aligned 60 s grid of RTC
   * time: the timer waits the world time the RTC needs to reach the next read (`worldDelayUntil`) and is not armed
   * when a frozen RTC never does (`onRtcSet` re-evaluates). `catchUp: false` (after an RTC set) keeps a due read.
   */
  private scheduleReadLoop(opts: { catchUp?: boolean } = {}): void {
    if (this.readLoop || this.profile.subscribeRequests === false) return;
    const now = this.rtc.now();
    if (!this.hasActiveSubscription(now)) return;
    const interval = SENSOR_DEFAULTS.readIntervalSecs;
    if (opts.catchUp !== false) this.lastReadTime = idleReadTime(this.lastReadTime, now, interval);
    const delay = this.rtc.worldDelayUntil((this.lastReadTime + interval) * 1000);
    if (delay === undefined) return;
    this.readLoop = this.world.timers.setTimeout(() => {
      this.readLoop = undefined;
      this.readTick();
      this.scheduleReadLoop();
    }, delay);
  }

  /**
   * The RTC was set: reads before it moved the grid; after it the next `loop()` reads at once when
   * `curr >= last_read_time + 60` (fw: :1031-1032; fw-1.19: :1126-1127) — pushing to live subscribers, or with nobody
   * subscribed restarting the grid at `curr` (fw-1.19: :1173).
   */
  private onRtcSet(prevSecs: number): void {
    if (this.profile.subscribeRequests === false) return;
    this.readLoop?.cancel();
    this.readLoop = undefined;
    const interval = SENSOR_DEFAULTS.readIntervalSecs;
    if (!this.hasActiveSubscription(prevSecs)) this.lastReadTime = idleReadTime(this.lastReadTime, prevSecs, interval);
    const now = this.rtc.now();
    if (!this.hasActiveSubscription(now) && now >= this.lastReadTime + interval) this.lastReadTime = now;
    this.scheduleReadLoop({ catchUp: false });
  }

  /**
   * One read of the `loop()` block (fw: :1031-1073; fw-1.19: :1126-1174): telemetry with all permissions, then per client
   * in table order with a live subscription in a known region whose values changed (`telemHasChanged`; fw-1.19 GPS
   * movement with profile `gpsMovementDeltas`): RESPONSE datagram push_tag u32 + `getCurrentTimeUnique()` u32 + LPP —
   * without LPP_GPS records for a shared login (fw-1.19: :1152-1157) — direct along the out-path, else
   * `sendFloodScoped(region key, …, path_hash_mode + 1)`, no delay.
   */
  private readTick(): void {
    const curr = this.rtc.now(); // fw-1.19: :1126
    if (curr < this.lastReadTime + SENSOR_DEFAULTS.readIntervalSecs) return; // :1127
    if (!this.isOnline) return; // powered off: no loop()
    const telemetry = this.telemetry(0xff); // :1128-1136 querySensors(0xFF, …)
    const gpsMovement = this.profile.gpsMovementDeltas !== false;
    for (const c of this.acl.clients) {
      const sub = c.sensor;
      if (c.permissions === 0 || !sub || sub.scopeRegionId === 0 || sub.minDeltasLen === 0) continue; // :1141
      // :1142-1143 findById: the region named at subscription time; it is gone only when the sensor has no regions
      const name = sub.scopeRegionName;
      if (name === undefined || this.defaultRegion === undefined) continue;
      if (curr > sub.expiryTimestamp) continue; // :1144 subscription expired
      if (!telemHasChanged(sub, telemetry, { gpsMovement })) continue; // :1145
      const key = pushRegionKey(name); // :1146-1147 getTransportKeysFor: no key → no push, not even direct
      if (!key) continue;
      const lpp = c.sharedLogin ? copyTelemWithoutGps(telemetry) : telemetry; // :1152-1157
      const data = new ByteWriter(8 + lpp.length)
        .u32(sub.pushTag) // :1149
        .u32(this.rtc.nowUnique()) // :1150-1151
        .bytes(lpp)
        .finish();
      const reply = createDatagram(PAYLOAD_TYPE.RESPONSE, this.identity, c.publicKey, c.sharedSecret, data); // :1159
      if (!reply) continue;
      if (c.outPathLen !== OUT_PATH_UNKNOWN) {
        this.mesh.sendDirect(reply, c.outPath, c.outPathLen, { delayMs: 0 }); // :1161-1162
      } else {
        const codes: [number, number] = [calcTransportCode(key, reply.payloadType, reply.payload), 0]; // fw: :914-915
        this.mesh.sendFlood(reply, { delayMs: 0, pathHashSize: this.floodPathHashSize(), transportCodes: codes }); // :1164
      }
    }
    this.lastReadTime = curr; // :1173
  }

  private readContext(): SensorReadContext {
    return { now: this.world.clock.now(), rtc: this.rtc.now() };
  }
}
