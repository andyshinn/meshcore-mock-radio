/**
 * Golden vectors for src/codec/contacts.ts. Every expected byte string is hand-derived from firmware
 * companion-v1.18.0; `L<n>` means docs/firmware/companion_radio-MyMesh.cpp:<n> unless noted.
 */
import { MeshCoreSession, Protocol, Transports } from '@andyshinn/meshcore-ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathByteLength, snrFromWire, snrToWire } from '../../src/codec/common.js';
import {
  CONTACT_RECORD_SIZE,
  type ContactRecord,
  contactsCommandCodecs,
  contactsFrameCodecs,
} from '../../src/codec/contacts.js';
import { CodecError } from '../../src/codec/errors.js';
import { type CodecContext, type CommandCodec, DEFAULT_CODEC_CONTEXT, type FrameCodec } from '../../src/codec/types.js';
import { CMD, ERR_CODE, isPushCode, PUSH, RESP } from '../../src/constants/companion.js';
import { ByteReader, ByteWriter, fromHex, toHex } from '../../src/util/bytes.js';

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

const ctx = DEFAULT_CODEC_CONTEXT;

function cmdCodec(type: string): CommandCodec<{ type: string }> {
  const c = contactsCommandCodecs.find((x) => x.type === type);
  if (!c) throw new Error(`no command codec ${type}`);
  return c;
}
function frmCodec(type: string): FrameCodec<{ type: string }> {
  const c = contactsFrameCodecs.find((x) => x.type === type);
  if (!c) throw new Error(`no frame codec ${type}`);
  return c;
}

// biome-ignore lint/suspicious/noExplicitAny: test helper over heterogeneous codecs
type Any = any;

function encodeCmd(cmd: Any, c: CodecContext = ctx): string {
  const codec = cmdCodec(cmd.type);
  const w = new ByteWriter();
  w.u8(codec.code);
  codec.encode(cmd, w, c);
  return toHex(w.finish());
}
function decodeCmd(hex: string, c: CodecContext = ctx): Any {
  const bytes = fromHex(hex);
  const codec = contactsCommandCodecs.find((x) => x.code === bytes[0]);
  if (!codec) throw new Error(`no command codec for code ${bytes[0]}`);
  const r = new ByteReader(bytes);
  r.u8();
  return codec.decode(r, c);
}
function encodeFrame(frame: Any, c: CodecContext = ctx): string {
  const codec = frmCodec(frame.type);
  const w = new ByteWriter();
  w.u8(codec.code);
  codec.encode(frame, w, c);
  return toHex(w.finish());
}
function decodeFrame(hex: string, c: CodecContext = ctx): Any {
  const bytes = fromHex(hex);
  const codec = contactsFrameCodecs.find((x) => x.code === bytes[0]);
  if (!codec) throw new Error(`no frame codec for code ${bytes[0]}`);
  const r = new ByteReader(bytes);
  r.u8();
  return codec.decode(r, c);
}
function errCodeOf(fn: () => unknown): number | undefined | 'no-throw' {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CodecError);
    return (e as CodecError).errCode;
  }
  return 'no-throw';
}
const z = (n: number) => '00'.repeat(n);
const hexOf = (s: string) => toHex(new TextEncoder().encode(s));

/** Golden command vector: decode(hex) deep-equals cmd and encode(cmd) === hex. */
function goldenCmd(hex: string, cmd: Any, c: CodecContext = ctx): void {
  expect(decodeCmd(hex, c)).toEqual(cmd);
  expect(encodeCmd(cmd, c)).toBe(hex);
}
function goldenFrame(hex: string, frame: Any, c: CodecContext = ctx): void {
  expect(decodeFrame(hex, c)).toEqual(frame);
  expect(encodeFrame(frame, c)).toBe(hex);
}

const PK_HEX = toHex(Uint8Array.from({ length: 32 }, (_, i) => i)); // 00 01 .. 1f
const PK = fromHex(PK_HEX);
const TS = 1_700_000_000; // LE 00 f1 53 65
const TS_HEX = '00f15365';

// Contact record shared by CONTACT / NEW_ADVERT / ADD_UPDATE_CONTACT vectors. fw: L171-191
const RECORD: ContactRecord = {
  publicKey: PK,
  advType: 1, // ADV_TYPE_CHAT
  flags: 0x01, // favourite
  outPathLen: 0x42, // hash size 2, 2 hops → 4 bytes
  outPath: fromHex('aabbccdd'),
  name: 'Alice',
  lastAdvertTimestamp: TS,
  lat: 37.7749,
  lon: -122.4194,
  lastmod: 1_700_000_500,
};
const RECORD_HEX =
  PK_HEX + // pub_key, L174-175
  '01' + // type, L176
  '01' + // flags, L177
  '42' + // out_path_len, L178
  `aabbccdd${z(60)}` + // out_path, always 64 bytes, L179-180
  `${hexOf('Alice')}${z(27)}` + // strzcpy name 32, L181-182
  TS_HEX + // last_advert_timestamp, L183-184
  '34664002' + // gps_lat 37774900, L185-186
  '3807b4f8' + // gps_lon -122419400, L187-188
  'f4f25365'; // lastmod 1700000500, L189-190

// ---------------------------------------------------------------------------------------------
// tables
// ---------------------------------------------------------------------------------------------

describe('contacts codec tables', () => {
  it('owns exactly the commands assigned in docs/CODEC-PLAN.md', () => {
    expect(contactsCommandCodecs.map((c) => c.type).sort()).toEqual(
      [
        'SEND_TXT_MSG',
        'SEND_CHANNEL_TXT_MSG',
        'GET_CONTACTS',
        'ADD_UPDATE_CONTACT',
        'SYNC_NEXT_MESSAGE',
        'RESET_PATH',
        'REMOVE_CONTACT',
        'SHARE_CONTACT',
        'EXPORT_CONTACT',
        'IMPORT_CONTACT',
        'SEND_RAW_DATA',
        'GET_CONTACT_BY_KEY',
        'GET_CHANNEL',
        'SET_CHANNEL',
        'GET_ADVERT_PATH',
      ].sort(),
    );
    for (const c of contactsCommandCodecs) expect(c.code).toBe(CMD[c.type as keyof typeof CMD]);
  });

  it('owns exactly the responses (12) and pushes (8) assigned in docs/CODEC-PLAN.md', () => {
    const resp = contactsFrameCodecs.filter((c) => c.kind === 'response').map((c) => c.type);
    const push = contactsFrameCodecs.filter((c) => c.kind === 'push').map((c) => c.type);
    expect(resp.sort()).toEqual(
      [
        'CONTACTS_START',
        'CONTACT',
        'END_OF_CONTACTS',
        'SENT',
        'CONTACT_MSG_RECV',
        'CHANNEL_MSG_RECV',
        'NO_MORE_MESSAGES',
        'EXPORT_CONTACT',
        'CONTACT_MSG_RECV_V3',
        'CHANNEL_MSG_RECV_V3',
        'CHANNEL_INFO',
        'ADVERT_PATH',
      ].sort(),
    );
    expect(push.sort()).toEqual(
      [
        'ADVERT',
        'PATH_UPDATED',
        'SEND_CONFIRMED',
        'MSG_WAITING',
        'RAW_DATA',
        'NEW_ADVERT',
        'CONTACT_DELETED',
        'CONTACTS_FULL',
      ].sort(),
    );
    for (const c of contactsFrameCodecs) {
      const table = c.kind === 'push' ? PUSH : RESP;
      expect(c.code).toBe(table[c.type as keyof typeof table]);
      expect(isPushCode(c.code)).toBe(c.kind === 'push');
    }
  });

  it('pathByteLength mirrors Packet::writePath (fw: Packet.cpp:20-30)', () => {
    expect(pathByteLength(0x00)).toBe(0);
    expect(pathByteLength(0x03)).toBe(3); // 1-byte hashes ×3
    expect(pathByteLength(0x42)).toBe(4); // 2-byte hashes ×2
    expect(pathByteLength(0x95)).toBe(63); // 3-byte hashes ×21
    expect(pathByteLength(0x3f)).toBe(63);
    expect(pathByteLength(0x7f)).toBe(0); // 2×63 = 126 > 64 → 0
    expect(pathByteLength(0xff)).toBe(0); // OUT_PATH_UNKNOWN → nothing copied
    expect(pathByteLength(0xc4)).toBe(16); // reserved hash size 4 still copies (only isValidPathLen rejects it)
  });

  it('SNR wire scaling is (int8_t)(snr*4) (fw: L445, Packet.h:92)', () => {
    expect(snrToWire(-2.5)).toBe(-10);
    expect(snrToWire(-2.6)).toBe(-10); // C float→int truncates toward zero
    expect(snrToWire(7.9)).toBe(31);
    expect(snrToWire(100)).toBe(127); // clamped
    expect(snrToWire(Number.NaN)).toBe(0);
    expect(snrFromWire(-10)).toBe(-2.5);
  });

  it('contact record is 147 bytes (fw: L171-191)', () => {
    expect(CONTACT_RECORD_SIZE).toBe(147);
    expect(RECORD_HEX.length / 2).toBe(147);
  });
});

