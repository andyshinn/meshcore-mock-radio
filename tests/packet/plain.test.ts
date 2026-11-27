import { describe, expect, it } from 'vitest';
import {
  ANON_REQ_TYPE,
  FIRMWARE_VER_LEVEL,
  MAX_GROUP_DATA_LENGTH,
  MAX_TEXT_LEN,
  PATH_EXTRA_TYPE_NONE,
  PAYLOAD_TYPE,
  PERM_ACL,
  REQ_TYPE,
  RESP_SERVER_LOGIN_OK,
  TXT_TYPE,
} from '../../src/constants/packet.js';
import {
  cString,
  decodeAnonReqPlain,
  decodeGrpDataPlain,
  decodeGrpTxtPlain,
  decodeLoginResponse,
  decodePathPlain,
  decodeRequestPlain,
  decodeResponsePlain,
  decodeTxtMsgPlain,
  encodeAnonReqPlain,
  encodeGrpDataPlain,
  encodeGrpTxtPlain,
  encodeLoginOkResponse,
  encodePathPlain,
  encodeRequestPlain,
  encodeResponsePlain,
  encodeTxtMsgPlain,
  MAX_COMBINED_PATH,
  PacketFormatError,
  splitGroupText,
  stripTrailingZeros,
  txtMsgAckInput,
} from '../../src/packet/index.js';
import { fromHex, toHex } from '../../src/util/bytes.js';

/** Zero-pad to a 16-byte multiple, as AES-ECB in Utils::encryptThenMAC does. */
const pad = (b: Uint8Array) => {
  const out = new Uint8Array(Math.ceil(b.length / 16) * 16 || 16);
  out.set(b);
  return out;
};
const hex = (s: string) => toHex(new TextEncoder().encode(s));

describe('TXT_MSG plaintext', () => {
  // fw: helpers-BaseChatMesh.cpp:457-459 — timestamp | attempt&3 | text (no NUL)
  it('golden PLAIN', () => {
    const b = encodeTxtMsgPlain({ timestamp: 0x01020304, txtType: TXT_TYPE.PLAIN, attempt: 2, text: 'hi' });
    expect(toHex(b)).toBe(`0403020102${hex('hi')}`);
    expect(decodeTxtMsgPlain(pad(b))).toEqual({ timestamp: 0x01020304, txtType: 0, attempt: 2, text: 'hi' });
    expect(toHex(txtMsgAckInput(pad(b)))).toBe(toHex(b)); // fw: helpers-BaseChatMesh.cpp:245
  });

  // fw: helpers-BaseChatMesh.cpp:465-468 — attempt > 3 appends NUL + attempt
  it('extended attempt', () => {
    const b = encodeTxtMsgPlain({ timestamp: 1, txtType: TXT_TYPE.PLAIN, attempt: 6, text: 'yo' });
    expect(toHex(b)).toBe(`0100000002${hex('yo')}0006`);
    expect(decodeTxtMsgPlain(pad(b)).attempt).toBe(6); // fw: helpers-BaseChatMesh.cpp:247
    expect(toHex(txtMsgAckInput(pad(b)))).toBe(`0100000002${hex('yo')}`);
  });

  // fw: helpers-BaseChatMesh.cpp:498 — (attempt & 3) | (txt_type << 2)
  it('CLI_DATA flags byte', () => {
    const b = encodeTxtMsgPlain({ timestamp: 1, txtType: TXT_TYPE.CLI_DATA, attempt: 0, text: 'ver' });
    expect(b[4]).toBe(0x04);
    expect(decodeTxtMsgPlain(pad(b))).toEqual({ timestamp: 1, txtType: 1, attempt: 0, text: 'ver' });
  });

  // fw: simple_room_server-MyMesh.cpp:77-85, helpers-BaseChatMesh.cpp:295 — 4-byte author prefix before text
  it('SIGNED_PLAIN carries the author pubkey prefix', () => {
    const m = {
      timestamp: 9,
      txtType: TXT_TYPE.SIGNED_PLAIN,
      attempt: 1,
      senderPubKeyPrefix: fromHex('a1b2c3d4'),
      text: 'post',
    };
    const b = encodeTxtMsgPlain(m);
    expect(toHex(b)).toBe(`0900000009a1b2c3d4${hex('post')}`);
    expect(decodeTxtMsgPlain(pad(b))).toEqual(m);
    expect(toHex(txtMsgAckInput(pad(b)))).toBe(toHex(b)); // fw: helpers-BaseChatMesh.cpp:298
    expect(() => encodeTxtMsgPlain({ ...m, senderPubKeyPrefix: undefined })).toThrow(PacketFormatError);
  });

  it('rejects short or invalid input', () => {
    expect(() => decodeTxtMsgPlain(fromHex('01020304'))).toThrow(PacketFormatError);
    expect(() => decodeTxtMsgPlain(fromHex('0102030408aa'))).toThrow(/SIGNED_PLAIN/);
    expect(() => encodeTxtMsgPlain({ timestamp: 1, txtType: 64, attempt: 0, text: '' })).toThrow(PacketFormatError);
    expect(() => encodeTxtMsgPlain({ timestamp: 1, txtType: 0, attempt: 0, text: 'a\0b' })).toThrow(/NUL/);
  });

  // fw: helpers-BaseChatMesh.cpp:465-468 tail only in composeMsgPacket (PLAIN); sendCommandData (:498)
  // and room SIGNED_PLAIN (simple_room_server-MyMesh.cpp:77) carry attempt & 3 only.
  it('extended attempt only for PLAIN', () => {
    expect(() => encodeTxtMsgPlain({ timestamp: 1, txtType: TXT_TYPE.CLI_DATA, attempt: 6, text: 'ver' })).toThrow(/PLAIN/);
    const p = fromHex('a1b2c3d4');
    expect(() =>
      encodeTxtMsgPlain({ timestamp: 1, txtType: TXT_TYPE.SIGNED_PLAIN, attempt: 4, senderPubKeyPrefix: p, text: 'x' }),
    ).toThrow(/PLAIN/);
    const b = encodeTxtMsgPlain({ timestamp: 1, txtType: TXT_TYPE.CLI_DATA, attempt: 3, text: 'ver' });
    expect(toHex(b)).toBe(`0100000007${hex('ver')}`);
    expect(decodeTxtMsgPlain(pad(b)).attempt).toBe(3);
  });

  // fw: helpers-BaseChatMesh.cpp:453-454, 494 — text_len <= MAX_TEXT_LEN (160), <= 158 when attempt > 3
  it('enforces MAX_TEXT_LEN', () => {
    const m = { timestamp: 1, txtType: TXT_TYPE.PLAIN, attempt: 0 };
    expect(encodeTxtMsgPlain({ ...m, text: 'a'.repeat(MAX_TEXT_LEN) })).toHaveLength(5 + 160);
    expect(() => encodeTxtMsgPlain({ ...m, text: 'a'.repeat(MAX_TEXT_LEN + 1) })).toThrow(/max 160/);
    expect(() => encodeTxtMsgPlain({ ...m, txtType: TXT_TYPE.CLI_DATA, text: 'a'.repeat(161) })).toThrow(/max 160/);
    expect(encodeTxtMsgPlain({ ...m, attempt: 4, text: 'a'.repeat(MAX_TEXT_LEN - 2) })).toHaveLength(5 + 158 + 2);
    expect(() => encodeTxtMsgPlain({ ...m, attempt: 4, text: 'a'.repeat(MAX_TEXT_LEN - 1) })).toThrow(/max 158/);
  });
});

