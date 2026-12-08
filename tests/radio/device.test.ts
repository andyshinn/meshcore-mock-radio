/**
 * Device-group command handlers (src/radio/handlers/device.ts), driven through the real dispatcher with the
 * shared stub context. Command bytes and expected reply bytes are hand-derived from firmware
 * `MyMesh::handleCmdFrame` (docs/firmware/companion_radio-MyMesh.cpp, cited per test).
 */
import { describe, expect, it } from 'vitest';
import { type Command, decodeFrame, encodeFrame, type Frame } from '../../src/codec/index.js';
import { ERR_CODE, STATS_TYPE } from '../../src/constants/companion.js';
import { ADV_TYPE, PAYLOAD_TYPE } from '../../src/constants/packet.js';
import { channelHash } from '../../src/crypto/channel.js';
import { createIdentity, verifySignature } from '../../src/crypto/identity.js';
import type { MeshStats } from '../../src/mesh/types.js';
import { companionCliPrefs, runCompanionCli } from '../../src/radio/cli.js';
import type { RadioContext } from '../../src/radio/context.js';
import { dispatchCommand, HANDLERS } from '../../src/radio/dispatcher.js';
import { handlers as deviceHandlers } from '../../src/radio/handlers/device.js';
import { FW_1_18_PROFILE } from '../../src/radio/profile.js';
import { RadioState } from '../../src/radio/state.js';
import type { HandlerMap, RadioProfile } from '../../src/radio/types.js';
import { concatBytes, fromHex, toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { gpsSensorSettings, sensorSettingsFromRecord } from '../../src/world/sensorSettings.js';
import { makeTestContext, type TestContextOptions, type TestHarness } from './helpers/context.js';

const enc = new TextEncoder();
const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};
const i32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, n, true);
  return b;
};
const cstr = (s: string, n: number) => {
  const b = new Uint8Array(n);
  b.set(enc.encode(s).subarray(0, n));
  return b;
};

/** Run one command frame through the dispatcher, like MockRadio does, against the stub context. */
async function send(h: TestHarness, bytes: Uint8Array | string, handlers: HandlerMap = HANDLERS): Promise<void> {
  const frame = typeof bytes === 'string' ? fromHex(bytes) : bytes;
  await dispatchCommand(frame, {
    codec: h.ctx.codec,
    profile: h.ctx.profile,
    handlers,
    logIn: () => undefined,
    replyErr: (code) => h.ctx.err(code),
    warn: (m) => h.ctx.warn(m),
    context: (command: Command) => {
      const ctx = Object.create(h.ctx) as RadioContext;
      Object.defineProperty(ctx, 'command', { value: command });
      return ctx;
    },
  });
}

/** Last reply re-encoded with the live codec context (the bytes the radio would write). */
function lastReplyBytes(h: TestHarness): string {
  const f = h.replies.at(-1) as Frame;
  return toHex(encodeFrame(f, h.ctx.codec));
}

function harness(opts: TestContextOptions = {}): TestHarness {
  return makeTestContext({ ...opts });
}

const OK = { type: 'OK' };
const err = (errCode: number) => ({ type: 'ERR', errCode });

describe('handler registry', () => {
  it('device handlers own exactly the commands contracts §3.8 assigns them', () => {
    expect(Object.keys(deviceHandlers).sort()).toEqual(
      [
        'APP_START',
        'DEVICE_QUERY',
        'GET_DEVICE_TIME',
        'SET_DEVICE_TIME',
        'GET_BATT_AND_STORAGE',
        'GET_STATS',
        'HAS_CONNECTION',
        'SEND_SELF_ADVERT',
        'SET_ADVERT_NAME',
        'SET_ADVERT_LATLON',
        'SET_RADIO_PARAMS',
        'SET_RADIO_TX_POWER',
        'SET_OTHER_PARAMS',
        'GET_TUNING_PARAMS',
        'SET_TUNING_PARAMS',
        'GET_AUTOADD_CONFIG',
        'SET_AUTOADD_CONFIG',
        'GET_CUSTOM_VARS',
        'SET_CUSTOM_VAR',
        'SET_FLOOD_SCOPE_KEY',
        'GET_DEFAULT_FLOOD_SCOPE',
        'SET_DEFAULT_FLOOD_SCOPE',
        'SET_PATH_HASH_MODE',
        'GET_ALLOWED_REPEAT_FREQ',
        'REBOOT',
        'FACTORY_RESET',
        'SIGN_START',
        'SIGN_DATA',
        'SIGN_FINISH',
        'EXPORT_PRIVATE_KEY',
        'IMPORT_PRIVATE_KEY',
        'SET_DEVICE_PIN',
      ].sort(),
    );
    for (const k of Object.keys(deviceHandlers))
      expect(HANDLERS[k as keyof typeof HANDLERS]).toBe(deviceHandlers[k as keyof typeof deviceHandlers]);
  });
});

