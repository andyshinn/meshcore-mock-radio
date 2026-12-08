/**
 * Repeater CLI golden replies (copied from firmware, cited), get/set round-trips over the shared prefs, flags,
 * serial-only gating, overrides and the remote CLI_DATA path. Cites: `cli:` = docs/firmware/helpers-CommonCLI.cpp,
 * `rpt:` = docs/firmware/simple_repeater-MyMesh.cpp, `crp:` = upstream src/helpers/CommonRadioPrefs.cpp @
 * repeater-v1.18.0.
 */
import { describe, expect, it } from 'vitest';
import { PERM_ACL, TXT_TYPE } from '../../../src/constants/packet.js';
import { createIdentity, exportPrivateKey } from '../../../src/crypto/identity.js';
import { createPrng } from '../../../src/util/prng.js';
import {
  CLI_COMMANDS,
  cAtoi,
  ftoa,
  ftoa3,
  fwAtoi,
  handleRadioPrefsCommand,
  parseTextParts,
  type RadioPrefsTarget,
} from '../../../src/world/repeater/cli/index.js';
import { collectRepeaterStats } from '../../../src/world/repeater/requests.js';
import { gpsSensorSettings, sensorSettingsFromRecord } from '../../../src/world/sensorSettings.js';
import type { RepeaterOptions } from '../../../src/world/types.js';
import { setupRepeater, TestClient } from './helpers.js';

/** 2026-01-01T00:00:00Z — the VirtualClock default start. */
const T0 = 1_767_225_600;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, '0')).join('');

function rig(opts: RepeaterOptions = {}) {
  const h = setupRepeater(opts);
  const cli = (text: string, senderTimestamp = 0) => h.rpt.cli(text, { senderTimestamp });
  return { ...h, cli };
}

/** Run `[command, expected reply]` pairs in order on one repeater (console). */
function script(pairs: [string, string | undefined][], opts: RepeaterOptions = {}) {
  const r = rig(opts);
  for (const [cmd, want] of pairs) expect(r.cli(cmd), cmd).toBe(want);
  return r;
}

describe('clock and time (cli:210-238)', () => {
  it('clock prints the RTC as "%02d:%02d - %d/%d/%d UTC" (cli:224-227)', () => {
    const r = rig();
    expect(r.cli('clock')).toBe('00:00 - 1/1/2026 UTC');
    r.rpt.rtc.set(Date.UTC(2026, 2, 5, 4, 9, 59) / 1000);
    expect(r.cli('clock')).toBe('04:09 - 5/3/2026 UTC');
  });

  it('clock sync takes the sender timestamp + 1, never backwards (cli:210-219)', () => {
    const r = rig();
    expect(r.cli('clock sync')).toBe('ERR: clock cannot go backwards'); // console: sender_timestamp 0
    const ts = T0 + 13 * 3600 + 7 * 60;
    expect(r.cli('clock sync', ts)).toBe('OK - clock set: 13:07 - 1/1/2026 UTC');
    expect(r.rpt.rtc.now()).toBe(ts + 1);
    expect(r.cli('clock sync', ts)).toBe('ERR: clock cannot go backwards');
  });

  it('time <epoch> only moves forward; its error is parenthesised (cli:228-238)', () => {
    const r = rig();
    expect(r.cli('time 1767225500')).toBe('(ERR: clock cannot go backwards)');
    expect(r.cli('time 1798761600')).toBe('OK - clock set: 00:00 - 1/1/2027 UTC');
    expect(r.rpt.rtc.now()).toBe(1_798_761_600);
    expect(r.cli('time -5')).toBe('(ERR: clock cannot go backwards)'); // _atoi: digits only → 0 (cli:13-20)
    expect(r.cli('time')).toBe('Unknown command'); // needs "time " (cli:228)
  });
});

