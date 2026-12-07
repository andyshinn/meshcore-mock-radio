/**
 * C-library and firmware string helpers the CLI ports need so replies and parsing match firmware byte for byte:
 * `_atoi` / `atoi` / `atof` / `strtof`, `Utils::parseTextParts`, `Utils::fromHex` / `toHex`, `StrHelper::strncpy`,
 * `StrHelper::ftoa` / `ftoa3` (float32 emulation), RTClib `DateTime` UTC fields, and `RegionMap::is_name_char`.
 */

import { decodeRaw, encodeRaw } from '../../../packet/text.js';

const F32 = new DataView(new ArrayBuffer(4));

/** Round to float32 (every `float` store / operation in firmware). */
export const f32 = Math.fround;

/** `(uint8_t)` cast. */
export function u8(n: number): number {
  return n & 0xff;
}

/** `(int8_t)` cast. */
export function i8(n: number): number {
  return (n << 24) >> 24;
}

/** `(int16_t)` cast. */
export function i16(n: number): number {
  return (n << 16) >> 16;
}

/** `(uint32_t)` cast. */
export function u32(n: number): number {
  return n >>> 0;
}

/** CommonCLI's `_atoi`: leading ASCII digits only (no sign, no whitespace), uint32 (fw: helpers-CommonCLI.cpp:13-20). */
export function fwAtoi(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x30 || c > 0x39) break;
    n = (n * 10 + (c - 0x30)) >>> 0;
  }
  return n;
}

const C_SPACE = /^[ \t\n\v\f\r]*/;

/** C `atoi`: optional whitespace, optional sign, decimal digits; int32 wrap-around. */
export function cAtoi(s: string): number {
  const m = /^[ \t\n\v\f\r]*([+-]?)(\d*)/.exec(s);
  if (!m?.[2]) return 0;
  let n = 0;
  for (const ch of m[2]) n = (n * 10 + (ch.charCodeAt(0) - 0x30)) % 0x1_0000_0000;
  const v = m[1] === '-' ? -n : n;
  return v | 0;
}

const FLOAT_RE = /^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|inf(?:inity)?|nan)/i;

/** C `strtod`: the parsed value and how many chars were consumed (0 = no conversion, value 0). */
export function cStrtod(s: string): { value: number; consumed: number } {
  const lead = (C_SPACE.exec(s)?.[0] ?? '').length;
  const m = FLOAT_RE.exec(s.slice(lead));
  if (!m) return { value: 0, consumed: 0 };
  const text = m[0];
  const neg = text.startsWith('-');
  const body = text.replace(/^[+-]/, '').toLowerCase();
  let value: number;
  if (body.startsWith('inf')) value = Number.POSITIVE_INFINITY;
  else if (body === 'nan') value = Number.NaN;
  else value = Number.parseFloat(body);
  return { value: neg ? -value : value, consumed: lead + text.length };
}

/** C `atof` (double). */
export function cAtof(s: string): number {
  return cStrtod(s).value;
}

/** C `strtof` (float). */
export function cStrtof(s: string): { value: number; consumed: number } {
  const r = cStrtod(s);
  return { value: f32(r.value), consumed: r.consumed };
}

/**
 * `Utils::parseTextParts(text, parts, max_num, separator)` (fw: Utils.cpp:231-247): split on `separator` into at
 * most `maxNum` parts (consecutive separators give empty parts; a trailing separator adds none; anything after
 * the last kept part's separator is dropped). Default separator ',' (fw: Utils.h:82).
 */
export function parseTextParts(text: string, maxNum: number, separator = ','): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < text.length && parts.length < maxNum) {
    const start = i;
    while (i < text.length && text[i] !== separator) i++;
    parts.push(text.slice(start, i));
    if (i < text.length) i++; // skip the separator
  }
  return parts;
}

/** fw: Utils.cpp:198-203 `hexVal` — non-hex chars count as 0. */
function hexVal(c: string): number {
  const code = c.charCodeAt(0);
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  return 0;
}

/**
 * `Utils::fromHex(dest, dest_size, src_hex)` (fw: Utils.cpp:218-229): succeeds only when `src` is exactly
 * `destSize * 2` chars; non-hex chars decode as 0 (firmware does not validate them).
 */
export function fwFromHex(src: string, destSize: number): Uint8Array | undefined {
  if (src.length !== destSize * 2) return undefined;
  const out = new Uint8Array(destSize);
  for (let i = 0; i < destSize; i++) out[i] = (hexVal(src[i * 2] as string) << 4) | hexVal(src[i * 2 + 1] as string);
  return out;
}

/** `Utils::toHex` — uppercase (fw: Utils.cpp:177-187). */
export function fwToHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).toUpperCase().padStart(2, '0');
  return s;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Byte length on the air (`encodeRaw`: UTF-8, a raw-byte escape counts 1). */
export function byteLength(s: string): number {
  return encodeRaw(s).length;
}

/**
 * `StrHelper::strncpy(dest, src, buf_sz)` / `snprintf(dest, buf_sz, "%s", src)` byte for byte (upstream
 * src/helpers/TxtDataHelpers.cpp:3-9 @ repeater-v1.18.0; fw-1.19: helpers-TxtDataHelpers.h:16 unchanged): at most
 * `bufSz - 1` bytes, cut wherever that falls — a multi-byte character can lose its tail. The kept lead bytes stay as
 * `decodeRaw` escapes, so comparisons see them and `encodeRaw` puts them back on the air. Used for the passwords and
 * CLI reply text; names and owner info use `fwStrncpy`.
 */