describe('handshake', () => {
  it('DEVICE_QUERY → DEVICE_INFO with the v1.18 layout and records app_target_ver (fw: :1056-1075)', async () => {
    const h = harness();
    expect(h.state.appTargetVer).toBe(0);
    await send(h, '16 03');
    expect(h.state.appTargetVer).toBe(3); // fw: :1057
    const golden = concatBytes(
      fromHex('0d 0e'), // RESP_CODE_DEVICE_INFO, FIRMWARE_VER_CODE 14 (fw: :1060-1061)
      Uint8Array.of(350 / 2, 40), // MAX_CONTACTS / 2, MAX_GROUP_CHANNELS (fw: :1062-1063)
      u32(0), // ble_pin (fw: :1064)
      cstr('15 Oct 2026', 12), // FIRMWARE_BUILD_DATE (fw: :1066-1068; companion_radio-MyMesh.h:10)
      cstr('Mock Radio', 40), // manufacturer (fw: :1069-1070)
      cstr('v1.18.0', 20), // FIRMWARE_VERSION (fw: :1071-1072; companion_radio-MyMesh.h:14)
      Uint8Array.of(0, 0), // isRepeatEn, path_hash_mode (fw: :1073-1074)
    );
    expect(lastReplyBytes(h)).toBe(toHex(golden));
  });

  it('DEVICE_INFO reports ble_pin, client repeat and path hash mode from prefs', async () => {
    const h = harness({ prefs: { blePin: 123456, clientRepeat: true, pathHashMode: 2 } });
    await send(h, '16 01');
    expect(h.replies.at(-1)).toMatchObject({ type: 'DEVICE_INFO', blePin: 123456, clientRepeat: true, pathHashMode: 2 });
  });

  it('APP_START → SELF_INFO with every field (fw: :1076-1116)', async () => {
    const h = harness();
    await send(h, concatBytes(Uint8Array.of(0x01, 3, 0, 0, 0, 0, 0, 0), enc.encode('mccli')));
    const golden = concatBytes(
      Uint8Array.of(0x05, ADV_TYPE.CHAT, 20, 20), // code, ADV_TYPE_CHAT, tx_power_dbm, MAX_LORA_TX_POWER (fw: :1085-1088)
      h.identity.publicKey, // fw: :1089
      i32(0),
      i32(0), // lat, lon (fw: :1092-1098)
      Uint8Array.of(0, 0, 0, 0), // multi_acks, advert_loc_policy, telemetry modes, manual_add_contacts (fw: :1099-1103)
      u32(915_000), // freq * 1000 (fw: :1105)
      u32(250_000), // bw * 1000 (fw: :1108)
      Uint8Array.of(10, 5), // sf, cr (fw: :1111-1112)
      enc.encode(h.state.prefs.nodeName), // name, no terminator (fw: :1114-1116)
    );
    expect(lastReplyBytes(h)).toBe(toHex(golden));
    expect(h.state.prefs.nodeName).toBe(toHex(h.identity.publicKey.subarray(0, 4)).toUpperCase()); // fw: :962-965
  });

  it('APP_START shorter than 8 bytes falls through to ERR UNSUPPORTED_CMD (fw: :1076, :2059-2060)', async () => {
    const h = harness();
    await send(h, '01 00 00 00 00 00 00');
    expect(h.replies).toEqual([err(ERR_CODE.UNSUPPORTED_CMD)]);
  });
});

