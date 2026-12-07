/** `isValidUtf8TextAndPadding` (fw-1.19: helpers-UTF8Helpers.h:56-100), shared by the remote node models. */
import { describe, expect, it } from 'vitest';
import { isValidUtf8TextAndPadding } from '../../src/world/utf8.js';

const ok = (...b: number[]) => expect(isValidUtf8TextAndPadding(Uint8Array.from(b))).toBe(true);
const bad = (...b: number[]) => expect(isValidUtf8TextAndPadding(Uint8Array.from(b))).toBe(false);

describe('isValidUtf8TextAndPadding', () => {
  it('ASCII, TAB / LF / CR, multi-byte sequences and empty input are text (:78-94)', () => {
    ok();
    ok(0x68, 0x69, 0x09, 0x0a, 0x0d);
    ok(0xc3, 0xa9); // é
    ok(0xe2, 0x82, 0xac); // €
    ok(0xf0, 0x9f, 0x98, 0x80); // 😀
  });

  it('other control characters and unsupported lead bytes are not (:78-79, :88-89)', () => {
    bad(0x68, 0x01);
    bad(0x7f + 1); // a bare continuation byte
    bad(0xc0, 0x80); // overlong lead bytes C0 / C1
    bad(0xf5, 0x80, 0x80, 0x80);
    bad(0xff);
  });

  it('truncated and broken sequences are not (:91-94)', () => {
    bad(0xe2, 0x82);
    bad(0xc3, 0x41);
  });

  it('after the NUL: zeros, plus one extended attempt byte right after it (≥ 4, not 0xFF) (:62-74)', () => {
    ok(0x41, 0, 0, 0);
    ok(0x41, 0, 4, 0);
    bad(0x41, 0, 3);
    bad(0x41, 0, 0xff);
    bad(0x41, 0, 0, 4); // not right after the NUL
    ok(0x41, 0, 0x41); // any byte ≥ 4 counts as the attempt byte
    bad(0x41, 0, 4, 4);
  });
});
