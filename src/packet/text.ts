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
 * not vendored — used by fw: helpers-AdvertDataHelpers.cpp:21).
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
