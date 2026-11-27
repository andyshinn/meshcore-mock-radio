/**
 * Dispatcher (src/codec/index.ts): code-byte routing, error mapping, context merging and registry checks.
 * Golden vectors are hand-derived from firmware companion-v1.18.0 (docs/firmware/companion_radio-MyMesh.cpp).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CodecError,
  type Command,
  commandCodecs,
  commandTypeOf,
  DEFAULT_CODEC_CONTEXT,
  decodeCommand,
  decodeFrame,
  encodeCommand,
  encodeFrame,
  type Frame,
  type FrameOf,
  frameCodecs,
  frameKind,
  frameTypeOf,
  getCommandCodec,
  getFrameCodec,
  isCommandType,
  isFrameType,
} from '../../src/codec/index.js';
import { CMD, ERR_CODE, PUSH, RESP } from '../../src/constants/companion.js';
import { fromHex, toHex } from '../../src/util/bytes.js';

function codecError(fn: () => unknown): CodecError {
  try {
    fn();
  } catch (e) {
    if (e instanceof CodecError) return e;
    throw e;
  }
  throw new Error('expected a CodecError');
}

const PK = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const PK_HEX = toHex(PK);

/** [label, frame hex, typed command] — command frames as a client writes them. */
const COMMAND_VECTORS: [string, string, Command][] = [
  // fw: companion_radio-MyMesh.cpp:1056-1057 — app_target_ver in byte 1
  ['DEVICE_QUERY', '1603', { type: 'DEVICE_QUERY', appTargetVer: 3 }],
  // fw: companion_radio-MyMesh.cpp:1076-1080 — 7 reserved bytes, then app name to `len`
  [
    'APP_START',
    `01${'00'.repeat(7)}${toHex(new TextEncoder().encode('app'))}`,
    { type: 'APP_START', reserved: new Uint8Array(7), appName: 'app' },
  ],
  // fw: companion_radio-MyMesh.cpp:1238-1245 — optional `since` when len >= 5
  ['GET_CONTACTS', '04', { type: 'GET_CONTACTS' }],
  ['GET_CONTACTS since', '0478563412', { type: 'GET_CONTACTS', since: 0x12345678 }],
  // fw: companion_radio-MyMesh.cpp:1281
  ['GET_DEVICE_TIME', '05', { type: 'GET_DEVICE_TIME' }],
  // fw: companion_radio-MyMesh.cpp:1415
  ['SYNC_NEXT_MESSAGE', '0a', { type: 'SYNC_NEXT_MESSAGE' }],
  // fw: companion_radio-MyMesh.cpp:1132-1143 — txt_type, attempt, ts u32, pk6, text
  [
    'SEND_TXT_MSG',
    `02000178563412${PK_HEX.slice(0, 12)}6869`,
    { type: 'SEND_TXT_MSG', txtType: 0, attempt: 1, timestamp: 0x12345678, pubKeyPrefix: PK.slice(0, 6), text: 'hi' },
  ],
  // fw: companion_radio-MyMesh.cpp:1577-1580 — pk, password text
  [
    'SEND_LOGIN',
    `1a${PK_HEX}${toHex(new TextEncoder().encode('pw'))}`,
    { type: 'SEND_LOGIN', publicKey: PK, password: 'pw' },
  ],
  // fw: companion_radio-MyMesh.cpp:1741-1746 — pk
  ['HAS_CONNECTION', `1c${PK_HEX}`, { type: 'HAS_CONNECTION', publicKey: PK }],
  // fw: companion_radio-MyMesh.cpp:1118-1122 — command text (v14+)
  ['RUN_CLI_COMMAND', '42766572', { type: 'RUN_CLI_COMMAND', command: 'ver' }],
];

/** [label, frame hex, typed frame] — frames as the radio writes them. */
const FRAME_VECTORS: [string, string, Frame][] = [
  ['OK', '00', { type: 'OK' }], // fw: companion_radio-MyMesh.cpp:153-156
  ['ERR', '0106', { type: 'ERR', errCode: ERR_CODE.ILLEGAL_ARG }], // fw: companion_radio-MyMesh.cpp:158-162
  ['DISABLED', '0f', { type: 'DISABLED' }], // fw: companion_radio-MyMesh.cpp:165-169
  ['CURR_TIME', '0900f15365', { type: 'CURR_TIME', epochSecs: 1_700_000_000 }], // fw: companion_radio-MyMesh.cpp:1283-1286
  ['NO_MORE_MESSAGES', '0a', { type: 'NO_MORE_MESSAGES' }], // fw: companion_radio-MyMesh.cpp:1421-1422
  // fw: companion_radio-MyMesh.cpp:1167-1171 — is_flood, expected_ack u32, est_timeout u32
  ['SENT', '0601efbeadde88130000', { type: 'SENT', isFlood: true, expectedAck: 0xdeadbeef, estTimeoutMs: 5000 }],
  ['MSG_WAITING', '83', { type: 'MSG_WAITING' }], // fw: companion_radio-MyMesh.cpp:469-472
  ['CONTACTS_FULL', '90', { type: 'CONTACTS_FULL' }], // fw: companion_radio-MyMesh.cpp:353-354
  ['ADVERT', `80${PK_HEX}`, { type: 'ADVERT', publicKey: PK }], // fw: companion_radio-MyMesh.cpp:363-365
  ['CLI_REPLY', '1d6f6b', { type: 'CLI_REPLY', reply: 'ok' }], // fw: companion_radio-MyMesh.cpp:1128-1131
  ['DEFAULT_FLOOD_SCOPE (none)', '1c', { type: 'DEFAULT_FLOOD_SCOPE' }], // fw: companion_radio-MyMesh.cpp:2013
];

