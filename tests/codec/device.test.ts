/**
 * Device-feature companion codec (src/codec/device.ts).
 *
 * Golden vectors are hand-derived from firmware companion-v1.18.0 (`docs/firmware/companion_radio-MyMesh.cpp`,
 * cited per case). Oracle checks use @andyshinn/meshcore-ts (devDependency only, DESIGN §3): its public
 * `Protocol.build*` / `parse*` helpers, plus a `MeshCoreSession` driven over a fake transport so that its
 * (otherwise internal) command encoders and reply decoders can be compared against ours.
 */
import { Errors, MeshCoreSession, Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import {
  allowedRepeatFreqCodec,
  appStartCodec,
  autoaddConfigCodec,
  battAndStorageCodec,
  cliReplyCodec,
  currTimeCodec,
  customVarsCodec,
  type DeviceCommand,
  type DeviceFrame,
  defaultFloodScopeCodec,
  deviceCommandCodecs,
  deviceFrameCodecs,
  deviceInfoCodec,
  deviceQueryCodec,
  disabledCodec,
  errCodec,
  exportPrivateKeyCodec,
  factoryResetCodec,
  getAllowedRepeatFreqCodec,
  getAutoaddConfigCodec,
  getBattAndStorageCodec,
  getCustomVarsCodec,
  getDefaultFloodScopeCodec,
  getDeviceTimeCodec,
  getStatsCodec,
  getTuningParamsCodec,
  hasConnectionCodec,
  importPrivateKeyCodec,
  okCodec,
  privateKeyCodec,
  rebootCodec,
  runCliCommandCodec,
  type SelfInfoFrame,
  selfInfoCodec,
  sendSelfAdvertCodec,
  setAdvertLatLonCodec,
  setAdvertNameCodec,
  setAutoaddConfigCodec,
  setCustomVarCodec,
  setDefaultFloodScopeCodec,
  setDevicePinCodec,
  setDeviceTimeCodec,
  setFloodScopeKeyCodec,
  setOtherParamsCodec,
  setPathHashModeCodec,
  setRadioParamsCodec,
  setRadioTxPowerCodec,
  setTuningParamsCodec,
  signatureCodec,
  signDataCodec,
  signFinishCodec,
  signStartCodec,
  signStartFrameCodec,
  statsCodec,
  tuningParamsCodec,
} from '../../src/codec/device.js';
import { CodecError } from '../../src/codec/errors.js';
import { type CodecContext, type CommandCodec, DEFAULT_CODEC_CONTEXT, type FrameCodec } from '../../src/codec/types.js';
import { CMD, COMPANION_DEFAULTS, ERR_CODE, RESP, STATS_TYPE } from '../../src/constants/companion.js';
import { ByteReader, ByteWriter, fromHex, toHex } from '../../src/util/bytes.js';

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

const CTX: CodecContext = DEFAULT_CODEC_CONTEXT;
const { UNSUPPORTED_CMD, ILLEGAL_ARG } = ERR_CODE;

function encCmd<T extends { type: string }>(codec: CommandCodec<T>, cmd: T, ctx: CodecContext = CTX): Uint8Array {
  const w = new ByteWriter();
  w.u8(codec.code);
  codec.encode(cmd, w, ctx);
  return w.finish();
}
function decCmd<T extends { type: string }>(codec: CommandCodec<T>, frame: Uint8Array, ctx: CodecContext = CTX): T {
  const r = new ByteReader(frame);
  expect(r.u8()).toBe(codec.code);
  return codec.decode(r, ctx);
}
function encFrame<T extends { type: string }>(codec: FrameCodec<T>, f: T, ctx: CodecContext = CTX): Uint8Array {
  const w = new ByteWriter();
  w.u8(codec.code);
  codec.encode(f, w, ctx);
  return w.finish();
}
function decFrame<T extends { type: string }>(codec: FrameCodec<T>, frame: Uint8Array, ctx: CodecContext = CTX): T {
  const r = new ByteReader(frame);
  expect(r.u8()).toBe(codec.code);
  return codec.decode(r, ctx);
}
function seq(n: number, start = 0): Uint8Array {
  return Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
}
/** ASCII text as hex, NUL-padded to `size` bytes. */
function asciiHex(s: string, size = s.length): string {
  return toHex(Buffer.from(s, 'ascii')).padEnd(size * 2, '0');
}
function hx(...parts: (string | Uint8Array)[]): string {
  return parts.map((p) => (typeof p === 'string' ? p.replace(/\s+/g, '') : toHex(p))).join('');
}
function codecErr(fn: () => unknown): CodecError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CodecError);
    return e as CodecError;
  }
  throw new Error('expected a CodecError');
}

const PUBKEY = seq(32, 0x10);
const PRVKEY = seq(64, 0x00);
const SIG = seq(64, 0x40);
const SCOPE_KEY = seq(16, 0xa0);

// ---------------------------------------------------------------------------------------------
// command golden vectors
// ---------------------------------------------------------------------------------------------

interface CmdCase {
  name: string;
  codec: CommandCodec<DeviceCommand>;
  value: DeviceCommand;
  hex: string;
  ctx?: CodecContext;
}
function cmdCase<T extends DeviceCommand>(
  name: string,
  codec: CommandCodec<T>,
  value: T,
  hex: string,
  ctx?: CodecContext,
): CmdCase {
  return {
    name,
    codec: codec as unknown as CommandCodec<DeviceCommand>,
    value,
    hex: hex.replace(/\s+/g, ''),
    ...(ctx ? { ctx } : {}),
  };
}

