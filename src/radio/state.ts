/**
 * RadioState: the companion firmware's RAM/flash state, as plain data plus the few table operations whose
 * exact firmware semantics several handlers/receivers share (docs/M2-CONTRACTS.md §3.1).
 *
 * Owned by the radio-core implementer. The constructor and table helpers are implemented by the architect so
 * handler/receiver tests can build a real state without a World; radio-core may extend (add fields/methods)
 * but must not change these signatures or semantics.
 */
import { COMPANION_DEFAULTS, COMPANION_LIMITS, RESP } from '../constants/companion.js';
import { OUT_PATH_UNKNOWN, PUB_KEY_SIZE } from '../constants/packet.js';
import type { ResolvedChannel } from '../mesh/types.js';
import { bytesEqual, hasPrefix } from '../util/bytes.js';
import { type SensorSettings, sensorSettingsFromRecord } from '../world/sensorSettings.js';
import type { MockGps } from './gps.js';
import type {
  AdvertPathEntry,
  BatteryInfo,
  ChannelEntry,
  ContactEntry,
  ExpectedAck,
  PendingRequests,
  RadioBoardOptions,
  RadioLimits,
  RadioPrefs,
  RadioProfile,
} from './types.js';

/**
 * One `BaseChatMesh::connections[]` slot (fw: helpers-BaseChatMesh.h:75, ConnectionInfo): a server (room / repeater)
 * the radio is logged in to. Free slot = `keepAliveMs === 0`. Filled by the M3 login flow; read by HAS_CONNECTION.
 */
export interface ServerConnection {
  publicKey: Uint8Array;
  keepAliveMs: number;
  /** `futureMillis(interval)` — world clock ms. */
  nextPing: number;
  expectedAck: number;
  /** Our RTC, unix seconds. */
  lastActivity: number;
}

function emptyConnection(): ServerConnection {
  return { publicKey: new Uint8Array(PUB_KEY_SIZE), keepAliveMs: 0, nextPing: 0, expectedAck: 0, lastActivity: 0 };
}

export interface RadioStateInit {
  profile: RadioProfile;
  /** Fully resolved prefs (see `defaultRadioPrefs`). */
  prefs: RadioPrefs;
  limits?: Partial<RadioLimits>;
  battery?: Partial<BatteryInfo>;
  /** Initial channel table from index 0. */
  channels?: readonly ResolvedChannel[];
  /** SensorManager settings (GET/SET_CUSTOM_VAR); see `RadioOptions.sensors`. Default none. */
  sensors?: SensorSettings;
  /** Shorthand for `sensors: sensorSettingsFromRecord(customVars)`; ignored when `sensors` is given. */
  customVars?: Readonly<Record<string, string>>;
  /** Board build options; see `RadioOptions.board`. Default no buzzer, no adjustable ADC. */
  board?: RadioBoardOptions;
  /** The board's GPS (LocationProvider); see `RadioOptions.gps`. Default none. */
  gps?: MockGps;
}

/** The resolved board options (`radio.board`): mutable mid-test. */
export interface RadioBoard {
  /** PIN_BUZZER build (`get/set buzzer`). */
  buzzer: boolean;
  /** Default battery ADC multiplier of an adjustable board; undefined = not adjustable. */
  adcMultiplier: number | undefined;
}

/** Resolve and check `RadioOptions.board`. */
export function resolveRadioBoard(opts: RadioBoardOptions = {}): RadioBoard {
  const m = opts.adcMultiplier;
  if (m !== undefined && !(Number.isFinite(m) && m > 0))
    throw new RangeError(`board.adcMultiplier must be a finite number > 0, got ${m}`);
  return { buzzer: opts.buzzer ?? false, adcMultiplier: m };
}

/**
 * Firmware defaults (fw: companion_radio-MyMesh.cpp:913-935 ctor, :959-966 name, NodePrefs field initialisers).
 * `nodeName` default is the uppercase hex of the first 4 public-key bytes (fw: :962-965, Utils.cpp:177).
 */