describe('time', () => {
  it('GET_DEVICE_TIME → CURR_TIME from the RTC (fw: :1281-1286)', async () => {
    const h = harness();
    await send(h, '05');
    expect(lastReplyBytes(h)).toBe(toHex(concatBytes(Uint8Array.of(0x09), u32(h.rtc.now()))));
  });

  it('SET_DEVICE_TIME only moves the clock forward; backwards → ILLEGAL_ARG (fw: :1287-1296)', async () => {
    const h = harness();
    const now = h.rtc.now();
    await send(h, concatBytes(Uint8Array.of(0x06), u32(now + 3600)));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.rtc.now()).toBe(now + 3600);
    await send(h, concatBytes(Uint8Array.of(0x06), u32(now + 3600))); // equal is allowed (secs >= curr)
    expect(h.replies.at(-1)).toEqual(OK);
    await send(h, concatBytes(Uint8Array.of(0x06), u32(now)));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG));
    expect(h.rtc.now()).toBe(now + 3600);
    await h.clock.advance('10s');
    await send(h, '05');
    expect(h.replies.at(-1)).toEqual({ type: 'CURR_TIME', epochSecs: now + 3610 });
  });

  it('SET_DEVICE_TIME with < 4 bytes of argument → UNSUPPORTED_CMD (fw: :1287 len >= 5)', async () => {
    const h = harness();
    await send(h, '06 01 02 03');
    expect(h.replies).toEqual([err(ERR_CODE.UNSUPPORTED_CMD)]);
  });
});

describe('battery and stats', () => {
  it('GET_BATT_AND_STORAGE (fw: :1517-1527)', async () => {
    const h = harness();
    await send(h, '14');
    // 4100 mV, 0 KB used, 1024 KB total
    expect(lastReplyBytes(h)).toBe('0c' + '0410' + '00000000' + '00040000');
  });

  it('GET_STATS core: battery, uptime since boot, err flags, queue (fw: :1916-1927)', async () => {
    const h = harness();
    h.state.bootedAt = h.clock.now();
    h.state.errFlags = 0x0102;
    await h.clock.advance('65s');
    await send(h, '38 00');
    expect(lastReplyBytes(h)).toBe(toHex(concatBytes(fromHex('18 00 0410'), u32(65), fromHex('0201 00'))));
  });

  it('GET_STATS radio: noise floor, last rssi/snr, air time secs (fw: :1928-1942)', async () => {
    const h = harness();
    const st = h.ctx.mesh.stats as MeshStats;
    st.lastRssi = -72;
    st.lastSnr = 9.5;
    h.state.txAirMs = 12_345;
    h.state.rxAirMs = 999;
    await send(h, '38 01');
    // noise_floor -120 (i16), rssi -72 (i8), snr 9.5*4 = 38 (i8), tx 12 s, rx 0 s
    expect(lastReplyBytes(h)).toBe(toHex(concatBytes(fromHex('18 01 88ff b8 26'), u32(12), u32(0))));
  });

  it('GET_STATS packets from the router counters (fw: :1943-1961)', async () => {
    const h = harness();
    Object.assign(h.ctx.mesh.stats as MeshStats, {
      rawRecv: 7,
      rawSent: 6,
      sentFlood: 5,
      sentDirect: 4,
      recvFlood: 3,
      recvDirect: 2,
      recvErrors: 1,
    });
    await send(h, '38 02');
    expect(lastReplyBytes(h)).toBe(
      toHex(concatBytes(fromHex('18 02'), u32(7), u32(6), u32(5), u32(4), u32(3), u32(2), u32(1))),
    );
    expect(h.replies.at(-1)).toMatchObject({ statsType: STATS_TYPE.PACKETS, recv: 7 });
  });

  it('GET_STATS unknown sub-type → ILLEGAL_ARG; missing → UNSUPPORTED_CMD (fw: :1914, :1962-1963)', async () => {
    const h = harness();
    await send(h, '38 03');
    await send(h, '38');
    expect(h.replies).toEqual([err(ERR_CODE.ILLEGAL_ARG), err(ERR_CODE.UNSUPPORTED_CMD)]);
  });
});

