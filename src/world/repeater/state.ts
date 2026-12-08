/**
 * Repeater state construction and reboot (docs/M3-CONTRACTS.md §2.2).
 *
 * IMPLEMENTED by the architect (pure data + firmware defaults); owner after hand-off: repeater-core, who may add
 * helpers but must not change these semantics.
 */
import type { RepeaterProfile } from '../../profiles/types.js';
import type { LppReading } from '../lpp.js';
import { ReplyEchoGuard } from '../replyEchoGuard.js';
import { type SensorSettings, sensorSettingsFromRecord } from '../sensorSettings.js';
import { ClientAcl } from './acl.js';
import { RegionMap } from './regions.js';
import type {
  NeighbourInfo,
  RegionEntry,
  RepeaterIdentityOptions,
  RepeaterPrefs,
  RepeaterState,
  ResolvedRepeaterProfile,
} from './types.js';

/**
 * `RateLimiter(maximum, secs)` (upstream examples/simple_repeater/RateLimiter.h:5-21 @ repeater-v1.18.0; not
 * in the fetched set): at most `maximum` allows per window of `secs` RTC seconds; the window restarts on the first call after
 * it expired.
 */
export class RateLimiter {
  private startTimestamp = 0;
  private count = 0;

  constructor(
    readonly maximum: number,
    readonly secs: number,
  ) {}

  /** `allow(now)` with `now` = RTC unix seconds. */
  allow(nowSecs: number): boolean {
    if (nowSecs < this.startTimestamp + this.secs) {
      this.count++;
      if (this.count > this.maximum) return false; // deny
    } else {
      this.startTimestamp = nowSecs; // time window expired
      this.count = 1;
    }
    return true;
  }

  /** RAM state: a reboot forgets the window. */
  reset(): void {
    this.startTimestamp = 0;
    this.count = 0;
  }
}

/** Default battery reading (matches the radio's GET_BATT_AND_STORAGE default). */
export const DEFAULT_REPEATER_BATT_MV = 4100;
/** Default GET_STATUS noise floor (no RF in the mock). */
export const DEFAULT_REPEATER_NOISE_FLOOR = -120;

/**
 * Firmware NodePrefs defaults for a fresh repeater (fw: simple_repeater-MyMesh.cpp:891-937, NodePrefs field
 * initialisers fw: helpers-CommonCLI.h:24-75, :228-235). `nodeName` replaces ADVERT_NAME ("repeater") with the
 * node's name; `loopDetect` follows the profile (fw: :911; repeater-v1.17.1 leaves it 0).
 */
export function defaultRepeaterPrefs(nodeName: string, profile: RepeaterProfile): RepeaterPrefs {
  return {
    nodeName,
    nodeLat: 0,
    nodeLon: 0,
    password: 'password', // fw: :32-34, :898 ADMIN_PASSWORD
    guestPassword: '', // fw: helpers-CommonCLI.h:231
    roPassword: '', // fw-1.19: helpers-CommonCLI.h:271
    ownerInfo: '', // fw: helpers-CommonCLI.h:233
    freq: 915, // fw: :6-8, :899
    bw: 250, // fw: :9-11
    sf: 10, // fw: :12-14
    cr: 5, // fw: :15-17
    txPowerDbm: 20, // fw: :18-20, :903
    airtimeFactor: 1.0, // fw: :891
    rxDelayBase: 0, // fw: :892
    txDelayFactor: 0.5, // fw: :893
    directTxDelayFactor: 0.3, // fw: :894
    disableFwd: false,
    advertInterval: 1, // fw: :904
    floodAdvertInterval: 47, // fw: :905
    floodMax: 64, // fw: :906
    floodMaxUnscoped: 64, // fw: :907
    floodMaxAdvert: 8, // fw: :908
    interferenceThreshold: 0, // fw: :909
    agcResetInterval: 0,
    multiAcks: 0,
    allowReadOnly: false,
    pathHashMode: 0,
    loopDetect: profile.loopDetectDefault, // fw: :911
    cadEnabled: false, // fw: :910
    rxBoostedGain: true, // fw: :933
    radioFemRxgain: 1, // fw: :936
    radioFemTxgain: 0, // fw: :937
    advertLocPolicy: 2, // fw: :925 ADVERT_LOC_PREFS
    gpsEnabled: false, // fw: :923
    gpsInterval: 0, // fw: :924
    powersavingEnabled: false,
    adcMultiplier: 0, // fw: :927
    discoveryModTimestamp: 0,
  };
}

/** Apply per-node overrides to the profile's repeater section. */
export function resolveRepeaterProfile(base: RepeaterProfile, opts: RepeaterIdentityOptions = {}): ResolvedRepeaterProfile {
  return {
    ...base,
    ...(opts.fwVersion !== undefined ? { fwVersion: opts.fwVersion } : {}),
    ...(opts.buildDate !== undefined ? { buildDate: opts.buildDate } : {}),
    ...(opts.fwLevel !== undefined ? { fwLevel: opts.fwLevel } : {}),
    ...(opts.loginResponse !== undefined ? { loginResponse: opts.loginResponse } : {}),
    ...(opts.maxClients !== undefined ? { maxClients: opts.maxClients } : {}),
    ...(opts.maxNeighbours !== undefined ? { maxNeighbours: opts.maxNeighbours } : {}),
    ...(opts.manufacturer !== undefined ? { manufacturer: opts.manufacturer } : {}),
  };
}

/** A zeroed NeighbourInfo slot (fw: simple_repeater-MyMesh.cpp:887 memset). */
export function emptyNeighbour(): NeighbourInfo {
  return { publicKey: new Uint8Array(32), advertTimestamp: 0, heardAt: 0, snrX4: 0 };
}

