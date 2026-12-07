const enc = new TextEncoder();
const dec = new TextDecoder();

export function utf8(s: string): Uint8Array {
  return enc.encode(s);
}

/**
 * Decode bytes as a C string: stop at the first NUL. Firmware does this for every text
 * field after decryption, which also drops the AES zero padding
 * (fw: helpers-BaseChatMesh.cpp:236-237 "len can be > original length, but 'text' will be padded with zeroes").
 */
export function cString(b: Uint8Array): string {
  const nul = b.indexOf(0);
  return dec.decode(nul >= 0 ? b.subarray(0, nul) : b);
}

/** Length of the well-formed UTF-8 sequence at `b[i]` (RFC 3629: no overlongs, surrogates or > U+10FFFF), else 0. */
function utf8SeqLen(b: Uint8Array, i: number): number {
  const b0 = b[i] as number;
  if (b0 < 0x80) return 1;
  const cont = (k: number, lo = 0x80, hi = 0xbf) => {
    const x = b[i + k];
    return x !== undefined && x >= lo && x <= hi;
  };
  if (b0 >= 0xc2 && b0 <= 0xdf) return cont(1) ? 2 : 0;
  if (b0 >= 0xe0 && b0 <= 0xef) {
    const ok1 = b0 === 0xe0 ? cont(1, 0xa0) : b0 === 0xed ? cont(1, 0x80, 0x9f) : cont(1);
    return ok1 && cont(2) ? 3 : 0;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    const ok1 = b0 === 0xf0 ? cont(1, 0x90) : b0 === 0xf4 ? cont(1, 0x80, 0x8f) : cont(1);
    return ok1 && cont(2) && cont(3) ? 4 : 0;
  }
  return 0;
}

/**
 * Bytes → string without loss (Python's "surrogateescape"): well-formed UTF-8 decodes as usual and every byte that is
 * not part of one becomes the lone surrogate U+DC80..U+DCFF (`0xDC00 | byte`; bytes < 0x80 are always well-formed).
 * `encodeRaw` reverses it, so firmware `char` buffers that a byte cut left mid-character (e.g. `StrHelper::strncpy`)
 * keep their exact bytes through string handling, comparisons and back onto the air. Show them with `displayRaw`.
 */
export function decodeRaw(b: Uint8Array): string {
  let out = '';
  let run = 0; // start of the current well-formed run
  let i = 0;
  while (i < b.length) {
    const n = utf8SeqLen(b, i);
    if (n > 0) {
      i += n;
      continue;
    }
    out += dec.decode(b.subarray(run, i)) + String.fromCharCode(0xdc00 | (b[i] as number));
    run = ++i;
  }
  return out + dec.decode(b.subarray(run));
}

/** `decodeRaw`'s inverse: UTF-8, except that a lone U+DC80..U+DCFF is the raw byte it stands for. */
export function encodeRaw(s: string): Uint8Array {
  if (!/[\uDC80-\uDCFF]/.test(s)) return enc.encode(s);
  const parts: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (cp >= 0xdc80 && cp <= 0xdcff) parts.push(cp & 0xff);
    else for (const x of enc.encode(ch)) parts.push(x);
  }
  return Uint8Array.from(parts);
}

/** A `decodeRaw` string for display: each raw byte becomes U+FFFD, as `TextDecoder` shows the same bytes. */
export function displayRaw(s: string): string {
  return s.replace(/(?<![\uD800-\uDBFF])[\uDC80-\uDCFF]/g, '\uFFFD');
}

/** The bytes of a C string: `b` up to (not including) the first NUL, as a subarray (no decoding). */
export function cStringBytes(b: Uint8Array): Uint8Array {
  const nul = b.indexOf(0);
  return nul >= 0 ? b.subarray(0, nul) : b;
}

/**
 * The raw bytes when they do not survive a UTF-8 decode / encode round trip (invalid sequences such as a
 * character cut at a byte limit, a Latin-1 byte like 0xE9, or a leading BOM that TextDecoder strips), else
 * undefined. Firmware keeps names and text as raw `char` bytes and echoes them verbatim, so the mock carries
 * these bytes beside the decoded string (`textBytes`, `passwordBytes`, `nameBytes`).
 */
export function lossyBytes(raw: Uint8Array): Uint8Array | undefined {
  const back = enc.encode(dec.decode(raw));
  if (back.length === raw.length && back.every((b, i) => b === raw[i])) return undefined;
  return raw.slice();
}

/**
 * `bytes` when set and still decoding to `name`, else undefined. State records keep a decoded `name` plus
 * optional raw `nameBytes`; a later plain `name = …` assignment leaves the bytes stale, and this check makes
 * the assigned string win.
 */
export function currentBytes(name: string, bytes: Uint8Array | undefined): Uint8Array | undefined {
  return bytes !== undefined && dec.decode(bytes) === name ? bytes : undefined;
}

/** The bytes firmware holds for a name: `currentBytes(name, bytes)` or else `utf8(name)`. */
export function nameBytesOf(name: string, bytes: Uint8Array | undefined): Uint8Array {
  return currentBytes(name, bytes) ?? enc.encode(name);
}

