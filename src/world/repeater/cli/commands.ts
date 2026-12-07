/**
 * The repeater CLI command table (`CLI_COMMANDS`), in firmware branch order:
 * 1. simple_repeater `MyMesh::handleCommand` (fw: simple_repeater-MyMesh.cpp:1241-1283): `setperm`, `get acl`
 *    (serial), `discover.neighbors`;
 * 2. `CommonRadioPrefs::handleCommand` (./radioPrefs.ts, called first by CommonCLI, fw: helpers-CommonCLI.cpp:184);
 * 3. `CommonCLI::handleCommand` (fw: helpers-CommonCLI.cpp:194-483) with `handleGetCmd` (:701-835), `handleSetCmd`
 *    (:486-699) and `handleRegionCmd` (:889-1027) flattened in place (their prefixes cannot match any other branch,
 *    so the order is preserved).
 *
 * The mock's board is a generic non-NRF52, ESP32-like board without bridge / LR2021 / GPS hardware: build-flag
 * branches for bridges (`WITH_BRIDGE`) and `set extra.sf` (`USE_LR2021`) are absent, exactly like such a build;
 * `start ota` and `erase` are flagged `notImplemented`. GPS: fw-1.18 has only ENV_INCLUDE_GPS branches, flagged
 * `notImplemented`; fw-1.19 (profile `gpsPrefsCli`) routes `gps …` through `CommonGpsPrefs::handleCommand`, compiled
 * into every build, which the mock answers as a board without a LocationProvider (`getLocationProvider()` NULL), and
 * keeps the ENV_INCLUDE_GPS `gps advert` (implemented, pure prefs) and `gps setloc` (not implemented: the
 * SensorManager location is not modelled). No `GPS_GUARD` build: `gps guard` / `gps fence` / `gps ref` fall through.
 *
 * Branch cites `helpers-CommonCLI.cpp:<line>` are the v1.18.0 copy; fw-1.19 branches cite `fw-1.19:`.
 */
import { createIdentityFromPrivateKey, exportPrivateKey, validatePrivateKey } from '../../../crypto/identity.js';
import type { MeshStats } from '../../../mesh/types.js';
import { sendNodeDiscoverReq } from '../control.js';
import { formatNeighborsReply, removeNeighbours } from '../neighbours.js';
import {
  byteLength,
  cAtof,
  cAtoi,
  cStrtof,
  f32,
  formatClock,
  ftoa,
  fwAtoi,
  fwFromHex,
  fwStrncpy,
  fwStrncpyBytes,
  fwToHex,
  i16,
  parseTextParts,
  u8,
  u32,
} from './format.js';
import { savePrefs } from './prefs.js';
import { RADIO_PREFS_COMMANDS, type RadioPrefsBehaviour, runRadioPrefsCommand } from './radioPrefs.js';
import { REGION_COMMANDS } from './region.js';
import type { CliCommand, CliContext, CliFlags } from './types.js';

type Match = CliCommand['match'];
type Run = CliCommand['run'];

const PUB_KEY_SIZE = 32;
const PRV_KEY_SIZE = 64;
/** `getRTCClock()->setCurrentTime(1715770351)` (fw: helpers-CommonCLI.cpp:200). */
export const CLKREBOOT_EPOCH = 1715770351;
/** `sendSelfAdvertisement(1500, …)` (fw: helpers-CommonCLI.cpp:204, :208). */
export const CLI_ADVERT_DELAY_MS = 1500;

const serial = (ctx: CliContext) => ctx.senderTimestamp === 0;
/** `memcmp(command, lit, strlen(lit)) == 0`. */
const starts =
  (lit: string): Match =>
  (c) =>
    c.startsWith(lit);
/** `strcmp(command, lit) == 0`. */
const exact =
  (lit: string): Match =>
  (c) =>
    c === lit;
/** `memcmp(command, lit, n) == 0 && (command[n] == 0 || command[n] == ' ')`. */
const word =
  (lit: string): Match =>
  (c) =>
    c.startsWith(lit) && (c.length === lit.length || c[lit.length] === ' ');

function entry(name: string, fw: string, match: Match, run: Run, flags?: CliFlags): CliCommand {
  return flags ? { name, fw, match, run, flags } : { name, fw, match, run };
}

const notImpl = (name: string, fw: string, match: Match, flags: CliFlags = {}): CliCommand =>
  entry(name, fw, match, (c, ctx) => ctx.notImplemented(c), { ...flags, notImplemented: true });

/** Wrap a prefs-changing run: `savePrefs()` after it (fw: helpers-CommonCLI.cpp:162-168). */
const saving =
  (fn: (c: string, ctx: CliContext) => string): Run =>
  (c, ctx) => {
    const reply = fn(c, ctx);
    savePrefs(ctx.state);
    return reply;
  };

// ---------------------------------------------------------------------------------------------
// 1. simple_repeater (fw: simple_repeater-MyMesh.cpp:1241-1283)
// ---------------------------------------------------------------------------------------------