describe('identity and board (cli:283-299, :750-754)', () => {
  it('ver / board / power / role / public.key', () => {
    const r = rig({ battMv: 4020 });
    expect(r.cli('ver')).toBe('v1.18.0 (Build: 15 Oct 2026)');
    expect(r.cli('verbose')).toBe('v1.18.0 (Build: 15 Oct 2026)'); // memcmp(command, "ver", 3)
    expect(r.cli('board')).toBe('Mock Repeater');
    expect(r.cli('power')).toBe('batt:4020 mV usb:n/a solar_chg:n/a ext:no charger:no');
    expect(r.cli('powerx')).toBe('Unknown command'); // strcmp(command, "power")
    expect(r.cli('get role')).toBe('> repeater');
    expect(r.cli('get public.key')).toBe(`> ${hex(r.rpt.publicKey)}`);
  });

  it('fw-1.17: `power` is an unknown command (added in 1.18; upstream repeater-v1.17.1 CommonCLI.cpp:272-276, :444)', () => {
    const r = setupRepeater({ battMv: 4020 }, 'fw-1.17');
    expect(r.rpt.cli('power', { senderTimestamp: 0 })).toBe('Unknown command');
    expect(r.rpt.cli('ver', { senderTimestamp: 0 })).toBe('v1.17.1 (Build: 14 Aug 2026)');
  });

  it('identity overrides show up in ver / board', () => {
    const r = rig({ fwVersion: 'v9.9.9', buildDate: 'today', manufacturer: 'Heltec V3' });
    expect(r.cli('ver')).toBe('v9.9.9 (Build: today)');
    expect(r.cli('board')).toBe('Heltec V3');
  });
});