export function defaultRadioPrefs(publicKey: Uint8Array): RadioPrefs {
  let name = '';
  for (let i = 0; i < 4; i++) name += (publicKey[i] ?? 0).toString(16).padStart(2, '0').toUpperCase();
  return {
    nodeName: name,
    nodeLat: 0,
    nodeLon: 0,
    freqMhz: COMPANION_DEFAULTS.LORA_FREQ_MHZ,
    bwKhz: COMPANION_DEFAULTS.LORA_BW_KHZ,
    sf: COMPANION_DEFAULTS.LORA_SF,
    cr: COMPANION_DEFAULTS.LORA_CR,
    txPowerDbm: COMPANION_DEFAULTS.LORA_TX_POWER_DBM,
    airtimeFactor: COMPANION_DEFAULTS.AIRTIME_FACTOR,
    rxDelayBase: 0,
    txDelayFactor: COMPANION_DEFAULTS.TX_DELAY_FACTOR,
    directTxDelayFactor: COMPANION_DEFAULTS.DIRECT_TX_DELAY_FACTOR,
    multiAcks: 0,
    manualAddContacts: 0,
    telemetryModes: { base: 0, loc: 0, env: 0 },
    advertLocPolicy: 0,
    blePin: 0,
    autoaddConfig: 0,
    autoaddMaxHops: 0,
    clientRepeat: false,
    pathHashMode: 0,
  };
}

/** Arduino `constrain(amt, low, high)`: `amt < low ? low : amt > high ? high : amt`. */
function constrain(amt: number, low: number, high: number): number {
  return amt < low ? low : amt > high ? high : amt;
}

/**
 * The boot-time "sanitise bad pref values" pass of `MyMesh::begin()` (fw: companion_radio-MyMesh.cpp:984-995), run
 * on the prefs loaded from flash at every boot. Some SET_* paths store values outside these ranges
 * (SET_TUNING_PARAMS takes any u32, SET_RADIO_PARAMS / `set radio` accept a bandwidth from 7.0 kHz, the CLI's
 * `set tx` takes any int8): the device keeps and reports them until the next boot, then they are clamped.
 * Float bounds are float32 like the `NodePrefs` fields. `gps_enabled` / `gps_interval` (fw: :994-995) are not modelled.
 *
 * fw-1.17 (upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:940-949) has no tx / direct-tx delay
 * factor constrain; both are clamped here regardless — on fw-1.17 they cannot be read back (RUN_CLI_COMMAND and the
 * remote CLI are fw-1.18 only) and the mock's tx delays are 0, so the difference is not observable.
 */
export function sanitisePrefs(prefs: RadioPrefs, maxTxPowerDbm: number): void {
  prefs.rxDelayBase = constrain(prefs.rxDelayBase, 0, 20); // fw: :985
  prefs.txDelayFactor = constrain(prefs.txDelayFactor, 0, 2); // fw: :986
  prefs.directTxDelayFactor = constrain(prefs.directTxDelayFactor, 0, 2); // fw: :987
  prefs.airtimeFactor = constrain(prefs.airtimeFactor, 0, 9); // fw: :988
  prefs.freqMhz = constrain(prefs.freqMhz, 150, 2500); // fw: :989
  prefs.bwKhz = constrain(prefs.bwKhz, Math.fround(7.8), 500); // fw: :990 (7.8f)
  prefs.sf = constrain(prefs.sf, 5, 12); // fw: :991
  prefs.cr = constrain(prefs.cr, 5, 8); // fw: :992
  prefs.txPowerDbm = constrain(prefs.txPowerDbm, COMPANION_LIMITS.TX_POWER_MIN_DBM, maxTxPowerDbm); // fw: :993 MAX_LORA_TX_POWER
}

/** A 32-byte secret buffer as firmware stores channel secrets (fw: Mesh.h:7-11). */
function secret32(secret: Uint8Array): Uint8Array {
  const out = new Uint8Array(PUB_KEY_SIZE);
  out.set(secret.subarray(0, PUB_KEY_SIZE));
  return out;
}

function emptyChannel(index: number): ChannelEntry {
  return { index, name: '', secret: new Uint8Array(PUB_KEY_SIZE), hash: 0 };
}

export class RadioState {
  readonly profile: RadioProfile;
  readonly limits: RadioLimits;
  prefs: RadioPrefs;
  battery: BatteryInfo;

