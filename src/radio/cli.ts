/**
 * The companion radio's own CLI (`MyMesh::handleCommand`, fw: companion_radio-MyMesh.cpp:2079-2211), used by
 * RUN_CLI_COMMAND (fw: :1118-1131; fw-1.18 only) and by an inbound remote CLI_COMMAND from a contact with the
 * REMOTE_CLI flag (fw: :538-548, helpers-BaseChatMesh.cpp:262-289). Radio prefs go through `handleRadioPrefsCommand`
 * (src/world/repeater/cli/radioPrefs.ts) over an adapter of `RadioPrefs`.
 *
 * fw-1.19 additions (profile switches, fw-1.19: companion_radio-MyMesh.cpp:2070-2390): the CommonGpsPrefs `gps …`
 * family over the board's GPS, `radio.gps` — "Error, gps provider not found" without one (`cliGpsCommands`),
 * `get/set ble.name` (`cliBleName`), `get/set adc.multiplier` (`cliAdcMultiplier`; refused unless
 * `board.adcMultiplier`), PIN_BUZZER `get/set buzzer` (`cliBuzzer`, when `board.buzzer`) and a float `tz.offset` (`cliTzOffsetFloat`); in CommonRadioPrefs the "nan" guard on `set af` /
 * `set dutycycle` (`cliNumericRadioArgs`) and a signed `get tx` (`cliSignedTxPower`).
 *
 * Not modelled: `board.handleCommand` (variant hook; the base board handles nothing), the build-flag gated commands
 * — ENABLE_WIFI_INTERFACE `wifi.*`, DISPLAY_CLASS `get/set ui.*` (fw-1.19), GPS_GUARD `gps guard/fence/ref`
 * (fw-1.19) — as on a build without those flags ("Unknown command"), `poweroff` / `shutdown` (reply
 * `mock: not implemented: …` + warning).
 */
import { COMPANION_LIMITS } from '../constants/companion.js';
import { cStringBytes, lossyBytes, nameBytesOf, strncpyBytes } from '../packet/text.js';
import { companionFeatures } from '../profiles/index.js';
import { concatBytes } from '../util/bytes.js';
import { cAtof } from '../world/repeater/cli/format.js';
import { handleRadioPrefsCommand } from '../world/repeater/cli/radioPrefs.js';
import type { RadioPrefsTarget } from '../world/repeater/cli/types.js';
import type { RadioCoreContext } from './context.js';
import type { MockGps } from './gps.js';
import type { RadioState } from './state.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
/** Command matching keeps a leading BOM (firmware compares bytes: `memcmp(command, "set name ", 9)` fails on one). */
const decKeepBom = new TextDecoder('utf-8', { ignoreBOM: true });

/** Result of `runCompanionCli`. */
export interface CompanionCliResult {
  /** firmware's `bool handleCommand(...)` return. */
  handled: boolean;
  /** `reply_buf` (may hold only the reflected `XX|` prefix when not handled). */
  reply: string;
  /**
   * The raw `reply_buf` bytes, set only when they do not survive a UTF-8 round trip through `reply` (e.g. `get name`
   * of a node name that is not valid UTF-8 — firmware sprintf's the raw bytes). Callers send these instead of `reply`.
   */
  replyBytes?: Uint8Array;
  /** `reboot` ran (`board.reboot()` never returns, so the caller writes nothing). */
  rebooted?: boolean;
}

/**
 * NodePrefs fields the CLI reaches that `RadioPrefs` does not model (fw: companion_radio-NodePrefs.h:15-50), kept per
 * radio state (prefs persist across reboots like the state object). Defaults: the companion constructor
 * (fw: companion_radio-MyMesh.cpp:928-944 — `radio_fem_rxgain = 1`, `rx_boosted_gain = 1` on SX126x builds) and the
 * NodePrefs zero initialisers.
 */