const cmdCases: CmdCase[] = [
  // fw: companion_radio-MyMesh.cpp:1076-1080 — code, reserved[7], app_name
  cmdCase(
    'APP_START',
    appStartCodec,
    { type: 'APP_START', reserved: fromHex('03000000000000'), appName: 'test' },
    '01 03000000000000 74657374',
  ),
  // fw: companion_radio-MyMesh.cpp:1281
  cmdCase('GET_DEVICE_TIME', getDeviceTimeCodec, { type: 'GET_DEVICE_TIME' }, '05'),
  // fw: companion_radio-MyMesh.cpp:1287-1289 — u32 LE 1700000000 = 0x6553F100
  cmdCase('SET_DEVICE_TIME', setDeviceTimeCodec, { type: 'SET_DEVICE_TIME', epochSecs: 1_700_000_000 }, '06 00f15365'),
  // fw: companion_radio-MyMesh.cpp:1305 — optional byte 1, 1 = flood
  cmdCase('SEND_SELF_ADVERT flood', sendSelfAdvertCodec, { type: 'SEND_SELF_ADVERT', flood: true }, '07 01'),
  cmdCase('SEND_SELF_ADVERT zero-hop', sendSelfAdvertCodec, { type: 'SEND_SELF_ADVERT', flood: false }, '07 00'),
  cmdCase('SEND_SELF_ADVERT bare', sendSelfAdvertCodec, { type: 'SEND_SELF_ADVERT' }, '07'),
  // fw: companion_radio-MyMesh.cpp:1259-1263
  cmdCase('SET_ADVERT_NAME', setAdvertNameCodec, { type: 'SET_ADVERT_NAME', name: 'Alice' }, '08 416c696365'),
  // fw: companion_radio-MyMesh.cpp:1424-1433 — freq kHz 910525 = 0x0DE4BD, bw Hz 62500 = 0xF424, sf, cr
  cmdCase(
    'SET_RADIO_PARAMS',
    setRadioParamsCodec,
    { type: 'SET_RADIO_PARAMS', freqMhz: 910.525, bwKhz: 62.5, sf: 7, cr: 5 },
    '0b bde40d00 24f40000 07 05',
  ),
  // fw: companion_radio-MyMesh.cpp:1435-1437 — optional repeat byte (v9+)
  cmdCase(
    'SET_RADIO_PARAMS +repeat',
    setRadioParamsCodec,
    { type: 'SET_RADIO_PARAMS', freqMhz: 869.495, bwKhz: 250, sf: 11, cr: 8, repeat: true },
    '0b 77440d00 90d00300 0b 08 01',
  ),
  // fw: companion_radio-MyMesh.cpp:1461 — int8
  cmdCase('SET_RADIO_TX_POWER', setRadioTxPowerCodec, { type: 'SET_RADIO_TX_POWER', txPowerDbm: -5 }, '0c fb'),
  // fw: companion_radio-MyMesh.cpp:1266-1272 — int32 lat/lon × 1e6 (37774929 = 0x02406651, -122419416 = 0xF8B40728)
  cmdCase(
    'SET_ADVERT_LATLON',
    setAdvertLatLonCodec,
    { type: 'SET_ADVERT_LATLON', lat: 37.774929, lon: -122.419416 },
    '0e 51664002 2807b4f8',
  ),
  cmdCase(
    'SET_ADVERT_LATLON +alt',
    setAdvertLatLonCodec,
    { type: 'SET_ADVERT_LATLON', lat: -33.5, lon: 151.25, alt: 100 },
    '0e a0d400fe 50e40309 64000000',
  ),
  // fw: companion_radio-MyMesh.cpp:1512 — "reboot"
  cmdCase('REBOOT', rebootCodec, { type: 'REBOOT' }, '13 7265626f6f74'),
  // fw: companion_radio-MyMesh.cpp:1517
  cmdCase('GET_BATT_AND_STORAGE', getBattAndStorageCodec, { type: 'GET_BATT_AND_STORAGE' }, '14'),
  // fw: companion_radio-MyMesh.cpp:1470-1478 — u32 ×1000 each (500, 1000)
  cmdCase(
    'SET_TUNING_PARAMS',
    setTuningParamsCodec,
    { type: 'SET_TUNING_PARAMS', rxDelayBase: 0.5, airtimeFactor: 1 },
    '15 f4010000 e8030000',
  ),
  // fw: companion_radio-MyMesh.cpp:1056-1057
  cmdCase('DEVICE_QUERY', deviceQueryCodec, { type: 'DEVICE_QUERY', appTargetVer: 3 }, '16 03'),
  // fw: companion_radio-MyMesh.cpp:1528
  cmdCase('EXPORT_PRIVATE_KEY', exportPrivateKeyCodec, { type: 'EXPORT_PRIVATE_KEY' }, '17'),
  // fw: companion_radio-MyMesh.cpp:1537, :1543 — 64-byte key from byte 1
  cmdCase('IMPORT_PRIVATE_KEY', importPrivateKeyCodec, { type: 'IMPORT_PRIVATE_KEY', privateKey: PRVKEY }, hx('18', PRVKEY)),
  // fw: companion_radio-MyMesh.cpp:1741-1742
  cmdCase('HAS_CONNECTION', hasConnectionCodec, { type: 'HAS_CONNECTION', publicKey: PUBKEY }, hx('1c', PUBKEY)),
  // fw: companion_radio-MyMesh.cpp:1781, :1793-1797, :1801
  cmdCase('SIGN_START', signStartCodec, { type: 'SIGN_START' }, '21'),
  cmdCase('SIGN_DATA', signDataCodec, { type: 'SIGN_DATA', data: fromHex('deadbeef') }, '22 deadbeef'),
  cmdCase('SIGN_FINISH', signFinishCodec, { type: 'SIGN_FINISH' }, '23'),
  // fw: companion_radio-MyMesh.cpp:1839-1846 — u32 123456 = 0x0001E240
  cmdCase('SET_DEVICE_PIN', setDevicePinCodec, { type: 'SET_DEVICE_PIN', pin: 123_456 }, '25 40e20100'),
  cmdCase('SET_DEVICE_PIN 0', setDevicePinCodec, { type: 'SET_DEVICE_PIN', pin: 0 }, '25 00000000'),
  // fw: companion_radio-MyMesh.cpp:1488-1499 — manual, env<<4|loc<<2|base = 0<<4|1<<2|2 = 0x06, loc policy, multi acks
  cmdCase(
    'SET_OTHER_PARAMS full',
    setOtherParamsCodec,
    {
      type: 'SET_OTHER_PARAMS',
      manualAddContacts: 1,
      telemetryModes: { base: 2, loc: 1, env: 0 },
      advertLocPolicy: 1,
      multiAcks: 1,
    },
    '26 01 06 01 01',
  ),
  cmdCase(
    'SET_OTHER_PARAMS telemetry only',
    setOtherParamsCodec,
    { type: 'SET_OTHER_PARAMS', manualAddContacts: 0, telemetryModes: { base: 1, loc: 2, env: 2 } },
    '26 00 29',
  ),
  cmdCase('SET_OTHER_PARAMS manual only', setOtherParamsCodec, { type: 'SET_OTHER_PARAMS', manualAddContacts: 1 }, '26 01'),
  // fw: companion_radio-MyMesh.cpp:1853
  cmdCase('GET_CUSTOM_VARS', getCustomVarsCodec, { type: 'GET_CUSTOM_VARS' }, '28'),
  // fw: companion_radio-MyMesh.cpp:1867-1872 — "name:value"
  cmdCase('SET_CUSTOM_VAR', setCustomVarCodec, { type: 'SET_CUSTOM_VAR', name: 'gps', value: '1' }, '29 6770733a31'),
  // fw: companion_radio-MyMesh.cpp:1481
  cmdCase('GET_TUNING_PARAMS', getTuningParamsCodec, { type: 'GET_TUNING_PARAMS' }, '2b'),
  // fw: companion_radio-MyMesh.cpp:1965 — "reset"
  cmdCase('FACTORY_RESET', factoryResetCodec, { type: 'FACTORY_RESET' }, '33 7265736574'),
  // fw: companion_radio-MyMesh.cpp:1978-1988
  cmdCase(
    'SET_FLOOD_SCOPE_KEY key',
    setFloodScopeKeyCodec,
    { type: 'SET_FLOOD_SCOPE_KEY', op: 0, key: SCOPE_KEY },
    hx('36 00', SCOPE_KEY),
  ),
  cmdCase('SET_FLOOD_SCOPE_KEY reset', setFloodScopeKeyCodec, { type: 'SET_FLOOD_SCOPE_KEY', op: 0 }, '36 00'),
  cmdCase('SET_FLOOD_SCOPE_KEY unscoped', setFloodScopeKeyCodec, { type: 'SET_FLOOD_SCOPE_KEY', op: 1 }, '36 01'),
  // fw: companion_radio-MyMesh.cpp:1914-1915
  cmdCase('GET_STATS', getStatsCodec, { type: 'GET_STATS', statsType: STATS_TYPE.RADIO }, '38 01'),
  // fw: companion_radio-MyMesh.cpp:2023-2027
  cmdCase('SET_AUTOADD_CONFIG', setAutoaddConfigCodec, { type: 'SET_AUTOADD_CONFIG', config: 0x1e, maxHops: 3 }, '3a 1e 03'),
  cmdCase('SET_AUTOADD_CONFIG no hops', setAutoaddConfigCodec, { type: 'SET_AUTOADD_CONFIG', config: 0x01 }, '3a 01'),
  // fw: companion_radio-MyMesh.cpp:2030, :2036
  cmdCase('GET_AUTOADD_CONFIG', getAutoaddConfigCodec, { type: 'GET_AUTOADD_CONFIG' }, '3b'),
  cmdCase('GET_ALLOWED_REPEAT_FREQ', getAllowedRepeatFreqCodec, { type: 'GET_ALLOWED_REPEAT_FREQ' }, '3c'),
  // fw: companion_radio-MyMesh.cpp:1504-1506 — reserved 0, mode
  cmdCase('SET_PATH_HASH_MODE', setPathHashModeCodec, { type: 'SET_PATH_HASH_MODE', mode: 1 }, '3d 00 01'),
  // fw: companion_radio-MyMesh.cpp:1989-1995 — name b[31] (C string) + key b[16]
  cmdCase(
    'SET_DEFAULT_FLOOD_SCOPE set',
    setDefaultFloodScopeCodec,
    { type: 'SET_DEFAULT_FLOOD_SCOPE', scope: { name: 'us-west', key: SCOPE_KEY } },
    hx('3f', asciiHex('us-west', 31), SCOPE_KEY),
  ),
  // fw: companion_radio-MyMesh.cpp:2000-2004 — short frame clears
  cmdCase('SET_DEFAULT_FLOOD_SCOPE clear', setDefaultFloodScopeCodec, { type: 'SET_DEFAULT_FLOOD_SCOPE' }, '3f'),
  // fw: companion_radio-MyMesh.cpp:2006
  cmdCase('GET_DEFAULT_FLOOD_SCOPE', getDefaultFloodScopeCodec, { type: 'GET_DEFAULT_FLOOD_SCOPE' }, '40'),
  // fw: companion_radio-MyMesh.cpp:1118-1122
  cmdCase('RUN_CLI_COMMAND', runCliCommandCodec, { type: 'RUN_CLI_COMMAND', command: 'ver' }, '42 766572'),
];

describe('device command codecs: golden vectors', () => {
  it('covers every command codec at least once', () => {
    const covered = new Set(cmdCases.map((c) => c.codec.type));
    expect([...covered].sort()).toEqual(deviceCommandCodecs.map((c) => c.type).sort());
  });

  it.each(cmdCases)('$name encodes to firmware bytes', ({ codec, value, hex, ctx }) => {
    expect(toHex(encCmd(codec, value, ctx))).toBe(hex);
  });

  it.each(cmdCases)('$name decodes firmware bytes', ({ codec, value, hex, ctx }) => {
    expect(decCmd(codec, fromHex(hex), ctx)).toEqual(value);
  });

  it.each(cmdCases)('$name round-trips (bytes → value → bytes)', ({ codec, hex, ctx }) => {
    expect(toHex(encCmd(codec, decCmd(codec, fromHex(hex), ctx), ctx))).toBe(hex);
  });
});

// ---------------------------------------------------------------------------------------------
// command decode: firmware parsing quirks
// ---------------------------------------------------------------------------------------------