  /**
   * Real contacts: firmware `contacts[MAX_ANON_CONTACTS..num_contacts)`, table order. Together with `anonContacts` this
   * is the firmware table `[...anonContacts, ...contacts]` (see `contactTable`).
   */
  contacts: ContactEntry[] = [];
  /**
   * The reserved `contacts[0..MAX_ANON_CONTACTS)` slots (fw: helpers-BaseChatMesh.h:41, :97-100). `resetContacts()`
   * memsets all 8 and counts them in `num_contacts`, so they always exist: a free slot is an all-zero record of type
   * ADV_TYPE.NONE (`emptyContactSlot`) that key lookups and `searchPeersByHash` match like any other. Normally exactly
   * MAX_ANON_CONTACTS long; `removeContact` shifting the table can shorten it or pull a real contact in (see there).
   */
  anonContacts: ContactEntry[] = RadioState.emptyAnonSlots();
  /** Fixed-size channel table; empty slot = name ''. */
  channels: ChannelEntry[];
  /** Encoded frames waiting for SYNC_NEXT_MESSAGE (fw: companion_radio-MyMesh.h:271-272). */
  offlineQueue: Uint8Array[] = [];
  /** Circular EXPECTED_ACK_TABLE_SIZE table (fw: companion_radio-MyMesh.h:278-284). */
  expectedAcks: ExpectedAck[];
  nextAckIdx = 0;
  /** ADVERT_PATH_TABLE_SIZE table (fw: companion_radio-MyMesh.h:287-288). */
  advertPaths: AdvertPathEntry[];
  pending: PendingRequests = { login: 0, status: 0, telemetry: 0, discovery: 0, req: 0 };

  /** DEVICE_QUERY app_target_ver; 0 at boot (fw: companion_radio-MyMesh.cpp:907). */
  appTargetVer = 0;
  /** SET_FLOOD_SCOPE_KEY op 0 (fw: companion_radio-MyMesh.cpp:1978-1988); null = none. */
  sendScope: Uint8Array | null = null;
  /** SET_FLOOD_SCOPE_KEY op 1 (fw: companion_radio-MyMesh.cpp:1986). */
  sendUnscoped = false;
  /** The board's SensorManager settings (GET/SET_CUSTOM_VAR); `radio.sensors`. */
  sensors: SensorSettings;
  /** Board build options (`radio.board`). */
  board: RadioBoard;
  /** The board's GPS (`radio.gps`); undefined = none. */
  gps: MockGps | undefined;
  /** SIGN_START/DATA/FINISH buffer (fw: companion_radio-MyMesh.cpp:1781-1812); null = no session. */
  signData: Uint8Array | null = null;
  /** STATS core err_flags. */
  errFlags = 0;
  /** `connections[MAX_CONNECTIONS]` (fw: helpers-BaseChatMesh.h:44, :75). Fixed size; see `ServerConnection`. */
  connections: ServerConnection[];
  /**
   * STATS radio `noise_floor` (dBm). Firmware reports the RadioLib wrapper's calibrated value (upstream
   * src/helpers/radiolib/RadioLibWrappers.h:61 @ companion-v1.18.0); the mock has no RF, so it is a settable constant.
   */
  noiseFloor = -120;
  /** Dispatcher `total_air_time` (ms): estimated airtime of every transmitted packet (fw: Dispatcher.h:183). */
  txAirMs = 0;
  /** Dispatcher `rx_air_time` (ms): estimated airtime of every parsed received packet (fw: Dispatcher.h:184). */
  rxAirMs = 0;
  /** World-clock ms at the last (re)boot; STATS core uptime = `(now - bootedAt) / 1000` (fw: companion_radio-MyMesh.cpp:1920). */
  bootedAt = 0;

  constructor(init: RadioStateInit) {
    this.profile = init.profile;
    this.limits = {
      maxContacts: init.limits?.maxContacts ?? init.profile.maxContacts,
      maxGroupChannels: init.limits?.maxGroupChannels ?? init.profile.maxGroupChannels,
      offlineQueueSize: init.limits?.offlineQueueSize ?? init.profile.offlineQueueSize,
    };
    this.prefs = init.prefs;
    this.battery = { mv: 4100, storageUsedKb: 0, storageTotalKb: 1024, ...init.battery };
    this.channels = Array.from({ length: this.limits.maxGroupChannels }, (_, i) => emptyChannel(i));
    for (const [i, ch] of (init.channels ?? []).entries()) this.setChannel(i, ch);
    this.sensors = init.sensors ?? sensorSettingsFromRecord(init.customVars);
    this.board = resolveRadioBoard(init.board);
    this.gps = init.gps;
    this.expectedAcks = Array.from({ length: COMPANION_LIMITS.EXPECTED_ACK_TABLE_SIZE }, () => ({
      ack: 0,
      msgSent: 0,
      contact: undefined,
    }));
    this.advertPaths = RadioState.emptyAdvertPaths();
    this.connections = Array.from({ length: COMPANION_LIMITS.MAX_CONNECTIONS }, emptyConnection);
  }