describe('GRP_TXT / GRP_DATA plaintext', () => {
  // fw: helpers-BaseChatMesh.cpp:520-531 — timestamp | 0 | "<sender>: <msg>"
  it('golden GRP_TXT', () => {
    const b = encodeGrpTxtPlain({ timestamp: 0x11223344, sender: 'alice', message: 'hi: there' });
    expect(toHex(b)).toBe(`4433221100${hex('alice: hi: there')}`);
    expect(decodeGrpTxtPlain(pad(b))).toEqual({
      timestamp: 0x11223344,
      flags: 0,
      text: 'alice: hi: there',
      sender: 'alice',
      message: 'hi: there',
    });
    const noSender = decodeGrpTxtPlain(pad(encodeGrpTxtPlain({ timestamp: 1, text: 'no sender' })));
    expect(noSender.message).toBe('no sender');
    expect(noSender).not.toHaveProperty('sender');
    expect(splitGroupText('a:b')).toEqual({ message: 'a:b' });
  });

  it('truncates so prefix + message <= MAX_TEXT_LEN (fw: helpers-BaseChatMesh.cpp:527)', () => {
    const b = encodeGrpTxtPlain({ timestamp: 1, sender: 'bob', message: 'x'.repeat(300) });
    expect(b.length).toBe(5 + MAX_TEXT_LEN);
    expect(decodeGrpTxtPlain(b).message).toBe('x'.repeat(MAX_TEXT_LEN - 5));
    expect(() => decodeGrpTxtPlain(fromHex('01020304'))).toThrow(PacketFormatError);
  });

  // fw: helpers-BaseChatMesh.cpp:550-553 — data_type u16 LE | len | data
  it('golden GRP_DATA, padding trimmed by data_len', () => {
    const b = encodeGrpDataPlain({ dataType: 0xffff, data: fromHex('aabbcc') });
    expect(toHex(b)).toBe('ffff03aabbcc');
    expect(decodeGrpDataPlain(pad(b))).toEqual({ dataType: 0xffff, data: fromHex('aabbcc') });
    expect(() => decodeGrpDataPlain(fromHex('0000'))).toThrow(PacketFormatError);
    expect(() => decodeGrpDataPlain(fromHex('000005aa'))).toThrow(/exceeds/); // fw: helpers-BaseChatMesh.cpp:441
    expect(() => encodeGrpDataPlain({ dataType: 1, data: new Uint8Array(MAX_GROUP_DATA_LENGTH + 1) })).toThrow();
  });
});