describe('device command codecs: firmware parsing details', () => {
  it('APP_START: empty name at len 8; name stops at the first NUL (fw: companion_radio-MyMesh.cpp:1077, :1080)', () => {
    expect(decCmd(appStartCodec, fromHex('01 00000000000000'.replace(/ /g, '')))).toEqual({
      type: 'APP_START',
      reserved: new Uint8Array(7),
      appName: '',
    });
    expect(decCmd(appStartCodec, fromHex('0101000000000000616200ff')).appName).toBe('ab');
    // encode default reserved = zeros
    expect(toHex(encCmd(appStartCodec, { type: 'APP_START', appName: 'x' }))).toBe('0100000000000000' + '78');
  });

  it('empty-body commands ignore trailing bytes (meshcore-ts sends a key after GET_CUSTOM_VARS)', () => {
    expect(decCmd(getCustomVarsCodec, fromHex('28677073'))).toEqual({ type: 'GET_CUSTOM_VARS' });
    expect(decCmd(getDeviceTimeCodec, fromHex('05ff'))).toEqual({ type: 'GET_DEVICE_TIME' });
  });

  it('SEND_SELF_ADVERT floods only for byte 1 == 1 (fw: companion_radio-MyMesh.cpp:1305)', () => {
    expect(decCmd(sendSelfAdvertCodec, fromHex('0702'))).toEqual({ type: 'SEND_SELF_ADVERT', flood: false });
  });

  it('SET_ADVERT_NAME keeps at most 31 bytes, C-string (fw: companion_radio-MyMesh.cpp:1260-1263)', () => {
    const long = 'A'.repeat(40);
    expect(decCmd(setAdvertNameCodec, encCmd(setAdvertNameCodec, { type: 'SET_ADVERT_NAME', name: long })).name).toBe(
      'A'.repeat(31),
    );
    expect(decCmd(setAdvertNameCodec, fromHex('08 4142 00 4344'.replace(/ /g, ''))).name).toBe('AB');
  });

  it('guard-less commands zero-fill missing fields (stale bytes on a device)', () => {
    // fw: companion_radio-MyMesh.cpp:1424 (SET_RADIO_PARAMS has no length check)
    expect(decCmd(setRadioParamsCodec, fromHex('0b'))).toEqual({
      type: 'SET_RADIO_PARAMS',
      freqMhz: 0,
      bwKhz: 0,
      sf: 0,
      cr: 0,
    });
    // fw: companion_radio-MyMesh.cpp:1460-1461
    expect(decCmd(setRadioTxPowerCodec, fromHex('0c'))).toEqual({ type: 'SET_RADIO_TX_POWER', txPowerDbm: 0 });
    // fw: companion_radio-MyMesh.cpp:1470-1475
    expect(decCmd(setTuningParamsCodec, fromHex('15f401'))).toEqual({
      type: 'SET_TUNING_PARAMS',
      rxDelayBase: 0.5,
      airtimeFactor: 0,
    });
    // fw: companion_radio-MyMesh.cpp:1488-1489
    expect(decCmd(setOtherParamsCodec, fromHex('26'))).toEqual({ type: 'SET_OTHER_PARAMS', manualAddContacts: 0 });
    // fw: companion_radio-MyMesh.cpp:2023-2024
    expect(decCmd(setAutoaddConfigCodec, fromHex('3a'))).toEqual({ type: 'SET_AUTOADD_CONFIG', config: 0 });
  });

  it('SET_RADIO_PARAMS: any non-zero repeat byte enables repeat (fw: companion_radio-MyMesh.cpp:1447)', () => {
    expect(decCmd(setRadioParamsCodec, fromHex('0b77440d0090d003000b0802')).repeat).toBe(true);
    expect(decCmd(setRadioParamsCodec, fromHex('0b77440d0090d003000b0800')).repeat).toBe(false);
  });

  it('SET_ADVERT_LATLON: decoded as (double)e6 / 1e6, bounds inclusive (fw: companion_radio-MyMesh.cpp:1273-1275)', () => {
    const edge = encCmd(setAdvertLatLonCodec, { type: 'SET_ADVERT_LATLON', lat: 90, lon: -180 });
    expect(toHex(edge)).toBe('0e804a5d05 006b45f5'.replace(/ /g, ''));
    expect(decCmd(setAdvertLatLonCodec, edge)).toEqual({ type: 'SET_ADVERT_LATLON', lat: 90, lon: -180 });
  });

  it('SET_AUTOADD_CONFIG clamps max_hops to 64 (fw: companion_radio-MyMesh.cpp:2026)', () => {
    expect(decCmd(setAutoaddConfigCodec, fromHex('3a1ec8'))).toEqual({
      type: 'SET_AUTOADD_CONFIG',
      config: 0x1e,
      maxHops: 64,
    });
  });

  it('SET_CUSTOM_VAR splits at the first ":" (fw: companion_radio-MyMesh.cpp:1870-1872)', () => {
    const frame = encCmd(setCustomVarCodec, { type: 'SET_CUSTOM_VAR', name: 'url', value: 'http://x' });
    expect(decCmd(setCustomVarCodec, frame)).toEqual({ type: 'SET_CUSTOM_VAR', name: 'url', value: 'http://x' });
  });

  it('SET_FLOOD_SCOPE_KEY op 0 with < 16 key bytes resets (fw: companion_radio-MyMesh.cpp:1979-1983)', () => {
    expect(decCmd(setFloodScopeKeyCodec, fromHex('3600a0a1a2a3'))).toEqual({ type: 'SET_FLOOD_SCOPE_KEY', op: 0 });
  });

  it('SET_DEFAULT_FLOOD_SCOPE: name is the C string at byte 1; bytes after its NUL are ignored (fw: companion_radio-MyMesh.cpp:1991-1994)', () => {
    const nameField = `${asciiHex('eu', 3)}${'ff'.repeat(28)}`; // "eu\0" then stale bytes
    const frame = fromHex(hx('3f', nameField, SCOPE_KEY));
    expect(decCmd(setDefaultFloodScopeCodec, frame)).toEqual({
      type: 'SET_DEFAULT_FLOOD_SCOPE',
      scope: { name: 'eu', key: SCOPE_KEY },
    });
    // 30-byte name is the maximum (n < 31)
    const max = encCmd(setDefaultFloodScopeCodec, {
      type: 'SET_DEFAULT_FLOOD_SCOPE',
      scope: { name: 'n'.repeat(30), key: SCOPE_KEY },
    });
    expect(decCmd(setDefaultFloodScopeCodec, max)).toEqual({
      type: 'SET_DEFAULT_FLOOD_SCOPE',
      scope: { name: 'n'.repeat(30), key: SCOPE_KEY },
    });
    // anything shorter than 1+31+16 clears (fw: companion_radio-MyMesh.cpp:2000-2004)
    expect(decCmd(setDefaultFloodScopeCodec, fromHex(hx('3f', asciiHex('eu', 31))))).toEqual({
      type: 'SET_DEFAULT_FLOOD_SCOPE',
    });
  });

  it('RUN_CLI_COMMAND stops at NUL (fw: companion_radio-MyMesh.cpp:1122)', () => {
    expect(decCmd(runCliCommandCodec, fromHex('42766572007878')).command).toBe('ver');
  });

  it('raw name / command bytes kept when not valid UTF-8 (fw: companion_radio-MyMesh.cpp:1262 memcpy, :1122, :1993)', () => {
    // SET_ADVERT_NAME: 30 'A' + "é" (c3 a9) → the stored 31 bytes end in the lone lead byte c3
    const name = decCmd(setAdvertNameCodec, fromHex(hx('08', asciiHex('A'.repeat(30)), 'c3a9')));
    expect(name).toEqual({
      type: 'SET_ADVERT_NAME',
      name: `${'A'.repeat(30)}\ufffd`,
      nameBytes: fromHex(hx(asciiHex('A'.repeat(30)), 'c3')),
    });
    expect(toHex(encCmd(setAdvertNameCodec, name))).toBe(hx('08', asciiHex('A'.repeat(30)), 'c3'));
    expect(decCmd(setAdvertNameCodec, fromHex('08416c696365')).nameBytes).toBeUndefined(); // valid → name only
    // RUN_CLI_COMMAND: Latin-1 byte
    const cli = decCmd(runCliCommandCodec, fromHex(hx('42', asciiHex('set name Caf'), 'e9')));
    expect(cli.commandBytes).toEqual(fromHex(hx(asciiHex('set name Caf'), 'e9')));
    expect(toHex(encCmd(runCliCommandCodec, cli))).toBe(hx('42', asciiHex('set name Caf'), 'e9'));
    // SET_DEFAULT_FLOOD_SCOPE: name "r" e9 "g"
    const scope = decCmd(setDefaultFloodScopeCodec, fromHex(hx('3f', '72e967', '00'.repeat(28), SCOPE_KEY)));
    expect(scope.scope?.nameBytes).toEqual(fromHex('72e967'));
    expect(toHex(encCmd(setDefaultFloodScopeCodec, scope))).toBe(hx('3f', '72e967', '00'.repeat(28), SCOPE_KEY));
  });
});

// ---------------------------------------------------------------------------------------------
// command decode: malformed input → firmware's ERR code
// ---------------------------------------------------------------------------------------------

interface ErrCase {
  name: string;
  codec: CommandCodec<DeviceCommand>;
  hex: string;
  errCode: number;
  ctx?: CodecContext;
}
function errCase<T extends DeviceCommand>(
  name: string,
  codec: CommandCodec<T>,
  hex: string,
  errCode: number,
  ctx?: CodecContext,
): ErrCase {
  return {
    name,
    codec: codec as unknown as CommandCodec<DeviceCommand>,
    hex: hex.replace(/\s+/g, ''),
    errCode,
    ...(ctx ? { ctx } : {}),
  };
}

const FW13: CodecContext = { ...CTX, fwVerCode: 13 };
const FW11: CodecContext = { ...CTX, fwVerCode: 11 };