export interface CompanionCliPrefs {
  /** `tz_offset`: int8_t up to fw-1.18, float (float32 here) from fw-1.19 (fw-1.19: helpers-CompanionNodePrefs.h:56). */
  tzOffset: number;
  /** fw-1.19 `char ble_name[32]` raw bytes, empty = default "MeshCore-<node_name>" (fw-1.19: helpers-CompanionNodePrefs.h:34). */
  bleName: Uint8Array;
  cadEnabled: boolean;
  interferenceThreshold: number;
  rxBoostedGain: boolean;
  agcResetInterval: number;
  radioFemRxgain: number;
  radioFemTxgain: number;
  /** fw-1.19 `buzzer_quiet` (`set buzzer off`), default false (fw-1.19: helpers-CompanionNodePrefs.h:36). */
  buzzerQuiet: boolean;
  /**
   * fw-1.19 `adc_multiplier` (float32), 0 = the board default (fw-1.19: helpers-CompanionNodePrefs.h:57). Only stored
   * when the board accepts it (`board.adcMultiplier`).
   */
  adcMultiplier: number;
  /** fw-1.19 `gps_enabled` (fw-1.19: helpers-CompanionNodePrefs.h:38), applied to the GPS at boot. */
  gpsEnabled: boolean;
  /** fw-1.19 `gps_period`, seconds, 0 = continuous (fw-1.19: helpers-CompanionNodePrefs.h:40). */
  gpsPeriod: number;
  /** fw-1.19 `gps_first_fix`, seconds, -1 = the build default (fw-1.19: helpers-CompanionNodePrefs.h:42). */
  gpsFirstFix: number;
}

const extras = new WeakMap<RadioState, CompanionCliPrefs>();

/** The CLI-only prefs of a radio (created with firmware defaults on first use). */
export function companionCliPrefs(state: RadioState): CompanionCliPrefs {
  let e = extras.get(state);
  if (!e) {
    e = {
      tzOffset: 0, // fw: companion_radio-NodePrefs.h:49
      bleName: new Uint8Array(0), // fw-1.19: helpers-CompanionNodePrefs.h:34
      cadEnabled: false, // fw: companion_radio-NodePrefs.h:45
      interferenceThreshold: 0, // fw: companion_radio-NodePrefs.h:46
      rxBoostedGain: true, // fw: companion_radio-MyMesh.cpp:940 (SX126x default)
      agcResetInterval: 0, // fw: companion_radio-NodePrefs.h:47
      radioFemRxgain: 1, // fw: companion_radio-MyMesh.cpp:928
      radioFemTxgain: 0, // fw: companion_radio-MyMesh.cpp:932
      buzzerQuiet: false, // fw-1.19: helpers-CompanionNodePrefs.h:36
      adcMultiplier: 0, // fw-1.19: helpers-CompanionNodePrefs.h:57
      gpsEnabled: false, // fw-1.19: companion_radio-MyMesh.cpp:913
      gpsPeriod: 0, // fw-1.19: helpers-CompanionNodePrefs.h:40
      gpsFirstFix: -1, // fw-1.19: helpers-CompanionNodePrefs.h:42
    };
    extras.set(state, e);
  }
  return e;
}

/**
 * FACTORY_RESET: `formatFileSystem()` erases the stored NodePrefs, so these fields come back as the constructor
 * defaults at the next boot (fw: companion_radio-MyMesh.cpp:1965-1976, :913-944; companion_radio-NodePrefs.h:45-50).
 */
export function resetCompanionCliPrefs(state: RadioState): void {
  extras.delete(state);
}

/**
 * `board.getAdcMultiplier()`: 0 on a board without an adjustable ADC (fw-1.19: MeshCore.h:50); else the stored
 * `adc_multiplier` the board was given (at boot, fw-1.19: companion_radio-MyMesh.cpp:983-984, or by the CLI), its
 * default when that is 0. A later write to the stored pref takes effect at the next boot.
 */
function adcMultiplierInUse(state: RadioState): number {
  const def = state.board.adcMultiplier;
  if (def === undefined) return 0;
  const applied = appliedAdc.get(state) ?? 0;
  return applied === 0 ? Math.fround(def) : applied;
}