const REPEATER_COMMANDS: CliCommand[] = [
  entry('setperm', 'simple_repeater-MyMesh.cpp:1242-1263', starts('setperm '), (c, ctx) => {
    const hex = c.slice(8);
    const sp = hex.indexOf(' '); // :1244
    if (sp < 0) return 'Err - bad params'; // :1246
    const hexLen = Math.min(sp + 1, PUB_KEY_SIZE * 2); // :1251 `sp - hex` after `*sp++ = 0`
    const key = fwFromHex(hex.slice(0, sp), Math.trunc(hexLen / 2)); // :1252
    if (!key) return 'Err - bad pubkey'; // :1261
    const perms = u8(cAtoi(hex.slice(sp + 1))); // :1253
    // :1254 acl.applyPermissions (a guest role deletes by prefix; others need the full key)
    return ctx.state.acl.applyPermissions(key, key.length, perms) ? 'OK' : 'Err - invalid params';
  }),
  entry(
    'get acl',
    'simple_repeater-MyMesh.cpp:1264-1274',
    (c, ctx) => serial(ctx) && c === 'get acl',
    (_c, ctx) => {
      // Firmware prints the table on Serial and replies "" (:1265-1274); the mock returns what the serial console
      // shows, since `rpt.cli()` is that console.
      const lines = ['ACL:'];
      for (const client of ctx.state.acl.clients) {
        if (client.permissions === 0) continue; // :1268 skip guests
        lines.push(`${client.permissions.toString(16).toUpperCase().padStart(2, '0')} ${fwToHex(client.publicKey)}`);
      }
      return lines.join('\n');
    },
    { serialOnly: true },
  ),
  entry('discover.neighbors', 'simple_repeater-MyMesh.cpp:1275-1283', starts('discover.neighbors'), (c, ctx) => {
    if (c.slice(18).replace(/^ +/, '') !== '') return 'Err - discover.neighbors has no options'; // :1277-1279
    sendNodeDiscoverReq(ctx.repeater); // :1281
    return 'OK - Discover sent';
  }),
];

// ---------------------------------------------------------------------------------------------
// 2. CommonRadioPrefs (upstream src/helpers/CommonRadioPrefs.cpp @ repeater-v1.18.0)
// ---------------------------------------------------------------------------------------------

/** The profile's CommonRadioPrefs switches (fw-1.19 `looksLikeANumber`, signed `get tx`). */
const radioBehaviour = (ctx: CliContext): RadioPrefsBehaviour => ({
  numericRadioArgs: ctx.state.profile.numericRadioArgs !== false,
  signedTxPower: ctx.state.profile.signedTxPower !== false,
});

const RADIO_COMMANDS: CliCommand[] = RADIO_PREFS_COMMANDS.map((rc) =>
  entry(
    rc.name,
    `upstream src/helpers/CommonRadioPrefs.cpp ${rc.fw.replace('crp:', ':')} @ repeater-v1.18.0`,
    (c) => rc.match(c),
    (c, ctx) => {
      const r = runRadioPrefsCommand(c, ctx.state.prefs, radioBehaviour(ctx));
      if (!r) return undefined;
      if (r.dirty) savePrefs(ctx.state); // fw: helpers-CommonCLI.cpp:184-186
      return r.reply;
    },
    rc.rebootRequired ? { rebootRequired: true } : undefined,
  ),
);

// ---------------------------------------------------------------------------------------------
// 3a. CommonCLI top of the chain (fw: helpers-CommonCLI.cpp:194-275)
// ---------------------------------------------------------------------------------------------

/** "OK - clock set: %02d:%02d - %d/%d/%d UTC" (fw: helpers-CommonCLI.cpp:216, :235). */
const clockSet = (ctx: CliContext) => `OK - clock set: ${formatClock(ctx.rtc.now())}`;