describe('advert name / location / self advert', () => {
  it('SET_ADVERT_NAME keeps at most 31 bytes (fw: :1259-1265)', async () => {
    const h = harness();
    await send(h, concatBytes(Uint8Array.of(0x08), enc.encode('x'.repeat(40))));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.state.prefs.nodeName).toBe('x'.repeat(31));
  });

  it('SET_ADVERT_LATLON stores degrees; out of range → ILLEGAL_ARG (fw: :1266-1280)', async () => {
    const h = harness();
    await send(h, concatBytes(Uint8Array.of(0x0e), i32(37_774_929), i32(-122_419_416)));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.state.prefs.nodeLat).toBeCloseTo(37.774929, 9);
    await send(h, concatBytes(Uint8Array.of(0x0e), i32(90_000_001), i32(0)));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG));
    expect(h.state.prefs.nodeLat).toBeCloseTo(37.774929, 9);
    await send(h, concatBytes(Uint8Array.of(0x01), new Uint8Array(7)));
    const self = h.replies.at(-1) as Extract<Frame, { type: 'SELF_INFO' }>;
    // (int32_t)(node_lat * 1000000.0), truncating (fw: :1093)
    expect(Math.round(self.lat * 1e6)).toBe(Math.trunc(37.774929 * 1e6));
  });

  it('SEND_SELF_ADVERT zero-hop by default, name only when advert_loc_policy is NONE (fw: :1297-1316)', async () => {
    const h = harness({ prefs: { nodeLat: 1.5, nodeLon: 2.5 } });
    await send(h, '07');
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.transmits).toHaveLength(1);
    const t = h.transmits[0];
    expect(t?.route).toEqual({ route: 'zero-hop' });
    expect(t?.packet.payloadType).toBe(PAYLOAD_TYPE.ADVERT);
    expect(t?.packet.payload.subarray(0, 32)).toEqual(h.identity.publicKey);
    const appData = t?.packet.payload.subarray(32 + 4 + 64) as Uint8Array;
    expect(appData[0]).toBe(0x81); // ADV_TYPE_CHAT | ADV_NAME_MASK, no ADV_LATLON_MASK
    expect(new TextDecoder().decode(appData.subarray(1))).toBe(h.state.prefs.nodeName);
  });

  it('SEND_SELF_ADVERT 1 floods with the default scope only, and includes location when shared', async () => {
    const h = harness({ prefs: { nodeLat: 1.5, nodeLon: 2.5, advertLocPolicy: 1 } });
    await send(h, '07 01');
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.transmits[0]?.route).toEqual({ route: 'flood', scope: 'default' });
    const appData = h.transmits[0]?.packet.payload.subarray(100) as Uint8Array;
    expect(appData[0]).toBe(0x91); // ADV_TYPE_CHAT | ADV_LATLON_MASK | ADV_NAME_MASK
  });
});

