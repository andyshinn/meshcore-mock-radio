/**
 * RepeaterNode (DESIGN §4.6, §5; docs/M3-CONTRACTS.md §2). M2: relay. M3: remote admin — login/ACL, requests,
 * anon requests, neighbours, regions, the CLI, reboot.
 *
 * Firmware authority: simple_repeater-MyMesh.cpp (`MyMesh`), which subclasses `mesh::Mesh` exactly like this class
 * subclasses `BaseNode`: every firmware override is a protected method here that delegates to the per-concern
 * modules in src/world/repeater/ with `this.context`.
 */
import { parseDuration } from '../../clock/duration.js';
import type { Duration } from '../../clock/types.js';
import { ADV_TYPE, PAYLOAD_TYPE, PUB_KEY_SIZE, ROUTE_TYPE } from '../../constants/packet.js';
import { calcTransportCode } from '../../crypto/hash.js';
import type { Identity } from '../../crypto/identity.js';
import type { AdvertRecv, InboundPacket, PathRecv, PeerMatch } from '../../mesh/types.js';
import { calculatePacketHash, isRouteFlood, type Packet, pathHashCount } from '../../packet/packet.js';
import type { PathHashSize } from '../../packet/path.js';
import { displayRaw } from '../../packet/text.js';
import { repeaterProfile } from '../../profiles/index.js';
import { estAirtimeMs } from '../../radio/airtime.js';
import { bytesEqual, fromHex, toHex } from '../../util/bytes.js';
import type { Unsubscribe } from '../../util/events.js';
import { BaseNode } from '../node.js';
import { aclRoleBits } from '../repeater/acl.js';
import { onAnonData } from '../repeater/anon.js';
import { fwStrncpyBytes } from '../repeater/cli/format.js';
import { runCli, runCliResult } from '../repeater/cli/index.js';
import type { CliOverride } from '../repeater/cli/types.js';
import { onControlData } from '../repeater/control.js';
import { DeferredReplies, type DelayedReply, parseReplyDelay, type ReplyResult } from '../repeater/deferred.js';
import type { LoginHookResult } from '../repeater/login.js';
import { onNeighbourAdvert, putNeighbour } from '../repeater/neighbours.js';
import { REGION_DENY_FLOOD } from '../repeater/regions.js';
import { DEFAULT_REQUEST_HANDLERS, onRequest } from '../repeater/requests.js';
import { chooseReplyScope } from '../repeater/routing.js';
import {
  createRepeaterState,
  establishDefaultScope,
  onDefaultRegionChanged,
  rebootRepeaterState,
  resolveRepeaterProfile,
} from '../repeater/state.js';
import { cancelTelemetryLoop, onTelemetryRtcSet } from '../repeater/telemetry.js';
import { onTextMessage } from '../repeater/text.js';
import type {
  AclRole,
  ClientInfo,
  NeighbourSeed,
  RegionEntry,
  RegionSeed,
  RepeaterContext,
  RepeaterPrefs,
  RepeaterState,
} from '../repeater/types.js';
import { type SensorSettings, sensorSettingsFromRecord } from '../sensorSettings.js';
import type {
  AdvertOptions,
  NodeRef,
  OnAirEntry,
  RepeaterEvents,
  RepeaterOptions,
  RepeaterStatsSeed,
  WorldPort,
} from '../types.js';

/** fw: simple_repeater-MyMesh.cpp:906-908. */
export const REPEATER_DEFAULTS = {
  floodMax: 64,
  floodMaxUnscoped: 64,
  floodMaxAdvert: 8,
  /** fw: simple_repeater-MyMesh.cpp:33 ADMIN_PASSWORD. */
  password: 'password',
  /** M3: `reboot()` offline time (mock choice; firmware reboots take a few seconds). */
  rebootDelay: '5s',
  /** fw: simple_repeater-main.cpp:119 — zero-hop self advert 16 s after boot. */
  bootAdvertDelayMs: 16_000,
  /** `clkreboot` sets the RTC to this first (fw: helpers-CommonCLI.cpp:198-201). */
  clockResetEpoch: 1715770351,
} as const;

/** `RepeaterStatsSeed` counters that live in `MeshStats` and are only ever incremented by the router. */
const SEEDED_COUNTERS = ['rawRecv', 'rawSent', 'sentFlood', 'sentDirect', 'recvFlood', 'recvDirect', 'recvErrors'] as const;
const STATS_SEED_KEYS = [...SEEDED_COUNTERS, 'floodDups', 'directDups', 'errFlags'] as const;

/** Validate a `RepeaterStatsSeed` (own keys must be known; every known key, own or inherited, must be in range). */
function checkStatsSeed(seed: RepeaterStatsSeed, where: string): void {
  for (const k of Object.keys(seed)) {
    if (!(STATS_SEED_KEYS as readonly string[]).includes(k)) throw new TypeError(`${where}: unknown counter "${k}"`);
  }
  for (const k of STATS_SEED_KEYS) {
    const v = seed[k];
    if (v === undefined) continue;
    const max = k === 'errFlags' ? 0xffff : 0xffffffff;
    if (!Number.isInteger(v) || v < 0 || v > max) {
      throw new RangeError(`${where}: ${k} must be an integer 0..${max} (got ${v})`);
    }
  }
}

/** A uint32 firmware counter plus a seed, wrapped like the C `uint32_t` (both operands are 0..0xFFFFFFFF). */
const addU32 = (counter: number, add = 0): number => (counter + add) % 0x1_0000_0000;