const TOP_COMMANDS: CliCommand[] = [
  entry(
    'poweroff',
    'helpers-CommonCLI.cpp:194-195',
    starts('poweroff'),
    (_c, ctx) => {
      ctx.node.offline(); // `_board->powerOff()` doesn't return: the node goes dark for good
      return undefined;
    },
    { noReply: true, destructive: true },
  ),
  entry(
    'shutdown',
    'helpers-CommonCLI.cpp:194-195',
    starts('shutdown'),
    (_c, ctx) => {
      ctx.node.offline();
      return undefined;
    },
    { noReply: true, destructive: true },
  ),
  entry(
    'reboot',
    'helpers-CommonCLI.cpp:196-197',
    starts('reboot'),
    (_c, ctx) => {
      ctx.reboot(); // `_board->reboot()` doesn't return: no reply
      return undefined;
    },
    { noReply: true, destructive: true },
  ),
  entry(
    'clkreboot',
    'helpers-CommonCLI.cpp:198-201',
    starts('clkreboot'),
    (_c, ctx) => {
      ctx.reboot({ clockReset: true }); // RTC → 1715770351, then reboot
      return undefined;
    },
    { noReply: true, destructive: true },
  ),
  entry('advert.zerohop', 'helpers-CommonCLI.cpp:202-205', word('advert.zerohop'), (_c, ctx) => {
    ctx.node.advert({ flood: false, delay: CLI_ADVERT_DELAY_MS });
    return 'OK - zerohop advert sent';
  }),
  entry('advert', 'helpers-CommonCLI.cpp:206-209', starts('advert'), (_c, ctx) => {
    ctx.node.advert({ flood: true, delay: CLI_ADVERT_DELAY_MS });
    return 'OK - Advert sent';
  }),
  entry('clock sync', 'helpers-CommonCLI.cpp:210-219', starts('clock sync'), (_c, ctx) => {
    const curr = ctx.rtc.now();
    if (ctx.senderTimestamp > curr) {
      ctx.rtc.set(u32(ctx.senderTimestamp + 1)); // :213
      return clockSet(ctx);
    }
    return 'ERR: clock cannot go backwards'; // :218
  }),
  notImpl('start ota', 'helpers-CommonCLI.cpp:220-223', starts('start ota')),
  entry('clock', 'helpers-CommonCLI.cpp:224-227', starts('clock'), (_c, ctx) => formatClock(ctx.rtc.now())),
  entry('time', 'helpers-CommonCLI.cpp:228-238', starts('time '), (c, ctx) => {
    const secs = fwAtoi(c.slice(5)); // :229
    if (secs > ctx.rtc.now()) {
      ctx.rtc.set(secs);
      return clockSet(ctx);
    }
    return '(ERR: clock cannot go backwards)'; // :237
  }),
  entry('neighbors', 'helpers-CommonCLI.cpp:239-240', starts('neighbors'), (_c, ctx) =>
    formatNeighborsReply(ctx.state, ctx.rtc.now()),
  ),
  entry('neighbor.remove', 'helpers-CommonCLI.cpp:241-251', starts('neighbor.remove '), (c, ctx) => {
    const hex = c.slice(16);
    const hexLen = Math.min(hex.length, PUB_KEY_SIZE * 2); // :244
    const key = fwFromHex(hex, Math.trunc(hexLen / 2)); // :245-246
    if (!key) return 'ERR: bad pubkey';
    removeNeighbours(ctx.state, key); // :247 (an empty key matches every slot, like memcmp(…, 0))
    return 'OK';
  }),
  entry('tempradio', 'helpers-CommonCLI.cpp:252-266', starts('tempradio '), (c) => {
    const parts = parseTextParts(c.slice(10), 5); // :253-255
    const freq = parts.length > 0 ? cStrtof(parts[0] as string).value : 0;
    const bw = parts.length > 1 ? cStrtof(parts[1] as string).value : 0;
    const sf = parts.length > 2 ? u8(cAtoi(parts[2] as string)) : 0;
    const cr = parts.length > 3 ? u8(cAtoi(parts[3] as string)) : 0;
    const mins = parts.length > 4 ? cAtoi(parts[4] as string) : 0;
    if (freq >= 150 && freq <= 2500 && sf >= 5 && sf <= 12 && cr >= 5 && cr <= 8 && bw >= 7 && bw <= 500 && mins > 0) {
      // applyTempRadioParams: no RF in the mock, the temporary params have no effect
      return `OK - temp params for ${mins} mins`;
    }
    return 'Error, invalid params';
  }),
  entry(
    'password',
    'helpers-CommonCLI.cpp:267-272',
    starts('password '),
    (c, ctx) => {
      const pw = fwStrncpyBytes(c.slice(9), 16); // :269 sizeof(password), a byte cut
      const { prefs, profile } = ctx.state;
      // fw-1.19: helpers-CommonCLI.cpp:273-275 must differ from the guest and (set) read-only passwords
      if (
        profile.readOnlyPassword !== false &&
        (pw === prefs.guestPassword || (prefs.roPassword !== '' && pw === prefs.roPassword))
      ) {
        return 'Error, must differ from guest and ro passwords';
      }
      prefs.password = pw;
      savePrefs(ctx.state);
      return `password now: ${prefs.password}`; // :271-272
    },
    { destructive: true },
  ),
  entry('clear stats', 'helpers-CommonCLI.cpp:273-275', starts('clear stats'), (_c, ctx) => {
    // MyMesh::clearStats (fw: simple_repeater-MyMesh.cpp:1192-1196): radio + Dispatcher + tables counters
    const mesh = ctx.repeater.mesh as unknown as { resetStats?: () => void };
    if (typeof mesh.resetStats === 'function') mesh.resetStats();
    else {
      const stats = ctx.repeater.stats as MeshStats;
      for (const k of Object.keys(stats) as (keyof MeshStats)[]) if (k !== 'lastSnr' && k !== 'lastRssi') stats[k] = 0;
    }
    ctx.state.errFlags = 0; // Dispatcher::resetStats (fw: Dispatcher.h:190-193)
    return '(OK - stats reset)';
  }),
];

// ---------------------------------------------------------------------------------------------
// 3b. get <key> (fw: helpers-CommonCLI.cpp:701-835); `config` = command + 4
// ---------------------------------------------------------------------------------------------

function get(key: string, fw: string, run: (ctx: CliContext, config: string) => string, flags?: CliFlags): CliCommand {
  const match: Match = flags?.serialOnly
    ? (c, ctx) => serial(ctx) && c.startsWith(`get ${key}`)
    : (c) => c.startsWith(`get ${key}`);
  return entry(`get ${key}`, `helpers-CommonCLI.cpp:${fw}`, match, (c, ctx) => run(ctx, c.slice(4)), flags);
}

const LOOP_DETECT_NAMES = ['off', 'minimal', 'moderate', 'strict'] as const; // fw: helpers-CommonCLI.h:20-23