/**
 * `StrHelper::strncpy(dest, src, bufSize)` on raw bytes: copy up to the first NUL, at most `bufSize - 1` bytes —
 * a plain byte cut that may split a multi-byte UTF-8 character (fw: helpers-TxtDataHelpers.h:16, upstream
 * src/helpers/TxtDataHelpers.cpp:3-9 at companion-v1.18.0).
 */
export function strncpyBytes(src: Uint8Array, bufSize: number): Uint8Array {
  return cStringBytes(src).subarray(0, Math.max(0, bufSize - 1));
}

/** Byte length up to (not including) the first NUL (C `strlen`). */
export function cStrLen(b: Uint8Array, from = 0): number {
  const nul = b.indexOf(0, from);
  return (nul >= 0 ? nul : b.length) - from;
}

/** Strip trailing zero bytes (AES block padding). */
export function stripTrailingZeros(b: Uint8Array): Uint8Array {
  let n = b.length;
  while (n > 0 && b[n - 1] === 0) n--;
  return b.subarray(0, n);
}

const isCont = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80;

/**
 * Length of the longest valid UTF-8 prefix of NUL-terminated `text`, at most `maxBytes`.
 * Port of mesh::validUtf8PrefixLength (upstream src/helpers/UTF8Helpers.h, tag companion-v1.18.0;
 * not in the fetched set — used by fw: helpers-AdvertDataHelpers.cpp:21).
 */
export function validUtf8PrefixLength(text: Uint8Array, maxBytes: number): number {
  let offset = 0;
  while (offset < text.length && text[offset] !== 0) {
    const first = text[offset] as number;
    let seq = 0;
    if (first <= 0x7f) seq = 1;
    else if (first >= 0xc2 && first <= 0xdf) seq = 2;
    else if (first >= 0xe0 && first <= 0xef) seq = 3;
    else if (first >= 0xf0 && first <= 0xf4) seq = 4;
    else break;
    if (offset + seq > maxBytes) break;
    let complete = true;
    for (let i = 1; i < seq; i++) {
      if (!isCont(text[offset + i])) {
        complete = false;
        break;
      }
    }
    if (!complete) break;
    const second = text[offset + 1] as number;
    if (seq === 3 && ((first === 0xe0 && second < 0xa0) || (first === 0xed && second > 0x9f))) break;
    if (seq === 4 && ((first === 0xf0 && second < 0x90) || (first === 0xf4 && second > 0x8f))) break;
    offset += seq;
  }
  return offset;
}

/**
 * `mesh::isValidUtf8TextAndPadding(data, len)` (fw-1.19: helpers-UTF8Helpers.h:56-100), the fw-1.19 check on an inbound
 * TXT_MSG text (fw-1.19: helpers-BaseChatMesh.cpp:246-249; also simple_repeater-MyMesh.cpp:837,
 * simple_room_server-MyMesh.cpp:452, simple_sensor-SensorMesh.cpp:736). Pure function over bytes: callers gate it on
 * their profile switch.
 *
 * True when `data` (the decrypted plaintext from the text offset to the end of the decrypted block) is well-formed
 * UTF-8 text with no control character other than TAB / LF / CR, then optionally a NUL followed only by zero padding —
 * except that the byte right after the NUL may be an "extended attempt" byte (≥ 4 and ≠ 0xFF, see composeMsgPacket).
 * Lead bytes 0xC2-0xDF / 0xE0-0xEF / 0xF0-0xF4 start 2 / 3 / 4-byte sequences whose following bytes must be
 * continuations (`isUtf8Continuation`, :8-10); nothing else is checked (overlongs after 0xE0 / 0xF0, surrogates and
 * > U+10FFFF after 0xF4 pass, as in firmware). An empty text is valid.
 */
export function isValidUtf8TextAndPadding(data: Uint8Array): boolean {
  const len = data.length;
  let offset = 0;
  let seenNull = false;
  let nullPos = 0;
  while (offset < len) {
    const first = data[offset] as number;
    if (seenNull) {
      if (first === 0) {
        offset++; // :63-64 zero padding
      } else if (offset === nullPos + 1 && first >= 4 && first !== 0xff) {
        offset++; // :65-66 extended attempt byte
      } else {
        return false; // :67-68 non-zero padding
      }
      continue;
    }
    if (first === 0) {
      seenNull = true; // :71-74
      nullPos = offset;
      offset++;
      continue;
    }
    if (first < 0x20 && first !== 0x09 && first !== 0x0a && first !== 0x0d) return false; // :78-79 control character
    let seq: number;
    if (first <= 0x7f) seq = 1;
    else if (first >= 0xc2 && first <= 0xdf) seq = 2;
    else if (first >= 0xe0 && first <= 0xef) seq = 3;
    else if (first >= 0xf0 && first <= 0xf4) seq = 4;
    else return false; // :88-89 unsupported lead byte
    if (offset + seq > len) return false; // :91 truncated sequence
    for (let i = 1; i < seq; i++) if (!isCont(data[offset + i])) return false; // :92-94
    offset += seq;
  }
  return true;
}