/** `NodePrefs::RadioPrefs` (fw: companion_radio-NodePrefs.h:79-118) as a `RadioPrefsTarget` over the radio state. */
function radioPrefsTarget(state: RadioState): RadioPrefsTarget {
  const x = companionCliPrefs(state);
  const p = () => state.prefs;
  return {
    get freq() {
      return p().freqMhz;
    },
    set freq(v) {
      p().freqMhz = v;
    },
    get bw() {
      return p().bwKhz;
    },
    set bw(v) {
      p().bwKhz = v;
    },
    get sf() {
      return p().sf;
    },
    set sf(v) {
      p().sf = v;
    },
    get cr() {
      return p().cr;
    },
    set cr(v) {
      p().cr = v;
    },
    get airtimeFactor() {
      return p().airtimeFactor;
    },
    set airtimeFactor(v) {
      p().airtimeFactor = v;
    },
    get cadEnabled() {
      return x.cadEnabled;
    },
    set cadEnabled(v) {
      x.cadEnabled = v;
    },
    get interferenceThreshold() {
      return x.interferenceThreshold;
    },
    set interferenceThreshold(v) {
      x.interferenceThreshold = v;
    },
    get rxBoostedGain() {
      return x.rxBoostedGain;
    },
    set rxBoostedGain(v) {
      x.rxBoostedGain = v;
    },
    get txPowerDbm() {
      return p().txPowerDbm;
    },
    set txPowerDbm(v) {
      p().txPowerDbm = v;
    },
    get rxDelayBase() {
      return p().rxDelayBase;
    },
    set rxDelayBase(v) {
      p().rxDelayBase = v;
    },
    get agcResetInterval() {
      return x.agcResetInterval;
    },
    set agcResetInterval(v) {
      x.agcResetInterval = v;
    },
    get pathHashMode() {
      return p().pathHashMode;
    },
    set pathHashMode(v) {
      p().pathHashMode = v;
    },
    get multiAcks() {
      return p().multiAcks;
    },
    set multiAcks(v) {
      p().multiAcks = v;
    },
    get txDelayFactor() {
      return p().txDelayFactor;
    },
    set txDelayFactor(v) {
      p().txDelayFactor = v;
    },
    get directTxDelayFactor() {
      return p().directTxDelayFactor;
    },
    set directTxDelayFactor(v) {
      p().directTxDelayFactor = v;
    },
    get radioFemRxgain() {
      return x.radioFemRxgain;
    },
    set radioFemRxgain(v) {
      x.radioFemRxgain = v;
    },
    get radioFemTxgain() {
      return x.radioFemTxgain;
    },
    set radioFemTxgain(v) {
      x.radioFemTxgain = v;
    },
  };
}

/** C `atoi`: optional leading whitespace and sign, then decimal digits; 0 when none; wraps to int32. */
export function atoi(s: string): number {
  const m = /^[\s]*([+-]?\d+)/.exec(s);
  if (!m) return 0;
  return Number(BigInt.asIntN(32, BigInt(m[1] as string)));
}

/** C `atof` prefix parse (decimal / exponent forms); 0 when nothing parses. */
export function atof(s: string): number {
  const m = /^[\s]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(s);
  return m ? Number.parseFloat(m[1] as string) : 0;
}

/** `AdvertDataParser::isValidName` (fw: helpers-AdvertDataHelpers.cpp:31-37). */
function isValidName(n: string): boolean {
  return !/[[\]\\:,?*]/.test(n);
}

/** `%06d` of an int32. */
function pad06(v: number): string {
  const neg = v < 0;
  const digits = String(Math.abs(v)).padStart(neg ? 5 : 6, '0');
  return neg ? `-${digits}` : digits;
}

/** BLE_NAME_PREFIX default (fw-1.19: companion_radio-MyMesh.h:65-67). */
const BLE_NAME_PREFIX = 'MeshCore-';
/** `char ble_name[32]` (fw-1.19: helpers-CompanionNodePrefs.h:34). */
const BLE_NAME_SIZE = 32;

/**
 * C `printf("%.<digits>f", v)` of a float promoted to double: exact decimal expansion like `toFixed` (ties do not
 * occur for the values printed here), "-" kept for negative values and -0, "nan" / "inf" for the IEEE specials (the
 * sign of a NaN is not tracked).
 */
