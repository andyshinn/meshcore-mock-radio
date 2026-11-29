import { describe, expect, it } from 'vitest';
import { ADV_FLAG, ADV_TYPE } from '../../src/constants/packet.js';
import {
  advertLocation,
  decodeAdvertData,
  degreesToE6,
  e6ToDegrees,
  encodeAdvertData,
  isValidAdvertName,
  validUtf8PrefixLength,
} from '../../src/packet/index.js';
import { fromHex, toHex } from '../../src/util/bytes.js';

describe('advert app_data', () => {
  // fw: helpers-AdvertDataHelpers.cpp:4-29 — flags | lat i32 | lon i32 | [feat1] | [feat2] | name
  it('golden: repeater with location and name (flags 0x92)', () => {
    const data = encodeAdvertData({
      type: ADV_TYPE.REPEATER,
      location: { latE6: 47543968, lonE6: -122108616 },
      name: 'Cougar',
    });
    // 47543968 = 0x02D576A0, -122108616 = 0xF8B8C538 (two's complement), both LE
    expect(toHex(data)).toBe(`92a076d502${'38c5b8f8'}${toHex(new TextEncoder().encode('Cougar'))}`);
    expect(decodeAdvertData(data)).toEqual({
      flags: 0x92,
      type: ADV_TYPE.REPEATER,
      valid: true,
      location: { latE6: 47543968, lonE6: -122108616 },
      name: 'Cougar',
    });
  });

  it('features are written only when non-zero (fw: helpers-AdvertDataHelpers.cpp:12-19)', () => {
    expect(toHex(encodeAdvertData({ type: ADV_TYPE.CHAT, feat1: 0, feat2: 0 }))).toBe('01');
    const d = encodeAdvertData({ type: ADV_TYPE.SENSOR, feat1: 0x1234, feat2: 0xabcd, name: 'x' });
    expect(toHex(d)).toBe('e43412cdab78');
    expect(decodeAdvertData(d)).toEqual({ flags: 0xe4, type: 4, valid: true, feat1: 0x1234, feat2: 0xabcd, name: 'x' });
  });

  it('empty name sets no HAS_NAME flag (fw: helpers-AdvertDataHelpers.cpp:20)', () => {
    expect(encodeAdvertData({ type: ADV_TYPE.ROOM, name: '' })).toEqual(Uint8Array.of(ADV_TYPE.ROOM));
  });

  // fw: helpers-AdvertDataHelpers.cpp:21 — name cut to valid UTF-8 prefix within MAX_ADVERT_DATA_SIZE - i
  it('truncates long names on a UTF-8 boundary', () => {
    const ascii = encodeAdvertData({ type: 1, location: { latE6: 0, lonE6: 0 }, name: 'A'.repeat(40) });
    expect(ascii).toHaveLength(32);
    expect(decodeAdvertData(ascii).name).toBe('A'.repeat(23));
    // 30 ASCII + "é" (2 bytes) needs 33 bytes with the flag byte → "é" dropped
    const accented = encodeAdvertData({ type: 1, name: `${'B'.repeat(30)}é` });
    expect(accented).toHaveLength(31);
    expect(decodeAdvertData(accented).name).toBe('B'.repeat(30));
  });

  it('parser keeps raw name bytes (nameBytes) when not valid UTF-8 (fw: helpers-AdvertDataHelpers.cpp:58-66 memcpy)', () => {
    const cut = decodeAdvertData(fromHex('81414243e282'));
    expect(cut).toEqual({ flags: 0x81, type: 1, valid: true, name: 'ABC\ufffd', nameBytes: fromHex('414243e282') });
    expect(decodeAdvertData(fromHex('81436166e900ff')).nameBytes).toEqual(fromHex('436166e9')); // C string: NUL ends it
    // `hasName()` is `_name[0] != 0`: a lone BOM decodes to '' but is a name (fw: helpers-AdvertDataHelpers.h:60)
    expect(decodeAdvertData(fromHex('81efbbbf'))).toMatchObject({ name: '', nameBytes: fromHex('efbbbf') });
    expect(decodeAdvertData(fromHex('8141')).nameBytes).toBeUndefined();
  });

  it('builder takes raw nameBytes, still cut to their valid UTF-8 prefix (fw: helpers-AdvertDataHelpers.cpp:20-26)', () => {
    expect(toHex(encodeAdvertData({ type: 1, name: 'x', nameBytes: fromHex('41c3a942') }))).toBe('8141c3a942');
    expect(toHex(encodeAdvertData({ type: 1, name: 'x', nameBytes: fromHex('4142e94344') }))).toBe('814142');
    expect(toHex(encodeAdvertData({ type: 1, name: 'x', nameBytes: fromHex('e9') }))).toBe('01'); // empty prefix → no name
  });

  it('validUtf8PrefixLength mirrors UTF8Helpers', () => {
    const bytes = (h: string) => fromHex(h);
    expect(validUtf8PrefixLength(bytes('41c3a942'), 10)).toBe(4);
    expect(validUtf8PrefixLength(bytes('41c3a942'), 2)).toBe(1);
    expect(validUtf8PrefixLength(bytes('4100c3a9'), 10)).toBe(1); // stops at NUL
    expect(validUtf8PrefixLength(bytes('41c041'), 10)).toBe(1); // invalid lead byte
    expect(validUtf8PrefixLength(bytes('41c341'), 10)).toBe(1); // bad continuation
    expect(validUtf8PrefixLength(bytes('e080af'), 10)).toBe(0); // overlong 3-byte
    expect(validUtf8PrefixLength(bytes('eda080'), 10)).toBe(0); // surrogate
    expect(validUtf8PrefixLength(bytes('f09f9880'), 10)).toBe(4);
    expect(validUtf8PrefixLength(bytes('f08f9880'), 10)).toBe(0); // overlong 4-byte
    expect(validUtf8PrefixLength(bytes('f4908080'), 10)).toBe(0); // > U+10FFFF
  });

  it('parser: missing location bytes make it invalid (fw: helpers-AdvertDataHelpers.cpp:58)', () => {
    expect(decodeAdvertData(fromHex('12a076d5')).valid).toBe(false);
    expect(decodeAdvertData(fromHex('21aa')).valid).toBe(false);
    expect(decodeAdvertData(fromHex('41aa')).valid).toBe(false);
    expect(decodeAdvertData(new Uint8Array(0))).toEqual({ flags: 0, type: 0, valid: false });
    // name flag with no name bytes: valid, no name
    expect(decodeAdvertData(fromHex('81'))).toEqual({ flags: 0x81, type: 1, valid: true });
    // name stops at NUL
    expect(decodeAdvertData(fromHex('81414200ff')).name).toBe('AB');
    expect(decodeAdvertData(fromHex('01')).flags & ADV_FLAG.HAS_NAME).toBe(0);
  });

  // fw: helpers-AdvertDataHelpers.h:30 — `_lat(lat * 1E6)` truncates toward zero
  it('degree conversions', () => {
    expect(degreesToE6(47.543968)).toBe(Math.trunc(47.543968 * 1e6));
    expect(degreesToE6(-122.1086169)).toBe(-122108616);
    expect(e6ToDegrees(-122108616)).toBeCloseTo(-122.108616, 6);
    expect(advertLocation(1.5, -2.25)).toEqual({ latE6: 1500000, lonE6: -2250000 });
  });

  it('name validity (fw: helpers-AdvertDataHelpers.cpp:31-37)', () => {
    expect(isValidAdvertName('Node 1')).toBe(true);
    for (const c of '[]\\:,?*') expect(isValidAdvertName(`a${c}b`)).toBe(false);
  });

  it('rejects invalid type', () => {
    expect(() => encodeAdvertData({ type: 16 })).toThrow();
  });

  // fw: Mesh.cpp:269 clamps app_data_len to MAX_ADVERT_DATA_SIZE before AdvertDataParser
  // (fw: helpers-BaseChatMesh.cpp:123), so a name past byte 32 is not seen.
  it('parses only the first MAX_ADVERT_DATA_SIZE bytes', () => {
    const name = 'N'.repeat(31);
    const full = new Uint8Array([ADV_FLAG.HAS_NAME | ADV_TYPE.CHAT, ...new TextEncoder().encode(`${name}XYZ`)]);
    expect(decodeAdvertData(full).name).toBe(name);
  });
});