describe('radio params', () => {
  const params = (freqKhz: number, bwHz: number, sf: number, cr: number, repeat?: number) =>
    concatBytes(
      Uint8Array.of(0x0b),
      u32(freqKhz),
      u32(bwHz),
      Uint8Array.of(sf, cr),
      repeat === undefined ? new Uint8Array(0) : Uint8Array.of(repeat),
    );

  it('SET_RADIO_PARAMS stores float prefs and clears client repeat when the byte is absent (fw: :1424-1459)', async () => {
    const h = harness({ prefs: { clientRepeat: true } });
    await send(h, params(869_525, 62_500, 8, 8));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.state.prefs).toMatchObject({ sf: 8, cr: 8, clientRepeat: false });
    expect(h.state.prefs.freqMhz).toBe(Math.fround(869.525));
    expect(h.state.prefs.bwKhz).toBe(62.5);
    await send(h, concatBytes(Uint8Array.of(0x01), new Uint8Array(7)));
    expect(h.replies.at(-1)).toMatchObject({ type: 'SELF_INFO', sf: 8, cr: 8, bwKhz: 62.5 });
  });

  it('SET_RADIO_PARAMS validates ranges and the repeat frequency (fw: :1439-1442, :1032-1048)', async () => {
    const h = harness();
    await send(h, params(869_525, 250_000, 11, 5, 1)); // repeat on a non-allowed freq
    await send(h, params(149_999, 250_000, 11, 5));
    await send(h, params(915_000, 6_999, 11, 5));
    await send(h, params(915_000, 250_000, 13, 5));
    await send(h, params(915_000, 250_000, 11, 9));
    expect(h.replies).toEqual(Array(5).fill(err(ERR_CODE.ILLEGAL_ARG)));
    await send(h, params(869_495, 250_000, 11, 5, 1));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.state.prefs.clientRepeat).toBe(true);
    await send(h, '16 03');
    expect(h.replies.at(-1)).toMatchObject({ clientRepeat: true });
  });

  it('SET_RADIO_TX_POWER accepts -9..MAX_LORA_TX_POWER (fw: :1460-1469)', async () => {
    const h = harness();
    await send(h, '0c f7'); // -9
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.state.prefs.txPowerDbm).toBe(-9);
    await send(h, '0c f6'); // -10
    await send(h, '0c 15'); // 21 > 20
    expect(h.replies.slice(-2)).toEqual([err(ERR_CODE.ILLEGAL_ARG), err(ERR_CODE.ILLEGAL_ARG)]);
    const hi = harness({ profile: { ...FW_1_18_PROFILE, maxTxPowerDbm: 22 } });
    await send(hi, '0c 16');
    expect(hi.replies.at(-1)).toEqual(OK);
  });

  it('SET/GET_TUNING_PARAMS round trip in float (fw: :1470-1487)', async () => {
    const h = harness();
    await send(h, concatBytes(Uint8Array.of(0x15), u32(2_500), u32(1_750)));
    expect(h.replies.at(-1)).toEqual(OK);
    await send(h, '2b');
    expect(lastReplyBytes(h)).toBe(toHex(concatBytes(Uint8Array.of(0x17), u32(2_500), u32(1_750))));
  });

  it('SET_OTHER_PARAMS applies only the bytes present (fw: :1488-1503)', async () => {
    const h = harness({ prefs: { multiAcks: 1, advertLocPolicy: 1 } });
    await send(h, '26 01');
    expect(h.state.prefs).toMatchObject({ manualAddContacts: 1, multiAcks: 1, advertLocPolicy: 1 });
    await send(h, '26 00 26 00 02');
    expect(h.state.prefs).toMatchObject({
      manualAddContacts: 0,
      telemetryModes: { base: 2, loc: 1, env: 2 },
      advertLocPolicy: 0,
      multiAcks: 2,
    });
    expect(h.replies).toEqual([OK, OK]);
  });

  it('SET_PATH_HASH_MODE (fw: :1504-1511)', async () => {
    const h = harness();
    await send(h, '3d 00 02');
    expect(h.state.prefs.pathHashMode).toBe(2);
    await send(h, '3d 00 03'); // >= 3
    await send(h, '3d 01 01'); // byte 1 must be 0 → falls through
    expect(h.replies).toEqual([OK, err(ERR_CODE.ILLEGAL_ARG), err(ERR_CODE.UNSUPPORTED_CMD)]);
  });

  it('GET_ALLOWED_REPEAT_FREQ lists the build ranges (fw: :1032-1040, :2036-2044)', async () => {
    const h = harness();
    await send(h, '3c');
    expect(lastReplyBytes(h)).toBe(
      toHex(
        concatBytes(Uint8Array.of(0x1a), u32(433_000), u32(433_000), u32(869_495), u32(869_495), u32(918_000), u32(918_000)),
      ),
    );
  });
});

