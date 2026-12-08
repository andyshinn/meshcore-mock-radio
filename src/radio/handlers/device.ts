/**
 * Command handlers: device group — handshake, time, prefs, radio params, stats, keys, signing, reboot/reset
 * (docs/M2-CONTRACTS.md §3.8). Each handler mirrors its branch of `MyMesh::handleCmdFrame`
 * (fw: companion_radio-MyMesh.cpp:1055-2062). Byte layouts and guard failures are the codec's job
 * (src/codec/device.ts); state-dependent checks and reply codes live here.
 */

import { COMPANION_DEFAULTS, COMPANION_LIMITS, ERR_CODE, STATS_TYPE } from '../../constants/companion.js';
import { ADV_TYPE } from '../../constants/packet.js';
import { channelHash, PUBLIC_CHANNEL } from '../../crypto/channel.js';
import {
  createIdentity,
  createIdentityFromPrivateKey,
  exportPrivateKey,
  validatePrivateKey,
} from '../../crypto/identity.js';
import { createSelfAdvert } from '../../mesh/index.js';
import { pathHashModes } from '../../profiles/index.js';
import { resetCompanionCliPrefs } from '../cli.js';
import type { RadioContext } from '../context.js';
import { nodeNameBytes } from '../receive/shared.js';
import { defaultRadioPrefs } from '../state.js';
import type { HandlerMap, RadioProfile } from '../types.js';

const LIM = COMPANION_LIMITS;

/** `ADVERT_LOC_NONE` (fw: companion_radio-NodePrefs.h:11). */
const ADVERT_LOC_NONE = 0;

/** fw: companion_radio-MyMesh.cpp:1032-1040 `repeat_freq_ranges` (or the profile's build-flag override). */
export function repeatFreqRanges(profile: RadioProfile): readonly (readonly [number, number])[] {
  return profile.repeatFreqRangesKhz ?? COMPANION_DEFAULTS.ALLOWED_REPEAT_FREQ_RANGES_KHZ;
}

/** `isValidClientRepeatFreq` (fw: companion_radio-MyMesh.cpp:1042-1048). `freqKhz` is the wire integer. */
export function isValidClientRepeatFreq(profile: RadioProfile, freqKhz: number): boolean {
  return repeatFreqRanges(profile).some(([lo, hi]) => freqKhz >= lo && freqKhz <= hi);
}

/** Wipe contacts/channels/prefs/identity as `formatFileSystem` + reboot would (fw: companion_radio-MyMesh.cpp:945-1003 begin()). */
function factoryDefaults(ctx: RadioContext): void {
  const s = ctx.state;
  // No stored identity → radio_new_identity(), re-rolled away from reserved hashes (fw: companion_radio-MyMesh.cpp:948-955).
  const id = createIdentity(ctx.prng);
  ctx.setIdentity(id);
  s.prefs = defaultRadioPrefs(id.publicKey); // fw: :913-935 defaults, :962-965 hex name
  resetCompanionCliPrefs(s); // tz.offset, cad, int.thresh, agc, rxgain, fem gains: NodePrefs too (fw: :913-944)
  s.contacts = []; // fw: :999-1000 resetContacts(), nothing to load
  s.resetContacts();
  s.channels = s.channels.map((_, index) => ({ index, name: '', secret: new Uint8Array(LIM.PUB_KEY_SIZE), hash: 0 }));
  // fw: :1002 addChannel("Public", PUBLIC_GROUP_PSK)
  s.setChannel(0, { name: PUBLIC_CHANNEL.name, secret: PUBLIC_CHANNEL.secret, hash: channelHash(PUBLIC_CHANNEL.secret) });
}

