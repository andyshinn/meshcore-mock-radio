/**
 * remote.ts codecs: golden vectors hand-derived from firmware companion-v1.18.0
 * (docs/firmware/companion_radio-MyMesh.cpp unless noted), round trips, malformed-input error codes,
 * and @andyshinn/meshcore-ts oracle checks (devDependency only).
 */
import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { pathByteLength, rssiToWire, snrToWire } from '../../src/codec/common.js';
import { CodecError } from '../../src/codec/errors.js';
import {
  type BinaryResponseFrame,
  binaryResponseCodec,
  type ChannelDataRecvFrame,
  type ControlDataFrame,
  channelDataRecvCodec,
  controlDataCodec,
  type LoginFailFrame,
  type LoginSuccessFrame,
  type LogoutCommand,
  type LogRxDataFrame,
  loginFailCodec,
  loginSuccessCodec,
  logoutCodec,
  logRxDataCodec,
  type PathDiscoveryResponseFrame,
  pathDiscoveryResponseCodec,
  rawPacketParses,
  remoteCommandCodecs,
  remoteFrameCodecs,
  type SendAnonReqCommand,
  type SendBinaryReqCommand,
  type SendChannelDataCommand,
  type SendControlDataCommand,
  type SendLoginCommand,
  type SendPathDiscoveryReqCommand,
  type SendRawPacketCommand,
  type SendStatusReqCommand,
  type SendTelemetryReqCommand,
  type SendTracePathCommand,
  type StatusResponseFrame,
  sendAnonReqCodec,
  sendBinaryReqCodec,
  sendChannelDataCodec,
  sendControlDataCodec,
  sendLoginCodec,
  sendPathDiscoveryReqCodec,
  sendRawPacketCodec,
  sendStatusReqCodec,
  sendTelemetryReqCodec,
  sendTracePathCodec,
  statusResponseCodec,
  type TelemetryResponseFrame,
  type TraceDataFrame,
  telemetryResponseCodec,
  traceDataCodec,
} from '../../src/codec/remote.js';
import { type CodecContext, type CommandCodec, DEFAULT_CODEC_CONTEXT, type FrameCodec } from '../../src/codec/types.js';
import { CMD, ERR_CODE, PUSH, RESP } from '../../src/constants/companion.js';
import { isValidPathLen } from '../../src/packet/path.js';
import { ByteReader, ByteWriter, fromHex, toHex } from '../../src/util/bytes.js';

const ctx: CodecContext = DEFAULT_CODEC_CONTEXT;

type Codec<T extends { type: string }> = CommandCodec<T> | FrameCodec<T>;

/** Full frame: code byte (dispatcher's job) + body from the codec. */
function enc<T extends { type: string }>(codec: Codec<T>, value: T, c: CodecContext = ctx): Uint8Array {
  const w = new ByteWriter();
  w.u8(codec.code);
  codec.encode(value, w, c);
  return w.finish();
}

function dec<T extends { type: string }>(codec: Codec<T>, frame: Uint8Array, c: CodecContext = ctx): T {
  const r = new ByteReader(frame);
  expect(r.u8()).toBe(codec.code);
  return codec.decode(r, c);
}

function decErr<T extends { type: string }>(codec: Codec<T>, frame: Uint8Array): CodecError {
  try {
    dec(codec, frame);
  } catch (e) {
    expect(e).toBeInstanceOf(CodecError);
    return e as CodecError;
  }
  throw new Error('expected decode to throw');
}

function encErr<T extends { type: string }>(codec: Codec<T>, value: T, c: CodecContext = ctx): CodecError {
  try {
    enc(codec, value, c);
  } catch (e) {
    expect(e).toBeInstanceOf(CodecError);
    return e as CodecError;
  }
  throw new Error('expected encode to throw');
}

const PK = Uint8Array.from({ length: 32 }, (_, i) => i);
const PK_HEX = toHex(PK);
const PREFIX = PK.slice(0, 6);
const PREFIX_HEX = toHex(PREFIX);
const buf = (b: Uint8Array): Buffer => Buffer.from(b);
const frameOf = (hex: string): Uint8Array => fromHex(hex);

// ===========================================================================
// Commands
// ===========================================================================