/** A logged-in / ACL client (fw: helpers-ClientACL.h ClientInfo). M2 name kept as an alias. */
export type RepeaterClient = ClientInfo;

/** What a request handler gets: `payload` starts at the request type byte (plaintext byte 4). */
export interface RepeaterRequest {
  client: ClientInfo;
  senderTimestamp: number;
  payload: Uint8Array;
  inbound: InboundPacket;
}

/**
 * Handler for one REQ_TYPE (fw: simple_repeater-MyMesh.cpp:211-377 handleRequest). Returns the reply payload AFTER
 * the 4-byte tag the caller prepends, or undefined / null for no reply; `{ reply, delay }` answers late (on top of
 * SERVER_RESPONSE_DELAY, on the world clock); a promise of any of these answers once it settles.
 */
export type RepeaterRequestHandler = (req: RepeaterRequest, node: RepeaterNode) => ReplyResult<Uint8Array>;

/** A handler that answers at once, like the built-in firmware ones (`handleStatusReq`, …): easy to wrap. */
export type RepeaterRequestHandlerSync = (req: RepeaterRequest, node: RepeaterNode) => Uint8Array | undefined;

/** CLI override (`rpt.onCli(key, fn)`): see `CliOverride`. M2 name kept as an alias. */
export type RepeaterCliHandler = CliOverride;

/**
 * Login decision override (fw: simple_repeater-MyMesh.cpp:90-145 handleLoginReq): `{ permissions }` = success,
 * `{ permissions, delay }` = success answered late, null / undefined = fail (silence), or a promise of these.
 */
export type RepeaterLoginHook = (req: {
  senderPublicKey: Uint8Array;
  password: string;
  isFlood: boolean;
}) => LoginHookResult;

/**
 * Port of `mesh::isFloodHopLimitExceeded` (fw-1.19: helpers-RoutingPolicy.h:15-23; upstream
 * src/helpers/RoutingPolicy.h:15-22 @ repeater-v1.18.0). Caller has checked the route is flood. `scopeZeroUnscoped`
 * (default true = fw-1.19, :20): a TRANSPORT_FLOOD whose `transport_codes[0]` is 0 counts as unscoped; false = fw-1.18.
 */
export function isFloodHopLimitExceeded(
  packet: Packet,
  floodMax: number,
  floodMaxUnscoped: number,
  floodMaxAdvert: number,
  scopeZeroUnscoped = true,
): boolean {
  const hops = pathHashCount(packet);
  if (hops >= floodMax) return true;
  if (packet.routeType === ROUTE_TYPE.FLOOD && hops >= floodMaxUnscoped) return true;
  if (
    scopeZeroUnscoped &&
    packet.routeType === ROUTE_TYPE.TRANSPORT_FLOOD &&
    (packet.transportCodes?.[0] ?? 0) === 0 &&
    hops >= floodMaxUnscoped
  ) {
    return true; // fw-1.19: :20 scope 0, treat as unscoped
  }
  if (packet.payloadType === PAYLOAD_TYPE.ADVERT && hops >= floodMaxAdvert) return true;
  return false;
}

/**
 * Loop-detect limits per path-hash size, indexed by `loop.detect` 1..3 then hash size 1..3
 * (fw: simple_repeater-MyMesh.cpp:396-398 max_loop_minimal / moderate / strict).
 */
export const LOOP_DETECT_MAXIMUMS: Readonly<Record<number, readonly number[]>> = {
  1: [0, 4, 2, 1], // fw: :396 LOOP_DETECT_MINIMAL
  2: [0, 2, 1, 1], // fw: :397 LOOP_DETECT_MODERATE
  3: [0, 1, 1, 1], // fw: :398 LOOP_DETECT_STRICT
};

/** `MyMesh::isLooped` (fw: simple_repeater-MyMesh.cpp:400-411): how often `selfKey` is already in the path. */
export function isLooped(packet: Packet, selfKey: Uint8Array, maxCounters: readonly number[]): boolean {
  const size = packet.pathHashSize; // fw: :401
  const hashes = pathHashCount(packet); // fw: :402
  let n = 0;
  for (let i = 0; i < hashes; i++) {
    if (bytesEqual(packet.path.subarray(i * size, i * size + size), selfKey.subarray(0, size))) n++; // fw: :405-409
  }
  return n >= (maxCounters[size] ?? 1); // fw: :410
}

/** How many recently heard packet hashes a repeater remembers to tell its relays from its own sends. */
const HEARD_MEMORY = 256;

/** `RepeaterOptions.sensors`, or the default hook `sensorSettings` builds (both → TypeError). */
function repeaterSensors(opts: RepeaterOptions): SensorSettings {
  if (opts.sensors !== undefined && opts.sensorSettings !== undefined) {
    throw new TypeError('RepeaterNode: pass sensorSettings or sensors, not both');
  }
  return opts.sensors ?? sensorSettingsFromRecord(opts.sensorSettings);
}

/** Resolve a seed's key: a world node's public key, raw bytes, or 64 hex chars. */
function seedKey(world: WorldPort, seed: { node?: NodeRef; publicKey?: Uint8Array | string }, where: string): Uint8Array {
  if (seed.node !== undefined) {
    const n = world.node(seed.node);
    if (!n) throw new Error(`${where}: unknown node ${typeof seed.node === 'string' ? seed.node : seed.node.id}`);
    return n.publicKey;
  }
  if (seed.publicKey instanceof Uint8Array) return seed.publicKey;
  if (typeof seed.publicKey === 'string') return fromHex(seed.publicKey);
  throw new TypeError(`${where}: give node or publicKey`);
}