  private static emptyAdvertPaths(): AdvertPathEntry[] {
    return Array.from({ length: COMPANION_LIMITS.ADVERT_PATH_TABLE_SIZE }, () => ({
      pubkeyPrefix: new Uint8Array(COMPANION_LIMITS.ADVERT_PATH_PREFIX_SIZE),
      name: '',
      recvTimestamp: 0,
      pathLen: 0,
      path: new Uint8Array(0),
    }));
  }

  /**
   * `bootstrapRTCfromContacts()` value (fw: helpers-BaseChatMesh.cpp:60-70): the largest `lastmod` of the contacts
   * loaded at boot plus 1, or undefined when every `lastmod` is 0 (the RTC is left alone). Called after
   * `resetVolatile`, so only the persisted contacts count (the anon slots are zeroed, fw: helpers-BaseChatMesh.h:97-100).
   */
  bootstrapRtcSecs(): number | undefined {
    let latest = 0;
    for (const c of this.contacts) if (c.lastmod > latest) latest = c.lastmod;
    return latest !== 0 ? (latest + 1) >>> 0 : undefined;
  }

  /**
   * Reboot: drop everything the firmware keeps only in RAM (fw: companion_radio-MyMesh.cpp:897-912 ctor —
   * offline queue, app_target_ver, pending requests, ACK table, sign buffer, advert paths, send scope;
   * helpers-BaseChatMesh connections; Dispatcher air-time counters). Contacts, channels, prefs and custom vars
   * persist (flash); the reserved anon slots are memset again (`resetContacts`). `now` = world-clock ms of the boot.
   */
  resetVolatile(now: number): void {
    this.offlineQueue = [];
    this.appTargetVer = 0;
    this.pending = { login: 0, status: 0, telemetry: 0, discovery: 0, req: 0 };
    for (const e of this.expectedAcks) {
      e.ack = 0;
      e.msgSent = 0;
      e.contact = undefined;
    }
    this.nextAckIdx = 0;
    this.signData = null;
    this.advertPaths = RadioState.emptyAdvertPaths();
    this.sendScope = null;
    this.sendUnscoped = false;
    this.connections = this.connections.map(emptyConnection);
    this.resetContacts();
    this.errFlags = 0;
    this.txAirMs = 0;
    this.rxAirMs = 0;
    this.bootedAt = now;
  }

  // ---- server connections (fw: helpers-BaseChatMesh.cpp:717-757) --------------------------------

  /** `startConnection` (fw: helpers-BaseChatMesh.cpp:717-736): reuse the slot of the same server, else the LAST free slot. */
  startConnection(publicKey: Uint8Array, keepAliveSecs: number, nowMs: number, rtcSecs: number): boolean {
    let use = -1;
    for (let i = 0; i < this.connections.length; i++) {
      const c = this.connections[i] as ServerConnection;
      if (c.keepAliveMs === 0) {
        use = i;
      } else if (bytesEqual(c.publicKey, publicKey)) {
        use = i;
        break;
      }
    }
    if (use < 0) return false;
    const interval = keepAliveSecs * 1000;
    this.connections[use] = {
      publicKey: publicKey.slice(0, PUB_KEY_SIZE),
      keepAliveMs: interval,
      nextPing: nowMs + interval,
      expectedAck: 0,
      lastActivity: rtcSecs,
    };
    return true;
  }

  /** `stopConnection` (fw: helpers-BaseChatMesh.cpp:738-748): free the first slot whose server matches. */
  stopConnection(publicKey: Uint8Array): void {
    const i = this.connections.findIndex((c) => bytesEqual(c.publicKey, publicKey.subarray(0, PUB_KEY_SIZE)));
    if (i >= 0) {
      const c = this.connections[i] as ServerConnection;
      this.connections[i] = { ...emptyConnection(), publicKey: c.publicKey };
    }
  }

