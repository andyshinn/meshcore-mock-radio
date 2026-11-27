/**
 * `CommonRadioPrefs::handleCommand` port (upstream src/helpers/CommonRadioPrefs.cpp:31-232 @ repeater-v1.18.0; not
 * vendored — cited as `crp:<line>`): `get radio`, `set radio`, `get freq`, `get/set af`, `get/set dutycycle`,
 * `get/set int.thresh`, `get/set cad`, `get/set radio.rxgain`, `get/set tx`, `get/set rxdelay`,
 * `get/set agc.reset.interval`, `get/set path.hash.mode`, `get/set multi.acks`, `get/set txdelay`,
 * `get/set direct.txdelay`. Number formatting follows `StrHelper::ftoa` / `ftoa3` (./format.ts).
 *
 * The getters/setters are the repeater NodePrefs `RadioPrefs` adapter (fw: helpers-CommonCLI.h:100-135): floats
 * are stored as float32, `tx_power_dbm` is int8 behind a uint8 interface (so `get tx` after `set tx -9` prints
 * 247, like firmware), `agc_reset_interval` is stored as secs / 4. Also used by radio-remote for the companion's
 * own CLI (RUN_CLI_COMMAND).
 */
import { cAtof, cAtoi, cStrtof, f32, ftoa, ftoa3, i8, parseTextParts, u8 } from './format.js';
import type { RadioPrefsTarget } from './types.js';

/** One radio-prefs command: firmware match + handler. `dirty` = a setter ran (`markDirty`, crp setters). */
export interface RadioPrefsCommand {
  readonly name: string;
  match(command: string): boolean;
  run(command: string, prefs: RadioPrefsTarget): { reply: string; dirty: boolean };
  /** `crp:<line>`. */
  readonly fw: string;
  readonly rebootRequired?: boolean;
}

const ok = (reply: string, dirty = false) => ({ reply, dirty });
const exact = (lit: string) => (c: string) => c === lit;
const prefix = (lit: string) => (c: string) => c.startsWith(lit);

/** `(int)(x)` then the fractional decimal, as `get/set dutycycle` print it (crp:82-85, :94-97). */
function dutyText(af: number): string {
  const dc = f32(100 / f32(af + 1));
  const dcInt = Math.trunc(dc);
  const dcFrac = Math.trunc(f32(f32(f32(dc - dcInt) * 10) + 0.5));
  return `${dcInt}.${dcFrac}%`;
}