// ---------------------------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------------------------

describe('SEND_TXT_MSG (fw: L1132-1146)', () => {
  it('golden: txt_type, attempt, timestamp, pk6, text', () => {
    goldenCmd(`0200${'01'}${TS_HEX}000102030405${hexOf('hi')}`, {
      type: 'SEND_TXT_MSG',
      txtType: 0,
      attempt: 1,
      timestamp: TS,
      pubKeyPrefix: fromHex('000102030405'),
      text: 'hi',
    });
  });
  it('encoder accepts a full pubkey and writes its 6-byte prefix (L1139-1140)', () => {
    expect(encodeCmd({ type: 'SEND_TXT_MSG', txtType: 3, attempt: 0, timestamp: TS, pubKeyPrefix: PK, text: 'x' })).toBe(
      `020300${TS_HEX}000102030405${hexOf('x')}`,
    );
    expect(() =>
      encodeCmd({ type: 'SEND_TXT_MSG', txtType: 0, attempt: 0, timestamp: 0, pubKeyPrefix: new Uint8Array(5), text: '' }),
    ).toThrow(CodecError);
  });
  it('text stops at the first NUL (text[tlen] = 0 then C string, L1143-1146)', () => {
    expect(decodeCmd(`020000${TS_HEX}000102030405${hexOf('hi')}007a7a`).text).toBe('hi');
  });
  it('len < 14 → UNSUPPORTED_CMD; an empty text (13 bytes) fails the guard too (L1132, L2059-2060)', () => {
    expect(errCodeOf(() => decodeCmd(`020000${TS_HEX}000102030405`))).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(errCodeOf(() => decodeCmd('02'))).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(decodeCmd(`020000${TS_HEX}00010203040541`).text).toBe('A'); // exactly 14
  });
  it('raw C-string bytes kept as textBytes when they are not valid UTF-8 (L1143-1146 raw char*, bcm:459 memcpy)', () => {
    const cmd = decodeCmd(`020000${TS_HEX}000102030405${hexOf('hi')}e282007a`);
    expect(cmd.text).toBe('hi\ufffd');
    expect(cmd.textBytes).toEqual(fromHex('6869e282')); // cut at the NUL (L1146)
    expect(decodeCmd(`020000${TS_HEX}000102030405efbbbf78`).textBytes).toEqual(fromHex('efbbbf78')); // BOM kept
    expect(decodeCmd(`020000${TS_HEX}000102030405${hexOf('hi')}`).textBytes).toBeUndefined(); // valid → text only
    expect(
      encodeCmd({
        type: 'SEND_TXT_MSG',
        txtType: 0,
        attempt: 0,
        timestamp: TS,
        pubKeyPrefix: PK,
        text: 'x',
        textBytes: fromHex('61ff'),
      }),
    ).toBe(`020000${TS_HEX}00010203040561ff`);
  });
});