describe('auto-add, custom vars, pin', () => {
  it('SET/GET_AUTOADD_CONFIG with max hops clamp 64 (fw: :2023-2035)', async () => {
    const h = harness();
    await send(h, '3a 1e');
    await send(h, '3b');
    expect(lastReplyBytes(h)).toBe('191e00');
    await send(h, '3a 02 c8');
    await send(h, '3b');
    expect(lastReplyBytes(h)).toBe('190240');
  });

  it('custom vars: only SensorManager settings can be set (fw: :1853-1892, helpers-SensorManager.h:22-25)', async () => {
    const h = harness();
    await send(h, '28');
    expect(lastReplyBytes(h)).toBe('15');
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps:1')));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG));
    h.state.sensors = sensorSettingsFromRecord({ gps: '0', gps_interval: '60' });
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps:1')));
    expect(h.replies.at(-1)).toEqual(OK);
    await send(h, '28');
    expect(lastReplyBytes(h)).toBe(toHex(concatBytes(Uint8Array.of(0x15), enc.encode('gps:1,gps_interval:60'))));
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps1')));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG)); // no ':' (fw: :1891)
  });

  it('custom vars: a GPS board lists only gps as 1/0; gps_interval is write-only (issue #21)', async () => {
    // upstream src/helpers/sensors/EnvironmentSensorManager.cpp:702-744 @ companion-v1.18.0
    const h = harness();
    const gps = gpsSensorSettings();
    h.state.sensors = gps;
    const vars = async () => {
      await send(h, '28');
      return new TextDecoder().decode(fromHex(lastReplyBytes(h)).subarray(1));
    };
    expect(await vars()).toBe('gps:0');
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps_interval:900')));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(gps.intervalSec).toBe(900);
    expect(await vars()).toBe('gps:0'); // never lists gps_interval
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps:yes')));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(await vars()).toBe('gps:1'); // any value but "0" starts it; reported as "1"
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps:0')));
    expect(await vars()).toBe('gps:0');
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps_interval:0')));
    expect(gps.intervalSec).toBe(1); // 0 → 1
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps_interval:-1')));
    expect(gps.intervalSec).toBe(0xffff_ffff); // atoi → uint32_t
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('mode:eco')));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG));
  });

  it('custom vars: a GPS board with no GPS detected lists nothing and refuses gps, but takes gps_interval', async () => {
    const h = harness();
    h.state.sensors = gpsSensorSettings({ detected: false });
    await send(h, '28');
    expect(lastReplyBytes(h)).toBe('15');
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps:1')));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG));
    await send(h, concatBytes(Uint8Array.of(0x29), enc.encode('gps_interval:30')));
    expect(h.replies.at(-1)).toEqual(OK);
  });

  it('SET_DEVICE_PIN: 0 or 6 digits (fw: :1839-1852)', async () => {
    const h = harness();
    await send(h, concatBytes(Uint8Array.of(0x25), u32(123_456)));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.state.prefs.blePin).toBe(123_456);
    await send(h, concatBytes(Uint8Array.of(0x25), u32(12_345)));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG));
    await send(h, concatBytes(Uint8Array.of(0x25), u32(0)));
    expect(h.state.prefs.blePin).toBe(0);
  });
});

describe('flood scope', () => {
  it('SET_FLOOD_SCOPE_KEY op 0 sets/resets the send scope, op 1 forces un-scoped (fw: :1978-1988)', async () => {
    const h = harness();
    const key = fromHex('00112233445566778899aabbccddeeff');
    await send(h, concatBytes(Uint8Array.of(0x36, 0), key));
    expect(h.state.sendScope).toEqual(key);
    await send(h, '36 01');
    expect(h.state.sendUnscoped).toBe(true);
    await send(h, '36 00');
    expect(h.state.sendScope).toBeNull();
    expect(h.state.sendUnscoped).toBe(false);
    await send(h, concatBytes(Uint8Array.of(0x36, 0), new Uint8Array(16))); // all-zero key = TransportKey::isNull
    expect(h.state.sendScope).toBeNull();
    await send(h, '36 02');
    expect(h.replies).toEqual([OK, OK, OK, OK, err(ERR_CODE.UNSUPPORTED_CMD)]);
  });

  it('SET/GET_DEFAULT_FLOOD_SCOPE (fw: :1989-2014)', async () => {
    const h = harness();
    await send(h, '40');
    expect(lastReplyBytes(h)).toBe('1c'); // no default scope → code only (fw: :2013)
    const key = fromHex('0f0e0d0c0b0a09080706050403020100');
    await send(h, concatBytes(Uint8Array.of(0x3f), cstr('bayarea', 31), key));
    expect(h.replies.at(-1)).toEqual(OK);
    await send(h, '40');
    expect(lastReplyBytes(h)).toBe(toHex(concatBytes(Uint8Array.of(0x1c), cstr('bayarea', 31), key)));
    await send(h, concatBytes(Uint8Array.of(0x3f), new Uint8Array(47))); // empty name → ILLEGAL_ARG (fw: :1998)
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG));
    await send(h, '3f');
    expect(h.replies.at(-1)).toEqual(OK); // short = clear (fw: :2000-2004)
    expect(h.state.prefs.defaultScope).toBeUndefined();
  });
});

