/**
 * The companion radio's own CLI (`MyMesh::handleCommand`, fw: companion_radio-MyMesh.cpp:2079-2211), used by
 * RUN_CLI_COMMAND (fw: :1118-1131; fw-1.18 only) and by an inbound remote CLI_COMMAND from a contact with the
 * REMOTE_CLI flag (fw: :538-548, helpers-BaseChatMesh.cpp:262-289). Radio prefs go through `handleRadioPrefsCommand`
 * (src/world/repeater/cli/radioPrefs.ts) over an adapter of `RadioPrefs`.
 *
 * Not modelled: `board.handleCommand` (variant hook; the base board handles nothing), the ENABLE_WIFI_INTERFACE
 * commands (not in the default build), `poweroff` / `shutdown` (reply `mock: not implemented: …` + warning).
 */
import { COMPANION_LIMITS } from '../constants/companion.js';
import { cStringBytes, lossyBytes, nameBytesOf, strncpyBytes } from '../packet/text.js';
import { concatBytes } from '../util/bytes.js';
import { handleRadioPrefsCommand } from '../world/repeater/cli/radioPrefs.js';
import type { RadioPrefsTarget } from '../world/repeater/cli/types.js';
import type { RadioCoreContext } from './context.js';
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
  return result(false, new Uint8Array(0)); // fw: :2210
}