  /** `hasConnectionTo` (fw: helpers-BaseChatMesh.cpp:750-755): an active slot whose 32-byte key matches. */
  hasConnectionTo(publicKey: Uint8Array): boolean {
    const key = publicKey.subarray(0, PUB_KEY_SIZE);
    return this.connections.some((c) => c.keepAliveMs > 0 && bytesEqual(c.publicKey, key));
  }

  // ---- pending requests (M3, architect-implemented) --------------------------------------------

  /** `clearPendingReqs()` (fw: companion_radio-MyMesh.h:192-194): every remote send forgets the previous request. */
  clearPendingReqs(): void {
    this.pending = { login: 0, status: 0, telemetry: 0, discovery: 0, req: 0 };
  }

  /**
   * `addContact(anon)` for a transient ANON_REQ recipient (fw: companion_radio-MyMesh.cpp:1603-1611,
   * helpers-BaseChatMesh.cpp:882-890): the record gets `type` ADV_TYPE.NONE, `outPathLen` 0 (zero-hop direct) and
   * `lastmod` = `rtcSecs`, stored by `allocateTransientSlot`. Returns the stored record, or undefined when no anon slot
   * is of type NONE (the companion then answers ERR TABLE_FULL, fw: companion_radio-MyMesh.cpp:1626-1627).
   */
  allocateAnonContact(publicKey: Uint8Array, rtcSecs: number): ContactEntry | undefined {
    const entry = RadioState.newContact(publicKey.slice(0, PUB_KEY_SIZE), { type: 0, outPathLen: 0, lastmod: rtcSecs });
    return this.allocateTransientSlot(entry);
  }

  /**
   * `allocateContactSlot(true)` + store (fw: helpers-BaseChatMesh.cpp:75-86): the anon slot of type ADV_TYPE.NONE with
   * the smallest `lastmod` (strict `<`, so the first wins on ties; a free all-zero slot has lastmod 0) is overwritten in
   * place with `entry`; no CONTACT_DELETED (fw: :84). Slots of any other type are never taken: when every anon slot
   * has been retyped (e.g. by ADD_UPDATE_CONTACT), returns undefined (fw: :105).
   */
  allocateTransientSlot(entry: ContactEntry): ContactEntry | undefined {
    let oldestIdx = -1;
    let oldest = 0xffffffff;
    for (const [i, c] of this.anonContacts.entries()) {
      if (c.type === 0 && c.lastmod < oldest) {
        oldest = c.lastmod;
        oldestIdx = i;
      }
    }
    if (oldestIdx < 0) return undefined;
    this.anonContacts[oldestIdx] = entry;
    return entry;
  }

  /**
   * `allocateContactSlot(false)` append (fw: helpers-BaseChatMesh.cpp:88-89 `&contacts[num_contacts++]`). The caller
   * checks `contactsFull` first. Normally this is `contacts.push`; only after `removeContact` shifted the table below
   * MAX_ANON_CONTACTS does the new record land in a reserved slot (hidden from GET_CONTACTS, like firmware).
   */
  appendContact(entry: ContactEntry): ContactEntry {
    if (this.anonContacts.length < COMPANION_LIMITS.MAX_ANON_CONTACTS) this.anonContacts.push(entry);
    else this.contacts.push(entry);
    return entry;
  }

  /**
   * `resetContacts()` + `loadContacts()` (fw: helpers-BaseChatMesh.h:97-100; companion_radio-MyMesh.cpp:999-1000 boot,
   * :1548-1549 IMPORT_PRIVATE_KEY): the 8 reserved slots are memset again. Saved contacts are every table entry whose
   * type is not NONE (save_filter, fw: companion_radio-MyMesh.cpp:2065-2067), so a real contact that a table shift had
   * moved into a reserved slot is reloaded at the end of `contacts` (loadContacts → addContact appends).
   */
  resetContacts(): void {
    const carried = this.anonContacts.filter((c) => c.type !== 0);
    this.anonContacts = RadioState.emptyAnonSlots();
    if (carried.length > 0) this.contacts = [...carried, ...this.contacts];
  }

  // ---- contacts --------------------------------------------------------------------------------

  /**
   * Firmware `contacts[0..num_contacts)`: the reserved anon slots, then the real contacts. Every BaseChatMesh scan
   * (`lookupContactByPubKey`, `searchPeersByHash`, the advert lookup) walks this whole table. A fresh array.
   */
  get contactTable(): ContactEntry[] {
    return [...this.anonContacts, ...this.contacts];
  }