/** Owner info as stored: '|' → '\n' like `set owner.info` (fw: helpers-CommonCLI.cpp:577-584), ≤ 119 chars. */
function ownerInfo(text: string): string {
  return text.replace(/\|/g, '\n').slice(0, 119);
}

/**
 * Relay behaviour:
 * - `allowPacketForward` mirrors fw: simple_repeater-MyMesh.cpp:434-458 — false when `disableForward`; for floods
 *   false when `isFloodHopLimitExceeded(...)`, when no region matches (`recv_pkt_region`, fw: :556-568:
 *   TRANSPORT_FLOOD → `regions.findMatch(packet, REGION_DENY_FLOOD)`, FLOOD → the wildcard unless it denies flood),
 *   and when `prefs.loopDetect` is on and `isLooped` (fw: :444-456).
 * - `'relay'` fires for every transmission that re-sends a packet this node heard (same packet hash; any TRACE).
 */
export class RepeaterNode extends BaseNode<RepeaterEvents, ClientInfo> {
  readonly options: Readonly<RepeaterOptions>;
  /** M3: everything the firmware keeps (prefs, ACL, neighbours, regions, counters). */
  readonly state: RepeaterState;

  /** REQ_TYPE → handler; pre-populated with the firmware handlers; tests may replace / delete entries. */
  readonly requestHandlers = new Map<number, RepeaterRequestHandler>(DEFAULT_REQUEST_HANDLERS);
  /** CLI overrides by key (command prefix). Prefer `onCli` / `on('cli', key, fn)`. */
  readonly cliHandlers = new Map<string, RepeaterCliHandler>();
  /** Override the login decision (see `RepeaterLoginHook`). */
  loginHook: RepeaterLoginHook | undefined;
  /** `rebootDelay` in ms. */
  readonly rebootDelayMs: number;
  /**
   * An identity to switch to at the next `reboot()` — `set prv.key` stores the new key in flash and it is loaded at
   * boot (fw: helpers-CommonCLI.cpp `set prv.key` → `saveIdentity`; simple_repeater-MyMesh.cpp:1179-1190). The ACL
   * secrets are recomputed then. Additive (repeater-core) so the CLI can stage it.
   */
  pendingIdentity: Identity | undefined;

  private readonly heard = new Set<string>();
  /**
   * `recv_pkt_region` per received packet, fixed at receive time (fw: simple_repeater-MyMesh.cpp:556-568 sets it in
   * `onRecvPacket` BEFORE `Mesh::onRecvPacket` dispatches), so a remote `region …` command does not change the scope
   * of its own reply (fw: :413-419) or the forward decision (fw: :440-443).
   */
  private readonly recvPktRegion = new WeakMap<Packet, RegionEntry | undefined>();
  private contextValue: RepeaterContext | undefined;
  /** Bumped by every `reboot()` so a superseded reboot's "online" timer does nothing. */
  private rebootGeneration = 0;
  /** Late replies waiting on the world timers / async hooks (issue #2); `reboot()` drops them. */
  private readonly deferred: DeferredReplies;
  /** `this.name` as last synced with `prefs.nodeName` (detects a direct `node.name = …`). */
  private syncedName: string;

  constructor(world: WorldPort, opts: RepeaterOptions = {}) {
    if (opts.stats !== undefined) checkStatsSeed(opts.stats, 'RepeaterOptions.stats'); // before the node registers
    super(world, 'repeater', opts, { name: (_identity, id) => id });
    this.options = opts;
    this.deferred = new DeferredReplies(world.timers, () => world.stopped);
    const profile = resolveRepeaterProfile(repeaterProfile(world.profile), opts);
    const prefs: Partial<RepeaterPrefs> = {
      nodeLat: opts.location?.lat ?? 0,
      nodeLon: opts.location?.lon ?? 0,
      ...opts.prefs,
    };
    // fw: simple_repeater-MyMesh.cpp:898 StrHelper::strncpy into `char password[16]` / `guest_password[16]`
    // (fw: helpers-CommonCLI.h:31,39): at most 15 bytes are kept, so a longer option logs in with its first 15.
    if (opts.password !== undefined) prefs.password = fwStrncpyBytes(opts.password, 16);
    if (opts.guestPassword !== undefined) prefs.guestPassword = fwStrncpyBytes(opts.guestPassword, 16);
    // fw-1.19: helpers-CommonCLI.h:41 `char ro_password[16]` (profile `readOnlyPassword`)
    if (opts.roPassword !== undefined) prefs.roPassword = fwStrncpyBytes(opts.roPassword, 16);
    if (opts.owner !== undefined) prefs.ownerInfo = ownerInfo(opts.owner);
    if (opts.disableForward !== undefined) prefs.disableFwd = opts.disableForward;
    if (opts.floodMax !== undefined) prefs.floodMax = opts.floodMax;
    if (opts.floodMaxUnscoped !== undefined) prefs.floodMaxUnscoped = opts.floodMaxUnscoped;
    if (opts.floodMaxAdvert !== undefined) prefs.floodMaxAdvert = opts.floodMaxAdvert;
    // NodeOptions.pathHashSize is the dedicated option for `path.hash.mode` (own floods use mode + 1, fw: :1037).
    if (opts.pathHashSize !== undefined) prefs.pathHashMode = opts.pathHashSize - 1;
    this.state = createRepeaterState({
      name: this.name,
      profile,
      prefs,
      secretFor: (pub) => this.sharedSecretWith(pub),
      nowMs: world.clock.now(),
      rtcSecs: this.rtc.now(),
      ...(opts.battMv !== undefined ? { battMv: opts.battMv } : {}),
      ...(opts.mcuTemperature !== undefined ? { mcuTemperature: opts.mcuTemperature } : {}),
      ...(opts.noiseFloor !== undefined ? { noiseFloor: opts.noiseFloor } : {}),
      ...(opts.telemetry !== undefined ? { telemetry: opts.telemetry } : {}),
      sensors: repeaterSensors(opts),
    });
    this.syncedName = this.name;
    this.rebootDelayMs = parseDuration(opts.rebootDelay ?? REPEATER_DEFAULTS.rebootDelay);
    for (const seed of opts.acl ?? [])
      this.grant(seedKey(world, seed, 'RepeaterNode acl'), seed.permissions ?? seed.role ?? 'admin');
    for (const [key, reply] of Object.entries(opts.cli ?? {})) this.onCli(key, reply);
    if (opts.neighbours?.length) this.seedNeighbours(opts.neighbours);
    if (opts.regions?.length || opts.defaultRegion !== undefined || opts.homeRegion !== undefined) {
      this.seedRegions(opts.regions ?? [], opts.defaultRegion, opts.homeRegion);
    }
    if (opts.stats !== undefined) this.seedStats(opts.stats);
    establishDefaultScope(this.state); // first boot: fw: simple_repeater-MyMesh.cpp:954-972
    this.rtc.onSet((prevSecs) => onTelemetryRtcSet(this, prevSecs)); // subscription reads wait for RTC times
  }