export interface RepeaterStateInit {
  /** Node name → `prefs.nodeName` default. */
  name: string;
  profile: ResolvedRepeaterProfile;
  /** Overrides applied over `defaultRepeaterPrefs`. */
  prefs?: Partial<RepeaterPrefs>;
  /** ECDH with this node's identity (ACL secrets). */
  secretFor: (publicKey: Uint8Array) => Uint8Array;
  /** World-clock ms of creation (= first boot). */
  nowMs: number;
  /** The node's RTC (unix seconds) at creation: the boot telemetry read (`lastReadTime`). Default 0. */
  rtcSecs?: number;
  battMv?: number;
  mcuTemperature?: number;
  noiseFloor?: number;
  telemetry?: readonly LppReading[];
  sensors?: SensorSettings;
  /** Shorthand for `sensors: sensorSettingsFromRecord(sensorSettings)`; ignored when `sensors` is given. */
  sensorSettings?: Readonly<Record<string, string>>;
}

/**
 * A fresh repeater: firmware default prefs + overrides, empty ACL (capacity `profile.maxClients`), an empty
 * MAX_NEIGHBOURS table, a RegionMap with only the wildcard, limiters `anon(4, 180)` and `discover(4, 120)`
 * (fw: simple_repeater-MyMesh.cpp:868-869). ACL / neighbour / region seeds are applied by the node (they need node
 * resolution and RTC), not here.
 */
export function createRepeaterState(init: RepeaterStateInit): RepeaterState {
  return {
    profile: init.profile,
    prefs: { ...defaultRepeaterPrefs(init.name, init.profile), ...init.prefs },
    acl: new ClientAcl(init.profile.maxClients, init.secretFor, {
      sharedLogins: init.profile.readOnlyPassword !== false,
      keepAdmins: init.profile.aclKeepsAdmins !== false,
    }),
    neighbours: Array.from({ length: init.profile.maxNeighbours }, emptyNeighbour),
    regions: new RegionMap(),
    battMv: init.battMv ?? DEFAULT_REPEATER_BATT_MV,
    mcuTemperature: init.mcuTemperature,
    noiseFloor: init.noiseFloor ?? DEFAULT_REPEATER_NOISE_FLOOR,
    errFlags: 0,
    bootedAt: init.nowMs,
    txAirMs: 0,
    rxAirMs: 0,
    anonLimiter: new RateLimiter(4, 180), // fw: simple_repeater-MyMesh.cpp:869
    discoverLimiter: new RateLimiter(4, 120), // fw: simple_repeater-MyMesh.cpp:868
    pendingDiscover: { tag: 0, until: 0 },
    telemetry: [...(init.telemetry ?? [])],
    sensors: init.sensors ?? sensorSettingsFromRecord(init.sensorSettings),
    regionLoad: undefined,
    defaultScopeKey: undefined, // fw: simple_repeater-MyMesh.cpp:942 memset(default_scope.key, 0, …)
    replyEcho: new ReplyEchoGuard(),
    lastReadTime: init.rtcSecs ?? 0, // fw-1.19: simple_repeater-MyMesh.cpp:1016 = 0, first loop() reads at boot (:1459, :1498)
  };
}

/**
 * `MyMesh::onDefaultRegionChanged(r)` (fw: simple_repeater-MyMesh.cpp:1158-1164): null → zero the cached
 * `default_scope`; otherwise `getTransportKeysFor(*r, &default_scope, 1)`, which writes nothing for a private ('$')
 * region without stored keys (fw: helpers-RegionMap.cpp:173-188; the key store is not modelled) — the old key stays.
 * Only `region default` calls this (fw: helpers-CommonCLI.cpp:957-976); `region remove` / a `region load` commit do not.
 */
export function onDefaultRegionChanged(
  state: Pick<RepeaterState, 'regions' | 'defaultScopeKey'>,
  r: RegionEntry | undefined,
): void {
  if (!r) {
    state.defaultScopeKey = undefined; // fw: :1162
    return;
  }
  const key = state.regions.transportKeyFor(r); // fw: :1160
  if (key) state.defaultScopeKey = key;
}

/**
 * Boot's "establish default-scope" (fw: simple_repeater-MyMesh.cpp:942 zeroes it in the constructor, :954-972 derives
 * it from the loaded default region). DEFAULT_FLOOD_SCOPE_NAME (a build flag, fw: :961-970) is not modelled.
 */
export function establishDefaultScope(state: RepeaterState): void {
  state.defaultScopeKey = undefined; // fw: :942
  const r = state.regions.getDefaultRegion(); // fw: :956
  if (r) onDefaultRegionChanged(state, r); // fw: :957-958 getTransportKeysFor(*r, &default_scope, 1)
}

/**
 * What a reboot loses (RAM) vs keeps (flash): prefs, regions and persisted ACL entries stay; guests, transient
 * client fields, neighbours, limiter windows, pending discover, region-load mode, error flags and air-time counters
 * reset; `bootedAt` = `nowMs`; the cached default scope is re-derived from the default region (`begin`,
 * fw: simple_repeater-MyMesh.cpp:954-972). The router's dedup table and stats are reset by the node (`mesh.reset()`).
 */
export function rebootRepeaterState(state: RepeaterState, nowMs: number): void {
  state.acl.reload();
  state.replyEcho.reset();
  state.neighbours = state.neighbours.map(emptyNeighbour);
  state.anonLimiter.reset();
  state.discoverLimiter.reset();
  state.pendingDiscover = { tag: 0, until: 0 };
  state.regionLoad = undefined;
  state.errFlags = 0;
  state.txAirMs = 0;
  state.rxAirMs = 0;
  state.bootedAt = nowMs;
  establishDefaultScope(state);
}