describe('get / set over the shared prefs (cli:486-835)', () => {
  it('fresh-install values', () => {
    script([
      ['get name', '> Hilltop'],
      ['get repeat', '> on'],
      ['get lat', '> 0.0'],
      ['get allow.read.only', '> off'],
      ['get guest.password', '> '],
      ['get advert.interval', '> 2'], // advert_interval 1 (minutes / 2) (rpt:904)
      ['get flood.advert.interval', '> 47'],
      ['get flood.max', '> 64'],
      ['get flood.max.unscoped', '> 64'],
      ['get flood.max.advert', '> 8'],
      ['get owner.info', '> '],
      ['get loop.detect', '> minimal'], // fw-1.18 default (rpt:911)
      ['get bridge.type', '> none'],
      ['get bootloader.ver', 'Error: unsupported'],
      ['get adc.multiplier', 'Error: unsupported'],
      ['get pwrmgt.support', '> unsupported'],
      ['get pwrmgt.source', 'ERROR: Power management not supported'],
      ['get pwrmgt.bootreason', '> Reset: Not available; Shutdown: Not available'],
      ['get pwrmgt.bootmv', 'ERROR: Power management not supported'],
      ['get extra.sf', 'No extra SF configured'],
    ]);
  });

  it('round-trips and firmware error replies', () => {
    const r = script([
      ['set name Ridge', 'OK'],
      ['get name', '> Ridge'],
      ['set name a:b', 'Error, bad chars'], // isValidName (cli:22-28)
      ['set lat 37.7749', 'OK'],
      ['get lat', '> 37.7748985'], // StrHelper::ftoa of the float
      ['set lon -122.4194', 'OK'],
      ['get lon', '> -122.419403'],
      ['set repeat off', 'OK - repeat is now OFF'],
      ['get repeat', '> off'],
      ['set allow.read.only on', 'OK'],
      ['get allow.read.only', '> on'],
      ['set guest.password guest', 'OK'],
      ['get guest.password', '> guest'],
      ['set flood.max 32', 'OK'],
      ['get flood.max', '> 32'],
      ['set flood.max 65', 'Error, max 64'],
      ['set flood.max 300', 'OK'], // uint8_t m = atoi(…) wraps to 44 (cli:569)
      ['get flood.max', '> 44'],
      ['set flood.max.unscoped 10', 'OK'],
      ['get flood.max.unscoped', '> 10'],
      ['set flood.max.advert 3', 'OK'],
      ['get flood.max.advert', '> 3'],
      ['get advert.interval', '> 0'], // savePrefs turned the 2-minute default off (cli:162-165)
      ['set flood.advert.interval 2', 'Error: interval range is 3-168 hours'],
      ['set flood.advert.interval 169', 'Error: interval range is 3-168 hours'],
      ['set flood.advert.interval 12', 'OK'],
      ['get flood.advert.interval', '> 12'],
      ['set flood.advert.interval 0', 'OK'],
      ['set advert.interval 59', 'Error: interval range is 60-240 minutes'],
      ['set advert.interval 241', 'Error: interval range is 60-240 minutes'],
      ['set advert.interval 61', 'OK'],
      ['get advert.interval', '> 60'], // stored as minutes / 2
      ['set owner.info Ops|ops@example.com', 'OK'],
      ['get owner.info', '> Ops|ops@example.com'],
      ['set loop.detect moderate', 'OK'],
      ['get loop.detect', '> moderate'],
      ['set loop.detect bogus', 'Error, must be: off, minimal, moderate, or strict'],
      ['set adc.multiplier 1.5', 'Error: unsupported'],
      ['get foo', '??: foo'],
      ['set foo 1', 'unknown config: foo 1'],
      ['set name', 'unknown config: name'], // keys need the trailing space
    ]);
    const p = r.rpt.state.prefs;
    expect(p).toMatchObject({
      nodeName: 'Ridge',
      disableFwd: true,
      allowReadOnly: true,
      guestPassword: 'guest',
      floodMax: 44,
      floodAdvertInterval: 0,
      advertInterval: 30,
      ownerInfo: 'Ops\nops@example.com', // '|' → '\n' (cli:577-584)
      loopDetect: 2,
    });
    expect(r.rpt.name).toBe('Ridge'); // adverts carry the new name
    expect(r.rpt.disableForward).toBe(true); // the relay reads the same prefs
    expect(r.rpt.floodMax).toBe(44);
  });

  it('string prefs are truncated like StrHelper::strncpy', () => {
    const r = rig();
    expect(r.cli('set name 0123456789012345678901234567890123456789')).toBe('OK');
    expect(r.cli('get name')).toBe('> 0123456789012345678901234567890'); // char node_name[32]
    expect(r.cli('set guest.password 0123456789abcdefXYZ')).toBe('OK');
    expect(r.cli('get guest.password')).toBe('> 0123456789abcde'); // char guest_password[16]
  });

  it('radio prefs (crp:31-232)', () => {
    const r = script([
      ['get radio', '> 915.0,250,10,5'],
      ['set radio 869.525,62.5,8,8', 'OK - reboot to apply'],
      ['get radio', '> 869.5250244,62.5,8,8'],
      ['get freq', '> 869.5250244'],
      ['set radio 100,250,10,5', 'Error, invalid radio params'],
      ['get af', '> 1.0'],
      ['set af 10', 'ERROR: af must be 0-9'],
      ['set af x', 'ERROR: af must be 0-9'],
      ['set af 2.5', 'OK'],
      ['get af', '> 2.5'],
      ['get dutycycle', '> 28.6%'],
      ['set dutycycle 0.5', 'ERROR: dutycycle must be 1-100'],
      ['set dutycycle 50', 'OK - 50.0%'],
      ['get af', '> 1.0'],
      ['get tx', '> 20'],
      ['set tx -9', 'OK'],
      ['get tx', '> 247'], // uint8_t getTxPower() over int8_t tx_power_dbm
      ['set tx 22', 'OK'],
      ['get tx', '> 22'],
      ['get rxdelay', '> 0.0'],
      ['set rxdelay 21', 'Error, must be 0-20'],
      ['set rxdelay 3', 'OK'],
      ['get rxdelay', '> 3.0'],
      ['set agc.reset.interval 10', 'OK - interval rounded to 8'],
      ['get agc.reset.interval', '> 8'],
      ['set agc.reset.interval 5000', 'OK - interval rounded to 1020'],
      ['set path.hash.mode 3', 'Error, must be 0,1, or 2'],
      ['set path.hash.mode 2', 'OK'],
      ['get path.hash.mode', '> 2'],
      ['set multi.acks 1', 'OK'],
      ['get multi.acks', '> 1'],
      ['get txdelay', '> 0.5'],
      ['get direct.txdelay', '> 0.3'],
      ['set txdelay 3', 'Error, must be 0-2'],
      ['set direct.txdelay 1.5', 'OK'],
      ['get direct.txdelay', '> 1.5'],
      ['get int.thresh', '> 0'],
      ['set int.thresh 14', 'OK'],
      ['get int.thresh', '> 14'],
      ['get cad', '> off'],
      ['set cad on', 'OK'],
      ['get cad', '> on'],
      ['get radio.rxgain', '> on'],
      ['set radio.rxgain off', 'OK'],
      ['get radio.rxgain', '> off'],
    ]);
    expect(r.rpt.state.prefs).toMatchObject({ sf: 8, cr: 8, bw: 62.5, txPowerDbm: 22, pathHashMode: 2, multiAcks: 1 });
  });

  it('handleRadioPrefsCommand works over any RadioPrefsTarget (companion CLI)', () => {
    const prefs: RadioPrefsTarget = {
      freq: 869.525,
      bw: 250,
      sf: 11,
      cr: 5,
      airtimeFactor: 0,
      cadEnabled: false,
      interferenceThreshold: 0,
      rxBoostedGain: false,
      txPowerDbm: 22,
      rxDelayBase: 0,
      agcResetInterval: 0,
      pathHashMode: 0,
      multiAcks: 0,
      txDelayFactor: 0.5,
      directTxDelayFactor: 0.2,
      radioFemRxgain: 0,
      radioFemTxgain: 0,
      rxGainSupported: false,
    };
    expect(handleRadioPrefsCommand('get radio', prefs, 0)).toBe('> 869.5250244,250,11,5');
    expect(handleRadioPrefsCommand('get dutycycle', prefs, 0)).toBe('> 100.0%');
    expect(handleRadioPrefsCommand('set radio.rxgain on', prefs, 0)).toBe('Error: unsupported'); // crp:129-133
    expect(prefs.rxBoostedGain).toBe(true); // stored anyway (crp:128)
    expect(handleRadioPrefsCommand('get name', prefs, 0)).toBeUndefined(); // not a radio command (crp:231)
  });
});