/** The CommonRadioPrefs chain in firmware order (crp:31-231). */
export const RADIO_PREFS_COMMANDS: readonly RadioPrefsCommand[] = [
  {
    name: 'get radio',
    fw: 'crp:32-38',
    match: exact('get radio'),
    run: (_c, p) => ok(`> ${ftoa(p.freq)},${ftoa3(p.bw)},${u8(p.sf)},${u8(p.cr)}`),
  },
  {
    name: 'set radio',
    fw: 'crp:39-58',
    rebootRequired: true,
    match: prefix('set radio '),
    run: (c, p) => {
      const parts = parseTextParts(c.slice(10), 4); // crp:41-43 (',' separated)
      const freq = parts.length > 0 ? cStrtof(parts[0] as string).value : 0;
      const bw = parts.length > 1 ? cStrtof(parts[1] as string).value : 0;
      const sf = parts.length > 2 ? u8(cAtoi(parts[2] as string)) : 0;
      const cr = parts.length > 3 ? u8(cAtoi(parts[3] as string)) : 0;
      if (freq >= 150 && freq <= 2500 && sf >= 5 && sf <= 12 && cr >= 5 && cr <= 8 && bw >= 7 && bw <= 500) {
        p.sf = sf;
        p.cr = cr;
        p.freq = freq;
        p.bw = bw;
        return ok('OK - reboot to apply', true); // crp:53
      }
      return ok('Error, invalid radio params'); // crp:55
    },
  },
  { name: 'get freq', fw: 'crp:60-63', match: exact('get freq'), run: (_c, p) => ok(`> ${ftoa(p.freq)}`) },
  { name: 'get af', fw: 'crp:65-68', match: exact('get af'), run: (_c, p) => ok(`> ${ftoa(p.airtimeFactor)}`) },
  {
    name: 'set af',
    fw: 'crp:69-79',
    match: prefix('set af '),
    run: (c, p) => {
      const { value: af, consumed } = cStrtof(c.slice(7));
      if (consumed === 0 || af < 0 || af > 9) return ok('ERROR: af must be 0-9'); // crp:72-73
      p.airtimeFactor = af;
      return ok('OK', true);
    },
  },
  {
    name: 'get dutycycle',
    fw: 'crp:81-87',
    match: exact('get dutycycle'),
    run: (_c, p) => ok(`> ${dutyText(p.airtimeFactor)}`),
  },
  {
    name: 'set dutycycle',
    fw: 'crp:88-100',
    match: prefix('set dutycycle '),
    run: (c, p) => {
      const dc = f32(cAtof(c.slice(14)));
      if (dc < 1 || dc > 100) return ok('ERROR: dutycycle must be 1-100'); // crp:90-91
      p.airtimeFactor = f32(f32(100 / dc) - 1); // crp:93
      return ok(`OK - ${dutyText(p.airtimeFactor)}`, true); // crp:94-97
    },
  },
  {
    name: 'get int.thresh',
    fw: 'crp:102-105',
    match: exact('get int.thresh'),
    run: (_c, p) => ok(`> ${u8(p.interferenceThreshold)}`),
  },
  {
    name: 'set int.thresh',
    fw: 'crp:106-110',
    match: prefix('set int.thresh '),
    run: (c, p) => {
      p.interferenceThreshold = u8(cAtoi(c.slice(15)));
      return ok('OK', true);
    },
  },
  { name: 'get cad', fw: 'crp:112-115', match: exact('get cad'), run: (_c, p) => ok(`> ${p.cadEnabled ? 'on' : 'off'}`) },
  {
    name: 'set cad',
    fw: 'crp:116-120',
    match: prefix('set cad '),
    run: (c, p) => {
      p.cadEnabled = c.slice(8).startsWith('on');
      return ok('OK', true);
    },
  },
  {
    name: 'get radio.rxgain',
    fw: 'crp:122-125',
    match: exact('get radio.rxgain'),
    run: (_c, p) => ok(`> ${p.rxBoostedGain ? 'on' : 'off'}`),
  },
  {
    name: 'set radio.rxgain',
    fw: 'crp:126-135',
    match: prefix('set radio.rxgain '),
    run: (c, p) => {
      const enabled = c.slice(17).startsWith('on');
      p.rxBoostedGain = enabled; // crp:128 stored even when the driver refuses
      return ok(p.rxGainSupported === false ? 'Error: unsupported' : 'OK', true); // crp:129-133
    },
  },
  {
    name: 'get tx',
    fw: 'crp:137-140',
    match: (c) => c.startsWith('get tx') && (c.length === 6 || c[6] === ' '),
    run: (_c, p) => ok(`> ${u8(p.txPowerDbm)}`), // uint8_t getTxPower() over int8_t tx_power_dbm
  },
  {
    name: 'set tx',
    fw: 'crp:141-146',
    match: prefix('set tx '),
    run: (c, p) => {
      p.txPowerDbm = i8(cAtoi(c.slice(7))); // setTxPower(uint8_t) into int8_t tx_power_dbm
      return ok('OK', true);
    },
  },
  { name: 'get rxdelay', fw: 'crp:148-151', match: exact('get rxdelay'), run: (_c, p) => ok(`> ${ftoa(p.rxDelayBase)}`) },
  {
    name: 'set rxdelay',
    fw: 'crp:152-161',
    match: prefix('set rxdelay '),
    run: (c, p) => {
      const db = f32(cAtof(c.slice(12)));
      if (db >= 0 && db <= 20) {
        p.rxDelayBase = db;
        return ok('OK', true);
      }
      return ok('Error, must be 0-20');
    },
  },
  {
    name: 'get agc.reset.interval',
    fw: 'crp:163-166',
    match: exact('get agc.reset.interval'),
    run: (_c, p) => ok(`> ${u8(p.agcResetInterval) * 4}`),
  },
  {
    name: 'set agc.reset.interval',
    fw: 'crp:167-173',
    match: prefix('set agc.reset.interval '),
    run: (c, p) => {
      const secs = Math.min(Math.max(cAtoi(c.slice(23)), 0), 255 * 4); // crp:168-169 constrain
      p.agcResetInterval = Math.trunc(secs / 4); // helpers-CommonCLI.h:123 secs / 4
      return ok(`OK - interval rounded to ${p.agcResetInterval * 4}`, true);
    },
  },
  {
    name: 'get path.hash.mode',
    fw: 'crp:175-178',
    match: exact('get path.hash.mode'),
    run: (_c, p) => ok(`> ${u8(p.pathHashMode)}`),
  },
  {
    name: 'set path.hash.mode',
    fw: 'crp:179-189',
    match: prefix('set path.hash.mode '),
    run: (c, p) => {
      const mode = u8(cAtoi(c.slice(19)));
      if (mode < 3) {
        p.pathHashMode = mode;
        return ok('OK', true);
      }
      return ok('Error, must be 0,1, or 2');
    },
  },
  { name: 'get multi.acks', fw: 'crp:191-194', match: exact('get multi.acks'), run: (_c, p) => ok(`> ${u8(p.multiAcks)}`) },
  {
    name: 'set multi.acks',
    fw: 'crp:195-199',
    match: prefix('set multi.acks '),
    run: (c, p) => {
      p.multiAcks = u8(cAtoi(c.slice(15)));
      return ok('OK', true);
    },
  },
  { name: 'get txdelay', fw: 'crp:201-204', match: exact('get txdelay'), run: (_c, p) => ok(`> ${ftoa(p.txDelayFactor)}`) },
  {
    name: 'set txdelay',
    fw: 'crp:205-214',
    match: prefix('set txdelay '),
    run: (c, p) => {
      const f = f32(cAtof(c.slice(12)));
      if (f >= 0 && f <= 2) {
        p.txDelayFactor = f;
        return ok('OK', true);
      }
      return ok('Error, must be 0-2');
    },
  },
  {
    name: 'get direct.txdelay',
    fw: 'crp:216-219',
    match: exact('get direct.txdelay'),
    run: (_c, p) => ok(`> ${ftoa(p.directTxDelayFactor)}`),
  },
  {
    name: 'set direct.txdelay',
    fw: 'crp:220-229',
    match: prefix('set direct.txdelay '),
    run: (c, p) => {
      const f = f32(cAtof(c.slice(19)));
      if (f >= 0 && f <= 2) {
        p.directTxDelayFactor = f;
        return ok('OK', true);
      }
      return ok('Error, must be 0-2');
    },
  },
];

/**
 * Like `handleRadioPrefsCommand`, also reporting whether a setter ran (firmware's `isDirty()`, which makes
 * CommonCLI call `savePrefs()`, fw: helpers-CommonCLI.cpp:184-187).
 */
export function runRadioPrefsCommand(
  command: string,
  prefs: RadioPrefsTarget,
): { reply: string; dirty: boolean; command: RadioPrefsCommand } | undefined {
  const cmd = RADIO_PREFS_COMMANDS.find((c) => c.match(command));
  if (!cmd) return undefined; // crp:231 not handled
  return { ...cmd.run(command, prefs), command: cmd };
}

/**
 * Handle one radio-prefs command against `prefs` (mutating it for `set …`). Returns the reply, or `undefined`
 * when the command is not a radio-prefs command (the caller continues its chain). `senderTimestamp` is passed
 * through like firmware (unused by these commands).
 */
export function handleRadioPrefsCommand(
  command: string,
  prefs: RadioPrefsTarget,
  senderTimestamp: number,
): string | undefined {
  void senderTimestamp; // crp:31 — accepted, never consulted
  return runRadioPrefsCommand(command, prefs)?.reply;
}