const GET_COMMANDS: CliCommand[] = [
  get('allow.read.only', '703-704', (ctx) => `> ${ctx.state.prefs.allowReadOnly ? 'on' : 'off'}`),
  get('flood.advert.interval', '705-706', (ctx) => `> ${u8(ctx.state.prefs.floodAdvertInterval)}`),
  get('advert.interval', '707-708', (ctx) => `> ${u8(ctx.state.prefs.advertInterval) * 2}`),
  entry(
    'get advert.loc',
    'fw-1.19: helpers-CommonCLI.cpp:706-719',
    (c, ctx) => ctx.state.profile.advertLocCommands !== false && c.startsWith('get advert.loc'),
    (_c, ctx) => advertLocReply(ctx.state.prefs.advertLocPolicy),
  ),
  get('guest.password', '709-710', (ctx) => `> ${ctx.state.prefs.guestPassword}`),
  entry(
    'get ro.password',
    'fw-1.19: helpers-CommonCLI.cpp:722-723',
    (c, ctx) => ctx.state.profile.readOnlyPassword !== false && c.startsWith('get ro.password'),
    (_c, ctx) => `> ${ctx.state.prefs.roPassword}`,
  ),
  get('prv.key', '711-715', (ctx) => `> ${fwToHex(exportPrivateKey(ctx.node.identity, PRV_KEY_SIZE))}`, {
    serialOnly: true,
  }),
  get('name', '716-717', (ctx) => `> ${ctx.state.prefs.nodeName}`),
  get('repeat', '718-719', (ctx) => `> ${ctx.state.prefs.disableFwd ? 'off' : 'on'}`),
  get('lat', '720-721', (ctx) => `> ${ftoa(ctx.state.prefs.nodeLat)}`),
  get('lon', '722-723', (ctx) => `> ${ftoa(ctx.state.prefs.nodeLon)}`),
  get('flood.max.advert', '724-725', (ctx) => `> ${u8(ctx.state.prefs.floodMaxAdvert)}`),
  get('flood.max.unscoped', '726-727', (ctx) => `> ${u8(ctx.state.prefs.floodMaxUnscoped)}`),
  get('flood.max', '728-729', (ctx) => `> ${u8(ctx.state.prefs.floodMax)}`),
  get('owner.info', '730-739', (ctx) => {
    // '\n' back to '|', reply capped at 159 bytes (:735)
    let out = '> ';
    for (const ch of ctx.state.prefs.ownerInfo) {
      if (byteLength(out) >= 159) break;
      out += ch === '\n' ? '|' : ch;
    }
    return out;
  }),
  get('loop.detect', '740-749', (ctx) => `> ${LOOP_DETECT_NAMES[ctx.state.prefs.loopDetect] ?? 'strict'}`),
  get('public.key', '750-752', (ctx) => `> ${fwToHex(ctx.node.publicKey)}`),
  get('role', '753-754', (ctx) => `> ${ctx.state.profile.role}`),
  get('bridge.type', '755-764', () => '> none'), // no WITH_RS232_BRIDGE / WITH_ESPNOW_BRIDGE
  get('bootloader.ver', '783-793', () => 'Error: unsupported'), // not NRF52_PLATFORM
  get('adc.multiplier', '794-800', () => 'Error: unsupported'), // MainBoard::getAdcMultiplier() = 0 (fw: MeshCore.h:50)
  get('pwrmgt.support', '802-807', () => '> unsupported'), // no NRF52_POWER_MANAGEMENT
  get('pwrmgt.source', '808-813', () => 'ERROR: Power management not supported'),
  // MainBoard::getResetReasonString / getShutdownReasonString defaults (fw: MeshCore.h:84, :86)
  get('pwrmgt.bootreason', '814-817', () => '> Reset: Not available; Shutdown: Not available'),
  get('pwrmgt.bootmv', '818-823', () => 'ERROR: Power management not supported'),
  get('extra.sf', '824-831', () => 'No extra SF configured'), // extra_sf[] never set without USE_LR2021
  entry('get', 'helpers-CommonCLI.cpp:276-277, :832-834', starts('get '), (c) => `??: ${c.slice(4)}`),
];

// ---------------------------------------------------------------------------------------------
// 3c. set <key> <value> (fw: helpers-CommonCLI.cpp:486-699); `config` = command + 4
// ---------------------------------------------------------------------------------------------

function set(key: string, fw: string, run: (ctx: CliContext, value: string) => string, flags?: CliFlags): CliCommand {
  const lit = `set ${key} `;
  const match: Match = flags?.serialOnly ? (c, ctx) => serial(ctx) && c.startsWith(lit) : (c) => c.startsWith(lit);
  return entry(`set ${key}`, `helpers-CommonCLI.cpp:${fw}`, match, (c, ctx) => run(ctx, c.slice(lit.length)), flags);
}

/** `isValidName` (fw: helpers-CommonCLI.cpp:22-28). */
const isValidName = (n: string) => !/[[\]\\:,?*]/.test(n);