describe('admin commands', () => {
  it('password echoes the (truncated) new password and login uses it (cli:267-272)', async () => {
    const r = rig();
    expect(r.cli('password secret')).toBe('password now: secret');
    expect(r.cli('password 12345678901234567890')).toBe('password now: 123456789012345'); // char password[16]
    expect(r.rpt.state.prefs.password).toBe('123456789012345');
    const c = new TestClient(r);
    c.login('123456789012345');
    await r.advance(1000);
    expect(c.reply().data[7]).toBe(PERM_ACL.ADMIN);
  });

  it('set guest.password is what guest logins check', async () => {
    const r = rig({ guestPassword: 'old' });
    expect(r.cli('set guest.password new')).toBe('OK');
    const c = new TestClient(r);
    c.login('old');
    await r.advance(1000);
    expect(c.opened()).toHaveLength(0); // wrong password → silence
    c.login('new');
    await r.advance(1000);
    expect(c.reply().data[7]).toBe(PERM_ACL.GUEST);
  });

  it('setperm / get acl (rpt:1242-1274)', () => {
    const r = rig();
    const key = createIdentity(createPrng(5)).publicKey;
    const k = hex(key);
    expect(r.cli(`setperm ${k}`)).toBe('Err - bad params');
    expect(r.cli('setperm ABC 3')).toBe('Err - bad pubkey'); // odd hex length
    expect(r.cli(`setperm ${k.slice(0, 8)} 3`)).toBe('Err - invalid params'); // non-guest needs the full key
    expect(r.cli(`setperm ${k} 3`)).toBe('OK');
    expect(r.rpt.clients.map((c) => c.permissions)).toEqual([PERM_ACL.ADMIN]);
    expect(r.cli('get acl')).toBe(`ACL:\n03 ${k}`); // the serial console output (firmware replies "")
    expect(r.cli('get acl', T0)).toBe('??: acl'); // remote: falls through to handleGetCmd
    expect(r.cli(`setperm ${k.slice(0, 8)} 0`)).toBe('OK'); // guest role deletes by prefix
    expect(r.rpt.clients).toHaveLength(0);
    expect(r.cli(`setperm ${k.slice(0, 8)} 0`)).toBe('Err - invalid params');
  });

  it('set prv.key stages a new identity; reboot applies it (cli:517-529)', async () => {
    const r = rig();
    const old = hex(r.rpt.publicKey);
    const id = createIdentity(createPrng(99));
    expect(r.cli('set prv.key 00')).toBe('Error, bad key');
    expect(r.cli(`set prv.key ${hex(exportPrivateKey(id, 64))}`)).toBe(
      `OK, reboot to apply! New pubkey: ${hex(id.publicKey)}`,
    );
    expect(hex(r.rpt.publicKey)).toBe(old);
    expect(r.cli('get prv.key')).not.toContain(hex(exportPrivateKey(id, 64)));
    expect(r.cli('reboot')).toBeUndefined();
    await r.advance(6000);
    expect(hex(r.rpt.publicKey)).toBe(hex(id.publicKey));
    expect(r.cli('get prv.key')).toBe(`> ${hex(exportPrivateKey(id, 64))}`);
  });

  it('reboot / clkreboot never reply and take the node down (cli:196-201)', async () => {
    const r = rig();
    let reboots = 0;
    r.rpt.on('reboot', () => reboots++);
    expect(r.cli('rebootnow')).toBeUndefined(); // memcmp(command, "reboot", 6)
    expect(r.rpt.isOnline).toBe(false);
    await r.advance(5000);
    expect(r.rpt.isOnline).toBe(true);
    expect(r.cli('XX|clkreboot')).toBeUndefined(); // no reply, not even the prefix
    expect(reboots).toBe(2);
    expect(r.cli('clock')).toBe('10:52 - 15/5/2024 UTC'); // RTC reset to 1715770351
    const flags = (name: string) => CLI_COMMANDS.find((c) => c.name === name)?.flags;
    expect(flags('reboot')).toMatchObject({ noReply: true, destructive: true });
    expect(flags('set prv.key')).toMatchObject({ rebootRequired: true, destructive: true });
    expect(flags('set radio')).toMatchObject({ rebootRequired: true });
    expect(flags('set freq')).toMatchObject({ rebootRequired: true, serialOnly: true });
    expect(flags('password')).toMatchObject({ destructive: true });
  });

  it('serial-only commands (sender_timestamp == 0) fall through remotely', () => {
    const r = rig();
    expect(r.cli('get prv.key', T0)).toBe('??: prv.key');
    expect(r.cli('get prv.key')).toMatch(/^> [0-9A-F]{128}$/);
    expect(r.cli('set freq 868', T0)).toBe('unknown config: freq 868');
    expect(r.cli('set freq 868')).toBe('OK - reboot to apply');
    expect(r.cli('get freq')).toBe('> 868.0');
    for (const cmd of ['stats-core', 'stats-radio', 'stats-packets', 'log', 'erase']) {
      expect(r.cli(cmd, T0), cmd).toBe('Unknown command');
    }
    expect(r.cli('log')).toBe('   EOF');
    expect(r.cli('stats-corex')).toBe('Unknown command'); // command[10] must be 0 or ' ' (cli:479)
  });
});