  /** The board's SensorManager settings behind `sensor get/set/list` (`RepeaterOptions.sensors` / `sensorSettings`). */
  get sensors(): SensorSettings {
    return this.state.sensors;
  }

  set sensors(hook: SensorSettings) {
    this.state.sensors = hook;
  }

  // ---- M2 relay fields, now views over the prefs ---------------------------------------------

  /** fw: simple_repeater-MyMesh.cpp:435 `_prefs.disable_fwd` (CLI `set repeat off`). */
  get disableForward(): boolean {
    return this.state.prefs.disableFwd;
  }
  set disableForward(v: boolean) {
    this.state.prefs.disableFwd = v;
  }
  /** fw: simple_repeater-MyMesh.cpp:906-908 `flood_max`, `flood_max_unscoped`, `flood_max_advert`. */
  get floodMax(): number {
    return this.state.prefs.floodMax;
  }
  set floodMax(v: number) {
    this.state.prefs.floodMax = v;
  }
  get floodMaxUnscoped(): number {
    return this.state.prefs.floodMaxUnscoped;
  }
  set floodMaxUnscoped(v: number) {
    this.state.prefs.floodMaxUnscoped = v;
  }
  get floodMaxAdvert(): number {
    return this.state.prefs.floodMaxAdvert;
  }
  set floodMaxAdvert(v: number) {
    this.state.prefs.floodMaxAdvert = v;
  }
  /** The ACL / client table (live array). */
  get clients(): readonly ClientInfo[] {
    return this.state.acl.clients;
  }

  // ---- M3 public API ---------------------------------------------------------------------------

  /** The context the repeater modules run with (built once). */
  get context(): RepeaterContext {
    if (!this.contextValue) {
      const node = this;
      this.contextValue = {
        node,
        state: this.state,
        get identity() {
          return node.identity;
        },
        rtc: this.rtc,
        prng: this.prng,
        clock: this.world.clock,
        timers: this.world.timers,
        world: this.world,
        mesh: this.mesh,
        stats: this.mesh.stats,
        sharedSecret: (pub) => this.sharedSecretWith(pub),
        sendFloodReply: (packet, delayMs, pathHashSize, request) =>
          this.sendFloodReply(packet, delayMs, pathHashSize, request),
        sendFloodScoped: (key, packet, delayMs, pathHashSize) => this.sendFloodScoped(key, packet, delayMs, pathHashSize),
        sendDirect: (packet, outPath, outPathLen, delayMs = 0) =>
          this.mesh.sendDirect(packet, outPath, outPathLen, { delayMs }),
        sendZeroHop: (packet, delayMs = 0) => this.mesh.sendZeroHop(packet, { delayMs }),
        warn: (message, details) => this.world.warn(this.id, message, details),
        deferred: this.deferred,
      };
    }
    return this.contextValue;
  }