export const handlers: HandlerMap = {
  // fw: companion_radio-MyMesh.cpp:1056-1075
  DEVICE_QUERY: (cmd, ctx) => {
    ctx.state.appTargetVer = cmd.appTargetVer; // fw: :1057
    const p = ctx.state.prefs;
    ctx.reply({
      type: 'DEVICE_INFO',
      fwVerCode: ctx.profile.fwVerCode, // fw: :1061 FIRMWARE_VER_CODE
      maxContacts: ctx.state.limits.maxContacts, // fw: :1062 MAX_CONTACTS / 2 (codec halves)
      maxGroupChannels: ctx.state.limits.maxGroupChannels, // fw: :1063
      blePin: p.blePin, // fw: :1064 _prefs.ble_pin
      buildDate: ctx.profile.buildDate, // fw: :1066-1068
      manufacturer: ctx.profile.manufacturer, // fw: :1069-1070 board.getManufacturerName()
      fwVersion: ctx.profile.fwVersion, // fw: :1071-1072
      clientRepeat: p.clientRepeat, // fw: :1073
      pathHashMode: p.pathHashMode, // fw: :1074
    });
  },

  // fw: companion_radio-MyMesh.cpp:1076-1116
  APP_START: (_cmd, ctx) => {
    const p = ctx.state.prefs;
    ctx.reply({
      type: 'SELF_INFO',
      advType: ADV_TYPE.CHAT, // fw: :1086
      txPowerDbm: p.txPowerDbm, // fw: :1087
      maxTxPowerDbm: ctx.profile.maxTxPowerDbm, // fw: :1088 MAX_LORA_TX_POWER
      publicKey: ctx.identity.publicKey, // fw: :1089
      lat: p.nodeLat, // fw: :1093 sensors.node_lat
      lon: p.nodeLon, // fw: :1094
      multiAcks: p.multiAcks, // fw: :1099
      advertLocPolicy: p.advertLocPolicy, // fw: :1100
      telemetryModes: p.telemetryModes, // fw: :1101-1102
      manualAddContacts: p.manualAddContacts, // fw: :1103
      freqMhz: p.freqMhz, // fw: :1105
      bwKhz: p.bwKhz, // fw: :1108
      sf: p.sf, // fw: :1111
      cr: p.cr, // fw: :1112
      name: p.nodeName, // fw: :1114
      ...nodeNameBytes(p), // fw: :1114-1116 memcpy of the raw node_name bytes
    });
  },

  // fw: companion_radio-MyMesh.cpp:1259-1265
  SET_ADVERT_NAME: (cmd, ctx) => {
    const p = ctx.state.prefs;
    p.nodeName = cmd.name; // codec already capped it at 31 bytes (fw: :1261)
    if (cmd.nameBytes)
      p.nodeNameBytes = cmd.nameBytes.slice(); // memcpy of the raw bytes (fw: :1262)
    else delete p.nodeNameBytes;
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:1266-1280 (range check → ILLEGAL_ARG is done by the codec, fw: :1273, :1279)
  SET_ADVERT_LATLON: (cmd, ctx) => {
    ctx.state.prefs.nodeLat = cmd.lat; // fw: :1274 ((double)lat) / 1000000.0
    ctx.state.prefs.nodeLon = cmd.lon; // fw: :1275
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:1281-1286
  GET_DEVICE_TIME: (_cmd, ctx) => {
    ctx.reply({ type: 'CURR_TIME', epochSecs: ctx.rtc.now() });
  },

  // fw: companion_radio-MyMesh.cpp:1287-1296 — the clock may only move forward
  SET_DEVICE_TIME: (cmd, ctx) => {
    const curr = ctx.rtc.now(); // fw: :1290
    if (cmd.epochSecs >= curr) {
      ctx.rtc.set(cmd.epochSecs); // fw: :1292
      ctx.ok();
    } else {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1295
    }
  },

  // fw: companion_radio-MyMesh.cpp:1297-1316
  SEND_SELF_ADVERT: (cmd, ctx) => {
    const p = ctx.state.prefs;
    const pkt = createSelfAdvert(ctx.identity, {
      advType: ADV_TYPE.CHAT,
      name: p.nodeName,
      ...nodeNameBytes(p),
      // fw: :1299-1302 — location only when advert_loc_policy != ADVERT_LOC_NONE
      location: p.advertLocPolicy === ADVERT_LOC_NONE ? undefined : { lat: p.nodeLat, lon: p.nodeLon },
      timestamp: ctx.rtc.now(), // fw: Mesh.cpp:418 getCurrentTime()
    });
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1315
      return;
    }
    if (cmd.flood === true) {
      ctx.transmit(pkt, { route: 'flood', scope: 'default' }); // fw: :1305-1309 default scope only
    } else {
      ctx.transmit(pkt, { route: 'zero-hop' }); // fw: :1311
    }
    ctx.ok(); // fw: :1313
  },

  // fw: companion_radio-MyMesh.cpp:1424-1459
  SET_RADIO_PARAMS: (cmd, ctx) => {
    const freq = Math.round(cmd.freqMhz * 1000); // wire u32 kHz (fw: :1427)
    const bw = Math.round(cmd.bwKhz * 1000); // wire u32 Hz (fw: :1430)
    const { sf, cr } = cmd;
    const repeat = cmd.repeat ?? false; // fw: :1434 default false when the byte is absent
    if (repeat && !isValidClientRepeatFreq(ctx.profile, freq)) {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1439-1440
      return;
    }
    if (
      freq >= LIM.RADIO_FREQ_MIN_KHZ &&
      freq <= LIM.RADIO_FREQ_MAX_KHZ &&
      sf >= LIM.RADIO_SF_MIN &&
      sf <= LIM.RADIO_SF_MAX &&
      cr >= LIM.RADIO_CR_MIN &&
      cr <= LIM.RADIO_CR_MAX &&
      bw >= LIM.RADIO_BW_MIN_HZ &&
      bw <= LIM.RADIO_BW_MAX_HZ // fw: :1441-1442
    ) {
      const p = ctx.state.prefs;
      p.sf = sf; // fw: :1443
      p.cr = cr; // fw: :1444
      p.freqMhz = Math.fround(freq / 1000); // fw: :1445 float prefs.freq = (float)freq / 1000.0
      p.bwKhz = Math.fround(bw / 1000); // fw: :1446
      p.clientRepeat = repeat; // fw: :1447 setRepeatEn(repeat != 0)
      ctx.ok();
    } else {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1458
    }
  },

  // fw: companion_radio-MyMesh.cpp:1460-1469
  SET_RADIO_TX_POWER: (cmd, ctx) => {
    const power = cmd.txPowerDbm;
    if (power < LIM.TX_POWER_MIN_DBM || power > ctx.profile.maxTxPowerDbm) {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1462-1463
    } else {
      ctx.state.prefs.txPowerDbm = power; // fw: :1465
      ctx.ok();
    }
  },

  // fw: companion_radio-MyMesh.cpp:1470-1480
  SET_TUNING_PARAMS: (cmd, ctx) => {
    const rx = Math.round(cmd.rxDelayBase * 1000);
    const af = Math.round(cmd.airtimeFactor * 1000);
    ctx.state.prefs.rxDelayBase = Math.fround(Math.fround(rx) / 1000); // fw: :1477 ((float)rx) / 1000.0f
    ctx.state.prefs.airtimeFactor = Math.fround(Math.fround(af) / 1000); // fw: :1478
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:1481-1487
  GET_TUNING_PARAMS: (_cmd, ctx) => {
    const p = ctx.state.prefs;
    ctx.reply({ type: 'TUNING_PARAMS', rxDelayBase: p.rxDelayBase, airtimeFactor: p.airtimeFactor });
  },

  // fw: companion_radio-MyMesh.cpp:1488-1503
  SET_OTHER_PARAMS: (cmd, ctx) => {
    const p = ctx.state.prefs;
    p.manualAddContacts = cmd.manualAddContacts; // fw: :1489
    if (cmd.telemetryModes !== undefined) {
      p.telemetryModes = { ...cmd.telemetryModes }; // fw: :1491-1493
      if (cmd.advertLocPolicy !== undefined) {
        p.advertLocPolicy = cmd.advertLocPolicy; // fw: :1496
        if (cmd.multiAcks !== undefined) p.multiAcks = cmd.multiAcks; // fw: :1498
      }
    }
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:1504-1511 (mode >= 3 → ILLEGAL_ARG in the codec); the profile's `pathHashModes`
  // narrows it further (0..2 in fw-1.18 and fw-1.17: upstream companion-v1.17.1 MyMesh.cpp:1459-1466).
  SET_PATH_HASH_MODE: (cmd, ctx) => {
    if (!pathHashModes(ctx.profile).includes(cmd.mode)) {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1505-1506
      return;
    }
    ctx.state.prefs.pathHashMode = cmd.mode; // fw: :1508
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:1512-1516 — no reply; the board reboots (clients drop, state in RAM is lost)
  REBOOT: (_cmd, ctx) => {
    ctx.reboot();
  },

  // fw: companion_radio-MyMesh.cpp:1517-1527
  GET_BATT_AND_STORAGE: (_cmd, ctx) => {
    const b = ctx.state.battery;
    ctx.reply({
      type: 'BATT_AND_STORAGE',
      batteryMv: b.mv, // fw: :1521 board.getBattMilliVolts()
      storageUsedKb: b.storageUsedKb, // fw: :1522
      storageTotalKb: b.storageTotalKb, // fw: :1523
    });
  },

  // fw: companion_radio-MyMesh.cpp:1528-1536
  EXPORT_PRIVATE_KEY: (_cmd, ctx) => {
    if (ctx.profile.privateKeyExport === false) {
      ctx.disabled(); // fw: :1535 (#if !ENABLE_PRIVATE_KEY_EXPORT)
      return;
    }
    ctx.reply({ type: 'PRIVATE_KEY', privateKey: exportPrivateKey(ctx.identity, LIM.PRV_KEY_SIZE) }); // fw: :1532 writeTo(.., 64)
  },

  // fw: companion_radio-MyMesh.cpp:1537-1556
  IMPORT_PRIVATE_KEY: (cmd, ctx) => {
    if (ctx.profile.privateKeyImport === false) {
      ctx.disabled(); // fw: :1555
      return;
    }
    if (!validatePrivateKey(cmd.privateKey)) {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1539-1540 invalid key
      return;
    }
    ctx.setIdentity(createIdentityFromPrivateKey(cmd.privateKey)); // fw: :1542-1545 readFrom(.., 64); self_id = identity
    ctx.ok(); // fw: :1546
    // fw: :1548-1549 resetContacts() + loadContacts() — invalidates the cached ECDH secrets of the stored
    // contacts, and resetContacts() memsets the MAX_ANON_CONTACTS transient slots (fw: helpers-BaseChatMesh.h:97-100),
    // which are never saved (save_filter skips ADV_TYPE_NONE, fw: companion_radio-MyMesh.cpp:2066-2068): they are gone.
    ctx.state.resetContacts();
    for (const c of ctx.state.contacts) c.sharedSecret = undefined;
  },

  // fw: companion_radio-MyMesh.cpp:1741-1747
  HAS_CONNECTION: (cmd, ctx) => {
    if (ctx.state.hasConnectionTo(cmd.publicKey)) ctx.ok();
    else ctx.err(ERR_CODE.NOT_FOUND);
  },

  // fw: companion_radio-MyMesh.cpp:1781-1792
  SIGN_START: (_cmd, ctx) => {
    ctx.reply({ type: 'SIGN_START', maxLen: LIM.MAX_SIGN_DATA_LEN }); // fw: :1782-1786
    ctx.state.signData = new Uint8Array(0); // fw: :1788-1792 fresh buffer, sign_data_len = 0
  },

  // fw: companion_radio-MyMesh.cpp:1793-1800
  SIGN_DATA: (cmd, ctx) => {
    const buf = ctx.state.signData;
    if (buf === null || buf.length + cmd.data.length > LIM.MAX_SIGN_DATA_LEN) {
      ctx.err(buf === null ? ERR_CODE.BAD_STATE : ERR_CODE.TABLE_FULL); // fw: :1795
      return;
    }
    const next = new Uint8Array(buf.length + cmd.data.length);
    next.set(buf, 0);
    next.set(cmd.data, buf.length);
    ctx.state.signData = next; // fw: :1797-1798
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:1801-1812
  SIGN_FINISH: (_cmd, ctx) => {
    const buf = ctx.state.signData;
    if (buf === null) {
      ctx.err(ERR_CODE.BAD_STATE); // fw: :1811
      return;
    }
    const signature = ctx.identity.sign(buf); // fw: :1803 self_id.sign(.., sign_data, sign_data_len)
    ctx.state.signData = null; // fw: :1805-1806
    ctx.reply({ type: 'SIGNATURE', signature }); // fw: :1808-1809
  },

  // fw: companion_radio-MyMesh.cpp:1839-1852 (pin validity → ILLEGAL_ARG in the codec, fw: :1846, :1851)
  SET_DEVICE_PIN: (cmd, ctx) => {
    ctx.state.prefs.blePin = cmd.pin; // fw: :1847
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:1853-1866 — the SensorManager's settings, in order
  GET_CUSTOM_VARS: (_cmd, ctx) => {
    ctx.reply({ type: 'CUSTOM_VARS', vars: [...ctx.state.customVars].map(([name, value]) => ({ name, value })) });
  },

  // fw: companion_radio-MyMesh.cpp:1867-1892 — only settings the SensorManager knows can be set
  SET_CUSTOM_VAR: (cmd, ctx) => {
    if (ctx.state.customVars.has(cmd.name)) {
      ctx.state.customVars.set(cmd.name, cmd.value); // fw: :1873-1874 sensors.setSettingValue(sp, np) == true
      ctx.ok();
    } else {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1888 (base SensorManager::setSettingValue returns false, helpers-SensorManager.h:25)
    }
  },

  // fw: companion_radio-MyMesh.cpp:1914-1963 (unknown sub-type → ILLEGAL_ARG in the codec, fw: :1962-1963)
  GET_STATS: (cmd, ctx) => {
    const st = ctx.mesh.stats;
    const s = ctx.state;
    switch (cmd.statsType) {
      case STATS_TYPE.CORE:
        ctx.reply({
          type: 'STATS',
          statsType: STATS_TYPE.CORE,
          batteryMv: s.battery.mv, // fw: :1920
          uptimeSecs: Math.floor((ctx.clock.now() - s.bootedAt) / 1000) >>> 0, // fw: :1921 millis() / 1000
          errFlags: s.errFlags, // fw: :1925 _err_flags
          // fw: :1922 _mgr->getOutboundTotal(). Deviation: the mock's router has no outbound queue (sends are
          // scheduled timers), so this is always 0.
          queueLen: 0,
        });
        return;
      case STATS_TYPE.RADIO:
        ctx.reply({
          type: 'STATS',
          statsType: STATS_TYPE.RADIO,
          noiseFloor: s.noiseFloor, // fw: :1932 _radio->getNoiseFloor()
          lastRssi: st.lastRssi, // fw: :1933
          lastSnr: st.lastSnr, // fw: :1934
          txAirSecs: Math.floor(s.txAirMs / 1000) >>> 0, // fw: :1935 getTotalAirTime() / 1000
          rxAirSecs: Math.floor(s.rxAirMs / 1000) >>> 0, // fw: :1936 getReceiveAirTime() / 1000
        });
        return;
      default:
        ctx.reply({
          type: 'STATS',
          statsType: STATS_TYPE.PACKETS,
          recv: st.rawRecv, // fw: :1947 radio_driver.getPacketsRecv()
          sent: st.rawSent, // fw: :1948 radio_driver.getPacketsSent()
          sentFlood: st.sentFlood, // fw: :1949
          sentDirect: st.sentDirect, // fw: :1950
          recvFlood: st.recvFlood, // fw: :1951
          recvDirect: st.recvDirect, // fw: :1952
          recvErrors: st.recvErrors, // fw: :1953 radio_driver.getPacketsRecvErrors()
        });
    }
  },

  // fw: companion_radio-MyMesh.cpp:1965-1977
  // Firmware disables the serial interface before formatting (fw: :1966-1969), so the OK it writes afterwards
  // (fw: :1972) never reaches a BLE/WiFi client: the connection just drops. The mock's transports stand in for
  // those, so no OK is sent (only a USB/UART client, whose ArduinoSerialInterface still writes after `disable()`,
  // would see it). The ERR FILE_IO_ERROR branch (fw: :1976) is not modelled: the mock's format never fails.
  FACTORY_RESET: (_cmd, ctx) => {
    factoryDefaults(ctx);
    ctx.reboot('factory-reset'); // fw: :1974 board.reboot()
  },

  // fw: companion_radio-MyMesh.cpp:1978-1988
  SET_FLOOD_SCOPE_KEY: (cmd, ctx) => {
    if (cmd.op === 0) {
      // fw: :1979-1983 — a 16-byte key overrides the scope; absent resets. An all-zero key is TransportKey::isNull.
      const key = cmd.key;
      ctx.state.sendScope = key?.some((b) => b !== 0) ? key.slice() : null;
      ctx.state.sendUnscoped = false; // fw: :1984
    } else {
      ctx.state.sendUnscoped = true; // fw: :1987 (op 1, ver 12+)
    }
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:1989-2005 (bad name length → ILLEGAL_ARG in the codec, fw: :1998)
  SET_DEFAULT_FLOOD_SCOPE: (cmd, ctx) => {
    ctx.state.prefs.defaultScope =
      cmd.scope === undefined
        ? undefined
        : {
            name: cmd.scope.name,
            ...(cmd.scope.nameBytes ? { nameBytes: cmd.scope.nameBytes.slice() } : {}), // strcpy, raw (fw: :1993)
            key: cmd.scope.key.slice(),
          };
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:2006-2014
  GET_DEFAULT_FLOOD_SCOPE: (_cmd, ctx) => {
    const scope = ctx.state.prefs.defaultScope;
    const named = scope && (scope.name !== '' || (scope.nameBytes?.length ?? 0) > 0); // strlen > 0 (fw: :2008)
    ctx.reply(named ? { type: 'DEFAULT_FLOOD_SCOPE', scope } : { type: 'DEFAULT_FLOOD_SCOPE' });
  },

  // fw: companion_radio-MyMesh.cpp:2023-2029 (max_hops clamp ≤ 64 in the codec, fw: :2026)
  SET_AUTOADD_CONFIG: (cmd, ctx) => {
    ctx.state.prefs.autoaddConfig = cmd.config; // fw: :2024
    if (cmd.maxHops !== undefined) ctx.state.prefs.autoaddMaxHops = cmd.maxHops; // fw: :2025-2026
    ctx.ok();
  },

  // fw: companion_radio-MyMesh.cpp:2030-2035
  GET_AUTOADD_CONFIG: (_cmd, ctx) => {
    const p = ctx.state.prefs;
    ctx.reply({ type: 'AUTOADD_CONFIG', config: p.autoaddConfig, maxHops: p.autoaddMaxHops });
  },

  // fw: companion_radio-MyMesh.cpp:2036-2044
  GET_ALLOWED_REPEAT_FREQ: (_cmd, ctx) => {
    ctx.reply({
      type: 'ALLOWED_REPEAT_FREQ',
      ranges: repeatFreqRanges(ctx.profile).map(([lowerKhz, upperKhz]) => ({ lowerKhz, upperKhz })),
    });
  },
};