describe('neighbours, adverts, discovery, stats', () => {
  it('neighbors / neighbor.remove (cli:239-251, rpt:1092-1145)', () => {
    const ridge = createIdentity(createPrng(11)).publicKey;
    const peak = createIdentity(createPrng(12)).publicKey;
    const rr = rig({
      neighbours: [
        { publicKey: ridge, snr: 7.5, heardAgo: '2m' },
        { publicKey: peak, snr: -3.25, heardAgo: '10s' },
      ],
    });
    const p4 = (b: Uint8Array) => hex(b.subarray(0, 4));
    expect(rr.cli('neighbors')).toBe(`${p4(peak)}:10:-13\n${p4(ridge)}:120:30`); // newest first, "%s:%d:%d"
    expect(rr.cli('neighbor.remove ABC')).toBe('ERR: bad pubkey');
    expect(rr.cli(`neighbor.remove ${p4(peak)}`)).toBe('OK');
    expect(rr.cli('neighbors')).toBe(`${p4(ridge)}:120:30`);
    expect(rr.cli('neighbor.remove ')).toBe('OK'); // empty prefix: memcmp(…, 0) clears every slot
    expect(rr.cli('neighbors')).toBe('-none-');
  });

  it('advert / advert.zerohop send after 1500 ms (cli:202-209)', async () => {
    const r = rig();
    expect(r.cli('advert')).toBe('OK - Advert sent');
    expect(r.cli('advert.zerohop')).toBe('OK - zerohop advert sent');
    expect(r.cli('advert.zerohopX')).toBe('OK - Advert sent'); // falls to memcmp(command, "advert", 6)
    await r.advance(1499);
    expect(r.sent).toHaveLength(0);
    await r.advance(1);
    expect(r.sent.map((e) => [e.payloadType, e.routeType])).toEqual([
      ['ADVERT', 'FLOOD'],
      ['ADVERT', 'DIRECT'],
      ['ADVERT', 'FLOOD'],
    ]);
  });

  it('discover.neighbors (rpt:1275-1283)', async () => {
    const r = rig();
    expect(r.cli('discover.neighbors now')).toBe('Err - discover.neighbors has no options');
    expect(r.cli('discover.neighbors  ')).toBe('OK - Discover sent');
    await r.advance(2000);
    expect(r.sent.map((e) => [e.payloadType, e.routeType])).toEqual([['CONTROL', 'DIRECT']]);
  });

  it('stats-* JSON (StatsFormatHelper.h) and clear stats (cli:273-275)', async () => {
    const r = rig({ battMv: 4020 });
    expect(r.cli('stats-radio')).toBe('{"noise_floor":-120,"last_rssi":0,"last_snr":0.00,"tx_air_secs":0,"rx_air_secs":0}');
    r.cli('advert');
    await r.advance(90_000);
    expect(r.cli('stats-core')).toBe('{"battery_mv":4020,"uptime_secs":90,"errors":0,"queue_len":0}');
    expect(r.cli('stats-packets')).toBe(
      '{"recv":0,"sent":1,"flood_tx":1,"direct_tx":0,"flood_rx":0,"direct_rx":0,"recv_errors":0}',
    );
    expect(collectRepeaterStats(r.rpt.context).nSentFlood).toBe(1);
    expect(r.cli('clear stats')).toBe('(OK - stats reset)');
    expect(r.cli('stats-packets')).toBe(
      '{"recv":0,"sent":0,"flood_tx":0,"direct_tx":0,"flood_rx":0,"direct_rx":0,"recv_errors":0}',
    );
    expect(collectRepeaterStats(r.rpt.context).nSentFlood).toBe(0); // GET_STATUS sees the reset
  });

  it('clear stats keeps last_rssi / last_snr: they are read from the radio, not counters (RadioLibWrappers.h:71)', () => {
    const r = rig();
    new TestClient(r).login('nope', { snr: 7.25, rssi: -88 });
    const before = '{"noise_floor":-120,"last_rssi":-88,"last_snr":7.25,"tx_air_secs":0,"rx_air_secs":0}';
    expect(r.cli('stats-radio')).toBe(before);
    expect(r.cli('clear stats')).toBe('(OK - stats reset)');
    expect(r.cli('stats-radio')).toBe(before);
    expect(r.cli('stats-packets')).toBe(
      '{"recv":0,"sent":0,"flood_tx":0,"direct_tx":0,"flood_rx":0,"direct_rx":0,"recv_errors":0}',
    );
  });
});