describe('SEND_LOGIN (26)', () => {
  // fw: companion_radio-MyMesh.cpp:1577-1581 — [26][pub_key 32][password, NUL-terminated at len]
  const cmd: SendLoginCommand = { type: 'SEND_LOGIN', publicKey: PK, password: 'hunter2' };
  const golden = `1a${PK_HEX}${toHex(new TextEncoder().encode('hunter2'))}`;

  it('golden + round trip', () => {
    expect(toHex(enc(sendLoginCodec, cmd))).toBe(golden);
    expect(dec(sendLoginCodec, frameOf(golden))).toEqual(cmd);
  });

  it('oracle: meshcore-ts buildSendLogin', () => {
    expect(toHex(enc(sendLoginCodec, cmd))).toBe(toHex(Protocol.buildSendLogin(PK_HEX, 'hunter2')));
    expect(toHex(enc(sendLoginCodec, { ...cmd, password: '' }))).toBe(toHex(Protocol.buildSendLogin(PK_HEX, '')));
  });

  it('empty password (len == 33) is accepted; password stops at first NUL (fw: L1581 C string)', () => {
    expect(dec(sendLoginCodec, frameOf(`1a${PK_HEX}`))).toEqual({ ...cmd, password: '' });
    expect(dec(sendLoginCodec, frameOf(`1a${PK_HEX}617a00ffff`)).password).toBe('az');
  });

  it('raw C-string bytes kept as passwordBytes when they are not valid UTF-8 (fw: helpers-BaseChatMesh.cpp:611-617 memcpy)', () => {
    expect(dec(sendLoginCodec, frameOf(`1a${PK_HEX}61ff6200ee`))).toEqual({
      ...cmd,
      password: 'a\ufffdb',
      passwordBytes: fromHex('61ff62'), // cut at the NUL (fw: companion_radio-MyMesh.cpp:1581)
    });
    // a leading UTF-8 BOM is dropped by TextDecoder, so it is kept raw too
    expect(dec(sendLoginCodec, frameOf(`1a${PK_HEX}efbbbf78`)).passwordBytes).toEqual(fromHex('efbbbf78'));
    // encode writes the raw bytes in place of `password`
    expect(toHex(enc(sendLoginCodec, { ...cmd, passwordBytes: fromHex('61ff62') }))).toBe(`1a${PK_HEX}61ff62`);
  });

  it('len < 33 → UNSUPPORTED_CMD (fw: L1577 guard, L2059-2060)', () => {
    expect(decErr(sendLoginCodec, frameOf(`1a${PK_HEX.slice(0, 62)}`)).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(decErr(sendLoginCodec, frameOf('1a')).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });

  it('encode rejects a wrong-size publicKey', () => {
    expect(encErr(sendLoginCodec, { ...cmd, publicKey: PK.slice(0, 31) }).errCode).toBeUndefined();
  });
});

describe('SEND_STATUS_REQ (27)', () => {
  // fw: companion_radio-MyMesh.cpp:1630-1631 — [27][pub_key 32]
  const cmd: SendStatusReqCommand = { type: 'SEND_STATUS_REQ', publicKey: PK };

  it('golden + round trip + oracle', () => {
    const bytes = enc(sendStatusReqCodec, cmd);
    expect(toHex(bytes)).toBe(`1b${PK_HEX}`);
    expect(toHex(bytes)).toBe(toHex(Protocol.buildSendStatusReq(PK_HEX)));
    expect(dec(sendStatusReqCodec, bytes)).toEqual(cmd);
  });

  it('trailing bytes ignored; len < 33 → UNSUPPORTED_CMD (fw: L1630)', () => {
    expect(dec(sendStatusReqCodec, frameOf(`1b${PK_HEX}ff`))).toEqual(cmd);
    expect(decErr(sendStatusReqCodec, frameOf(`1b${PK_HEX.slice(2)}`)).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe('LOGOUT (29)', () => {
  // fw: companion_radio-MyMesh.cpp:1748-1749 — [29][pub_key 32]
  const cmd: LogoutCommand = { type: 'LOGOUT', publicKey: PK };

  it('golden + round trip + oracle', () => {
    const bytes = enc(logoutCodec, cmd);
    expect(toHex(bytes)).toBe(`1d${PK_HEX}`);
    expect(toHex(bytes)).toBe(toHex(Protocol.buildLogout(PK_HEX)));
    expect(dec(logoutCodec, bytes)).toEqual(cmd);
  });

  it('len < 33 → UNSUPPORTED_CMD (fw: L1748)', () => {
    expect(decErr(logoutCodec, frameOf('1d0001')).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe('SEND_TRACE_PATH (36)', () => {
  // fw: companion_radio-MyMesh.cpp:1813-1825 — [36][tag u32 @1][auth u32 @5][flags @9][path @10..len)
  const cmd: SendTracePathCommand = {
    type: 'SEND_TRACE_PATH',
    tag: 0x11223344,
    authCode: 0xaabbccdd,
    flags: 0,
    path: fromHex('a1b2'),
  };
  const golden = '24 44332211 ddccbbaa 00 a1b2';

  it('golden + round trip', () => {
    expect(toHex(enc(sendTracePathCodec, cmd))).toBe(golden.replace(/ /g, ''));
    expect(dec(sendTracePathCodec, frameOf(golden))).toEqual(cmd);
  });

  it('oracle: meshcore-ts buildSendTracePath', () => {
    const o = Protocol.buildSendTracePath({ tag: cmd.tag, authCode: cmd.authCode, path: buf(cmd.path) });
    expect(toHex(enc(sendTracePathCodec, cmd))).toBe(toHex(o));
    const two: SendTracePathCommand = { ...cmd, flags: 1, path: fromHex('a1a2b1b2') };
    const o2 = Protocol.buildSendTracePath({ tag: two.tag, authCode: two.authCode, flags: 1, path: buf(two.path) });
    expect(toHex(enc(sendTracePathCodec, two))).toBe(toHex(o2));
  });

  it('len <= 10 or len - 10 >= MAX_PACKET_PAYLOAD - 5 → UNSUPPORTED_CMD (fw: L1813)', () => {
    expect(decErr(sendTracePathCodec, frameOf('24 44332211 ddccbbaa 00')).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(decErr(sendTracePathCodec, frameOf('24 4433')).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
    const big = new Uint8Array(10 + 179);
    big[0] = CMD.SEND_TRACE_PATH;
    expect(decErr(sendTracePathCodec, big).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });

  it('path not a multiple of hash size, or > MAX_PATH_SIZE hops → ILLEGAL_ARG (fw: L1817-1818)', () => {
    // flags 1 → 2-byte hashes; 3 path bytes is not a multiple
    expect(decErr(sendTracePathCodec, frameOf('24 44332211 ddccbbaa 01 a1a2a3')).errCode).toBe(ERR_CODE.ILLEGAL_ARG);
    const mk = (flags: number, n: number): Uint8Array => {
      const f = new Uint8Array(10 + n);
      f[0] = CMD.SEND_TRACE_PATH;
      f[9] = flags;
      return f;
    };
    expect(dec(sendTracePathCodec, mk(0, 64)).path.length).toBe(64); // 64 hops OK
    expect(decErr(sendTracePathCodec, mk(0, 65)).errCode).toBe(ERR_CODE.ILLEGAL_ARG); // 65 >> 0 > 64
    expect(dec(sendTracePathCodec, mk(1, 128)).path.length).toBe(128); // 128 >> 1 == 64
    expect(decErr(sendTracePathCodec, mk(1, 130)).errCode).toBe(ERR_CODE.ILLEGAL_ARG); // 130 >> 1 > 64
  });
});

describe('SEND_TELEMETRY_REQ (39)', () => {
  // fw: companion_radio-MyMesh.cpp:1680-1681 — remote: [39][reserved 3][pub_key 32] (len >= 36)
  // fw: companion_radio-MyMesh.cpp:1700 — self: len == 4
  const remote: SendTelemetryReqCommand = { type: 'SEND_TELEMETRY_REQ', publicKey: PK };
  const self: SendTelemetryReqCommand = { type: 'SEND_TELEMETRY_REQ' };

  it('golden + round trip + oracle (remote)', () => {
    const bytes = enc(sendTelemetryReqCodec, remote);
    expect(toHex(bytes)).toBe(`27000000${PK_HEX}`);
    expect(toHex(bytes)).toBe(toHex(Protocol.buildSendTelemetryReq(PK_HEX)));
    expect(dec(sendTelemetryReqCodec, bytes)).toEqual(remote);
  });

  it('golden + round trip + oracle (self)', () => {
    const bytes = enc(sendTelemetryReqCodec, self);
    expect(toHex(bytes)).toBe('27000000');
    expect(toHex(bytes)).toBe(toHex(Protocol.buildSendSelfTelemetryReq()));
    expect(dec(sendTelemetryReqCodec, bytes)).toEqual(self);
  });

  it('reserved bytes are ignored (fw: L1681 reads pub_key at [4])', () => {
    expect(dec(sendTelemetryReqCodec, frameOf(`27ffeedd${PK_HEX}`))).toEqual(remote);
    expect(dec(sendTelemetryReqCodec, frameOf('27ffeedd'))).toEqual(self);
  });

  it('lengths other than 4 or >= 36 → UNSUPPORTED_CMD (fw: L1680, L1700, L2059-2060)', () => {
    for (const len of [1, 2, 3, 5, 20, 35]) {
      const f = new Uint8Array(len);
      f[0] = CMD.SEND_TELEMETRY_REQ;
      expect(decErr(sendTelemetryReqCodec, f).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
    }
  });
});

describe('SEND_BINARY_REQ (50)', () => {
  // fw: companion_radio-MyMesh.cpp:1720-1726 — [50][pub_key 32][req_data len-33]
  const cmd: SendBinaryReqCommand = { type: 'SEND_BINARY_REQ', publicKey: PK, data: fromHex('0601020304') };

  it('golden + round trip + oracle', () => {
    const bytes = enc(sendBinaryReqCodec, cmd);
    expect(toHex(bytes)).toBe(`32${PK_HEX}0601020304`);
    expect(toHex(bytes)).toBe(toHex(Protocol.buildSendBinaryReq(PK_HEX, buf(cmd.data))));
    expect(dec(sendBinaryReqCodec, bytes)).toEqual(cmd);
  });

  it('len < 34 (no request byte) → UNSUPPORTED_CMD (fw: L1720)', () => {
    expect(decErr(sendBinaryReqCodec, frameOf(`32${PK_HEX}`)).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe('SEND_PATH_DISCOVERY_REQ (52)', () => {
  // fw: companion_radio-MyMesh.cpp:1651-1652 — [52][0][pub_key 32]
  const cmd: SendPathDiscoveryReqCommand = { type: 'SEND_PATH_DISCOVERY_REQ', publicKey: PK };

  it('golden + round trip', () => {
    expect(toHex(enc(sendPathDiscoveryReqCodec, cmd))).toBe(`3400${PK_HEX}`);
    expect(dec(sendPathDiscoveryReqCodec, frameOf(`3400${PK_HEX}`))).toEqual(cmd);
  });

  it('byte 1 != 0 or len < 34 → UNSUPPORTED_CMD (fw: L1651)', () => {
    expect(decErr(sendPathDiscoveryReqCodec, frameOf(`3401${PK_HEX}`)).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(decErr(sendPathDiscoveryReqCodec, frameOf(`34${PK_HEX}`)).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(decErr(sendPathDiscoveryReqCodec, frameOf('34')).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe('SEND_CONTROL_DATA (55)', () => {
  // fw: companion_radio-MyMesh.cpp:2015-2016 — [55][payload len-1], payload[0] & 0x80
  const cmd: SendControlDataCommand = { type: 'SEND_CONTROL_DATA', payload: fromHex('8001020304') };

  it('golden + round trip', () => {
    expect(toHex(enc(sendControlDataCodec, cmd))).toBe('378001020304');
    expect(dec(sendControlDataCodec, frameOf('378001020304'))).toEqual(cmd);
    expect(dec(sendControlDataCodec, frameOf('37ff'))).toEqual({ type: 'SEND_CONTROL_DATA', payload: fromHex('ff') });
  });

  it('len < 2 or missing 0x80 bit → UNSUPPORTED_CMD (fw: L2015)', () => {
    expect(decErr(sendControlDataCodec, frameOf('37')).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
    expect(decErr(sendControlDataCodec, frameOf('377f01')).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe('SEND_ANON_REQ (57)', () => {
  // fw: companion_radio-MyMesh.cpp:1599-1615 — [57][pub_key 32][data len-33], len > 33
  const cmd: SendAnonReqCommand = { type: 'SEND_ANON_REQ', publicKey: PK, data: fromHex('03') };

  it('golden + round trip + oracle', () => {
    const bytes = enc(sendAnonReqCodec, cmd);
    expect(toHex(bytes)).toBe(`39${PK_HEX}03`);
    expect(toHex(bytes)).toBe(toHex(Protocol.buildSendAnonReq(PK_HEX, buf(cmd.data))));
    expect(dec(sendAnonReqCodec, bytes)).toEqual(cmd);
  });

  it('len <= 33 → UNSUPPORTED_CMD (fw: L1599)', () => {
    expect(decErr(sendAnonReqCodec, frameOf(`39${PK_HEX}`)).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });
});

describe('SEND_CHANNEL_DATA (62)', () => {
  // fw: companion_radio-MyMesh.cpp:1198-1223 — [62][channel_idx][path_len][path?][data_type u16 LE][payload]
  it('golden (flood, path_len 0xFF) + round trip', () => {
    const cmd: SendChannelDataCommand = {
      type: 'SEND_CHANNEL_DATA',
      channelIdx: 1,
      pathLen: 0xff,
      path: new Uint8Array(0),
      dataType: 0x1234,
      payload: fromHex('dead'),
    };
    expect(toHex(enc(sendChannelDataCodec, cmd))).toBe('3e01ff3412dead');
    expect(dec(sendChannelDataCodec, frameOf('3e01ff3412dead'))).toEqual(cmd);
  });

  it('golden (direct path, 2 hops × 2-byte hashes: path_len 0x42) + round trip', () => {
    // fw: Packet.cpp:20-23 — writePath copies (0x42 & 63) * ((0x42 >> 6) + 1) = 4 bytes
    const cmd: SendChannelDataCommand = {
      type: 'SEND_CHANNEL_DATA',
      channelIdx: 2,
      pathLen: 0x42,
      path: fromHex('a1a2b1b2'),
      dataType: 0xffff,
      payload: fromHex('00'),
    };
    expect(toHex(enc(sendChannelDataCodec, cmd))).toBe('3e0242a1a2b1b2ffff00');
    expect(dec(sendChannelDataCodec, frameOf('3e0242a1a2b1b2ffff00'))).toEqual(cmd);
  });

  it('len < 4 → ILLEGAL_ARG (fw: L1199-1201)', () => {
    expect(decErr(sendChannelDataCodec, frameOf('3e01ff')).errCode).toBe(ERR_CODE.ILLEGAL_ARG);
    expect(decErr(sendChannelDataCodec, frameOf('3e')).errCode).toBe(ERR_CODE.ILLEGAL_ARG);
  });

  it('invalid path_len → ILLEGAL_ARG (fw: L1208-1211, Packet.cpp:13-18)', () => {
    expect(decErr(sendChannelDataCodec, frameOf('3e01c1aaaaaaaa0100')).errCode).toBe(ERR_CODE.ILLEGAL_ARG); // hash size 4
    expect(decErr(sendChannelDataCodec, frameOf('3e017f0100')).errCode).toBe(ERR_CODE.ILLEGAL_ARG); // 63×2 > 64
  });

  it('short frames: missing fixed fields are zero-filled, payload empty (fw: L1220-1223, no guard)', () => {
    expect(dec(sendChannelDataCodec, frameOf('3e00ff34'))).toEqual({
      type: 'SEND_CHANNEL_DATA',
      channelIdx: 0,
      pathLen: 0xff,
      path: new Uint8Array(0),
      dataType: 0x0034,
      payload: new Uint8Array(0),
    });
    expect(dec(sendChannelDataCodec, frameOf('3e0002aa'))).toEqual({
      type: 'SEND_CHANNEL_DATA',
      channelIdx: 0,
      pathLen: 2,
      path: fromHex('aa00'),
      dataType: 0,
      payload: new Uint8Array(0),
    });
  });

  it('encode rejects path bytes that disagree with path_len', () => {
    const bad: SendChannelDataCommand = {
      type: 'SEND_CHANNEL_DATA',
      channelIdx: 0,
      pathLen: 0x02,
      path: fromHex('aa'),
      dataType: 1,
      payload: new Uint8Array(0),
    };
    expect(encErr(sendChannelDataCodec, bad).errCode).toBeUndefined();
    expect(encErr(sendChannelDataCodec, { ...bad, pathLen: 0xff }).errCode).toBeUndefined();
  });
});

describe('SEND_RAW_PACKET (65)', () => {
  // fw: companion_radio-MyMesh.cpp:2045-2054 — [65][priority][raw packet len-2], tryParsePacket
  // Packet: header 0x11 = FLOOD (1) | ADVERT (4) << 2, path_len 0, payload aabb (fw: Packet.h:8-24)
  const cmd: SendRawPacketCommand = { type: 'SEND_RAW_PACKET', priority: 1, packet: fromHex('1100aabb') };

  it('golden + round trip', () => {
    expect(toHex(enc(sendRawPacketCodec, cmd))).toBe('41011100aabb');
    expect(dec(sendRawPacketCodec, frameOf('41011100aabb'))).toEqual(cmd);
  });

  it('len < 4 → UNSUPPORTED_CMD (fw: L2045)', () => {
    expect(decErr(sendRawPacketCodec, frameOf('410111')).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });

  it('tryParsePacket failures → ILLEGAL_ARG (fw: L2049-2054, Dispatcher.cpp:149-188)', () => {
    const illegal = (hex: string) => expect(decErr(sendRawPacketCodec, frameOf(hex)).errCode).toBe(ERR_CODE.ILLEGAL_ARG);
    illegal('41015100aa'); // payload version 1 > V1 (Dispatcher.cpp:153)
    illegal('410111c0aa'); // path mode 3 (Dispatcher.cpp:166)
    illegal('41011102aa'); // path needs 2 bytes, 1 present (Dispatcher.cpp:173)
    illegal('41011000'); // TRANSPORT_FLOOD with no room for transport codes + path_len (Dispatcher.cpp:158-173)
  });

  it('empty payload and transport codes parse (fw: Dispatcher.cpp:158-185)', () => {
    expect(dec(sendRawPacketCodec, frameOf('41001100')).packet).toEqual(fromHex('1100'));
    expect(dec(sendRawPacketCodec, frameOf('410210010203040102aabbcc')).packet).toEqual(fromHex('10010203040102aabbcc'));
  });

  it('rawPacketParses: payload > MAX_PACKET_PAYLOAD fails (fw: Dispatcher.cpp:180)', () => {
    const p = new Uint8Array(2 + 185);
    p[0] = 0x11;
    expect(rawPacketParses(p)).toBe(false);
    expect(rawPacketParses(p.subarray(0, 2 + 184))).toBe(true);
    expect(rawPacketParses(new Uint8Array(0))).toBe(false);
  });
});

// ===========================================================================
// Responses / pushes
// ===========================================================================

describe('CHANNEL_DATA_RECV (27)', () => {
  // fw: companion_radio-MyMesh.cpp:609-626 — [27][snr4][0][0][channel_idx][path_len][data_type LE][data_len][data]
  const f: ChannelDataRecvFrame = {
    type: 'CHANNEL_DATA_RECV',
    snr: 7.25, // 29 = 0x1d
    channelIdx: 2,
    pathLen: 0x01,
    dataType: 0xbeef,
    data: fromHex('010203'),
  };
  const golden = '1b 1d 00 00 02 01 efbe 03 010203'.replace(/ /g, '');

  it('golden + round trip', () => {
    expect(toHex(enc(channelDataRecvCodec, f))).toBe(golden);
    expect(dec(channelDataRecvCodec, frameOf(golden))).toEqual(f);
  });

  it('negative SNR is int8 snr×4 (fw: L611)', () => {
    const b = enc(channelDataRecvCodec, { ...f, snr: -3.5 });
    expect(b[1]).toBe(0xf2); // -14
    expect(dec(channelDataRecvCodec, b).snr).toBe(-3.5);
  });

  it('oracle: parseCompanionFrame sees code 27 and the same body', () => {
    const p = Protocol.parseCompanionFrame(buf(frameOf(golden)));
    expect(p?.kind).toBe('companion');
    if (p?.kind === 'companion') {
      expect(p.code).toBe(RESP.CHANNEL_DATA_RECV);
      expect(p.payloadHex).toBe(golden.slice(2));
    }
  });

  it('encode: data > MAX_CHANNEL_DATA_LENGTH (167) is dropped by firmware → CodecError (fw: L106, L603-607)', () => {
    expect(() => enc(channelDataRecvCodec, { ...f, data: new Uint8Array(167) })).not.toThrow();
    expect(encErr(channelDataRecvCodec, { ...f, data: new Uint8Array(168) }).errCode).toBeUndefined();
  });

  it('decode: truncated data → CodecError', () => {
    expect(decErr(channelDataRecvCodec, frameOf('1b1d00000201efbe050102')).errCode).toBeUndefined();
  });
});

describe('LOGIN_SUCCESS (0x85)', () => {
  // legacy fw: companion_radio-MyMesh.cpp:699-703 — [0x85][0][pub_key prefix 6]
  // new    fw: companion_radio-MyMesh.cpp:709-716 — [0x85][perms][prefix 6][tag u32][acl perms][fw ver level]
  const legacy: LoginSuccessFrame = { type: 'LOGIN_SUCCESS', permissions: 0, pubKeyPrefix: PREFIX };
  const modern: LoginSuccessFrame = {
    type: 'LOGIN_SUCCESS',
    permissions: 1,
    pubKeyPrefix: PREFIX,
    serverTimestamp: 0x65000000,
    aclPermissions: 3,
    fwVerLevel: 2,
  };

  it('golden + round trip (legacy, 7-byte body)', () => {
    expect(toHex(enc(loginSuccessCodec, legacy))).toBe(`8500${PREFIX_HEX}`);
    expect(dec(loginSuccessCodec, frameOf(`8500${PREFIX_HEX}`))).toEqual(legacy);
  });

  it('golden + round trip (new, 13-byte body)', () => {
    const golden = `8501${PREFIX_HEX}000000650302`;
    expect(toHex(enc(loginSuccessCodec, modern))).toBe(golden);
    expect(dec(loginSuccessCodec, frameOf(golden))).toEqual(modern);
  });

  it('oracle: parseLoginSuccess', () => {
    expect(Protocol.parseLoginSuccess(buf(enc(loginSuccessCodec, legacy)))).toMatchObject({
      permissions: 0,
      pubKeyPrefixHex: PREFIX_HEX,
      serverTagHex: null,
      aclPermissions: null,
      firmwareVerLevel: null,
    });
    expect(Protocol.parseLoginSuccess(buf(enc(loginSuccessCodec, modern)))).toMatchObject({
      permissions: 1,
      pubKeyPrefixHex: PREFIX_HEX,
      serverTagHex: '00000065', // LE bytes of 0x65000000
      aclPermissions: 3,
      firmwareVerLevel: 2,
      isAdmin: true,
    });
  });

  it('encode rejects new-form fields without serverTimestamp; decode rejects < 7-byte body', () => {
    expect(encErr(loginSuccessCodec, { ...legacy, aclPermissions: 1 }).errCode).toBeUndefined();
    expect(decErr(loginSuccessCodec, frameOf('8500010203')).errCode).toBeUndefined();
  });
});

describe('LOGIN_FAIL (0x86)', () => {
  // fw: companion_radio-MyMesh.cpp:718-721 — [0x86][0][prefix 6]
  const f: LoginFailFrame = { type: 'LOGIN_FAIL', pubKeyPrefix: PREFIX };

  it('golden + round trip + oracle', () => {
    const b = enc(loginFailCodec, f);
    expect(toHex(b)).toBe(`8600${PREFIX_HEX}`);
    expect(dec(loginFailCodec, b)).toEqual(f);
    expect(Protocol.parseLoginFail(buf(b))).toEqual({ pubKeyPrefixHex: PREFIX_HEX });
  });
});

describe('STATUS_RESPONSE (0x87)', () => {
  // fw: companion_radio-MyMesh.cpp:732-737 — [0x87][0][prefix 6][status bytes]
  const f: StatusResponseFrame = { type: 'STATUS_RESPONSE', pubKeyPrefix: PREFIX, status: fromHex('a40f00000102') };

  it('golden + round trip + oracle', () => {
    const b = enc(statusResponseCodec, f);
    expect(toHex(b)).toBe(`8700${PREFIX_HEX}a40f00000102`);
    expect(dec(statusResponseCodec, b)).toEqual(f);
    expect(Protocol.parseStatusResponse(buf(b))).toMatchObject({
      senderPubKeyPrefixHex: PREFIX_HEX,
      payloadHex: 'a40f00000102',
    });
  });
});

describe('LOG_RX_DATA (0x88)', () => {
  // fw: companion_radio-MyMesh.cpp:291-299 — [0x88][(int8)(snr*4)][(int8)rssi][raw]
  const f: LogRxDataFrame = { type: 'LOG_RX_DATA', snr: -2.75, rssi: -97, raw: fromHex('1100aabb') };

  it('golden + round trip', () => {
    expect(toHex(enc(logRxDataCodec, f))).toBe('88f59f1100aabb'); // -11 = 0xf5, -97 = 0x9f
    expect(dec(logRxDataCodec, frameOf('88f59f1100aabb'))).toEqual(f);
  });

  it('oracle: parseCompanionFrame → mesh/log_rx', () => {
    expect(Protocol.parseCompanionFrame(buf(enc(logRxDataCodec, f)))).toMatchObject({
      kind: 'mesh',
      source: 'log_rx',
      snr: -2.75,
      rssi: -97,
      meshHex: '1100aabb',
    });
  });

  it('encode: len + 3 > MAX_FRAME_SIZE is not sent → CodecError (fw: L292)', () => {
    expect(enc(logRxDataCodec, { ...f, raw: new Uint8Array(173) }).length).toBe(176);
    expect(encErr(logRxDataCodec, { ...f, raw: new Uint8Array(174) }).errCode).toBeUndefined();
  });
});

describe('TRACE_DATA (0x89)', () => {
  // fw: companion_radio-MyMesh.cpp:862-876 —
  // [0x89][0][path_len][flags][tag u32][auth u32][hashes path_len][snrs path_len>>sz][final snr]
  const f: TraceDataFrame = {
    type: 'TRACE_DATA',
    flags: 0,
    tag: 0x01020304,
    authCode: 0x0a0b0c0d,
    pathHashes: fromHex('aabb'),
    pathSnrs: [5.5, -1.25],
    finalSnr: 10,
  };
  const golden = '89 00 02 00 04030201 0d0c0b0a aabb 16 fb 28'.replace(/ /g, '');

  it('golden + round trip', () => {
    expect(toHex(enc(traceDataCodec, f))).toBe(golden);
    expect(dec(traceDataCodec, frameOf(golden))).toEqual(f);
  });

  it('2-byte hashes (flags & 3 == 1): one SNR per 2 hash bytes (fw: L857, L874)', () => {
    const two: TraceDataFrame = { ...f, flags: 1, pathHashes: fromHex('a1a2b1b2'), pathSnrs: [1, 2] };
    const b = enc(traceDataCodec, two);
    expect(toHex(b)).toBe('8900040104030201' + '0d0c0b0a' + 'a1a2b1b2' + '0408' + '28');
    expect(dec(traceDataCodec, b)).toEqual(two);
    expect(Protocol.parseTraceData(buf(b))).toMatchObject({
      flags: 1,
      pathHashSize: 2,
      hops: [
        { hashHex: 'a1a2', snrDb: 1 },
        { hashHex: 'b1b2', snrDb: 2 },
      ],
      finalSnrDb: 10,
    });
  });

  it('oracle: parseTraceData', () => {
    expect(Protocol.parseTraceData(buf(frameOf(golden)))).toEqual({
      tagHex: '04030201',
      authHex: '0d0c0b0a',
      flags: 0,
      pathHashSize: 1,
      hops: [
        { hashHex: 'aa', snrDb: 5.5 },
        { hashHex: 'bb', snrDb: -1.25 },
      ],
      finalSnrDb: 10,
    });
  });

  it('encode: SNR count must match; oversize frame dropped (fw: L858-861)', () => {
    expect(encErr(traceDataCodec, { ...f, pathSnrs: [1] }).errCode).toBeUndefined();
    // 12 + 82 + 82 + 1 = 177 == sizeof(out_frame): sent; 83 → 179: dropped
    const at = (n: number): TraceDataFrame => ({
      ...f,
      pathHashes: new Uint8Array(n),
      pathSnrs: Array.from({ length: n }, () => 0),
    });
    expect(enc(traceDataCodec, at(82)).length).toBe(177);
    expect(encErr(traceDataCodec, at(83)).errCode).toBeUndefined();
  });

  it('decode: truncated → CodecError', () => {
    expect(decErr(traceDataCodec, frameOf(golden.slice(0, -2))).errCode).toBeUndefined();
  });
});

describe('TELEMETRY_RESPONSE (0x8B)', () => {
  // fw: companion_radio-MyMesh.cpp:743-748 (and self request L1712-1718) — [0x8B][0][prefix 6][lpp]
  // LPP: channel 1, type 0x74 (voltage, 0.01 V, BE) 0x01a4 = 4.20 V
  const f: TelemetryResponseFrame = { type: 'TELEMETRY_RESPONSE', pubKeyPrefix: PREFIX, lpp: fromHex('017401a4') };

  it('golden + round trip + oracle', () => {
    const b = enc(telemetryResponseCodec, f);
    expect(toHex(b)).toBe(`8b00${PREFIX_HEX}017401a4`);
    expect(dec(telemetryResponseCodec, b)).toEqual(f);
    expect(Protocol.parseTelemetryResponse(buf(b))).toMatchObject({
      senderPubKeyPrefixHex: PREFIX_HEX,
      payloadHex: '017401a4',
    });
  });
});

describe('BINARY_RESPONSE (0x8C)', () => {
  // fw: companion_radio-MyMesh.cpp:754-759 — [0x8C][0][tag u32][data]
  const f: BinaryResponseFrame = { type: 'BINARY_RESPONSE', tag: 0x12345678, data: fromHex('0102') };

  it('golden + round trip + oracle', () => {
    const b = enc(binaryResponseCodec, f);
    expect(toHex(b)).toBe('8c00785634120102');
    expect(dec(binaryResponseCodec, b)).toEqual(f);
    expect(Protocol.parseBinaryResponse(buf(b))).toMatchObject({ tagHex: '78563412', payloadHex: '0102' });
  });

  it('unmatched form (fw: L770-773 copies the whole response incl. tag) decodes identically', () => {
    // response data = tag(LE) || 0102 → [0x8C][0][data]
    expect(dec(binaryResponseCodec, frameOf('8c00785634120102'))).toEqual(f);
  });
});

describe('PATH_DISCOVERY_RESPONSE (0x8D)', () => {
  // fw: companion_radio-MyMesh.cpp:791-798 — [0x8D][0][prefix 6][out_path_len][out_path][in_path_len][in_path]
  const f: PathDiscoveryResponseFrame = {
    type: 'PATH_DISCOVERY_RESPONSE',
    pubKeyPrefix: PREFIX,
    outPathLen: 0x02,
    outPath: fromHex('1122'),
    inPathLen: 0x41, // 1 hop, 2-byte hash (fw: Packet.h:79-81)
    inPath: fromHex('3344'),
  };
  const golden = `8d00${PREFIX_HEX}021122413344`;

  it('golden + round trip', () => {
    expect(toHex(enc(pathDiscoveryResponseCodec, f))).toBe(golden);
    expect(dec(pathDiscoveryResponseCodec, frameOf(golden))).toEqual(f);
  });

  it('zero-hop paths', () => {
    const z: PathDiscoveryResponseFrame = {
      ...f,
      outPathLen: 0,
      outPath: new Uint8Array(0),
      inPathLen: 0,
      inPath: new Uint8Array(0),
    };
    expect(toHex(enc(pathDiscoveryResponseCodec, z))).toBe(`8d00${PREFIX_HEX}0000`);
    expect(dec(pathDiscoveryResponseCodec, enc(pathDiscoveryResponseCodec, z))).toEqual(z);
  });

  it('invalid path_len: firmware sends nothing (fw: L787-788) → CodecError both ways', () => {
    expect(encErr(pathDiscoveryResponseCodec, { ...f, inPathLen: 0xc1 }).errCode).toBeUndefined();
    expect(encErr(pathDiscoveryResponseCodec, { ...f, outPath: fromHex('11') }).errCode).toBeUndefined();
    expect(decErr(pathDiscoveryResponseCodec, frameOf(`8d00${PREFIX_HEX}c1`)).errCode).toBeUndefined();
  });
});

describe('CONTROL_DATA (0x8E)', () => {
  // fw: companion_radio-MyMesh.cpp:815-821 — [0x8E][snr4][rssi][path_len][payload]
  const f: ControlDataFrame = { type: 'CONTROL_DATA', snr: 3, rssi: -110, pathLen: 0, payload: fromHex('9001') };

  it('golden + round trip', () => {
    expect(toHex(enc(controlDataCodec, f))).toBe('8e0c92009001');
    expect(dec(controlDataCodec, frameOf('8e0c92009001'))).toEqual(f);
  });

  it('oracle: parseCompanionFrame sees code 0x8E and the same body', () => {
    const p = Protocol.parseCompanionFrame(buf(enc(controlDataCodec, f)));
    expect(p).toMatchObject({ kind: 'companion', code: PUSH.CONTROL_DATA, payloadHex: '0c92009001' });
  });

  it('encode: payload_len + 4 > sizeof(out_frame) dropped (fw: L811-814)', () => {
    expect(enc(controlDataCodec, { ...f, payload: new Uint8Array(173) }).length).toBe(177);
    expect(encErr(controlDataCodec, { ...f, payload: new Uint8Array(174) }).errCode).toBeUndefined();
  });
});

// ===========================================================================
// Helpers & tables
// ===========================================================================

describe('helpers', () => {
  it('snrToWire mirrors (int8_t)(snr * 4): truncation toward zero, clamped', () => {
    expect(snrToWire(1.3)).toBe(5);
    expect(snrToWire(-1.3)).toBe(-5);
    expect(snrToWire(-32)).toBe(-128);
    expect(snrToWire(40)).toBe(127);
    expect(rssiToWire(-97.9)).toBe(-97);
    expect(rssiToWire(-300)).toBe(-128);
  });

  it('pathByteLength / isValidPathLen (fw: Packet.cpp:13-23)', () => {
    expect(pathByteLength(0x42)).toBe(4);
    expect(pathByteLength(0x83)).toBe(9);
    expect(isValidPathLen(0x40 | 32)).toBe(true); // 32 × 2 = 64
    expect(isValidPathLen(0x40 | 33)).toBe(false); // 66 > 64
    expect(isValidPathLen(0xc0)).toBe(false); // hash size 4 reserved
    expect(isValidPathLen(0xff)).toBe(false);
  });

  it('frame codecs ignore context except frame-size limits', () => {
    const small: CodecContext = { ...ctx, maxFrameSize: 10 };
    expect(encErr(logRxDataCodec, { type: 'LOG_RX_DATA', snr: 0, rssi: 0, raw: new Uint8Array(8) }, small)).toBeDefined();
  });
});

describe('codec tables', () => {
  it('11 commands and 10 frames per docs/CODEC-PLAN.md', () => {
    expect(remoteCommandCodecs.map((c) => c.type).sort()).toEqual(
      [
        'SEND_LOGIN',
        'SEND_STATUS_REQ',
        'LOGOUT',
        'SEND_TRACE_PATH',
        'SEND_TELEMETRY_REQ',
        'SEND_BINARY_REQ',
        'SEND_PATH_DISCOVERY_REQ',
        'SEND_CONTROL_DATA',
        'SEND_ANON_REQ',
        'SEND_CHANNEL_DATA',
        'SEND_RAW_PACKET',
      ].sort(),
    );
    expect(remoteFrameCodecs.map((c) => c.type).sort()).toEqual(
      [
        'CHANNEL_DATA_RECV',
        'LOGIN_SUCCESS',
        'LOGIN_FAIL',
        'STATUS_RESPONSE',
        'LOG_RX_DATA',
        'TRACE_DATA',
        'TELEMETRY_RESPONSE',
        'BINARY_RESPONSE',
        'PATH_DISCOVERY_RESPONSE',
        'CONTROL_DATA',
      ].sort(),
    );
  });

  it('codes match the constant tables and kind follows the 0x80 rule', () => {
    for (const c of remoteCommandCodecs) expect(CMD[c.type as keyof typeof CMD]).toBe(c.code);
    for (const c of remoteFrameCodecs) {
      if (c.kind === 'response') expect(RESP[c.type as keyof typeof RESP]).toBe(c.code);
      else expect(PUSH[c.type as keyof typeof PUSH]).toBe(c.code);
      expect(c.kind).toBe(c.code >= 0x80 ? 'push' : 'response');
    }
  });
});
