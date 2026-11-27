/**
 * Serial framing golden bytes and the radio-side de-framer, checked against firmware
 * `ArduinoSerialInterface` (fw: helpers-ArduinoSerialInterface.cpp:24-73) and, as an oracle, meshcore-ts
 * `encodeSerialFrame` / `SerialDeframer`.
 */
import { Transports } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import {
  encodeClientSerialFrame,
  encodeRadioSerialFrame,
  RadioSerialDeframer,
  SERIAL_FRAME_IN,
  SERIAL_FRAME_OUT,
} from '../../src/transports/tcp.js';
import { fromHex, toHex } from '../../src/util/bytes.js';
import { u8 } from './helpers.js';

describe('serial frame encoding (golden bytes)', () => {
  it('markers are ASCII < and > (fw: :31, :46)', () => {
    expect(SERIAL_FRAME_IN).toBe('<'.charCodeAt(0));
    expect(SERIAL_FRAME_OUT).toBe('>'.charCodeAt(0));
  });

  it('radio→client: > len16LE frame (fw: helpers-ArduinoSerialInterface.cpp:30-36)', () => {
    // RESP_CODE_OK (0x00) — one byte.
    expect(toHex(encodeRadioSerialFrame(u8(0x00)) as Uint8Array)).toBe('3e010000');
    // 0x0102 = 258 would exceed MAX; use 0x00b0 = 176 to check both length bytes.
    const max = new Uint8Array(176).fill(0x55);
    const enc = encodeRadioSerialFrame(max) as Uint8Array;
    expect(toHex(enc.subarray(0, 3))).toBe('3eb000');
    expect(enc.length).toBe(179);
  });

  it('radio→client: frames over MAX_FRAME_SIZE (176) are not written (fw: :25-28)', () => {
    expect(encodeRadioSerialFrame(new Uint8Array(177))).toBeUndefined();
  });

  it('client→radio: < len16LE frame, byte-identical to meshcore-ts encodeSerialFrame', () => {
    // CMD_APP_START (0x01) + 7 reserved + "mccli".
    const frame = fromHex('0103000000000000006d63636c69');
    expect(toHex(encodeClientSerialFrame(frame))).toBe('3c0e000103000000000000006d63636c69');
    expect(encodeClientSerialFrame(frame)).toEqual(Transports.encodeSerialFrame(frame));
    const big = new Uint8Array(300).fill(7); // MSB path
    expect(toHex(encodeClientSerialFrame(big).subarray(0, 3))).toBe('3c2c01');
    expect(encodeClientSerialFrame(big)).toEqual(Transports.encodeSerialFrame(big));
  });

  it('meshcore-ts SerialDeframer (the client side) reads our radio frames back', () => {
    const d = new Transports.SerialDeframer();
    const frames = [u8(0x05, 1, 2), u8(0x83), new Uint8Array(176).fill(9)];
    const stream = frames.map((f) => encodeRadioSerialFrame(f) as Uint8Array);
    expect(d.push(Uint8Array.from(stream.flatMap((s) => [...s])))).toEqual(frames);
  });
});

describe('RadioSerialDeframer (port of checkRecvFrame, fw: helpers-ArduinoSerialInterface.cpp:39-73)', () => {
  it('parses one frame', () => {
    expect(new RadioSerialDeframer().push(fromHex('3c03000a0b0c'))).toEqual([u8(0x0a, 0x0b, 0x0c)]);
  });

  it('coalesced: several frames in one chunk', () => {
    const d = new RadioSerialDeframer();
    const chunk = fromHex('3c0100' + '16' + '3c0200' + '0401' + '3c0100' + '05');
    expect(d.push(chunk)).toEqual([u8(0x16), u8(0x04, 0x01), u8(0x05)]);
  });

  it('split: byte-at-a-time and across header/body boundaries', () => {
    const bytes = encodeClientSerialFrame(fromHex('0103000000000000006d63636c69'));
    const d = new RadioSerialDeframer();
    const out: Uint8Array[] = [];
    for (const b of bytes) out.push(...d.push(u8(b)));
    expect(out).toEqual([fromHex('0103000000000000006d63636c69')]);
    // Header split after the marker, then after LSB, body in two parts plus the next frame's start.
    const d2 = new RadioSerialDeframer();
    expect(d2.push(fromHex('3c'))).toEqual([]);
    expect(d2.push(fromHex('03'))).toEqual([]);
    expect(d2.push(fromHex('00aa'))).toEqual([]);
    expect(d2.push(fromHex('bbcc3c01'))).toEqual([u8(0xaa, 0xbb, 0xcc)]);
    expect(d2.push(fromHex('0016'))).toEqual([u8(0x16)]);
  });

  it('skips garbage (including ">" frames) until "<" (fw: :45-49)', () => {
    const d = new RadioSerialDeframer();
    // Junk, then a radio-direction frame whose bytes contain no '<', then a real one.
    expect(d.push(fromHex('00ff3e0200aabb' + '3c0100' + '07'))).toEqual([u8(0x07)]);
  });

  it('zero length returns to idle without emitting (fw: :57)', () => {
    const d = new RadioSerialDeframer();
    expect(d.push(fromHex('3c0000' + '3c0100' + '09'))).toEqual([u8(0x09)]);
  });

  it('a "<" inside a frame body is data, not a resync', () => {
    expect(new RadioSerialDeframer().push(fromHex('3c02003c3c'))).toEqual([u8(0x3c, 0x3c)]);
  });

  it('the two bytes after "<" are always the length, even if they are "<"', () => {
    // '<' '<' '<' → len = 0x3c3c (15420), which then swallows the following bytes.
    const d = new RadioSerialDeframer();
    expect(d.push(fromHex('3c3c3c' + '3c0100' + '07'))).toEqual([]);
  });

  it('over-long frames are truncated to MAX_FRAME_SIZE after all bytes arrive (fw: :60-65)', () => {
    const body = Uint8Array.from({ length: 200 }, (_, i) => i & 0xff);
    const d = new RadioSerialDeframer();
    const out = d.push(encodeClientSerialFrame(body));
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual(body.subarray(0, 176));
    // The stream stays in sync for the next frame.
    expect(d.push(fromHex('3c0100' + '01'))).toEqual([u8(0x01)]);
  });

  it('maxFrameSize option and reset()', () => {
    const d = new RadioSerialDeframer({ maxFrameSize: 2 });
    expect(d.push(fromHex('3c0300010203'))).toEqual([u8(1, 2)]);
    expect(d.push(fromHex('3c0300aa'))).toEqual([]);
    d.reset();
    expect(d.push(fromHex('bb' + '3c0100' + '0c'))).toEqual([u8(0x0c)]);
  });

  it('emitted frames are independent copies', () => {
    const d = new RadioSerialDeframer();
    const [a] = d.push(fromHex('3c01000a'));
    const [b] = d.push(fromHex('3c01000b'));
    expect(a).toEqual(u8(0x0a));
    expect(b).toEqual(u8(0x0b));
  });
});
