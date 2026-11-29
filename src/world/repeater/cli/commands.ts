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
 * the GPS commands (`ENV_INCLUDE_GPS`), `start ota` and `erase` are flagged `notImplemented`.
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
  fwToHex,
  i16,
  parseTextParts,
  u8,
  u32,
} from './format.js';
import { savePrefs } from './prefs.js';
import { RADIO_PREFS_COMMANDS, runRadioPrefsCommand } from './radioPrefs.js';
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

const RADIO_COMMANDS: CliCommand[] = RADIO_PREFS_COMMANDS.map((rc) =>
  entry(
    rc.name,
    `upstream src/helpers/CommonRadioPrefs.cpp ${rc.fw.replace('crp:', ':')} @ repeater-v1.18.0`,
    (c) => rc.match(c),
    (c, ctx) => {
      const r = runRadioPrefsCommand(c, ctx.state.prefs);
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
    saving((c, ctx) => {
      ctx.state.prefs.password = fwStrncpy(c.slice(9), 16); // :269 sizeof(password)
      return `password now: ${ctx.state.prefs.password}`; // :271-272
    }),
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
  get('guest.password', '709-710', (ctx) => `> ${ctx.state.prefs.guestPassword}`),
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
  set('guest.password', '513-516', (ctx, v) => {
    ctx.state.prefs.guestPassword = fwStrncpy(v, 16);
    savePrefs(ctx.state);
    return 'OK';
  }),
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
    (c) => `unknown config: ${fwStrncpy(c.slice(4), 160 - 17)}`, // :696-697
  ),
];

// ---------------------------------------------------------------------------------------------
// 3d. the rest of CommonCLI (fw: helpers-CommonCLI.cpp:280-483)
// ---------------------------------------------------------------------------------------------

/** `sensor list [start]` (fw: helpers-CommonCLI.cpp:319-343). */
function sensorList(c: string, ctx: CliContext): string {
  const settings = [...ctx.state.sensorSettings];
  const end = settings.length;
  const start = c.length > 11 ? fwAtoi(c.slice(12)) : 0;
  if (start >= end) return 'no custom var';
  let out = `${end} vars\n`;
  let i = start;
  for (; i < end && byteLength(out) < 134; i++) {
    const [name, value] = settings[i] as [string, string];
    out += `${name}=${value}\n`;
  }
  return i < end ? `${out}... next:${i}` : out.slice(0, -1); // :338-342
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
  ...REGION_COMMANDS,
  // ENV_INCLUDE_GPS builds only (fw: helpers-CommonCLI.cpp:346-438): the mock has no LocationProvider
  notImpl('gps on', 'helpers-CommonCLI.cpp:347-354', starts('gps on')),
  notImpl('gps off', 'helpers-CommonCLI.cpp:355-362', starts('gps off')),
  notImpl('gps sync', 'helpers-CommonCLI.cpp:363-370', starts('gps sync')),
  notImpl('gps diag', 'helpers-CommonCLI.cpp:371-384', exact('gps diag')),
  notImpl('gps setloc', 'helpers-CommonCLI.cpp:385-389', starts('gps setloc')),
  notImpl('gps advert', 'helpers-CommonCLI.cpp:390-419', starts('gps advert')),
  notImpl('gps', 'helpers-CommonCLI.cpp:420-437', starts('gps')),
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