const errCases: ErrCase[] = [
  // Guards failing → fall through to ERR_CODE_UNSUPPORTED_CMD (fw: companion_radio-MyMesh.cpp:2059-2060)
  errCase('APP_START len 7 (fw :1077 len >= 8)', appStartCodec, '01 000000000000', UNSUPPORTED_CMD),
  errCase('SET_DEVICE_TIME len 4 (fw :1287 len >= 5)', setDeviceTimeCodec, '06 000000', UNSUPPORTED_CMD),
  errCase('SET_ADVERT_NAME len 1 (fw :1259 len >= 2)', setAdvertNameCodec, '08', UNSUPPORTED_CMD),
  errCase('SET_ADVERT_LATLON len 8 (fw :1266 len >= 9)', setAdvertLatLonCodec, '0e 51664002 2807b4', UNSUPPORTED_CMD),
  errCase('REBOOT short magic (fw :1512 memcmp)', rebootCodec, '13 7265626f6f', UNSUPPORTED_CMD),
  errCase('REBOOT wrong magic (fw :1512 memcmp)', rebootCodec, '13 5245424f4f54', UNSUPPORTED_CMD),
  errCase('DEVICE_QUERY len 1 (fw :1056 len >= 2)', deviceQueryCodec, '16', UNSUPPORTED_CMD),
  errCase('IMPORT_PRIVATE_KEY len 64 (fw :1537 len >= 65)', importPrivateKeyCodec, hx('18', seq(63)), UNSUPPORTED_CMD),
  errCase('HAS_CONNECTION len 32 (fw :1741 len >= 33)', hasConnectionCodec, hx('1c', seq(31)), UNSUPPORTED_CMD),
  errCase('SIGN_DATA len 1 (fw :1793 len > 1)', signDataCodec, '22', UNSUPPORTED_CMD),
  errCase('SET_DEVICE_PIN len 4 (fw :1839 len >= 5)', setDevicePinCodec, '25 40e201', UNSUPPORTED_CMD),
  errCase('SET_CUSTOM_VAR len 3 (fw :1867 len >= 4)', setCustomVarCodec, '29 613a', UNSUPPORTED_CMD),
  errCase('FACTORY_RESET short magic (fw :1965 memcmp)', factoryResetCodec, '33 72657365', UNSUPPORTED_CMD),
  errCase('SET_FLOOD_SCOPE_KEY len 1 (fw :1978 len >= 2)', setFloodScopeKeyCodec, '36', UNSUPPORTED_CMD),
  errCase('SET_FLOOD_SCOPE_KEY op 2 (fw :1978, :1986)', setFloodScopeKeyCodec, '36 02', UNSUPPORTED_CMD),
  errCase('SET_FLOOD_SCOPE_KEY op 1 before v12 (fw :1986 "ver 12+")', setFloodScopeKeyCodec, '36 01', UNSUPPORTED_CMD, FW11),
  errCase('GET_STATS len 1 (fw :1914 len >= 2)', getStatsCodec, '38', UNSUPPORTED_CMD),
  errCase('SET_PATH_HASH_MODE len 2 (fw :1504 len >= 3)', setPathHashModeCodec, '3d 00', UNSUPPORTED_CMD),
  errCase('SET_PATH_HASH_MODE byte 1 != 0 (fw :1504)', setPathHashModeCodec, '3d 01 01', UNSUPPORTED_CMD),
  errCase('RUN_CLI_COMMAND len 2 (fw :1118 len >= 3)', runCliCommandCodec, '42 76', UNSUPPORTED_CMD),
  errCase(
    'RUN_CLI_COMMAND on fw 13 (no branch in companion-v1.17.1)',
    runCliCommandCodec,
    '42 766572',
    UNSUPPORTED_CMD,
    FW13,
  ),
  // Explicit ILLEGAL_ARG from argument checks
  errCase('SET_ADVERT_LATLON lat > 90e6 (fw :1273, :1279)', setAdvertLatLonCodec, '0e 814a5d05 00000000', ILLEGAL_ARG),
  errCase('SET_ADVERT_LATLON lon < -180e6 (fw :1273, :1279)', setAdvertLatLonCodec, '0e 00000000 ff6a45f5', ILLEGAL_ARG),
  errCase('SET_DEVICE_PIN 99999 (fw :1846, :1851)', setDevicePinCodec, '25 9f860100', ILLEGAL_ARG),
  errCase('SET_DEVICE_PIN 1000000 (fw :1846, :1851)', setDevicePinCodec, '25 40420f00', ILLEGAL_ARG),
  errCase('SET_CUSTOM_VAR without ":" (fw :1870, :1891)', setCustomVarCodec, '29 67707331', ILLEGAL_ARG),
  errCase(
    'SET_CUSTOM_VAR ":" after NUL (fw :1868-1870 strchr on C string)',
    setCustomVarCodec,
    '29 6770730031 3a31',
    ILLEGAL_ARG,
  ),
  errCase('GET_STATS unknown sub-type (fw :1962-1963)', getStatsCodec, '38 03', ILLEGAL_ARG),
  errCase('SET_PATH_HASH_MODE mode 3 (fw :1505-1506)', setPathHashModeCodec, '3d 00 03', ILLEGAL_ARG),
  errCase(
    'SET_DEFAULT_FLOOD_SCOPE empty name (fw :1992 n > 0)',
    setDefaultFloodScopeCodec,
    hx('3f', '00'.repeat(31), SCOPE_KEY),
    ILLEGAL_ARG,
  ),
  errCase(
    'SET_DEFAULT_FLOOD_SCOPE 31-byte name, no NUL in field (fw :1991-1992 strlen < 31)',
    setDefaultFloodScopeCodec,
    hx('3f', asciiHex('n'.repeat(31)), '00', seq(15, 1)),
    ILLEGAL_ARG,
  ),
];

describe('device command codecs: malformed input → firmware ERR code', () => {
  it.each(errCases)('$name', ({ codec, hex, errCode, ctx }) => {
    const e = codecErr(() => decCmd(codec, fromHex(hex), ctx));
    expect(e.errCode).toBe(errCode);
  });

  it('encoders reject wrong-size fixed fields and inconsistent optional tails', () => {
    expect(
      codecErr(() => encCmd(hasConnectionCodec, { type: 'HAS_CONNECTION', publicKey: seq(31) })).errCode,
    ).toBeUndefined();
    expect(() => encCmd(importPrivateKeyCodec, { type: 'IMPORT_PRIVATE_KEY', privateKey: seq(32) })).toThrow(CodecError);
    expect(() => encCmd(setFloodScopeKeyCodec, { type: 'SET_FLOOD_SCOPE_KEY', op: 0, key: seq(15) })).toThrow(CodecError);
    expect(() =>
      encCmd(setDefaultFloodScopeCodec, { type: 'SET_DEFAULT_FLOOD_SCOPE', scope: { name: 'x', key: seq(8) } }),
    ).toThrow(CodecError);
    expect(() => encCmd(setOtherParamsCodec, { type: 'SET_OTHER_PARAMS', manualAddContacts: 0, multiAcks: 1 })).toThrow(
      CodecError,
    );
    expect(() =>
      encCmd(setOtherParamsCodec, {
        type: 'SET_OTHER_PARAMS',
        manualAddContacts: 0,
        telemetryModes: { base: 0, loc: 0, env: 0 },
        multiAcks: 1,
      }),
    ).toThrow(CodecError);
  });

  it('encoders do not validate semantic ranges (clients may send what firmware rejects)', () => {
    const bad = encCmd(setDevicePinCodec, { type: 'SET_DEVICE_PIN', pin: 42 });
    expect(codecErr(() => decCmd(setDevicePinCodec, bad)).errCode).toBe(ILLEGAL_ARG);
  });
});

// ---------------------------------------------------------------------------------------------
// frame golden vectors
// ---------------------------------------------------------------------------------------------

const SELF_INFO: SelfInfoFrame = {
  type: 'SELF_INFO',
  advType: 1,
  txPowerDbm: -2,
  maxTxPowerDbm: 22,
  publicKey: PUBKEY,
  lat: 37.774929,
  lon: -122.419416,
  multiAcks: 1,
  advertLocPolicy: 1,
  telemetryModes: { base: 2, loc: 1, env: 2 },
  manualAddContacts: 0,
  freqMhz: 910.525,
  bwKhz: 62.5,
  sf: 7,
  cr: 5,
  name: 'Mock',
};
// fw: companion_radio-MyMesh.cpp:1085-1116
const SELF_INFO_HEX = hx(
  '05', // RESP_CODE_SELF_INFO
  '01', // ADV_TYPE_CHAT (:1086)
  'fe', // tx_power_dbm int8 -2 (:1087)
  '16', // MAX_LORA_TX_POWER 22 (:1088)
  PUBKEY, // (:1089-1090)
  '51664002', // (int32_t)(37.774929 * 1e6) (:1093, :1095)
  '2807b4f8', // (int32_t)(-122.419416 * 1e6) (:1094, :1097)
  '01', // multi_acks (:1099)
  '01', // advert_loc_policy (:1100)
  '26', // env<<4 | loc<<2 | base = 2<<4 | 1<<2 | 2 (:1101-1102)
  '00', // manual_add_contacts (:1103)
  'bde40d00', // (uint32_t)(910.525f * 1000) = 910525 (:1105-1106)
  '24f40000', // (uint32_t)(62.5f * 1000) = 62500 (:1108-1109)
  '07', // sf (:1111)
  '05', // cr (:1112)
  asciiHex('Mock'), // strlen(node_name) bytes, no NUL (:1114-1116)
);

const DEVICE_INFO_HEX = hx(
  '0d', // RESP_CODE_DEVICE_INFO
  '0e', // FIRMWARE_VER_CODE 14 (:1061)
  'af', // MAX_CONTACTS / 2 = 175 (:1062)
  '28', // MAX_GROUP_CHANNELS 40 (:1063)
  '40e20100', // ble_pin 123456 (:1064-1065)
  asciiHex('15 Oct 2026', 12), // memset + strcpy (:1066-1068)
  asciiHex('Heltec V3', 40), // strzcpy 40 (:1069-1070)
  asciiHex('v1.18.0', 20), // strzcpy 20 (:1071-1072)
  '00', // isRepeatEn (:1073, v9+)
  '01', // path_hash_mode (:1074, v10+)
);

interface FrameCase {
  name: string;
  codec: FrameCodec<DeviceFrame>;
  value: DeviceFrame;
  hex: string;
  ctx?: CodecContext;
}
function frameCase<T extends DeviceFrame>(
  name: string,
  codec: FrameCodec<T>,
  value: T,
  hex: string,
  ctx?: CodecContext,
): FrameCase {
  return {
    name,
    codec: codec as unknown as FrameCodec<DeviceFrame>,
    value,
    hex: hex.replace(/\s+/g, ''),
    ...(ctx ? { ctx } : {}),
  };
}