describe('connections, keys and signing', () => {
  it('HAS_CONNECTION reflects the BaseChatMesh connections table (fw: :1741-1747)', async () => {
    const h = harness();
    const server = createIdentity(createPrng(9)).publicKey;
    await send(h, concatBytes(Uint8Array.of(0x1c), server));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.NOT_FOUND));
    expect(h.state.startConnection(server, 60, h.clock.now(), h.rtc.now())).toBe(true);
    await send(h, concatBytes(Uint8Array.of(0x1c), server));
    expect(h.replies.at(-1)).toEqual(OK);
    h.state.stopConnection(server);
    await send(h, concatBytes(Uint8Array.of(0x1c), server));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.NOT_FOUND));
  });

  it('EXPORT_PRIVATE_KEY returns the 64-byte expanded key, or DISABLED (fw: :1528-1536)', async () => {
    const h = harness();
    await send(h, '17');
    expect(lastReplyBytes(h)).toBe(`0e${toHex(h.identity.privateKey)}`);
    const off: RadioProfile = { ...FW_1_18_PROFILE, privateKeyExport: false };
    const d = harness({ profile: off });
    await send(d, '17');
    expect(lastReplyBytes(d)).toBe('0f');
  });

  it('IMPORT_PRIVATE_KEY validates, swaps identity and invalidates ECDH caches (fw: :1537-1556)', async () => {
    const h = harness();
    const peer = RadioState.newContact(createIdentity(createPrng(5)).publicKey);
    h.state.contacts.push(peer);
    h.ctx.sharedSecret(peer);
    expect(peer.sharedSecret).toBeDefined();
    const anon = RadioState.newContact(createIdentity(createPrng(6)).publicKey);
    h.state.anonContacts[0] = anon;
    await send(h, concatBytes(Uint8Array.of(0x18), new Uint8Array(64))); // zero key fails validatePrivateKey
    expect(h.state.anonContacts[0]).toBe(anon); // untouched on error
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.ILLEGAL_ARG));
    const next = createIdentity(createPrng(77));
    await send(h, concatBytes(Uint8Array.of(0x18), next.privateKey));
    expect(h.replies.at(-1)).toEqual(OK);
    expect(h.ctx.identity.publicKey).toEqual(next.publicKey);
    expect(peer.sharedSecret).toBeUndefined();
    expect(h.state.contacts).toEqual([peer]);
    // resetContacts() memsets the transient anon slots, which are never saved (fw: helpers-BaseChatMesh.h:97-100, MyMesh.cpp:2066-2068)
    expect(h.state.anonContacts).toEqual(RadioState.emptyAnonSlots());
    await send(h, '17');
    expect(lastReplyBytes(h)).toBe(`0e${toHex(next.privateKey)}`);
    const d = harness({ profile: { ...FW_1_18_PROFILE, privateKeyImport: false } });
    await send(d, concatBytes(Uint8Array.of(0x18), next.privateKey));
    expect(d.replies).toEqual([{ type: 'DISABLED' }]);
  });

  it('SIGN_START/DATA/FINISH (fw: :1781-1812)', async () => {
    const h = harness();
    await send(h, '22 01');
    await send(h, '23');
    expect(h.replies).toEqual([err(ERR_CODE.BAD_STATE), err(ERR_CODE.BAD_STATE)]);
    await send(h, '21');
    expect(lastReplyBytes(h)).toBe('1300' + '00200000'); // reserved 0, MAX_SIGN_DATA_LEN 8192 (fw: :1782-1786)
    await send(h, concatBytes(Uint8Array.of(0x22), enc.encode('hello ')));
    await send(h, concatBytes(Uint8Array.of(0x22), enc.encode('world')));
    expect(h.replies.slice(-2)).toEqual([OK, OK]);
    await send(h, '23');
    const sig = h.replies.at(-1) as Extract<Frame, { type: 'SIGNATURE' }>;
    expect(sig.type).toBe('SIGNATURE');
    expect(verifySignature(h.identity.publicKey, enc.encode('hello world'), sig.signature)).toBe(true);
    await send(h, '23');
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.BAD_STATE)); // buffer freed (fw: :1805-1806)
    await send(h, '21');
    await send(h, concatBytes(Uint8Array.of(0x22), new Uint8Array(150)));
    h.state.signData = new Uint8Array(8192 - 10);
    await send(h, concatBytes(Uint8Array.of(0x22), new Uint8Array(11)));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.TABLE_FULL)); // fw: :1794-1795
  });
});

