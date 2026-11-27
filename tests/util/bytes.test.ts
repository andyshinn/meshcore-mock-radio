import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter, bytesEqual, concatBytes, fromHex, hasPrefix, toHex } from '../../src/util/bytes.js';

describe('ByteWriter', () => {
  it('writes little-endian integers', () => {
    const b = new ByteWriter(1)
      .u8(0x1ff) // masked to 0xff
      .i8(-1)
      .u16(0x1234)
      .i16(-2)
      .u32(0xdeadbeef)
      .i32(-3)
      .finish();
    expect(toHex(b)).toBe('ffff3412feffefbeaddefdffffff');
  });

  it('grows past its initial capacity', () => {
    const w = new ByteWriter(2);
    for (let i = 0; i < 300; i++) w.u8(i);
    expect(w.length).toBe(300);
    const out = w.finish();
    expect(out[299]).toBe(299 & 0xff);
  });

  it('fixed() truncates or zero-pads', () => {
    expect(toHex(new ByteWriter().fixed(fromHex('010203'), 5).finish())).toBe('0102030000');
    expect(toHex(new ByteWriter().fixed(fromHex('0102030405'), 2).finish())).toBe('0102');
  });

  it('cstr() keeps room for the NUL terminator (StrHelper::strncpy semantics)', () => {
    expect(toHex(new ByteWriter().cstr('abc', 6).finish())).toBe('616263000000');
    expect(toHex(new ByteWriter().cstr('abcdef', 4).finish())).toBe('61626300');
  });

  it('utf8() and bytes() append raw data; finish() returns a copy', () => {
    const w = new ByteWriter().utf8('hé').bytes(fromHex('00ff'));
    const a = w.finish();
    expect(toHex(a)).toBe('68c3a900ff');
    a[0] = 0;
    expect(w.finish()[0]).toBe(0x68);
  });
});

describe('ByteReader', () => {
  it('round-trips everything the writer produces', () => {
    const buf = new ByteWriter()
      .u8(200)
      .i8(-100)
      .u16(65535)
      .i16(-32768)
      .u32(0xffffffff)
      .i32(-2147483648)
      .cstr('name', 8)
      .bytes(fromHex('aabb'))
      .utf8('tail')
      .finish();
    const r = new ByteReader(buf);
    expect(r.u8()).toBe(200);
    expect(r.i8()).toBe(-100);
    expect(r.u16()).toBe(65535);
    expect(r.i16()).toBe(-32768);
    expect(r.u32()).toBe(0xffffffff);
    expect(r.i32()).toBe(-2147483648);
    expect(r.cstr(8)).toBe('name');
    expect(toHex(r.bytes(2))).toBe('aabb');
    expect(r.remaining).toBe(4);
    expect(r.utf8Rest()).toBe('tail');
    expect(r.remaining).toBe(0);
  });

  it('respects the byteOffset of a subarray view', () => {
    const big = fromHex('ff ff 34 12 ff');
    const r = new ByteReader(big.subarray(2, 4));
    expect(r.u16()).toBe(0x1234);
  });

  it('cstr()/utf8Rest() stop at NUL, and accept fields with no NUL', () => {
    expect(new ByteReader(fromHex('41420043')).cstr(4)).toBe('AB');
    expect(new ByteReader(fromHex('41424344')).cstr(4)).toBe('ABCD');
    expect(new ByteReader(fromHex('41420043')).utf8Rest()).toBe('AB');
  });

  it('throws RangeError on short reads without consuming', () => {
    const r = new ByteReader(fromHex('0102'));
    expect(() => r.u32()).toThrow(RangeError);
    expect(r.offset).toBe(0);
    expect(toHex(r.rest())).toBe('0102');
    expect(() => r.u8()).toThrow(RangeError);
  });
});

describe('hex and helpers', () => {
  it('toHex/fromHex round-trip, tolerate whitespace and case', () => {
    expect(toHex(fromHex('De AD\nbe ef'))).toBe('deadbeef');
    expect(toHex(new Uint8Array())).toBe('');
  });

  it('fromHex rejects odd length and non-hex', () => {
    expect(() => fromHex('abc')).toThrow();
    expect(() => fromHex('zz')).toThrow();
  });

  it('concatBytes, bytesEqual, hasPrefix', () => {
    const c = concatBytes(fromHex('01'), new Uint8Array(), fromHex('0203'));
    expect(toHex(c)).toBe('010203');
    expect(bytesEqual(c, fromHex('010203'))).toBe(true);
    expect(bytesEqual(c, fromHex('0102'))).toBe(false);
    expect(bytesEqual(c, fromHex('010204'))).toBe(false);
    expect(hasPrefix(c, fromHex('0102'))).toBe(true);
    expect(hasPrefix(c, fromHex('02'))).toBe(false);
    expect(hasPrefix(c, fromHex('01020304'))).toBe(false);
    expect(hasPrefix(c, new Uint8Array())).toBe(true);
  });
});