const SET_COMMANDS: CliCommand[] = [
  set('allow.read.only', '489-492', (ctx, v) => {
    ctx.state.prefs.allowReadOnly = v.startsWith('on');
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('flood.advert.interval', '493-502', (ctx, v) => {
    const hours = fwAtoi(v) | 0; // `int hours = _atoi(...)`
    if ((hours > 0 && hours < 3) || hours > 168) return 'Error: interval range is 3-168 hours';
    ctx.state.prefs.floodAdvertInterval = u8(hours); // timers are not modelled (DESIGN §17 Q3)
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('advert.interval', '503-512', (ctx, v) => {
    const mins = fwAtoi(v) | 0; // `int mins = _atoi(...)`
    if ((mins > 0 && mins < 60) || mins > 240) return 'Error: interval range is 60-240 minutes'; // :506 MIN_LOCAL_ADVERT_INTERVAL
    ctx.state.prefs.advertInterval = u8(Math.trunc(mins / 2));
    savePrefs(ctx.state);
    return 'OK';
  }),
  entry(
    'set advert.loc',
    'fw-1.19: helpers-CommonCLI.cpp:476-491',
    (c, ctx) => ctx.state.profile.advertLocCommands !== false && c.startsWith('set advert.loc '),
    (c, ctx) => setAdvertLoc(ctx, c.slice(15)),
  ),
  set('guest.password', '513-516', (ctx, v) => {
    const pw = fwStrncpyBytes(v, 16);
    const { prefs, profile } = ctx.state;
    // fw-1.19: helpers-CommonCLI.cpp:495-497 a non-blank guest password must differ from the admin and ro passwords
    if (profile.readOnlyPassword !== false && pw !== '' && (pw === prefs.password || pw === prefs.roPassword)) {
      return 'Error, must differ from admin and ro passwords';
    }
    prefs.guestPassword = pw;
    savePrefs(ctx.state);
    return 'OK';
  }),
  entry(
    'set ro.password',
    'fw-1.19: helpers-CommonCLI.cpp:502-511',
    // `memcmp(config, "ro.password", 11) == 0 && (config[11] == 0 || config[11] == ' ')`: no value clears it
    (c, ctx) =>
      ctx.state.profile.readOnlyPassword !== false && (c === 'set ro.password' || c.startsWith('set ro.password ')),
    (c, ctx) => {
      const pw = fwStrncpyBytes(c.slice(16), 16); // :504
      const { prefs } = ctx.state;
      if (pw !== '' && (pw === prefs.password || pw === prefs.guestPassword)) {
        return 'Error, must differ from admin and guest passwords'; // :505-506
      }
      prefs.roPassword = pw; // :508 blank disables read-only logins
      savePrefs(ctx.state);
      return 'OK';
    },
  ),
  set(
    'prv.key',
    '517-529',
    (ctx, v) => {
      const prv = fwFromHex(v, PRV_KEY_SIZE); // :519
      if (!prv || !validatePrivateKey(prv)) return 'Error, bad key'; // :521, :528
      const id = createIdentityFromPrivateKey(prv); // :522-523
      ctx.node.pendingIdentity = id; // :524 saveIdentity — `RepeaterNode.reboot()` loads it
      return `OK, reboot to apply! New pubkey: ${fwToHex(id.publicKey)}`; // :525-526
    },
    { rebootRequired: true, destructive: true },
  ),
  set('name', '530-537', (ctx, v) => {
    if (!isValidName(v)) return 'Error, bad chars';
    ctx.state.prefs.nodeName = fwStrncpy(v, 32); // sizeof(node_name)
    ctx.node.name = ctx.state.prefs.nodeName; // keep node.name in sync (adverts use prefs.nodeName)
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('repeat', '538-541', (ctx, v) => {
    ctx.state.prefs.disableFwd = v.startsWith('off');
    savePrefs(ctx.state);
    return ctx.state.prefs.disableFwd ? 'OK - repeat is now OFF' : 'OK - repeat is now ON';
  }),
  set('lat', '542-545', (ctx, v) => {
    ctx.state.prefs.nodeLat = cAtof(v); // double; adverts take it from the prefs (advert_loc_policy)
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('lon', '546-549', (ctx, v) => {
    ctx.state.prefs.nodeLon = cAtof(v);
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('flood.max.unscoped', '550-558', (ctx, v) => {
    const m = u8(cAtoi(v)); // uint8_t m = atoi(...) — 300 wraps to 44 and is accepted, like firmware
    if (m > 64) return 'Error, max 64';
    ctx.state.prefs.floodMaxUnscoped = m;
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('flood.max.advert', '559-567', (ctx, v) => {
    const m = u8(cAtoi(v));
    if (m > 64) return 'Error, max 64';
    ctx.state.prefs.floodMaxAdvert = m;
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('flood.max', '568-576', (ctx, v) => {
    const m = u8(cAtoi(v));
    if (m > 64) return 'Error, max 64';
    ctx.state.prefs.floodMax = m;
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('owner.info', '577-586', (ctx, v) => {
    ctx.state.prefs.ownerInfo = fwStrncpy(v.replace(/\|/g, '\n'), 120); // '|' → '\n', sizeof(owner_info)
    savePrefs(ctx.state);
    return 'OK';
  }),
  set('loop.detect', '587-606', (ctx, v) => {
    const mode = LOOP_DETECT_NAMES.findIndex((n) => v.startsWith(n)); // memcmp prefix, in firmware order
    if (mode < 0) return 'Error, must be: off, minimal, moderate, or strict';
    ctx.state.prefs.loopDetect = mode;
    savePrefs(ctx.state);
    return 'OK';
  }),
  set(
    'freq',
    '607-610',
    (ctx, v) => {
      ctx.state.prefs.freq = f32(cAtof(v));
      savePrefs(ctx.state);
      return 'OK - reboot to apply';
    },
    { serialOnly: true, rebootRequired: true },
  ),
  set('adc.multiplier', '660-672', (ctx, v) => {
    void cAtof(v);
    ctx.state.prefs.adcMultiplier = 0; // MainBoard::setAdcMultiplier → false (fw: MeshCore.h:49): reset to 0
    return 'Error: unsupported';
  }),
  entry(
    'set',
    'helpers-CommonCLI.cpp:278-279, :695-698',
    starts('set '),
    (c) => `unknown config: ${fwStrncpyBytes(c.slice(4), 160 - 17)}`, // :696-697
  ),
];

// ---------------------------------------------------------------------------------------------
// 3d. the rest of CommonCLI (fw: helpers-CommonCLI.cpp:280-483)
// ---------------------------------------------------------------------------------------------

/**
 * `sensor list [start]` (fw: helpers-CommonCLI.cpp:319-343): entries while fewer than 134 bytes were written.
 * fw-1.19 (profile `sensorListPaging`, fw-1.19: helpers-CommonCLI.cpp:327-359): an entry goes on the page only when it
 * fits in the 160-byte reply minus 16 bytes kept for "... next:N"; a first entry that does not fit is cut and the next
 * page starts after it.
 */
function sensorList(c: string, ctx: CliContext): string {
  const settings = [...ctx.state.sensorSettings];
  const end = settings.length;
  const start = c.length > 11 ? fwAtoi(c.slice(12)) : 0;
  if (start >= end) return 'no custom var';
  let out = `${end} vars\n`;
  let i = start;
  if (ctx.state.profile.sensorListPaging === false) {
    for (; i < end && byteLength(out) < 134; i++) {
      const [name, value] = settings[i] as [string, string];
      out += `${name}=${value}\n`;
    }
    return i < end ? `${out}... next:${i}` : out.slice(0, -1); // :338-342
  }
  const replyMax = 160; // fw-1.19: :337
  const nextReserve = 16; // fw-1.19: :338
  for (; i < end; i++) {
    const [name, value] = settings[i] as [string, string];
    const line = `${name}=${value}\n`;
    const room = replyMax - nextReserve - byteLength(out); // :347
    const need = byteLength(line); // :348
    if (need >= room && i > start) break; // :349 continue on the next page
    out += fwStrncpyBytes(line, room); // :350 snprintf(dp, room, …): a single oversized entry is truncated
    if (need >= room) {
      i++; // :352
      break;
    }
  }
  if (i < end) return out + fwStrncpyBytes(`... next:${i}`, replyMax - byteLength(out)); // :354-355
  return out.endsWith('\n') ? out.slice(0, -1) : out; // :356-357
}

/** `get advert.loc` / bare `gps advert` reply (fw-1.19: helpers-CommonCLI.cpp:707-719, :373-385). */
function advertLocReply(policy: number): string {
  switch (policy) {
    case 0:
      return '> none'; // ADVERT_LOC_NONE (fw-1.19: helpers-CommonCLI.h:17)
    case 2:
      return '> prefs'; // ADVERT_LOC_PREFS
    case 1:
      return '> share'; // ADVERT_LOC_SHARE
  }
  return 'Error, invalid policy';
}

/** `set advert.loc <policy>` / `gps advert <policy>` (fw-1.19: helpers-CommonCLI.cpp:476-491, :386-400). */
function setAdvertLoc(ctx: CliContext, value: string): string {
  const policy = value.startsWith('none') ? 0 : value.startsWith('share') ? 1 : value.startsWith('prefs') ? 2 : -1;
  if (policy < 0) return 'Error, invalid policy';
  ctx.state.prefs.advertLocPolicy = policy;
  savePrefs(ctx.state);
  return 'OK';
}

/**
 * The `gps …` commands, one entry per firmware name, answering per profile (`gpsPrefsCli`):
 * - fw-1.19: `CommonGpsPrefs::handleCommand` (fw-1.19: helpers-CommonGpsPrefs.cpp:81-319, called before `region`,
 *   fw-1.19: helpers-CommonCLI.cpp:360-361) on a board without a LocationProvider — "Error, gps provider not found" /
 *   "Error, gps toggle not found"; `gps period` reads the saved period (`gps_period`, which nothing can set without a
 *   provider: 0) and `gps period <v>` validates the value first (:198-209); then the ENV_INCLUDE_GPS `gps setloc` /
 *   `gps advert` (fw-1.19: helpers-CommonCLI.cpp:364-401). No GPS_GUARD build: `gps guard` / `gps fence` / `gps ref`
 *   match nothing (→ "Unknown command").
 * - fw-1.18: the ENV_INCLUDE_GPS branches (fw: helpers-CommonCLI.cpp:346-437; the catch-all `gps` is a prefix match),
 *   answered `mock: not implemented` (no LocationProvider model).
 * The two chains match disjoint texts with `region`, so one position in the table serves both orders.
 */
const gpsPrefs = (ctx: CliContext) => ctx.state.profile.gpsPrefsCli !== false;
const GPS_NOT_FOUND = 'Error, gps provider not found'; // fw-1.19: helpers-CommonGpsPrefs.cpp:92 etc.
const GPS_TOGGLE_NOT_FOUND = 'Error, gps toggle not found'; // fw-1.19: helpers-CommonGpsPrefs.cpp:176, :184

function gpsEntry(
  name: string,
  fw: string,
  fw118: Match | undefined,
  fw119: Match | undefined,
  run119: (c: string, ctx: CliContext) => string,
): CliCommand {
  return entry(
    name,
    fw,
    (c, ctx) => (gpsPrefs(ctx) ? (fw119?.(c, ctx) ?? false) : (fw118?.(c, ctx) ?? false)),
    (c, ctx) => (gpsPrefs(ctx) ? run119(c, ctx) : ctx.notImplemented(c)),
  );
}

const either =
  (a: Match, b: Match): Match =>
  (c, ctx) =>
    a(c, ctx) || b(c, ctx);

const GPS_COMMANDS: CliCommand[] = [
  gpsEntry('gps once', 'fw-1.19: helpers-CommonGpsPrefs.cpp:147-173', undefined, starts('gps once'), () => GPS_NOT_FOUND),
  gpsEntry(
    'gps on',
    'helpers-CommonCLI.cpp:347-354; fw-1.19: helpers-CommonGpsPrefs.cpp:174-181',
    starts('gps on'),
    starts('gps on'),
    () => GPS_TOGGLE_NOT_FOUND,
  ),
  gpsEntry(
    'gps off',
    'helpers-CommonCLI.cpp:355-362; fw-1.19: helpers-CommonGpsPrefs.cpp:182-189',
    starts('gps off'),
    starts('gps off'),
    () => GPS_TOGGLE_NOT_FOUND,
  ),
  gpsEntry(
    'gps period',
    'fw-1.19: helpers-CommonGpsPrefs.cpp:190-209',
    undefined,
    either(exact('gps period'), starts('gps period ')),
    (c) => {
      if (c === 'gps period') return '> 0 (continuous)'; // :190-197 saved gps_period 0
      return parseGpsDuration(c.slice(11)) === undefined ? 'Error, invalid gps period' : GPS_NOT_FOUND; // :198-209
    },
  ),
  gpsEntry(
    'gps firstfix',
    'fw-1.19: helpers-CommonGpsPrefs.cpp:210-234',
    undefined,
    either(exact('gps firstfix'), starts('gps firstfix ')),
    () => GPS_NOT_FOUND, // :212-213, :224-225 the provider is checked first
  ),
  gpsEntry(
    'gps sync',
    'helpers-CommonCLI.cpp:363-370; fw-1.19: helpers-CommonGpsPrefs.cpp:235-244',
    starts('gps sync'),
    starts('gps sync'),
    () => GPS_NOT_FOUND,
  ),
  gpsEntry(
    'gps fix_stats',
    'fw-1.19: helpers-CommonGpsPrefs.cpp:245-260',
    undefined,
    exact('gps fix_stats'),
    () => GPS_NOT_FOUND,
  ),
  gpsEntry('gps fix', 'fw-1.19: helpers-CommonGpsPrefs.cpp:118-146', undefined, exact('gps fix'), () => GPS_NOT_FOUND),
  gpsEntry(
    'gps diag',
    'helpers-CommonCLI.cpp:371-384; fw-1.19: helpers-CommonGpsPrefs.cpp:308-318',
    exact('gps diag'),
    exact('gps diag'),
    () => GPS_NOT_FOUND,
  ),
  // ENV_INCLUDE_GPS in both releases; `_sensors->node_lat/lon` (the SensorManager location) is not modelled
  notImpl('gps setloc', 'helpers-CommonCLI.cpp:385-389; fw-1.19: helpers-CommonCLI.cpp:365-370', starts('gps setloc')),
  gpsEntry(
    'gps advert',
    'helpers-CommonCLI.cpp:390-419; fw-1.19: helpers-CommonCLI.cpp:371-400',
    starts('gps advert'),
    starts('gps advert'),
    (c, ctx) => (c.length === 10 ? advertLocReply(ctx.state.prefs.advertLocPolicy) : setAdvertLoc(ctx, c.slice(11))),
  ),
  gpsEntry(
    'gps',
    'helpers-CommonCLI.cpp:420-437; fw-1.19: helpers-CommonGpsPrefs.cpp:82-117',
    starts('gps'), // fw-1.18 catch-all `memcmp(command, "gps", 3)`
    exact('gps'),
    () => GPS_NOT_FOUND,
  ),
];

/**
 * `parseDuration` (fw-1.19: helpers-CommonGpsPrefs.cpp:68-79): `strtoul` (leading white space and a sign allowed; no
 * digits → the end stays at the start) then an optional `s|m|h|d` suffix, nothing after it, non-empty text.
 * Undefined = invalid.
 */
function parseGpsDuration(text: string): number | undefined {
  let j = 0;
  while (j < text.length && /[ \t\n\v\f\r]/.test(text[j] as string)) j++;
  let k = j;
  if (text[k] === '+' || text[k] === '-') k++;
  let d = k;
  while (d < text.length && (text[d] as string) >= '0' && (text[d] as string) <= '9') d++;
  const end = d > k ? d : 0; // :70 strtoul
  const value = d > k ? (text[j] === '-' ? -Number(text.slice(k, d)) : Number(text.slice(k, d))) : 0;
  const unit = text[end];
  const mult = unit === 'm' ? 60 : unit === 'h' ? 3600 : unit === 'd' ? 86400 : 1; // :71-75
  const rest = mult > 1 || unit === 's' ? end + 1 : end; // :76
  if (text === '' || rest !== text.length) return undefined; // :77
  return u32(value * mult); // :78
}

const statsCore = (ctx: CliContext) =>
  // StatsFormatHelper::formatCoreStats (fw: helpers-StatsFormatHelper.h:7-19); uptime = millis since boot
  `{"battery_mv":${ctx.state.battMv & 0xffff},"uptime_secs":${Math.floor((ctx.clock.now() - ctx.state.bootedAt) / 1000)},"errors":${ctx.state.errFlags & 0xffff},"queue_len":0}`;

const statsRadio = (ctx: CliContext) => {
  // StatsFormatHelper::formatRadioStats (fw: helpers-StatsFormatHelper.h:21-35)
  const s = ctx.repeater.stats;
  return `{"noise_floor":${i16(ctx.state.noiseFloor)},"last_rssi":${i16(s.lastRssi)},"last_snr":${f32(s.lastSnr).toFixed(2)},"tx_air_secs":${Math.floor(ctx.state.txAirMs / 1000)},"rx_air_secs":${Math.floor(ctx.state.rxAirMs / 1000)}}`;
};

const statsPackets = (ctx: CliContext) => {
  // StatsFormatHelper::formatPacketStats (fw: helpers-StatsFormatHelper.h:37-54)
  const s = ctx.repeater.stats;
  return `{"recv":${s.rawRecv},"sent":${s.rawSent},"flood_tx":${s.sentFlood},"direct_tx":${s.sentDirect},"flood_rx":${s.recvFlood},"direct_rx":${s.recvDirect},"recv_errors":${s.recvErrors}}`;
};

const serialWord =
  (lit: string): Match =>
  (c, ctx) =>
    serial(ctx) && word(lit)(c, ctx);

const REST_COMMANDS: CliCommand[] = [
  notImpl('erase', 'helpers-CommonCLI.cpp:280-282', (c, ctx) => serial(ctx) && c === 'erase', {
    serialOnly: true,
    destructive: true,
  }),
  entry(
    'ver',
    'helpers-CommonCLI.cpp:283-284',
    starts('ver'),
    (_c, ctx) => `${ctx.state.profile.fwVersion} (Build: ${ctx.state.profile.buildDate})`,
  ),
  entry('board', 'helpers-CommonCLI.cpp:285-286', starts('board'), (_c, ctx) => ctx.state.profile.manufacturer),
  entry(
    'power',
    'helpers-CommonCLI.cpp:287-299',
    (c, ctx) => c === 'power' && ctx.state.profile.powerCommand !== false, // fw-1.17: no `power` (RepeaterProfile)
    // MainBoard defaults: no USB / solar detection ("n/a"), not externally powered, no charger (fw: MeshCore.h:70-80)
    (_c, ctx) => `batt:${ctx.state.battMv & 0xffff} mV usb:n/a solar_chg:n/a ext:no charger:no`,
  ),
  entry('sensor get', 'helpers-CommonCLI.cpp:300-307', starts('sensor get '), (c, ctx) => {
    const val = ctx.state.sensorSettings.get(c.slice(11));
    return val !== undefined ? `> ${val}` : 'null';
  }),
  entry('sensor set', 'helpers-CommonCLI.cpp:308-318', starts('sensor set '), (c, ctx) => {
    const parts = parseTextParts(c.slice(11), 2, ' ');
    const key = parts.length > 0 ? (parts[0] as string) : '';
    const value = parts.length > 1 ? (parts[1] as string) : 'null';
    if (!ctx.state.sensorSettings.has(key)) return "can't find custom var"; // setSettingValue → false
    ctx.state.sensorSettings.set(key, value);
    return 'ok';
  }),
  entry('sensor list', 'helpers-CommonCLI.cpp:319-343', starts('sensor list'), sensorList),
  ...GPS_COMMANDS, // fw-1.19: helpers-CommonCLI.cpp:360-401; fw: helpers-CommonCLI.cpp:346-437 (after `region`)
  ...REGION_COMMANDS,
  entry(
    'powersaving on',
    'helpers-CommonCLI.cpp:439-452',
    starts('powersaving on'),
    saving((_c, ctx) => {
      ctx.state.prefs.powersavingEnabled = true; // ESP32 && !WITH_BRIDGE branch (:444-447)
      return 'on - After 2 minutes';
    }),
  ),
  entry(
    'powersaving off',
    'helpers-CommonCLI.cpp:453-456',
    starts('powersaving off'),
    saving((_c, ctx) => {
      ctx.state.prefs.powersavingEnabled = false;
      return 'off';
    }),
  ),
  entry('powersaving', 'helpers-CommonCLI.cpp:457-462', starts('powersaving'), (_c, ctx) =>
    ctx.state.prefs.powersavingEnabled ? 'on' : 'off',
  ),
  // The packet log file is not modelled: start/stop/erase only reply (fw: simple_repeater-MyMesh.h:207-215).
  entry('log start', 'helpers-CommonCLI.cpp:463-465', starts('log start'), () => '   logging on'),
  entry('log stop', 'helpers-CommonCLI.cpp:466-468', starts('log stop'), () => '   logging off'),
  entry('log erase', 'helpers-CommonCLI.cpp:469-471', starts('log erase'), () => '   log erased'),
  entry(
    'log',
    'helpers-CommonCLI.cpp:472-474',
    (c, ctx) => serial(ctx) && c.startsWith('log'),
    () => '   EOF',
    {
      serialOnly: true,
    },
  ),
  entry('stats-packets', 'helpers-CommonCLI.cpp:475-476', serialWord('stats-packets'), (_c, ctx) => statsPackets(ctx), {
    serialOnly: true,
  }),
  entry('stats-radio', 'helpers-CommonCLI.cpp:477-478', serialWord('stats-radio'), (_c, ctx) => statsRadio(ctx), {
    serialOnly: true,
  }),
  entry('stats-core', 'helpers-CommonCLI.cpp:479-480', serialWord('stats-core'), (_c, ctx) => statsCore(ctx), {
    serialOnly: true,
  }),
];

/**
 * The ordered command table (firmware branch order). Every CommonCLI / CommonRadioPrefs / simple_repeater command
 * of a non-bridge, non-LR2021 build appears here — implemented, or flagged `notImplemented`.
 */
export const COMMAND_TABLE: readonly CliCommand[] = Object.freeze([
  ...REPEATER_COMMANDS,
  ...RADIO_COMMANDS,
  ...TOP_COMMANDS,
  ...GET_COMMANDS,
  ...SET_COMMANDS,
  ...REST_COMMANDS,
]);