  /**
   * Install a CLI override for commands starting with `key` (whole words): a function (see `CliOverride`: it may
   * answer `{ reply, delay }` or a promise), a fixed reply string, `null` for no reply, or `{ reply, delay }` for a
   * fixed reply sent `delay` late (ms or a duration string, on top of CLI_REPLY_DELAY, on the world clock).
   * Replaces an existing override for the same key. Returns an unsubscribe.
   */
  onCli(key: string, fn: RepeaterCliHandler | string | null | DelayedReply<string>): Unsubscribe {
    let handler: RepeaterCliHandler;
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

  /** Subscribe to an event; `on('cli', key, fn)` (three arguments) installs a CLI override (DESIGN §8). */
  override on<K extends keyof RepeaterEvents>(event: K, fn: RepeaterEvents[K]): Unsubscribe;
  override on(event: 'cli', key: string, fn: RepeaterCliHandler | string | null | DelayedReply<string>): Unsubscribe;
  override on(event: keyof RepeaterEvents, a: unknown, b?: unknown): Unsubscribe {
    if (event === 'cli' && typeof a === 'string')
      return this.onCli(a, b as RepeaterCliHandler | string | null | DelayedReply<string>);
    return super.on(event, a as RepeaterEvents[typeof event]);
  }

  /**
   * Run a CLI line locally, as the serial console would (`senderTimestamp` default 0 → serial-only commands
   * allowed). Returns the reply. Same path as remote commands minus the transport (`runCli`): an override's
   * `delay` does not apply, and an override returning a promise throws (use `cliAsync`).
   */
  cli(text: string, opts: { senderTimestamp?: number } = {}): string | undefined {
    return runCli(this, text, { senderTimestamp: opts.senderTimestamp ?? 0 });
  }

  /** `cli()` that also awaits an override returning a promise (its `delay` still does not apply on the console). */
  async cliAsync(text: string, opts: { senderTimestamp?: number } = {}): Promise<string | undefined> {
    const reply = (await runCliResult(this, text, { senderTimestamp: opts.senderTimestamp ?? 0 })).reply;
    return reply === undefined ? undefined : displayRaw(reply); // raw bytes shown as U+FFFD
  }

  /**
   * Late replies still pending: `{ reply, delay }` answers waiting on the world timers plus async hooks (CLI
   * overrides, request handlers, `loginHook`) not settled yet. A reboot or `world.stop()` drops them (→ 0).
   */
  get pendingReplies(): number {
    return this.deferred.pending;
  }

  /**
   * `board.reboot()`: go offline now, emit `'reboot'`, `rebootRepeaterState` + `mesh.reset()` (queued replies are
   * lost, late `{ reply, delay }` / promise replies too), come back online after `delay` (default `rebootDelayMs`),
   * then a zero-hop self advert after 16 s (fw: simple_repeater-main.cpp:119). `clockReset` sets the RTC to
   * 1715770351 first (`clkreboot`, fw: helpers-CommonCLI.cpp:198-201). `getCurrentTimeUnique()`'s RAM `last_unique`
   * restarts at 0, so login / CLI reply timestamps follow the RTC again (fw: MeshCore.h:99-101). A staged
   * `pendingIdentity` becomes the identity.
   */
  reboot(opts: { delay?: number | string; clockReset?: boolean } = {}): void {
    const delay = opts.delay !== undefined ? Math.max(0, parseDuration(opts.delay)) : this.rebootDelayMs;
    if (opts.clockReset) this.rtc.set(REPEATER_DEFAULTS.clockResetEpoch);
    this.rtc.resetUnique(); // RAM `last_unique` restarts at 0 (fw: MeshCore.h:99-101)
    this.offline();
    this.emit('reboot');
    this.deferred.cancelAll(); // late replies live in RAM, like the outbound queue `mesh.reset()` drops
    cancelTelemetryLoop(this); // subscriptions are RAM (fw-1.19: only `expiry_timestamp` aliases the saved sync_since)
    const gen = ++this.rebootGeneration;
    rebootRepeaterState(this.state, this.world.clock.now());
    this.mesh.reset(); // RAM: dedup table, counters, outbound queue
    if (this.pendingIdentity) {
      this.setIdentity(this.pendingIdentity); // identity loaded from flash at boot
      this.pendingIdentity = undefined;
      this.state.acl.recomputeSecrets();
    }
    this.world.timers.setTimeout(() => {
      if (gen !== this.rebootGeneration) return;
      this.state.bootedAt = this.world.clock.now(); // uptime counts from boot
      this.state.lastReadTime = this.rtc.now(); // fw-1.19: simple_repeater-MyMesh.cpp:1016, :1459 first loop() reads
      this.online();
      this.advert({ flood: false, delay: REPEATER_DEFAULTS.bootAdvertDelayMs }); // fw: simple_repeater-main.cpp:119
    }, delay);
  }

  /**
   * Add to the GET_STATUS counters (see `RepeaterStatsSeed`) without pushing the traffic through the world, e.g.
   * `seedStats({ directDups: 70_000 })` to show a client the fw-1.19 dup saturation. Counters add to the live ones
   * (the dup counters through the seen table, which the router copies into `meshStats` on every lookup); `errFlags`
   * is OR-ed in. The counters are uint32 in firmware, so a sum wraps at 2^32. Throws (and changes nothing) for an
   * unknown key or a value that is not an integer 0..0xFFFFFFFF (0..0xFFFF for `errFlags`).
   */
  seedStats(seed: RepeaterStatsSeed): this {
    checkStatsSeed(seed, 'RepeaterNode.seedStats');
    const stats = this.mesh.stats;
    for (const k of SEEDED_COUNTERS) stats[k] = addU32(stats[k], seed[k]);
    const seen = this.mesh.seen;
    seen.floodDups = addU32(seen.floodDups, seed.floodDups);
    seen.directDups = addU32(seen.directDups, seed.directDups);
    stats.floodDups = seen.floodDups;
    stats.directDups = seen.directDups;
    this.state.errFlags |= seed.errFlags ?? 0;
    return this;
  }

  /**
   * Add / update an ACL entry (persisted), like `setperm` with a full key (fw: helpers-ClientACL.cpp:121-143;
   * fw-1.19: :129-153 — also clears `shared_login`). Throws when the table is full of entries it may not evict.
   */
  grant(publicKey: Uint8Array | NodeRef, role: AclRole | number): ClientInfo {
    const key = publicKey instanceof Uint8Array ? publicKey : seedKey(this.world, { node: publicKey }, 'RepeaterNode.grant');
    if (key.length !== PUB_KEY_SIZE) throw new RangeError(`RepeaterNode.grant: need a ${PUB_KEY_SIZE}-byte key`);
    const perms = typeof role === 'number' ? role : aclRoleBits(role);
    const c = this.state.acl.putClient(key, 0);
    c.permissions = perms & 0xff;
    c.sharedLogin = false;
    return c;
  }

  /** App data from the prefs (`syncAdvertFields`) before building (fw: simple_repeater-MyMesh.cpp:379-384). */
  override buildAdvert(timestamp?: number | Duration): ReturnType<BaseNode['buildAdvert']> {
    this.syncAdvertFields();
    return super.buildAdvert(timestamp);
  }

  /**
   * Self advert (fw: simple_repeater-MyMesh.cpp:379-384 createSelfAdvert, :1033-1044 sendSelfAdvertisement):
   * app data from the prefs (`nodeName`, location per `advertLocPolicy`, fw: helpers-CommonCLI.cpp:170-181); a flood
   * advert is scoped with the default region's key when one is set (`sendFloodScoped(default_scope, …)`, fw: :1037)
   * and uses `prefs.pathHashMode + 1` byte hashes.
   */
  override advert(opts: AdvertOptions = {}): OnAirEntry | undefined {
    const defaultKey = this.defaultScopeKey();
    if (opts.flood === false || !defaultKey) return super.advert(opts);
    const packet = this.buildAdvert(opts.timestamp)?.packet;
    if (!packet) {
      this.world.warn(this.id, 'advert failed to build');
      return undefined;
    }
    const delayMs = opts.delay !== undefined ? Math.max(0, parseDuration(opts.delay)) : 0;
    return this.captureTx(() => this.sendFloodScoped(defaultKey, packet, delayMs, this.floodPathHashSize()));
  }

  // ---- seeding ---------------------------------------------------------------------------------

  /** Apply `opts.neighbours` (resolve keys with the node's world, `putNeighbour` with `heardAgo` on the RTC). */
  protected seedNeighbours(seeds: readonly NeighbourSeed[]): void {
    for (const seed of seeds) {
      const key = seedKey(this.world, seed, 'RepeaterNode neighbours');
      if (key.length !== PUB_KEY_SIZE) throw new RangeError(`RepeaterNode neighbours: need a ${PUB_KEY_SIZE}-byte key`);
      const heardAt = Math.max(1, Math.floor((this.rtc.nowMs() - parseDuration(seed.heardAgo ?? 0)) / 1000)) >>> 0;
      putNeighbour(this.state, key, seed.advertTimestamp ?? heardAt, seed.snr ?? 0, heardAt);
    }
  }

  /**
   * Apply `opts.regions` / `defaultRegion` / `homeRegion` to `state.regions` (like `region put` + `region allowf`,
   * `region default`, `region home`). A seed's `parent` must name an earlier seed (or "*"); flood is allowed unless
   * `allowFlood: false`.
   */
  protected seedRegions(seeds: readonly RegionSeed[], defaultRegion?: string, homeRegion?: string): void {
    const map = this.state.regions;
    for (const seed of seeds) {
      const s = typeof seed === 'string' ? { name: seed } : seed;
      let parentId = 0;
      if (s.parent !== undefined) {
        const parent = map.findByName(s.parent);
        if (!parent) throw new Error(`RepeaterNode regions: unknown parent region "${s.parent}" of "${s.name}"`);
        parentId = parent.id;
      }
      const r = map.putRegion(s.name, parentId);
      if (!r) throw new Error(`RepeaterNode regions: cannot add region "${s.name}" (invalid name or table full)`);
      r.flags = s.allowFlood === false ? r.flags | REGION_DENY_FLOOD : r.flags & ~REGION_DENY_FLOOD;
    }
    const find = (name: string, what: string): RegionEntry => {
      const r = map.findByName(name);
      if (!r) throw new Error(`RepeaterNode ${what}: unknown region "${name}"`);
      return r;
    };
    if (defaultRegion !== undefined) {
      const def = find(defaultRegion, 'defaultRegion');
      map.setDefaultRegion(def);
      onDefaultRegionChanged(this.state, def); // like `region default` (fw: helpers-CommonCLI.cpp:970-971)
    }
    if (homeRegion !== undefined) map.setHomeRegion(find(homeRegion, 'homeRegion'));
  }

  // ---- firmware plumbing -------------------------------------------------------------------------

  /**
   * `recv_pkt_region` for a packet as the region map stands now (fw: simple_repeater-MyMesh.cpp:556-568). Replies and
   * forwarding use the value saved when the packet was received (`receivedRegion`).
   */
  regionOf(packet: Packet): RegionEntry | undefined {
    const map = this.state.regions;
    if (packet.routeType === ROUTE_TYPE.TRANSPORT_FLOOD) {
      // fw: :557-558; profile `transportCodeZeroWildcard` (fw: helpers-RegionMap.cpp:191, absent in fw-1.17) and
      // `scopeZeroUnscoped` (fw-1.19: helpers-RegionMap.cpp:191 — only when the wildcard allows flood)
      const { profile } = this.state;
      return map.findMatch(
        packet,
        REGION_DENY_FLOOD,
        profile.transportCodeZeroWildcard !== false,
        profile.scopeZeroUnscoped !== false,
      );
    }
    if (packet.routeType === ROUTE_TYPE.FLOOD) {
      return map.wildcard.flags & REGION_DENY_FLOOD ? undefined : map.wildcard; // fw: :559-564
    }
    return undefined; // fw: :565-567
  }

  /**
   * `recv_pkt_region` as saved by `logRx` when `packet` arrived (fw: :556-568); live `regionOf` for any other packet.
   * Public for the request modules (fw-1.19 SUBSCRIBE scope, simple_repeater-MyMesh.cpp:471-475).
   */
  receivedRegion(packet: Packet): RegionEntry | undefined {
    return this.recvPktRegion.has(packet) ? this.recvPktRegion.get(packet) : this.regionOf(packet);
  }

  /**
   * The cached `default_scope` (fw: simple_repeater-MyMesh.h:97): set at boot (fw: :954-972) and by `region default`
   * (`onDefaultRegionChanged`, fw: :1158-1164) only — not live from the region map (see `RepeaterState.defaultScopeKey`).
   */
  private defaultScopeKey(): Uint8Array | undefined {
    return this.state.defaultScopeKey;
  }

  /** `sendFloodScoped` (fw: simple_repeater-MyMesh.cpp:999-1008): TRANSPORT_FLOOD codes {code(key), 0}, or plain. */
  sendFloodScoped(key: Uint8Array | undefined, packet: Packet, delayMs: number, pathHashSize: PathHashSize): void {
    if (!key) {
      this.mesh.sendFlood(packet, { delayMs, pathHashSize }); // fw: :1000-1001
      return;
    }
    const code = calcTransportCode(key, packet.payloadType, packet.payload); // fw: :1004
    this.mesh.sendFlood(packet, { delayMs, pathHashSize, transportCodes: [code, 0] }); // fw: :1005-1006
  }

  /** `sendFloodReply` (fw: simple_repeater-MyMesh.cpp:413-432). */
  private sendFloodReply(packet: Packet, delayMs: number, pathHashSize: PathHashSize, request: InboundPacket): void {
    const map = this.state.regions;
    const region = this.receivedRegion(request.packet); // fw: :414-416 the saved recv_pkt_region
    const isWildcard = region !== undefined && region.id === 0; // fw: :415
    const reqKey = region !== undefined && !isWildcard ? map.transportKeyFor(region) : undefined; // fw: :416-417
    const defaultKey = this.defaultScopeKey();
    switch (chooseReplyScope(reqKey !== undefined, isWildcard, defaultKey !== undefined)) {
      case 'request':
        this.sendFloodScoped(reqKey, packet, delayMs, pathHashSize); // fw: :420-422
        break;
      case 'default':
        this.sendFloodScoped(defaultKey, packet, delayMs, pathHashSize); // fw: :423-427
        break;
      case 'none':
        this.sendFloodScoped(undefined, packet, delayMs, pathHashSize); // fw: :428-430
        break;
    }
  }

  /** Keep `name` / `location` (what BaseNode adverts use) in step with the prefs. */
  private syncAdvertFields(): void {
    const p = this.state.prefs;
    if (this.name !== this.syncedName) p.nodeName = this.name; // `node.name = …` set directly → prefs follow
    this.name = p.nodeName;
    this.syncedName = this.name;
    // fw: helpers-CommonCLI.cpp:170-181 buildAdvertData — ADVERT_LOC_NONE (0) → no location; ADVERT_LOC_SHARE (1) →
    // the SensorManager's `node_lat/lon`, which start at 0,0 (helpers-SensorManager.h:17) and only a LocationProvider
    // moves (the mock has none), encoded with the flag even at 0,0 (helpers-AdvertDataHelpers.h:27-30);
    // ADVERT_LOC_PREFS (2, the default) → the prefs lat/lon. Deviation (prefs only): firmware also encodes a 0,0 prefs
    // location; the mock omits it (unset) so default adverts are unchanged.
    if (p.advertLocPolicy === 0) this.location = undefined;
    else if (p.advertLocPolicy === 1) this.location = { lat: 0, lon: 0 };
    else this.location = p.nodeLat === 0 && p.nodeLon === 0 ? undefined : { lat: p.nodeLat, lon: p.nodeLon };
  }

  private airtimeMs(len: number): number {
    const p = this.state.prefs;
    return estAirtimeMs(len, { sf: p.sf, bwKhz: p.bw, cr: p.cr });
  }

  // ---- node model ------------------------------------------------------------------------------

  protected advertType(): number {
    return ADV_TYPE.REPEATER;
  }

  /** Own floods use `prefs.pathHashMode + 1` byte hashes (fw: simple_repeater-MyMesh.cpp:1037, :1299). */
  protected override floodPathHashSize(): PathHashSize {
    const size = this.state.prefs.pathHashMode + 1;
    return (size >= 1 && size <= 3 ? size : 1) as PathHashSize;
  }

  /** fw: simple_repeater-MyMesh.h:156-158 `getExtraAckTransmitCount` = `multi_acks`. */
  protected override getExtraAckTransmitCount(): number {
    return this.state.prefs.multiAcks;
  }

  /** fw: simple_repeater-MyMesh.cpp:434-458. */
  protected override allowPacketForward(packet: Packet): boolean {
    const prefs = this.state.prefs;
    if (prefs.disableFwd) return false; // fw: :435
    if (!isRouteFlood(packet.routeType)) return true; // fw: :436-457 (the remaining checks are flood-only)
    const scopeZero = this.state.profile.scopeZeroUnscoped !== false; // fw-1.19: helpers-RoutingPolicy.h:20
    if (isFloodHopLimitExceeded(packet, prefs.floodMax, prefs.floodMaxUnscoped, prefs.floodMaxAdvert, scopeZero)) {
      return false; // fw: :436-439
    }
    if (this.receivedRegion(packet) === undefined) return false; // fw: :440-443 unknown transport code / wildcard denied
    if (prefs.loopDetect !== 0) {
      const maximums = LOOP_DETECT_MAXIMUMS[prefs.loopDetect] ?? (LOOP_DETECT_MAXIMUMS[3] as readonly number[]); // fw: :445-452
      if (isLooped(packet, this.publicKey, maximums)) return false; // fw: :453-456
    }
    return true; // fw: :458
  }

  /**
   * Save `recv_pkt_region`; remember heard packet hashes (bounded) so `onTransmitted` can tell relays from own
   * sends; Dispatcher `rx_air_time += getEstAirtimeFor(len)` (fw: Dispatcher.cpp:205-209) for GET_STATUS.
   */
  protected override logRx(inbound: InboundPacket): void {
    // MyMesh::onRecvPacket runs right after Dispatcher logRx for every parsed copy (fw: Dispatcher.cpp:238-262,
    // simple_repeater-MyMesh.cpp:556-568): save recv_pkt_region before any handler runs.
    this.recvPktRegion.set(inbound.packet, this.regionOf(inbound.packet));
    const h = toHex(calculatePacketHash(inbound.packet));
    this.heard.delete(h);
    this.heard.add(h);
    if (this.heard.size > HEARD_MEMORY) this.heard.delete(this.heard.values().next().value as string);
    this.state.rxAirMs += this.airtimeMs(inbound.raw.length);
  }

  /** Dispatcher `total_air_time` (fw: Dispatcher.cpp:86-89), estimated from the packet length. */
  protected override logTx(_packet: Packet, raw: Uint8Array): void {
    this.state.txAirMs += this.airtimeMs(raw.length);
  }

  protected override onTransmitted(entry: OnAirEntry): void {
    super.onTransmitted(entry);
    // TRACE hashes include path_len (fw: Packet.cpp:46), which each hop changes; a repeater never originates
    // TRACE, so every TRACE it sends is a relay.
    if (entry.packet.payloadType === PAYLOAD_TYPE.TRACE || this.heard.has(entry.hash)) this.emit('relay', entry);
  }

  /** Neighbour table for zero-hop repeater adverts (fw: simple_repeater-MyMesh.cpp:650-661). */
  protected override onAdvertRecv(inbound: InboundPacket, advert: AdvertRecv): void {
    onNeighbourAdvert(this.context, inbound, advert);
  }

  /** ACL clients whose key[0] == hash (fw: simple_repeater-MyMesh.cpp:623-631; no MAX_SEARCH_RESULTS cap). */
  protected override searchPeersByHash(hash: number): readonly PeerMatch<ClientInfo>[] {
    return this.state.acl.clients
      .filter((c) => c.publicKey[0] === hash)
      .map((c) => ({ publicKey: c.publicKey, secret: c.sharedSecret, ref: c }));
  }

  /** fw: simple_repeater-MyMesh.cpp:571-621. */
  protected override onAnonDataRecv(
    inbound: InboundPacket,
    secret: Uint8Array,
    senderPublicKey: Uint8Array,
    data: Uint8Array,
  ): void {
    onAnonData(this.context, inbound, secret, senderPublicKey, data);
  }

  /** fw: simple_repeater-MyMesh.cpp:663-764 — REQ → `onRequest`, TXT_MSG → `onTextMessage`; RESPONSE ignored. */
  protected override onPeerDataRecv(
    inbound: InboundPacket,
    payloadType: number,
    peer: PeerMatch<ClientInfo>,
    data: Uint8Array,
  ): void {
    const client = peer.ref;
    if (!this.state.acl.clients.includes(client)) return; // fw: :665-669 invalid peer idx
    if (payloadType === PAYLOAD_TYPE.REQ)
      onRequest(this.context, inbound, client, peer.secret, data); // fw: :672
    else if (payloadType === PAYLOAD_TYPE.TXT_MSG) onTextMessage(this.context, inbound, client, peer.secret, data); // fw: :702
  }

  /** fw: simple_repeater-MyMesh.cpp:766-784 — store the out-path; never a reciprocal path. */
  protected override onPeerPathRecv(_inbound: InboundPacket, peer: PeerMatch<ClientInfo>, path: PathRecv): boolean {
    const client = peer.ref;
    if (this.state.acl.clients.includes(client)) {
      client.outPathLen = path.pathLen; // fw: :776 copyPath
      client.outPath = path.path.slice();
      client.lastActivity = this.rtc.now(); // fw: :777
    }
    return false; // fw: :782-783 NOTE: no reciprocal path send!!
  }

  /** fw: simple_repeater-MyMesh.cpp:789-844 node discovery. */
  protected override onControlDataRecv(inbound: InboundPacket): void {
    onControlData(this.context, inbound);
  }
}
