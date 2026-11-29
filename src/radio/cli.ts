/**
 * The companion radio's own CLI (`MyMesh::handleCommand`, fw: companion_radio-MyMesh.cpp:2079-2211), used by
 * RUN_CLI_COMMAND (fw: :1118-1131; fw-1.18 only) and by an inbound remote CLI_COMMAND from a contact with the
 * REMOTE_CLI flag (fw: :538-548, helpers-BaseChatMesh.cpp:262-289). Radio prefs go through `handleRadioPrefsCommand`
 * (src/world/repeater/cli/radioPrefs.ts) over an adapter of `RadioPrefs`.
 *
 * Not modelled: `board.handleCommand` (variant hook; the base board handles nothing), the ENABLE_WIFI_INTERFACE
 * commands (not in the default build), `poweroff` / `shutdown` (reply `mock: not implemented: …` + warning).
 */
import { handleRadioPrefsCommand } from '../world/repeater/cli/radioPrefs.js';
import type { RadioPrefsTarget } from '../world/repeater/cli/types.js';
import type { RadioCoreContext } from './context.js';
import { clampName } from './receive/shared.js';
import type { RadioState } from './state.js';

/** Result of `runCompanionCli`. */
export interface CompanionCliResult {
  /** firmware's `bool handleCommand(...)` return. */
  handled: boolean;
  /** `reply_buf` (may hold only the reflected `XX|` prefix when not handled). */
  reply: string;
  /** `reboot` ran (`board.reboot()` never returns, so the caller writes nothing). */
  rebooted?: boolean;
}

/**
 * NodePrefs fields the CLI reaches that `RadioPrefs` does not model (fw: companion_radio-NodePrefs.h:15-50), kept per
 * radio state (prefs persist across reboots like the state object). Defaults: the companion constructor
 * (fw: companion_radio-MyMesh.cpp:928-944 — `radio_fem_rxgain = 1`, `rx_boosted_gain = 1` on SX126x builds) and the
 * NodePrefs zero initialisers.
 */
interface CompanionCliPrefs {
  tzOffset: number;
  cadEnabled: boolean;
  interferenceThreshold: number;
  rxBoostedGain: boolean;
  agcResetInterval: number;
  radioFemRxgain: number;
  radioFemTxgain: number;
}

const extras = new WeakMap<RadioState, CompanionCliPrefs>();

/** The CLI-only prefs of a radio (created with firmware defaults on first use). */
export function companionCliPrefs(state: RadioState): CompanionCliPrefs {
  let e = extras.get(state);
  if (!e) {
    e = {
      tzOffset: 0, // fw: companion_radio-NodePrefs.h:49
      cadEnabled: false, // fw: companion_radio-NodePrefs.h:45
      interferenceThreshold: 0, // fw: companion_radio-NodePrefs.h:46
      rxBoostedGain: true, // fw: companion_radio-MyMesh.cpp:940 (SX126x default)
      agcResetInterval: 0, // fw: companion_radio-NodePrefs.h:47
      radioFemRxgain: 1, // fw: companion_radio-MyMesh.cpp:928
      radioFemTxgain: 0, // fw: companion_radio-MyMesh.cpp:932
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

/**
 * Run one companion CLI line. Returns `{ handled, reply }` like firmware's `bool handleCommand(..., reply)`:
 * `XX|` prefix reflected; radio prefs; `reboot` (→ `ctx.reboot()`, no reply); `set name`, `get name`, `set pin`,
 * `board`, `ver`, `get/set tz.offset`. Not handled → the caller appends "Unknown command".
 */
export function runCompanionCli(ctx: RadioCoreContext, text: string, senderTimestamp: number): CompanionCliResult {
  let command = text.replace(/^ +/, ''); // fw: :2080 skip leading spaces
  let prefix = '';
  if (command.length > 4 && command[2] === '|') {
    // fw: :2082-2087 — optional "XX|" prefix (companion radio CLI) reflected back
    prefix = command.slice(0, 3);
    command = command.slice(3);
  }
  const done = (reply: string): CompanionCliResult => ({ handled: true, reply: prefix + reply });

  // fw: :2089-2092 — radio prefs (CommonRadioPrefs::handleCommand)
  const radioReply = handleRadioPrefsCommand(command, radioPrefsTarget(ctx.state), senderTimestamp);
  if (radioReply !== undefined) return done(radioReply);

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
    const name = command.slice(9);
    if (!isValidName(name)) return done('Error, bad chars');
    ctx.state.prefs.nodeName = clampName(name); // StrHelper::strncpy(node_name, …, 32)
    return done('OK');
  }
  if (command === 'get name') return done(`> ${ctx.state.prefs.nodeName}`); // fw: :2120-2123
  if (command.startsWith('set pin ')) {
    // fw: :2125-2130 — no range check here (unlike SET_DEVICE_PIN); uint32 store, printed with %06d.
    const pin = atoi(command.slice(8)) >>> 0;
    ctx.state.prefs.blePin = pin;
    return done(`> pin is now ${pad06(pin | 0)}`);
  }
  if (command === 'board') return done(ctx.profile.manufacturer); // fw: :2184-2187
  if (command === 'ver') return done(`${ctx.profile.fwVersion} (Build: ${ctx.profile.buildDate})`); // fw: :2189-2192
  if (command === 'get tz.offset') return done(`> ${companionCliPrefs(ctx.state).tzOffset}`); // fw: :2194-2197
  if (command.startsWith('set tz.offset ')) {
    // fw: :2198-2208 — `int8_t tz = atof(...)`: truncated toward zero, then narrowed to int8.
    const f = atof(command.slice(14));
    const tz = Number.isFinite(f) ? (Math.trunc(f) << 24) >> 24 : 0;
    if (tz < -12 || tz > 14) return done('Error, must be from -12 to +14');
    companionCliPrefs(ctx.state).tzOffset = tz;
    return done('OK');
  }
  return { handled: false, reply: prefix }; // fw: :2210
}