describe('REQ / RESPONSE plaintext', () => {
  // fw: helpers-BaseChatMesh.cpp:695-698 — tag | type | 4 reserved | 4 random
  it('golden GET_STATUS request', () => {
    const p = { tag: 0x65000000, reqType: REQ_TYPE.GET_STATUS, data: fromHex('00000000deadbeef') };
    const b = encodeRequestPlain(p);
    expect(toHex(b)).toBe('000000650100000000deadbeef');
    expect(decodeRequestPlain(b)).toEqual(p);
    expect(() => decodeRequestPlain(fromHex('00000065'))).toThrow(PacketFormatError); // fw: helpers-BaseChatMesh.cpp:311
  });

  // fw: helpers-BaseChatMesh.cpp:816-818 — KEEP_ALIVE carries sync_since
  it('KEEP_ALIVE request', () => {
    const b = encodeRequestPlain({ tag: 1, reqType: REQ_TYPE.KEEP_ALIVE, data: fromHex('02000000') });
    expect(toHex(b)).toBe('010000000202000000');
  });

  it('RESPONSE tag + data', () => {
    const b = encodeResponsePlain({ tag: 0xaabbccdd, data: fromHex('0102') });
    expect(toHex(b)).toBe('ddccbbaa0102');
    expect(decodeResponsePlain(b)).toEqual({ tag: 0xaabbccdd, data: fromHex('0102') });
    expect(() => decodeResponsePlain(fromHex('0102'))).toThrow(PacketFormatError);
  });

  // fw: simple_repeater-MyMesh.cpp:135-144
  it('golden login OK response (13 bytes)', () => {
    const r = {
      serverTime: 0x68000000,
      keepAlive: 0,
      isAdmin: 1,
      permissions: PERM_ACL.ADMIN,
      random: fromHex('01020304'),
      firmwareVerLevel: FIRMWARE_VER_LEVEL.REPEATER,
    };
    const b = encodeLoginOkResponse(r);
    expect(toHex(b)).toBe('00000068000001030102030402');
    expect(b[4]).toBe(RESP_SERVER_LOGIN_OK);
    expect(decodeLoginResponse(pad(b))).toEqual({ type: 'OK', ...r });
    // fw: companion_radio-MyMesh.cpp:699 — legacy "OK"
    expect(decodeLoginResponse(fromHex(`01000000${hex('OK')}`))).toEqual({ type: 'LEGACY_OK', serverTime: 1 });
    expect(decodeLoginResponse(fromHex('0100000005'))).toEqual({ type: 'FAIL', serverTime: 1 });
    // short OK response: missing bytes read as 0
    expect(decodeLoginResponse(fromHex('0100000000'))).toMatchObject({ type: 'OK', firmwareVerLevel: 0 });
    expect(() => decodeLoginResponse(fromHex('01000000'))).toThrow(PacketFormatError);
    expect(() => encodeLoginOkResponse({ ...r, random: fromHex('01') })).toThrow(PacketFormatError);
  });
});

describe('PATH plaintext', () => {
  // fw: Mesh.cpp:469-478 — path_len | path | extra_type | extra
  it('golden with ACK extra and 2-byte hashes', () => {
    const p = {
      pathHashSize: 2 as const,
      path: fromHex('aabbccdd'),
      extraType: PAYLOAD_TYPE.ACK,
      extra: fromHex('11223344'),
    };
    const b = encodePathPlain(p);
    expect(toHex(b)).toBe('42aabbccdd0311223344');
    expect(decodePathPlain(b)).toEqual({ ...p, extraTypeRaw: 3 });
  });

  it('no-extra form: 0xFF + 4 random bytes decodes as extra type 0x0F (fw: Mesh.cpp:170, 476)', () => {
    const b = encodePathPlain({
      pathHashSize: 1,
      path: fromHex('01'),
      extraType: PATH_EXTRA_TYPE_NONE,
      extra: fromHex('deadbeef'),
    });
    expect(toHex(b)).toBe('0101ffdeadbeef');
    expect(decodePathPlain(pad(b))).toMatchObject({ extraType: 0x0f, extraTypeRaw: 0xff });
  });

  it('rejects bad encodings', () => {
    expect(() => decodePathPlain(fromHex('c1aa00'))).toThrow(/path_len/); // fw: Mesh.cpp:163
    expect(() => decodePathPlain(fromHex('03aabb'))).toThrow(/truncated/);
    expect(() => decodePathPlain(new Uint8Array(0))).toThrow(PacketFormatError);
    expect(() =>
      encodePathPlain({
        pathHashSize: 1,
        path: new Uint8Array(60),
        extraType: 1,
        extra: new Uint8Array(MAX_COMBINED_PATH - 64),
      }),
    ).toThrow(/too long/); // fw: Mesh.cpp:452
  });
});