const frameCases: FrameCase[] = [
  frameCase('OK', okCodec, { type: 'OK' }, '00'), // fw: companion_radio-MyMesh.cpp:153-156
  frameCase('ERR', errCodec, { type: 'ERR', errCode: ILLEGAL_ARG }, '01 06'), // fw: companion_radio-MyMesh.cpp:158-162
  frameCase('DISABLED', disabledCodec, { type: 'DISABLED' }, '0f'), // fw: companion_radio-MyMesh.cpp:165-169
  frameCase('SELF_INFO', selfInfoCodec, SELF_INFO, SELF_INFO_HEX),
  // fw: companion_radio-MyMesh.cpp:1283-1286
  frameCase('CURR_TIME', currTimeCodec, { type: 'CURR_TIME', epochSecs: 1_700_000_000 }, '09 00f15365'),
  // fw: companion_radio-MyMesh.cpp:1518-1527 — u16 mV, u32 used KB, u32 total KB
  frameCase(
    'BATT_AND_STORAGE',
    battAndStorageCodec,
    { type: 'BATT_AND_STORAGE', batteryMv: 4100, storageUsedKb: 128, storageTotalKb: 1024 },
    '0c 0410 80000000 00040000',
  ),
  frameCase(
    'DEVICE_INFO',
    deviceInfoCodec,
    {
      type: 'DEVICE_INFO',
      fwVerCode: 14,
      maxContacts: 350,
      maxGroupChannels: 40,
      blePin: 123_456,
      buildDate: '15 Oct 2026',
      manufacturer: 'Heltec V3',
      fwVersion: 'v1.18.0',
      clientRepeat: false,
      pathHashMode: 1,
    },
    DEVICE_INFO_HEX,
  ),
  // fw: companion_radio-MyMesh.cpp:1529-1533
  frameCase('PRIVATE_KEY', privateKeyCodec, { type: 'PRIVATE_KEY', privateKey: PRVKEY }, hx('0e', PRVKEY)),
  // fw: companion_radio-MyMesh.cpp:1782-1786 — reserved 0, u32 8192
  frameCase('SIGN_START', signStartFrameCodec, { type: 'SIGN_START', maxLen: 8192 }, '13 00 00200000'),
  // fw: companion_radio-MyMesh.cpp:1803-1809
  frameCase('SIGNATURE', signatureCodec, { type: 'SIGNATURE', signature: SIG }, hx('14', SIG)),
  // fw: companion_radio-MyMesh.cpp:1854-1866 — "gps:1,gps_interval:900"
  frameCase(
    'CUSTOM_VARS',
    customVarsCodec,
    {
      type: 'CUSTOM_VARS',
      vars: [
        { name: 'gps', value: '1' },
        { name: 'gps_interval', value: '900' },
      ],
    },
    hx('15', asciiHex('gps:1,gps_interval:900')),
  ),
  frameCase('CUSTOM_VARS empty', customVarsCodec, { type: 'CUSTOM_VARS', vars: [] }, '15'),
  // fw: companion_radio-MyMesh.cpp:1481-1487
  frameCase(
    'TUNING_PARAMS',
    tuningParamsCodec,
    { type: 'TUNING_PARAMS', rxDelayBase: 0.5, airtimeFactor: 1 },
    '17 f4010000 e8030000',
  ),
  // fw: companion_radio-MyMesh.cpp:1916-1927 — type, u16 batt, u32 uptime, u16 err flags, u8 queue
  frameCase(
    'STATS core',
    statsCodec,
    { type: 'STATS', statsType: STATS_TYPE.CORE, batteryMv: 4100, uptimeSecs: 3600, errFlags: 3, queueLen: 2 },
    '18 00 0410 100e0000 0300 02',
  ),
  // fw: companion_radio-MyMesh.cpp:1928-1942 — type, i16 noise, i8 rssi, i8 snr*4, u32 tx, u32 rx
  frameCase(
    'STATS radio',
    statsCodec,
    {
      type: 'STATS',
      statsType: STATS_TYPE.RADIO,
      noiseFloor: -110,
      lastRssi: -80,
      lastSnr: 6.25,
      txAirSecs: 12,
      rxAirSecs: 34,
    },
    '18 01 92ff b0 19 0c000000 22000000',
  ),
  // fw: companion_radio-MyMesh.cpp:1943-1961 — type, 7 × u32
  frameCase(
    'STATS packets',
    statsCodec,
    {
      type: 'STATS',
      statsType: STATS_TYPE.PACKETS,
      recv: 1,
      sent: 2,
      sentFlood: 3,
      sentDirect: 4,
      recvFlood: 5,
      recvDirect: 6,
      recvErrors: 7,
    },
    '18 02 01000000 02000000 03000000 04000000 05000000 06000000 07000000',
  ),
  // fw: companion_radio-MyMesh.cpp:2030-2035
  frameCase('AUTOADD_CONFIG', autoaddConfigCodec, { type: 'AUTOADD_CONFIG', config: 0x1e, maxHops: 3 }, '19 1e 03'),
  // fw: companion_radio-MyMesh.cpp:1032-1040 default ranges, written at :2036-2044
  frameCase(
    'ALLOWED_REPEAT_FREQ',
    allowedRepeatFreqCodec,
    {
      type: 'ALLOWED_REPEAT_FREQ',
      ranges: COMPANION_DEFAULTS.ALLOWED_REPEAT_FREQ_RANGES_KHZ.map(([lowerKhz, upperKhz]) => ({ lowerKhz, upperKhz })),
    },
    '1a 689b0600 689b0600 77440d00 77440d00 f0010e00 f0010e00',
  ),
  // fw: companion_radio-MyMesh.cpp:2007-2012
  frameCase(
    'DEFAULT_FLOOD_SCOPE set',
    defaultFloodScopeCodec,
    { type: 'DEFAULT_FLOOD_SCOPE', scope: { name: 'us-west', key: SCOPE_KEY } },
    hx('1c', asciiHex('us-west', 31), SCOPE_KEY),
  ),
  frameCase('DEFAULT_FLOOD_SCOPE none', defaultFloodScopeCodec, { type: 'DEFAULT_FLOOD_SCOPE' }, '1c'),
  // fw: companion_radio-MyMesh.cpp:1128-1130
  frameCase('CLI_REPLY', cliReplyCodec, { type: 'CLI_REPLY', reply: 'v1.18.0' }, hx('1d', asciiHex('v1.18.0'))),
];

describe('device frame codecs: golden vectors', () => {
  it('covers every frame codec at least once', () => {
    const covered = new Set(frameCases.map((c) => c.codec.type));
    expect([...covered].sort()).toEqual(deviceFrameCodecs.map((c) => c.type).sort());
  });

  it.each(frameCases)('$name encodes to firmware bytes', ({ codec, value, hex, ctx }) => {
    expect(toHex(encFrame(codec, value, ctx))).toBe(hex);
  });

  it.each(frameCases)('$name decodes firmware bytes', ({ codec, value, hex, ctx }) => {
    expect(decFrame(codec, fromHex(hex), ctx)).toEqual(value);
  });

  it.each(frameCases)('$name round-trips (bytes → value → bytes)', ({ codec, hex, ctx }) => {
    expect(toHex(encFrame(codec, decFrame(codec, fromHex(hex), ctx), ctx))).toBe(hex);
  });
});