describe('misc CommonCLI commands', () => {
  it('tempradio (cli:252-266)', () => {
    script([
      ['tempradio 915,250,10,5,30', 'OK - temp params for 30 mins'],
      ['tempradio 915,250,10,5', 'Error, invalid params'],
      ['tempradio 915,250,13,5,30', 'Error, invalid params'],
    ]);
  });

  it('sensor get / set / list (cli:300-343)', () => {
    script(
      [
        ['sensor list', '2 vars\ngps=0\nmode=eco'],
        ['sensor list 1', '2 vars\nmode=eco'],
        ['sensor list 5', 'no custom var'],
        ['sensor get gps', '> 0'],
        ['sensor get nope', 'null'],
        ['sensor set gps 1', 'ok'],
        ['sensor get gps', '> 1'],
        ['sensor set nope 1', "can't find custom var"],
      ],
      { sensorSettings: { gps: '0', mode: 'eco' } },
    );
  });

  it('sensor get / set / list on a GPS board: gps_interval is write-only, gps reads 1/0 (issue #21)', () => {
    // upstream src/helpers/sensors/EnvironmentSensorManager.cpp:702-744 @ companion-v1.18.0
    const gps = gpsSensorSettings();
    const r = script(
      [
        ['sensor list', '1 vars\ngps=0'],
        ['sensor set gps_interval 900', 'ok'],
        ['sensor get gps_interval', 'null'], // getSettingByKey only sees the listed settings
        ['sensor list', '1 vars\ngps=0'],
        ['sensor set gps on', 'ok'],
        ['sensor get gps', '> 1'],
        ['sensor set mode eco', "can't find custom var"],
      ],
      { sensors: gps },
    );
    expect(gps.intervalSec).toBe(900);
    expect(r.rpt.sensors).toBe(gps);
    r.rpt.sensors = sensorSettingsFromRecord({ mode: 'eco' });
    expect(r.cli('sensor list')).toBe('1 vars\nmode=eco');
    expect(() => setupRepeater({ sensors: gps, sensorSettings: { gps: '0' } })).toThrow(TypeError);
  });

  it('powersaving and log (cli:439-474)', () => {
    script([
      ['powersaving', 'off'],
      ['powersaving on', 'on - After 2 minutes'], // ESP32, no bridge
      ['powersaving', 'on'],
      ['powersaving off', 'off'],
      ['log start', '   logging on'],
      ['log stop', '   logging off'],
      ['log erase', '   log erased'],
    ]);
  });

  it('unknown and not-implemented commands', () => {
    const r = rig();
    expect(r.cli('foo')).toBe('Unknown command'); // cli:482
    expect(r.cli('start ota')).toBe('mock: not implemented: start ota');
    expect(r.cli('gps advert share')).toBe('mock: not implemented: gps advert share');
    expect(r.cli('erase')).toBe('mock: not implemented: erase');
    expect(r.world.warnings.map((w) => [w.source, w.message])).toEqual([
      [r.rpt.id, 'repeater CLI: not implemented: start ota'],
      [r.rpt.id, 'repeater CLI: not implemented: gps advert share'],
      [r.rpt.id, 'repeater CLI: not implemented: erase'],
    ]);
  });

  it('leading spaces are skipped and an "XX|" prefix is reflected (rpt:1233-1240)', () => {
    script([
      ['   ver', 'v1.18.0 (Build: 15 Oct 2026)'],
      ['XX|ver', 'XX|v1.18.0 (Build: 15 Oct 2026)'],
      ['01|get name', '01|> Hilltop'],
      ['XX|', 'Unknown command'], // strlen > 4 required
      ['XX|region load', 'XX|'], // empty reply still carries the prefix
      ['', 'OK - loaded 0 regions'],
    ]);
  });
});