  /** `getNumContacts()` = `num_contacts - MAX_ANON_CONTACTS` (fw: helpers-BaseChatMesh.h:177); negative after a shift. */
  get numContacts(): number {
    return this.anonContacts.length + this.contacts.length - COMPANION_LIMITS.MAX_ANON_CONTACTS;
  }

  /**
   * `lookupContactByPubKey(key, prefixLen)` restricted to the real contacts (fw: helpers-BaseChatMesh.cpp:874-880 scans
   * the reserved slots too: use `lookupContact` in src/radio/receive/shared.ts for firmware lookups).
   */
  findContact(key: Uint8Array, prefixLen: number = PUB_KEY_SIZE): ContactEntry | undefined {
    const prefix = key.subarray(0, prefixLen);
    return this.contacts.find((c) => hasPrefix(c.publicKey, prefix));
  }

  /**
   * `removeContact` (fw: helpers-BaseChatMesh.cpp:892-906): the first table entry with the same 32-byte key is removed
   * and every later entry shifts down one. Removing a reserved slot therefore pulls the first real contact into slot 7,
   * where the ContactsIterator (fw: :975-976) no longer reports it. Returns whether it existed. `skipEmptySlots`
   * (fw-1.19, profile switch `skipEmptyContactSlots`): an all-zero key matches nothing.
   */
  removeContact(entry: ContactEntry, skipEmptySlots = false): boolean {
    const key = entry.publicKey;
    // fw-1.19: helpers-BaseChatMesh.cpp:913 — `isEmptySlot()` entries (all-zero key) are never matched.
    if (skipEmptySlots && key.every((b) => b === 0)) return false;
    const ai = this.anonContacts.findIndex((c) => bytesEqual(c.publicKey, key));
    if (ai >= 0) {
      this.anonContacts.splice(ai, 1);
      const shifted = this.contacts.shift();
      if (shifted) this.anonContacts.push(shifted);
      return true;
    }
    const i = this.contacts.findIndex((c) => bytesEqual(c.publicKey, key));
    if (i < 0) return false;
    this.contacts.splice(i, 1);
    return true;
  }

  /** True when no more contacts fit (`num_contacts >= MAX_ANON_CONTACTS + MAX_CONTACTS`, fw: helpers-BaseChatMesh.cpp:88). */
  get contactsFull(): boolean {
    return this.anonContacts.length + this.contacts.length >= COMPANION_LIMITS.MAX_ANON_CONTACTS + this.limits.maxContacts;
  }

  /** A memset-zero `ContactInfo` (fw: helpers-BaseChatMesh.h:98): zero key, type NONE, out_path_len 0, lastmod 0. */
  static emptyContactSlot(): ContactEntry {
    return RadioState.newContact(new Uint8Array(PUB_KEY_SIZE), { outPathLen: 0 });
  }

  /** MAX_ANON_CONTACTS fresh `emptyContactSlot()`s. */
  static emptyAnonSlots(): ContactEntry[] {
    return Array.from({ length: COMPANION_LIMITS.MAX_ANON_CONTACTS }, RadioState.emptyContactSlot);
  }

  /** A fresh contact record with firmware zero/unknown defaults. */
  static newContact(publicKey: Uint8Array, init: Partial<ContactEntry> = {}): ContactEntry {
    return {
      publicKey,
      name: '',
      type: 0,
      flags: 0,
      outPathLen: OUT_PATH_UNKNOWN,
      outPath: new Uint8Array(0),
      lastAdvertTimestamp: 0,
      lastmod: 0,
      gpsLatE6: 0,
      gpsLonE6: 0,
      syncSince: 0,
      ...init,
    };
  }

  // ---- channels --------------------------------------------------------------------------------