export function fwStrncpyBytes(src: string, bufSz: number): string {
  const bytes = encodeRaw(src);
  if (bytes.length <= bufSz - 1) return src;
  return decodeRaw(bytes.subarray(0, Math.max(0, bufSz - 1)));
}

/**
 * `StrHelper::strncpy(dest, src, buf_sz)` (upstream src/helpers/TxtDataHelpers.cpp:3-9 @ repeater-v1.18.0): at
 * most `bufSz - 1` bytes. Mock: never splits a UTF-8 sequence — for `node_name` / `owner_info`, whose bytes go into
 * adverts and owner replies as plain UTF-8 (see `fwStrncpyBytes` for the byte-exact cut).
 */
export function fwStrncpy(src: string, bufSz: number): string {
  const bytes = encoder.encode(src);
  if (bytes.length <= bufSz - 1) return src;
  let n = bufSz - 1;
  while (n > 0 && ((bytes[n] as number) & 0xc0) === 0x80) n--; // don't cut inside a multi-byte char
  return decoder.decode(bytes.subarray(0, n));
}

/** `StrHelper::isBlank` (upstream TxtDataHelpers.cpp:22-27): empty or only spaces. */
export function isBlank(s: string): boolean {
  for (const c of s) if (c !== ' ') return false;
  return true;
}

/**
 * `StrHelper::ftoa(float)` (upstream src/helpers/TxtDataHelpers.cpp:57-146 @ repeater-v1.18.0): the value is
 * rounded to float32, then printed from its bits with 7 fractional digits (truncated, trailing zeros removed,
 * at least one). Out of range (|f| ≥ 2^31 or < 2^-23) → "0".
 */
export function ftoa(value: number): string {
  const f = f32(value);
  if (f === 0) return '0.0'; // :64-71 (also -0.0)
  F32.setFloat32(0, f);
  const bits = F32.getInt32(0);
  const exp2 = ((bits >>> 23) & 0xff) - 127; // :74 (unsigned char)(x.Long >> 23) - 127
  const mantissa = (bits & 0xffffff) | 0x800000; // :75
  let intPart = 0;
  let fracPart = 0;
  if (exp2 >= 31) return '0'; // :79-83 _FTOA_TOO_LARGE → fallback "0" (:141-144)
  if (exp2 < -23) return '0'; // :84-88 _FTOA_TOO_SMALL
  if (exp2 >= 23) {
    intPart = mantissa * 2 ** (exp2 - 23); // :89-92
  } else if (exp2 >= 0) {
    intPart = mantissa >>> (23 - exp2); // :95
    fracPart = (mantissa * 2 ** (exp2 + 1)) % 0x1000000; // :96 (<< then & 0xFFFFFF)
  } else {
    fracPart = (mantissa & 0xffffff) >>> -(exp2 + 1); // :101
  }
  let out = bits < 0 ? '-' : ''; // :104-105
  out += intPart === 0 ? '0' : String(intPart); // :106-113
  out += '.';
  if (fracPart === 0) return `${out}0`; // :115-116
  let digits = '';
  for (let m = 0; m < 7; m++) {
    fracPart *= 10; // :124
    digits += String(Math.floor(fracPart / 0x1000000)); // :125
    fracPart %= 0x1000000; // :126
  }
  digits = digits.replace(/0+$/, ''); // :130-132 delete trailing zeros, keep one digit
  return out + (digits === '' ? '0' : digits);
}

/**
 * `StrHelper::ftoa3(float)` (upstream TxtDataHelpers.cpp:148-159 @ repeater-v1.18.0): round ×1000 in float32,
 * "%d.%03d", strip trailing zeros and a trailing '.'. Mirrors the C quirk that -1 < f < 0 loses its sign.
 */
export function ftoa3(value: number): string {
  const f = f32(value);
  const v = Math.trunc(f32(f32(f * 1000) + (f >= 0 ? 0.5 : -0.5))); // :150
  const w = Math.trunc(v / 1000); // :151
  const d = Math.abs(v % 1000); // :152
  let s = `${w}.${String(d).padStart(3, '0')}`; // :153
  s = s.replace(/0+$/, ''); // :154-155
  if (s.endsWith('.')) s = s.slice(0, -1); // :156-157
  return s;
}

/** RTClib `DateTime(epochSecs)` UTC fields as CommonCLI prints them (fw: helpers-CommonCLI.cpp:215-216, :226-227). */
export function formatClock(epochSecs: number): string {
  const d = new Date(u32(epochSecs) * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm} - ${d.getUTCDate()}/${d.getUTCMonth() + 1}/${d.getUTCFullYear()} UTC`;
}

/** `RegionMap::is_name_char` (fw: helpers-RegionMap.cpp:52-55); non-ASCII counts as a name char (UTF-8 bytes ≥ 'A'). */
export function isRegionNameChar(c: string): boolean {
  const code = c.charCodeAt(0);
  return c === '-' || c === '$' || c === '#' || (code >= 0x30 && code <= 0x39) || code >= 0x41;
}