describe('region commands (cli:889-1027, rpt:1147-1230)', () => {
  it('put / get / allowf / denyf / list / home / default / remove / save', () => {
    const r = script([
      ['region', '*^ F\n'],
      ['region put us-west', 'OK - (flood allowed)'],
      ['region put sea us', 'OK - (flood allowed)'], // parent by name prefix
      ['region put x nope', 'Err - unknown parent'],
      ['region get sea', ' sea (us-west) F'],
      ['region get us-west', ' us-west F'],
      ['region get nope', 'Err - unknown region'],
      ['region denyf sea', 'OK'],
      ['region get sea', ' sea (us-west) '],
      ['region list denied', 'sea'],
      ['region list allowed', '*,us-west'],
      ['region list x', "Err - use 'allowed' or 'denied'"],
      ['region allowf sea', 'OK'],
      ['region allowf nope', 'Err - unknown region'],
      ['region home', ' home is *'],
      ['region home us', ' home is now us-west'],
      ['region home', ' home is us-west'],
      ['region default', ' default scope is <null>'],
      ['region default sea', ' default scope is now sea'],
      ['region default', ' default scope is sea'],
      ['region default <null>', ' default scope is now <null>'],
      ['region default newone', ' default scope is now newone'], // auto-created (cli:964-967)
      ['region', '* F\n us-west^ F\n  sea F\n newone F\n'],
      ['region remove us-west', 'Err - not empty'],
      ['region remove se', 'Err - not found'], // exact name (cli:995)
      ['region remove sea', 'OK'],
      ['region bogus', 'Err - ??'],
      ['region save', 'OK'],
    ]);
    expect(r.rpt.state.prefs.discoveryModTimestamp).toBe(r.rpt.rtc.now()); // cli:914
  });

  it('region load reads an indented tree until a blank line (rpt:1199-1230)', () => {
    const r = script([
      ['region put old', 'OK - (flood allowed)'],
      ['region load', undefined],
      [' us-east F', undefined],
      ['  nyc', undefined],
      [' old', undefined], // carries the existing id and flags over
      ['', 'OK - loaded 3 regions'],
      ['region get nyc', ' nyc (us-east) '],
      ['region get old', ' old F'],
      ['region', '*^ F\n us-east F\n  nyc\n old F\n'], // home_id 0 = the wildcard (fw: helpers-RegionMap.cpp:46)
    ]);
    expect(r.rpt.state.regionLoad).toBeUndefined();
  });

  it('region def builds a path in one line (cli:892-905)', () => {
    script([
      ['region def', 'Err - empty def'],
      ['region def us-west sea', '*^ F\n us-west F\n  sea F\n'], // `^` = home (home_id 0 = the wildcard)
      ['region def tac|us-west', '*^ F\n us-west F\n  sea F\n tac F\n'], // jump back to us-west
      ['region def a|nope', 'Err - unknown jump: nope'],
    ]);
  });
});

