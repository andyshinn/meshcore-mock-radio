/**
 * `isValidUtf8TextAndPadding` (fw-1.19: helpers-UTF8Helpers.h:56-100): the one implementation (src/packet/text.ts),
 * used by the radio's TXT_MSG receiver and the remote node models (re-exported by src/world/utf8.ts).
 */
import { describe, expect, it } from 'vitest';
import { isValidUtf8TextAndPadding } from '../../src/packet/text.js';
import { fromHex } from '../../src/util/bytes.js';
import { isValidUtf8TextAndPadding as worldIsValid } from '../../src/world/utf8.js';

it('src/world/utf8.ts re-exports the same function', () => {
  expect(worldIsValid).toBe(isValidUtf8TextAndPadding);
});

describe('isValidUtf8TextAndPadding (fw-1.19: helpers-UTF8Helpers.h:56-100)', () => {
  const ok = (hex: string) => expect(isValidUtf8TextAndPadding(fromHex(hex)), hex).toBe(true);
  const bad = (hex: string) => expect(isValidUtf8TextAndPadding(fromHex(hex)), hex).toBe(false);

  it('text, then a NUL and zero padding; an empty text and a text with no NUL at all pass', () => {
    ok('');
    ok('000000');
    ok('68690000000000');
    ok('6869'); // fills the block exactly: no NUL
    ok('7f'); // DEL is <= 0x7F (:79-80)
  });

  it('control characters: only TAB, LF, CR pass (:77-78)', () => {
    ok('090a0d00');
    for (const c of ['01', '08', '0b', '0c', '1b', '1f']) bad(`41${c}4100`);
  });

  it('lead bytes C2-DF / E0-EF / F0-F4 with continuation bytes; anything else fails (:79-92)', () => {
    ok('c3a900'); // é
    ok('e282ac00'); // €
    ok('f09f988000'); // 😀
    ok('e0808000'); // overlong 3-byte: only the lead and continuations are checked
    ok('eda08000'); // a surrogate: likewise
    ok('f4bfbfbf00'); // > U+10FFFF after F4: likewise
    for (const lead of ['80', 'bf', 'c0', 'c1', 'f5', 'f8', 'ff']) bad(`${lead}8000`);
    bad('c34100'); // continuation missing
    bad('e282'); // truncated at the end of the block (:93)
    bad('f09f98');
  });

  it('after the NUL: zero padding, except one "extended attempt" byte (>= 4, != 0xFF) right after it (:62-71)', () => {
    ok('41000400');
    ok('410009');
    ok('4100fe00');
    bad('41000300'); // < 4
    bad('4100ff00'); // 0xFF
    bad('4100000400'); // not right after the NUL
    bad('41000404'); // a second non-zero byte
    ok('41004100'); // a printable byte right after the NUL passes as the attempt byte
    bad('4100414100'); // …but not a second one
  });
});