export function cFixed(v: number, digits: number): string {
  if (Number.isNaN(v)) return 'nan';
  const neg = v < 0 || Object.is(v, -0);
  const a = Math.abs(v);
  const body = a === Number.POSITIVE_INFINITY ? 'inf' : a.toFixed(digits);
  return neg ? `-${body}` : body;
}

/**
 * `parseDuration` (fw-1.19: helpers-CommonGpsPrefs.cpp:67-79): `strtoul` prefix (whitespace, sign, digits — or nothing
 * at all), then at most one of `s`/`m`/`h`/`d`, then the end; an empty text fails ("m" alone is valid = 0). The value
 * is `(uint32_t)(value * mult)` in 32-bit `unsigned long` (the companion's MCUs): `strtoul` saturates at ULONG_MAX
 * and negates a "-" value modulo 2^32, the product wraps. Undefined = invalid.
 */
export function parseGpsDuration(text: string): number | undefined {
  if (text.length === 0) return undefined;
  const m = /^[ \t\n\v\f\r]*([+-]?)(\d+)/.exec(text);
  const rest = m ? text.slice(m[0].length) : text;
  const sm = /^([smhd]?)$/.exec(rest);
  if (!sm) return undefined;
  let value = 0n;
  if (m) {
    const ULONG_MAX = 0xffffffffn;
    const digits = BigInt(m[2] as string);
    value = digits > ULONG_MAX ? ULONG_MAX : m[1] === '-' ? BigInt.asUintN(32, -digits) : digits;
  }
  const mult = { s: 1n, m: 60n, h: 3600n, d: 86400n, '': 1n }[sm[1] as 's' | 'm' | 'h' | 'd' | ''];
  return Number(BigInt.asUintN(32, value * mult));
}

/** `formatDuration` (fw-1.19: helpers-CommonGpsPrefs.cpp:56-65): one unit, rounded down — "45s", "12m", "3h". */
function formatGpsDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

/** `snprintf(buf, size, …)` of an ASCII-or-UTF-8 text: at most `size - 1` bytes. */
function snprintf(text: string, size: number): Uint8Array {
  const b = enc.encode(text);
  return b.length < size ? b : b.subarray(0, size - 1);
}

/** The companion's GPS reply buffer: `snprintf(reply, 160, …)` (fw-1.19: helpers-CommonGpsPrefs.cpp:112 etc.). */
const GPS_REPLY_SIZE = 160;

/**
 * `CommonGpsPrefs::setGpsEnabled(sensors, on)` / `setGpsPeriod(sensors, s)` (fw-1.19: helpers-CommonGpsPrefs.cpp:7-21):
 * false without a provider, else the provider and the stored pref both change.
 */
function setGpsEnabled(gps: MockGps | undefined, prefs: CompanionCliPrefs, on: boolean): boolean {
  if (!gps) return false;
  gps.setGpsOn(on);
  prefs.gpsEnabled = on;
  return true;
}

/** The multiplier the board was last given (`board.setAdcMultiplier`), RAM: set at boot and by the CLI. */
const appliedAdc = new WeakMap<RadioState, number>();

/**
 * The boot-time board setup of the CLI prefs (`MyMesh::begin()` / `setup()`), run at first boot and after every reboot:
 * `applyAdcPrefs` then `applyGpsPrefs`.
 */
export function applyBootPrefs(ctx: Pick<RadioCoreContext, 'state' | 'profile'>): void {
  applyAdcPrefs(ctx);
  applyGpsPrefs(ctx);
}

/**
 * fw-1.19 `begin()`: `adc_multiplier` clamped to 0..10, given to the board and reset to 0 when the board refuses it
 * (fw-1.19: companion_radio-MyMesh.cpp:983-984; `cliAdcMultiplier`).
 */
export function applyAdcPrefs(ctx: Pick<RadioCoreContext, 'state' | 'profile'>): void {
  if (!companionFeatures(ctx.profile).cliAdcMultiplier) return;
  const x = companionCliPrefs(ctx.state);
  // constrain(v, 0, 10) keeps a NaN; setAdcMultiplier refuses everything on a board without an adjustable ADC
  x.adcMultiplier = x.adcMultiplier < 0 ? 0 : x.adcMultiplier > 10 ? 10 : x.adcMultiplier;
  if (ctx.state.board.adcMultiplier === undefined) x.adcMultiplier = 0;
  appliedAdc.set(ctx.state, x.adcMultiplier);
}