describe('per-command overrides (docs/M3-CONTRACTS.md §2.9)', () => {
  it('fixed replies, null = silence, longest whole-word key wins, runDefault wraps the built-in', () => {
    const r = rig({ cli: { 'get bootloader.ver': '> 0.9.1' } });
    expect(r.cli('get bootloader.ver')).toBe('> 0.9.1');
    r.rpt.onCli('ver', 'v9.9.9 (Build: today)');
    expect(r.cli('ver')).toBe('v9.9.9 (Build: today)');
    expect(r.cli('XX|ver')).toBe('XX|v9.9.9 (Build: today)');
    expect(r.cli('verbose')).toBe('v1.18.0 (Build: 15 Oct 2026)'); // whole-word keys only

    const seen: string[] = [];
    r.rpt.onCli('get', (args) => {
      seen.push(`get:${args}`);
      return `generic ${args}`;
    });
    r.rpt.on('cli', 'get name', (args, ctx) => `wrapped(${args})=${ctx.runDefault()} via ${ctx.command}`);
    expect(r.cli('get name')).toBe('wrapped()=> Hilltop via get name');
    expect(r.cli('get lat')).toBe('generic lat');
    expect(r.cli('get namex')).toBe('generic namex');
    expect(seen).toEqual(['get:lat', 'get:namex']);

    const off = r.rpt.onCli('neighbors', null);
    expect(r.cli('neighbors')).toBeUndefined();
    off();
    expect(r.cli('neighbors')).toBe('-none-');
  });

  it('the cli event reports every command and its reply', () => {
    const r = rig();
    const events: unknown[] = [];
    r.rpt.on('cli', (e) => events.push(e));
    r.cli('XX|ver');
    r.cli('reboot');
    expect(events).toEqual([
      { command: 'ver', reply: 'XX|v1.18.0 (Build: 15 Oct 2026)', senderTimestamp: 0 },
      { command: 'reboot', reply: undefined, senderTimestamp: 0 },
    ]);
  });
});

describe('remote CLI over TXT_MSG (text transport is repeater-core; replies from the table)', () => {
  it('an admin gets the reply as CLI_DATA; overrides apply remotely too', async () => {
    const r = rig();
    const c = new TestClient(r);
    c.login('password');
    await r.advance(1000);
    r.sent.length = 0;
    c.text('get name', TXT_TYPE.CLI_DATA);
    await r.advance(2000);
    r.rpt.onCli('clock', () => 'overridden');
    c.text('clock', TXT_TYPE.CLI_DATA);
    await r.advance(2000);
    const texts = c
      .opened()
      .filter((o) => o.kind === 'txt')
      .map((o) => (o.kind === 'txt' ? [o.message.txtType, o.message.text] : []));
    expect(texts).toEqual([
      [TXT_TYPE.CLI_DATA, '> Hilltop'],
      [TXT_TYPE.CLI_DATA, 'overridden'],
    ]);
  });
});

describe('C / firmware string helpers', () => {
  it('ftoa / ftoa3 / atoi / parseTextParts', () => {
    expect([ftoa(0), ftoa(-0), ftoa(-0.5), ftoa(3e9), ftoa(1e-8), ftoa(7.8)]).toEqual([
      '0.0',
      '0.0',
      '-0.5',
      '0', // _FTOA_TOO_LARGE fallback
      '0', // _FTOA_TOO_SMALL fallback
      '7.8000001',
    ]);
    expect([ftoa3(62.5), ftoa3(250), ftoa3(7.8), ftoa3(-0.5), ftoa3(10.4)]).toEqual(['62.5', '250', '7.8', '0.5', '10.4']);
    expect([fwAtoi('12x'), fwAtoi('-5'), fwAtoi(' 5')]).toEqual([12, 0, 0]);
    expect([cAtoi(' -5'), cAtoi('+7z'), cAtoi('x')]).toEqual([-5, 7, 0]);
    expect(parseTextParts('a,,b', 5)).toEqual(['a', '', 'b']);
    expect(parseTextParts('a,', 5)).toEqual(['a']);
    expect(parseTextParts('a b c d e', 2, ' ')).toEqual(['a', 'b']);
  });
});