describe('device frame codecs: firmware encoding details', () => {
  it('SELF_INFO / CLI_REPLY / DEFAULT_FLOOD_SCOPE carry raw bytes (nameBytes / replyBytes) when not valid UTF-8 (fw: companion_radio-MyMesh.cpp:1114-1116, :1129, :2009)', () => {
    const raw = fromHex('436166e9'); // "Caf" + 0xE9
    const selfHex = hx(SELF_INFO_HEX.slice(0, -asciiHex('Mock').length), raw);
    const self = decFrame(selfInfoCodec, fromHex(selfHex));
    expect(self).toEqual({ ...SELF_INFO, name: 'Caf\ufffd', nameBytes: raw });
    expect(toHex(encFrame(selfInfoCodec, self))).toBe(selfHex);
    expect(decFrame(selfInfoCodec, fromHex(SELF_INFO_HEX)).nameBytes).toBeUndefined();
    // encode cuts nameBytes to 31 (char node_name[32])
    expect(encFrame(selfInfoCodec, { ...SELF_INFO, nameBytes: new Uint8Array(40).fill(0xe9) })).toHaveLength(58 + 31);

    const reply = decFrame(cliReplyCodec, fromHex(hx('1d', '3e20', raw)));
    expect(reply).toEqual({ type: 'CLI_REPLY', reply: '> Caf\ufffd', replyBytes: fromHex(hx('3e20', raw)) });
    expect(toHex(encFrame(cliReplyCodec, reply))).toBe(hx('1d', '3e20', raw));

    const scopeHex = hx('1c', '72e967', '00'.repeat(28), SCOPE_KEY);
    const scope = decFrame(defaultFloodScopeCodec, fromHex(scopeHex));
    expect(scope.scope?.nameBytes).toEqual(fromHex('72e967'));
    expect(toHex(encFrame(defaultFloodScopeCodec, scope))).toBe(scopeHex);
  });

  it('DEVICE_INFO omits v9+/v10+ tail bytes for older ctx.fwVerCode (fw: companion_radio-MyMesh.cpp:1073-1074)', () => {
    const f = decFrame(deviceInfoCodec, fromHex(DEVICE_INFO_HEX));
    expect(encFrame(deviceInfoCodec, f, { ...CTX, fwVerCode: 8 })).toHaveLength(80);
    const v9 = encFrame(deviceInfoCodec, f, { ...CTX, fwVerCode: 9 });
    expect(v9).toHaveLength(81);
    const back = decFrame(deviceInfoCodec, v9);
    expect(back.clientRepeat).toBe(false);
    expect(back.pathHashMode).toBeUndefined();
  });

  it('DEVICE_INFO build date may fill all 12 bytes; manufacturer/version keep a NUL (strcpy vs strzcpy)', () => {
    const f = decFrame(deviceInfoCodec, fromHex(DEVICE_INFO_HEX));
    const bytes = encFrame(deviceInfoCodec, {
      ...f,
      buildDate: '123456789012345',
      manufacturer: 'M'.repeat(50),
      fwVersion: 'V'.repeat(25),
    });
    const back = decFrame(deviceInfoCodec, bytes);
    expect(back.buildDate).toBe('123456789012');
    expect(back.manufacturer).toBe('M'.repeat(39));
    expect(back.fwVersion).toBe('V'.repeat(19));
    // odd MAX_CONTACTS loses its low bit (MAX_CONTACTS / 2)
    expect(decFrame(deviceInfoCodec, encFrame(deviceInfoCodec, { ...f, maxContacts: 101 })).maxContacts).toBe(100);
  });

  it('SELF_INFO name is truncated to char[31] (fw: companion_radio-NodePrefs.h:17)', () => {
    const bytes = encFrame(selfInfoCodec, { ...SELF_INFO, name: 'x'.repeat(40) });
    expect(bytes).toHaveLength(58 + 31);
  });

  it('SELF_INFO lat/lon are truncated toward zero like (int32_t)(double * 1e6) (fw: companion_radio-MyMesh.cpp:1093-1094)', () => {
    const bytes = encFrame(selfInfoCodec, { ...SELF_INFO, lat: 1.0000009, lon: -1.0000009 });
    const r = new ByteReader(bytes.subarray(36, 44));
    expect([r.i32(), r.i32()]).toEqual([1_000_000, -1_000_000]);
  });

  it('float prefs × 1000 are computed in float and truncated, as on a device (fw: companion_radio-MyMesh.cpp:1105, :1482)', () => {
    // SET_TUNING_PARAMS rx=251 stores (float)251/1000.0f; GET then reports (uint32_t)(0.251f * 1000) = 250.
    const set = decCmd(setTuningParamsCodec, fromHex('15fb000000e8030000'));
    expect(set.rxDelayBase).toBe(0.251);
    const get = encFrame(tuningParamsCodec, { type: 'TUNING_PARAMS', rxDelayBase: set.rxDelayBase, airtimeFactor: 1 });
    expect(toHex(get)).toBe('17fa000000e8030000');
    // Same float arithmetic for SELF_INFO freq: SET 256003 kHz is reported back as 256002.
    const radio = encFrame(selfInfoCodec, { ...SELF_INFO, freqMhz: 256.003 });
    expect(new ByteReader(radio.subarray(48, 52)).u32()).toBe(256_002);
  });

  it('STATS radio: SNR × 4 is truncated toward zero (fw: companion_radio-MyMesh.cpp:1934)', () => {
    const bytes = encFrame(statsCodec, {
      type: 'STATS',
      statsType: STATS_TYPE.RADIO,
      noiseFloor: -100,
      lastRssi: -90.7,
      lastSnr: -3.3,
      txAirSecs: 0,
      rxAirSecs: 0,
    });
    expect(toHex(bytes.subarray(2, 6))).toBe('9cffa6f3'); // -100, (int8_t)-90.7 = -90, (int8_t)(-13.2) = -13
    const back = decFrame(statsCodec, bytes);
    expect(back.statsType === STATS_TYPE.RADIO && back.lastSnr).toBe(-3.25);
  });

  it('CUSTOM_VARS stops appending once the text reaches 140 bytes (fw: companion_radio-MyMesh.cpp:1856)', () => {
    const vars = Array.from({ length: 8 }, () => ({ name: 'aaaaaaaaa', value: 'b'.repeat(19) })); // 29 bytes each
    const bytes = encFrame(customVarsCodec, { type: 'CUSTOM_VARS', vars });
    // lengths before each pair: 0, 29, 59, 89, 119 (< 140 → add), 149 (stop) → 5 pairs, 149 bytes
    expect(bytes.length - 1).toBe(149);
    expect(decFrame(customVarsCodec, bytes).vars).toHaveLength(5);
  });

  it('ALLOWED_REPEAT_FREQ writes at most 21 ranges (i + 8 < sizeof(out_frame), fw: companion_radio-MyMesh.cpp:2039)', () => {
    const ranges = Array.from({ length: 25 }, (_, i) => ({ lowerKhz: 400_000 + i, upperKhz: 400_000 + i }));
    const bytes = encFrame(allowedRepeatFreqCodec, { type: 'ALLOWED_REPEAT_FREQ', ranges });
    expect(bytes).toHaveLength(1 + 21 * 8);
    expect(decFrame(allowedRepeatFreqCodec, bytes).ranges).toEqual(ranges.slice(0, 21));
  });

  it('DEFAULT_FLOOD_SCOPE with an empty name is the empty frame (fw: companion_radio-MyMesh.cpp:2008, :2013)', () => {
    expect(
      toHex(encFrame(defaultFloodScopeCodec, { type: 'DEFAULT_FLOOD_SCOPE', scope: { name: '', key: SCOPE_KEY } })),
    ).toBe('1c');
  });

  it('CLI_REPLY is v14+ and capped at reply_buf[166] (fw: companion_radio-MyMesh.h:259)', () => {
    expect(() => encFrame(cliReplyCodec, { type: 'CLI_REPLY', reply: 'x' }, { ...CTX, fwVerCode: 13 })).toThrow(CodecError);
    expect(encFrame(cliReplyCodec, { type: 'CLI_REPLY', reply: 'r'.repeat(200) })).toHaveLength(1 + 165);
  });

  it('frame decoders reject short or malformed frames with CodecError (no errCode)', () => {
    const cases: [FrameCodec<DeviceFrame>, string][] = [
      [errCodec as FrameCodec<DeviceFrame>, '01'],
      [selfInfoCodec as FrameCodec<DeviceFrame>, SELF_INFO_HEX.slice(0, 2 + 56 * 2)],
      [deviceInfoCodec as FrameCodec<DeviceFrame>, DEVICE_INFO_HEX.slice(0, 2 + 78 * 2)],
      [currTimeCodec as FrameCodec<DeviceFrame>, '09001122'],
      [battAndStorageCodec as FrameCodec<DeviceFrame>, '0c0410'],
      [privateKeyCodec as FrameCodec<DeviceFrame>, hx('0e', seq(63))],
      [signStartFrameCodec as FrameCodec<DeviceFrame>, '1300'],
      [signatureCodec as FrameCodec<DeviceFrame>, hx('14', seq(10))],
      [tuningParamsCodec as FrameCodec<DeviceFrame>, '17f4010000'],
      [statsCodec as FrameCodec<DeviceFrame>, '18'],
      [statsCodec as FrameCodec<DeviceFrame>, '1803'],
      [statsCodec as FrameCodec<DeviceFrame>, '1800041000'],
      [statsCodec as FrameCodec<DeviceFrame>, '180192ff'],
      [statsCodec as FrameCodec<DeviceFrame>, '180201000000'],
      [autoaddConfigCodec as FrameCodec<DeviceFrame>, '191e'],
      [allowedRepeatFreqCodec as FrameCodec<DeviceFrame>, '1a689b0600'],
      [defaultFloodScopeCodec as FrameCodec<DeviceFrame>, hx('1c', asciiHex('eu', 31))],
    ];
    for (const [codec, hex] of cases) {
      const e = codecErr(() => decFrame(codec, fromHex(hex)));
      expect(e.errCode, `${codec.type} ${hex}`).toBeUndefined();
    }
    expect(() => encFrame(statsCodec, { type: 'STATS', statsType: 9 } as never)).toThrow(CodecError);
  });
});

describe('device codec tables', () => {
  it('commands: 33 codecs, codes match CMD[type], unique', () => {
    expect(deviceCommandCodecs).toHaveLength(33);
    for (const c of deviceCommandCodecs) expect(c.code, c.type).toBe(CMD[c.type as keyof typeof CMD]);
    expect(new Set(deviceCommandCodecs.map((c) => c.code)).size).toBe(33);
  });

  it('frames: 17 response codecs, codes match RESP[type], unique', () => {
    expect(deviceFrameCodecs).toHaveLength(17);
    for (const c of deviceFrameCodecs) {
      expect(c.code, c.type).toBe(RESP[c.type as keyof typeof RESP]);
      expect(c.kind).toBe('response');
    }
    expect(new Set(deviceFrameCodecs.map((c) => c.code)).size).toBe(17);
  });
});

// ---------------------------------------------------------------------------------------------
// ORACLE: @andyshinn/meshcore-ts public Protocol helpers
// ---------------------------------------------------------------------------------------------