/**
 * `CommonGpsPrefs::apply(sensors)` (fw-1.19: companion_radio-main.cpp:321, helpers-CommonGpsPrefs.cpp:45-54): the
 * saved first-fix timeout (else the build default the GPS restarts with), period and on/off go to the GPS
 * (`cliGpsCommands`, needs `state.gps`).
 */
export function applyGpsPrefs(ctx: Pick<RadioCoreContext, 'state' | 'profile'>): void {
  const gps = ctx.state.gps;
  if (!gps || !companionFeatures(ctx.profile).cliGpsCommands) return;
  const x = companionCliPrefs(ctx.state);
  gps.firstFixTimeout = x.gpsFirstFix >= 0 ? x.gpsFirstFix : gps.defaultFirstFixTimeout;
  gps.period = x.gpsPeriod;
  gps.setGpsOn(x.gpsEnabled);
}

/**
 * `CommonGpsPrefs::handleCommand` (fw-1.19: helpers-CommonGpsPrefs.cpp:81-319) over the board's GPS (`state.gps`;
 * `sensors.getLocationProvider()`): without one every command that needs it answers "Error, gps provider not found"
 * ("Error, gps toggle not found" for `gps on` / `gps off`) and `gps period` reads the saved period. GPS_GUARD commands
 * are not built. Undefined = not a gps command.
 */
function gpsCommand(state: RadioState, command: string): string | Uint8Array | undefined {
  const noProvider = 'Error, gps provider not found';
  const gps = state.gps;
  const x = companionCliPrefs(state);
  const mode = () => (x.gpsPeriod === 0 ? 'continuous' : `periodic (${x.gpsPeriod}s)`);
  if (command === 'gps') {
    // :82-117
    if (!gps) return noProvider;
    if (!gps.on) return snprintf(`> off, ${mode()}`, GPS_REPLY_SIZE);
    let activity = 'active';
    if (!gps.active) activity = gps.hwOff() ? 'off(hw)' : x.gpsPeriod > 0 ? 'waiting' : 'inactive';
    const fix = gps.hasValidFix()
      ? dec.decode(snprintf(`${gps.sats} sats ${formatGpsDuration(gps.lastFixAge())} ago`, 32))
      : 'no fix';
    return snprintf(`> on, ${activity}, ${fix}, ${mode()}`, GPS_REPLY_SIZE);
  }
  if (command === 'gps fix') {
    // :118-146
    if (!gps) return noProvider;
    const acq = gps.active ? `acq ${formatGpsDuration(gps.acquisitionSec)}` : '';
    const sep = acq ? ', ' : '';
    if (!gps.hasValidFix()) return snprintf(`> No fix${sep}${acq}`, GPS_REPLY_SIZE);
    const pos = dec.decode(snprintf(`${cFixed(gps.latE6() / 1e6, 6)}, ${cFixed(gps.lonE6() / 1e6, 6)}`, 40));
    if (gps.fix) return snprintf(`> Fix (${gps.sats} sat): ${pos}`, GPS_REPLY_SIZE);
    const age = formatGpsDuration(gps.lastFixAge());
    return snprintf(`> Fix ${age} ago (${gps.sats} sat)${sep}${acq}: ${pos}`, GPS_REPLY_SIZE);
  }
  if (command.startsWith('gps once')) {
    // :147-173 — before "gps on"
    if (!gps) return noProvider;
    if (gps.hwOff()) return 'Error, gps hw switch off';
    if (command.includes(' -s')) gps.syncTime();
    const what = !gps.on ? 'turning on and acquiring' : gps.period > 0 && !gps.active ? 'waking gps' : 'gps already on';
    return gps.startOnce() ? snprintf(`OK - ${what}`, GPS_REPLY_SIZE) : 'Error, gps once not supported';
  }
  if (command.startsWith('gps on')) return setGpsEnabled(gps, x, true) ? 'OK' : 'Error, gps toggle not found'; // :174-181
  if (command.startsWith('gps off')) return setGpsEnabled(gps, x, false) ? 'OK' : 'Error, gps toggle not found'; // :182-189
  if (command === 'gps period') return x.gpsPeriod === 0 ? '> 0 (continuous)' : `> ${x.gpsPeriod}`; // :190-197
  if (command.startsWith('gps period ')) {
    // :198-209 — the period is parsed before the provider is needed
    const period = parseGpsDuration(command.slice(11));
    if (period === undefined) return 'Error, invalid gps period';
    if (!gps) return noProvider;
    gps.period = period; // setGpsPeriod(sensors, period)
    x.gpsPeriod = period;
    setGpsEnabled(gps, x, true);
    return 'OK';
  }
  if (command === 'gps firstfix') {
    // :210-220
    if (!gps) return noProvider;
    return gps.firstFixTimeout === 0 ? '> 0 (no limit)' : `> ${gps.firstFixTimeout}`;
  }
  if (command.startsWith('gps firstfix ')) {
    // :221-234 — provider checked first; at most a day
    if (!gps) return noProvider;
    const seconds = parseGpsDuration(command.slice(13));
    if (seconds === undefined || seconds > 86400) return 'Error, invalid first fix timeout';
    gps.firstFixTimeout = seconds;
    x.gpsFirstFix = seconds;
    return 'OK';
  }
  if (command.startsWith('gps sync')) {
    // :235-244
    if (!gps) return noProvider;
    gps.syncTime();
    return 'OK';
  }
  if (command === 'gps fix_stats') {
    // :245-260 — durations rounded to the nearest second, uint32 arithmetic
    if (!gps) return noProvider;
    const s = gps.fixStats;
    const secs = (ms: number) => formatGpsDuration(Math.floor(((ms + 500) >>> 0) / 1000));
    const [last, max] = s.maxTtffMs > 0 ? [secs(s.lastTtffMs), secs(s.maxTtffMs)] : ['-', '-'];
    return snprintf(`> ttf:${last}/${max} ok:${s.consecutiveFixes} miss:${s.consecutiveMisses}`, GPS_REPLY_SIZE);
  }
  if (command === 'gps diag') {
    // :308-317 — "> req:%u " then formatDiagnostics into the rest of the 160-byte buffer
    if (!gps) return noProvider;
    const prefix = enc.encode(`> req:${x.gpsEnabled ? 1 : 0} `);
    return concatBytes(prefix, snprintf(gps.formatDiagnostics(), GPS_REPLY_SIZE - prefix.length));
  }
  return undefined; // :318
}