  /** Store a channel in a slot (fw: helpers-BaseChatMesh.cpp:933-945). Returns false for a bad index. */
  setChannel(index: number, ch: Pick<ResolvedChannel, 'name' | 'secret' | 'hash'> & { nameBytes?: Uint8Array }): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.channels.length) return false;
    this.channels[index] = {
      index,
      name: ch.name,
      ...(ch.nameBytes ? { nameBytes: ch.nameBytes.slice() } : {}),
      secret: secret32(ch.secret),
      hash: ch.hash,
    };
    return true;
  }

  /**
   * `findChannelIdx` (fw: helpers-BaseChatMesh.cpp:947-952): first slot with the same 32-byte secret, or -1.
   * Like firmware, every slot is compared — named or not (an unconfigured slot holds a zero secret).
   */
  findChannelIdx(secret: Uint8Array): number {
    const s = secret32(secret);
    return this.channels.findIndex((c) => bytesEqual(c.secret, s));
  }

  // ---- offline queue (fw: companion_radio-MyMesh.cpp:219-260) ---------------------------------

  /**
   * Append an encoded frame. When full: delete the OLDEST channel-message frame (CHANNEL_MSG_RECV, _V3,
   * CHANNEL_DATA_RECV) and append the new one at the end; when there is none, the new frame is DROPPED
   * (fw: :224-246). Returns false when dropped.
   */
  addToOfflineQueue(frame: Uint8Array): boolean {
    if (this.offlineQueue.length >= this.limits.offlineQueueSize) {
      const pos = this.offlineQueue.findIndex((f) => isChannelMsgFrame(f));
      if (pos < 0) return false;
      this.offlineQueue.splice(pos, 1);
      this.offlineQueue.push(frame);
      return true;
    }
    this.offlineQueue.push(frame);
    return true;
  }

  /** Take the oldest frame (fw: :248-260), or undefined when empty. */
  popOfflineQueue(): Uint8Array | undefined {
    return this.offlineQueue.shift();
  }

  // ---- expected ACKs (fw: companion_radio-MyMesh.cpp:417-437 + SEND_TXT_MSG handler) -------------

  /** Store at `nextAckIdx` and advance circularly. */
  addExpectedAck(ack: number, msgSent: number, contact: ContactEntry | undefined): void {
    this.expectedAcks[this.nextAckIdx] = { ack: ack >>> 0, msgSent, contact };
    this.nextAckIdx = (this.nextAckIdx + 1) % this.expectedAcks.length;
  }

  /**
   * `processAck` table part: first entry whose ack equals `ack`; clears it and returns a copy (fw: :425-436).
   * Like firmware there is no "slot in use" check, so an ack of 0 matches a free slot.
   */
  takeExpectedAck(ack: number): ExpectedAck | undefined {
    const e = this.expectedAcks.find((x) => x.ack === ack >>> 0);
    if (!e) return undefined;
    const copy = { ...e };
    e.ack = 0;
    return copy;
  }

  // ---- advert paths (fw: companion_radio-MyMesh.cpp:370-389, :1893-1910) ------------------------

  /** Insert/update: same 7-byte prefix wins, else the slot with the oldest recv_timestamp. */
  putAdvertPath(
    publicKey: Uint8Array,
    name: string,
    recvTimestamp: number,
    pathLen: number,
    path: Uint8Array,
    nameBytes?: Uint8Array,
  ): void {
    const prefix = publicKey.subarray(0, COMPANION_LIMITS.ADVERT_PATH_PREFIX_SIZE);
    let target = this.advertPaths[0] as AdvertPathEntry;
    let oldest = 0xffffffff;
    for (const p of this.advertPaths) {
      if (bytesEqual(p.pubkeyPrefix, prefix)) {
        target = p;
        break;
      }
      if (p.recvTimestamp < oldest) {
        oldest = p.recvTimestamp;
        target = p;
      }
    }
    target.pubkeyPrefix = prefix.slice();
    target.name = name;
    if (nameBytes) target.nameBytes = nameBytes.slice();
    else delete target.nameBytes;
    target.recvTimestamp = recvTimestamp;
    target.pathLen = pathLen;
    target.path = path.slice();
  }

  /** GET_ADVERT_PATH lookup: first slot whose 7-byte prefix equals the key's (fw: :1896-1902; zeroed slots included). */
  findAdvertPath(publicKey: Uint8Array): AdvertPathEntry | undefined {
    const prefix = publicKey.subarray(0, COMPANION_LIMITS.ADVERT_PATH_PREFIX_SIZE);
    return this.advertPaths.find((p) => bytesEqual(p.pubkeyPrefix, prefix));
  }
}

/** fw: companion_radio-MyMesh.cpp:219-222 `Frame::isChannelMsg`. */
export function isChannelMsgFrame(frame: Uint8Array): boolean {
  const c = frame[0];
  return c === RESP.CHANNEL_MSG_RECV || c === RESP.CHANNEL_MSG_RECV_V3 || c === RESP.CHANNEL_DATA_RECV;
}