describe('SEND_CHANNEL_TXT_MSG (fw: L1178-1197)', () => {
  it('golden: txt_type, channel_idx, timestamp, text', () => {
    goldenCmd(`030002${TS_HEX}${hexOf('hello')}`, {
      type: 'SEND_CHANNEL_TXT_MSG',
      txtType: 0,
      channelIdx: 2,
      timestamp: TS,
      text: 'hello',
    });
  });
  it('short frame: missing fixed bytes are zero-filled and flagged (fw-1.18 has no guard; fw-1.19 L1167 needs len >= 7)', () => {
    const short = { type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, timestamp: 0, text: '', shortFrame: true };
    expect(decodeCmd('03')).toEqual({ ...short, channelIdx: 0 });
    expect(decodeCmd('030005')).toEqual({ ...short, channelIdx: 5 });
    expect(decodeCmd('0300050000')).toEqual({ ...short, channelIdx: 5 }); // 6 bytes: one timestamp byte short
    // exactly 7 bytes (empty text) is a full frame
    expect(decodeCmd(`030005${TS_HEX}`)).not.toHaveProperty('shortFrame');
  });
  it('txt_type ≠ PLAIN → UNSUPPORTED_CMD (L1187-1188)', () => {
    expect(errCodeOf(() => decodeCmd(`030102${TS_HEX}${hexOf('x')}`))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
  it('raw text bytes (explicit length) kept as textBytes when they are not valid UTF-8 (L1185, L1192; bcm:527-528)', () => {
    const cmd = decodeCmd(`030000${TS_HEX}${hexOf('hi')}e282`);
    expect(cmd.text).toBe('hi\ufffd');
    expect(cmd.textBytes).toEqual(fromHex('6869e282'));
    expect(decodeCmd(`030000${TS_HEX}${hexOf('hi')}007a`).textBytes).toBeUndefined(); // NUL round-trips
    expect(
      encodeCmd({
        type: 'SEND_CHANNEL_TXT_MSG',
        txtType: 0,
        channelIdx: 1,
        timestamp: TS,
        text: 'x',
        textBytes: fromHex('61ff'),
      }),
    ).toBe(`030001${TS_HEX}61ff`);
  });
});

describe('GET_CONTACTS (fw: L1238-1258)', () => {
  it('golden: no since', () => goldenCmd('04', { type: 'GET_CONTACTS' }));
  it('golden: since u32 when len ≥ 5 (L1242-1243)', () => goldenCmd(`04${TS_HEX}`, { type: 'GET_CONTACTS', since: TS }));
  it('short since (len < 5) is ignored → 0 (L1244-1245)', () => {
    expect(decodeCmd('040102')).toEqual({ type: 'GET_CONTACTS' });
  });
});

describe('ADD_UPDATE_CONTACT (fw: L1328, L194-216)', () => {
  const fixedHex = RECORD_HEX.slice(0, 135 * 2); // pk..last_advert (L197-207)
  const base = {
    type: 'ADD_UPDATE_CONTACT',
    publicKey: PK,
    advType: 1,
    flags: 1,
    outPathLen: 0x42,
    outPath: fromHex('aabbccdd'),
    name: 'Alice',
    lastAdvertTimestamp: TS,
  };
  it('golden: full 148-byte frame with gps + lastmod (L208-215)', () => {
    goldenCmd(`09${RECORD_HEX}`, { ...base, lat: 37.7749, lon: -122.4194, lastmod: 1_700_000_500 });
  });
  it('golden: 144 bytes → gps, no lastmod (L208-212)', () => {
    goldenCmd(`09${fixedHex}346640023807b4f8`, { ...base, lat: 37.7749, lon: -122.4194 });
  });
  it('golden: 136 bytes → no optional fields', () => {
    goldenCmd(`09${fixedHex}`, base);
  });
  it('raw name bytes kept as nameBytes when they are not valid UTF-8 (L204 memcpy)', () => {
    const hex = `09${PK_HEX}010142aabbccdd${z(60)}436166e9c3${z(27)}${TS_HEX}`;
    const cmd = decodeCmd(hex);
    expect(cmd.name).toBe('Caf\ufffd\ufffd');
    expect(cmd.nameBytes).toEqual(fromHex('436166e9c3'));
    expect(encodeCmd(cmd)).toBe(hex);
    expect(decodeCmd(`09${fixedHex}`).nameBytes).toBeUndefined(); // valid → name only
  });
  it('140 bytes (gps incomplete) → no optional fields; 147 → gps only', () => {
    expect(decodeCmd(`09${fixedHex}34664002`)).toEqual(base);
    expect(decodeCmd(`09${fixedHex}346640023807b4f8f4f253`)).toEqual({ ...base, lat: 37.7749, lon: -122.4194 });
  });
  it('guard is len ≥ 36; shorter records are zero-filled (stale-buffer reads in firmware)', () => {
    const d = decodeCmd(`09${PK_HEX}020000`);
    expect(d).toEqual({
      type: 'ADD_UPDATE_CONTACT',
      publicKey: PK,
      advType: 2,
      flags: 0,
      outPathLen: 0,
      outPath: new Uint8Array(0),
      name: '',
      lastAdvertTimestamp: 0,
    });
    expect(errCodeOf(() => decodeCmd(`09${PK_HEX}0200`))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
  it('32-byte name without NUL decodes in full (memcpy 32, L204); encoder keeps ≤31 bytes', () => {
    const name32 = 'N'.repeat(32);
    const hex = `09${PK_HEX}0100ff${z(64)}${hexOf(name32)}${TS_HEX}`;
    expect(decodeCmd(hex).name).toBe(name32);
    expect(encodeCmd({ ...decodeCmd(hex) })).toBe(`09${PK_HEX}0100ff${z(64)}${hexOf('N'.repeat(31))}00${TS_HEX}`);
  });
  it('out_path_len 0xFF → empty outPath, 64 zero bytes on the wire', () => {
    expect(decodeCmd(`09${PK_HEX}0100ff${'ee'.repeat(64)}${z(32)}${TS_HEX}`).outPath).toEqual(new Uint8Array(0));
  });
  it('encoder rejects lastmod without gps and half a gps pair', () => {
    expect(() => encodeCmd({ ...base, lastmod: 1 })).toThrow(CodecError);
    expect(() => encodeCmd({ ...base, lat: 1 })).toThrow(CodecError);
    expect(() => encodeCmd({ ...base, publicKey: new Uint8Array(31) })).toThrow(CodecError);
  });
});

describe('SYNC_NEXT_MESSAGE (fw: L1415)', () => {
  it('golden: empty body', () => goldenCmd('0a', { type: 'SYNC_NEXT_MESSAGE' }));
  it('trailing bytes are ignored', () => expect(decodeCmd('0a0102')).toEqual({ type: 'SYNC_NEXT_MESSAGE' }));
});

describe('RESET_PATH (fw: L1317-1318)', () => {
  it('golden: pk', () => goldenCmd(`0d${PK_HEX}`, { type: 'RESET_PATH', publicKey: PK }));
  it('len < 33 → UNSUPPORTED_CMD', () => {
    expect(errCodeOf(() => decodeCmd(`0d${PK_HEX.slice(0, 62)}`))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe.each([
  ['REMOVE_CONTACT', '0f', 'L1349-1350'],
  ['SHARE_CONTACT', '10', 'L1359-1360'],
  ['GET_CONTACT_BY_KEY', '1e', 'L1371-1372'],
])('%s (fw: %s %s, no guard)', (type, code) => {
  it('golden: pk', () => goldenCmd(`${code}${PK_HEX}`, { type, publicKey: PK }));
  it('short pk is zero-filled (no length guard)', () => {
    expect(decodeCmd(`${code}0102`)).toEqual({ type, publicKey: fromHex(`0102${z(30)}`) });
    expect(decodeCmd(code)).toEqual({ type, publicKey: new Uint8Array(32) });
  });
  it('encoder requires a 32-byte key', () => {
    expect(() => encodeCmd({ type, publicKey: new Uint8Array(6) })).toThrow(CodecError);
  });
});

describe('EXPORT_CONTACT command (fw: L1379-1408)', () => {
  it('golden: no key = export self (len < 33, L1380)', () => goldenCmd('11', { type: 'EXPORT_CONTACT' }));
  it('golden: pk (L1399)', () => goldenCmd(`11${PK_HEX}`, { type: 'EXPORT_CONTACT', publicKey: PK }));
  it('a 31-byte key is treated as export-self', () => {
    expect(decodeCmd(`11${PK_HEX.slice(0, 62)}`)).toEqual({ type: 'EXPORT_CONTACT' });
  });
});

describe('IMPORT_CONTACT (fw: L1409-1410)', () => {
  it('golden: raw advert packet, len 99 > 98', () => {
    const blob = '11'.repeat(98);
    goldenCmd(`12${blob}`, { type: 'IMPORT_CONTACT', advertPacket: fromHex(blob) });
  });
  it('len ≤ 98 → UNSUPPORTED_CMD', () => {
    expect(errCodeOf(() => decodeCmd(`12${'11'.repeat(97)}`))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe('SEND_RAW_DATA (fw: L1557-1576)', () => {
  it('golden: path_len, path (writePath), payload', () => {
    goldenCmd('19020a0bdeadbeef', {
      type: 'SEND_RAW_DATA',
      pathLen: 2,
      path: fromHex('0a0b'),
      payload: fromHex('deadbeef'),
    });
  });
  it('golden: path-hash encoded path_len (2-byte hashes ×1 = 0x41)', () => {
    goldenCmd('19410a0b01020304', {
      type: 'SEND_RAW_DATA',
      pathLen: 0x41,
      path: fromHex('0a0b'),
      payload: fromHex('01020304'),
    });
  });
  it('golden: zero-hop path, minimum 6-byte frame', () => {
    goldenCmd('190001020304', { type: 'SEND_RAW_DATA', pathLen: 0, path: new Uint8Array(0), payload: fromHex('01020304') });
  });
  it('len < 6 → UNSUPPORTED_CMD (L1557)', () => {
    expect(errCodeOf(() => decodeCmd('1900010203'))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
  it('invalid path_len (0xFF flood, reserved hash size 4, > 64 bytes) → UNSUPPORTED_CMD (L1560, L1574-1575)', () => {
    expect(errCodeOf(() => decodeCmd('19ff01020304'))).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(errCodeOf(() => decodeCmd('19c101020304'))).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(errCodeOf(() => decodeCmd('197f01020304'))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
  it('payload < 4 bytes after the path → ILLEGAL_ARG (L1563-1564)', () => {
    expect(errCodeOf(() => decodeCmd('19020a0b010203'))).toBe(ERR_CODE.ILLEGAL_ARG);
    expect(errCodeOf(() => decodeCmd('190a01020304'))).toBe(ERR_CODE.ILLEGAL_ARG); // path overruns frame
  });
  it('fw 14: path_len 0x40 = 2-byte hashes × 0 hops, so every following byte is payload (L1559-1566)', () => {
    const payload = `${'aa'.repeat(64)}01020304`;
    goldenCmd(`1940${payload}`, {
      type: 'SEND_RAW_DATA',
      pathLen: 0x40,
      path: new Uint8Array(0),
      payload: fromHex(payload),
    });
  });
  it('fw 14: path_len 0x81 = one 3-byte hop is accepted (L1560-1562)', () => {
    goldenCmd('1981a1a2a301020304', {
      type: 'SEND_RAW_DATA',
      pathLen: 0x81,
      path: fromHex('a1a2a3'),
      payload: fromHex('01020304'),
    });
  });
});

// companion-v1.17.1 (FIRMWARE_VER_CODE 13, upstream examples/companion_radio/MyMesh.h:8) reads path_len as a
// plain int8_t byte count: `if (path_len >= 0 && i + path_len + 4 <= len)` else UNSUPPORTED_CMD, no ILLEGAL_ARG.
// upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1512-1527
describe('SEND_RAW_DATA at fw 13 (upstream companion-v1.17.1 MyMesh.cpp:1512-1527)', () => {
  const fw13: CodecContext = { ...ctx, fwVerCode: 13 };
  it('golden: path_len 0x40 is a 64-byte path followed by a 4-byte payload (:1514-1518)', () => {
    const path = Uint8Array.from({ length: 64 }, (_, i) => i);
    goldenCmd(
      `1940${toHex(path)}01020304`,
      { type: 'SEND_RAW_DATA', pathLen: 0x40, path, payload: fromHex('01020304') },
      fw13,
    );
  });
  it('golden: 1-byte-hash paths are identical to fw 14 (:1516-1517)', () => {
    goldenCmd(
      '19020a0bdeadbeef',
      { type: 'SEND_RAW_DATA', pathLen: 2, path: fromHex('0a0b'), payload: fromHex('deadbeef') },
      fw13,
    );
    goldenCmd(
      '190001020304',
      { type: 'SEND_RAW_DATA', pathLen: 0, path: new Uint8Array(0), payload: fromHex('01020304') },
      fw13,
    );
  });
  it('payload < 4 bytes after the path → UNSUPPORTED_CMD, not ILLEGAL_ARG (:1515, :1525-1526)', () => {
    expect(errCodeOf(() => decodeCmd('1903aabbccddee', fw13))).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(errCodeOf(() => decodeCmd('1903aabbccddee'))).toBe(ERR_CODE.ILLEGAL_ARG); // fw 14 contrast, L1563-1564
  });
  it('path_len >= 0x80 is negative as int8 → UNSUPPORTED_CMD (:1514-1515, :1525-1526)', () => {
    expect(errCodeOf(() => decodeCmd('1981a1a2a301020304', fw13))).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(errCodeOf(() => decodeCmd('19ff01020304', fw13))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
  it('len < 6 → UNSUPPORTED_CMD (:1512)', () => {
    expect(errCodeOf(() => decodeCmd('1900010203', fw13))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe('GET_CHANNEL (fw: L1752-1753)', () => {
  it('golden: channel_idx', () => goldenCmd('1f03', { type: 'GET_CHANNEL', channelIdx: 3 }));
  it('len < 2 → UNSUPPORTED_CMD', () => expect(errCodeOf(() => decodeCmd('1f'))).toBe(ERR_CODE.UNSUPPORTED_CMD));
});

describe('SET_CHANNEL (fw: L1767-1780)', () => {
  const secret = fromHex('00112233445566778899aabbccddeeff');
  it('golden: idx, name[32], secret[16] (len 50)', () => {
    goldenCmd(`2003${hexOf('Test')}${z(28)}${toHex(secret)}`, { type: 'SET_CHANNEL', channelIdx: 3, name: 'Test', secret });
  });
  it('len ≥ 66 (256-bit secret) → UNSUPPORTED_CMD (L1767-1768)', () => {
    const hex = encodeCmd({ type: 'SET_CHANNEL', channelIdx: 3, name: 'Test', secret: new Uint8Array(32) });
    expect(hex.length / 2).toBe(66);
    expect(errCodeOf(() => decodeCmd(hex))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
  it('len < 50 → UNSUPPORTED_CMD (L1769)', () => {
    expect(errCodeOf(() => decodeCmd(`2003${hexOf('Test')}${z(28)}${z(15)}`))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
  it('51..65 bytes accepted; extra bytes ignored', () => {
    expect(decodeCmd(`2003${hexOf('Test')}${z(28)}${toHex(secret)}ffff`).secret).toEqual(secret);
  });
  it('name: the strncpy cut is a plain byte cut; raw bytes kept as nameBytes (L1772)', () => {
    // 30 'b' + "€" (e2 82 ac) → 31 bytes: 30 'b' + e2
    const cmd = decodeCmd(`2001${hexOf('b'.repeat(30))}e282${toHex(secret)}`);
    expect(cmd.name).toBe(`${'b'.repeat(30)}\ufffd`);
    expect(cmd.nameBytes).toEqual(fromHex(`${hexOf('b'.repeat(30))}e2`));
    expect(encodeCmd(cmd)).toBe(`2001${hexOf('b'.repeat(30))}e200${toHex(secret)}`);
  });
  it('name: StrHelper::strncpy keeps ≤31 bytes up to NUL (L1772)', () => {
    expect(decodeCmd(`2003${hexOf('X'.repeat(32))}${toHex(secret)}`).name).toBe('X'.repeat(31));
    expect(decodeCmd(`2003${hexOf('ab')}00${hexOf('c'.repeat(29))}${toHex(secret)}`).name).toBe('ab');
  });
  it('encoder rejects bad secret sizes', () => {
    expect(() => encodeCmd({ type: 'SET_CHANNEL', channelIdx: 0, name: '', secret: new Uint8Array(8) })).toThrow(CodecError);
  });
});

describe('GET_ADVERT_PATH (fw: L1893-1895)', () => {
  it('golden: reserved byte then pk', () => goldenCmd(`2a00${PK_HEX}`, { type: 'GET_ADVERT_PATH', publicKey: PK }));
  it('reserved byte is ignored on decode', () => {
    expect(decodeCmd(`2a07${PK_HEX}`)).toEqual({ type: 'GET_ADVERT_PATH', publicKey: PK });
  });
  it('len < 34 → UNSUPPORTED_CMD', () => {
    expect(errCodeOf(() => decodeCmd(`2a00${PK_HEX.slice(0, 62)}`))).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

// ---------------------------------------------------------------------------------------------
// responses
// ---------------------------------------------------------------------------------------------

describe('response frames', () => {
  it('CONTACTS_START: total u32 (L1248-1252)', () => {
    goldenFrame('0205000000', { type: 'CONTACTS_START', totalCount: 5 });
  });

  it('CONTACT: 147-byte contact record (L171-191)', () => {
    goldenFrame(`03${RECORD_HEX}`, { type: 'CONTACT', ...RECORD });
  });

  it('CONTACT: name > 31 bytes truncated by strzcpy, out_path_len 0xFF → empty path (L178-182)', () => {
    const f = { ...RECORD, type: 'CONTACT', name: 'Z'.repeat(40), outPathLen: 0xff, outPath: new Uint8Array(0) };
    const hex = encodeFrame(f);
    expect(hex).toBe(`03${PK_HEX}0101ff${z(64)}${hexOf('Z'.repeat(31))}00${RECORD_HEX.slice(-32)}`);
    expect(decodeFrame(hex)).toEqual({ ...f, name: 'Z'.repeat(31) });
  });

  it('END_OF_CONTACTS: most recent lastmod (L2404-2407)', () => {
    goldenFrame('04f4f25365', { type: 'END_OF_CONTACTS', mostRecentLastmod: 1_700_000_500 });
  });

  it('SENT: flood flag, expected ack, est timeout (L1167-1171)', () => {
    goldenFrame('060178563412e8030000', { type: 'SENT', isFlood: true, expectedAck: 0x12345678, estTimeoutMs: 1000 });
    goldenFrame('06000000000010270000', { type: 'SENT', isFlood: false, expectedAck: 0, estTimeoutMs: 10000 });
  });

  it('CONTACT_MSG_RECV (V1): pk6, path_len, txt_type, ts, text (L449-466)', () => {
    goldenFrame(`07000102030405ff00${TS_HEX}${hexOf('hi')}`, {
      type: 'CONTACT_MSG_RECV',
      pubKeyPrefix: fromHex('000102030405'),
      pathLen: 0xff,
      txtType: 0,
      senderTimestamp: TS,
      text: 'hi',
    });
  });

  it('CONTACT_MSG_RECV: SIGNED_PLAIN carries a 4-byte sender prefix (L457-460, L555)', () => {
    goldenFrame(`070001020304050302${TS_HEX}a1b2c3d4${hexOf('hi')}`, {
      type: 'CONTACT_MSG_RECV',
      pubKeyPrefix: fromHex('000102030405'),
      pathLen: 3,
      txtType: 2,
      senderTimestamp: TS,
      senderPrefix: fromHex('a1b2c3d4'),
      text: 'hi',
    });
  });

  it('CONTACT_MSG_RECV_V3: snr4, 2 reserved, then V1 body (L443-447)', () => {
    goldenFrame(`10f60000000102030405${'02'}00${TS_HEX}${hexOf('hi there')}`, {
      type: 'CONTACT_MSG_RECV_V3',
      snr: -2.5,
      pubKeyPrefix: fromHex('000102030405'),
      pathLen: 2,
      txtType: 0,
      senderTimestamp: TS,
      text: 'hi there',
    });
  });

  it('CONTACT_MSG_RECV_V3: text truncated so the frame is ≤ MAX_FRAME_SIZE 176 (L461-464)', () => {
    const f = {
      type: 'CONTACT_MSG_RECV_V3',
      snr: 0,
      pubKeyPrefix: fromHex('000102030405'),
      pathLen: 0,
      txtType: 0,
      senderTimestamp: TS,
      text: 'a'.repeat(300),
    };
    const hex = encodeFrame(f);
    expect(hex.length / 2).toBe(176);
    expect(decodeFrame(hex).text).toBe('a'.repeat(160)); // 176 - 16 header bytes
    const signed = encodeFrame({ ...f, txtType: 2, senderPrefix: fromHex('01020304') });
    expect(signed.length / 2).toBe(176);
    expect(decodeFrame(signed).text.length).toBe(156);
    const small = encodeFrame(f, { ...ctx, maxFrameSize: 20 });
    expect(decodeFrame(small).text).toBe('aaaa');
  });

  it('CHANNEL_MSG_RECV (V1): idx, path_len, PLAIN, ts, text (L567-582)', () => {
    goldenFrame(`0802ff00${TS_HEX}${hexOf('Bob: hi')}`, {
      type: 'CHANNEL_MSG_RECV',
      channelIdx: 2,
      pathLen: 0xff,
      txtType: 0,
      timestamp: TS,
      text: 'Bob: hi',
    });
  });

  it('CHANNEL_MSG_RECV_V3: snr4, 2 reserved, then V1 body (L561-565)', () => {
    goldenFrame(`11140000020100${TS_HEX}${hexOf('Bob: hi')}`, {
      type: 'CHANNEL_MSG_RECV_V3',
      snr: 5,
      channelIdx: 2,
      pathLen: 1,
      txtType: 0,
      timestamp: TS,
      text: 'Bob: hi',
    });
  });

  it('CHANNEL_MSG_RECV(_V3): text truncated to fit 176 bytes (L577-580)', () => {
    const base = { channelIdx: 0, pathLen: 0, txtType: 0, timestamp: TS, text: 'b'.repeat(300) };
    expect(decodeFrame(encodeFrame({ type: 'CHANNEL_MSG_RECV_V3', snr: 0, ...base })).text.length).toBe(165);
    expect(decodeFrame(encodeFrame({ type: 'CHANNEL_MSG_RECV', ...base })).text.length).toBe(168);
  });

  it('MSG_RECV textBytes are written verbatim (invalid UTF-8 kept) and truncated bytewise (L461-466, L577-582)', () => {
    const raw = Uint8Array.of(0x41, 0xc3);
    const ch = encodeFrame({
      type: 'CHANNEL_MSG_RECV',
      channelIdx: 0,
      pathLen: 0,
      txtType: 0,
      timestamp: TS,
      text: 'A\ufffd',
      textBytes: raw,
    });
    expect(ch).toBe(`08000000${TS_HEX}41c3`);
    const dm = encodeFrame({
      type: 'CONTACT_MSG_RECV',
      pubKeyPrefix: fromHex('010203040506'),
      pathLen: 0,
      txtType: 0,
      senderTimestamp: TS,
      text: '',
      textBytes: new Uint8Array(300).fill(0xc3),
    });
    expect(dm.length / 2).toBe(176);
    expect(dm.endsWith('c3c3')).toBe(true);
  });

  it('NO_MORE_MESSAGES: empty (L1421-1422)', () => goldenFrame('0a', { type: 'NO_MORE_MESSAGES' }));

  it('CHANNEL_INFO / CONTACT: raw name bytes (nameBytes) echoed verbatim when not valid UTF-8 (L1759 strcpy, L181 strzcpy)', () => {
    const secret = new Uint8Array(16).fill(7);
    const nameBytes = fromHex(`${hexOf('b'.repeat(30))}e2`);
    goldenFrame(`1201${toHex(nameBytes)}00${toHex(secret)}`, {
      type: 'CHANNEL_INFO',
      channelIdx: 1,
      name: `${'b'.repeat(30)}\ufffd`,
      nameBytes,
      secret,
    });
    const latin1 = fromHex('436166e9');
    const hex = `03${RECORD_HEX.slice(0, 99 * 2)}436166e9${z(28)}${RECORD_HEX.slice(131 * 2)}`; // name at body 99 (L181)
    goldenFrame(hex, { type: 'CONTACT', ...RECORD, name: 'Caf\ufffd', nameBytes: latin1 });
    // encode cuts nameBytes to 31 bytes (char[32] + NUL)
    expect(encodeFrame({ type: 'CONTACT', ...RECORD, nameBytes: new Uint8Array(40).fill(0xe9) }).slice(200, 264)).toBe(
      `${'e9'.repeat(31)}00`,
    );
  });

  it('EXPORT_CONTACT: raw advert packet bytes (L1391-1394, L1402-1404)', () => {
    goldenFrame('0b1100aabbcc', { type: 'EXPORT_CONTACT', advertPacket: fromHex('1100aabbcc') });
  });

  it('CHANNEL_INFO: idx, name[32], secret[16] (L1757-1763)', () => {
    const secret = fromHex('8b3387e9c5cdea6ac9e5edbaa115cd72');
    goldenFrame(`1200${hexOf('Public')}${z(26)}${toHex(secret)}`, {
      type: 'CHANNEL_INFO',
      channelIdx: 0,
      name: 'Public',
      secret,
    });
    expect(() => encodeFrame({ type: 'CHANNEL_INFO', channelIdx: 0, name: '', secret: new Uint8Array(32) })).toThrow(
      CodecError,
    );
  });

  it('ADVERT_PATH: recv ts, path_len, writePath bytes (L1906-1910)', () => {
    goldenFrame(`16${TS_HEX}42aabbccdd`, {
      type: 'ADVERT_PATH',
      recvTimestamp: TS,
      pathLen: 0x42,
      path: fromHex('aabbccdd'),
    });
    goldenFrame(`16${TS_HEX}00`, { type: 'ADVERT_PATH', recvTimestamp: TS, pathLen: 0, path: new Uint8Array(0) });
    goldenFrame(`16${TS_HEX}ff`, { type: 'ADVERT_PATH', recvTimestamp: TS, pathLen: 0xff, path: new Uint8Array(0) });
  });
});

// ---------------------------------------------------------------------------------------------
// pushes
// ---------------------------------------------------------------------------------------------

describe('push frames', () => {
  it('ADVERT: pk (L363-365)', () => goldenFrame(`80${PK_HEX}`, { type: 'ADVERT', publicKey: PK }));
  it('PATH_UPDATED: pk (L410-412)', () => goldenFrame(`81${PK_HEX}`, { type: 'PATH_UPDATED', publicKey: PK }));
  it('SEND_CONFIRMED: ack, round trip ms (L426-430)', () => {
    goldenFrame('827856341264000000', { type: 'SEND_CONFIRMED', ackCode: 0x12345678, roundTripMs: 100 });
  });
  it('MSG_WAITING: empty (L471-472)', () => goldenFrame('83', { type: 'MSG_WAITING' }));
  it('RAW_DATA: snr4, rssi, reserved 0xFF, payload (L838-843)', () => {
    goldenFrame('84f0c5ffdeadbeef', { type: 'RAW_DATA', snr: -4, rssi: -59, payload: fromHex('deadbeef') });
    // float RSSI/SNR truncate toward zero like the C casts (L839-840)
    expect(encodeFrame({ type: 'RAW_DATA', snr: -4.1, rssi: -59.9, payload: new Uint8Array(0) })).toBe('84f0c5ff');
  });
  it('RAW_DATA: payload_len + 4 > sizeof(out_frame) (177) is dropped → encoder throws (L832-835, MyMesh.h:268)', () => {
    const ok = { type: 'RAW_DATA', snr: 0, rssi: 0, payload: new Uint8Array(173).fill(1) };
    expect(encodeFrame(ok).length / 2).toBe(177);
    const tooLong = { ...ok, payload: new Uint8Array(174).fill(1) };
    expect(errCodeOf(() => encodeFrame(tooLong))).toBeUndefined();
  });
  it('NEW_ADVERT: contact record (L361)', () => goldenFrame(`8a${RECORD_HEX}`, { type: 'NEW_ADVERT', ...RECORD }));
  it('CONTACT_DELETED: pk (L345-347)', () => goldenFrame(`8f${PK_HEX}`, { type: 'CONTACT_DELETED', publicKey: PK }));
  it('CONTACTS_FULL: empty (L353-354)', () => goldenFrame('90', { type: 'CONTACTS_FULL' }));

  it('truncated frames throw CodecError without an errCode', () => {
    for (const hex of ['02010203', `03${RECORD_HEX.slice(0, 100)}`, '060100', '82010203', `80${PK_HEX.slice(2)}`, '1600']) {
      expect(errCodeOf(() => decodeFrame(hex))).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// round trips over every codec
// ---------------------------------------------------------------------------------------------

describe('round trips', () => {
  const commands: Any[] = [
    { type: 'SEND_TXT_MSG', txtType: 1, attempt: 2, timestamp: 42, pubKeyPrefix: PK.slice(0, 6), text: 'héllo ✓' },
    { type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 7, timestamp: 1, text: 'ünï' },
    { type: 'GET_CONTACTS' },
    { type: 'GET_CONTACTS', since: 0xffffffff },
    { type: 'ADD_UPDATE_CONTACT', ...RECORD },
    { type: 'SYNC_NEXT_MESSAGE' },
    { type: 'RESET_PATH', publicKey: PK },
    { type: 'REMOVE_CONTACT', publicKey: PK },
    { type: 'SHARE_CONTACT', publicKey: PK },
    { type: 'EXPORT_CONTACT' },
    { type: 'EXPORT_CONTACT', publicKey: PK },
    { type: 'IMPORT_CONTACT', advertPacket: new Uint8Array(120).fill(9) },
    { type: 'SEND_RAW_DATA', pathLen: 0x83, path: fromHex('010203040506070809'), payload: fromHex('0102030405') },
    { type: 'GET_CONTACT_BY_KEY', publicKey: PK },
    { type: 'GET_CHANNEL', channelIdx: 39 },
    { type: 'SET_CHANNEL', channelIdx: 1, name: '#test', secret: new Uint8Array(16).fill(0x5a) },
    { type: 'GET_ADVERT_PATH', publicKey: PK },
  ];
  it.each(commands.map((c) => [c.type, c]))('command %s', (_t, cmd) => {
    expect(decodeCmd(encodeCmd(cmd))).toEqual(cmd);
  });
  it('covers every command codec', () => {
    expect(new Set(commands.map((c) => c.type)).size).toBe(contactsCommandCodecs.length);
  });

  const frames: Any[] = [
    { type: 'CONTACTS_START', totalCount: 350 },
    { type: 'CONTACT', ...RECORD, outPathLen: 0x95, outPath: new Uint8Array(63).fill(7), lat: -33.865143, lon: 151.2099 },
    { type: 'END_OF_CONTACTS', mostRecentLastmod: 0 },
    { type: 'SENT', isFlood: false, expectedAck: 0xdeadbeef, estTimeoutMs: 12345 },
    { type: 'CONTACT_MSG_RECV', pubKeyPrefix: PK.slice(0, 6), pathLen: 1, txtType: 1, senderTimestamp: 5, text: 'cli' },
    {
      type: 'CONTACT_MSG_RECV_V3',
      snr: 12.25,
      pubKeyPrefix: PK.slice(0, 6),
      pathLen: 0xff,
      txtType: 2,
      senderTimestamp: 5,
      senderPrefix: fromHex('01020304'),
      text: 'signed',
    },
    { type: 'CHANNEL_MSG_RECV', channelIdx: 1, pathLen: 4, txtType: 0, timestamp: 9, text: 'a: b' },
    { type: 'CHANNEL_MSG_RECV_V3', snr: -7.75, channelIdx: 1, pathLen: 4, txtType: 0, timestamp: 9, text: 'a: b' },
    { type: 'NO_MORE_MESSAGES' },
    { type: 'EXPORT_CONTACT', advertPacket: new Uint8Array(110).fill(3) },
    { type: 'CHANNEL_INFO', channelIdx: 39, name: 'x'.repeat(31), secret: new Uint8Array(16).fill(1) },
    { type: 'ADVERT_PATH', recvTimestamp: 77, pathLen: 0x03, path: fromHex('a1a2a3') },
    { type: 'ADVERT', publicKey: PK },
    { type: 'PATH_UPDATED', publicKey: PK },
    { type: 'SEND_CONFIRMED', ackCode: 1, roundTripMs: 2 },
    { type: 'MSG_WAITING' },
    { type: 'RAW_DATA', snr: 31.75, rssi: -128, payload: new Uint8Array(170).fill(0xab) },
    { type: 'NEW_ADVERT', ...RECORD, lat: 0, lon: 0 },
    { type: 'CONTACT_DELETED', publicKey: PK },
    { type: 'CONTACTS_FULL' },
  ];
  it.each(frames.map((f) => [f.type, f]))('frame %s', (_t, frame) => {
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });
  it('covers every frame codec', () => {
    expect(new Set(frames.map((f) => f.type)).size).toBe(contactsFrameCodecs.length);
  });
});

// ---------------------------------------------------------------------------------------------
// ORACLE: @andyshinn/meshcore-ts (devDependency). It exposes no contact/channel/message builders in
// `Protocol`, so commands are checked against the bytes a real MeshCoreSession writes to a Loopback
// transport, and frames against the session's parsing of our encoder output (plus Protocol.parse*).
// ---------------------------------------------------------------------------------------------

describe('oracle: @andyshinn/meshcore-ts', () => {
  const OPK_HEX = 'ab'.repeat(32);
  const OPK = fromHex(OPK_HEX);
  const ORECORD: ContactRecord = { ...RECORD, publicKey: OPK, flags: 0 };
  const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

  let t: InstanceType<typeof Transports.Loopback>;
  let s: MeshCoreSession;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TS * 1000);
    t = new Transports.Loopback();
    t.setState('connected');
    s = new MeshCoreSession({ transport: t });
    s.start();
    await tick();
    t.sent.length = 0;
  });
  afterEach(() => {
    // Every command frame meshcore-ts wrote with one of our codes must decode and re-encode byte-exactly.
    for (const raw of t.sent) {
      const hex = toHex(raw);
      if (contactsCommandCodecs.some((c) => c.code === raw[0])) expect(encodeCmd(decodeCmd(hex))).toBe(hex);
    }
    s.stop();
    vi.useRealTimers();
  });

  const receive = (frame: Any) => t.receive(Buffer.from(fromHex(encodeFrame(frame))));
  const sentWith = (code: number) => t.sent.filter((b) => b[0] === code).map(toHex);
  const knowContact = () =>
    s.state.upsertContact({ key: `c:${OPK_HEX}`, publicKeyHex: OPK_HEX, name: 'Alice', kind: 'chat' });
  const swallow = (p: Promise<unknown>) => {
    p.catch(() => {});
    return p;
  };

  it('command bytes equal the session builders: pubkey commands, export/import, channels, raw data', async () => {
    const blob = '11'.repeat(110);
    swallow(s.exportContact());
    swallow(s.exportContact(OPK_HEX));
    swallow(s.shareContact(OPK_HEX));
    swallow(s.getContactByKey(OPK_HEX));
    swallow(s.removeContactFromRadio(OPK_HEX));
    swallow(s.importContact(blob));
    swallow(s.setChannel(3, 'Test', '00112233445566778899aabbccddeeff'));
    swallow(s.sendRawData({ pathHex: '0a0b', payload: Buffer.from('deadbeef', 'hex') }));
    await tick();
    expect(sentWith(CMD.EXPORT_CONTACT)).toEqual([
      encodeCmd({ type: 'EXPORT_CONTACT' }),
      encodeCmd({ type: 'EXPORT_CONTACT', publicKey: OPK }),
    ]);
    expect(sentWith(CMD.SHARE_CONTACT)).toEqual([encodeCmd({ type: 'SHARE_CONTACT', publicKey: OPK })]);
    expect(sentWith(CMD.GET_CONTACT_BY_KEY)).toEqual([encodeCmd({ type: 'GET_CONTACT_BY_KEY', publicKey: OPK })]);
    expect(sentWith(CMD.REMOVE_CONTACT)).toEqual([encodeCmd({ type: 'REMOVE_CONTACT', publicKey: OPK })]);
    expect(sentWith(CMD.IMPORT_CONTACT)).toEqual([encodeCmd({ type: 'IMPORT_CONTACT', advertPacket: fromHex(blob) })]);
    expect(sentWith(CMD.SET_CHANNEL)).toEqual([
      encodeCmd({ type: 'SET_CHANNEL', channelIdx: 3, name: 'Test', secret: fromHex('00112233445566778899aabbccddeeff') }),
    ]);
    // meshcore-ts writes path_len = byte count (v1.17 form); identical to v1.18 for 1-byte hashes.
    expect(sentWith(CMD.SEND_RAW_DATA)).toEqual([
      encodeCmd({ type: 'SEND_RAW_DATA', pathLen: 2, path: fromHex('0a0b'), payload: fromHex('deadbeef') }),
    ]);
  });

  it('SEND_TXT_MSG / SENT / SEND_CONFIRMED: DM bytes match, session tracks our SENT + SEND_CONFIRMED frames', async () => {
    knowContact();
    const states: string[] = [];
    s.events.on('messageState', (_id, st) => states.push(st));
    swallow(s.sendDmText(`c:${OPK_HEX}`, 'hello', 'm1'));
    await tick();
    expect(sentWith(CMD.SEND_TXT_MSG)).toEqual([
      encodeCmd({ type: 'SEND_TXT_MSG', txtType: 0, attempt: 0, timestamp: TS, pubKeyPrefix: OPK, text: 'hello' }),
    ]);
    receive({ type: 'SENT', isFlood: true, expectedAck: 0x04030201, estTimeoutMs: 5000 });
    await tick();
    receive({ type: 'SEND_CONFIRMED', ackCode: 0x04030201, roundTripMs: 321 });
    await tick();
    expect(states).toEqual(['sent', 'ack']);
  });

  it('SEND_CHANNEL_TXT_MSG bytes match the session builder', async () => {
    s.state.upsertChannel({ key: 'ch:x', name: 'Test', kind: 'private' as Any, secretHex: z(16), idx: 2 });
    swallow(s.sendChannelText('ch:x', 'yo'));
    await tick();
    expect(sentWith(CMD.SEND_CHANNEL_TXT_MSG)).toEqual([
      encodeCmd({ type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 2, timestamp: TS, text: 'yo' }),
    ]);
  });

  it('NEW_ADVERT → contactObserved record; ADD_UPDATE_CONTACT bytes match addContactToRadio', async () => {
    const seen: Any[] = [];
    s.events.on('contactObserved', (rec, source) => seen.push([rec, source]));
    receive({ type: 'NEW_ADVERT', ...ORECORD });
    await tick();
    expect(seen).toEqual([
      [
        {
          publicKeyHex: OPK_HEX,
          type: 1,
          flags: 0,
          outPathLen: 0x42,
          outPathHex: 'aabbccdd',
          name: 'Alice',
          lastAdvertUnix: TS,
          gpsLat: 37.7749,
          gpsLon: -122.4194,
          lastmod: 1_700_000_500,
        },
        'advert',
      ],
    ]);
    swallow(s.addContactToRadio(OPK_HEX));
    await tick();
    // meshcore-ts re-sends the record with gps and without lastmod (144-byte form, L208-212).
    const { lastmod: _drop, ...noLastmod } = ORECORD;
    expect(sentWith(CMD.ADD_UPDATE_CONTACT)).toEqual([encodeCmd({ type: 'ADD_UPDATE_CONTACT', ...noLastmod })]);
  });

  it('GET_CONTACT_BY_KEY → CONTACT frame parsed to the same record', async () => {
    const p = s.getContactByKey(OPK_HEX);
    await tick();
    receive({ type: 'CONTACT', ...ORECORD });
    expect(await p).toMatchObject({
      publicKeyHex: OPK_HEX,
      type: 1,
      outPathLen: 0x42,
      outPathHex: 'aabbccdd',
      name: 'Alice',
    });
  });

  it('GET_ADVERT_PATH / RESET_PATH bytes match; ADVERT_PATH frame parsed', async () => {
    knowContact();
    const p = s.getAdvertPath(`c:${OPK_HEX}`);
    await tick();
    expect(sentWith(CMD.GET_ADVERT_PATH)).toEqual([encodeCmd({ type: 'GET_ADVERT_PATH', publicKey: OPK })]);
    receive({ type: 'ADVERT_PATH', recvTimestamp: TS, pathLen: 0x42, path: fromHex('aabbccdd') });
    expect(await p).toEqual({ recvTimestampUnix: TS, hops: 2, pathHex: 'aabbccdd' });
    swallow(s.resetContactPath(`c:${OPK_HEX}`));
    await tick();
    expect(sentWith(CMD.RESET_PATH)).toEqual([encodeCmd({ type: 'RESET_PATH', publicKey: OPK })]);
  });

  it('EXPORT_CONTACT frame → exportContact() blob; Protocol.parseContactBlob reads the advert', async () => {
    // ADVERT packet: header 0x11 (PAYLOAD_TYPE_ADVERT<<2 | ROUTE_TYPE_FLOOD), path_len 0, pk, ts, sig, app_data
    const advert = fromHex(`1100${OPK_HEX}${TS_HEX}${'5a'.repeat(64)}81${hexOf('Alice')}`);
    const p = s.exportContact(OPK_HEX);
    await tick();
    receive({ type: 'EXPORT_CONTACT', advertPacket: advert });
    expect(await p).toBe(toHex(advert));
    const parsed = Protocol.parseContactBlob(Buffer.from(advert));
    expect(parsed).toMatchObject({ publicKeyHex: OPK_HEX, timestampUnix: TS });
  });

  it('CONTACT_MSG_RECV(_V3) → messageUpserted body/ts/snr', async () => {
    knowContact();
    const msgs: Any[] = [];
    s.events.on('messageUpserted', (m) => msgs.push(m));
    const body = { pubKeyPrefix: OPK.slice(0, 6), pathLen: 2, txtType: 0, senderTimestamp: TS };
    receive({ type: 'CONTACT_MSG_RECV_V3', snr: -2.5, ...body, text: 'hi there' });
    receive({ type: 'CONTACT_MSG_RECV', ...body, pathLen: 0xff, senderTimestamp: TS + 1, text: 'v1 msg' });
    await tick();
    expect(msgs.map((m) => [m.key, m.body, m.ts, m.meta?.snr])).toEqual([
      [`c:${OPK_HEX}`, 'hi there', TS * 1000, -2.5],
      [`c:${OPK_HEX}`, 'v1 msg', (TS + 1) * 1000, 0],
    ]);
  });

  it('pushes: RAW_DATA (Protocol.parseRawData / parseCompanionFrame), CONTACT_DELETED, CONTACTS_FULL', async () => {
    const raw = fromHex(encodeFrame({ type: 'RAW_DATA', snr: -4, rssi: -59, payload: fromHex('deadbeef') }));
    expect(Protocol.parseRawData(Buffer.from(raw))).toEqual({ snrDb: -4, rssi: -59, payloadHex: 'deadbeef' });
    expect(Protocol.parseCompanionFrame(Buffer.from(raw))).toMatchObject({
      kind: 'mesh',
      source: 'raw',
      snr: -4,
      rssi: -59,
    });
    knowContact();
    const removed: string[] = [];
    let full = 0;
    s.events.on('contactRemoved', (k) => removed.push(k));
    s.events.on('contactsFull', () => full++);
    receive({ type: 'CONTACT_DELETED', publicKey: OPK });
    receive({ type: 'CONTACTS_FULL' });
    await tick();
    expect(removed).toEqual([`c:${OPK_HEX}`]);
    expect(full).toBe(1);
  });

  it('CHANNEL_MSG_RECV(_V3) → messageUpserted on the channel at that slot', async () => {
    const channel = { key: 'ch:x', name: 'Test', kind: 'private' as Any, secretHex: z(16), idx: 2 };
    s.state.upsertChannel(channel);
    s.markChannelPresent(channel);
    const msgs: Any[] = [];
    s.events.on('messageUpserted', (m) => msgs.push(m));
    const body = { channelIdx: 2, pathLen: 0xff, txtType: 0, timestamp: TS };
    receive({ type: 'CHANNEL_MSG_RECV_V3', snr: 5, ...body, text: 'Bob: hey' });
    receive({ type: 'CHANNEL_MSG_RECV', ...body, timestamp: TS + 1, text: 'Bob: v1' });
    await tick();
    expect(msgs.map((m) => [m.key, m.body, m.ts, m.fromPublicKeyHex, m.meta?.snr])).toEqual([
      ['ch:x', 'hey', TS * 1000, 'name:Bob', 5],
      ['ch:x', 'v1', (TS + 1) * 1000, 'name:Bob', 0],
    ]);
  });

  it('PATH_UPDATED / ADVERT re-fetch the contact; MSG_WAITING pulls SYNC_NEXT_MESSAGE; CONTACTS_START..END sync', async () => {
    knowContact();
    receive({ type: 'PATH_UPDATED', publicKey: OPK });
    receive({ type: 'ADVERT', publicKey: OPK });
    // meshcore-ts debounces the re-fetch by 50ms
    await vi.waitFor(() =>
      expect(sentWith(CMD.GET_CONTACT_BY_KEY)).toContain(encodeCmd({ type: 'GET_CONTACT_BY_KEY', publicKey: OPK })),
    );
    receive({ type: 'CONTACT', ...ORECORD });
    t.sent.length = 0;
    receive({ type: 'MSG_WAITING' });
    // meshcore-ts drains after DRAIN_INTERVAL_MS (250ms)
    await vi.waitFor(() => expect(sentWith(CMD.SYNC_NEXT_MESSAGE)).toContain(encodeCmd({ type: 'SYNC_NEXT_MESSAGE' })), {
      timeout: 2000,
    });
    receive({ type: 'NO_MORE_MESSAGES' });
    const synced: Any[] = [];
    s.events.on('contactsSynced', (sum) => synced.push(sum));
    receive({ type: 'CONTACTS_START', totalCount: 1 });
    receive({ type: 'CONTACT', ...ORECORD });
    receive({ type: 'END_OF_CONTACTS', mostRecentLastmod: 1_700_000_500 });
    await tick();
    expect(synced).toHaveLength(1);
    expect(s.state.getContacts().map((c) => [c.publicKeyHex, c.name])).toEqual([[OPK_HEX, 'Alice']]);
  });

  it('Protocol.parseCompanionFrame sees our code byte and body for every non-mesh frame', () => {
    const samples: Any[] = [
      { type: 'CONTACTS_START', totalCount: 3 },
      { type: 'CONTACT', ...ORECORD },
      { type: 'END_OF_CONTACTS', mostRecentLastmod: 9 },
      { type: 'SENT', isFlood: false, expectedAck: 1, estTimeoutMs: 2 },
      { type: 'NO_MORE_MESSAGES' },
      { type: 'CHANNEL_INFO', channelIdx: 1, name: 'n', secret: new Uint8Array(16) },
      { type: 'ADVERT', publicKey: OPK },
      { type: 'PATH_UPDATED', publicKey: OPK },
      { type: 'MSG_WAITING' },
      { type: 'NEW_ADVERT', ...ORECORD },
      { type: 'CONTACTS_FULL' },
    ];
    for (const f of samples) {
      const bytes = fromHex(encodeFrame(f));
      expect(Protocol.parseCompanionFrame(Buffer.from(bytes))).toMatchObject({
        kind: 'companion',
        code: bytes[0],
        payloadHex: toHex(bytes.subarray(1)),
      });
    }
  });
});