/**
 * Run one companion CLI line. Returns `{ handled, reply }` like firmware's `bool handleCommand(..., reply)`:
 * `XX|` prefix reflected; radio prefs; `reboot` (→ `ctx.reboot()`, no reply); `set name`, `get name`, `set pin`,
 * `board`, `ver`, `get/set tz.offset`. Not handled → the caller appends "Unknown command".
 *
 * `textBytes`, when given, are the raw command bytes (`text` is then ignored): firmware parses a `char*`, so
 * `set name` stores those bytes unchanged — invalid UTF-8 included — and `get name` echoes them (`replyBytes`).
 */
export function runCompanionCli(
  ctx: RadioCoreContext,
  text: string,
  senderTimestamp: number,
  textBytes?: Uint8Array,
): CompanionCliResult {
  let bytes: Uint8Array = textBytes ? cStringBytes(textBytes) : enc.encode(text);
  let start = 0;
  while (bytes[start] === 0x20) start++; // fw: :2080 skip leading spaces
  bytes = bytes.subarray(start);
  let prefixBytes: Uint8Array = new Uint8Array(0);
  if (bytes.length > 4 && bytes[2] === 0x7c) {
    // fw: :2082-2087 — optional "XX|" prefix (companion radio CLI) reflected back (strlen / command[2]: bytes)
    prefixBytes = bytes.subarray(0, 3);
    bytes = bytes.subarray(3);
  }
  const command = decKeepBom.decode(bytes);
  const result = (handled: boolean, body: Uint8Array): CompanionCliResult => {
    const raw = concatBytes(prefixBytes, body);
    const replyBytes = lossyBytes(raw);
    return replyBytes ? { handled, reply: dec.decode(raw), replyBytes } : { handled, reply: dec.decode(raw) };
  };
  const done = (reply: string | Uint8Array): CompanionCliResult =>
    result(true, typeof reply === 'string' ? enc.encode(reply) : reply);
  const prefix = dec.decode(prefixBytes);

  // fw: :2089-2092 — radio prefs (CommonRadioPrefs::handleCommand)
  const features = companionFeatures(ctx.profile);
  // fw-1.19 CommonRadioPrefs changes, per the companion's own switches (`cliNumericRadioArgs`, `cliSignedTxPower`).
  const radioReply = handleRadioPrefsCommand(command, radioPrefsTarget(ctx.state), senderTimestamp, {
    numericRadioArgs: features.cliNumericRadioArgs,
    signedTxPower: features.cliSignedTxPower,
  });
  if (radioReply !== undefined) return done(radioReply);

  if (features.cliGpsCommands) {
    // fw-1.19: companion_radio-MyMesh.cpp:2085-2088 — CommonGpsPrefs, before the board hook
    const gpsReply = gpsCommand(ctx.state, command);
    if (gpsReply !== undefined) return done(gpsReply);
  }

  // fw: :2095-2098 board.handleCommand: the base board handles nothing.

  if (command === 'reboot') {
    ctx.reboot(); // fw: :2100-2103 board.reboot() — doesn't return
    return { handled: true, reply: prefix, rebooted: true };
  }
  if (command === 'poweroff' || command === 'shutdown') {
    // fw: :2105-2108 board.powerOff() — no power management in the mock.
    ctx.warn(`mock: not implemented: ${command}`);
    return done(`mock: not implemented: ${command}`);
  }
  if (command.startsWith('set name ')) {
    // fw: :2110-2118
    if (!isValidName(command.slice(9))) return done('Error, bad chars'); // the bad chars are ASCII: same test on bytes
    // StrHelper::strncpy(node_name, &command[9], 32): the raw bytes, a plain byte cut at 31 (fw: :2112)
    const raw = strncpyBytes(bytes.subarray(9), COMPANION_LIMITS.NODE_NAME_SIZE);
    const p = ctx.state.prefs;
    p.nodeName = dec.decode(raw);
    const lossy = lossyBytes(raw);
    if (lossy) p.nodeNameBytes = lossy;
    else delete p.nodeNameBytes;
    return done('OK');
  }
  if (command === 'get name') {
    // fw: :2120-2123 — sprintf(reply, "> %s", node_name): the raw bytes
    const p = ctx.state.prefs;
    return done(concatBytes(enc.encode('> '), nameBytesOf(p.nodeName, p.nodeNameBytes)));
  }
  if (features.cliBuzzer && ctx.state.board.buzzer) {
    // PIN_BUZZER build (fw-1.19: companion_radio-MyMesh.cpp:2121-2136)
    const x = companionCliPrefs(ctx.state);
    if (command === 'get buzzer') return done(`> ${x.buzzerQuiet ? 'off' : 'on'}`);
    if (command.startsWith('set buzzer ')) {
      const v = command.slice(11);
      if (v !== 'on' && v !== 'off') return done('Error: state must be on or off');
      x.buzzerQuiet = v === 'off';
      return done('OK');
    }
  }
  if (command.startsWith('set pin ')) {
    // fw: :2125-2130 — no range check here (unlike SET_DEVICE_PIN); uint32 store, printed with %06d.
    const pin = atoi(command.slice(8)) >>> 0;
    ctx.state.prefs.blePin = pin;
    return done(`> pin is now ${pad06(pin | 0)}`);
  }
  if (features.cliBleName) {
    // fw-1.19: companion_radio-MyMesh.cpp:2144-2167 (after `set pin`)
    const x = companionCliPrefs(ctx.state);
    const p = ctx.state.prefs;
    const nodeName = nameBytesOf(p.nodeName, p.nodeNameBytes);
    if (command === 'set ble.name') {
      x.bleName = new Uint8Array(0); // fw-1.19: :2144-2149
      return done(
        concatBytes(enc.encode(`> BLE name reset to ${BLE_NAME_PREFIX}`), nodeName, enc.encode(' (reboot to apply)')),
      );
    }
    if (command.startsWith('set ble.name ')) {
      // fw-1.19: :2150-2159 — isValidName, then StrHelper::strncpy(ble_name, …, 32): raw bytes, a plain cut at 31
      if (!isValidName(command.slice(13))) return done('Error, bad chars');
      x.bleName = strncpyBytes(bytes.subarray(13), BLE_NAME_SIZE).slice();
      return done(concatBytes(enc.encode('> BLE name is now '), x.bleName, enc.encode(' (reboot to apply)')));
    }
    if (command === 'get ble.name') {
      // fw-1.19: :2160-2167
      if (x.bleName.length > 0) return done(concatBytes(enc.encode('> '), x.bleName));
      return done(concatBytes(enc.encode(`> ${BLE_NAME_PREFIX}`), nodeName));
    }
  }
  if (command === 'board') return done(ctx.profile.manufacturer); // fw: :2184-2187
  if (command === 'ver') return done(`${ctx.profile.fwVersion} (Build: ${ctx.profile.buildDate})`); // fw: :2189-2192
  if (features.cliAdcMultiplier) {
    // fw-1.19: companion_radio-MyMesh.cpp:2231-2256. Without `board.adcMultiplier` the board has no adjustable ADC:
    // `setAdcMultiplier` → false, `getAdcMultiplier` → 0 (MainBoard defaults, fw-1.19: MeshCore.h:49-50). With it,
    // the board takes any value (0 = its default) and reports the multiplier in use.
    const board = ctx.state.board;
    if (command.startsWith('set adc.multiplier ')) {
      const mult = Math.fround(cAtof(command.slice(19))); // float mult = atof(…)
      if (mult < 0 || mult > 10) return done('Error, must be from 0 to 10'); // :2233-2234 (a NaN passes)
      if (board.adcMultiplier === undefined) return done('Error: unsupported'); // :2245-2246
      companionCliPrefs(ctx.state).adcMultiplier = mult; // :2235-2237
      appliedAdc.set(ctx.state, mult);
      if (mult === 0) return done('OK - using default board multiplier'); // :2238-2239
      return done(`OK - multiplier set to ${cFixed(mult, 3)}`); // :2240-2242
    }
    if (command === 'get adc.multiplier') {
      // :2248-2254
      const mult = adcMultiplierInUse(ctx.state);
      return done(mult === 0 ? 'Error: unsupported' : `> ${cFixed(mult, 3)}`);
    }
  }
  if (features.cliTzOffsetFloat) {
    if (command === 'get tz.offset') {
      // fw-1.19: :2258-2262 — "%.2f" when tz × 4 is an odd integer (a quarter hour), else "%.1f"
      const tz = companionCliPrefs(ctx.state).tzOffset;
      const q = Math.fround(tz * 4);
      const odd = Number.isFinite(q) && Number.isInteger(q) && (Math.trunc(q) & 1) === 1;
      return done(`> ${cFixed(tz, odd ? 2 : 1)}`);
    }
    if (command.startsWith('set tz.offset ')) {
      // fw-1.19: :2263-2273 — float tz = atof(…); a NaN passes the range check and is stored
      const tz = Math.fround(cAtof(command.slice(14)));
      if (tz < -12 || tz > 14) return done('Error, must be from -12 to +14');
      companionCliPrefs(ctx.state).tzOffset = tz;
      return done('OK');
    }
  }
  if (command === 'get tz.offset') return done(`> ${companionCliPrefs(ctx.state).tzOffset}`); // fw: :2194-2197
  if (command.startsWith('set tz.offset ')) {
    // fw: :2198-2208 — `int8_t tz = atof(...)`: truncated toward zero, then narrowed to int8.
    const f = atof(command.slice(14));
    const tz = Number.isFinite(f) ? (Math.trunc(f) << 24) >> 24 : 0;
    if (tz < -12 || tz > 14) return done('Error, must be from -12 to +14');
    companionCliPrefs(ctx.state).tzOffset = tz;
    return done('OK');
  }
  return result(false, new Uint8Array(0)); // fw: :2210
}