describe('decodeCommand / encodeCommand', () => {
  it.each(COMMAND_VECTORS)('%s: golden bytes ⇄ typed command', (_label, hex, cmd) => {
    expect(decodeCommand(fromHex(hex))).toEqual(cmd);
    expect(toHex(encodeCommand(cmd))).toBe(hex);
  });

  it('ignores trailing bytes beyond a command layout, as firmware does (fw: companion_radio-MyMesh.cpp:1281)', () => {
    expect(decodeCommand(fromHex('05ffff'))).toEqual({ type: 'GET_DEVICE_TIME' });
  });

  it('unknown code → CodecError ERR UNSUPPORTED_CMD (fw: companion_radio-MyMesh.cpp:2059-2060)', () => {
    for (const code of [0, 44, 53, 67, 0x80, 0xff]) {
      const e = codecError(() => decodeCommand(Uint8Array.of(code)));
      expect(e.errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
      expect(e.message).toContain(`unknown command code ${code}`);
    }
  });

  it('empty frame → CodecError ERR UNSUPPORTED_CMD', () => {
    expect(codecError(() => decodeCommand(new Uint8Array(0))).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });

  it('a failed branch guard → ERR UNSUPPORTED_CMD (fw: companion_radio-MyMesh.cpp:1056, :1132)', () => {
    expect(codecError(() => decodeCommand(fromHex('16'))).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD); // DEVICE_QUERY len < 2
    expect(codecError(() => decodeCommand(fromHex('020001'))).errCode).toBe(ERR_CODE.UNSUPPORTED_CMD); // SEND_TXT_MSG len < 14
  });

  it('a short read inside a decoder (RangeError) also maps to UNSUPPORTED_CMD', () => {
    const codec = getCommandCodec('GET_DEVICE_TIME');
    const spy = vi.spyOn(codec, 'decode').mockImplementation((r) => {
      r.u32();
      return { type: 'GET_DEVICE_TIME' };
    });
    try {
      const e = codecError(() => decodeCommand(fromHex('05')));
      expect(e.errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
      expect(e.cause).toBeInstanceOf(RangeError);
    } finally {
      spy.mockRestore();
    }
  });

  it('context: partial ctx merges with DEFAULT_CODEC_CONTEXT; RUN_CLI_COMMAND needs fw >= 14 (fw: companion_radio-MyMesh.cpp:1118)', () => {
    expect(decodeCommand(fromHex('42766572'), { appTargetVer: 1 })).toEqual({ type: 'RUN_CLI_COMMAND', command: 'ver' });
    const e = codecError(() => decodeCommand(fromHex('42766572'), { fwVerCode: 13 }));
    expect(e.errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
  });

  it('encodeCommand: unknown type → CodecError without errCode', () => {
    const e = codecError(() => encodeCommand({ type: 'NOPE' } as unknown as Command));
    expect(e.errCode).toBeUndefined();
  });
});

describe('decodeFrame / encodeFrame', () => {
  it.each(FRAME_VECTORS)('%s: golden bytes ⇄ typed frame', (_label, hex, frame) => {
    expect(decodeFrame(fromHex(hex))).toEqual(frame);
    expect(toHex(encodeFrame(frame))).toBe(hex);
  });

  it('unknown code → CodecError without errCode', () => {
    for (const code of [30, 0x7f, 0x91, 0xff]) {
      const e = codecError(() => decodeFrame(Uint8Array.of(code)));
      expect(e.errCode).toBeUndefined();
    }
    expect(codecError(() => decodeFrame(new Uint8Array(0))).errCode).toBeUndefined();
  });

  it('truncated frame → CodecError without errCode', () => {
    for (const hex of ['09f1', '06010203', `80${PK_HEX.slice(0, 10)}`, '05']) {
      expect(codecError(() => decodeFrame(fromHex(hex))).errCode).toBeUndefined();
    }
  });

  it('DEVICE_INFO tail follows ctx.fwVerCode (fw: companion_radio-MyMesh.cpp:1073-1074, v9+ / v10+)', () => {
    const info: FrameOf<'DEVICE_INFO'> = {
      type: 'DEVICE_INFO',
      fwVerCode: 8,
      maxContacts: 100,
      maxGroupChannels: 8,
      blePin: 0,
      buildDate: '1 Jan 2026',
      manufacturer: 'm',
      fwVersion: 'v',
      clientRepeat: true,
      pathHashMode: 1,
    };
    const full = encodeFrame(info);
    const v8 = encodeFrame(info, { fwVerCode: 8 });
    expect(full.length - v8.length).toBe(2);
    expect(decodeFrame(v8)).not.toHaveProperty('pathHashMode');
  });

  it('message text is truncated to ctx.maxFrameSize (fw: companion_radio-MyMesh.cpp:461-464)', () => {
    const frame: FrameOf<'CHANNEL_MSG_RECV_V3'> = {
      type: 'CHANNEL_MSG_RECV_V3',
      snr: 0,
      channelIdx: 0,
      pathLen: 0xff,
      txtType: 0,
      timestamp: 0,
      text: 'x'.repeat(300),
    };
    expect(encodeFrame(frame).length).toBe(DEFAULT_CODEC_CONTEXT.maxFrameSize);
    expect(encodeFrame(frame, { maxFrameSize: 40 }).length).toBe(40);
  });
});

describe('lookups', () => {
  it('commandTypeOf / frameTypeOf / frameKind', () => {
    expect(commandTypeOf(CMD.APP_START)).toBe('APP_START');
    expect(commandTypeOf(44)).toBeUndefined();
    expect(frameTypeOf(RESP.SELF_INFO)).toBe('SELF_INFO');
    expect(frameTypeOf(PUSH.TRACE_DATA)).toBe('TRACE_DATA');
    expect(frameTypeOf(0x91)).toBeUndefined();
    expect(frameKind(RESP.OK)).toBe('response');
    expect(frameKind(RESP.CLI_REPLY)).toBe('response');
    expect(frameKind(PUSH.ADVERT)).toBe('push');
    expect(frameKind(PUSH.CONTACTS_FULL)).toBe('push');
    expect(frameKind(0x91)).toBeUndefined();
  });

  it('getCommandCodec / getFrameCodec by code and by type; command and frame namespaces are separate', () => {
    expect(getCommandCodec('SIGN_START').code).toBe(CMD.SIGN_START);
    expect(getFrameCodec('SIGN_START').code).toBe(RESP.SIGN_START);
    expect(getCommandCodec(CMD.EXPORT_CONTACT)?.type).toBe('EXPORT_CONTACT');
    expect(getFrameCodec(RESP.EXPORT_CONTACT)?.type).toBe('EXPORT_CONTACT');
    expect(getCommandCodec('NOPE')).toBeUndefined();
    expect(getFrameCodec(0x91)).toBeUndefined();
    expect(isCommandType('SEND_TXT_MSG')).toBe(true);
    expect(isCommandType('SELF_INFO')).toBe(false);
    expect(isFrameType('SELF_INFO')).toBe(true);
    expect(isFrameType('SEND_TXT_MSG')).toBe(false);
  });

  it('registries cover 59 commands and 30 + 17 frames (docs/CODEC-PLAN.md totals)', () => {
    expect(commandCodecs.size).toBe(59);
    expect(frameCodecs.size).toBe(47);
  });
});

describe('registry self-checks at module init', () => {
  afterEach(() => {
    vi.doUnmock('../../src/codec/remote');
    vi.resetModules();
  });

  async function loadWith(patch: (m: typeof import('../../src/codec/remote.js')) => object): Promise<unknown> {
    vi.resetModules();
    vi.doMock('../../src/codec/remote', async (importOriginal) => {
      const m = await importOriginal<typeof import('../../src/codec/remote.js')>();
      return { ...m, ...patch(m) };
    });
    return import('../../src/codec/index.js');
  }

  it('a command code registered by two feature files fails loudly', async () => {
    await expect(
      loadWith((m) => ({
        remoteCommandCodecs: [...m.remoteCommandCodecs, { ...m.sendLoginCodec, code: CMD.APP_START, type: 'APP_START' }],
      })),
    ).rejects.toThrow(/duplicate command code 1 \(APP_START in device\.ts, APP_START in remote\.ts\)/);
  });

  it('a frame type registered twice fails loudly', async () => {
    await expect(loadWith((m) => ({ remoteFrameCodecs: [...m.remoteFrameCodecs, m.loginFailCodec] }))).rejects.toThrow(
      /duplicate frame code 134/,
    );
  });

  it('a codec whose code disagrees with its constant fails loudly', async () => {
    await expect(
      loadWith((m) => ({ remoteCommandCodecs: [...m.remoteCommandCodecs.slice(1), { ...m.sendLoginCodec, code: 99 }] })),
    ).rejects.toThrow(/command SEND_LOGIN in remote\.ts has code 99, constant says 26/);
  });

  it('a frame whose kind disagrees with its code fails loudly', async () => {
    await expect(
      loadWith((m) => ({
        remoteFrameCodecs: [
          ...m.remoteFrameCodecs.filter((c) => c !== m.loginFailCodec),
          { ...m.loginFailCodec, kind: 'response' },
        ],
      })),
    ).rejects.toThrow(/frame LOGIN_FAIL in remote\.ts has code 134, constant says undefined/);
  });
});