describe('ANON_REQ plaintext', () => {
  // fw: helpers-BaseChatMesh.cpp:609, 616-618 — timestamp | password
  it('golden repeater login', () => {
    const b = encodeAnonReqPlain({ type: 'LOGIN', timestamp: 0x01020304, password: 'password' });
    expect(toHex(b)).toBe(`04030201${hex('password')}`);
    expect(decodeAnonReqPlain(pad(b))).toEqual({ type: 'LOGIN', timestamp: 0x01020304, password: 'password' });
    // blank password = ACL check (fw: simple_repeater-MyMesh.cpp:92)
    expect(decodeAnonReqPlain(pad(encodeAnonReqPlain({ type: 'LOGIN', timestamp: 1, password: '' })))).toEqual({
      type: 'LOGIN',
      timestamp: 1,
      password: '',
    });
  });

  it('truncates passwords to 15 bytes (fw: helpers-BaseChatMesh.cpp:612, 616)', () => {
    const b = encodeAnonReqPlain({ type: 'LOGIN', timestamp: 1, password: 'abcdefghijklmnopqrstuvwxyz' });
    expect(b.length).toBe(4 + 15);
  });

  // fw: helpers-BaseChatMesh.cpp:610-614, simple_room_server-MyMesh.cpp:329-345
  it('golden room-server login with sync_since', () => {
    const b = encodeAnonReqPlain({ type: 'LOGIN', timestamp: 1, syncSince: 0x55667788, password: 'hello' });
    expect(toHex(b)).toBe(`0100000088776655${hex('hello')}`);
    expect(decodeAnonReqPlain(pad(b), { roomServer: true })).toEqual({
      type: 'LOGIN',
      timestamp: 1,
      syncSince: 0x55667788,
      password: 'hello',
    });
    expect(() => decodeAnonReqPlain(fromHex('01000000'), { roomServer: true })).toThrow(PacketFormatError);
  });

  // fw: simple_repeater-MyMesh.cpp:584-589, 149-153 — timestamp | type | reply_path_len | reply_path
  it('typed requests (REGIONS/OWNER/BASIC)', () => {
    for (const type of ['REGIONS', 'OWNER', 'BASIC'] as const) {
      const p = { type, timestamp: 7, replyPathHashSize: 2 as const, replyPath: fromHex('a1a2b1b2') };
      const b = encodeAnonReqPlain(p);
      expect(toHex(b)).toBe(`07000000${ANON_REQ_TYPE[type].toString(16).padStart(2, '0')}42a1a2b1b2`);
      expect(decodeAnonReqPlain(pad(b))).toEqual(p);
    }
    const zeroHop = encodeAnonReqPlain({ type: 'BASIC', timestamp: 7, replyPathHashSize: 1, replyPath: new Uint8Array(0) });
    expect(toHex(zeroHop)).toBe('070000000300');
  });

  it('unknown request bytes decode as UNKNOWN', () => {
    expect(decodeAnonReqPlain(fromHex('0700000009aa'))).toEqual({ type: 'UNKNOWN', timestamp: 7, data: fromHex('09aa') });
    expect(decodeAnonReqPlain(fromHex('07000000030300'))).toMatchObject({ type: 'UNKNOWN' }); // path longer than data
    expect(decodeAnonReqPlain(fromHex('0700000003c1'))).toMatchObject({ type: 'UNKNOWN' }); // bad path_len
    expect(encodeAnonReqPlain({ type: 'UNKNOWN', timestamp: 7, data: fromHex('09aa') })).toEqual(fromHex('0700000009aa'));
    expect(decodeAnonReqPlain(fromHex('07000000'))).toEqual({ type: 'LOGIN', timestamp: 7, password: '' });
    expect(() => decodeAnonReqPlain(fromHex('070000'))).toThrow(PacketFormatError);
  });
});

describe('text helpers', () => {
  it('cString stops at NUL; stripTrailingZeros trims padding', () => {
    expect(cString(fromHex('41420043'))).toBe('AB');
    expect(cString(fromHex('4142'))).toBe('AB');
    expect(toHex(stripTrailingZeros(fromHex('01000200000000')))).toBe('010002');
  });
});