describe('oracle: meshcore-ts Protocol builders/parsers', () => {
  it('buildGetStats equals GET_STATS encode', () => {
    for (const t of Object.values(STATS_TYPE)) {
      expect(toHex(encCmd(getStatsCodec, { type: 'GET_STATS', statsType: t }))).toBe(toHex(Protocol.buildGetStats(t)));
    }
  });

  it('buildSendSelfAdvert equals SEND_SELF_ADVERT encode', () => {
    for (const flood of [true, false]) {
      expect(toHex(encCmd(sendSelfAdvertCodec, { type: 'SEND_SELF_ADVERT', flood }))).toBe(
        toHex(Protocol.buildSendSelfAdvert(flood)),
      );
    }
  });

  it('buildReboot equals REBOOT encode', () => {
    expect(toHex(encCmd(rebootCodec, { type: 'REBOOT' }))).toBe(toHex(Protocol.buildReboot()));
  });

  it('parseLocalStats decodes our STATS frames', () => {
    const stats = frameCases.filter((c) => c.codec.type === 'STATS');
    expect(stats).toHaveLength(3);
    const parsed = stats.map((c) => Protocol.parseLocalStats(Buffer.from(encFrame(c.codec, c.value))));
    expect(parsed).toEqual([
      { kind: 'core', battMv: 4100, uptimeSecs: 3600, errFlags: 3, queueLen: 2 },
      { kind: 'radio', noiseFloor: -110, lastRssi: -80, lastSnrDb: 6.25, txAirSecs: 12, rxAirSecs: 34 },
      {
        kind: 'packets',
        recv: 1,
        sent: 2,
        nSentFlood: 3,
        nSentDirect: 4,
        nRecvFlood: 5,
        nRecvDirect: 6,
        nRecvErrors: 7,
      },
    ]);
  });

  it.each(frameCases)('parseCompanionFrame sees $name with our code and body', ({ codec, value, ctx }) => {
    const bytes = encFrame(codec, value, ctx);
    const parsed = Protocol.parseCompanionFrame(Buffer.from(bytes));
    expect(parsed?.kind).toBe('companion');
    if (parsed?.kind !== 'companion') return;
    expect(parsed.code).toBe(codec.code);
    expect(parsed.payloadHex).toBe(toHex(bytes.subarray(1)));
  });
});

// ---------------------------------------------------------------------------------------------
// ORACLE: MeshCoreSession over a fake transport (exercises meshcore-ts's internal encoders/decoders)
// ---------------------------------------------------------------------------------------------

type Responder = (cmd: Uint8Array) => Uint8Array | Uint8Array[] | undefined;
type SessionTransport = ConstructorParameters<typeof MeshCoreSession>[0]['transport'];

/** Default reply: OK, except FACTORY_RESET, which a client does not await (fw: companion_radio-MyMesh.cpp:1966-1968). */
const okReply: Responder = (cmd) => (cmd[0] === CMD.FACTORY_RESET ? undefined : encFrame(okCodec, { type: 'OK' }));

function harness(respond: Responder = okReply) {
  const sent: Uint8Array[] = [];
  let deliver: ((chunk: Uint8Array) => void) | undefined;
  let state = 'idle';
  const transport = {
    async send(bytes: Uint8Array) {
      const copy = Uint8Array.from(bytes);
      sent.push(copy);
      const r = respond(copy);
      const replies = r === undefined ? [] : Array.isArray(r) ? r : [r];
      for (const f of replies) setImmediate(() => deliver?.(f));
    },
    onData(cb: (chunk: Uint8Array) => void) {
      deliver = cb;
    },
    onStateChange() {},
    getState() {
      return state;
    },
  } as unknown as SessionTransport;
  const session = new MeshCoreSession({ transport, appName: 'test', appVersion: 3 });
  session.start(); // transport not yet connected → no handshake
  state = 'connected'; // commandable from here on, without triggering the handshake
  return { session, sent, hex: () => sent.map(toHex) };
}