describe('reboot and factory reset', () => {
  it('REBOOT: no reply, the board reboots (fw: :1512-1516)', async () => {
    const h = harness();
    await send(h, concatBytes(Uint8Array.of(0x13), enc.encode('reboot')));
    expect(h.replies).toEqual([]);
    expect(h.rebooted).toBe(1);
    await send(h, concatBytes(Uint8Array.of(0x13), enc.encode('reboo!')));
    expect(h.replies).toEqual([err(ERR_CODE.UNSUPPORTED_CMD)]);
    expect(h.rebooted).toBe(1);
  });

  it('FACTORY_RESET: no reply (serial disabled first), new identity and defaults, Public channel only, reboot (fw: :1965-1977, :945-1003)', async () => {
    const h = harness({ prefs: { nodeName: 'Base', blePin: 123456 } });
    const oldPub = h.ctx.identity.publicKey;
    h.state.contacts.push(RadioState.newContact(createIdentity(createPrng(3)).publicKey));
    h.state.setChannel(1, {
      name: '#test',
      secret: new Uint8Array(16).fill(1),
      hash: channelHash(new Uint8Array(16).fill(1)),
    });
    await send(h, concatBytes(Uint8Array.of(0x33), enc.encode('reset')));
    expect(h.replies).toEqual([]);
    expect(h.rebooted).toBe(1);
    expect(h.ctx.identity.publicKey).not.toEqual(oldPub);
    expect(h.state.contacts).toEqual([]);
    expect(h.state.channels[0]?.name).toBe('Public');
    expect(h.state.channels.filter((c) => c.name !== '')).toHaveLength(1);
    expect(h.state.prefs.nodeName).toBe(toHex(h.ctx.identity.publicKey.subarray(0, 4)).toUpperCase());
    expect(h.state.prefs.blePin).toBe(0);
    await send(h, concatBytes(Uint8Array.of(0x33), enc.encode('rese')));
    expect(h.replies.at(-1)).toEqual(err(ERR_CODE.UNSUPPORTED_CMD));
  });

  it('FACTORY_RESET restores the CLI-only NodePrefs too (formatFileSystem; fw: :1965-1976, :913-944)', async () => {
    const h = harness();
    const defaults = { ...companionCliPrefs(h.state) };
    for (const c of [
      'set tz.offset 5',
      'set cad on',
      'set int.thresh 14',
      'set agc.reset.interval 8',
      'set radio.rxgain off',
    ]) {
      expect(runCompanionCli(h.ctx, c, 0).handled, c).toBe(true);
    }
    expect(companionCliPrefs(h.state)).not.toEqual(defaults);
    expect(runCompanionCli(h.ctx, 'get tz.offset', 0).reply).toBe('> 5');
    await send(h, concatBytes(Uint8Array.of(0x33), enc.encode('reset')));
    expect(h.replies).toEqual([]);
    expect(companionCliPrefs(h.state)).toEqual(defaults);
    expect(runCompanionCli(h.ctx, 'get tz.offset', 0).reply).toBe('> 0');
  });
});

describe('dispatcher fall-through', () => {
  it('unknown codes and the unassigned range 44..49 / 53 → ERR UNSUPPORTED_CMD without a warning (fw: :2059-2060)', async () => {
    const h = harness();
    for (const code of [44, 49, 53, 0x7f]) await send(h, Uint8Array.of(code));
    expect(h.replies).toEqual(Array(4).fill(err(ERR_CODE.UNSUPPORTED_CMD)));
    expect(h.warnings).toEqual([]);
  });

  it('a real command with no handler → ERR UNSUPPORTED_CMD and a "not implemented" warning', async () => {
    // Every firmware command has a handler since M3, so the fall-back is exercised with a handler map that lacks one.
    const h = harness();
    const { RUN_CLI_COMMAND: _omit, ...withoutCli } = HANDLERS;
    await send(h, concatBytes(Uint8Array.of(0x42), enc.encode('ver')), withoutCli); // RUN_CLI_COMMAND
    expect(h.replies).toEqual([err(ERR_CODE.UNSUPPORTED_CMD)]);
    expect(h.warnings).toEqual(['mock: not implemented: RUN_CLI_COMMAND']);
  });

  it('replies decode with src/codec', async () => {
    const h = harness();
    await send(h, '16 03');
    const bytes = encodeFrame(h.replies[0] as Frame, h.ctx.codec);
    expect(decodeFrame(bytes)).toEqual(h.replies[0]);
  });
});