/** Reply to commands by code. */
function byCode(map: Record<number, Uint8Array | Uint8Array[]>): Responder {
  return (cmd) => map[cmd[0] as number] ?? okReply(cmd);
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('oracle: meshcore-ts MeshCoreSession', () => {
  it('APP_START bytes and SELF_INFO decoding (getSelfInfo)', async () => {
    const { session, hex } = harness(byCode({ [CMD.APP_START]: encFrame(selfInfoCodec, SELF_INFO) }));
    const info = await session.getSelfInfo();
    expect(hex()).toEqual([
      toHex(encCmd(appStartCodec, { type: 'APP_START', reserved: fromHex('03000000000000'), appName: 'test' })),
    ]);
    expect(info).toEqual({
      name: SELF_INFO.name,
      publicKeyHex: toHex(SELF_INFO.publicKey),
      advType: SELF_INFO.advType,
      txPowerDbm: SELF_INFO.txPowerDbm,
      maxTxPowerDbm: SELF_INFO.maxTxPowerDbm,
      latDeg: SELF_INFO.lat,
      lonDeg: SELF_INFO.lon,
      multiAcks: SELF_INFO.multiAcks,
      advertLocPolicy: SELF_INFO.advertLocPolicy,
      telemetryModeEnv: SELF_INFO.telemetryModes.env,
      telemetryModeLoc: SELF_INFO.telemetryModes.loc,
      telemetryModeBase: SELF_INFO.telemetryModes.base,
      manualAddContacts: SELF_INFO.manualAddContacts,
      freqKhz: SELF_INFO.freqMhz * 1000,
      bwHz: SELF_INFO.bwKhz * 1000,
      sf: SELF_INFO.sf,
      cr: SELF_INFO.cr,
    });
    session.stop();
  });

  it('DEVICE_QUERY bytes and DEVICE_INFO decoding (requestDeviceInfo)', async () => {
    const info = decFrame(deviceInfoCodec, fromHex(DEVICE_INFO_HEX));
    const { session, hex } = harness(byCode({ [CMD.DEVICE_QUERY]: encFrame(deviceInfoCodec, info) }));
    await session.requestDeviceInfo();
    await tick();
    expect(hex()).toEqual([toHex(encCmd(deviceQueryCodec, { type: 'DEVICE_QUERY', appTargetVer: 4 }))]);
    expect(session.state.getDeviceInfo()).toMatchObject({
      firmwareVerCode: info.fwVerCode,
      maxContacts: info.maxContacts,
      maxChannels: info.maxGroupChannels,
      blePin: info.blePin,
      firmwareBuildDate: info.buildDate,
      deviceModel: info.manufacturer,
      firmwareVersion: info.fwVersion,
    });
    expect(session.state.getDeviceCapabilities().repeatMode).toBe(true);
    expect(session.state.getRadioSettings().pathHashMode).toBe((info.pathHashMode ?? 0) + 1);
    session.stop();
  });

  it('GET/SET_DEVICE_TIME bytes, CURR_TIME, OK and ERR decoding', async () => {
    const { session, hex } = harness((cmd) =>
      cmd[0] === CMD.GET_DEVICE_TIME
        ? encFrame(currTimeCodec, { type: 'CURR_TIME', epochSecs: 1_700_000_000 })
        : cmd[0] === CMD.SET_DEVICE_TIME && cmd[1] === 0
          ? encFrame(errCodec, { type: 'ERR', errCode: ILLEGAL_ARG })
          : encFrame(okCodec, { type: 'OK' }),
    );
    expect(await session.getDeviceTime()).toBe(1_700_000_000);
    await session.setDeviceTime(1_700_000_001);
    const err = await session.setDeviceTime(1_700_000_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Errors.ProtocolError);
    expect((err as InstanceType<typeof Errors.ProtocolError>).errorCode).toBe(ILLEGAL_ARG);
    expect(hex()).toEqual([
      toHex(encCmd(getDeviceTimeCodec, { type: 'GET_DEVICE_TIME' })),
      toHex(encCmd(setDeviceTimeCodec, { type: 'SET_DEVICE_TIME', epochSecs: 1_700_000_001 })),
      toHex(encCmd(setDeviceTimeCodec, { type: 'SET_DEVICE_TIME', epochSecs: 1_700_000_000 })),
    ]);
    session.stop();
  });

  it('GET/SET_TUNING_PARAMS bytes and TUNING_PARAMS decoding', async () => {
    const tp = { type: 'TUNING_PARAMS', rxDelayBase: 2.5, airtimeFactor: 1.5 } as const;
    const { session, hex } = harness(byCode({ [CMD.GET_TUNING_PARAMS]: encFrame(tuningParamsCodec, tp) }));
    expect(await session.getTuningParams()).toEqual({ rxDelayBase: 2.5, airtimeFactor: 1.5 });
    await session.setTuningParams({ rxDelayBase: 0.3, airtimeFactor: 1.25 });
    expect(hex()).toEqual([
      toHex(encCmd(getTuningParamsCodec, { type: 'GET_TUNING_PARAMS' })),
      toHex(encCmd(setTuningParamsCodec, { type: 'SET_TUNING_PARAMS', rxDelayBase: 0.3, airtimeFactor: 1.25 })),
    ]);
    session.stop();
  });

  it('SET_RADIO_PARAMS + SET_RADIO_TX_POWER bytes (setRadioParams)', async () => {
    const { session, hex } = harness();
    const ok = await session.setRadioParams({
      frequencyHz: 910_525, // meshcore-ts writes this value raw; firmware reads it as kHz
      bandwidthHz: 62_500,
      spreadingFactor: 7,
      codingRate: 5,
      txPowerDbm: -5,
      repeatMode: false,
    });
    expect(ok).toBe(true);
    expect(hex()).toEqual([
      toHex(encCmd(setRadioParamsCodec, { type: 'SET_RADIO_PARAMS', freqMhz: 910.525, bwKhz: 62.5, sf: 7, cr: 5 })),
      toHex(encCmd(setRadioTxPowerCodec, { type: 'SET_RADIO_TX_POWER', txPowerDbm: -5 })),
    ]);
    session.stop();
  });

  it('SET_ADVERT_NAME / SET_ADVERT_LATLON / SET_OTHER_PARAMS bytes', async () => {
    const { session, hex } = harness();
    expect(await session.setAdvertName('Alice')).toBe(true);
    expect(await session.setAdvertLatLon(37.774929, -122.419416)).toBe(true);
    expect(await session.setAdvertLatLon(-33.5, 151.25, 100)).toBe(true);
    expect(await session.setOtherParams({ base: 2, loc: 1, env: 0, multiAcks: 1 } as never, true, 1)).toBe(true);
    expect(hex()).toEqual([
      toHex(encCmd(setAdvertNameCodec, { type: 'SET_ADVERT_NAME', name: 'Alice' })),
      toHex(encCmd(setAdvertLatLonCodec, { type: 'SET_ADVERT_LATLON', lat: 37.774929, lon: -122.419416 })),
      toHex(encCmd(setAdvertLatLonCodec, { type: 'SET_ADVERT_LATLON', lat: -33.5, lon: 151.25, alt: 100 })),
      toHex(
        encCmd(setOtherParamsCodec, {
          type: 'SET_OTHER_PARAMS',
          manualAddContacts: 1,
          telemetryModes: { base: 2, loc: 1, env: 0 },
          advertLocPolicy: 1,
          multiAcks: 1,
        }),
      ),
    ]);
    session.stop();
  });

  it('SET_DEVICE_PIN / FACTORY_RESET / HAS_CONNECTION / SET_PATH_HASH_MODE bytes', async () => {
    const { session, hex } = harness();
    await session.setDevicePin(123_456);
    await session.factoryReset();
    expect(await session.hasConnection(toHex(PUBKEY))).toBe(true);
    await session.setPathHashMode(2);
    expect(hex()).toEqual([
      toHex(encCmd(setDevicePinCodec, { type: 'SET_DEVICE_PIN', pin: 123_456 })),
      toHex(encCmd(factoryResetCodec, { type: 'FACTORY_RESET' })),
      toHex(encCmd(hasConnectionCodec, { type: 'HAS_CONNECTION', publicKey: PUBKEY })),
      toHex(encCmd(setPathHashModeCodec, { type: 'SET_PATH_HASH_MODE', mode: 1 })),
    ]);
    session.stop();
  });

  it('EXPORT/IMPORT_PRIVATE_KEY bytes, PRIVATE_KEY and DISABLED decoding', async () => {
    const { session, hex } = harness(
      byCode({
        [CMD.EXPORT_PRIVATE_KEY]: encFrame(privateKeyCodec, { type: 'PRIVATE_KEY', privateKey: PRVKEY }),
        [CMD.APP_START]: encFrame(selfInfoCodec, SELF_INFO),
      }),
    );
    expect(await session.exportPrivateKey()).toBe(toHex(PRVKEY));
    await session.importPrivateKey(toHex(PRVKEY));
    expect(hex().slice(0, 2)).toEqual([
      toHex(encCmd(exportPrivateKeyCodec, { type: 'EXPORT_PRIVATE_KEY' })),
      toHex(encCmd(importPrivateKeyCodec, { type: 'IMPORT_PRIVATE_KEY', privateKey: PRVKEY })),
    ]);
    session.stop();

    const disabled = harness(() => encFrame(disabledCodec, { type: 'DISABLED' }));
    await expect(disabled.session.importPrivateKey(toHex(PRVKEY))).rejects.toBeInstanceOf(Errors.FeatureDisabledError);
    disabled.session.stop();
  });

  it('SIGN_START/SIGN_DATA/SIGN_FINISH bytes, SIGN_START and SIGNATURE decoding (signData)', async () => {
    const { session, hex } = harness(
      byCode({
        [CMD.SIGN_START]: encFrame(signStartFrameCodec, { type: 'SIGN_START', maxLen: 8192 }),
        [CMD.SIGN_FINISH]: encFrame(signatureCodec, { type: 'SIGNATURE', signature: SIG }),
      }),
    );
    expect(await session.signData(Buffer.from('deadbeef', 'hex'))).toBe(toHex(SIG));
    expect(hex()).toEqual([
      toHex(encCmd(signStartCodec, { type: 'SIGN_START' })),
      toHex(encCmd(signDataCodec, { type: 'SIGN_DATA', data: fromHex('deadbeef') })),
      toHex(encCmd(signFinishCodec, { type: 'SIGN_FINISH' })),
    ]);
    session.stop();
  });

  it('GET_CUSTOM_VARS/SET_CUSTOM_VAR bytes and CUSTOM_VARS decoding', async () => {
    const vars = [
      { name: 'gps', value: '1' },
      { name: 'gps_interval', value: '900' },
    ];
    const { session, hex } = harness(
      byCode({ [CMD.GET_CUSTOM_VARS]: encFrame(customVarsCodec, { type: 'CUSTOM_VARS', vars }) }),
    );
    expect(await session.requestCustomVars()).toEqual({ gps: '1', gps_interval: '900' });
    expect(await session.setCustomVar('gps', '1')).toBe(true);
    expect(hex()).toEqual([
      toHex(encCmd(getCustomVarsCodec, { type: 'GET_CUSTOM_VARS' })),
      toHex(encCmd(setCustomVarCodec, { type: 'SET_CUSTOM_VAR', name: 'gps', value: '1' })),
    ]);
    session.stop();
  });

  it('flood-scope command bytes and DEFAULT_FLOOD_SCOPE decoding', async () => {
    let scope: { name: string; key: Uint8Array } | undefined = { name: 'us-west', key: SCOPE_KEY };
    const { session, hex } = harness((cmd) =>
      cmd[0] === CMD.GET_DEFAULT_FLOOD_SCOPE
        ? encFrame(defaultFloodScopeCodec, scope ? { type: 'DEFAULT_FLOOD_SCOPE', scope } : { type: 'DEFAULT_FLOOD_SCOPE' })
        : encFrame(okCodec, { type: 'OK' }),
    );
    await session.setFloodScopeKey({ keyHex: toHex(SCOPE_KEY) });
    await session.setFloodScopeKey({ clear: true });
    await session.setFloodScopeKey({ unscoped: true });
    await session.setDefaultFloodScope('us-west', toHex(SCOPE_KEY));
    await session.clearDefaultFloodScope();
    expect(await session.getDefaultFloodScope()).toEqual({ name: 'us-west', keyHex: toHex(SCOPE_KEY) });
    scope = undefined;
    expect(await session.getDefaultFloodScope()).toBeNull();
    expect(hex()).toEqual([
      toHex(encCmd(setFloodScopeKeyCodec, { type: 'SET_FLOOD_SCOPE_KEY', op: 0, key: SCOPE_KEY })),
      toHex(encCmd(setFloodScopeKeyCodec, { type: 'SET_FLOOD_SCOPE_KEY', op: 0 })),
      toHex(encCmd(setFloodScopeKeyCodec, { type: 'SET_FLOOD_SCOPE_KEY', op: 1 })),
      toHex(
        encCmd(setDefaultFloodScopeCodec, { type: 'SET_DEFAULT_FLOOD_SCOPE', scope: { name: 'us-west', key: SCOPE_KEY } }),
      ),
      toHex(encCmd(setDefaultFloodScopeCodec, { type: 'SET_DEFAULT_FLOOD_SCOPE' })),
      toHex(encCmd(getDefaultFloodScopeCodec, { type: 'GET_DEFAULT_FLOOD_SCOPE' })),
      toHex(encCmd(getDefaultFloodScopeCodec, { type: 'GET_DEFAULT_FLOOD_SCOPE' })),
    ]);
    session.stop();
  });

  it('GET_ALLOWED_REPEAT_FREQ bytes and ALLOWED_REPEAT_FREQ decoding', async () => {
    const ranges = [
      { lowerKhz: 433_000, upperKhz: 433_000 },
      { lowerKhz: 869_495, upperKhz: 869_495 },
    ];
    const { session, hex } = harness(
      byCode({ [CMD.GET_ALLOWED_REPEAT_FREQ]: encFrame(allowedRepeatFreqCodec, { type: 'ALLOWED_REPEAT_FREQ', ranges }) }),
    );
    expect(await session.getAllowedRepeatFreq()).toEqual(ranges);
    expect(hex()).toEqual([toHex(encCmd(getAllowedRepeatFreqCodec, { type: 'GET_ALLOWED_REPEAT_FREQ' }))]);
    session.stop();
  });

  it('SET/GET_AUTOADD_CONFIG bytes and AUTOADD_CONFIG decoding', async () => {
    const { session, hex } = harness(
      byCode({
        [CMD.GET_AUTOADD_CONFIG]: encFrame(autoaddConfigCodec, { type: 'AUTOADD_CONFIG', config: 0x1e, maxHops: 3 }),
      }),
    );
    const flags = { chat: true, repeater: true, room: true, sensor: true, overwriteOldest: false };
    expect(await session.setAutoAddConfig({ ...flags, radioMaxHops: 3 })).toBe(true);
    expect(await session.setAutoAddConfig({ ...flags, overwriteOldest: true })).toBe(true);
    await session.requestAutoAddConfig();
    await tick();
    expect(session.state.getAutoAddConfig()).toMatchObject({ ...flags, radioMaxHops: 3 });
    expect(hex()).toEqual([
      toHex(encCmd(setAutoaddConfigCodec, { type: 'SET_AUTOADD_CONFIG', config: 0x1e, maxHops: 3 })),
      toHex(encCmd(setAutoaddConfigCodec, { type: 'SET_AUTOADD_CONFIG', config: 0x1f })),
      toHex(encCmd(getAutoaddConfigCodec, { type: 'GET_AUTOADD_CONFIG' })),
    ]);
    session.stop();
  });

  it('GET_BATT_AND_STORAGE bytes and BATT_AND_STORAGE decoding', async () => {
    const { session, hex } = harness(
      byCode({
        [CMD.GET_BATT_AND_STORAGE]: encFrame(battAndStorageCodec, {
          type: 'BATT_AND_STORAGE',
          batteryMv: 4100,
          storageUsedKb: 128,
          storageTotalKb: 1024,
        }),
      }),
    );
    await session.requestBattAndStorage();
    await tick();
    expect(session.state.getDeviceInfo()).toMatchObject({ batteryMv: 4100, storageUsedKb: 128, storageTotalKb: 1024 });
    expect(hex()).toEqual([toHex(encCmd(getBattAndStorageCodec, { type: 'GET_BATT_AND_STORAGE' }))]);
    session.stop();
  });
});
